import { afterAll, it, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, readFile, unlink, writeFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MediaAccess } from '../src/main/media-protocol'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, unlink: vi.fn(fs.unlink) }
})
const dir = await realpath(await mkdtemp(join(tmpdir(), 'preview-')))
const project = join(dir, '1'.repeat(64))
await mkdir(project)
afterAll(() => rm(dir, { recursive: true, force: true }))
const url = () => 'unreel-media://local/' + randomUUID()
it.each(['EBUSY', 'EPERM'])(
  'revokes access before deletion and retries %s on the next sweep',
  async (code) => {
    const media = new MediaAccess(dir)
    const prior = join(project, randomUUID() + '.mp4')
    const token = url()
    await writeFile(prior, 'preview')
    media.grant(token, prior)
    media.retire(token)
    expect((await media.handle(new Request(token))).status).toBe(403)
    vi.mocked(unlink).mockRejectedValueOnce(Object.assign(new Error(), { code }))
    await media.sweep()
    expect(await readFile(prior, 'utf8')).toBe('preview')
    await media.sweep()
    await expect(readFile(prior)).rejects.toMatchObject({ code: 'ENOENT' })
  },
)
it('preserves unrelated media and links outside the project', async () => {
  const media = new MediaAccess(dir)
  const original = join(project, 'travel.mp4')
  const link = join(project, randomUUID() + '.mp4')
  await writeFile(original, 'keep')
  await symlink(original, link)
  for (const file of [original, link]) {
    const token = url()
    media.grant(token, file)
    media.retire(token)
  }
  await media.sweep()
  expect(await readFile(link, 'utf8')).toBe('keep')
})
