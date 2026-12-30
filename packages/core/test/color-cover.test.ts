import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { CoverSpecSchema, EditPlanSchema, GradeIdSchema, TrackIdSchema } from '../src/contracts.js'
import { validatePlan } from '../src/provider.js'
import { stageGrades, matchShot, targets } from '../src/color-match.js'
import { compileToOpenFilm, cutsFor } from '../src/compiler.js'
import { media } from '../src/media.js'
import * as tools from '../src/media.js'
import { loadState, scanDirectory, colorStats } from '../src/scanner.js'
import { renderAndVerify } from '../src/pipeline.js'
import { renderCover, selectCoverSpec } from '../src/cover.js'
import { catalog, clip, plan } from './fixtures.js'

const root = await mkdtemp(join(tmpdir(), 'unreel-grade-'))
afterAll(() => rm(root, { recursive: true, force: true }))

it('normalizes legacy IDs at the boundary and checks the actual library separately', () => {
  expect(GradeIdSchema.parse('natural-film')).toBe('south-sun')
  expect(GradeIdSchema.parse('warm-nostalgia')).toBe('warm-caramel')
  expect(TrackIdSchema.parse('op_3-take')).toBe('op_3-take')
  for (const id of ['../test', 'a.b', 'A', '_track', 'a'.repeat(65)])
    expect(TrackIdSchema.safeParse(id).success).toBe(false)
  expect(() => validatePlan({ ...plan, musicTrackId: 'op_3-take' }, catalog)).toThrow('music track')
  expect(matchShot(targets['south-sun'], 'south-sun')).toBeNull()
  expect(colorStats(Buffer.from([0, 0, 0, 255, 255, 255]))).toEqual({
    yLow: 16,
    yAvg: 125.5,
    yHigh: 235,
    uAvg: 128,
    vAvg: 128,
    satAvg: 0,
  })
})

it('stages at most six shared CDL files for twenty different shots', async () => {
  const assets = Array.from({ length: 20 }, (_, i) =>
    clip('scene-' + i, {
      colorStats: {
        yLow: 25 + i,
        yAvg: 56 + i * 5,
        yHigh: 136 + i * 4,
        uAvg: 115 + i,
        vAvg: 132 - i,
        satAvg: 10 + i,
      },
    }),
  )
  const looks = join(root, 'looks')
  await mkdir(looks)
  const chains = await stageGrades(assets, 'south-sun', looks)
  const files = (await readdir(looks)).filter((f) => f.endsWith('.ctf'))
  expect(files.length).toBeGreaterThan(1)
  expect(files.length).toBeLessThanOrEqual(6)
  expect(new Set(chains.values()).size).toBe(files.length)
  for (const file of files) expect(await readFile(join(looks, file), 'utf8')).toContain('<ASC_CDL ')
})

