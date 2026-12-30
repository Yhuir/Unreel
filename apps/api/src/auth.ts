import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { eq } from 'drizzle-orm'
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

export const publicFields = { id: users.id, email: users.email, credits: users.credits }
export async function register(db: Database, { email, password }: z.infer<typeof credentials>) {
  const salt = randomBytes(16).toString('hex')
  const hash = await derive(password, salt)
  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ email, passwordHash: salt + ':' + hash.toString('hex') })
      .onConflictDoNothing({ target: users.email })
      .returning(publicFields)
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
  const [row] = await db.select().from(users).where(eq(users.email, email))
  const [salt, hash] = row?.passwordHash.split(':') ?? ['', '']
  const actual = await derive(password, salt!)
  const expected = row ? Buffer.from(hash!, 'hex') : Buffer.alloc(64)
  if (expected.length !== actual.length || !timingSafeEqual(actual, expected) || !row)
    throw new ApiError(401, 'invalid_credentials')
  return { id: row.id, email: row.email, credits: row.credits }
}
