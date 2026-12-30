import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { needsSpeechAsr } from '../src/asr.js'
import { compileToOpenFilm, cutsFor } from '../src/compiler.js'
import {
  CloudRequestSchema,
  CoverSpecSchema,
  EditPlanSchema,
  MediaAssetSchema,
  type MediaCatalog,
} from '../src/contracts.js'
import { renderCover } from '../src/cover.js'
import { media } from '../src/media.js'
import { renderAndVerify, runPipeline } from '../src/pipeline.js'
import { directEditPlan, validatePlan } from '../src/provider.js'
import { posterFrame, saveState, scanDirectory } from '../src/scanner.js'
import { clip, photoReuseCases, plan } from './fixtures.js'

const root = await mkdtemp(join(tmpdir(), 'unreel-mixed-'))
const source = join(root, 'sources')
const project = join(root, 'project')
const visual = (name: string, width: number, height: number, artwork: string) =>
  sharp(
    Buffer.from(
      `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${artwork}</svg>`,
    ),
  )
    .png()
    .toFile(join(source, name))
const sourceDate = '2024-02-01T12:00:00.000Z'
let catalog: MediaCatalog

function asset(name: string) {
  return catalog.assets.find((a) => basename(a.path) === name)!
}

beforeAll(async () => {
  await mkdir(source)
  await Promise.all([
    visual(
      'same.png',
      640,
      360,
      `
      <defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="#6697b7"/><stop offset="1" stop-color="#e2bc74"/></linearGradient></defs>
      <rect width="640" height="360" fill="url(#g)"/>
      <path fill="#549260" d="M0 305L135 123 250 258 430 72 640 292V360H0Z"/>
      <circle cx="537" cy="88" r="38" fill="#e19a67"/>
    `,
    ),
    visual(
      'zoom-in.png',
      640,
      360,
      `
      <rect width="640" height="360" fill="#31577a"/>
      <rect x="140" y="15" width="500" height="310" fill="#d9b15d"/>
      <circle cx="420" cy="265" r="40" fill="#738465"/>
    `,
    ),
    visual(
      'zoom-out.png',
      640,
      360,
      `
      <rect width="640" height="360" fill="#723741"/>
      <rect x="140" y="15" width="500" height="310" fill="#a4cd93"/>
      <circle cx="390" cy="270" r="40" fill="#40609a"/>
    `,
    ),
    visual(
      'companion.png',
      640,
      360,
      `
      <rect width="640" height="360" fill="#a76647"/>
      <path fill="#e6a489" d="M0 50L640 0V155L0 320Z"/>
      <rect x="230" y="50" width="130" height="190" fill="#eac262"/>
    `,
    ),
  ])
  await sharp(join(source, 'same.png'))
    .resize(4096, 2048, { fit: 'fill' })
    .withMetadata({ orientation: 6 })
    .withIccProfile('p3')
    .withExifMerge({
      IFD2: {
        DateTimeOriginal: '2024:01:31 12:00:00',
        OffsetTimeOriginal: '+00:00',
      },
    })
    .jpeg({ quality: 98, chromaSubsampling: '4:4:4' })
    .toFile(join(source, 'portrait.jpg'))
  await sharp(join(source, 'same.png')).resize(100, 100).webp().toFile(join(source, 'small.webp'))
  await sharp({
    create: { width: 640, height: 480, channels: 3, background: '#e6a489' },
  })
    .png()
    .toFile(join(source, 'flat.png'))
  await writeFile(join(source, 'corrupt.jpg'), 'not a JPEG')
  await writeFile(join(source, 'empty.heif'), '')
  await media('ffmpeg', [
    '-v',
    'error',
    '-loop',
    '1',
    '-framerate',
    '30',
    '-i',
    join(source, 'same.png'),
    '-t',
    '4',
    '-vf',
    'scale=out_color_matrix=bt709,format=yuv420p',
    '-c:v',
    'libx264',
    '-crf',
    '10',
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'iec61966-2-1',
    '-metadata',
    'creation_time=' + sourceDate,
    join(source, 'same.mp4'),
  ])
  await media('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=640x360:r=30:d=4',
    '-c:v',
    'libx264',
    '-colorspace',
    'bt709',
    join(source, 'motion.mp4'),
  ])
  catalog = await scanDirectory(source, { project })
})

afterAll(() => rm(root, { recursive: true, force: true }))

