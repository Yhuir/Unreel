import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { PGlite } from '@electric-sql/pglite'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { authRateLimiter, issueToken } from '../src/auth.js'
import { applyMigrations, migrationSql } from '../src/db/migrations.js'
import { creditLogs, users } from '../src/db/schema.js'
import { createApp } from '../src/routes.js'

const pg = new PGlite()
const db = drizzle(pg)
const env = {
  UNREEL_JWT_SECRET: randomUUID(),
  UNREEL_WEBHOOK_SECRET: randomUUID(),
  UNREEL_ADMIN_SECRET: randomUUID(),
  UNREEL_LEMONSQUEEZY_WEBHOOK_SECRET: randomUUID(),
  UNREEL_LEMONSQUEEZY_API_KEY: randomUUID(),
  UNREEL_LS_VARIANT_LITE: '101',
  UNREEL_LS_VARIANT_MONTHLY: '201',
  UNREEL_LS_VARIANT_YEARLY: '202',
  UNREEL_LS_CHECKOUT_LITE: 'https://store.lemonsqueezy.com/checkout/buy/fixture',
  UNREEL_LS_CHECKOUT_MONTHLY: 'https://store.lemonsqueezy.com/checkout/buy/monthly',
}
const identity = z.object({
  user: z.object({ id: z.uuid(), email: z.email(), credits: z.number() }),
  token: z.string(),
})
const password = 'fixture-password'
const renewal = '2027-01-20T12:00:00.000Z'
const portalUrl = 'https://store.lemonsqueezy.com/billing?expires=42&signature=fixture'
const bearer = (token: string) => ({ Authorization: 'Bearer ' + token })
const admin = bearer(env.UNREEL_ADMIN_SECRET)
const upstreamCalls: { url: string | undefined; auth: string | undefined }[] = []
let portal: string | null = portalUrl
let upstreamMode: 'normal' | 'large' | 'redirect' | 'stall' = 'normal'
const upstream = createServer((req, res) => {
  upstreamCalls.push({ url: req.url, auth: req.headers.authorization })
  if (upstreamMode === 'large') {
    res.write('x'.repeat(32 * 1024))
    res.end('x'.repeat(32 * 1024 + 1))
    return
  }
  if (upstreamMode === 'redirect') {
    res.writeHead(302, { Location: '/v1/customers/501?redirected=true' }).end()
    return
  }
  if (upstreamMode === 'stall') {
    res.writeHead(200, { 'Content-Type': 'application/vnd.api+json' })
    res.write('{"data":')
    return
  }
  if (req.url === '/v1/customers/501') {
    res.end(
      JSON.stringify({
        data: { type: 'customers', id: '501', attributes: { urls: { customer_portal: portal } } },
      }),
    )
    return
  }
  if (req.url === '/v1/subscriptions/601') {
    res.end(
      JSON.stringify({
        data: {
          type: 'subscriptions',
          id: '601',
          attributes: { variant_id: 201, renews_at: renewal, customer_id: 501, status: 'active' },
        },
      }),
    )
    return
  }
  res.writeHead(404).end()
})
let base: string
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  await pg.exec(await migrationSql('0001_ledger.sql'))
  await pg.exec(await migrationSql('0002_commercial.sql'))
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('Missing billing test port')
  base = 'http://127.0.0.1:' + address.port + '/v1/'
}, 30000)
beforeEach(async () => {
  await pg.exec('TRUNCATE credit_logs, users')
  upstreamCalls.length = 0
  upstreamMode = 'normal'
  portal = portalUrl
  app = createApp(db, env, 1000, base)
})
afterAll(async () => {
  upstream.closeAllConnections()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
  await pg.close()
})

const post = (route: string, value: unknown, headers?: Record<string, string>, target = app) =>
  target.request('/v1/' + route, { method: 'POST', body: JSON.stringify(value), headers })
