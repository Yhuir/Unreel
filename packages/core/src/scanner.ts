import { ZodError } from 'zod'
import { lstatSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import {
  MediaAssetSchema,
  MediaCatalogSchema,
  UnreelProjectStateSchema,
  type MediaAsset,
  type UnreelProjectState,
} from './contracts.js'
import { displayMapper, displayTransforms } from './openfilm-adapter.js'
import { MediaError, assertSourceRevision, media, probe, rate, pathKey } from './media.js'
import { normalizePhoto, photoPath } from './photos.js'

export function detectTransfer(transfer: string, profile = ''): MediaAsset['hdr'] {
  if (/arib-std-b67|hlg/i.test(transfer)) return 'HLG'
  if (/smpte2084|^pq$/i.test(transfer)) return 'PQ'
  return /log/i.test(transfer + ' ' + profile) ? 'Log' : 'SDR'
}
export async function saveState(project: string, state: UnreelProjectState) {
  const tmp = join(project, randomUUID() + '.tmp')
  try {
    await writeFile(tmp, JSON.stringify(UnreelProjectStateSchema.parse(state)), { mode: 0o600, flag: 'wx' })
    await rename(tmp, join(project, 'unreel.json'))
  } finally {
    await rm(tmp, { force: true })
  }
}
export async function loadState(project: string) {
  try {
    return UnreelProjectStateSchema.parse(JSON.parse(await readFile(join(project, 'unreel.json'), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const unit = (v: number) => Math.max(0, Math.min(1, v))

// Full-range RGB to BT.709 studio swing (the units reported by signalstats).
function colorMeter() {
  let size = 0
  const bins = new Uint32Array(256)
  let ySum = 0,
    uSum = 0,
    vSum = 0,
    sat = 0
  function pixel(rgb: Buffer, i: number) {
    size++
    const r = rgb[i]!,
      g = rgb[i + 1]!,
      b = rgb[i + 2]!
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const y = Math.round(16 + (luma * 219) / 255)
    const u = Math.round(((b - luma) * 112) / (255 * 0.9278))
    const v = Math.round(((r - luma) * 112) / (255 * 0.7874))
    bins[y] = bins[y]! + 1
    ySum += y
    uSum += u
    vSum += v
    sat += Math.floor(Math.sqrt(u * u + v * v))
  }
  const percentile = (p: number) => {
    let sum = 0
    return bins.findIndex((count) => (sum += count) >= size * p)
  }
  function stats() {
    return {
      yLow: percentile(0.1),
      yAvg: ySum / size,
      yHigh: percentile(0.9),
      satAvg: sat / size,
      uAvg: 128 + uSum / size,
      vAvg: 128 + vSum / size,
    }
  }
  return { pixel, stats }
}
export function colorStats(rgb: Buffer) {
  if (!rgb.length || rgb.length % 3) throw new MediaError('Expected RGB24 pixels')
  const meter = colorMeter()
  for (let i = 0; i < rgb.length; i += 3) meter.pixel(rgb, i)
  return meter.stats()
}
function frameSignals(
  rgb: Buffer,
  width: number,
  height: number,
  meter: ReturnType<typeof colorMeter>,
  previous?: Buffer,
) {
  const pixels = width * height
  const gray = Buffer.alloc(pixels)
  let sum = 0,
    edge = 0,
    clipped = 0,
    diff = 0,
    hash = 0n
  for (let i = 0; i < pixels; i++) {
    meter.pixel(rgb, i * 3)
    const y = (rgb[i * 3]! * 54 + rgb[i * 3 + 1]! * 183 + rgb[i * 3 + 2]! * 19) >> 8
    gray[i] = y
    sum += y
    if (y < 10 || y > 246) clipped++
    if (i >= width && i % width) edge += Math.abs(y - gray[i - 1]!) + Math.abs(y - gray[i - width]!)
    if (previous) diff += Math.abs(y - previous[i]!)
  }
  for (let row = 0; row < 8; row++)
    for (let col = 0; col < 8; col++) {
      const offset = Math.floor(((row + 0.5) * height) / 8) * width
      const left = offset + Math.floor(((col + 0.4) * width) / 9)
      const right = offset + Math.floor(((col + 1) * width) / 9)
      hash = (hash << 1n) | (gray[left]! > gray[right]! ? 1n : 0n)
    }
  const brightness = sum / (pixels * 255)
  return {
    gray,
    brightness,
    exposure: unit(1 - clipped / pixels - Math.abs(brightness - 0.48) * 0.7),
    sharpness: unit(edge / (pixels * 32)),
    motion: unit(diff / (pixels * 70)),
    fingerprint: hash.toString(16).padStart(16, '0'),
  }
}

async function writeImage(path: string, data: Buffer, signal?: AbortSignal) {
  const tmp = path + '.' + randomUUID()
  try {
    await writeFile(tmp, data, { flag: 'wx', mode: 0o600, signal })
    signal?.throwIfAborted()
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

async function analyzePhoto(
  source: Pick<MediaAsset, 'path' | 'size' | 'mtimeMs'>,
  normalizedPath: string,
  thumbnail: string,
  signal: AbortSignal,
) {
  const { default: sharp } = await import('sharp')
  const { path, size } = source
  const normalized = await normalizePhoto(path, size, dirname(normalizedPath), signal)
  const { width, height } = normalized.info
  const sample = await sharp(normalized.data)
    .resize(160, 160, { fit: 'inside' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  const meter = colorMeter()
  const { brightness, exposure, sharpness, fingerprint } = frameSignals(
    sample.data,
    sample.info.width,
    sample.info.height,
    meter,
  )
  const stats = meter.stats()
  if (sharpness < 0.015) throw new MediaError('Photo has too little visible detail')
  const jpg = await sharp(sample.data, { raw: sample.info }).jpeg({ quality: 85 }).toBuffer()
  await assertSourceRevision(source)
  await writeImage(normalizedPath, normalized.data, signal)
  await writeImage(thumbnail, jpg, signal)
  return {
    kind: 'photo' as const,
    normalizedPath,
    date: normalized.date,
    width,
    height,
    durationSec: 6,
    fps: 30,
    hasAudio: false,
    transfer: 'srgb',
    hdr: 'SDR' as const,
    bestSec: 0,
    motion: 0,
    windRatio: 0,
    audioActivity: 0,
    steadyAmbience: false,
    activeSec: [],
    voiceEnergySec: [],
    colorStats: stats,
    brightness,
    exposure,
    sharpness,
    fingerprint,
  }
}

async function imageSignals(
  path: string,
  duration: number,
  thumbnail: string,
  ratio: number,
  matrix: string | undefined,
  map: ((rgb: Buffer) => void) | undefined,
  signal?: AbortSignal,
) {
  // Measure only image pixels. Letterbox padding would bias exposure and duplicate detection.
  const width = Math.max(2, 2 * Math.round(80 * Math.min(1, ratio)))
  const height = Math.max(2, 2 * Math.round(80 * Math.min(1, 1 / ratio)))
  const meter = colorMeter()
  const pixels = width * height
  const count = Math.max(1, Math.min(12, Math.floor(duration * 2)))
  const samples: (Pick<MediaAsset, 'brightness' | 'motion' | 'sharpness' | 'exposure' | 'fingerprint'> & {
    rgb: Buffer
    at: number
  })[] = []
  let previous: Buffer | undefined
  for (let sample = 0; sample < count; sample++) {
    // Input seek bounds decoding to the preceding keyframe. Keep seeks serial per scan worker.
    const at = (duration * (sample + 0.5)) / count
    const { data: rgb } = await media(
      'ffmpeg',
      [
        '-v',
        'error',
        '-ss',
        String(at),
        '-i',
        path,
        '-an',
        '-map',
        '0:V:0',
        '-vf',
        `scale=${width}:${height}:flags=area:in_color_matrix=${matrix && matrix !== 'unknown' ? 'auto' : 'bt709'},setsar=1,format=rgb24`,
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        '-',
      ],
      signal,
    )
    if (rgb.length !== pixels * 3) continue
    map?.(rgb)
    const { gray, ...visual } = frameSignals(rgb, width, height, meter, previous)
    previous = gray
    samples.push({ ...visual, rgb, at })
  }
  if (!samples.length) throw new MediaError('No decodable frames')
  const mean = (key: 'brightness' | 'motion' | 'sharpness' | 'exposure') =>
    samples.reduce((s, r) => s + r[key], 0) / samples.length
  const best = samples.reduce(
    (best, r, i) => {
      const score =
        r.exposure +
        0.45 * r.sharpness -
        0.15 * Math.abs(r.motion - 0.25) -
        0.2 * Math.abs((i + 0.5) / samples.length - 0.5)
      return score > best.score ? { i, score } : best
    },
    { i: 0, score: -Infinity },
  )
  const frames = [0.15, 0.5, 0.85].map((t) => samples[Math.floor(t * samples.length)]!.rgb)
  const { data: jpg } = await media(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'rawvideo',
      '-s',
      `${width}x${height}`,
      '-pix_fmt',
      'rgb24',
      '-i',
      '-',
      '-vf',
      'tile=3x1',
      '-frames:v',
      '1',
      '-map_metadata',
      '-1',
      '-q:v',
      '3',
      '-c:v',
      'mjpeg',
      '-f',
      'image2pipe',
      '-',
    ],
    signal,
    Buffer.concat(frames),
  )
  await writeImage(thumbnail, jpg, signal)
  return {
    colorStats: meter.stats(),
    brightness: mean('brightness'),
    sharpness: mean('sharpness'),
    motion: mean('motion'),
    exposure: mean('exposure'),
    fingerprint: samples[Math.floor(samples.length / 2)]!.fingerprint,
    bestSec: samples[best.i]!.at,
  }
}

// Second-order Butterworth sections, with state carried across PCM chunks.
function section(hz: number, high: boolean) {
  const k = Math.tan((Math.PI * hz) / 8000)
  const norm = 1 / (1 + Math.SQRT2 * k + k * k)
  const b = (high ? 1 : k * k) * norm
  const a1 = 2 * (k * k - 1) * norm,
    a2 = (1 - Math.SQRT2 * k + k * k) * norm
  let z1 = 0,
    z2 = 0
  return (input: number) => {
    const out = b * input + z1
    z1 = (high ? -2 : 2) * b * input - a1 * out + z2
    z2 = b * input - a2 * out
    return out
  }
}
// Speech-band energy is a hint for selection. The mixer runs its own speech detector.
async function audioSignals(path: string, signal?: AbortSignal) {
  const activeSec: [number, number][] = [],
    voiceEnergySec: [number, number][] = []
  const energy: number[] = []
  let remainder = Buffer.alloc(0),
    blocks = 0,
    active = 0
  const append = (list: [number, number][], length: number) => {
    const last = list.at(-1)
    if (last?.[1] === blocks / 4) last[1] = blocks / 4 + length
    else list.push([blocks / 4, blocks / 4 + length])
  }
  const lowCut = section(20, true),
    windCut = section(150, false)
  const voiceCut = section(300, true),
    voiceTop = section(3400, false)
  let total = 0,
    wind = 0
  const consume = (pcm: Buffer) => {
    let sum = 0
    for (let j = 0; j + 1 < pcm.length; j += 2) {
      const value = pcm.readInt16LE(j) / 32768
      total += value * value
      wind += windCut(lowCut(value)) ** 2
      sum += voiceTop(voiceCut(value)) ** 2
    }
    const rms = Math.sqrt(sum / (pcm.length / 2))
    energy.push(rms)
    if (rms > 0.003) {
      active++
      append(activeSec, pcm.length / 16000)
    }
    if (rms > 0.025) append(voiceEnergySec, pcm.length / 16000)
    blocks++
  }
  await media(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
    signal,
    undefined,
    (data) => {
      const buffer = Buffer.concat([remainder, data])
      let i = 0
      for (; i + 4000 <= buffer.length; i += 4000) consume(buffer.subarray(i, i + 4000))
      remainder = Buffer.from(buffer.subarray(i))
    },
  )
  if (remainder.length >= 2) consume(remainder)
  // A continuously loud bed with < 7 dB interdecile range (water, wind)
  // should not trigger music ducking throughout the entire shot.
  energy.sort((a, b) => a - b)
  const steadyAmbience =
    blocks >= 8 &&
    active / blocks > 0.95 &&
    energy[Math.floor(0.9 * blocks)]! < 2.24 * energy[Math.floor(0.1 * blocks)]!
  return {
    activeSec,
    voiceEnergySec,
    steadyAmbience,
    windRatio: total ? unit(wind / total) : 0,
    audioActivity: active / Math.max(1, blocks),
  }
}
async function analyze(
  path: string,
  id: string,
  thumbnail: string,
  signal: AbortSignal,
  preview?: (durationSec: number, date: number) => Promise<void>,
) {
  const { video, audio, format } = await probe(path, signal)
  const durationSec = Number(video.duration ?? format.duration)
  if (!(durationSec > 0 && Number.isFinite(durationSec))) throw new MediaError('Invalid media duration')
  const rotation =
    video.side_data_list?.find((s) => s.rotation !== undefined)?.rotation ?? Number(video.tags?.rotate ?? 0)
  const rotated = Math.abs(rotation) % 180 === 90
  if (!video.width || !video.height) throw new MediaError('Invalid video dimensions')
  const sar = rate(video.sample_aspect_ratio?.replace(':', '/'))
  const aspect = (video.width * (Number.isFinite(sar) && sar > 0 ? sar : 1)) / video.height
  const tags = { ...format.tags, ...video.tags }
  const transfer =
    Object.values(tags).find((t) => /^apple[ -]?log/i.test(t)) ?? video.color_transfer ?? 'unknown'
  const date = Date.parse(tags.creation_time ?? tags['com.apple.quicktime.creationdate'] ?? '')
  await preview?.(durationSec, date)
  const hdr = detectTransfer(
    transfer,
    Object.values(tags)
      .filter((t) => /^(apple |s-|c-|v-|d-)?log/i.test(t))
      .join(' '),
  )
  const map = await displayMapper(displayTransforms(hdr, transfer))
  const visual = await imageSignals(
    path,
    durationSec,
    thumbnail,
    rotated ? 1 / aspect : aspect,
    video.color_space,
    map,
    signal,
  )
  const sound = audio
    ? await audioSignals(path, signal)
    : { activeSec: [], voiceEnergySec: [], audioActivity: 0, windRatio: 0 }
  return {
    id,
    path,
    kind: 'video' as const,
    durationSec,
    thumbnail,
    transfer,
    matrix: video.color_space,
    hdr,
    width: rotated ? video.height : video.width,
    height: rotated ? video.width : video.height,
    fps: rate(video.avg_frame_rate) || rate(video.r_frame_rate),
    hasAudio: !!audio,
    date,
    ...visual,
    ...sound,
  }
}

const photoExtensions = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif']
export const mediaExtensions = [
  'mp4',
  'm4v',
  'mov',
  'mkv',
  'webm',
  'avi',
  'mts',
  'm2ts',
  'mpg',
  'mpeg',
  ...photoExtensions,
]
const extension = (path: string) => extname(path).slice(1).toLowerCase()
const isPhoto = (path: string) => photoExtensions.includes(extension(path))
const isMedia = (path: string) => mediaExtensions.includes(extension(path))

export type PosterSource = Pick<
  MediaAsset,
  | 'id'
  | 'path'
  | 'kind'
  | 'normalizedPath'
  | 'mark'
  | 'durationSec'
  | 'capturedAt'
  | 'size'
  | 'mtimeMs'
  | 'bestSec'
>
export interface ScanOptions {
  project: string
  concurrency?: number
  signal?: AbortSignal
  onAsset?: (asset: MediaAsset, done: number, total: number) => void
  marks?: Record<string, MediaAsset['mark']>
  ignore?: string[]
  /** Explicit files or directories from a native picker. Never scan their siblings. */
  sources?: readonly string[]
  /** Early display only. A later decode error can still exclude this clip from the final catalog. */
  onPreview?: (asset: PosterSource, signal: AbortSignal, total: number) => Promise<void>
}
export async function scanDirectory(directory: string, options: ScanOptions) {
  const project = resolve(options.project),
    root = resolve(directory)
  const concurrency = options.concurrency ?? 3
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4)
    throw new Error('Expected 1–4 scan workers')
  const controller = new AbortController()
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
  signal.throwIfAborted()
  const state = await loadState(project)
  const previous = state && pathKey(state.catalog.directory) === pathKey(root) ? state : undefined
  const cache = new Map(previous?.catalog.assets.map((asset) => [pathKey(asset.path), asset]))
  const thumbnails = join(project, 'thumbnails')
  const photos = join(project, 'photos')
  const files: string[] = []
  const ignore = new Set([...(options.ignore ?? []), thumbnails, photos].map(pathKey))
  async function visit(dir: string) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      signal.throwIfAborted()
      const path = join(dir, e.name)
      if (e.name.startsWith('.') || pathKey(path) === pathKey(project) || ignore.has(pathKey(path))) continue
      if (
        e.isDirectory() &&
        (e.name.endsWith('.unreel') || (pathKey(project) === pathKey(root) && /^film-[\w-]{6}$/.test(e.name)))
      )
        continue
      if (e.isDirectory()) await visit(path)
      else if (e.isFile() && isMedia(path)) files.push(path)
    }
  }
  if (!options.sources) await visit(root)
  else {
    for (const source of options.sources) {
      signal.throwIfAborted()
      const path = resolve(source)
      if (ignore.has(pathKey(path)) || pathKey(path) === pathKey(project)) continue
      const info = await lstat(path)
      if (info.isDirectory()) await visit(path)
      else if (info.isFile() && isMedia(path)) files.push(path)
    }
  }
  if (previous) {
    const present = new Set(files.map(pathKey))
    if (
      previous.catalog.assets.some(
        (a) => (options.marks?.[a.id] ?? a.mark) === 'must_keep' && !present.has(pathKey(a.path)),
      )
    )
      throw new Error('A must_keep source is missing')
  }
  await mkdir(thumbnails, { recursive: true })
  if (!lstatSync(thumbnails).isDirectory()) throw new Error('Expected a local thumbnail directory')
  const assets: MediaAsset[] = []
  const skipped: { path: string; reason: string }[] = []
  const unique = [...new Map(files.map((file) => [pathKey(file), file])).values()]
  if (unique.some(isPhoto)) {
    await mkdir(photos, { recursive: true })
    if (!(await lstat(photos)).isDirectory()) throw new Error('Expected a local photo cache directory')
  }
  const queue = unique.sort().values()
  async function worker() {
    for (const path of queue) {
      signal.throwIfAborted()
      const prior = cache.get(pathKey(path))
      const key = createHash('sha256').update(pathKey(path)).digest('hex').slice(0, 20)
      const id = prior?.id ?? key
      const kind = isPhoto(path) ? 'photo' : 'video'
      const thumbnail = join(thumbnails, key + '-v2.jpg')
      const normalizedPath = join(photos, key + '-v1.jpg')
      const mark = options.marks?.[id] ?? prior?.mark ?? 'auto'
      let asset: MediaAsset
      try {
        const { size, mtimeMs } = await stat(path)
        if (!size) throw new MediaError('Empty media file')
        const normalized =
          prior?.normalizedPath && pathKey(prior.normalizedPath) === pathKey(normalizedPath)
            ? lstatSync(normalizedPath, { throwIfNoEntry: false })
            : undefined
        const cached =
          prior?.kind === kind &&
          (kind === 'video' || (normalized?.isFile() && normalized.size > 0)) &&
          prior.colorStats &&
          prior.windRatio !== undefined &&
          prior.size === size &&
          prior.mtimeMs === mtimeMs &&
          pathKey(prior.thumbnail) === pathKey(thumbnail) &&
          lstatSync(thumbnail, { throwIfNoEntry: false })?.isFile()
        const preview = options.onPreview
        if (preview && cached && kind === 'video') await preview({ ...prior, mark }, signal, unique.length)
        const info = cached
          ? prior
          : kind === 'photo'
            ? await analyzePhoto({ path, size, mtimeMs }, normalizedPath, thumbnail, signal)
            : await analyze(
                path,
                id,
                thumbnail,
                signal,
                preview &&
                  ((durationSec, date) =>
                    preview(
                      {
                        path,
                        kind,
                        id,
                        mark,
                        size,
                        mtimeMs,
                        durationSec,
                        bestSec: durationSec / 2,
                        capturedAt: new Date(Number.isFinite(date) ? date : mtimeMs).toISOString(),
                      },
                      signal,
                      unique.length,
                    )),
              )
        const capturedAt =
          'capturedAt' in info
            ? info.capturedAt
            : new Date(Number.isFinite(info.date) ? info.date : mtimeMs).toISOString()
        asset = MediaAssetSchema.parse({
          ...info,
          ...(kind === 'photo' && { normalizedPath }),
          id,
          path,
          thumbnail,
          capturedAt,
          size,
          mtimeMs,
          mark,
        })
        if (
          kind === 'video' &&
          prior?.transcript &&
          prior.size === size &&
          prior.mtimeMs === mtimeMs &&
          prior.fingerprint === asset.fingerprint
        )
          asset.transcript = prior.transcript
        if (preview && kind === 'photo') await preview(asset, signal, unique.length)
      } catch (error) {
        signal.throwIfAborted()
        // Source damage is recoverable. Missing binaries and filesystem failures are not.
        const code = (error as NodeJS.ErrnoException).code
        if (!(
          error instanceof MediaError ||
          error instanceof ZodError ||
          (code === 'ENOENT' && (error as NodeJS.ErrnoException).path === path)
        ))
          throw error
        const reason = error instanceof Error ? error.message : 'Invalid media'
        if (mark === 'must_keep')
          throw new Error('Cannot read must_keep clip: ' + path + ' ' + reason, { cause: error })
        skipped.push({ path, reason })
        continue
      }
      assets.push(asset)
      options.onAsset?.(asset, assets.length + skipped.length, unique.length)
    }
  }
  const jobs = Array.from({ length: concurrency }, worker)
  try {
    await Promise.all(jobs)
  } catch (error) {
    controller.abort()
    await Promise.allSettled(jobs)
    throw error
  }
  signal.throwIfAborted()
  const seen = new Set(assets.map((a) => a.id))
  if (Object.entries(options.marks ?? {}).some(([id, mark]) => mark === 'must_keep' && !seen.has(id)))
    throw new Error('A must_keep source is missing')
  assets.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt) || a.path.localeCompare(b.path))
  skipped.sort((a, b) => a.path.localeCompare(b.path))
  const catalog = MediaCatalogSchema.parse({
    directory: root,
    assets,
    skipped,
    customTracks: previous?.catalog.customTracks,
  })
  await saveState(project, { ...previous, version: 1, catalog })
  return catalog
}

/** Display still, separate from the private low-resolution director contact strip. */
export async function posterFrame(asset: PosterSource, signal?: AbortSignal) {
  if (asset.kind === 'photo') {
    signal?.throwIfAborted()
    await assertSourceRevision(asset)
    const { default: sharp } = await import('sharp')
    const data = await sharp(await photoPath(asset))
      .rotate()
      .toColorspace('srgb')
      .resize(640, 360, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer()
    signal?.throwIfAborted()
    return data
  }
  for (const at of [asset.bestSec, 0]) {
    const { data } = await media(
      'ffmpeg',
      [
        '-v',
        'error',
        '-ss',
        String(at),
        '-i',
        asset.path,
        '-map',
        '0:V:0',
        '-vf',
        'scale=640:360:force_original_aspect_ratio=decrease',
        '-frames:v',
        '1',
        '-map_metadata',
        '-1',
        '-c:v',
        'png',
        '-f',
        'image2pipe',
        '-',
      ],
      signal,
    )
    if (data.length) return data
  }
  throw new MediaError('No poster frame')
}