// A real five-fps clip that changes from black to white halfway through.
const slow = { ...catalog, assets: [clip('a'), clip('b')] }
const slowPlan = structuredClone(plan)
beforeAll(async () => {
  const path = join(root, 'slow.mp4')
  await media('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=black:s=320x180:r=5:d=2,drawbox=c=white:t=fill:enable=gte(t\\,1)',
    '-c:v',
    'libx264',
    path,
  ])
  const { size, mtimeMs } = await stat(path)
  slow.assets = slow.assets.map((a) => ({ ...a, path, size, mtimeMs, fps: 5, durationSec: 2 }))
})
function slowSpec(atSec: number) {
  return CoverSpecSchema.parse({
    frames: ['a', 'b', 'a'].map((clipId) => ({ clipId, atSec })),
    title: '',
    layout: 'editorial-center',
  })
}
it('renders the last fraction of a 5 fps clip and retries only the empty seek on a long final frame', async () => {
  const file = join(root, 'slow.jpg')
  const spec = slowSpec(1.95)
  await renderCover(slowPlan, slow, spec, file)
  const first = await sharp(file).raw().toBuffer()
  expect(first.length).toBe(1080 * 1440 * 3)
  expect(first[0]).toBeGreaterThan(180)
  // A nominal rate higher than the final cadence leaves the middle seek past the last PTS.
  const variable = { ...slow, assets: [slow.assets[0]!, { ...slow.assets[1]!, fps: 30 }] }
  await renderCover(structuredClone(slowPlan), variable, spec, file)
  const result = await sharp(file).raw().toBuffer()
  const bytes = 1080 * 480 * 3
  expect(result[0]).toBeGreaterThan(180)
  expect(result[bytes]).toBeLessThan(60)
  expect(result[bytes * 2]).toBeGreaterThan(180)
})
it.each([
  ['🏔️ ❤️ ✈️', ''],
  ['A 👩🏽‍🚀 🇨🇳 1️⃣ B', 'A B'],
  ['\x01\x02', ''],
  ['\u200B\u200F\u2060\uFEFF', ''],
  ['<>&"\n旅行', '<>&" 旅行'],
])('cleans unsafe Pango input %j before rendering all three text layers', async (input, clean) => {
  const file = join(root, 'text.jpg')
  const render = async (value: string) => {
    await renderCover(slowPlan, slow, { ...slowSpec(0), title: value, subtitle: value, eyebrow: value }, file)
    expect(await sharp(file).metadata()).toMatchObject({ format: 'jpeg', width: 1080, height: 1440 })
    return readFile(file)
  }
  expect((await render(input)).equals(await render(clean))).toBe(true)
})
it.each(['editorial-center', 'handwritten-asym'] as const)(
  'wraps a 48-character %s title into legible lines',
  async (layout) => {
    const file = join(root, 'long.jpg')
    await renderCover(slowPlan, slow, { ...slowSpec(0), title: 'W'.repeat(48), layout }, file)
    const rgb = await sharp(file).raw().toBuffer()
    const rows = Array.from({ length: 480 }, (_, i) => i + 480).filter((y) =>
      rgb.subarray(y * 3240, (y + 1) * 3240).some((v) => v > 160),
    )
    expect(rows.at(-1)! - rows[0]!).toBeGreaterThan(50)
    expect(rows.at(-1)! - rows[0]!).toBeLessThanOrEqual(152)
  },
)
it.each([0, 1.5])('keeps the eyebrow readable on the background at %s s', async (atSec) => {
  const file = join(root, 'eyebrow.jpg')
  const spec = slowSpec(atSec)
  const strip = () => sharp(file).extract({ left: 380, top: 595, width: 320, height: 32 }).raw().toBuffer()
  await renderCover(slowPlan, slow, spec, file)
  const background = await strip()
  await renderCover(slowPlan, slow, { ...spec, eyebrow: 'WYOMING' }, file)
  const result = await strip()
  function luminance(b: Buffer, i: number) {
    const linear = (n: number) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4)
    return 0.2126 * linear(b[i]! / 255) + 0.7152 * linear(b[i + 1]! / 255) + 0.0722 * linear(b[i + 2]! / 255)
  }
  const ratios: number[] = []
  for (let i = 0; i < result.length; i += 3) {
    const bg = luminance(background, i) + 0.05
    const ink = luminance(result, i) + 0.05
    const ratio = atSec ? bg / ink : ink / bg
    if (ratio > 1.5) ratios.push(ratio)
  }
  expect(ratios.length).toBeGreaterThan(300)
  const median = ratios.sort((a, b) => a - b)[Math.floor(ratios.length / 2)]!
  console.log('eyebrow median contrast', atSec, median)
  expect(median).toBeGreaterThanOrEqual(4.5)
})