const me = (token: string) => app.request('/v1/me', { headers: bearer(token) })
const register = async (email = 'alice@example.com') => {
  const response = await post('auth/register', { email, password })
  expect(response.status).toBe(201)
  return identity.parse(await response.json())
}
const ledger = (userId: string) => db.select().from(creditLogs).where(eq(creditLogs.userId, userId))
const mac = (secret: string, raw: string) => createHmac('sha256', secret).update(raw).digest('hex')
const sig = (raw: string) => mac(env.UNREEL_LEMONSQUEEZY_WEBHOOK_SECRET, raw)
const custom = (id: string) => ({ user_id: id, user_proof: sig('unreel:checkout:' + id), credits: 99999 })
const event = (
  name: string,
  id: string,
  attributes: Record<string, unknown>,
  options?: { account?: string; testMode?: boolean; type?: string },
) => ({
  meta: {
    event_name: name,
    test_mode: options?.testMode,
    custom_data: options?.account && custom(options.account),
  },
  data: { id, type: options?.type, attributes },
})
const lemon = (value: unknown, target = app) => {
  const raw = typeof value === 'string' ? value : JSON.stringify(value)
  return target.request('/v1/billing/webhooks/lemonsqueezy', {
    method: 'POST',
    body: raw,
    headers: { 'X-Signature': sig(raw) },
  })
}
const bridge = (value: unknown) => {
  const raw = JSON.stringify(value)
  return app.request('/v1/credits/webhook', {
    method: 'POST',
    body: raw,
    headers: { 'X-Unreel-Signature': mac(env.UNREEL_WEBHOOK_SECRET, raw) },
  })
}
const adjust = (userId: string, delta: number, idempotencyKey = 'case:1', note = 'manual correction') =>
  post('admin/credits/adjust', { userId, delta, idempotencyKey, note }, admin)
const invoice = (id: string, account?: string, email = 'alice@example.com') =>
  event(
    'subscription_payment_success',
    id,
    {
      status: 'paid',
      subscription_id: 601,
      customer_id: 501,
      user_email: email,
    },
    { account, type: 'subscription-invoices' },
  )

async function reply(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual(body)
}

function migrationsOn(database: PGlite) {
  const release = vi.fn()
  return {
    release,
    connect: async () => ({
      query: async (sql: string) => (await database.exec(sql))[0] ?? { rows: [] },
      release,
    }),
  }
}

