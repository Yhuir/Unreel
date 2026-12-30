import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import fs, { mkdtemp, mkdir, readFile, rm, stat, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { media, probe } from '../src/media.js'
import { scanDirectory, loadState, saveState } from '../src/scanner.js'
import { compileToOpenFilm } from '../src/compiler.js'
import { directEditPlan } from '../src/provider.js'
import { renderAndVerify, runPipeline } from '../src/pipeline.js'
import { createPlaybackProxy, assertLook, cameraShake } from '../src/openfilm-adapter.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const runExec = promisify(execFile)

const root = await mkdtemp(join(tmpdir(), 'unreel-r1-'))
const dir = join(root, 'portrait')
const project = join(root, 'project')
beforeAll(async () => {
  await mkdir(dir)
  for (const [i, source] of ['testsrc2', 'smptebars'].entries()) {
    await media('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      source + '=size=360x640:rate=24:duration=2',
      '-f',
      'lavfi',
      '-i',
      'anoisesrc=color=pink:amplitude=0.03:duration=2:seed=42',
      '-c:a',
      'aac',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(dir, i + ' (竖屏).mp4'),
    ])
  }
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})
it('falls back to native virtual media after EXDEV and EPERM, renders and proxies the real source', async () => {
  const catalog = await scanDirectory(dir, { project })
  const plan = await directEditPlan(catalog, { director: 'local', durationSec: 4, targetFps: 24 })
  plan.title = { templateId: 'ending-card', primaryText: '旅行'.repeat(14) }
  const hard = vi
    .spyOn(fs, 'link')
    .mockRejectedValue(Object.assign(new Error('cross device'), { code: 'EXDEV' }))
  const soft = vi
    .spyOn(fs, 'symlink')
    .mockRejectedValue(Object.assign(new Error('denied'), { code: 'EPERM' }))
  const film = await compileToOpenFilm(catalog, plan, { project }).finally(() => {
    hard.mockRestore()
    soft.mockRestore()
  })
  const source = 'assets/shot-0.mp4'
  await expect(stat(join(film.root, source))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(film.root, '.openfilm/media-links.json'), 'utf8')).toContain('竖屏')
  const proxy = await createPlaybackProxy(film.root, source)
  expect((await probe(proxy)).video.height).toBeGreaterThan(0)
  const quality = await renderAndVerify(film, { out: join(root, 'virtual.mp4') })
  expect(quality).toMatchObject({ width: 1080, height: 1920, frames: 96, blackFrames: 0 })
})
it('renders a long portrait date stamp with one uninterrupted full-length track', async () => {
  const long = join(root, 'long')
  await mkdir(long)
  for (const [i, source] of ['testsrc2', 'smptebars'].entries()) {
    await media('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      source + '=size=180x320:rate=24:duration=17',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(long, i + '.mp4'),
    ])
  }
  const catalog = await scanDirectory(long, { project: join(root, 'long-project') })
  const plan = await directEditPlan(catalog, { director: 'local', durationSec: 34, targetFps: 24 })
  plan.shots = plan.shots.map((s) => ({ ...s, inSec: 0, outSec: 17 }))
  plan.title = { templateId: 'date-stamp', primaryText: '一路风景'.repeat(7) }
  const film = await compileToOpenFilm(catalog, plan, { project: join(root, 'long-project') })
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  expect(html.match(/data-sound-role="music"/g)).toHaveLength(1)
  expect(html).toContain(
    'id="music-0" data-sound-role="music" at="0" src="assets/score-postcards.m4a#t=0,' +
      Number((film.frames / film.fps).toFixed(9)) +
      '"',
  )
  const quality = await renderAndVerify(film, { out: join(root, 'long.mp4') })
  expect(quality).toMatchObject({ width: 1080, height: 1920, blackFrames: 0 })
  expect(quality.audioSec).toBeGreaterThan(33)
})