// CIE76, sRGB D65. Compare the unlettered image pixel for pixel after the same crop.
function lab(rgb: Buffer, i: number) {
  const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  const r = linear(rgb[i]! / 255),
    g = linear(rgb[i + 1]! / 255),
    b = linear(rgb[i + 2]! / 255)
  const f = (v: number) => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116)
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047)
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b)
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883)
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
}
function deltaE(a: Buffer, b: Buffer) {
  expect(b.length).toBe(a.length)
  let sum = 0
  for (let i = 0; i < a.length; i += 3) {
    const p = lab(a, i),
      q = lab(b, i)
    sum += Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!)
  }
  return (sum * 3) / a.length
}

it('converges mixed SDR, HLG and sky gradients, upgrades cached scans and matches both cover layouts', async () => {
  const dir = join(root, 'sources'),
    project = join(root, 'project')
  await mkdir(dir)
  for (const [i, [y, span, u, v]] of [
    [46, 186, 125, 134],
    [26, 56, 140, 120],
    [35, 164, 132, 126],
    [127, 83, 110, 142],
  ].entries()) {
    const trc = i === 2 ? 'arib-std-b67' : 'bt709'
    await media('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'nullsrc=s=640x360:r=30:d=2,geq=lum=' +
        y +
        '+' +
        span +
        '*X/W:cb=' +
        u +
        ':cr=' +
        v +
        ',setparams=color_trc=' +
        trc +
        ':color_primaries=' +
        (i === 2 ? 'bt2020' : 'bt709') +
        ':colorspace=' +
        (i === 2 ? 'bt2020nc' : 'bt709'),
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=' + (i ? 1000 : 60) + ':duration=2',
      '-c:a',
      'aac',
      '-pix_fmt',
      'yuv420p',
      '-c:v',
      'libx264',
      '-crf',
      '12',
      '-color_trc',
      trc,
      '-colorspace',
      i === 2 ? 'bt2020nc' : 'bt709',
      '-color_primaries',
      i === 2 ? 'bt2020' : 'bt709',
      join(dir, i + '.mp4'),
    ])
  }
  const launches = vi.spyOn(tools, 'media')
  const scanned = await scanDirectory(dir, { project }).finally(() => {
    const commands = launches.mock.calls.filter(([cmd]) => cmd === 'ffmpeg')
    launches.mockRestore()
    // Four sampled frames, one contact strip and one PCM stream per two-second input.
    expect(commands).toHaveLength(4 * (4 + 1 + 1))
  })
  expect(scanned.assets).toHaveLength(4)
  const shots = scanned.assets.map((a) => ({ slotId: a.id, clipId: a.id, inSec: 0, outSec: 2 }))
  const old = { ...plan, shots, gradeId: 'warm-nostalgia' }
  await writeFile(
    join(project, 'unreel.json'),
    JSON.stringify({
      version: 1,
      plan: old,
      catalog: {
        ...scanned,
        assets: scanned.assets.map((a) => ({ ...a, colorStats: undefined, windRatio: undefined })),
      },
    }),
  )
  const refreshed = await scanDirectory(dir, { project })
  const saved = await loadState(project)
  expect(saved?.plan?.gradeId).toBe('warm-caramel')
  expect(saved?.catalog.assets.every((a) => a.colorStats && a.windRatio !== undefined)).toBe(true)
  expect(refreshed.assets[0]!.windRatio).toBeGreaterThan(0.85)
  expect(refreshed.assets[0]!.voiceEnergySec).toHaveLength(0)
  expect(refreshed.assets[1]!.windRatio).toBeLessThan(0.01)
  expect(refreshed.assets[1]!.voiceEnergySec.length).toBeGreaterThan(0)
  expect(refreshed.assets[2]!.hdr).toBe('HLG')
  expect(refreshed.assets[3]!.colorStats!.yLow).toBeGreaterThan(75)
  const edit = EditPlanSchema.parse({ ...old, gradeId: 'natural-film' })
  const film = await compileToOpenFilm(refreshed, edit, { project })
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  expect(html).toMatch(
    /url\(looks\/in-hlg.ctf\) url\(looks\/out-rec709.ctf\) url\(looks\/match-[0-9a-f]+.ctf\) url\(looks\/south-sun.cube\)/,
  )
  const out = join(root, 'film.mp4')
  const quality = await renderAndVerify(film, { out, hardware: false })
  const before = refreshed.assets.map((a) => a.colorStats!.yAvg)
  expect(Math.max(...before) - Math.min(...before)).toBeGreaterThan(100)
  console.log('mixed', before, quality.colorSpread)
  expect(quality.colorSpread?.samples).toBe(4)
  expect(quality.colorSpread?.y).toBeLessThanOrEqual(15)
  const spec = selectCoverSpec(edit, refreshed)
  expect(new Set(spec.frames.map((f) => f.clipId)).size).toBe(3)
  const cuts = cutsFor(edit, refreshed)
  const frames: Buffer[] = []
  for (const [i, cut] of cuts.entries()) {
    const { data } = await media('ffmpeg', [
      '-v',
      'error',
      '-ss',
      String(cut.start + 1),
      '-i',
      out,
      '-frames:v',
      '1',
      '-vf',
      'scale=1080:-1:in_color_matrix=bt709,format=rgb24,crop=1080:480',
      '-f',
      'rawvideo',
      '-',
    ])
    const stats = colorStats(data)
    console.log('output', i, stats.yAvg, stats.uAvg, stats.vAvg)
    expect(Math.abs(stats.uAvg - 121)).toBeLessThan(5)
    expect(Math.abs(stats.vAvg - 134.5)).toBeLessThan(5)
    if (i === 3) {
      expect(stats.yAvg).toBeGreaterThan(83)
      expect(stats.yAvg).toBeLessThan(90)
      const ramp = Array.from({ length: 1080 }, (_, x) => data[(240 * 1080 + x) * 3 + 1]!)
      expect(new Set(ramp).size).toBeGreaterThan(48)
      expect(Math.max(...ramp.slice(1).map((v, j) => Math.abs(v - ramp[j]!)))).toBeLessThan(6)
    }
    frames.push(data)
  }
  spec.frames = CoverSpecSchema.shape.frames.parse(
    cuts.slice(0, 3).map((c) => ({ clipId: c.asset.id, atSec: 1 })),
  )
  const file = join(root, 'cover.jpg')
  // Exercise both the engine's seekable graded copy and the stand-alone LUT
  // pass. A fresh plan avoids a last-picture cache hit between the two.
  for (const filmRoot of [film.root, undefined]) {
    await renderCover(filmRoot ? edit : structuredClone(edit), refreshed, { ...spec, title: '' }, file, {
      filmRoot,
    })
    const base = await sharp(file).raw().toBuffer()
    const means = []
    for (let i = 0; i < 3; i++) {
      const size = 1080 * 480 * 3
      const row = base.subarray(i * size, (i + 1) * size)
      const error = deltaE(row, frames[i]!)
      const mean = colorStats(row).yAvg
      console.log(filmRoot ? 'graded' : 'standalone', 'row', i, 'mean deltaE', error, 'Y', mean)
      expect(error).toBeLessThan(2)
      means.push(mean)
    }
    expect(Math.max(...means) - Math.min(...means)).toBeLessThanOrEqual(14)
  }
  const outputs = []
  for (const layout of ['editorial-center', 'handwritten-asym'] as const) {
    const start = performance.now()
    await renderCover(edit, refreshed, { ...spec, title: 'Travel & <光>', subtitle: '旅行', layout }, file, {
      filmRoot: film.root,
    })
    expect(performance.now() - start).toBeLessThan(2000)
    expect(await sharp(file).metadata()).toMatchObject({ format: 'jpeg', width: 1080, height: 1440 })
    outputs.push(await readFile(file))
  }
  expect(outputs[0]!.equals(outputs[1]!)).toBe(false)
})
