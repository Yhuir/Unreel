import { Hono } from 'hono'
import { desc, eq, getTableColumns } from 'drizzle-orm'
import { z } from 'zod'
import { musicCatalog, CloudRequestSchema, prepareCloudDirector } from '@unreel/core'
import {
  adminAuthenticator,
  authRateLimiter,
  credentials,
  issueToken,
  login,
  publicFields,
  register,
  requireActive,
  resolveUser,
} from './auth.js'
import { bridgeWebhook, checkoutInput, lemonSqueezy } from './billing.js'
import { ApiError, postCredit } from './credits.js'
import { accountStatuses, creditLogs, users, type Database } from './db/schema.js'
import { parse, readBody } from './http.js'

const adminNote = z.string().trim().min(1).max(200)
const adjustment = z.strictObject({
  userId: z.uuid(),
  delta: z
    .int()
    .min(-10000)
    .max(10000)
    .refine((value) => value !== 0),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  note: adminNote,
})
const accountStatus = z.strictObject({ status: z.enum(accountStatuses), note: adminNote.optional() })
const { note: _auditNote, clawbackRequestHash: _requestHash, ...publicLogs } = getTableColumns(creditLogs)
const accountLimit = 64 * 1024
const directorLimit = 12 * 1024 * 1024

function readSecret(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]
  if (!value || value !== value.trim() || Buffer.byteLength(value) < 32)
    throw new Error(name + ' requires at least 32 bytes without surrounding whitespace')
  return value
}

export function createApp(db: Database, env: NodeJS.ProcessEnv, timeoutMs = 60000, lemonApiBase?: string) {
  const used = new Map<string, string>()
  const loadSecret = (name: string, optional = false) => {
    if (optional && !env[name]) return
    const value = readSecret(env, name)
    const previous = used.get(value)
    if (previous) throw new Error(name + ' must differ from ' + previous)
    used.set(value, name)
    return value
  }
  const secret = loadSecret('UNREEL_JWT_SECRET')!
  const webhook = loadSecret('UNREEL_WEBHOOK_SECRET')!
  const admin = adminAuthenticator(loadSecret('UNREEL_ADMIN_SECRET', true))
  const billing = lemonSqueezy(db, env, loadSecret('UNREEL_LEMONSQUEEZY_WEBHOOK_SECRET', true), lemonApiBase)
  const trustProxy = env.TRUST_PROXY === 'true'
  const authLimit = authRateLimiter(trustProxy)

  const app = new Hono()
  app.onError((error, c) =>
    error instanceof ApiError
      ? c.json({ error: error.message }, error.status)
      : c.json({ error: 'internal_error' }, 500),
  )
  app.use('/v1/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })
  app.get('/health', (c) => c.json({ ok: true }))
  for (const action of ['register', 'login'] as const) {
    app.post('/v1/auth/' + action, async (c) => {
      const value = parse((await readBody(c.req.raw, accountLimit)).toString(), credentials)
      const retry = authLimit(value.email, trustProxy ? c.req.header('X-Forwarded-For') : undefined)
      if (retry) {
        c.header('Retry-After', String(retry))
        throw new ApiError(429, 'rate_limited')
      }
      const user = await (action === 'login' ? login : register)(db, value)
      return c.json({ user, token: issueToken(user.id, secret) }, action === 'register' ? 201 : 200)
    })
  }
  app.get('/v1/me', async (c) => {
    return db.transaction(async (tx) => {
      const { externalCustomerId: _privateId, ...user } = await resolveUser(
        tx,
        c.req.header('Authorization'),
        secret,
        true,
      )
      const logs = await tx
        .select(publicLogs)
        .from(creditLogs)
        .where(eq(creditLogs.userId, user.id))
        .orderBy(desc(creditLogs.createdAt), desc(creditLogs.id))
        .limit(20)
      return c.json({ user, logs })
    })
  })
  app.post('/v1/credits/webhook', async (c) => {
    const raw = await readBody(c.req.raw, accountLimit)
    const credits = await bridgeWebhook(db, raw, c.req.header('X-Unreel-Signature') ?? '', webhook)
    return c.json({ credits })
  })
  app.get('/v1/billing/catalog', (c) => c.json({ products: billing.catalog() }))
  app.post('/v1/billing/webhooks/lemonsqueezy', async (c) => {
    const raw = await readBody(c.req.raw, accountLimit)
    return c.json(await billing.webhook(raw, c.req.header('X-Signature') ?? ''))
  })
  app.post('/v1/billing/checkout', async (c) => {
    const user = await resolveUser(db, c.req.header('Authorization'), secret)
    requireActive(user)
    const { product } = parse((await readBody(c.req.raw, accountLimit)).toString(), checkoutInput)
    return c.json({ url: billing.checkout(product, user).href })
  })
  app.post('/v1/billing/portal', async (c) => {
    const user = await resolveUser(db, c.req.header('Authorization'), secret)
    if (!user.externalCustomerId) throw new ApiError(404, 'no_subscription')
    return c.json({ url: (await billing.portal(user.externalCustomerId)).href })
  })
  app.use('/v1/admin/*', async (c, next) => {
    admin(c.req.header('Authorization'))
    await next()
  })
  app.post('/v1/admin/credits/adjust', async (c) => {
    const value = parse((await readBody(c.req.raw, accountLimit)).toString(), adjustment)
    const credits = await postCredit(db, value.userId, {
      type: 'admin_adjust',
      key: 'admin:' + value.idempotencyKey,
      delta: value.delta,
      note: value.note,
    })
    return c.json({ credits })
  })
  app.post('/v1/admin/users/:id/status', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'))
    if (!id.success) throw new ApiError(400, 'invalid_request')
    const value = parse((await readBody(c.req.raw, accountLimit)).toString(), accountStatus)
    const [user] = await db
      .update(users)
      .set({ status: value.status })
      .where(eq(users.id, id.data))
      .returning(publicFields)
    if (!user) throw new ApiError(404, 'user_not_found')
    console.info(JSON.stringify({ event: 'admin_user_status', userId: user.id, ...value }))
    return c.json({ user })
  })
  app.post('/v1/ai/direct', async (c) => {
    const user = await resolveUser(db, c.req.header('Authorization'), secret)
    requireActive(user)
    // Old clients validate the returned plan against their local palette names.
    // The director also omits photoMotion for clients that do not send media kinds.
    const raw = parse(
      (await readBody(c.req.raw, directorLimit)).toString(),
      z.looseObject({ gradeId: z.string() }),
    )
    const parsed = CloudRequestSchema.safeParse(raw)
    if (!parsed.success) throw new ApiError(400, 'invalid_request')
    const input = parsed.data
    if (!musicCatalog().find(input.musicTrackId) && !input.musicMeta) throw new ApiError(400, 'invalid_request')
    let directCloudRequest: ReturnType<typeof prepareCloudDirector>
    try {
      directCloudRequest = prepareCloudDirector(env)
    } catch {
      throw new ApiError(503, 'director_unconfigured')
    }
    const { idempotencyKey: key, tier } = input
    const credits = await postCredit(db, user.id, { type: 'charge', key, tier })
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([timeout, c.req.raw.signal])
    try {
      const plan = await directCloudRequest(input, signal)
      signal.throwIfAborted()
      return c.json({ plan: { ...plan, gradeId: raw.gradeId }, credits })
    } catch {
      const timedOut = timeout.aborted
      await postCredit(db, user.id, { type: 'refund', key })
      throw timedOut
        ? new ApiError(504, 'director_timeout_refunded')
        : new ApiError(502, 'director_failed_refunded')
    }
  })
  return app
}