it('scans by EXIF chronology, converts P3 and orientation, and caches private normalized photos', async () => {
  const photo = asset('portrait.jpg')
  expect(catalog.assets.slice(0, 2).map((a) => basename(a.path))).toEqual(['portrait.jpg', 'same.mp4'])
  expect(photo).toMatchObject({
    kind: 'photo',
    capturedAt: '2024-01-31T12:00:00.000Z',
    width: 1920,
    height: 3840,
    normalizedPath: join(project, 'photos', photo.id + '-v1.jpg'),
    durationSec: 6,
    fps: 30,
    hasAudio: false,
    transfer: 'srgb',
    hdr: 'SDR',
    bestSec: 0,
    motion: 0,
    windRatio: 0,
    audioActivity: 0,
    steadyAmbience: false,
    activeSec: [],
    voiceEnergySec: [],
  })
  expect(photo.path).toBe(join(source, 'portrait.jpg'))
  const original = await stat(photo.path)
  expect(photo.size).toBe(original.size)
  expect(photo.mtimeMs).toBe(original.mtimeMs)
  expect(asset('same.mp4')).toMatchObject({
    kind: 'video',
    capturedAt: sourceDate,
  })
  expect(asset('same.png').capturedAt).toBe(
    new Date((await stat(asset('same.png').path)).mtimeMs).toISOString(),
  )
  expect(needsSpeechAsr({ ...photo, hasAudio: true, voiceEnergySec: [[0, 1]] })).toBe(false)
  const metadata = await sharp(photo.path).metadata()
  expect(metadata).toMatchObject({ orientation: 6, hasProfile: true })
  const clean = await sharp(photo.normalizedPath!).metadata()
  expect(clean.hasProfile).toBe(false)
  expect(clean.exif).toBeUndefined()
  const image = async (path: string, ignoreIcc: boolean) =>
    sharp(path, { ignoreIcc })
      .rotate()
      .toColorspace('srgb')
      .resize(32, 64, { fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer()
  const converted = await image(photo.normalizedPath!, false)
  expect(deltaE(converted, await image(photo.path, false))).toBeLessThan(1)
  expect(deltaE(converted, await image(photo.path, true))).toBeGreaterThan(2)
  const thumb = await readFile(photo.thumbnail)
  expect(thumb.includes(Buffer.from([0xff, 0xe1]))).toBe(false)
  expect(await sharp(thumb).metadata()).toMatchObject({
    width: 80,
    height: 160,
    hasProfile: false,
  })
  expect(await sharp(await posterFrame(photo)).metadata()).toMatchObject({
    format: 'png',
    width: 180,
    height: 360,
  })
  expect(catalog.skipped?.map((a) => basename(a.path))).toEqual([
    'corrupt.jpg',
    'empty.heif',
    'flat.png',
    'small.webp',
  ])
  const paths = [photo.normalizedPath!, photo.thumbnail, asset('same.mp4').thumbnail]
  const stamps = await Promise.all(paths.map(async (path) => (await stat(path)).mtimeMs))
  expect(await scanDirectory(source, { project })).toEqual(catalog)
  expect(await Promise.all(paths.map(async (path) => (await stat(path)).mtimeMs))).toEqual(stamps)
  const normalizedPath = `${dirname(photo.normalizedPath!)}${sep}.${sep}${basename(photo.normalizedPath!)}`
  const assets = catalog.assets.map((a) => (a === photo ? { ...a, normalizedPath } : a))
  await saveState(project, { version: 1, catalog: { ...catalog, assets } })
  expect(await scanDirectory(source, { project })).toEqual(catalog)
  expect(await Promise.all(paths.map(async (path) => (await stat(path)).mtimeMs))).toEqual(stamps)
  await rm(photo.normalizedPath!)
  await expect(posterFrame(photo)).rejects.toThrow('Cached photo is missing')
  expect(await scanDirectory(source, { project })).toEqual(catalog)
  expect((await stat(photo.normalizedPath!)).size).toBeGreaterThan(0)
  const { kind, ...old } = asset('same.mp4')
  expect(kind).toBe('video')
  expect(MediaAssetSchema.parse(old).kind).toBe('video')
})

it.each([
  ['valid-padded', '2024:01:31 12:00:00  ', '+02:00 ', '2024-01-31T10:00:00.000Z'],
  ['invalid-hour', '2024:01:31 12:00:00', '+25:00', new Date('2024-01-31T12:00:00').toISOString()],
  ['invalid-minute', '2024:01:31 12:00:00', '+08:99', new Date('2024-01-31T12:00:00').toISOString()],
])(
  'preserves EXIF capture time with padded or malformed metadata (%s)',
  async (name, date, offset, expected) => {
    const dir = join(root, name)
    await mkdir(dir)
    const path = join(dir, 'date.jpg')
    await sharp(asset('same.png').path)
      .withExifMerge({ IFD2: { DateTimeOriginal: date, OffsetTimeOriginal: offset } })
      .jpeg()
      .toFile(path)
    const { exif } = await sharp(path).metadata()
    expect(exif?.includes(Buffer.from(date + '\0'))).toBe(true)
    expect(exif?.includes(Buffer.from(offset + '\0'))).toBe(true)
    expect(new Date((await stat(path)).mtimeMs).toISOString()).not.toBe(expected)
    const result = await scanDirectory(dir, { project: join(dir, 'analysis') })
    expect(result.assets[0]?.capturedAt).toBe(expected)
  },
)

it('skips oversize or unsupported HEIF and fails when a kept photo can no longer be read', async () => {
  const dir = join(root, 'damaged')
  await mkdir(dir)
  const path = join(dir, 'kept.jpg')
  await sharp(asset('same.png').path).jpeg().toFile(path)
  const options = { project: join(root, 'damaged-project') }
  const prior = await scanDirectory(dir, options)
  await writeFile(path, 'broken')
  await expect(
    scanDirectory(dir, {
      ...options,
      marks: { [prior.assets[0]!.id]: 'must_keep' },
    }),
  ).rejects.toThrow('Cannot read must_keep clip')
  const { open } = await import('node:fs/promises')
  const file = await open(join(dir, 'too-big.heic'), 'w')
  try {
    await file.truncate(101 * 1024 ** 2)
  } finally {
    await file.close()
  }
  await writeFile(join(dir, 'unsupported.heif'), 'unsupported HEIF')
  const result = await scanDirectory(dir, options)
  expect(result.skipped?.map((a) => a.reason)).toEqual([
    'Cannot decode photo',
    'HEIC/HEIF exceeds 100 MiB',
    'Cannot decode HEIC/HEIF photo on this computer',
  ])
})

it.runIf(process.platform === 'darwin')('decodes a native HEIC through the macOS converter', async () => {
  const dir = join(root, 'native')
  await mkdir(dir)
  const path = join(dir, 'photo.heic')
  await promisify(execFile)('/usr/bin/sips', [
    '-s',
    'format',
    'heic',
    asset('portrait.jpg').path,
    '--out',
    path,
  ])
  const result = await scanDirectory(dir, {
    project: join(root, 'native-project'),
  })
  expect(result.skipped).toEqual([])
  expect(result.assets[0]).toMatchObject({
    kind: 'photo',
    path,
    width: 1920,
    height: 3840,
  })
  expect(await sharp(result.assets[0]!.normalizedPath!).metadata()).toMatchObject({ hasProfile: false })
})

it('validates mixed plans, accepts legacy cloud clips, and rejects EXIF on the wire', async () => {
  const video = asset('same.mp4')
  const photo = asset('same.png')
  const still = asset('companion.png')
  const mixed = {
    ...plan,
    shots: [
      { ...plan.shots[0]!, clipId: video.id },
      { ...plan.shots[1]!, clipId: photo.id, photoMotion: 'zoom-in' as const },
    ],
  }
  expect(validatePlan(mixed, catalog)).toEqual(mixed)
  expect(() =>
    validatePlan({ ...mixed, shots: [mixed.shots[0], { ...mixed.shots[1], speed: 1.5 }] }, catalog),
  ).toThrow('Photos require playback speed 1')
  expect(() =>
    validatePlan(
      {
        ...mixed,
        shots: [{ ...mixed.shots[0], photoMotion: 'none' }, mixed.shots[1]],
      },
      catalog,
    ),
  ).toThrow('Photo motion requires a photo')
  expect(() =>
    validatePlan(
      {
        ...mixed,
        shots: [{ ...mixed.shots[0], speed: 1.5, alternativeClipIds: [still.id] }, mixed.shots[1]],
      },
      catalog,
    ),
  ).toThrow('Invalid alternative')
  const split = {
    ...mixed.shots[1],
    layout: 'split-2',
    companionClipIds: [still.id],
  }
  expect(() => validatePlan({ ...mixed, shots: [mixed.shots[0], split] }, catalog)).toThrow(
    'Photo motion requires a full-screen shot',
  )
  expect(
    validatePlan({ ...mixed, shots: [mixed.shots[0], { ...split, photoMotion: 'none' }] }, catalog),
  ).toBeDefined()

  const { tier, durationSec } = { tier: 'short', durationSec: 50 }
  const clips = [video, photo].map((a) => ({
    id: a.id,
    kind: a.kind,
    durationSec: a.durationSec,
    fps: a.fps,
    mark: a.mark,
    orientation: 'landscape',
    voiceSegmentCount: 0,
    day: 1,
    brightness: a.brightness,
    sharpness: a.sharpness,
    motion: a.motion,
    audioActivity: a.audioActivity,
    bestSec: a.bestSec,
  }))
  const request = {
    idempotencyKey: 'mixed',
    tier,
    durationSec,
    stylePackId: 'cinematic-memories',
    gradeId: mixed.gradeId,
    musicTrackId: mixed.musicTrackId,
    aspectRatio: mixed.aspectRatio,
    targetFps: mixed.targetFps,
    title: null,
    clips,
    thumbnails: await Promise.all([video, photo].map((a) => readFile(a.thumbnail, 'base64'))),
  }
  expect(CloudRequestSchema.parse(request).clips.map((a) => a.kind)).toEqual(['video', 'photo'])
  const old = { ...request, clips: clips.map(({ kind: _kind, ...a }) => a) }
  expect(CloudRequestSchema.safeParse(old).success).toBe(true)
  expect(
    CloudRequestSchema.safeParse({
      ...request,
      thumbnails: [request.thumbnails[0], await readFile(asset('portrait.jpg').path, 'base64')],
    }).success,
  ).toBe(false)
})

it.each(photoReuseCases)('rejects a photo used more than once ($name)', ({ edit }) => {
  const videos = ['a', 'b', 'c'].map((id) => clip(id))
  expect(validatePlan(edit, { assets: videos })).toEqual(edit)
  const assets = [{ ...videos[0]!, kind: 'photo' as const, bestSec: 0 }, ...videos.slice(1)]
  expect(() => validatePlan(edit, { assets })).toThrow('Repeated footage')
})

it('directs photos fairly in a large catalog and stages stills that open the film', async () => {
  let bits = 19n
  const assets = Array.from({ length: 126 }, (_, i) => {
    const kind = i % 5 === 0 ? 'photo' : 'video'
    bits = BigInt.asUintN(64, bits * 6364136223846793005n + 1n)
    return clip('id-' + i, {
      kind,
      hasAudio: kind === 'video',
      motion: kind === 'video' ? 0.29 : 0,
      audioActivity: kind === 'video' ? 0.29 : 0,
      bestSec: kind === 'video' ? 3 : 0,
      sharpness: 0.78,
      fingerprint: bits.toString(16).padStart(16, '0'),
    })
  })
  const input = { directory: source, assets }
  const mixed = await directEditPlan(input, {
    director: 'local',
    allowSplits: true,
  })
  const find = (id: string) => assets.find((a) => a.id === id)!
  const photos = mixed.shots.filter((s) => find(s.clipId).kind === 'photo')
  expect(photos.length).toBeGreaterThan(1)
  expect(
    mixed.shots.some((s) => s.companionClipIds?.some((id) => find(id).kind !== find(s.clipId).kind)),
  ).toBe(true)
  for (const shot of photos) {
    expect(shot.inSec).toBe(0)
    expect(shot.speed).toBe(1)
    expect(shot.outSec).toBeGreaterThanOrEqual(1.8)
    expect(shot.outSec).toBeLessThanOrEqual(2.8)
    if (!shot.layout) expect(shot.photoMotion).toMatch(/^zoom-(in|out)$/)
  }
  const photosOnly = await directEditPlan(
    { ...input, assets: assets.filter((a) => a.kind === 'photo') },
    { director: 'local' },
  )
  expect(photosOnly.shots.length).toBeGreaterThan(2)

  const candidates = ['same.png', 'companion.png', 'zoom-in.png', 'zoom-out.png', 'portrait.jpg'].map(asset)
  const long = EditPlanSchema.parse({
    ...plan,
    previewHook: true,
    shots: candidates.map((a, i) => ({
      clipId: a.id,
      slotId: 'preview-' + i,
      inSec: 0,
      outSec: 4.5,
      ...(i === 2 && { role: 'hero', photoMotion: 'zoom-in' }),
    })),
  })
  const film = await compileToOpenFilm(catalog, long, { project })
  expect(film.previewDurationSec).toBeGreaterThanOrEqual(6)
  expect(await readFile(join(film.root, 'film.html'), 'utf8')).toContain(
    'src="assets/shot-preview-0.jpg#t=0,',
  )
  expect((await stat(join(film.root, 'assets', 'shot-preview-0.jpg'))).size).toBeGreaterThan(0)
})

const linear = Array.from({ length: 256 }, (_, i) => {
  const x = i / 255
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
})
function lab(rgb: Buffer, i: number) {
  const r = linear[rgb[i]!]!,
    g = linear[rgb[i + 1]!]!,
    b = linear[rgb[i + 2]!]!
  const f = (x: number) => (x > 216 / 24389 ? Math.cbrt(x) : ((24389 / 27) * x + 16) / 116)
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047)
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b)
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883)
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
}
function deltaE(a: Buffer, b: Buffer) {
  expect(a.length).toBe(b.length)
  let delta = 0
  for (let i = 0; i < a.length; i += 3) {
    const first = lab(a, i),
      second = lab(b, i)
    delta += Math.hypot(...first.map((n, j) => n - second[j]!))
  }
  return (3 * delta) / a.length
}

