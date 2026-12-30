import { and, eq, gte, sql } from 'drizzle-orm'
import { cloudTiers, type CloudTier } from '@unreel/core'
import { creditLogs, users, type Database } from './db/schema.js'

export const packs = {
  lite: { credits: 50, yuan: 19 },
  plus: { credits: 150, yuan: 49 },
  pro: { credits: 350, yuan: 99 },
} as const

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 402 | 404 | 409 | 413 | 502 | 503 | 504,
    code: string,
  ) {
    super(code)
  }
}

type Entry =
  | { type: 'charge'; key: string; tier: CloudTier }
  | { type: 'refund'; key: string }
  | { type: 'purchase'; orderId: string; pack: keyof typeof packs }

// Lock just this account for the ledger mutation. The external call runs after commit.
export function postCredit(db: Database, userId: string, entry: Entry) {
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ credits: users.credits })
      .from(users)
      .where(eq(users.id, userId))
      .for('update')
    if (!user) throw new ApiError(404, 'user_not_found')
    const { type } = entry
    const key = entry.type === 'purchase' ? entry.orderId : userId + ':' + entry.key
    const idempotencyKey = type + ':' + key
    const find = async (id: string) =>
      (await tx.select().from(creditLogs).where(eq(creditLogs.idempotencyKey, id)))[0]
    const existing = await find(idempotencyKey)
    if (existing) {
      if (
        type === 'charge' ||
        existing.userId !== userId ||
        (type === 'purchase' && existing.delta !== packs[entry.pack].credits)
      )
        throw new ApiError(409, 'duplicate_request')
      return user.credits
    }

    let delta: number,
      tier: CloudTier | null = null
    if (entry.type === 'purchase') delta = packs[entry.pack].credits
    else if (entry.type === 'charge') {
      tier = entry.tier
      delta = -cloudTiers[tier].credits
    } else {
      const charge = await find('charge:' + key)
      if (!charge || charge.userId !== userId || charge.type !== 'charge')
        throw new ApiError(409, 'missing_charge')
      tier = charge.tier
      delta = -charge.delta
    }
    const [updated] = await tx
      .update(users)
      .set({ credits: sql`${users.credits} + ${delta}` })
      .where(and(eq(users.id, userId), gte(users.credits, Math.max(0, -delta))))
      .returning({ credits: users.credits })
    if (!updated) throw new ApiError(402, 'insufficient_credits')
    const [log] = await tx
      .insert(creditLogs)
      .values({
        userId,
        idempotencyKey,
        type,
        delta,
        tier,
        balanceAfter: updated.credits,
        createdAt: sql`clock_timestamp()`,
      })
      .onConflictDoNothing({ target: creditLogs.idempotencyKey })
      .returning({ id: creditLogs.id })
    // A global order ID may race across two different users. Roll back the losing update.
    if (!log) throw new ApiError(409, 'duplicate_request')
    return updated.credits
  })
}
