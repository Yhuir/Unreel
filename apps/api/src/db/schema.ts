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

export const users = pgTable(
  'users',
  {
    id: uuid().primaryKey().defaultRandom(),
    email: text().notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    credits: integer().notNull().default(10),
    createdAt: createdAt(),
  },
  (t) => [
    check('normalized_email', sql`${t.email} = lower(btrim(${t.email}))`),
    check('nonnegative_credits', sql`${t.credits} >= 0`),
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
    type: text({ enum: ['grant', 'purchase', 'charge', 'refund'] }).notNull(),
    delta: integer().notNull(),
    balanceAfter: integer('balance_after').notNull(),
    tier: text({ enum: ['short', 'standard', 'long'] }),
    createdAt: createdAt(),
  },
  (t) => [
    check('valid_type', sql`${t.type} in ('grant', 'purchase', 'charge', 'refund')`),
    check('valid_tier', sql`${t.tier} in ('short', 'standard', 'long')`),
    check('nonnegative_balance', sql`${t.balanceAfter} >= 0`),
    index('recent_credits').on(t.userId, t.createdAt.desc()),
  ],
)