it.each([24, 30] as const)(
  'renders graded stills, splits and smooth motion without a cut gap at %s fps',
  async (fps) => {
    const names = ['same.mp4', 'same.png', 'motion.mp4', 'zoom-in.png', 'zoom-out.png']
    const companion = asset('companion.png')
    const portrait = asset('portrait.jpg')
    const frames = fps === 24 ? 40 : 49
    const edit = EditPlanSchema.parse({
      ...plan,
      targetFps: fps,
      shots: names.map((name, i) => ({
        clipId: asset(name).id,
        slotId: 'mixed-' + i,
        inSec: 0,
        outSec: (frames + (i === 1 || i === 2 ? 2 : 0)) / fps,
        ...(i === 2 && {
          layout: fps === 24 ? 'split-2' : 'split-3',
          companionClipIds: fps === 24 ? [companion.id] : [companion.id, portrait.id],
        }),
        ...(i >= 3 && { photoMotion: i === 3 ? 'zoom-in' : 'zoom-out' }),
      })),
    })
    // Independently scan the same video and photo. The test must exercise a real
    // matching CDL, as well as the shared palette, on both inputs.
    const film = await compileToOpenFilm(catalog, edit, { project })
    const html = await readFile(join(film.root, 'film.html'), 'utf8')
    const cuts = cutsFor(edit, catalog)
    const start = (i: number) => Math.round(cuts[i]!.start * fps)
    expect(start(1) % 3).toBe(1)
    expect(start(2) % 3).toBe(1)
    expect(start(3) % 3).toBe(1)
    expect(html.match(/<video[^>]+id="v0"[^>]+>/)?.[0]).toMatch(
      /--of-lut: url\(looks\/match-.*\.ctf\) url\(looks\/south-sun\.cube\)/,
    )
    const stills = html.match(/<img[^>]+>/g)!
    expect(stills).toHaveLength(fps === 24 ? 5 : 6)
    for (const still of stills) {
      expect(still).toContain(`data-openfilm-frame-cut="${fps}"`)
      expect(still).not.toMatch(/--of-lut|muted|speed=/)
    }
    for (const id of ['paper-2', 'v2-p1', ...(fps === 30 ? ['v2-p2'] : [])]) {
      const still = stills.find((s) => s.includes(`id="${id}"`))!
      expect(still).toContain(`at="${String(cuts[2]!.start)}"`)
      expect(still).toContain(`#t=0,${String(cuts[2]!.end - cuts[2]!.start)}"`)
      expect(still).not.toMatch(/animation|scale:/)
      for (const [, n] of still.matchAll(/(\d+)px/g)) expect(Number(n) % 2).toBe(0)
    }

    const out = join(root, `mixed-${fps}.mp4`)
    const quality = await renderAndVerify(film, { out })
    expect(quality.blackFrames).toBe(0)
    expect(Math.abs(quality.lufs + 14)).toBeLessThanOrEqual(0.7)
    const w = 320,
      h = 180,
      bytes = w * h * 3
    const { data } = await media('ffmpeg', [
      '-v',
      'error',
      '-i',
      out,
      '-vf',
      `scale=${w}:${h}:in_color_matrix=bt709:flags=area,format=rgb24`,
      '-f',
      'rawvideo',
      '-',
    ])
    const frame = (n: number) => data.subarray(n * bytes, (n + 1) * bytes)
    const delta = deltaE(frame(start(1) - 1), frame(start(1)))
    console.info(
      `${fps} fps: rendered photo/video ΔE76 ${delta.toFixed(3)}, ${quality.blackFrames} black frames, ${quality.lufs} LUFS`,
    )
    expect(delta).toBeLessThan(2)
    const rgb = (pixels: Buffer, x: number, y: number) => [
      ...pixels.subarray(3 * (y * w + x), 3 * (y * w + x) + 3),
    ]
    const luma = (pixels: Buffer, x: number, y: number) => rgb(pixels, x, y).reduce((a, b) => a + b) / 3
    const panel = fps === 24 ? 244 : 160
    for (let n = start(2); n < start(3); n++) {
      expect(luma(frame(n), panel, 60)).toBeGreaterThan(65)
      expect(luma(frame(n), panel, 1)).toBeGreaterThan(220)
    }
    for (const i of [3, 4]) {
      const first = start(i),
        end = i === 4 ? film.frames : start(i + 1)
      const edge = (n: number) => {
        const pixels = frame(n)
        return Array.from({ length: 20 }, (_, k) => k + 55).reduce((a, x) =>
          luma(pixels, x + 1, 80) - luma(pixels, x, 80) > luma(pixels, a + 1, 80) - luma(pixels, a, 80)
            ? x
            : a,
        )
      }
      const direction = i === 3 ? 1 : -1
      const change = direction * (edge(first) - edge(end - 1))
      const half = direction * (edge(first) - edge(Math.floor((first + end - 1) / 2)))
      expect(change).toBeGreaterThanOrEqual(3)
      expect(half).toBeGreaterThan(0)
      expect(half).toBeLessThan(change)
    }

    if (fps === 24) {
      const cover = join(root, 'mixed-cover.jpg')
      const spec = CoverSpecSchema.parse({
        frames: [
          { clipId: edit.shots[0]!.clipId, atSec: 0.5 },
          { clipId: companion.id, atSec: 0 },
          { clipId: portrait.id, atSec: 0 },
        ],
        title: '',
        layout: 'editorial-center',
      })
      await renderCover(edit, catalog, spec, cover, { filmRoot: film.root })
      expect(await sharp(cover).metadata()).toMatchObject({
        width: 1080,
        height: 1440,
        format: 'jpeg',
      })
      const rows = await Promise.all(
        [0, 480, 960].map((top) => sharp(cover).extract({ left: 0, top, width: 1080, height: 480 }).stats()),
      )
      expect(rows.every((r) => r.channels.every((c) => c.stdev > 8))).toBe(true)
      // The original must still match, including on a cover cache hit.
      const changed = await stat(companion.path)
      await utimes(companion.path, changed.atime, new Date(changed.mtimeMs + 2000))
      try {
        await expect(renderCover(edit, catalog, spec, cover)).rejects.toThrow('Source changed since scan')
        await expect(compileToOpenFilm(catalog, edit, { project })).rejects.toThrow(
          'Source changed since scan',
        )
      } finally {
        await utimes(companion.path, changed.atime, changed.mtime)
        catalog = await scanDirectory(source, { project })
      }
    }
  },
)

