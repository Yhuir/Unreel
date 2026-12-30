import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { _electron } from 'playwright-core'
import sharp from 'sharp'
import { migrationSql } from '../../api/dist/db/migrations.js'
import { createApp } from '../../api/dist/routes.js'

const requireApi = createRequire(new URL('../../api/package.json', import.meta.url))
const { PGlite } = requireApi('@electric-sql/pglite')
const { drizzle } = requireApi('drizzle-orm/pglite')
const { serve } = requireApi('@hono/node-server')
const desktop = fileURLToPath(new URL('..', import.meta.url))
const output = fileURLToPath(new URL('../../../.local-test-output', import.meta.url))
const scratch = await mkdtemp(join(tmpdir(), 'unreel-commercial-ui-'))
const pg = new PGlite()
const secret = randomUUID()
const admin = randomUUID()
const checkoutHost = 'https://unreel.lemonsqueezy.com'
const portalUrl = checkoutHost + '/billing?signature=fixture'
const renewal = '2027-01-20T12:00:00.000Z'
const counts = { me: 0, direct: 0 }
const pageErrors = []
let app
let server
let upstream

async function listen(fetch) {
  const server = serve({ fetch, hostname: '127.0.0.1', port: 0, overrideGlobalObjects: false })
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject))
  return { server, url: 'http://127.0.0.1:' + server.address().port }
}

async function stop(server) {
  if (!server) return
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}

