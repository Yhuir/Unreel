import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { creditLogs, users, type Database } from './db/schema.js'
import { ApiError } from './credits.js'

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, (error, key) => (error ? reject(error) : resolve(key)))
  })
}
const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
const claims = z.strictObject({ sub: z.uuid(), exp: z.int() })
export const credentials = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().min(8).max(128),
})

export function verifyMac(secret: string, message: string | Buffer, signature: string) {
  const mac = createHmac('sha256', secret).update(message).digest()
  return /^[a-f0-9]{64}$/i.test(signature) && timingSafeEqual(Buffer.from(signature, 'hex'), mac)
}
export function issueToken(id: string, secret: string, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ sub: id, exp: Math.floor(now / 1000) + 7 * 86400 })).toString(
    'base64url',
  )
  const unsigned = header + '.' + payload
  return unsigned + '.' + createHmac('sha256', secret).update(unsigned).digest('base64url')
}
export function authenticate(authorization: string | undefined, secret: string) {
  const match = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]{43})$/.exec(authorization ?? '')
  const invalid = new ApiError(401, 'invalid_token')
  if (!match || match[1] !== header) throw invalid
  const [, , payload, signature] = match
  const expected = createHmac('sha256', secret)
    .update(header + '.' + payload)
    .digest('base64url')
  if (!timingSafeEqual(Buffer.from(signature!), Buffer.from(expected))) throw invalid
  try {
    const { sub, exp } = claims.parse(JSON.parse(Buffer.from(payload!, 'base64url').toString()))
    if (exp <= Date.now() / 1000) throw invalid
    return sub
  } catch {
    throw invalid
  }
}

const identityFields = { id: users.id, email: users.email, credits: users.credits }
export const publicFields = {
  ...identityFields,
  status: users.status,
  plan: users.plan,
  subscriptionStatus: users.subscriptionStatus,
  subscriptionRenewsAt: users.subscriptionRenewsAt,
  hasBillingCustomer: sql<boolean>`${users.externalCustomerId} IS NOT NULL`,
}

export async function resolveUser(db: Database, authorization: string | undefined, secret: string, lock = false) {
  const id = authenticate(authorization, secret)
  const query = db
    .select({ ...publicFields, externalCustomerId: users.externalCustomerId })
    .from(users)
    .where(eq(users.id, id))
  const [user] = await (lock ? query.for('share') : query)
  if (!user) throw new ApiError(401, 'invalid_token')
  return user
}

export function requireActive(user: { status: (typeof users.$inferSelect)['status'] }) {
  if (user.status === 'disabled') throw new ApiError(403, 'account_disabled')
}

export function adminAuthenticator(secret: string | undefined) {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  const expected = secret && digest('Bearer ' + secret)
  return (authorization: string | undefined) => {
    if (!expected) throw new ApiError(503, 'admin_unconfigured')
    if (!timingSafeEqual(digest(authorization ?? ''), expected)) throw new ApiError(401, 'invalid_admin_secret')
  }
}

export function authRateLimiter(trustProxy: boolean) {
  const windowMs = 60_000
  const capacity = 10_000
  const attempts = new Map<string, { count: number; expires: number }>()
  let nextSweep = 0
  let nextCapacitySweep = 0
  function removeExpired(now: number) {
    let earliest = now + windowMs
    for (const [key, value] of attempts) {
      if (value.expires <= now) attempts.delete(key)
      else earliest = Math.min(earliest, value.expires)
    }
    return earliest
  }
  return (email: string, forwardedFor: string | undefined) => {
    const now = Date.now()
    if (now >= nextSweep) {
      removeExpired(now)
      nextSweep = now + windowMs
    }
    // The nearest trusted reverse proxy appends or overwrites the client's address.
    const ip = trustProxy ? forwardedFor?.split(',').at(-1)?.trim() : undefined
    const limits = [{ key: 'email:' + email, max: 10 }]
    if (ip && isIP(ip)) limits.unshift({ key: 'ip:' + ip, max: 100 })
    for (const { key, max } of limits) {
      const current = attempts.get(key)
      if (current && current.expires > now) {
        if (current.count >= max) return Math.ceil((current.expires - now) / 1000)
        current.count++
      } else {
        if (!current && attempts.size >= capacity) {
          if (now >= nextCapacitySweep) nextCapacitySweep = removeExpired(now)
          if (attempts.size >= capacity) return Math.ceil((nextCapacitySweep - now) / 1000)
        }
        attempts.set(key, { count: 1, expires: now + windowMs })
      }
    }
    return 0
  }
}

export async function register(db: Database, { email, password }: z.infer<typeof credentials>) {
  const salt = randomBytes(16).toString('hex')
  const hash = await derive(password, salt)
  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ email, passwordHash: salt + ':' + hash.toString('hex') })
      .onConflictDoNothing({ target: users.email })
      .returning(identityFields)
    if (!user) throw new ApiError(409, 'email_in_use')
    await tx.insert(creditLogs).values({
      userId: user.id,
      idempotencyKey: 'grant:' + user.id,
      type: 'grant',
      delta: user.credits,
      balanceAfter: user.credits,
    })
    return user
  })
}
export async function login(db: Database, { email, password }: z.infer<typeof credentials>) {
  const [row] = await db
    .select({ ...identityFields, passwordHash: users.passwordHash, status: users.status })
    .from(users)
    .where(eq(users.email, email))
  const [salt, hash] = row?.passwordHash.split(':') ?? ['', '']
  const actual = await derive(password, salt!)
  const expected = row ? Buffer.from(hash!, 'hex') : Buffer.alloc(64)
  if (expected.length !== actual.length || !timingSafeEqual(actual, expected) || !row)
    throw new ApiError(401, 'invalid_credentials')
  requireActive(row)
  return { id: row.id, email: row.email, credits: row.credits }
}
