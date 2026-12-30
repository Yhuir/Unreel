import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import {
  speechText,
  TranscriptSchema,
  type TranscriptSegment,
  type MediaAsset,
  type MediaCatalog,
} from './contracts.js'
import { media } from './media.js'
import { connection, modelContent, selectDirector, type DirectOptions } from './provider.js'
import { ensureWhisperModel, whisperBinary, whisperTranscribe } from './whisper.js'

export { ensureWhisperModel }
export interface AsrProvider {
  transcribe(wav: string, signal: AbortSignal): Promise<TranscriptSegment[]>
}
export type AsrOptions = Pick<DirectOptions, 'captions' | 'director' | 'env' | 'signal'> & {
  modelDir?: string
  asrProvider?: AsrProvider | 'local-whisper'
  asrTimeoutMs?: number
}

export function needsSpeechAsr(asset: MediaAsset) {
  return asset.kind === 'video' && asset.hasAudio && !asset.steadyAmbience && asset.voiceEnergySec.length > 0
}

const verbose = z.object({
  segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })).max(2048),
})
const rawSegments = z
  .array(z.strictObject({ startSec: z.number(), endSec: z.number(), text: z.string() }))
  .max(2048)
const sentences = z.strictObject({ segments: rawSegments })

// Apply the project contract only after repairing common decoder artifacts.
// Count Unicode characters for timing, but respect Zod's UTF-16 length cap.
export function normalizeTranscript(rows: TranscriptSegment[]) {
  const result: TranscriptSegment[] = []
  for (const row of rows.toSorted((a, b) => a.startSec - b.startSec)) {
    const start = Math.max(result.at(-1)?.endSec ?? 0, row.startSec)
    const end = row.endSec
    const text = speechText(row.text)
    if (!text || end <= start) continue
    const chars = Array.from(text)
    let from = start,
      chunk = ''
    for (const [i, char] of chars.entries()) {
      if (chunk.length + char.length > 200) {
        const to = start + (end - start) * (i / chars.length)
        if (to > from && chunk.trim()) result.push({ startSec: from, endSec: to, text: chunk })
        from = to
        chunk = ''
      }
      chunk += char
    }
    if (end > from && chunk.trim()) result.push({ startSec: from, endSec: end, text: chunk })
  }
  return TranscriptSchema.parse(result)
}
const prompt =
  'Transcribe speech in its original language, using simplified Chinese for Mandarin. Ignore music and noise. Return non-overlapping complete sentences with startSec and endSec in seconds. No speech means an empty segments array.'
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['segments'],
  properties: {
    segments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['startSec', 'endSec', 'text'],
        properties: { startSec: { type: 'number' }, endSec: { type: 'number' }, text: { type: 'string' } },
      },
    },
  },
}
async function parseOpenAI(raw: string) {
  if (raw.trimStart().startsWith('WEBVTT')) {
    const { readVtt }: { readVtt(text: string): { cues: z.infer<typeof verbose>['segments'] } } =
      await import(String('openfilm/kernel/webvtt'))
    const { cues } = readVtt(raw.trimStart())
    if (!cues.length && raw.includes('-->')) throw new Error('Invalid VTT')
    return cues.map(({ start, end, text }) => ({ startSec: start, endSec: end, text }))
  }
  return verbose
    .parse(JSON.parse(raw))
    .segments.map(({ start, end, text }) => ({ startSec: start, endSec: end, text }))
}

export function onlineAsr(
  director: 'openai' | 'antigravity' | 'gemini',
  env: NodeJS.ProcessEnv,
): AsrProvider {
  const c = connection(director, env)
  return {
    async transcribe(wav, signal) {
      try {
        const bytes = await readFile(wav, { signal })
        let body: FormData | string
        let url = c.base
        const headers: Record<string, string> = {}
        if (c.protocol === 'gemini') headers['x-goog-api-key'] = c.key
        else headers.Authorization = 'Bearer ' + c.key
        if (director === 'openai') {
          url += '/audio/transcriptions'
          body = new FormData()
          body.set('model', env.OPENAI_ASR_MODEL ?? 'whisper-1')
          body.set('file', new Blob([bytes], { type: 'audio/wav' }), 'clip.wav')
          body.set('response_format', 'verbose_json')
        } else {
          const data = bytes.toString('base64')
          headers['Content-Type'] = 'application/json'
          if (c.protocol === 'gemini') {
            url += '/models/' + encodeURIComponent(c.model) + ':generateContent'
            body = JSON.stringify({
              contents: [
                { role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType: 'audio/wav', data } }] },
              ],
              generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
            })
          } else {
            url += '/chat/completions'
            body = JSON.stringify({
              model: c.model,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: prompt },
                    { type: 'input_audio', input_audio: { format: 'wav', data } },
                  ],
                },
              ],
              response_format: {
                type: 'json_schema',
                json_schema: { name: 'transcript', strict: true, schema },
              },
            })
          }
        }
        const response = await fetch(url, { method: 'POST', headers, body, signal, redirect: 'error' })
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          throw new Error('ASR request failed')
        }
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of response.body) {
          size += chunk.byteLength
          if (size > 2 * 1024 * 1024) throw new Error('ASR output too large')
          chunks.push(Buffer.from(chunk))
        }
        const raw = Buffer.concat(chunks).toString()
        const rows =
          director === 'openai'
            ? await parseOpenAI(raw)
            : sentences.parse(modelContent(raw, c.protocol === 'gemini')).segments
        if (rows.some((s) => s.text.includes(c.key))) throw new Error('Unsafe response')
        return normalizeTranscript(rows)
      } catch {
        signal.throwIfAborted()
        throw new Error('Speech transcription failed')
      }
    },
  }
}

