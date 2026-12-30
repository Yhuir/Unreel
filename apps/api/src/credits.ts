import { createHash } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { cloudTiers, type CloudTier } from '@unreel/core'
import { creditLogs, users, type Database, type subscriptionPlans } from './db/schema.js'

export const packs = {
  lite: { credits: 50, yuan: 19 },
  plus: { credits: 150, yuan: 49 },
  pro: { credits: 350, yuan: 99 },
} as const

export const subscriptions = {
  monthly: { credits: 150 },
  yearly: { credits: 2000 },
} as const satisfies Record<(typeof subscriptionPlans)[number], { credits: number }>

export const orderIdFormat = /^[A-Za-z0-9._-]{1,128}$/

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504,
    code: string,
  ) {
    super(code)
  }
}

type Entry =
  | { type: 'charge'; key: string; tier: CloudTier }
  | { type: 'refund'; key: string }
  | { type: 'purchase'; orderId: string; pack: keyof typeof packs; provider?: 'ls' }
  | {
      type: 'subscription'
      key: string
      plan: keyof typeof subscriptions
      renewsAt?: Date | null
      customerId?: string
      note?: string
    }
  | { type: 'admin_adjust'; key: string; delta: number; note: string }
  | { type: 'clawback'; key: string; credits: number; note?: string }

function ledgerKey(userId: string, entry: Entry) {
  switch (entry.type) {
    case 'charge':
    case 'refund':
      return entry.type + ':' + userId + ':' + entry.key
    case 'purchase':
      // Keep the domestic key used by 0001 so previously booked orders cannot be booked again.
      return (entry.provider === 'ls' ? 'ls:order:' : 'purchase:') + entry.orderId
    default:
      return entry.key
  }
}

function formatShortfallNote(shortfall: number, note: string | undefined) {
  const audit = 'shortfall:' + shortfall
  return note
    ? audit +
        ' ' +
        Array.from(note)
          .slice(0, 199 - audit.length)
          .join('')
    : audit
}

// Lock this account for the entire ledger mutation. The director call runs after commit.
export function postCredit(db: Database, userId: string, entry: Entry) {
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id, credits: users.credits, status: users.status, customerId: users.externalCustomerId })
      .from(users)
      .where(eq(users.id, userId))
      .for('update')
    if (!user) throw new ApiError(404, 'user_not_found')

    const { type } = entry
    if (type === 'charge' && user.status === 'disabled') throw new ApiError(403, 'account_disabled')
    const idempotencyKey = ledgerKey(user.id, entry)
    // The audit note can be truncated or resemble a shortfall marker. Preserve exact request identity.
    const clawbackRequestHash =
      type === 'clawback'
        ? createHash('sha256')
            .update(JSON.stringify([entry.credits, entry.note ?? null]))
            .digest('hex')
        : undefined
    const find = async (id: string) =>
      (await tx.select().from(creditLogs).where(eq(creditLogs.idempotencyKey, id)))[0]

    const existing = await find(idempotencyKey)
    if (existing) {
      if (
        type === 'charge' ||
        existing.userId !== user.id ||
        existing.type !== type ||
        (type === 'purchase' && existing.delta !== packs[entry.pack].credits) ||
        (type === 'subscription' && existing.delta !== subscriptions[entry.plan].credits) ||
        (type === 'admin_adjust' && (existing.delta !== entry.delta || existing.note !== entry.note))
      )
        throw new ApiError(409, 'duplicate_request')
      if (type === 'clawback') {
        const shortfall = entry.credits + existing.delta
        const matches =
          shortfall === 0
            ? existing.note === (entry.note ?? null)
            : existing.balanceAfter === 0 &&
              shortfall > 0 &&
              existing.note === formatShortfallNote(shortfall, entry.note)
        if (!matches || existing.clawbackRequestHash !== clawbackRequestHash)
          throw new ApiError(409, 'duplicate_request')
      }
      return user.credits
    }

    const update: Partial<typeof users.$inferInsert> = {}
    let delta: number
    let tier: CloudTier | null = null
    let note = 'note' in entry ? entry.note : undefined
    switch (type) {
      case 'purchase':
        delta = packs[entry.pack].credits
        break
      case 'charge':
        tier = entry.tier
        delta = -cloudTiers[tier].credits
        break
      case 'refund': {
        const charge = await find('charge:' + user.id + ':' + entry.key)
        if (!charge || charge.userId !== user.id || charge.type !== 'charge')
          throw new ApiError(409, 'missing_charge')
        tier = charge.tier
        delta = -charge.delta
        break
      }
      case 'subscription':
        delta = subscriptions[entry.plan].credits
        update.plan = entry.plan
        update.subscriptionStatus = 'active'
        update.subscriptionRenewsAt = entry.renewsAt
        if (entry.customerId) {
          if (user.customerId && user.customerId !== entry.customerId)
            throw new ApiError(409, 'billing_customer_conflict')
          update.externalCustomerId = entry.customerId
        }
        break
      case 'admin_adjust':
        delta = entry.delta
        break
      case 'clawback': {
        const recovered = Math.min(user.credits, entry.credits)
        const shortfall = entry.credits - recovered
        delta = -recovered
        if (shortfall > 0) {
          note = formatShortfallNote(shortfall, note)
          update.status = 'disabled'
        }
        break
      }
    }

    const balanceAfter = user.credits + delta
    if (balanceAfter < 0) throw new ApiError(type === 'admin_adjust' ? 409 : 402, 'insufficient_credits')
    const [log] = await tx
      .insert(creditLogs)
      .values({
        userId: user.id,
        idempotencyKey,
        type,
        delta,
        tier,
        balanceAfter,
        note,
        clawbackRequestHash,
        createdAt: sql`clock_timestamp()`,
      })
      .onConflictDoNothing({ target: creditLogs.idempotencyKey })
      .returning({ id: creditLogs.id })
    // A global order or admin key may race across accounts.
    if (!log) throw new ApiError(409, 'duplicate_request')
    await tx
      .update(users)
      .set({ ...update, credits: balanceAfter })
      .where(eq(users.id, userId))
    return balanceAfter
  })
}