it('applies both migrations to an empty database and can rerun', async () => {
  const fresh = new PGlite()
  try {
    const pool = migrationsOn(fresh)
    await applyMigrations(pool)
    await applyMigrations(pool)
    expect(pool.release).toHaveBeenCalledTimes(2)
    expect(await drizzle(fresh).select().from(users)).toEqual([])
    expect(await drizzle(fresh).select().from(creditLogs)).toEqual([])
    expect(
      (await fresh.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows,
    ).toEqual([{ tablename: 'credit_logs' }, { tablename: 'users' }])
  } finally {
    await fresh.close()
  }
})

it('migrates existing ledger rows and enforces both tables’ constraints', async () => {
  const legacy = new PGlite()
  try {
    await legacy.exec(await migrationSql('0001_ledger.sql'))
    const {
      rows: [account],
    } = await legacy.query<{ id: string }>(
      "INSERT INTO users (email, password_hash) VALUES ('legacy@example.com', 'legacy') RETURNING id",
    )
    await legacy.query(
      "INSERT INTO credit_logs (user_id, idempotency_key, type, delta, balance_after) VALUES ($1, 'legacy-fixture', 'grant', 10, 10)",
      [account!.id],
    )
    const pool = migrationsOn(legacy)
    await applyMigrations(pool)
    await applyMigrations(pool)
    expect(pool.release).toHaveBeenCalledTimes(2)
    expect((await drizzle(legacy).select().from(users))[0]).toMatchObject({
      credits: 10,
      status: 'active',
      plan: 'free',
      subscriptionStatus: 'none',
      subscriptionRenewsAt: null,
      externalCustomerId: null,
    })
    expect(await drizzle(legacy).select().from(creditLogs)).toMatchObject([
      { type: 'grant', delta: 10, note: null },
    ])
  } finally {
    await legacy.close()
  }
  const { user } = await register()
  expect((await db.select().from(users).where(eq(users.id, user.id)))[0]).toMatchObject({
    credits: 10,
    status: 'active',
    plan: 'free',
    subscriptionStatus: 'none',
    subscriptionRenewsAt: null,
    externalCustomerId: null,
  })
  expect(
    (await pg.query('SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename', ['public'])).rows,
  ).toEqual([{ tablename: 'credit_logs' }, { tablename: 'users' }])
  for (const query of [
    "UPDATE users SET status = 'banned'",
    "UPDATE users SET plan = 'other'",
    "UPDATE users SET subscription_status = 'trial'",
    'UPDATE users SET credits = -1',
    "UPDATE credit_logs SET type = 'other'",
    "UPDATE credit_logs SET note = repeat('a', 201)",
    'UPDATE credit_logs SET balance_after = -1',
  ])
    await expect(pg.exec(query)).rejects.toThrow()
  await db.update(users).set({ externalCustomerId: 'fixture-unique' }).where(eq(users.id, user.id))
  await expect(
    db.insert(users).values({
      email: 'duplicate@example.com',
      passwordHash: 'fixture',
      externalCustomerId: 'fixture-unique',
    }),
  ).rejects.toThrow()
})

it('verifies the exact webhook bytes and caps signed and unsigned bodies', async () => {
  const { user } = await register()
  const raw =
    JSON.stringify(
      event(
        'order_created',
        '1001',
        { status: 'paid', first_order_item: { variant_id: 101 } },
        {
          account: user.id,
        },
      ),
      null,
      2,
    ) + '\n'
  for (const signature of ['', 'aa'.repeat(32), sig(raw.trim())]) {
    const invalid = await app.request('/v1/billing/webhooks/lemonsqueezy', {
      method: 'POST',
      body: raw,
      headers: { 'X-Signature': signature },
    })
    await reply(invalid, 401, { error: 'invalid_signature' })
  }
  const padded = raw.padEnd(raw.length + 64 * 1024)
  await reply(await lemon(padded), 413, { error: 'payload_too_large' })
  await reply(await lemon(raw.padEnd(64 * 1024)), 200, { credits: 60 })
  await reply(await lemon(raw), 200, { credits: 60 })
  expect(await ledger(user.id)).toMatchObject([
    { type: 'grant', delta: 10 },
    { type: 'purchase', idempotencyKey: 'ls:order:1001', delta: 50 },
  ])
})

it('rejects test payments, unknown variants and unbound checkout accounts', async () => {
  const { user } = await register()
  const purchase = { status: 'paid', first_order_item: { variant_id: 101 }, credits: 99999 }
  await reply(await lemon(event('order_created', '2', purchase, { account: user.id, testMode: true })), 400, {
    error: 'test_mode_rejected',
  })
  await reply(
    await lemon(event('order_created', '2', { ...purchase, test_mode: true }, { account: user.id })),
    400,
    {
      error: 'test_mode_rejected',
    },
  )
  await reply(
    await lemon(event('order_created', '2', { status: 'paid', variant_id: 999 }, { account: user.id })),
    400,
    {
      error: 'unknown_variant',
    },
  )
  await reply(await lemon(event('order_created', '2', purchase)), 400, { error: 'invalid_billing_account' })
  const forged = event('order_created', '2', purchase, { account: user.id })
  await reply(
    await lemon({
      ...forged,
      meta: { ...forged.meta, custom_data: { ...custom(user.id), user_proof: sig('somebody else') } },
    }),
    400,
    { error: 'invalid_billing_account' },
  )
  await reply(
    await lemon(event('order_created', '2', { ...purchase, status: 'pending' }, { account: user.id })),
    200,
    { ignored: true },
  )
  const testApp = createApp(db, { ...env, UNREEL_BILLING_TEST_MODE: 'true' }, 1000, base)
  await reply(
    await lemon(event('order_created', '2', purchase, { account: user.id, testMode: true }), testApp),
    200,
    { credits: 60 },
  )
})

it('grants only paid subscription invoices, books renewals once and syncs cancellation without deducting', async () => {
  const { token, user } = await register()
  await reply(
    await lemon(
      event(
        'order_created',
        '4',
        { status: 'paid', first_order_item: { variant_id: 201 } },
        {
          account: user.id,
        },
      ),
    ),
    200,
    { ignored: true },
  )
  await reply(await lemon(invoice('11', user.id, 'changed@example.com')), 409, {
    error: 'invalid_billing_account',
  })
  const paid = await Promise.all([lemon(invoice('11', user.id)), lemon(invoice('11', user.id))])
  for (const response of paid) await reply(response, 200, { credits: 160 })
  await reply(await lemon(invoice('12')), 200, { credits: 310 })
  expect(upstreamCalls).toContainEqual({
    url: '/v1/subscriptions/601',
    auth: 'Bearer ' + env.UNREEL_LEMONSQUEEZY_API_KEY,
  })
  await reply(
    await lemon(
      event('subscription_payment_failed', '13', {
        variant_id: 201,
        customer_id: 501,
        status: 'pending',
        renews_at: renewal,
      }),
    ),
    200,
    { ok: true },
  )
  expect(await (await me(token)).json()).toMatchObject({ user: { subscriptionStatus: 'past_due', credits: 310 } })
  await reply(
    await lemon(
      event('subscription_updated', '601', {
        variant_id: 201,
        customer_id: 501,
        status: 'past_due',
        renews_at: renewal,
      }),
    ),
    200,
    { ok: true },
  )
  expect(await (await me(token)).json()).toMatchObject({ user: { subscriptionStatus: 'past_due', credits: 310 } })
  for (const name of ['subscription_cancelled', 'subscription_expired']) {
    await reply(await lemon(event(name, '601', { variant_id: 201, customer_id: 501, renews_at: null })), 200, {
      ok: true,
    })
  }
  // A replay after cancellation still acknowledges the charge and leaves the newer account state intact.
  upstreamMode = 'redirect'
  await reply(await lemon(invoice('11', user.id)), 200, { credits: 310 })
  expect(await (await me(token)).json()).toMatchObject({
    user: {
      id: user.id,
      email: user.email,
      status: 'active',
      plan: 'monthly',
      credits: 310,
      subscriptionStatus: 'canceled',
      subscriptionRenewsAt: null,
      hasBillingCustomer: true,
    },
  })
  expect(await ledger(user.id)).toMatchObject([
    { type: 'grant' },
    { type: 'subscription', idempotencyKey: 'ls:invoice:11', delta: 150, note: 'invoice:11' },
    { type: 'subscription', idempotencyKey: 'ls:invoice:12', delta: 150 },
  ])
  upstreamMode = 'normal'
  const someoneElse = (await register('bob@example.com')).user
  await reply(await lemon(invoice('13', someoneElse.id, someoneElse.email)), 409, {
    error: 'billing_customer_conflict',
  })
  expect(await ledger(someoneElse.id)).toHaveLength(1)
})

it('claws back each paid resource once, includes a shortfall and automatically disables the account', async () => {
  const { token, user } = await register()
  const fields = { first_order_item: { variant_id: 101 } }
  await reply(
    await lemon(event('order_created', '48', { ...fields, status: 'paid' }, { account: user.id })),
    200,
    { credits: 60 },
  )
  await reply(
    await lemon(event('order_refunded', '48', { ...fields, refunded: false, total: 1900, refunded_amount: 400 })),
    200,
    { ignored: true },
  )
  await reply(
    await lemon(event('order_refunded', '48', { ...fields, refunded: false, total: 0, refunded_amount: 0 })),
    200,
    { ignored: true },
  )
  const refund = event('order_refunded', '48', { ...fields, refunded: true, total: 1900, refunded_amount: 1900 })
  await reply(await lemon(refund), 200, { credits: 10 })
  await reply(await lemon(refund), 200, { credits: 10 })
  await reply(await lemon(invoice('48', user.id)), 200, { credits: 160 })
  await reply(await adjust(user.id, -153), 200, { credits: 7 })
  await reply(await lemon(event('dispute_created', '48', {}, { type: 'subscription-invoices' })), 200, {
    credits: 0,
  })
  await reply(await lemon(event('subscription_payment_refunded', '48', { refunded: true })), 200, { credits: 0 })
  expect((await ledger(user.id)).filter((row) => row.type === 'clawback')).toMatchObject([
    { idempotencyKey: 'ls:refund:order:48', delta: -50, note: null },
    { idempotencyKey: 'ls:refund:invoice:48', delta: -7, balanceAfter: 0, note: 'shortfall:143' },
  ])
  expect(await (await me(token)).json()).toMatchObject({ user: { status: 'disabled', credits: 0 } })
})

it('reports a missing booked payment for order refunds and disputes even without a configured variant', async () => {
  for (const name of ['order_refunded', 'dispute_created']) {
    for (const attributes of [{}, { variant_id: 999 }]) {
      await reply(await lemon(event(name, 'missing-order', attributes, { type: 'orders' })), 409, {
        error: 'payment_not_found',
      })
    }
  }
  await reply(await lemon(event('order_refunded', 'subscription-order', { variant_id: 201 })), 200, {
    ignored: true,
  })
})

it('rejects unsupported or missing resource types for disputes', async () => {
  for (const type of [undefined, 'subscriptions']) {
    await reply(await lemon(event('dispute_created', 'bad-dispute', {}, { type })), 400, {
      error: 'invalid_request',
    })
  }
})

it.each([
  { name: 'fully recovered', credits: 10, note: 'shortfall:8 merchant note' },
  { name: 'with a shortfall', credits: 25, note: 'x'.repeat(199) + 'a' },
])('requires an identical bridge clawback replay ($name)', async ({ credits, note }) => {
  const { token, user } = await register()
  const payment = { orderId: 'same-refund', userId: user.id, action: 'clawback', credits, note }
  await reply(await bridge(payment), 200, { credits: 0 })
  await reply(await bridge(payment), 200, { credits: 0 })
  const auditNote = (await ledger(user.id)).find((row) => row.type === 'clawback')!.note
  for (const different of [
    { ...payment, credits: credits + 1 },
    { ...payment, note: note.slice(0, -1) + 'b' },
    // A conflicting request can otherwise look like either a full recovery or a truncated audit note.
    credits === 10
      ? { ...payment, credits: 18, note: 'merchant note' }
      : { ...payment, credits: 10, note: auditNote },
  ])
    await reply(await bridge(different), 409, { error: 'duplicate_request' })
  expect((await ledger(user.id)).filter((row) => row.type === 'clawback')).toHaveLength(1)
  const { logs } = await (await me(token)).json()
  expect(logs[0]).toMatchObject({ type: 'clawback', delta: -10, balanceAfter: 0 })
  expect(logs[0]).not.toHaveProperty('clawbackRequestHash')
})

it('keeps the domestic pack contract and adds cycle renewal and signed clawbacks', async () => {
  const { user } = await register()
  const base = { orderId: 'old-and-new', userId: user.id }
  for (let attempt = 0; attempt < 2; attempt++) {
    await reply(await bridge({ ...base, pack: 'lite' }), 200, { credits: 60 })
  }
  await reply(await bridge({ ...base, plan: 'yearly', renewsAt: renewal }), 200, { credits: 2060 })
  await reply(await bridge({ ...base, plan: 'yearly', renewsAt: renewal }), 200, { credits: 2060 })
  await reply(await bridge({ ...base, orderId: 'next-cycle', plan: 'yearly' }), 200, { credits: 4060 })
  const clawback = { ...base, action: 'clawback', credits: 5000, note: 'x'.repeat(200) }
  await reply(await bridge(clawback), 200, { credits: 0 })
  await reply(await bridge(clawback), 200, { credits: 0 })
  expect(await ledger(user.id)).toMatchObject([
    { type: 'grant' },
    { type: 'purchase', idempotencyKey: 'purchase:old-and-new', delta: 50 },
    { type: 'subscription', idempotencyKey: 'bridge:invoice:old-and-new', delta: 2000 },
    { type: 'subscription', idempotencyKey: 'bridge:invoice:next-cycle', delta: 2000 },
    { type: 'clawback', delta: -4060, note: 'shortfall:940 ' + 'x'.repeat(186) },
  ])
  expect((await db.select().from(users))[0]).toMatchObject({
    credits: 0,
    status: 'disabled',
    plan: 'yearly',
    subscriptionStatus: 'active',
    subscriptionRenewsAt: new Date(renewal),
  })
})

it('validates checkout inputs and only advertises configured Lemon Squeezy URLs', async () => {
  const { token, user } = await register()
  const catalog = await app.request('/v1/billing/catalog')
  expect(catalog.status).toBe(200)
  expect(await catalog.json()).toEqual({
    products: [
      { product: 'lite', credits: 50, yuan: 19, checkoutConfigured: true },
      { product: 'plus', credits: 150, yuan: 49, checkoutConfigured: false },
      { product: 'pro', credits: 350, yuan: 99, checkoutConfigured: false },
      { product: 'monthly', credits: 150, checkoutConfigured: true },
      { product: 'yearly', credits: 2000, checkoutConfigured: false },
    ],
  })
  const buy = (value: unknown, target = app) => post('billing/checkout', value, bearer(token), target)
  const checkout = await buy({ product: 'lite' })
  expect(checkout.status).toBe(200)
  const url = new URL(z.object({ url: z.string() }).parse(await checkout.json()).url)
  expect(url.origin + url.pathname).toBe(env.UNREEL_LS_CHECKOUT_LITE)
  expect(Object.fromEntries(url.searchParams)).toEqual({
    'checkout[custom][user_id]': user.id,
    'checkout[custom][user_proof]': custom(user.id).user_proof,
    'checkout[email]': user.email,
  })
  for (const key of ['success_url', 'cancel_url', 'return_url', 'credits']) {
    await reply(await buy({ product: 'lite', [key]: 'https://evil.example' }), 400, { error: 'invalid_request' })
  }
  await reply(await buy({ product: 'plus' }), 503, { error: 'billing_unconfigured' })
  const noKey = createApp(db, { ...env, UNREEL_LEMONSQUEEZY_API_KEY: undefined }, 1000, base)
  await reply(await buy({ product: 'monthly' }, noKey), 503, { error: 'billing_unconfigured' })
  expect((await buy({ product: 'lite' }, noKey)).status).toBe(200)
  for (const bad of [
    'http://store.lemonsqueezy.com/x',
    'https://lemonsqueezy.com/x',
    'https://evil-lemonsqueezy.com/x',
    'https://store.lemonsqueezy.com.evil.test/x',
    'https://evil@store.lemonsqueezy.com/x',
    'https://store.lemonsqueezy.com:8443/',
    'javascript:alert(1)',
  ]) {
    const invalid = createApp(db, { ...env, UNREEL_LS_CHECKOUT_LITE: bad }, 1000, base)
    await reply(await buy({ product: 'lite' }, invalid), 503, { error: 'billing_unconfigured' })
  }
})

it('blocks disabled login, director and checkout while preserving account and portal access', async () => {
  const { token, user } = await register()
  await reply(await post('billing/portal', {}, bearer(token)), 404, { error: 'no_subscription' })
  await reply(await lemon(invoice('disable-account', user.id)), 200, { credits: 160 })
  const status = 'admin/users/' + user.id + '/status'
  const audit = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  try {
    const disabled = await post(status, { status: 'disabled', note: 'operator review' }, admin)
    expect(disabled.status).toBe(200)
    expect(await disabled.json()).toEqual({
      user: {
        ...user,
        credits: 160,
        status: 'disabled',
        plan: 'monthly',
        subscriptionStatus: 'active',
        subscriptionRenewsAt: renewal,
        hasBillingCustomer: true,
      },
    })
    expect(audit).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'admin_user_status',
        userId: user.id,
        status: 'disabled',
        note: 'operator review',
      }),
    )
  } finally {
    audit.mockRestore()
  }
  await reply(await post('auth/login', { email: user.email, password }), 403, { error: 'account_disabled' })
  await reply(await post('auth/login', { email: user.email, password: 'wrong-password' }), 401, {
    error: 'invalid_credentials',
  })
  for (const path of ['ai/direct', 'billing/checkout']) {
    await reply(await post(path, { product: 'lite' }, bearer(token)), 403, { error: 'account_disabled' })
  }
  expect(await ledger(user.id)).toHaveLength(2)
  const account = await (await me(token)).json()
  expect(account.user).toMatchObject({ status: 'disabled', hasBillingCustomer: true })
  expect(account.user).not.toHaveProperty('passwordHash')
  expect(account.user).not.toHaveProperty('externalCustomerId')
  await reply(await post('billing/portal', {}, bearer(token)), 200, { url: portalUrl })
  expect(upstreamCalls.at(-1)).toEqual({
    url: '/v1/customers/501',
    auth: 'Bearer ' + env.UNREEL_LEMONSQUEEZY_API_KEY,
  })
  const enableAudit = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  try {
    expect((await post(status, { status: 'active' }, admin)).status).toBe(200)
    expect(enableAudit).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ event: 'admin_user_status', userId: user.id, status: 'active' }),
    )
  } finally {
    enableAudit.mockRestore()
  }
  expect((await post('auth/login', { email: user.email, password })).status).toBe(200)
})

