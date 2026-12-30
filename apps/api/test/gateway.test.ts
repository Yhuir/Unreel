import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { serve } from '@hono/node-server'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { directEditPlan, PlanFields, type CloudRequest } from '@unreel/core'
import { catalog, photoReuseCases, plan } from '../../../packages/core/test/fixtures.js'
import { SettingsStore } from '../../desktop/src/main/settings.js'
import { createApp } from '../src/routes.js'
import { issueToken } from '../src/auth.js'
import { postCredit } from '../src/credits.js'
import { users, creditLogs } from '../src/db/schema.js'
import { migrationSql } from '../src/db/migrations.js'

const pg = new PGlite()
const db = drizzle(pg)
const env = {
  UNREEL_JWT_SECRET: randomBytes(32).toString('hex'),
  UNREEL_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  ANTIGRAVITY_API_KEY: randomBytes(20).toString('hex'),
  GEMINI_API_KEY: 'unused',
  ANTIGRAVITY_BASE_URL: '',
}
const dir = await mkdtemp(join(tmpdir(), 'unreel-gateway-'))
const image = join(dir, 'private.jpg')
const jpeg = execFileSync('ffmpeg', [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'color=blue:s=480x90',
  '-frames:v',
  '1',
  '-c:v',
  'mjpeg',
  '-f',
  'image2pipe',
  '-',
])
const example: CloudRequest = {
  tier: 'short',
  idempotencyKey: 'example',
  durationSec: 50,
  stylePackId: 'cinematic-memories',
  gradeId: 'south-sun',
  musicTrackId: 'postcards',
  aspectRatio: '16:9',
  targetFps: 30,
  title: null,
  clips: ['a', 'b'].map((id) => ({
    id,
    durationSec: 6,
    fps: 30,
    mark: 'auto',
    orientation: 'landscape',
    voiceSegmentCount: 0,
    day: 1,
    brightness: 0.5,
    sharpness: 0.5,
    motion: 0.5,
    audioActivity: 0.5,
    bestSec: 3,
  })),
  thumbnails: Array(2).fill(jpeg.toString('base64')),
}
let mode = 'ok'
const upstream: { url?: string; auth?: string; body: string }[] = []
function musicResult(mode: string) {
  const cue = { slotId: 'b', trackId: 'gondola' }
  if (mode === 'music') return { ...plan, musicCues: [cue] }
  const opening = { ...plan.shots[0]!, outSec: 3 }
  const shots = [opening, { ...plan.shots[1]!, outSec: mode === 'music-valid' ? 3 : 0.5 }]
  const musicCues = [cue]
  if (mode === 'music-adjacent') {
    shots.push({ ...opening, slotId: 'c', inSec: 3, outSec: 6 })
    musicCues.push({ slotId: 'c', trackId: 'shoreline' })
  }
  return { ...plan, shots, musicCues }
}
const model = createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  upstream.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() })
  if (mode === 'timeout') return
  if (mode === '500') {
    res.writeHead(500).end(env.ANTIGRAVITY_API_KEY)
    return
  }
  if (mode === 'json') {
    res.end('broken ' + env.ANTIGRAVITY_API_KEY)
    return
  }
  if (mode === 'photo-motion' || mode === 'photo-speed') {
    const result = {
      ...plan,
      shots: [
        { ...plan.shots[0], photoMotion: 'zoom-in', speed: mode === 'photo-speed' ? 1.5 : 1 },
        plan.shots[1],
      ],
    }
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }))
    return
  }
  const photoReuse = photoReuseCases.find(({ name }) => name === mode)
  const result = mode.startsWith('music')
    ? musicResult(mode)
    : mode === 'editorial' || mode === 'invalidSplit'
      ? {
          ...plan,
          captions: true,
          previewHook: true,
          copyMode: 'editorial',
          shots: plan.shots.map((s, i) => ({
            ...s,
            role: 'detail',
            layout: 'split-2',
            companionClipIds: [mode === 'invalidSplit' ? 'missing' : i ? 'a' : 'b'],
            chapterTitle: { primary: '第一章' },
            note: { text: '山间' },
          })),
        }
      : mode === 'invalid'
        ? { ...plan, shots: [] }
        : mode === 'range'
          ? { ...plan, shots: plan.shots.map((s) => ({ ...s, outSec: 100 })) }
          : mode === 'echo'
            ? { ...plan, shots: plan.shots.map((s, i) => ({ ...s, slotId: env.ANTIGRAVITY_API_KEY + i })) }
            : mode === 'scene-mismatch'
              ? { ...plan, scenePreset: 'daily-journal' }
              : (photoReuse?.edit ?? plan)
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }))
})
let api: ReturnType<typeof serve>
let app: ReturnType<typeof createApp>
let base: string
beforeAll(async () => {
  await pg.exec(await migrationSql('0001_ledger.sql'))
  await pg.exec(await migrationSql('0002_commercial.sql'))
  await writeFile(image, jpeg)
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const address = model.address()
  if (!address || typeof address === 'string') throw new Error('No upstream port')
  env.ANTIGRAVITY_BASE_URL = 'http://127.0.0.1:' + address.port + '/v1'
  app = createApp(db, env, 1000)
  api = serve({ fetch: (incoming) => app.fetch(incoming), port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false })
  await once(api, 'listening')
  const local = api.address()
  if (!local || typeof local === 'string') throw new Error('No API port')
  base = 'http://127.0.0.1:' + local.port
}, 30000)
afterAll(async () => {
  model.closeAllConnections()
  model.close()
  if (api) await new Promise<void>((resolve) => api.close(() => resolve()))
  await pg.close()
  await rm(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  app = createApp(db, env, 1000)
  mode = 'ok'
  upstream.length = 0
  await pg.exec('TRUNCATE credit_logs, users')
})

const auth = { email: 'Alice@example.com', password: 'not-an-api-key' }
const post = (route: string, value: unknown, headers: Record<string, string> = {}) =>
  fetch(base + '/v1/' + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(value),
  })
