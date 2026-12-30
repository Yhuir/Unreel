import { readFile } from 'node:fs/promises'

type MigrationPool = {
  connect(): Promise<{
    query(sql: string): Promise<{ rows: Record<string, unknown>[] }>
    release(): void
  }>
}

const migrations = ['0001_ledger.sql', '0002_commercial.sql'] as const

export function migrationSql(name: (typeof migrations)[number]) {
  return readFile(new URL('../../migrations/' + name, import.meta.url), 'utf8')
}

export async function applyMigrations(pool: MigrationPool) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SELECT pg_advisory_xact_lock(hashtext('unreel:ledger:migrations'))")
    await client.query('SET LOCAL search_path = public')
    const {
      rows: [state],
    } = await client.query(`
      SELECT to_regclass('public.users') IS NOT NULL AND to_regclass('public.credit_logs') IS NOT NULL AS ledger,
        EXISTS (
          SELECT FROM pg_constraint
          WHERE conrelid = to_regclass('public.users') AND conname = 'users_status_check'
        ) AS commercial
    `)
    const applied = [state?.ledger, state?.commercial]
    for (const [index, name] of migrations.entries()) {
      if (applied[index]) continue
      // Both the legacy SQL and this loader can be run directly. The loader owns the outer transaction.
      const sql = (await migrationSql(name)).replace(/^BEGIN;\s*|\s*COMMIT;\s*$/g, '')
      await client.query(sql)
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
