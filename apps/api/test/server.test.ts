import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { expect, it, vi } from 'vitest'

it('sanitizes pool shutdown failures and sets a failing process status', async () => {
  const initialCode = process.exitCode
  const original = new Set(process.listeners('SIGTERM'))
  const databaseUrl = 'postgresql://private:password@127.0.0.1/test'
  vi.stubEnv('DATABASE_URL', databaseUrl)
  vi.stubEnv('PORT', '0')
  vi.stubEnv('UNREEL_JWT_SECRET', randomUUID())
  vi.stubEnv('UNREEL_WEBHOOK_SECRET', randomUUID())
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const end = vi.spyOn(Pool.prototype, 'end').mockImplementation(async () => {
    throw new Error(databaseUrl)
  })
  try {
    await import('../src/server.js')
    const shutdown = process.listeners('SIGTERM').find((listener) => !original.has(listener))
    if (!shutdown) throw new Error('No shutdown handler registered')
    try {
      shutdown('SIGTERM')
      await vi.waitFor(() => expect(end).toHaveBeenCalledOnce())
      expect(error.mock.calls).toEqual([['PostgreSQL shutdown failed']])
      expect(process.exitCode).toBe(1)
    } finally {
      process.off('SIGTERM', shutdown)
      process.off('SIGINT', shutdown)
    }
  } finally {
    process.exitCode = initialCode
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  }
})