function chunked(route: string, body: string, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
    const client = request(
      base + '/v1/' + route,
      {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked', ...headers },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (value: Buffer) => chunks.push(value))
        response.on('error', reject)
        response.on('end', () => {
          try {
            resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) })
          } catch (error) {
            reject(error)
          }
        })
      },
    )
    client.on('error', reject)
    const bytes = Buffer.from(body)
    client.write(bytes.subarray(0, bytes.length - 1))
    client.end(bytes.subarray(-1))
  })
}
const bearer = (token: string) => ({ Authorization: 'Bearer ' + token })
const direct = (token: string, idempotencyKey: string) =>
  post('ai/direct', { ...example, idempotencyKey }, bearer(token))
const me = (token: string) => fetch(base + '/v1/me', { headers: bearer(token) })
const identity = z.strictObject({
  token: z.string(),
  user: z.strictObject({ id: z.uuid(), email: z.email(), credits: z.int() }),
})
async function register() {
  const response = await post('auth/register', auth)
  expect(response.status).toBe(201)
  return identity.parse(await response.json())
}
const orders = (userId: string, orderId = 'one', pack = 'lite') => ({ userId, orderId, pack })
function webhook(body: ReturnType<typeof orders>, signature?: string) {
  const mac = createHmac('sha256', env.UNREEL_WEBHOOK_SECRET).update(JSON.stringify(body)).digest('hex')
  return post('credits/webhook', body, { 'X-Unreel-Signature': signature ?? mac })
}
const logs = () => db.select().from(creditLogs).orderBy(creditLogs.createdAt)

