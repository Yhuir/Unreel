import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
  type PgDatabase,
  type PgQueryResultHKT,
} from 'drizzle-orm/pg-core'

export type Database = PgDatabase<PgQueryResultHKT>
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
export const accountStatuses = ['active', 'disabled'] as const
export const subscriptionPlans = ['monthly', 'yearly'] as const
const plans = ['free', ...subscriptionPlans] as const
const subscriptionStatuses = ['none', 'active', 'past_due', 'canceled'] as const
const creditTypes = ['grant', 'purchase', 'subscription', 'charge', 'refund', 'admin_adjust', 'clawback'] as const

export const users = pgTable(
  'users',
  {
    id: uuid().primaryKey().defaultRandom(),
    email: text().notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    credits: integer().notNull().default(10),
    status: text({ enum: accountStatuses }).notNull().default('active'),
    plan: text({ enum: plans }).notNull().default('free'),
    subscriptionStatus: text('subscription_status', { enum: subscriptionStatuses }).notNull().default('none'),
    subscriptionRenewsAt: timestamp('subscription_renews_at', { withTimezone: true }),
    externalCustomerId: text('external_customer_id').unique(),
    createdAt: createdAt(),
  },
  (t) => [
    check('normalized_email', sql`${t.email} = lower(btrim(${t.email}))`),
    check('nonnegative_credits', sql`${t.credits} >= 0`),
    check('users_status_check', sql`${t.status} in ('active', 'disabled')`),
    check('users_plan_check', sql`${t.plan} in ('free', 'monthly', 'yearly')`),
    check(
      'users_subscription_status_check',
      sql`${t.subscriptionStatus} in ('none', 'active', 'past_due', 'canceled')`,
    ),
  ],
)

export const creditLogs = pgTable(
  'credit_logs',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    type: text({ enum: creditTypes }).notNull(),
    delta: integer().notNull(),
    balanceAfter: integer('balance_after').notNull(),
    tier: text({ enum: ['short', 'standard', 'long'] }),
    note: text(),
    clawbackRequestHash: text('clawback_request_hash'),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      'valid_type',
      sql`${t.type} in ('grant', 'purchase', 'subscription', 'charge', 'refund', 'admin_adjust', 'clawback')`,
    ),
    check('valid_tier', sql`${t.tier} in ('short', 'standard', 'long')`),
    check('nonnegative_balance', sql`${t.balanceAfter} >= 0`),
    check('credit_logs_note_check', sql`char_length(${t.note}) <= 200`),
    index('recent_credits').on(t.userId, t.createdAt.desc()),
  ],
)
