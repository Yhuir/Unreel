import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { posterFrame, scanDirectory } from '@unreel/core'
import { writePoster } from '../src/worker/poster'

it('isolates an undecodable poster while keeping storage failures fatal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'posters-'))
  try {
    const project = join(dir, 'cache')
    const video = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=160x90:d=1',
      '-c:v',
      'libx264',
      '-f',
      'mp4',
      '-movflags',
      'frag_keyframe+empty_moov',
      '-',
    ])
    for (const name of ['bad.mp4', 'good.mp4']) await writeFile(join(dir, name), video)
    const catalog = await scanDirectory(dir, {
      project,
      async onPreview(asset, signal) {
        const frame = asset.path.endsWith('bad.mp4')
          ? Buffer.from('invalid')
          : await posterFrame(asset, signal)
        await writePoster(frame, join(project, asset.id + '.webp'), signal)
      },
    })
    expect(catalog.assets.map((a) => a.path)).toEqual([join(dir, 'good.mp4')])
    expect(catalog.skipped).toEqual([{ path: join(dir, 'bad.mp4'), reason: 'Invalid poster frame' }])
    await expect(
      scanDirectory(dir, {
        project,
        sources: [join(dir, 'good.mp4')],
        async onPreview(asset, signal) {
          await writePoster(await posterFrame(asset, signal), asset.path, signal)
        },
      }),
    ).rejects.toMatchObject({ code: 'EEXIST' })
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})