it('checks startup secrets, health, two-table migration and real SQL constraints', async () => {
  expect(() => createApp(db, { ...env, UNREEL_JWT_SECRET: 'x'.repeat(31) })).toThrow('UNREEL_JWT_SECRET')
  expect(() => createApp(db, { ...env, UNREEL_WEBHOOK_SECRET: '' })).toThrow('UNREEL_WEBHOOK_SECRET')
  expect(await (await fetch(base + '/health')).json()).toEqual({ ok: true })
  expect(
    (await pg.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows,
  ).toEqual([{ tablename: 'credit_logs' }, { tablename: 'users' }])
  const { user } = await register()
  await expect(db.update(users).set({ credits: -1 })).rejects.toThrow()
  await expect(
    db.insert(creditLogs).values({
      type: 'grant',
      delta: 10,
      balanceAfter: 10,
      idempotencyKey: 'grant:' + user.id,
      userId: user.id,
    }),
  ).rejects.toThrow()
  await expect(
    db
      .insert(creditLogs)
      .values({ type: 'grant', delta: 10, balanceAfter: 10, idempotencyKey: 'orphan', userId: randomUUID() }),
  ).rejects.toThrow()
  expect((await db.select().from(users))[0]?.credits).toBe(10)
})
it('normalizes email, grants once, checks credentials and rejects expired or forged tokens', async () => {
  const { user, token } = await register()
  expect(user).toMatchObject({ credits: 10, email: 'alice@example.com' })
  expect((await post('auth/register', { ...auth, email: '  ALICE@example.com ' })).status).toBe(409)
  expect((await post('auth/register', { ...auth, password: 'short' })).status).toBe(400)
  expect((await post('auth/login', { ...auth, password: 'wrong-password' })).status).toBe(401)
  expect((await post('auth/login', { ...auth, email: 'absent@example.com' })).status).toBe(401)
  const login = identity.parse(await (await post('auth/login', { ...auth, email: user.email })).json())
  expect(login.user).toEqual(user)
  for (const bad of [
    '',
    'bad',
    token.slice(0, -2) + '!!',
    issueToken(user.id, randomUUID()),
    issueToken(user.id, env.UNREEL_JWT_SECRET, 0),
  ]) {
    expect((await me(bad)).status).toBe(401)
    expect((await direct(bad, 'forged')).status).toBe(401)
  }
  expect(await (await me(login.token)).json()).toEqual({
    user: {
      ...user,
      status: 'active',
      plan: 'free',
      subscriptionStatus: 'none',
      subscriptionRenewsAt: null,
      hasBillingCustomer: false,
    },
    logs: [
      expect.objectContaining({
        type: 'grant',
        delta: 10,
        balanceAfter: 10,
        idempotencyKey: 'grant:' + user.id,
      }),
    ],
  })
  expect((await db.select().from(users))[0]!.passwordHash).not.toContain(auth.password)
})
it.each([
  ['natural-film', 'south-sun'],
  ['warm-nostalgia', 'warm-caramel'],
  ['south-sun', 'south-sun'],
  ['warm-caramel', 'warm-caramel'],
  ['moody-film', 'moody-film'],
  ['crisp-urban', 'crisp-urban'],
])('directs with the canonical grade but returns %s to the paying client', async (gradeId, expected) => {
  const { token } = await register()
  const response = await post('ai/direct', { ...example, gradeId }, bearer(token))
  expect(response.status).toBe(200)
  expect(upstream).toHaveLength(1)
  const prompt = JSON.parse(upstream[0]!.body).messages[0].content[0].text as string
  expect(prompt).toContain(`"gradeId":"${expected}"`)
  expect(await response.json()).toMatchObject({ plan: { gradeId }, credits: 0 })
  expect((await logs()).map((l) => [l.type, l.delta, l.balanceAfter])).toEqual([
    ['grant', 10, 10],
    ['charge', -10, 0],
  ])
})
it('allows exactly two of ten simultaneous short plans from 25 credits and reconciles every entry', async () => {
  const { user, token } = await register()
  await db.transaction(async (tx) => {
    await tx.update(users).set({ credits: 25 }).where(eq(users.id, user.id))
    await tx
      .insert(creditLogs)
      .values({ type: 'grant', delta: 15, balanceAfter: 25, idempotencyKey: 'fixture', userId: user.id })
  })
  const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => direct(token, 'job-' + i)))
  expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 402, 402, 402, 402, 402, 402, 402, 402])
  expect(upstream).toHaveLength(2)
  const entries = await logs()
  expect(entries.map((l) => [l.type, l.delta, l.balanceAfter])).toEqual([
    ['grant', 10, 10],
    ['grant', 15, 25],
    ['charge', -10, 15],
    ['charge', -10, 5],
  ])
  expect(
    entries
      .slice(2)
      .map((l) => l.idempotencyKey)
      .sort(),
  ).toEqual(replies.flatMap((r, i) => (r.ok ? ['charge:' + user.id + ':job-' + i] : [])).sort())
  expect(await (await me(token)).json()).toMatchObject({ user: { credits: 5 } })
})
it('deduplicates a charge even under concurrent replay with surplus balance', async () => {
  const { user, token } = await register()
  expect((await webhook(orders(user.id))).status).toBe(200)
  const replies = await Promise.all(Array.from({ length: 4 }, () => direct(token, 'same')))
  expect(replies.map((r) => r.status).sort()).toEqual([200, 409, 409, 409])
  expect(upstream).toHaveLength(1)
  expect(await (await me(token)).json()).toMatchObject({ user: { credits: 50 } })
  expect(await logs()).toHaveLength(3)
})
it.each(['500', 'timeout', 'json', 'invalid', 'range', 'echo'])(
  'refunds %s once without leaking the upstream key',
  async (failure) => {
    mode = failure
    const { user, token } = await register()
    const response = await direct(token, 'fail')
    expect(response.status).toBe(failure === 'timeout' ? 504 : 502)
    expect(await response.text()).not.toContain(env.ANTIGRAVITY_API_KEY)
    expect((await direct(token, 'fail')).status).toBe(409)
    expect(upstream).toHaveLength(1)
    await Promise.all([1, 2].map(() => postCredit(db, user.id, { type: 'refund', key: 'fail' })))
    await expect(postCredit(db, user.id, { type: 'refund', key: 'missing' })).rejects.toThrow(
      'missing_charge',
    )
    expect(await (await me(token)).json()).toMatchObject({ user: { credits: 10 } })
    expect((await logs()).map((l) => [l.idempotencyKey, l.delta, l.balanceAfter])).toEqual([
      ['grant:' + user.id, 10, 10],
      ['charge:' + user.id + ':fail', -10, 0],
      ['refund:' + user.id + ':fail', 10, 10],
    ])
  },
)
it('authenticates raw webhook bytes and books each package only once, returning the latest 20 logs', async () => {
  const { user, token } = await register()
  const value = orders(user.id)
  for (const bad of ['', 'garbage', '0'.repeat(64)]) expect((await webhook(value, bad)).status).toBe(401)
  expect((await webhook({ ...value, pack: 'other' })).status).toBe(400)
  expect((await Promise.all([webhook(value), webhook(value)])).map((r) => r.status)).toEqual([200, 200])
  expect((await webhook({ ...value, pack: 'plus' })).status).toBe(409)
  for (const pack of ['plus', 'pro']) expect((await webhook(orders(user.id, pack, pack))).status).toBe(200)
  expect((await logs()).map((l) => [l.delta, l.balanceAfter])).toEqual([
    [10, 10],
    [50, 60],
    [150, 210],
    [350, 560],
  ])
  for (let i = 0; i < 20; i++) expect((await webhook(orders(user.id, 'order-' + i))).status).toBe(200)
  const result = z
    .object({ logs: z.array(z.object({ balanceAfter: z.int() })) })
    .parse(await (await me(token)).json())
  expect(result.logs.map((l) => l.balanceAfter)).toEqual(Array.from({ length: 20 }, (_, i) => 1560 - i * 50))
})
it('rejects paths, GPS, tier mismatch, invalid or excessive images and oversized requests before charging', async () => {
  const { token } = await register()
  for (const extra of [
    { path: '/private/movie.mov' },
    { title: 'C:\\Users\\file' },
    { title: '/private/movie.mov' },
    { musicTrackId: 'not-in-library' },
    { musicTrackId: '../postcards' },
    { clips: [{ ...example.clips[0], path: '/private' }, example.clips[1]] },
    { clips: example.clips.map((c) => ({ ...c, gps: [1, 2] })) },
    { clips: example.clips.map((c) => ({ ...c, id: '/private/' + c.id })) },
    { durationSec: 210 },
    { thumbnails: ['', ''] },
    { thumbnails: Array(25).fill(example.thumbnails[0]) },
    { thumbnails: [Buffer.from('not an image').toString('base64'), example.thumbnails[1]] },
  ])
    expect((await post('ai/direct', { ...example, ...extra }, bearer(token))).status).toBe(400)
  expect((await post('ai/direct', 'a'.repeat(12 * 1024 * 1024), bearer(token))).status).toBe(413)
  expect(upstream).toHaveLength(0)
  expect(await logs()).toHaveLength(1)
})
it('runs desktop settings and core over HTTP with a local gateway and Antigravity, including refund and logout', async () => {
  const path = join(dir, 'settings.json')
  const store = new SettingsStore(path, {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => Buffer.from(value).reverse(),
    decryptStringAsync: async (value) => ({
      result: Buffer.from(value).reverse().toString(),
      shouldReEncrypt: false,
    }),
  })
  const request = { type: 'auth', action: 'register', cloud: base, ...auth } as const
  const settings = await store.authenticate(request)
  expect(settings.account?.credits).toBe(10)
  const prefs = { director: 'cloud', cloud: base, base: '', protocol: 'openai' } as const
  await store.save(prefs)
  const connection = await store.connection()
  const token = connection.cloud!.token
  expect(JSON.stringify(settings)).not.toContain(token)
  expect(await readFile(path, 'utf8')).not.toContain(token)
  const source = {
    ...catalog,
    assets: catalog.assets.map((a) => ({ ...a, thumbnail: a.mark === 'exclude' ? 'never-read' : image })),
  }
  const balances: number[] = []
  const result = await directEditPlan(source, { ...connection, onCredits: (value) => balances.push(value) })
  expect(result).toEqual(plan)
  expect(balances).toEqual([0])
  expect((await store.read()).account?.credits).toBe(0)
  expect(upstream[0]).toMatchObject({
    url: '/v1/chat/completions',
    auth: 'Bearer ' + env.ANTIGRAVITY_API_KEY,
  })
  expect(upstream[0]!.body).not.toMatch(/private|GPS-family|never-read|2024-05-12/)
  expect(upstream[0]!.body).not.toContain(token)
  expect(upstream[0]!.body.match(/data:image\/jpeg;base64,/g)).toHaveLength(2)
  await expect(directEditPlan(source, await store.connection())).rejects.toMatchObject({ status: 402 })
  await webhook(orders(settings.account!.id))
  mode = '500'
  await expect(
    directEditPlan(source, { ...(await store.connection()), durationSec: 210 }),
  ).rejects.toMatchObject({ status: 502, refunded: true })
  expect((await store.read()).account?.credits).toBe(50)
  expect((await logs()).slice(-2).map((l) => [l.tier, l.delta])).toEqual([
    ['long', -45],
    ['long', 45],
  ])
  await store.logout()
  await expect(store.connection()).rejects.toThrow('登录')
  expect((await store.authenticate({ ...request, action: 'login' })).account?.credits).toBe(50)
  await store.save({ ...prefs, director: 'local', cloud: 'https://example.com' })
  expect((await store.read()).hasSession).toBeUndefined()
})