async function provider(o: AsrOptions): Promise<AsrProvider | undefined> {
  const custom = o.asrProvider
  if (typeof custom === 'object')
    return {
      async transcribe(wav, signal) {
        return normalizeTranscript(rawSegments.parse(await custom.transcribe(wav, signal)))
      },
    }
  const env = o.env ?? process.env
  const director =
    o.director ??
    (env.ANTIGRAVITY_API_KEY || env.GEMINI_API_KEY || env.OPENAI_API_KEY ? selectDirector(env) : 'local')
  if (o.asrProvider !== 'local-whisper' && director !== 'local' && director !== 'cloud')
    return onlineAsr(director, env)
  const modelDir = resolve(o.modelDir ?? join(homedir(), '.unreel', 'models'))
  const bin = await whisperBinary(modelDir, {
    PATH: env.PATH ?? process.env.PATH,
    UNREEL_WHISPER_BIN: env.UNREEL_WHISPER_BIN ?? process.env.UNREEL_WHISPER_BIN,
  })
  if (!bin) return
  const model = await ensureWhisperModel({ modelDir, signal: o.signal })
  return {
    async transcribe(wav, signal) {
      return normalizeTranscript(await whisperTranscribe(bin, model, wav, signal, env))
    },
  }
}

// Only an eligible, uncached asset may initialize a provider, extract audio or download weights.
export async function transcribeCatalog(catalog: MediaCatalog, o: AsrOptions) {
  o.signal?.throwIfAborted()
  if (o.captions === false) return
  const pending = catalog.assets.filter((a) => a.mark !== 'exclude' && !a.transcript && needsSpeechAsr(a))
  if (!pending.length) return
  const eligible = pending.filter((a) => a.durationSec <= 420)
  let failed = pending.length - eligible.length
  if (eligible.length) {
    let asr: AsrProvider | undefined
    try {
      asr = await provider(o)
    } catch {
      o.signal?.throwIfAborted()
      return '转写服务或模型不可用，已跳过口播字幕。'
    }
    if (!asr) return '未找到 whisper-cli，已跳过口播字幕。'
    const dir = await mkdtemp(join(tmpdir(), 'unreel-asr-'))
    try {
      for (const [i, asset] of eligible.entries()) {
        const deadline = AbortSignal.timeout(o.asrTimeoutMs ?? 120000)
        const signal = o.signal ? AbortSignal.any([o.signal, deadline]) : deadline
        const wav = join(dir, i + '.wav')
        try {
          const source = await stat(asset.path)
          if (source.size !== asset.size || source.mtimeMs !== asset.mtimeMs)
            throw new Error('Source changed')
          const limit = 14 * 1024 * 1024
          await media(
            'ffmpeg',
            [
              '-v',
              'error',
              '-i',
              asset.path,
              '-map',
              '0:a:0',
              '-vn',
              '-map_metadata',
              '-1',
              '-ac',
              '1',
              '-ar',
              '16000',
              '-c:a',
              'pcm_s16le',
              '-t',
              String(asset.durationSec),
              '-fs',
              String(limit),
              wav,
            ],
            signal,
          )
          const { size } = await stat(wav)
          if (size <= 44 || size >= limit) throw new Error('Invalid WAV size')
          const rows = await asr.transcribe(wav, signal)
          signal.throwIfAborted()
          asset.transcript = rows
            .filter((s) => s.startSec < asset.durationSec)
            .map((s) => ({ ...s, endSec: Math.min(asset.durationSec, s.endSec) }))
        } catch {
          o.signal?.throwIfAborted()
          failed++
          if (deadline.aborted) return '口播转写超时，已跳过剩余字幕。'
        } finally {
          await rm(wav, { force: true })
          await rm(wav + '.json', { force: true })
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  return failed ? failed + ' 段素材转写失败或超过 7 分钟，已跳过对应字幕。' : undefined
}
