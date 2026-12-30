import { Hono } from 'hono'
import { desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { musicCatalog, CloudRequestSchema, prepareCloudDirector } from '@unreel/core'
import { authenticate, credentials, issueToken, login, publicFields, register, verifyMac } from './auth.js'
import { ApiError, packs, postCredit } from './credits.js'
import { creditLogs, users, type Database } from './db/schema.js'

const order = z.strictObject({
  orderId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  userId: z.uuid(),
  pack: z.enum(Object.keys(packs) as (keyof typeof packs)[]),
})
const accountLimit = 64 * 1024
const directorLimit = 12 * 1024 * 1024

// Read the original stream once. Webhook signatures cover the exact bytes on the wire.
async function readBody(request: Request, limit: number) {
  if (Number(request.headers.get('content-length')) > limit) throw new ApiError(413, 'payload_too_large')
  const reader = request.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  let size = 0
  let buffer = Buffer.alloc(0)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return buffer.subarray(0, size)
      const next = size + value.byteLength
      if (next > limit) {
        await reader.cancel()
        throw new ApiError(413, 'payload_too_large')
      }
      if (next > buffer.length) {
        const grown = Buffer.alloc(Math.min(limit, Math.max(next, buffer.length * 2)))
        buffer.copy(grown, 0, 0, size)
        buffer = grown
      }
      buffer.set(value, size)
      size = next
    }
  } finally {
    reader.releaseLock()
  }
}

function readSecret(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]
  if (!value || value !== value.trim() || Buffer.byteLength(value) < 32)
    throw new Error(name + ' requires at least 32 bytes without surrounding whitespace')
  return value
}

function parse<T>(body: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(body))
  } catch {
    throw new ApiError(400, 'invalid_request')
  }
}
export function createApp(db: Database, env: NodeJS.ProcessEnv, timeoutMs = 60000) {
  const secret = readSecret(env, 'UNREEL_JWT_SECRET')
  const webhook = readSecret(env, 'UNREEL_WEBHOOK_SECRET')
  if (secret === webhook) throw new Error('UNREEL_WEBHOOK_SECRET must differ from UNREEL_JWT_SECRET')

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
      const user = await (action === 'login' ? login : register)(db, value)
      return c.json({ user, token: issueToken(user.id, secret) }, action === 'register' ? 201 : 200)
    })
  }
  app.get('/v1/me', async (c) => {
    const userId = authenticate(c.req.header('Authorization'), secret)
    return db.transaction(async (tx) => {
      const [user] = await tx.select(publicFields).from(users).where(eq(users.id, userId)).for('share')
      if (!user) throw new ApiError(401, 'invalid_token')
      const logs = await tx
        .select()
        .from(creditLogs)
        .where(eq(creditLogs.userId, userId))
        .orderBy(desc(creditLogs.createdAt), desc(creditLogs.id))
        .limit(20)
      return c.json({ user, logs })
    })
  })
  app.post('/v1/credits/webhook', async (c) => {
    const raw = await readBody(c.req.raw, accountLimit)
    if (!verifyMac(webhook, raw, c.req.header('X-Unreel-Signature') ?? ''))
      throw new ApiError(401, 'invalid_signature')
    const { userId, orderId, pack } = parse(raw.toString(), order)
    const credits = await postCredit(db, userId, { type: 'purchase', orderId, pack })
    return c.json({ credits })
  })
  app.post('/v1/ai/direct', async (c) => {
    const userId = authenticate(c.req.header('Authorization'), secret)
    // Old clients validate the returned plan against their local palette names.
    // The director also omits photoMotion for clients that do not send media kinds.
    const raw = parse(
      (await readBody(c.req.raw, directorLimit)).toString(),
      z.looseObject({ gradeId: z.string() }),
    )
    const parsed = CloudRequestSchema.safeParse(raw)
    if (!parsed.success) throw new ApiError(400, 'invalid_request')
    const input = parsed.data
    if (!musicCatalog().find(input.musicTrackId) && !input.musicMeta)
      throw new ApiError(400, 'invalid_request')
    let directCloudRequest: ReturnType<typeof prepareCloudDirector>
    try {
      directCloudRequest = prepareCloudDirector(env)
    } catch {
      throw new ApiError(503, 'director_unconfigured')
    }
    const { idempotencyKey: key, tier } = input
    const credits = await postCredit(db, userId, { type: 'charge', key, tier })
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([timeout, c.req.raw.signal])
    try {
      const plan = await directCloudRequest(input, signal)
      signal.throwIfAborted()
      return c.json({ plan: { ...plan, gradeId: raw.gradeId }, credits })
    } catch {
      const timedOut = timeout.aborted
      await postCredit(db, userId, { type: 'refund', key })
      throw timedOut
        ? new ApiError(504, 'director_timeout_refunded')
        : new ApiError(502, 'director_failed_refunded')
    }
  })
  return app
}