it('rolls back both new accounts and balance changes when the log insert fails', async () => {
  await pg.exec("ALTER TABLE credit_logs ADD CONSTRAINT reject_fixture CHECK (type <> 'grant')")
  try {
    const response = await post('auth/register', auth)
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'internal_error' })
    expect(await db.select().from(users)).toHaveLength(0)
  } finally {
    await pg.exec('ALTER TABLE credit_logs DROP CONSTRAINT reject_fixture')
  }
  const { token } = await register()
  await pg.exec("ALTER TABLE credit_logs ADD CONSTRAINT reject_fixture CHECK (type <> 'charge')")
  try {
    expect((await direct(token, 'rollback')).status).toBe(500)
    expect(await (await me(token)).json()).toMatchObject({ user: { credits: 10 } })
    expect(await logs()).toHaveLength(1)
    expect(upstream).toHaveLength(0)
  } finally {
    await pg.exec('ALTER TABLE credit_logs DROP CONSTRAINT reject_fixture')
  }
})

it('refunds a client disconnect after charging and preserves a concurrent top-up', async () => {
  mode = 'timeout'
  const { token, user } = await register()
  const abort = new AbortController()
  const called = once(model, 'request')
  const response = fetch(base + '/v1/ai/direct', {
    method: 'POST',
    body: JSON.stringify(example),
    signal: abort.signal,
    headers: { ...bearer(token), 'Content-Type': 'application/json' },
  })
  await called
  expect((await webhook(orders(user.id))).status).toBe(200)
  abort.abort()
  await expect(response).rejects.toMatchObject({ name: 'AbortError' })
  await expect
    .poll(async () => (await logs()).map((l) => [l.type, l.balanceAfter]), { timeout: 3000 })
    .toEqual([
      ['grant', 10],
      ['charge', 0],
      ['purchase', 50],
      ['refund', 60],
    ])
  expect(await (await me(token)).json()).toMatchObject({ user: { credits: 60 } })
})

