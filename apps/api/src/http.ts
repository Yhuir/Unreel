import { z } from 'zod'
import { ApiError } from './credits.js'

// Read the original stream once. Webhook signatures cover the exact bytes on the wire.
export async function readBody(request: Request | Response, limit: number) {
  if (Number(request.headers.get('content-length')) > limit) throw new ApiError(413, 'payload_too_large')
  const reader = request.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  let size = 0
  let buffer = Buffer.alloc(0)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return buffer.subarray(0, size)
      const next = size + value.byteLength
      if (next > limit) {
        await reader.cancel()
        throw new ApiError(413, 'payload_too_large')
      }
      if (next > buffer.length) {
        const grown = Buffer.alloc(Math.min(limit, Math.max(next, buffer.length * 2)))
        buffer.copy(grown, 0, 0, size)
        buffer = grown
      }
      buffer.set(value, size)
      size = next
    }
  } finally {
    reader.releaseLock()
  }
}

export function parse<T>(body: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(body))
  } catch {
    throw new ApiError(400, 'invalid_request')
  }
}
