import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { media } from '../src/media.js'

// Copy the real entry point so a failing test can never damage the user's music cache.
const root = await mkdtemp(join(import.meta.dirname, '.fetch-assets-'))
const assets = join(root, 'packages/core/assets/cinematic-memories')
const cache = join(assets, 'music')
const out = join(cache, 'test.m4a')
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const run = (...args: string[]) =>
  spawnSync(process.execPath, ['--import', './network.mjs', 'scripts/fetch-assets.mjs', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
  })

beforeAll(async () => {
  await mkdir(join(root, 'scripts'))
  await mkdir(cache, { recursive: true })
  await copyFile(
    new URL('../../../scripts/fetch-assets.mjs', import.meta.url),
    join(root, 'scripts/fetch-assets.mjs'),
  )
})
afterAll(() => rm(root, { recursive: true, force: true }))

it.each([true, false])('cancels oversized music downloads (declared size: %s)', async (declared) => {
  await writeFile(
    join(assets, 'music-manifest.json'),
    JSON.stringify([{ id: 'test', sourceUrl: 'https://example.invalid/test', sourceSha256: '0'.repeat(64) }]),
  )
  // Reuse one chunk to exercise the byte counter without allocating the download.
  await writeFile(
    join(root, 'network.mjs'),
    `
    const chunk = new Uint8Array(8 * 1024 * 1024)
    globalThis.fetch = async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(chunk) },
      cancel() { console.log('cancelled') },
    }), { headers: ${declared ? "{'content-length':'268435457'}" : '{}'} })
  `,
  )
  const result = run()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Music download exceeds 256 MiB')
  expect(result.stdout.match(/cancelled/g)).toHaveLength(1)
  expect(await readdir(cache)).toEqual([])
})

it('leaves probe failures untouched in verify mode and rebuilds a matching but invalid cache normally', async () => {
  const source = join(root, 'source.wav')
  await media('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=6', source])
  const sourceSha256 = sha(await readFile(source))
  await writeFile(
    join(assets, 'music-manifest.json'),
    JSON.stringify([{ id: 'test', sourceUrl: 'https://example.invalid/test', sourceSha256, durationSec: 6 }]),
  )
  await writeFile(
    join(root, 'network.mjs'),
    `
    import {readFile} from 'node:fs/promises'
    globalThis.fetch = async () => new Response(await readFile('source.wav'))
  `,
  )
  const broken = Buffer.from('not a recording')
  await writeFile(out, broken)
  await writeFile(out + '.sha256', sourceSha256 + ' ' + sha(broken))
  const verify = run('--verify')
  expect(verify.status).toBe(1)
  expect(verify.stdout).not.toContain('Downloading')
  expect(await readFile(out)).toEqual(broken)
  const rebuilt = run()
  expect(rebuilt.status, rebuilt.stderr).toBe(0)
  expect(rebuilt.stdout).toContain('Downloading')
  expect(await readFile(out + '.sha256', 'utf8')).toBe(sourceSha256 + ' ' + sha(await readFile(out)))
  expect(run('--verify').status).toBe(0)
  const reused = run()
  expect(reused.status).toBe(0)
  expect(reused.stdout).toContain('Verified test')
  expect(reused.stdout).not.toContain('Downloading')
})