it('accepts chunked account, signed webhook and director requests over HTTP', async () => {
  const result = await chunked('auth/register', JSON.stringify(auth))
  expect(result.status).toBe(201)
  const { user, token } = identity.parse(result.body)
  const login = JSON.stringify(auth).padEnd(64 * 1024)
  expect((await chunked('auth/login', login)).status).toBe(200)
  const body = JSON.stringify(orders(user.id), null, 2) + '\n'
  const signature = createHmac('sha256', env.UNREEL_WEBHOOK_SECRET).update(body).digest('hex')
  const headers = { 'X-Unreel-Signature': signature }
  expect((await chunked('credits/webhook', body.trim(), headers)).status).toBe(401)
  expect(await chunked('credits/webhook', body, headers)).toEqual({ status: 200, body: { credits: 60 } })
  expect(await chunked('ai/direct', JSON.stringify(example), bearer(token))).toEqual({
    status: 200,
    body: { plan, credits: 50 },
  })
  expect(upstream).toHaveLength(1)
  expect((await logs()).map((l) => l.balanceAfter)).toEqual([10, 60, 50])
})
it('counts chunked bytes and enforces each limit before parsing or booking', async () => {
  const { token } = await register()
  for (const route of ['auth/register', 'auth/login', 'credits/webhook', 'ai/direct']) {
    const limit = route === 'ai/direct' ? 12 * 1024 * 1024 : 64 * 1024
    const body = 'é'.repeat(limit / 2) + '!'
    expect(await chunked(route, body, bearer(token))).toEqual({
      status: 413,
      body: { error: 'payload_too_large' },
    })
    const fixed = await post(route, body, bearer(token))
    expect(fixed.status).toBe(413)
  }
  expect(upstream).toHaveLength(0)
  expect(await logs()).toHaveLength(1)
})
it('cancels a chunked director request and refunds before the upstream timeout', async () => {
  mode = 'timeout'
  const { token } = await register()
  const abort = new AbortController()
  const called = once(model, 'request')
  const response = chunked('ai/direct', JSON.stringify(example), bearer(token), abort.signal)
  await Promise.race([
    called,
    response.then((result) => {
      throw new Error('Premature response ' + result.status)
    }),
  ])
  abort.abort()
  await expect(response).rejects.toMatchObject({ name: 'AbortError' })
  await expect
    .poll(async () => (await logs()).map((l) => [l.type, l.balanceAfter]), { timeout: 800 })
    .toEqual([
      ['grant', 10],
      ['charge', 0],
      ['refund', 10],
    ])
  expect(await (await me(token)).json()).toMatchObject({ user: { credits: 10 } })
})

