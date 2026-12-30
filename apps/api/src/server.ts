import { serve } from '@hono/node-server'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { createApp } from './routes.js'

const connectionString = process.env.DATABASE_URL
if (!connectionString?.trim()) throw new Error('Missing DATABASE_URL')
const pool = new Pool({ connectionString })
pool.on('error', () => console.error('PostgreSQL connection failed'))
const app = createApp(drizzle(pool), process.env)
// Disconnected HTTP clients can still have an in-flight refund transaction.
const running = new Set<Promise<Response>>()
const server = serve({
  port: Number(process.env.PORT ?? 3000),
  overrideGlobalObjects: false,
  async fetch(request) {
    const task = Promise.resolve(app.fetch(request))
    running.add(task)
    try {
      return await task
    } finally {
      running.delete(task)
    }
  },
})
let closing = false
function shutdown() {
  if (closing) return
  closing = true
  server.close(async () => {
    try {
      await Promise.allSettled(running)
      await pool.end()
    } catch {
      console.error('PostgreSQL shutdown failed')
      process.exitCode = 1
    }
  })
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
