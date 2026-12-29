import { ZodError } from 'zod'
import { lstatSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  MediaAssetSchema,
  MediaCatalogSchema,
  UnreelProjectStateSchema,
  type MediaAsset,
  type UnreelProjectState,
} from './contracts.js'
import { MediaError, media, probe, rate, pathKey } from './media.js'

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
async function imageSignals(
  path: string,
  duration: number,
  thumbnail: string,
  ratio: number,
  signal?: AbortSignal,
) {
  // Measure only image pixels. Letterbox padding would bias exposure and duplicate detection.
  const width = Math.max(2, 2 * Math.round(80 * Math.min(1, ratio)))
  const height = Math.max(2, 2 * Math.round(80 * Math.min(1, 1 / ratio)))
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
        `scale=${width}:${height}:flags=area,setsar=1,format=rgb24`,
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        '-',
      ],
      signal,
    )
    if (rgb.length !== pixels * 3) continue
    const gray = Buffer.alloc(pixels)
    let sum = 0,
      edge = 0,
      clipped = 0,
      diff = 0,
      hash = 0n
    for (let i = 0; i < pixels; i++) {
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
    previous = gray
    const brightness = sum / (pixels * 255)
    const exposure = unit(1 - clipped / pixels - Math.abs(brightness - 0.48) * 0.7)
    const sharpness = unit(edge / (pixels * 32))
    samples.push({
      rgb,
      at,
      brightness,
      sharpness,
      exposure,
      motion: unit(diff / (pixels * 70)),
      fingerprint: hash.toString(16).padStart(16, '0'),
    })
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
  const tmp = thumbnail + '.' + randomUUID()
  try {
    await writeFile(tmp, jpg, { flag: 'wx', mode: 0o600, signal })
    await rename(tmp, thumbnail)
  } finally {
    await rm(tmp, { force: true })
  }
  return {
    brightness: mean('brightness'),
    sharpness: mean('sharpness'),
    motion: mean('motion'),
    exposure: mean('exposure'),
    fingerprint: samples[Math.floor(samples.length / 2)]!.fingerprint,
    bestSec: samples[best.i]!.at,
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
  const append = (list: [number, number][]) => {
    const last = list.at(-1)
    if (last?.[1] === blocks / 4) last[1] = (blocks + 1) / 4
    else list.push([blocks / 4, (blocks + 1) / 4])
  }
  await media(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      '0:a:0',
      '-vn',
      '-ac',
      '1',
      '-ar',
      '8000',
      '-af',
      'highpass=f=100,lowpass=f=3400',
      '-f',
      's16le',
      '-',
    ],
    signal,
    undefined,
    (data) => {
      const buffer = Buffer.concat([remainder, data])
      let i = 0
      for (; i + 4000 <= buffer.length; i += 4000) {
        let sum = 0
        for (let j = i; j < i + 4000; j += 2) sum += buffer.readInt16LE(j) ** 2
        const rms = Math.sqrt(sum / 2000) / 32768
        energy.push(rms)
        if (rms > 0.003) {
          active++
          append(activeSec)
        }
        if (rms > 0.025) append(voiceEnergySec)
        blocks++
      }
      remainder = Buffer.from(buffer.subarray(i))
    },
  )
  // A continuously loud bed with < 7 dB interdecile range (water, wind)
  // should not trigger music ducking throughout the entire shot.
  energy.sort((a, b) => a - b)
  const steadyAmbience =
    blocks >= 8 &&
    active / blocks > 0.95 &&
    energy[Math.floor(0.9 * blocks)]! < 2.24 * energy[Math.floor(0.1 * blocks)]!
  return { activeSec, voiceEnergySec, steadyAmbience, audioActivity: active / Math.max(1, blocks) }
}
async function analyze(
  path: string, id: string, thumbnail: string, signal: AbortSignal,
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
  const visual = await imageSignals(path, durationSec, thumbnail, rotated ? 1 / aspect : aspect, signal)
  const sound = audio
    ? await audioSignals(path, signal)
    : { activeSec: [], voiceEnergySec: [], audioActivity: 0 }
  return {
    id,
    path,
    durationSec,
    thumbnail,
    transfer,
    hdr: detectTransfer(
      transfer,
      Object.values(tags)
        .filter((t) => /^(apple |s-|c-|v-|d-)?log/i.test(t))
        .join(' '),
    ),
    width: rotated ? video.height : video.width,
    height: rotated ? video.width : video.height,
    fps: rate(video.avg_frame_rate) || rate(video.r_frame_rate),
    hasAudio: !!audio,
    date,
    ...visual,
    ...sound,
  }
}