it('requires distinct 32-byte secrets without surrounding whitespace', () => {
  for (const field of ['UNREEL_JWT_SECRET', 'UNREEL_WEBHOOK_SECRET'] as const) {
    for (const value of [undefined, 'x'.repeat(31), ' ' + env[field], env[field] + '\n']) {
      expect(() => createApp(db, { ...env, [field]: value })).toThrow(field)
    }
    expect(() => createApp(db, { ...env, [field]: 'é'.repeat(16) })).not.toThrow()
  }
  expect(() => createApp(db, { ...env, UNREEL_WEBHOOK_SECRET: env.UNREEL_JWT_SECRET })).toThrow('must differ')
})

it('preflights missing and invalid upstream settings before charging', async () => {
  const { token } = await register()
  for (const config of [
    { ANTIGRAVITY_API_KEY: undefined, GEMINI_API_KEY: undefined },
    { ANTIGRAVITY_BASE_URL: undefined },
    { ANTIGRAVITY_BASE_URL: 'http://unsafe.example' },
    { ANTIGRAVITY_API_PROTOCOL: 'invalid' },
    { ANTIGRAVITY_MODEL_L2: '  ' },
  ]) {
    const app = createApp(db, { ...env, ...config })
    const response = await app.request('/v1/ai/direct', {
      method: 'POST',
      headers: bearer(token),
      body: JSON.stringify(example),
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'director_unconfigured' })
  }
  expect(upstream).toHaveLength(0)
  expect(await logs()).toHaveLength(1)
  expect(await (await me(token)).json()).toMatchObject({ user: { credits: 10 } })
})

it('uses only the gateway deadline on managed model requests', async () => {
  const { token } = await register()
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  try {
    expect((await direct(token, 'deadline')).status).toBe(200)
    expect(timeout).toHaveBeenCalledWith(1000)
    expect(timeout).not.toHaveBeenCalledWith(60000)
  } finally {
    timeout.mockRestore()
  }
})

it('projects v2 upstream output to a strict old client and transmits v2 preferences to the director', async () => {
  mode = 'editorial'
  const { token, user } = await register()
  const legacy = await direct(token, 'legacy')
  expect(legacy.status).toBe(200)
  expect(await legacy.json()).toEqual({ plan, credits: 0 })
  await webhook(orders(user.id))
  const next = await post(
    'ai/direct',
    { ...example, previewHook: false, copyMode: 'chapters', allowSplits: false },
    bearer(token),
  )
  expect(next.status).toBe(200)
  const response = await next.json()
  expect(response.plan).toEqual({
    ...plan,
    previewHook: false,
    copyMode: 'chapters',
    shots: plan.shots.map((s) => ({ ...s, role: 'detail', chapterTitle: { primary: '第一章' } })),
  })
  const prompt = JSON.parse(upstream[1]!.body).messages[0].content[0].text as string
  expect(prompt).toContain('"allowSplits":false')
  expect(prompt).toContain('"windThreshold":0.45')
})

it('preserves strict legacy responses and applies a new scene across the desktop cloud request', async () => {
  mode = 'scene-mismatch'
  const { token, user } = await register()
  const legacy = await direct(token, 'legacy-scene')
  expect(legacy.status).toBe(200)
  const legacyReply = await legacy.json()
  expect(PlanFields.omit({ scenePreset: true }).parse(legacyReply.plan)).toEqual(plan)
  expect(legacyReply.plan).not.toHaveProperty('scenePreset')
  expect(legacyReply.credits).toBe(0)

  await webhook(orders(user.id))
  const mixed = {
    ...catalog,
    assets: catalog.assets.map((a) => ({ ...a, thumbnail: image, ...(a.id === 'b' && { kind: 'photo' as const }) })),
  }
  const response = await directEditPlan(mixed, {
    director: 'cloud',
    scenePreset: 'cafe-food',
    cloud: { url: base, token, idempotencyKey: 'cafe-scene' },
  })
  expect(response).toMatchObject({
    scenePreset: 'cafe-food',
    gradeId: 'warm-caramel',
    musicTrackId: 'coexistenz',
    copyMode: 'editorial',
    previewHook: false,
  })
  const prompt: string = JSON.parse(upstream[1]!.body).messages[0].content[0].text
  expect(prompt).toContain('"scenePreset":"cafe-food"')
  expect(prompt).toContain('Follow preparation through serving')
  expect(prompt).toContain('## Photo rhythm')
  expect(prompt).toContain('magazine-splits')
  expect(prompt).toContain('typography-and-copy')
})

