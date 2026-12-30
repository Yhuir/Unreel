import { Pool } from 'pg'
import { applyMigrations } from './db/migrations.js'

const connectionString = process.env.DATABASE_URL
if (!connectionString?.trim()) throw new Error('Missing DATABASE_URL')
const pool = new Pool({ connectionString })
try {
  await applyMigrations(pool)
} catch {
  console.error('PostgreSQL migration failed')
  process.exitCode = 1
} finally {
  await pool.end()
}
