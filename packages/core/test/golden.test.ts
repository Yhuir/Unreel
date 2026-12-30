import { afterAll, beforeAll, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { media, probe } from '../src/media.js'
import { checkOutput, runPipeline } from '../src/pipeline.js'
import { createPlaybackProxy } from '../src/openfilm-adapter.js'
import { loadState, scanDirectory, posterFrame } from '../src/scanner.js'

const root = await mkdtemp(join(tmpdir(), 'unreel-test-'))
const directory = join(root, 'media'),
  project = join(root, 'project')
const out = join(root, 'golden.mp4'),
  sheet = join(root, 'contact.png')
beforeAll(async () => {
  await mkdir(directory)
  for (const [i, source] of ['testsrc2', 'smptebars'].entries()) {
    await media('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      source + '=size=640x360:rate=30:duration=2',
      ...(i === 0
        ? ['-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.04:duration=2:seed=42', '-c:a', 'aac']
        : []),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(directory, i + ' (旅行).mp4'),
    ])
  }
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})
it('renders, checks and decodes the offline film and its proxy', async () => {
  const stages = new Set<string>()
  const { film, quality, plan, catalog } = await runPipeline(directory, {
    director: 'local',
    durationSec: 4,
    out,
    project,
    contactSheet: sheet,
    cover: true,
    title: 'A < B & 旅行',
    onProgress: (step) => stages.add(step),
  })
  expect([...stages]).toEqual(['scan', 'direct', 'compile', 'renderAndVerify'])
  expect(plan.shots.length).toBe(2)
  expect(quality).toMatchObject({
    width: 1920,
    height: 1080,
    frames: 120,
    colorPrimaries: 'bt709',
    colorSpace: 'bt709',
    colorTransfer: 'bt709',
    blackFrames: 0,
    lookPassed: true,
  })
  expect(Math.abs(quality.lufs + 14)).toBeLessThanOrEqual(2)
  expect(quality.peakDbtp).toBeLessThanOrEqual(-1)
  expect(Math.abs(quality.videoSec - quality.audioSec)).toBeLessThanOrEqual(0.25)
  expect((await probe(sheet)).video.width).toBe(1926)
  const state = await loadState(project)
  expect(state?.quality).toEqual(quality)
  expect(state?.cover?.frames).toHaveLength(3)
  expect((await probe(join(root, 'golden.cover.jpg'))).video).toMatchObject({ width: 1080, height: 1440 })
  expect(catalog).toEqual(state?.catalog)
  expect(state?.catalog.assets.some((a) => a.audioActivity > 0)).toBe(true)
  expect(state?.catalog.assets.some((a) => !a.hasAudio)).toBe(true)
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  expect(html).toContain('"duck":12')
  expect(html).toContain('"fade":[0.02,0.02]')
  expect(html).toContain('south-sun.cube')
  expect(await readFile(join(film.root, 'title.html'), 'utf8')).toContain('A &lt; B &amp; 旅行')
  const proxy = await createPlaybackProxy(film.root, 'assets/shot-0.mp4')
  expect((await stat(proxy)).size).toBeGreaterThan(1000)
  expect((await probe(proxy)).video.height).toBeGreaterThan(0)
  const black = join(root, 'black.mp4')
  await media('ffmpeg', [
    '-v',
    'error',
    '-i',
    out,
    '-vf',
    "drawbox=c=black:t=fill:enable='eq(n,50)'",
    '-c:v',
    'libx264',
    '-color_primaries',
    'bt709',
    '-colorspace',
    'bt709',
    '-color_trc',
    'bt709',
    '-c:a',
    'copy',
    black,
  ])
  await expect(checkOutput(black, film)).rejects.toThrow('blackFrames')
})
it('cancels before scan, enforces concurrency limits and preserves the previous export', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(
    runPipeline(directory, { out, project, director: 'local', signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' })
  await expect(scanDirectory(directory, { project, concurrency: 5 })).rejects.toThrow('1–4')
})
it('tone maps both HDR transfer functions into a tagged software render', async () => {
  const dir = join(root, 'hdr')
  await mkdir(dir)
  for (const [i, trc] of ['arib-std-b67', 'smpte2084'].entries()) {
    await media('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      (i ? 'testsrc2' : 'smptebars') +
        '=size=360x640:rate=30:duration=2,setparams=color_primaries=bt2020:colorspace=bt2020nc:color_trc=' +
        trc,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(dir, i + '.mp4'),
    ])
    expect((await probe(join(dir, i + '.mp4'))).video.color_transfer).toBe(trc)
  }
  const result = await runPipeline(dir, {
    director: 'local',
    durationSec: 4,
    hardware: false,
    out: join(root, 'hdr.mp4'),
  })
  const html = await readFile(join(result.film.root, 'film.html'), 'utf8')
  expect(html).toContain('in-hlg.ctf')
  expect(html).toContain('in-pq.ctf')
  expect(html).toContain('out-rec709.ctf')
  expect(result.quality).toMatchObject({
    width: 1080,
    height: 1920,
    encoder: 'libx264',
    blackFrames: 0,
    colorSpace: 'bt709',
  })
})
it('reuses thumbnails, protects source files and refuses to lose a missing must_keep on rescan', async () => {
  const scanProject = join(root, 'rescan')
  const first = await scanDirectory(directory, { project: scanProject })
  const asset = first.assets[0]!
  const timestamp = (await stat(asset.thumbnail)).mtimeMs
  const next = await scanDirectory(directory, { project: scanProject, marks: { [asset.id]: 'must_keep' } })
  expect((await stat(asset.thumbnail)).mtimeMs).toBe(timestamp)
  expect(next.assets.find((a) => a.id === asset.id)?.mark).toBe('must_keep')
  await expect(
    runPipeline(directory, { director: 'local', project: scanProject, out: asset.path }),
  ).rejects.toThrow('input video')
  await expect(scanDirectory(directory, { project: scanProject, ignore: [asset.path] })).rejects.toThrow(
    'must_keep',
  )
  expect((await loadState(scanProject))?.catalog).toEqual(next)
})
it('distinguishes camera jitter from a locked shot', async () => {
  const { cameraShake } = await import('../src/openfilm-adapter.js')
  const shaky = join(root, 'shake.mp4')
  await media('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "testsrc=size=720x400:rate=30:duration=1,crop=640:360:x='24+12*mod(n,2)':y=20",
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    shaky,
  ])
  expect(await cameraShake(shaky, 0, 1)).toBeGreaterThan(0.008)
  expect(await cameraShake(join(directory, '1 (旅行).mp4'), 0, 1)).toBeLessThan(0.008)
})

it('limits dropped inputs to the selection, deduplicates and generates display posters', async () => {
  const dir = join(root, 'selection')
  const file = join(directory, '0 (旅行).mp4')
  const posters: Buffer[] = []
  const catalog = await scanDirectory(directory, {
    project: dir,
    sources: [file, file],
    onPreview: async (asset, signal) => {
      // A seek past the decodable end succeeds with an empty FFmpeg output.
      posters.push(await posterFrame({ ...asset, bestSec: asset.durationSec + 1 }, signal))
    },
  })
  expect(catalog.assets.map((asset) => asset.path)).toEqual([file])
  expect(posters.map((bytes) => bytes.subarray(1, 4).toString())).toEqual(['PNG'])
})