it('charges normally for ignored invalid companions on v1 and split-disabled requests, refunding enabled splits', async () => {
  mode = 'invalidSplit'
  const { token, user } = await register()
  const legacy = await direct(token, 'legacy-invalid')
  expect(legacy.status).toBe(200)
  expect(await legacy.json()).toEqual({ plan, credits: 0 })
  const prompt = JSON.parse(upstream[0]!.body).messages[0].content[0].text as string
  for (const field of ['"allowSplits":false', '"copyMode":"minimal"', '"previewHook":false'])
    expect(prompt).toContain(field)
  await webhook(orders(user.id))
  const send = (allowSplits: boolean) =>
    post(
      'ai/direct',
      {
        ...example,
        idempotencyKey: 'split-' + allowSplits,
        allowSplits,
        copyMode: 'chapters',
        previewHook: false,
      },
      bearer(token),
    )
  const disabled = await send(false)
  expect(disabled.status).toBe(200)
  expect((await disabled.json()).plan.shots).toEqual(
    plan.shots.map((s) => ({ ...s, role: 'detail', chapterTitle: { primary: '第一章' } })),
  )
  expect((await logs()).map((l) => l.type)).toEqual(['grant', 'charge', 'purchase', 'charge'])
  expect((await send(true)).status).toBe(502)
  expect((await logs()).map((l) => l.type)).toEqual([
    'grant',
    'charge',
    'purchase',
    'charge',
    'charge',
    'refund',
  ])
})

it('validates music metadata before charging, forwards timing and gates cues on client support', async () => {
  const { user, token } = await register()
  const musicMeta = {
    id: 'local-song',
    title: 'Summer',
    bpm: 96,
    durationSec: 160,
    sections: { intro: 0, build: 15, climax: 70, outro: 142 },
    mood: 'quiet',
  }
  const body = { ...example, musicTrackId: musicMeta.id }
  for (const invalid of [
    { path: '/private/audio.wav' },
    { bytes: 'AAAA' },
    { beatsSec: [0, 1] },
    { id: 'other' },
    { title: 'C:\\Music\\track.mp3' },
    { bpm: 200 },
    { sections: { ...musicMeta.sections, outro: 200 } },
  ]) {
    expect(
      (await post('ai/direct', { ...body, musicMeta: { ...musicMeta, ...invalid } }, bearer(token))).status,
    ).toBe(400)
  }
  expect(await logs()).toHaveLength(1)
  expect(upstream).toHaveLength(0)
  mode = 'music-valid'
  const result = await post('ai/direct', { ...body, musicMeta }, bearer(token))
  expect(result.status).toBe(200)
  expect(await result.json()).toMatchObject({
    credits: 0,
    plan: { musicTrackId: 'local-song', musicCues: [{ slotId: 'b', trackId: 'gondola' }] },
  })
  const prompt = JSON.parse(upstream[0]!.body).messages[0].content[0].text as string
  expect(JSON.parse(prompt.split('\n').at(-2)!).musicMeta).toEqual(musicMeta)
  await webhook(orders(user.id))
  mode = 'music'
  for (const musicTrackId of ['shoreline', 'postcards', 'street-at-night']) {
    const old = await post(
      'ai/direct',
      { ...example, musicTrackId, copyMode: 'chapters', idempotencyKey: 'old-' + musicTrackId },
      bearer(token),
    )
    expect(old.status).toBe(200)
    expect((await old.json()).plan).toEqual({ ...plan, copyMode: 'chapters', musicTrackId })
  }
})

it.each(['music-tail', 'music-adjacent'])(
  'refunds a director plan with an unusable cue (%s)',
  async (failure) => {
    mode = failure
    const { token, user } = await register()
    const musicMeta = {
      id: example.musicTrackId,
      bpm: 150,
      durationSec: 136,
      sections: { intro: 0, build: 15, climax: 70, outro: 120 },
    }
    const response = await post('ai/direct', { ...example, musicMeta }, bearer(token))
    expect(upstream).toHaveLength(1)
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: 'director_failed_refunded' })
    expect((await logs()).map((l) => [l.idempotencyKey, l.delta, l.balanceAfter])).toEqual([
      ['grant:' + user.id, 10, 10],
      ['charge:' + user.id + ':example', -10, 0],
      ['refund:' + user.id + ':example', 10, 10],
    ])
    expect(await (await me(token)).json()).toMatchObject({ user: { credits: 10 } })
  },
)