try {
  for (const file of ['0001_ledger.sql', '0002_commercial.sql']) await pg.exec(await migrationSql(file))
  const provider = await listen((request) => {
    assert.ok(request.url.endsWith('/v1/customers/501'))
    return Response.json({
      data: { type: 'customers', id: '501', attributes: { urls: { customer_portal: portalUrl } } },
    })
  })
  upstream = provider.server
  const env = {
    UNREEL_JWT_SECRET: randomUUID(),
    UNREEL_WEBHOOK_SECRET: randomUUID(),
    UNREEL_ADMIN_SECRET: admin,
    UNREEL_LEMONSQUEEZY_WEBHOOK_SECRET: secret,
    UNREEL_LEMONSQUEEZY_API_KEY: randomUUID(),
    UNREEL_BILLING_TEST_MODE: 'true',
  }
  for (const [i, product] of ['lite', 'plus', 'pro', 'monthly', 'yearly'].entries()) {
    env['UNREEL_LS_VARIANT_' + product.toUpperCase()] = String(100 + i)
    env['UNREEL_LS_CHECKOUT_' + product.toUpperCase()] = checkoutHost + '/checkout/buy/' + product
  }
  const gateway = createApp(drizzle(pg), env, 1000, provider.url + '/v1/')
  const live = await listen((request) => {
    const pathname = new URL(request.url).pathname
    if (pathname === '/v1/me') counts.me++
    if (pathname === '/v1/ai/direct') counts.direct++
    return gateway.fetch(request)
  })
  server = live.server
  const envForElectron = { ...process.env, UNREEL_COMMERCIAL_API_URL: live.url }
  delete envForElectron.ELECTRON_RUN_AS_NODE
  app = await _electron.launch({
    executablePath: electron,
    args: ['--user-data-dir=' + join(scratch, 'profile'), desktop],
    env: envForElectron,
    timeout: 30_000,
  })
  await app.evaluate(({ shell, utilityProcess }) => {
    globalThis.commercialTest = { opened: [], jobs: [] }
    // Observe dispatch without replacing the worker or opening a real payment page.
    const fork = utilityProcess.fork.bind(utilityProcess)
    utilityProcess.fork = (...args) => {
      const worker = fork(...args)
      const post = worker.postMessage.bind(worker)
      worker.postMessage = (message, ...rest) => {
        if (message.type === 'run') globalThis.commercialTest.jobs.push(message.job.type)
        return post(message, ...rest)
      }
      return worker
    }
    shell.openExternal = async (url) => globalThis.commercialTest.opened.push(url)
  })
  const instrumentation = () => app.evaluate(() => globalThis.commercialTest)
  const page = await app.firstWindow()
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const modal = (name) => page.getByRole('dialog', { name, exact: true })
  const screenshot = async (name) => {
    await page.mouse.move(30, 100)
    await page.screenshot({ path: join(output, name + '.png') })
  }
  const visualBoundaries = () =>
    page.evaluate(() => {
      const dialog = document.querySelector('dialog[open]')
      const nav = document.querySelector('header nav').getBoundingClientRect()
      const actions = document.querySelector('.header-actions').getBoundingClientRect()
      return {
        dialogFits: !dialog || dialog.scrollWidth <= dialog.clientWidth,
        headerFits: nav.right <= actions.left,
        brandLeak: /OpenFilm/i.test(document.body.innerText),
      }
    })
  const assertVisual = async () =>
    assert.deepEqual(await visualBoundaries(), { dialogFits: true, headerFits: true, brandLeak: false })

  await mkdir(output, { recursive: true })
  await modal('登录 / 注册').waitFor()
  await page.getByText('新用户注册即赠 10 积分，可免费制作 1 条短片。').waitFor()
  assert.equal(
    await page.getByLabel('邮箱', { exact: true }).evaluate((input) => input === document.activeElement),
    true,
  )
  await assertVisual()
  await screenshot('m8-commercial-login')
  await button('先用本地离线模式').click()
  await modal('登录 / 注册').waitFor({ state: 'hidden' })
  await button('设置').click()
  const mode = page.getByLabel('导演模式')
  await mode.waitFor()
  assert.equal(await mode.inputValue(), 'local')
  assert.deepEqual(await mode.locator('option').allTextContents(), ['本地离线', '云端 AI'])
  for (const control of ['API Key', 'Base URL', 'Protocol', '云端 API URL'])
    assert.equal(await modal('设置').getByLabel(control, { exact: true }).count(), 0)
  await mode.selectOption('cloud')
  await button('保存设置').click()
  await modal('设置').waitFor({ state: 'hidden' })

  let sources = process.argv.slice(2).map((source) => resolve(source))
  if (sources.length === 0) {
    const scenes = [
      '<rect width="640" height="480" fill="#294a66"/><path d="M0 420L176 113L310 320L460 65L640 380V480H0Z" fill="#e5a663"/><circle cx="78" cy="76" r="48" fill="#f3dea1"/>',
      '<rect width="640" height="480" fill="#c58561"/><path d="M0 55H640V172L0 380Z" fill="#f4d5b2"/><rect x="250" y="140" width="136" height="290" fill="#315a63"/>',
    ]
    sources = await Promise.all(
      scenes.map(async (scene, index) => {
        const file = join(scratch, `fixture-${index}.jpg`)
        await sharp(
          Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">${scene}</svg>`),
        )
          .jpeg()
          .toFile(file)
        return file
      }),
    )
  }
  const input = await page.evaluateHandle(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.hidden = true
    document.body.append(input)
    return input
  })
  await input.asElement().setInputFiles(sources)
  await input.evaluate((input) => {
    const dataTransfer = new DataTransfer()
    for (const file of input.files) dataTransfer.items.add(file)
    document.querySelector('main.ingest').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }))
    input.remove()
  })
  await button('继续 · 选择风格').click({ timeout: 60_000 })
  await button('开始制作').click()
  await modal('登录 / 注册').getByText('请登录后使用云端 AI，或切换本地离线模式继续制作。').waitFor()
  assert.equal((await instrumentation()).jobs.filter((job) => job === 'generate').length, 0)
  await button('去注册').click()
  await page.getByLabel('邮箱', { exact: true }).fill('member@example.com')
  await page.getByLabel('密码 · 至少 8 位', { exact: true }).fill('fixture-password-482')
  await button('注册').click()
  await button('10 积分').waitFor()
  await page.getByRole('button', { name: /标准.*25 积分/ }).click()
  const workerJobs = (await instrumentation()).jobs
  assert.ok(workerJobs.includes('scan'))
  await button('开始制作').click()
  const billing = modal('账号与订阅')
  await billing.getByText('当前剩余 10 积分，本档位需 25 积分，请购买积分或切换本地离线模式。').waitFor()
  assert.deepEqual((await instrumentation()).jobs, workerJobs)
  assert.equal(counts.direct, 0)
  await billing.getByText('新用户赠送').waitFor()
  await page.getByRole('button', { name: /进阶积分包.*150 积分/ }).click()
  await billing.getByRole('button', { name: '关闭', exact: true }).waitFor()
  await app.evaluate(() => {
    if (globalThis.commercialTest.opened.length !== 1) throw new Error('The billing link did not open')
  })
  const checkout = new URL((await instrumentation()).opened[0])
  assert.equal(checkout.origin + checkout.pathname, checkoutHost + '/checkout/buy/plus')
  const userId = checkout.searchParams.get('checkout[custom][user_id]')
  const custom = {
    user_id: userId,
    user_proof: checkout.searchParams.get('checkout[custom][user_proof]'),
  }

  async function webhook(name, type, id, attributes) {
    const body = JSON.stringify({
      meta: { event_name: name, test_mode: true, custom_data: custom },
      data: { id, type, attributes },
    })
    const response = await fetch(live.url + '/v1/billing/webhooks/lemonsqueezy', {
      method: 'POST',
      body,
      headers: { 'X-Signature': createHmac('sha256', secret).update(body).digest('hex') },
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  assert.deepEqual(await webhook('order_created', 'orders', '401', { status: 'paid', variant_id: 101 }), {
    credits: 160,
  })
  const beforeFocus = counts.me
  await app.evaluate(async ({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows()[0]
    const other = new BrowserWindow({ show: false, width: 300, height: 200 })
    const deadline = AbortSignal.timeout(5000)
    const on = (event) =>
      new Promise((resolve, reject) => {
        main.once(event, resolve)
        deadline.addEventListener('abort', () => reject(new Error('Window did not ' + event)), { once: true })
      })
    try {
      const blur = on('blur')
      other.show()
      other.focus()
      await blur
      const focus = on('focus')
      main.focus()
      await focus
    } finally {
      other.destroy()
    }
  })
  await billing.getByText('160 积分', { exact: true }).waitFor({ timeout: 10_000 })
  await billing.getByText('购买积分', { exact: true }).waitFor()
  await billing.getByText('+150', { exact: true }).waitFor()
  await billing.getByText('余额 160', { exact: true }).waitFor()
  assert.equal(counts.me, beforeFocus + 1)
  await assertVisual()
  await screenshot('m8-account-billing')
  await billing.getByRole('button', { name: '关闭', exact: true }).click()
  await button('160 积分').waitFor()
  await assertVisual()
  await screenshot('m8-topbar-credits')

  assert.deepEqual(
    await webhook('subscription_payment_success', 'subscription-invoices', '601', {
      status: 'paid',
      variant_id: 103,
      customer_id: 501,
      user_email: 'member@example.com',
      renews_at: renewal,
    }),
    { credits: 310 },
  )
  await button('160 积分').click()
  await button('刷新余额').click()
  await billing.getByText(/月卡会员.*续期/).waitFor()
  await billing.getByText('310 积分', { exact: true }).waitFor()
  assert.match(await page.locator('.account-pill').innerText(), /会员/)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 700))
  await page.waitForFunction(() => window.innerWidth <= 980)
  await assertVisual()
  const disabled = await fetch(live.url + '/v1/admin/users/' + userId + '/status', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + admin },
    body: JSON.stringify({ status: 'disabled' }),
  })
  assert.equal(disabled.status, 200)
  await button('刷新余额').click()
  await billing.getByText('账号已被停用，如已订阅可前往管理订阅或联系客服。').waitFor()
  assert.equal(await page.getByRole('button', { name: /进阶积分包.*150 积分/ }).isDisabled(), true)
  await button('管理订阅').click()
  await billing.getByRole('button', { name: '关闭', exact: true }).click()
  assert.equal((await instrumentation()).opened.at(-1), portalUrl)
  await button('已停用').waitFor()
  await button('开始制作').click()
  await billing.getByText('账号已被停用，如已订阅可前往管理订阅或联系客服。').waitFor()
  assert.deepEqual((await instrumentation()).jobs, workerJobs)
  await button('切换本地离线模式').click()
  await billing.waitFor({ state: 'hidden' })
  await button('设置').click()
  await mode.waitFor()
  assert.equal(await mode.inputValue(), 'local')
  await button('取消').click()
  await button('已停用').click()
  await button('退出登录').click()
  await modal('登录 / 注册').waitFor()
  assert.deepEqual(pageErrors, [])
  console.log(
    'Electron: register +10, zero worker jobs on standard-tier block, signed purchase +150, native focus refresh, active membership, disabled account portal and offline fallback passed.',
  )
} finally {
  await app?.close()
  await stop(server)
  await stop(upstream)
  await pg.close()
  await rm(scratch, { recursive: true, force: true })
}
