import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { z } from 'zod'
import { CustomTrackSchema, type CustomTrack, type MediaCatalog } from './contracts.js'
import { media, pathKey } from './media.js'

// 100 Hz RMS envelope. Positive changes retain transients without overweighting loud passages.
function rhythm(data: Buffer, durationSec: number) {
  const energy: number[] = []
  const onset: number[] = []
  for (let i = 0; i + 160 <= data.length; i += 160) {
    let power = 0
    for (let j = i; j < i + 160; j += 2) power += data.readInt16LE(j) ** 2
    const rms = Math.sqrt(power / 80)
    onset.push(Math.max(0, Math.sqrt(rms) - Math.sqrt(energy.at(-1) ?? 0)))
    energy.push(rms)
  }
  if (!energy.some((v) => v > 1)) throw new Error('Silent music file')
  // Score several multiples of each period, including fractional frame lags.
  const corr = Array.from({ length: 402 }, (_, lag) => {
    let sum = 0
    for (let j = lag; j < onset.length; j++) sum += onset[j]! * onset[j - lag]!
    return sum
  })
  let bpm = 100,
    best = -1
  for (let tenth = 600; tenth <= 1600; tenth++) {
    let score = 0
    for (let k = 1; k <= 4; k++) {
      const lag = (60000 * k) / tenth
      const i = Math.floor(lag)
      score += (corr[i]! + (lag - i) * (corr[i + 1]! - corr[i]!)) / Math.sqrt(k)
    }
    if (score > best) {
      best = score
      bpm = tenth / 10
    }
  }
  const period = 6000 / bpm
  const phases = Array<number>(Math.round(period)).fill(0)
  for (const [i, v] of onset.entries()) {
    const bin = Math.round(((i % period) / period) * phases.length) % phases.length
    phases[bin] = phases[bin]! + v
  }
  const phase = phases.indexOf(Math.max(...phases))
  const beatsSec: number[] = []
  for (let i = phase; i < durationSec * 100; i += period) {
    const t = Math.round(i * 10) / 1000
    if (t < durationSec) beatsSec.push(t)
  }
  // Find the largest energy lift, sustained high point and release in musical order.
  const prefix = [0]
  for (const v of energy) prefix.push(prefix.at(-1)! + v)
  const window = Math.min(400, Math.floor(energy.length / 10))
  function section(lo: number, hi: number, score: (before: number, after: number) => number) {
    const candidates = beatsSec.filter((t) => t >= lo * durationSec && t <= hi * durationSec)
    let max = -Infinity,
      time = (durationSec * (lo + hi)) / 2
    for (const t of candidates) {
      const i = Math.round(t * 100)
      const value = score(prefix[i]! - prefix[i - window]!, prefix[i + window]! - prefix[i]!)
      if (value > max) {
        time = t
        max = value
      }
    }
    return time
  }
  return {
    bpm,
    beatsSec,
    sections: {
      intro: 0,
      build: section(0.11, 0.37, (a, b) => b - a),
      climax: section(0.4, 0.74, (a, b) => a + b),
      outro: section(0.77, 0.89, (a, b) => a - b),
    },
  }
}

export async function analyzeMusic(file: string, signal?: AbortSignal): Promise<CustomTrack> {
  signal?.throwIfAborted()
  const path = resolve(file)
  const ext = extname(path)
  if (!/^\.(mp3|wav|m4a)$/i.test(ext)) throw new Error('Unsupported music extension')
  const source = await stat(path)
  const { size, mtimeMs } = source
  if (!source.isFile() || !size) throw new Error('Empty music file')
  const input = ['-protocol_whitelist', 'file', '-format_whitelist', 'mp3,wav,mov,mp4,m4a,3gp,3g2,mj2']
  const metadata = await media(
    'ffprobe',
    [
      '-v',
      'error',
      ...input,
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=duration,codec_name:format=duration',
      '-of',
      'json',
      path,
    ],
    signal,
  )
  const { streams, format } = z
    .object({
      streams: z.array(z.object({ codec_name: z.string(), duration: z.string().optional() })),
      format: z.object({ duration: z.string().optional() }),
    })
    .parse(JSON.parse(metadata.data.toString()))
  const streamDuration = Number(streams[0]?.duration)
  const duration = Number.isFinite(streamDuration) ? streamDuration : Number(format.duration)
  if (!streams.length || !(duration >= 5 && duration <= 1800))
    throw new Error('Expected 5–1800 seconds of audio')
  const { data } = await media(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      ...input,
      '-i',
      path,
      '-map',
      '0:a:0',
      '-t',
      '1801',
      '-ac',
      '1',
      '-ar',
      '8000',
      '-f',
      's16le',
      'pipe:1',
    ],
    signal,
  )
  const durationSec = data.length / 16000
  if (durationSec < 5 || durationSec > 1800 || Math.abs(durationSec - duration) > 0.25)
    throw new Error('Invalid decoded music duration')
  const after = await stat(path)
  if (size !== after.size || mtimeMs !== after.mtimeMs) throw new Error('Music changed during analysis')
  signal?.throwIfAborted()
  const id = 'local-' + createHash('sha256').update(pathKey(path)).digest('hex').slice(0, 24)
  return CustomTrackSchema.parse({
    id,
    title: basename(path, ext).slice(0, 128),
    path,
    size,
    mtimeMs,
    durationSec,
    ...rhythm(data, durationSec),
  })
}

export function withMusic(catalog: MediaCatalog, track: CustomTrack): MediaCatalog {
  return {
    ...catalog,
    customTracks: [...(catalog.customTracks ?? []).filter((t) => t.id !== track.id), track],
  }
}