it('limits portal upstream bytes and time, rejects redirects and validates the hosted URL', async () => {
  const { token, user } = await register()
  await reply(await lemon(invoice('portal-fixture', user.id)), 200, { credits: 160 })
  const openPortal = () => post('billing/portal', {}, bearer(token))
  for (const url of [
    'http://store.lemonsqueezy.com/billing',
    'https://store.lemonsqueezy.com.evil.example/',
    'https://user@store.lemonsqueezy.com/',
  ]) {
    portal = url
    await reply(await openPortal(), 502, { error: 'invalid_billing_url' })
  }
  portal = null
  await reply(await openPortal(), 404, { error: 'no_subscription' })
  for (const mode of ['large', 'redirect'] as const) {
    upstreamMode = mode
    await reply(await openPortal(), 502, { error: 'billing_upstream_failed' })
  }
  expect(upstreamCalls.some((call) => call.url?.includes('redirected'))).toBe(false)
  upstreamMode = 'stall'
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    return controller.signal
  })
  try {
    await reply(await openPortal(), 504, { error: 'billing_upstream_timeout' })
    expect(timeout).toHaveBeenCalledWith(5000)
  } finally {
    timeout.mockRestore()
  }
})

it('applies admin adjustments atomically with auditable notes and exact idempotency', async () => {
  const { user } = await register()
  const second = (await register('bob@example.com')).user
  const value = { userId: user.id, delta: 8, idempotencyKey: 'fix:23', note: '  verified ticket 23  ' }
  const unconfigured = createApp(db, { ...env, UNREEL_ADMIN_SECRET: undefined }, 1000, base)
  await reply(await post('admin/credits/adjust', value, undefined, unconfigured), 503, {
    error: 'admin_unconfigured',
  })
  for (const wrong of [undefined, bearer('x'), bearer(randomUUID()), bearer('x'.repeat(200))]) {
    await reply(await post('admin/credits/adjust', value, wrong), 401, { error: 'invalid_admin_secret' })
  }
  for (const bad of [
    { ...value, delta: 0 },
    { ...value, delta: 10001 },
    { ...value, delta: 1.5 },
    { ...value, note: ' ' },
    { ...value, idempotencyKey: 'with spaces' },
    { ...value, extra: true },
  ])
    await reply(await post('admin/credits/adjust', bad, admin), 400, { error: 'invalid_request' })
  for (const response of await Promise.all([
    post('admin/credits/adjust', value, admin),
    post('admin/credits/adjust', value, admin),
  ]))
    await reply(response, 200, { credits: 18 })
  await reply(await adjust(user.id, -19, 'underflow'), 409, { error: 'insufficient_credits' })
  await reply(await adjust(user.id, -8, 'debit'), 200, { credits: 10 })
  await reply(await post('admin/credits/adjust', value, admin), 200, { credits: 10 })
  await reply(await post('admin/credits/adjust', { ...value, userId: user.id.toUpperCase() }, admin), 200, {
    credits: 10,
  })
  for (const replay of [
    { ...value, note: 'changed' },
    { ...value, delta: 9 },
    { ...value, userId: second.id },
  ])
    await reply(await post('admin/credits/adjust', replay, admin), 409, { error: 'duplicate_request' })
  expect(await ledger(user.id)).toMatchObject([
    { type: 'grant' },
    {
      idempotencyKey: 'admin:fix:23',
      type: 'admin_adjust',
      delta: 8,
      balanceAfter: 18,
      note: 'verified ticket 23',
    },
    { idempotencyKey: 'admin:debit', type: 'admin_adjust', delta: -8, balanceAfter: 10 },
  ])
  expect(await ledger(second.id)).toHaveLength(1)
  expect((await post('admin/users/not-a-uuid/status', { status: 'active' }, admin)).status).toBe(400)
  await reply(await post('admin/users/' + randomUUID() + '/status', { status: 'active' }, admin), 404, {
    error: 'user_not_found',
  })
  for (const name of ['UNREEL_ADMIN_SECRET', 'UNREEL_LEMONSQUEEZY_WEBHOOK_SECRET'] as const) {
    for (const bad of ['x'.repeat(31), ' ' + env[name], env.UNREEL_JWT_SECRET, env.UNREEL_WEBHOOK_SECRET])
      expect(() => createApp(db, { ...env, [name]: bad })).toThrow(name)
  }
  expect(() => createApp(db, { ...env, UNREEL_LEMONSQUEEZY_WEBHOOK_SECRET: env.UNREEL_ADMIN_SECRET })).toThrow(
    'must differ',
  )
})

