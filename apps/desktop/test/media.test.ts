import { afterAll, beforeAll, expect, it } from 'vitest'
import { mkdtemp, realpath, writeFile, mkdir, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MediaAccess } from '../src/main/media-protocol'

const dir = await realpath(await mkdtemp(join(tmpdir(), 'desktop-')))
const cache = join(dir, 'cache')
const path = join(cache, 'preview.mp4')
const url = 'unreel-media://local/' + randomUUID()
const media = new MediaAccess(cache)
const get = (range?: string, method = 'GET') =>
  media.handle(new Request(url, { method, headers: range ? { range } : {} }))
beforeAll(async () => {
  await mkdir(cache)
  await writeFile(path, '0123456789')
  media.grant(url, path)
})
afterAll(() => rm(dir, { recursive: true, force: true }))
it.each([
  ['bytes=2-4', '234', '2-4'],
  ['bytes=7-', '789', '7-9'],
  ['bytes=-2', '89', '8-9'],
  ['bytes=8-20', '89', '8-9'],
])('streams %s with inclusive endpoints', async (range, body, span) => {
  const reply = await get(range)
  expect(reply.status).toBe(206)
  expect(reply.headers.get('Accept-Ranges')).toBe('bytes')
  expect(reply.headers.get('Content-Range')).toBe('bytes ' + span + '/10')
  expect(reply.headers.get('Content-Length')).toBe(String(body.length))
  expect(reply.headers.get('Content-Type')).toBe('video/mp4')
  expect(await reply.text()).toBe(body)
})
it('supports bounded HEAD, full GET and rejects invalid ranges', async () => {
  const head = await get('bytes=1-3', 'HEAD')
  expect(head.status).toBe(206)
  expect(head.body).toBeNull()
  expect(head.headers.get('content-length')).toBe('3')
  expect(await (await get()).text()).toBe('0123456789')
  for (const range of ['bytes=10-', 'bytes=-0', 'bytes=5-3', 'bytes=2-4,6-7', 'bytes=-', 'not-bytes']) {
    const invalid = await get(range)
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get('Content-Range')).toBe('bytes */10')
  }
  expect((await get(undefined, 'POST')).status).toBe(405)
})
it('blocks traversal, sibling paths, arbitrary files, stale capabilities and symlink escapes', async () => {
  const outside = join(dir, 'cache-copy.mp4')
  await writeFile(outside, 'secret')
  for (const suffix of ['/../../cache-copy.mp4', '/%2e%2e/%2fetc%2fpasswd', '?path=/etc/passwd', 'x']) {
    expect((await media.handle(new Request(url + suffix))).status).toBe(403)
  }
  expect(() => media.grant(url, outside)).toThrow()
  expect(() => media.grant(url, join(cache, 'settings.json'))).toThrow()
  const link = join(cache, 'linked.mp4')
  await symlink(outside, link)
  media.grant(url, link)
  expect((await get()).status).toBe(403)
  media.grant(url, path)
  const next = 'unreel-media://local/' + randomUUID()
  media.grant(next, path)
  media.retain(new Set([next]))
  expect((await get()).status).toBe(403)
  expect(await (await media.handle(new Request(next))).text()).toBe('0123456789')
  media.grant(url, path)
  media.clear()
  expect((await get()).status).toBe(403)
})