async function children() {
  const { stdout: output } =
    process.platform === 'win32'
      ? await runExec(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }',
          ],
          { encoding: 'utf8', windowsHide: true },
        )
      : await runExec('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
  const rows = output
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [id, parent, ...cmd] = line.trim().split(/\s+/)
      return { id: Number(id), parent: Number(parent), cmd: cmd.join(' ') }
    })
  const tree = rows.filter((p) => p.parent === process.pid && p.cmd.includes('openfilm-adapter.'))
  for (const parent of tree) tree.push(...rows.filter((p) => p.parent === parent.id))
  return tree
}
it('hot cancels look, clears the real worker and browser tree and rolls back the failed build', async () => {
  const previous = join(root, 'previous.mp4')
  await writeFile(previous, 'previous export')
  const tmp = join(root, 'cancellation')
  const controller = new AbortController()
  const task = runPipeline(dir, { director: 'local', project: tmp, out: previous, signal: controller.signal })
  const rejection = expect(task).rejects.toMatchObject({ name: 'AbortError' })
  let tree: Awaited<ReturnType<typeof children>> = []
  try {
    await vi.waitFor(
      async () => {
        tree = await children()
        expect(tree.some((p) => /chrome-headless|headless_shell|chromium/i.test(p.cmd))).toBe(true)
      },
      { timeout: 45000, interval: 300 },
    )
  } finally {
    controller.abort()
    await rejection
  }
  expect(tree.length).toBeGreaterThan(1)
  await vi.waitFor(
    () => {
      for (const proc of tree)
        expect(() => process.kill(proc.id, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }))
    },
    { timeout: 5000, interval: 100 },
  )
  expect(await readFile(previous, 'utf8')).toBe('previous export')
  expect((await readdir(tmp)).filter((s) => s.startsWith('film-'))).toHaveLength(0)
  const shakeController = new AbortController()
  const shaking = cameraShake(join(dir, '0 (竖屏).mp4'), 0, 2, shakeController.signal)
  await sleep(5)
  shakeController.abort()
  await expect(shaking).rejects.toMatchObject({ name: 'AbortError' })
})
it('ignores damaged, empty and audio-only videos, preserves marks and fails required clips', async () => {
  const input = join(root, 'broken')
  const project = join(root, 'bad-data')
  await mkdir(input)
  const original = join(input, 'original.mp4')
  await fs.copyFile(join(dir, '0 (竖屏).mp4'), original)
  await writeFile(join(input, 'corrupt.mp4'), 'invalid media')
  await writeFile(join(input, 'zero.mov'), '')
  await media('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=d=1',
    '-c:a',
    'aac',
    join(input, 'sound.mp4'),
  ])
  const first = await scanDirectory(input, { project })
  expect(first.skipped?.map((s) => s.reason)).toEqual([
    expect.stringContaining('ffprobe failed'),
    'Missing video stream',
    'Empty media file',
  ])
  expect(first.assets).toHaveLength(1)
  const asset = first.assets[0]!
  expect((await probe(asset.thumbnail)).video).toMatchObject({ width: 270, height: 160 })
  const marked = await scanDirectory(input, { project, marks: { [asset.id]: 'must_keep' } })
  await writeFile(original, 'truncated')
  await expect(scanDirectory(input, { project })).rejects.toThrow('must_keep')
  expect((await loadState(project))?.catalog).toEqual(marked)
})
it('blocks critical visual warnings but permits quiet ambient tracks', () => {
  for (const warning of [
    'text cut off',
    'clips overlap',
    'nothing is drawn',
    'the picture is one flat color',
    'every frame looks the same',
  ]) {
    expect(() => assertLook({ ok: true, lines: ['! ' + warning] })).toThrow('Film check failed')
  }
  expect(() => assertLook({ ok: false, lines: ['critical'] })).toThrow('critical')
  expect(() => assertLook({ ok: true, lines: ['! a1: too quiet to hear in the mix'] })).not.toThrow()
})
it('keeps all prior state on same-root rescan and reclaims only completed builds after success', async () => {
  const tmp = join(root, 'repeat')
  const catalog = await scanDirectory(dir, { project: tmp })
  const plan = await directEditPlan(catalog, { director: 'local', durationSec: 4 })
  const filmRoot = join(tmp, 'film-123456')
  const unrelated = join(tmp, 'film-abcdef')
  await mkdir(filmRoot)
  await mkdir(unrelated)
  await writeFile(join(filmRoot, '.unreel-build'), 'complete')
  const output = join(tmp, 'old.mp4')
  const quality = {
    width: 1080,
    height: 1920,
    videoSec: 4,
    audioSec: 4,
    frames: 120,
    colorSpace: 'bt709',
    colorTransfer: 'bt709',
    colorPrimaries: 'bt709',
    lufs: -14,
    peakDbtp: -2,
    blackFrames: 0,
    encoder: 'test',
    lookPassed: true,
  } as const
  const state = { version: 1 as const, director: 'local' as const, catalog, plan, output, quality, filmRoot }
  await saveState(tmp, state)
  await scanDirectory(dir, { project: tmp })
  expect(await loadState(tmp)).toEqual(state)
  const next = await runPipeline(dir, { project: tmp, out: output, director: 'local', durationSec: 4 })
  expect((await loadState(tmp))?.filmRoot).toBe(next.film.root)
  await expect(stat(filmRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await stat(unrelated)).isDirectory()).toBe(true)
})