it('limits auth by normalized email even when a caller rotates forged forwarded IPs', async () => {
  for (let attempt = 0; attempt < 10; attempt++) {
    expect(
      (
        await post(
          'auth/login',
          { email: ' Alice@example.com ', password },
          {
            'X-Forwarded-For': '198.51.100.' + attempt,
          },
        )
      ).status,
    ).toBe(401)
  }
  for (const path of ['auth/login', 'auth/register']) {
    const blocked = await post(
      path,
      { email: 'alice@EXAMPLE.COM', password },
      { 'X-Forwarded-For': '203.0.113.5' },
    )
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0)
    await reply(blocked, 429, { error: 'rate_limited' })
  }
  await register('independent@example.com')
  await reply(await me(issueToken(randomUUID(), env.UNREEL_JWT_SECRET)), 401, { error: 'invalid_token' })
})

it('trusts only the nearest proxy address when enabled and expires the bounded attempt map', () => {
  const trusted = authRateLimiter(true)
  for (let attempt = 0; attempt < 100; attempt++) {
    expect(trusted(attempt + '@example.com', '198.51.100.' + attempt + ', 203.0.113.4')).toBe(0)
  }
  expect(trusted('other@example.com', '198.51.100.100, 203.0.113.4')).toBeGreaterThan(0)
  expect(trusted('other@example.com', '203.0.113.5')).toBe(0)

  const capped = authRateLimiter(false)
  const now = vi.spyOn(Date, 'now')
  try {
    now.mockReturnValue(100000)
    for (let attempt = 0; attempt < 10000; attempt++) expect(capped(attempt + '@example.com', undefined)).toBe(0)
    expect(capped('new@example.com', undefined)).toBe(60)
    now.mockReturnValue(160001)
    expect(capped('new@example.com', undefined)).toBe(0)
  } finally {
    now.mockRestore()
  }
})

it('reclaims expired limiter entries at capacity between scheduled sweeps', () => {
  const limiter = authRateLimiter(false)
  const now = vi.spyOn(Date, 'now')
  try {
    now.mockReturnValue(100000)
    expect(limiter('first@example.com', undefined)).toBe(0)
    now.mockReturnValue(110000)
    expect(limiter('expires-next@example.com', undefined)).toBe(0)
    now.mockReturnValue(150000)
    for (let attempt = 0; attempt < 9998; attempt++) {
      expect(limiter(attempt + '@example.com', undefined)).toBe(0)
    }
    now.mockReturnValue(160000)
    expect(limiter('replacement@example.com', undefined)).toBe(0)
    now.mockReturnValue(169000)
    expect(limiter('new@example.com', undefined)).toBe(1)
    now.mockReturnValue(170000)
    expect(limiter('new@example.com', undefined)).toBe(0)
    expect(limiter('still-full@example.com', undefined)).toBe(40)
  } finally {
    now.mockRestore()
  }
})
