import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { MediaAsset } from './contracts.js'

export function pathKey(path: string) {
  const absolute = resolve(path)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? absolute.normalize('NFC').toLowerCase()
    : absolute
}
export class MediaError extends Error {}

export async function assertSourceRevision(asset: Pick<MediaAsset, 'path' | 'size' | 'mtimeMs'>) {
  const info = await stat(asset.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    throw new MediaError('Source changed since scan', { cause: error })
  })
  if (!info.isFile() || info.size !== asset.size || info.mtimeMs !== asset.mtimeMs)
    throw new MediaError('Source changed since scan')
}

export function media(
  command: 'ffprobe' | 'ffmpeg',
  args: string[],
  signal?: AbortSignal,
  input?: Buffer,
  onChunk?: (data: Buffer) => void,
  cwd?: string,
) {
  signal?.throwIfAborted()
  return new Promise<{ data: Buffer; log: string }>((resolve, reject) => {
    const child = spawn(command, ['-hide_banner', ...args], {
      windowsHide: true,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const buffers: Buffer[] = []
    let log = ''
    const stop = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', stop, { once: true })
    child.stdout.on('data', (data: Buffer) => {
      if (onChunk) onChunk(data)
      else buffers.push(data)
    })
    child.stderr.setEncoding('utf8').on('data', (line: string) => {
      log = (log + line).slice(-16384)
    })
    child.stdin.on('error', (e: NodeJS.ErrnoException) => {
      if (!['EPIPE', 'EOF', 'ECONNRESET'].includes(e.code ?? '')) reject(e)
    })
    child.stdin.end(input)
    child.on('error', (error) => {
      signal?.removeEventListener('abort', stop)
      reject(signal?.aborted ? signal.reason : error)
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) reject(signal.reason)
      else if (code !== 0) reject(new MediaError(command + ' failed: ' + log.trim().slice(-800)))
      else resolve({ data: Buffer.concat(buffers), log })
    })
  })
}
const stream = z.object({
  codec_type: z.string(),
  width: z.number().optional(),
  sample_aspect_ratio: z.string().optional(),
  height: z.number().optional(),
  duration: z.string().optional(),
  avg_frame_rate: z.string().optional(),
  r_frame_rate: z.string().optional(),
  color_transfer: z.string().optional(),
  color_space: z.string().optional(),
  color_primaries: z.string().optional(),
  nb_frames: z.string().optional(),
  start_time: z.string().optional(),
  tags: z.record(z.string(), z.string()).optional(),
  disposition: z.object({ attached_pic: z.number() }).optional(),
  side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
})
const probeSchema = z.object({
  streams: z.array(stream),
  format: z.object({ duration: z.string().optional(), tags: z.record(z.string(), z.string()).optional() }),
})
export async function probe(file: string, signal?: AbortSignal) {
  const { data } = await media(
    'ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file],
    signal,
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(data.toString())
  } catch (error) {
    throw new MediaError(`Invalid ffprobe output: ${error instanceof Error ? error.message : String(error)}`)
  }
  const { streams, format } = probeSchema.parse(parsed)
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!video) throw new MediaError('Missing video stream')
  const audio = streams.find((s) => s.codec_type === 'audio')
  return { video, audio, format }
}
export function rate(value?: string) {
  const [n, d = '1'] = (value ?? '').split('/')
  return Number(n) / Number(d)
}