it('renders a photo-only project and recognizes its own image exports on reimport', async () => {
  const dir = join(root, 'stills')
  await mkdir(dir)
  for (const name of ['same.png', 'zoom-in.png', 'companion.png'])
    await copyFile(asset(name).path, join(dir, name))
  const out = join(dir, 'film.mp4')
  const cover = join(dir, 'film-cover.jpg')
  const contactSheet = join(dir, 'sheet.png')
  const options = { out, cover, contactSheet, director: 'local' as const, project: join(root, 'still-project') }
  const input = join(dir, 'same.png')
  const original = await readFile(input)
  await expect(runPipeline(dir, { ...options, contactSheet: input })).rejects.toThrow('Cannot overwrite source media')
  expect(await readFile(input)).toEqual(original)
  const { quality } = await runPipeline(dir, options)
  expect(quality.blackFrames).toBe(0)
  expect(await sharp(cover).metadata()).toMatchObject({ width: 1080, height: 1440 })
  expect((await sharp(contactSheet).metadata()).format).toBe('png')
  const scanned: string[] = []
  const cancel = new AbortController()
  await expect(runPipeline(dir, {
    ...options,
    signal: cancel.signal,
    onAsset: (a) => scanned.push(basename(a.path)),
    onProgress: (step) => { if (step === 'direct') cancel.abort() },
  })).rejects.toMatchObject({ name: 'AbortError' })
  expect(scanned.sort()).toEqual(['companion.png', 'same.png', 'zoom-in.png'])
})