const videoName = /\.(mp4|m4v|mov|mkv|webm|avi|mts|m2ts|mpg|mpeg)$/i
export type PosterSource = Pick<MediaAsset, 'id'|'path'|'mark'|'durationSec'|'capturedAt'|'size'|'mtimeMs'|'bestSec'>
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
  const files: string[] = []
  const ignore = new Set(options.ignore?.map(pathKey))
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
      else if (e.isFile() && videoName.test(path)) files.push(path)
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
      else if (info.isFile() && videoName.test(path))
        files.push(path)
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
  const thumbnails = join(project, 'thumbnails')
  await mkdir(thumbnails, { recursive: true })
  if (!lstatSync(thumbnails).isDirectory()) throw new Error('Expected a local thumbnail directory')
  const assets: MediaAsset[] = []
  const skipped: { path: string; reason: string }[] = []
  const unique = [...new Map(files.map((file) => [pathKey(file), file])).values()]
  const queue = unique.sort().values()
  async function worker() {
    for (const path of queue) {
      signal.throwIfAborted()
      const prior = cache.get(pathKey(path))
      const key = createHash('sha256').update(pathKey(path)).digest('hex').slice(0, 20)
      const id = prior?.id ?? key
      const thumbnail = join(thumbnails, key + '-v2.jpg')
      const mark = options.marks?.[id] ?? prior?.mark ?? 'auto'
      let asset: MediaAsset
      try {
        const { size, mtimeMs } = await stat(path)
        if (!size) throw new MediaError('Empty media file')
        const cached =
          prior &&
          prior.size === size &&
          prior.mtimeMs === mtimeMs &&
          pathKey(prior.thumbnail) === pathKey(thumbnail) &&
          lstatSync(thumbnail, { throwIfNoEntry: false })?.isFile()
        const preview = options.onPreview
        if (preview && cached) await preview({ ...prior, mark }, signal, unique.length)
        const info = cached ? prior : await analyze(path, id, thumbnail, signal, preview &&
          ((durationSec, date) => preview({
            path, id, mark, size, mtimeMs, durationSec, bestSec: durationSec / 2,
            capturedAt: new Date(Number.isFinite(date) ? date : mtimeMs).toISOString(),
          }, signal, unique.length)))
        const capturedAt =
          'capturedAt' in info
            ? info.capturedAt
            : new Date(Number.isFinite(info.date) ? info.date : mtimeMs).toISOString()
        asset = MediaAssetSchema.parse({ ...info, path, thumbnail, capturedAt, size, mtimeMs, mark })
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
  const catalog = MediaCatalogSchema.parse({ directory: root, assets, skipped })
  await saveState(project, { ...previous, version: 1, catalog })
  return catalog
}

/** Display still, separate from the private low-resolution director contact strip. */
export async function posterFrame(asset: PosterSource, signal?: AbortSignal) {
  for (const at of [asset.bestSec, 0]) {
    const { data } = await media('ffmpeg', [
      '-v', 'error', '-ss', String(at), '-i', asset.path,
      '-map', '0:V:0', '-vf', 'scale=640:360:force_original_aspect_ratio=decrease',
      '-frames:v', '1', '-map_metadata', '-1', '-c:v', 'png', '-f', 'image2pipe', '-',
    ], signal)
    if (data.length) return data
  }
  throw new MediaError('No poster frame')
}