it('keeps bounded speech timing metadata and client-owned captions across the gateway', async () => {
  const { token } = await register()
  const body = {
    ...example,
    captions: true,
    clips: example.clips.map((c) => ({ ...c, speechSpans: [[1, 2.5]] })),
  }
  for (const speechSpans of [[[1, 7]], [[2, 1]], Array(65).fill([0, 1]), [[1, 2, 'private']]]) {
    const invalid = await post(
      'ai/direct',
      { ...body, clips: body.clips.map((c) => ({ ...c, speechSpans })) },
      bearer(token),
    )
    expect(invalid.status).toBe(400)
  }
  expect(upstream).toHaveLength(0)
  const response = await post('ai/direct', body, bearer(token))
  expect(response.status).toBe(200)
  const result = await response.json()
  expect(result.plan.captions).toBe(true)
  expect(result.plan.shots[0].inSec).toBeCloseTo(0.5)
  expect(result.plan.shots[0].outSec).toBeCloseTo(2.5)
  const prompt = JSON.parse(upstream[0]!.body).messages[0].content[0].text as string
  expect(prompt).toContain('"speechSpans":[[1,2.5]]')
})

it('returns a valid full-length trim at the last available speech boundary', async () => {
  const { token } = await register()
  const durationSec = 5.99999995
  const body = {
    ...example,
    captions: true,
    clips: example.clips.map((c) => ({ ...c, durationSec, speechSpans: [[4, durationSec]] })),
  }
  const response = await post('ai/direct', body, bearer(token))
  expect(response.status).toBe(200)
  const { plan: edit } = await response.json()
  expect(edit.shots).toHaveLength(2)
  for (const shot of edit.shots) {
    expect(shot.inSec).toBe(durationSec - 2)
    expect(shot.outSec).toBe(durationSec)
    expect(shot.outSec - shot.inSec).toBe(2)
  }
})

it('preserves photo motion for mixed clients, projects legacy plans, and refunds illegal photo speed', async () => {
  mode = 'photo-motion'
  const { token, user } = await register()
  const old = await direct(token, 'photo-legacy')
  expect(old.status).toBe(200)
  expect(await old.json()).toEqual({ plan, credits: 0 })
  await webhook(orders(user.id))
  const clips = example.clips.map((a, i) =>
    i === 0 ? { ...a, kind: 'photo', motion: 0, audioActivity: 0, bestSec: 0 } : { ...a, kind: 'video' },
  )
  const mixed = await post('ai/direct', { ...example, clips, idempotencyKey: 'photo-modern' }, bearer(token))
  expect(mixed.status).toBe(200)
  expect((await mixed.json()).plan.shots[0]).toMatchObject({
    photoMotion: 'zoom-in',
    speed: 1,
  })
  expect(upstream[1]!.body).toContain('photoMotion')
  mode = 'photo-speed'
  const invalid = await post('ai/direct', { ...example, clips, idempotencyKey: 'photo-speed' }, bearer(token))
  expect(invalid.status).toBe(502)
  expect(await invalid.json()).toEqual({ error: 'director_failed_refunded' })
  expect((await logs()).at(-1)?.type).toBe('refund')
  const exif = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1]), jpeg.subarray(2)])
  const badMetadata = await post(
    'ai/direct',
    {
      ...example,
      clips,
      idempotencyKey: 'photo-exif',
      thumbnails: [exif.toString('base64'), example.thumbnails[1]],
    },
    bearer(token),
  )
  expect(badMetadata.status).toBe(400)
  expect(upstream).toHaveLength(3)
})

it.each(photoReuseCases)('refunds a plan with a repeated photo ($name)', async ({ name, edit }) => {
  mode = name
  const { token, user } = await register()
  const first = example.clips[0]!
  const videoClips = [...example.clips, { ...first, id: 'c' }].map((a) => ({ ...a, kind: 'video' }))
  const request = {
    ...example,
    allowSplits: true,
    thumbnails: [...example.thumbnails, example.thumbnails[0]],
  }
  const repeated = await post(
    'ai/direct',
    {
      ...request,
      idempotencyKey: name,
      clips: [{ ...first, kind: 'photo', motion: 0, audioActivity: 0, bestSec: 0 }, ...videoClips.slice(1)],
    },
    bearer(token),
  )
  expect(repeated.status).toBe(502)
  expect(await repeated.json()).toEqual({ error: 'director_failed_refunded' })
  expect((await logs()).map((row) => [row.type, row.delta])).toEqual([
    ['grant', user.credits],
    ['charge', -user.credits],
    ['refund', user.credits],
  ])
  expect((await (await me(token)).json()).user.credits).toBe(user.credits)
  const video = await post(
    'ai/direct',
    { ...request, idempotencyKey: name + '-video', clips: videoClips },
    bearer(token),
  )
  expect(video.status).toBe(200)
  expect((await video.json()).plan.shots).toEqual(edit.shots)
})
