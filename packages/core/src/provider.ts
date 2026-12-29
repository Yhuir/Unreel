import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import {
  EditPlanSchema,
  type Director,
  type EditPlan,
  type MediaAsset,
  type MediaCatalog,
} from './contracts.js'
import { cinematicMemories as pack } from './style-pack.js'

export interface DirectOptions {
  director?: Director
  durationSec?: number
  title?: string
  titleCard?: EditPlan['title'] | null
  gradeId?: EditPlan['gradeId']
  musicTrackId?: EditPlan['musicTrackId']
  aspectRatio?: EditPlan['aspectRatio']
  targetFps?: EditPlan['targetFps']
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}
export function selectDirector(env = process.env): Director {
  if (env.ANTIGRAVITY_API_KEY) return 'antigravity'
  if (env.GEMINI_API_KEY) return 'gemini'
  if (env.OPENAI_API_KEY) return 'openai'
  throw new Error('No director key configured. Choose --director local for offline editing.')
}

export function validatePlan(input: unknown, catalog: MediaCatalog) {
  const plan = EditPlanSchema.parse(input)
  const assets = new Map(catalog.assets.filter((a) => a.mark !== 'exclude').map((a) => [a.id, a]))
  const slots = new Set<string>()
  const used = new Map<string, [number, number][]>()
  for (const shot of plan.shots) {
    const { slotId, clipId, inSec, outSec, speed, alternativeClipIds } = shot
    const clip = assets.get(clipId)
    if (!clip || outSec > clip.durationSec || ((outSec - inSec) / speed) * plan.targetFps < 1 - 1e-6)
      throw new Error('Unknown, excluded or out-of-range clip')
    if (speed < 1 && clip.fps < 50) throw new Error('Slow motion requires 50 fps')
    if (slots.has(slotId)) throw new Error('Duplicate slot')
    slots.add(slotId)
    const ranges = used.get(clipId) ?? []
    if (ranges.some(([a, b]) => a < outSec && b > inSec)) throw new Error('Repeated footage')
    ranges.push([inSec, outSec])
    used.set(clipId, ranges)
    if (
      new Set([clipId, ...alternativeClipIds]).size !== alternativeClipIds.length + 1 ||
      alternativeClipIds.some((id) => {
        const a = assets.get(id)
        return !a || a.durationSec < outSec - inSec - 1e-6 || (speed < 1 && a.fps < 50)
      })
    )
      throw new Error('Invalid alternative')
  }
  if (catalog.assets.some((a) => a.mark === 'must_keep' && !used.has(a.id)))
    throw new Error('Missing must_keep clip')
  return plan
}

const score = (a: MediaAsset) =>
  a.sharpness * 0.26 +
  a.exposure * 0.32 +
  Math.min(0.45, a.motion) * 0.4 +
  a.audioActivity * 0.1 +
  (!a.steadyAmbience && a.voiceEnergySec.length ? 0.12 : 0)
function similar(a: MediaAsset, b: MediaAsset) {
  const distance = (BigInt('0x' + a.fingerprint) ^ BigInt('0x' + b.fingerprint))
    .toString(2)
    .replaceAll('0', '').length
  return distance <= 5 && Math.abs(a.brightness - b.brightness) < 0.06 && Math.abs(a.motion - b.motion) < 0.12
}

function local(assets: MediaAsset[], duration: number, o: DirectOptions) {
  const selected = assets.filter((a) => a.mark === 'must_keep')
  const sorted = assets
    .filter(
      (a) =>
        a.mark === 'auto' &&
        a.exposure > 0.27 &&
        a.brightness > 0.055 &&
        a.brightness < 0.96 &&
        a.durationSec > 0.35,
    )
    .sort((a, b) => score(b) - score(a))
  const limit = Math.max(2, Math.min(25, Math.round(duration / 3.4)))
  for (const a of sorted) {
    if (selected.length >= limit) break
    if (!selected.some((b) => similar(a, b))) selected.push(a)
  }
  if (selected.length < 2) throw new Error('Need at least two distinct usable clips')
  selected.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt) || a.path.localeCompare(b.path))
  // Within a day, lead with an expressive moment, save movement for the lift and leave room for a quiet ending.
  for (let start = 0; start < selected.length;) {
    let end = start + 1
    while (
      end < selected.length &&
      selected[end]!.capturedAt.slice(0, 10) === selected[start]!.capturedAt.slice(0, 10)
    )
      end++
    if (end - start >= 4) {
      const move = (from: number, to: number) => {
        selected.splice(to, 0, ...selected.splice(from, 1))
      }
      const best = (from: number, to: number, value: (a: MediaAsset) => number) =>
        selected.slice(from, to).reduce((i, a, k) => (value(a) > value(selected[i]!) ? from + k : i), from)
      move(best(start, end, score), start)
      move(
        best(start + 1, end, (a) => a.exposure - 0.8 * a.motion),
        end - 1,
      )
      move(
        best(start + 1, end - 1, (a) => a.motion + 0.25 * a.sharpness),
        start + Math.floor((end - start) * 0.64),
      )
    }
    start = end
  }
  const fps = o.targetFps ?? 30
  const weights: number[] = selected.map((_, i) =>
    i === selected.length - 1 ? 1.35 : i === 0 ? 1.12 : i / selected.length >= 0.5 ? 0.8 : 1,
  )
  const sum = weights.reduce((a, b) => a + b)
  const beat = pack.tracks[0]!.beatsSec[1]!
  let at = 0
  const shots = selected.map((a, i) => {
    const speed = a.fps >= 50 && a.motion > 0.23 && fps <= 30 ? 0.5 : 1
    const ideal = Math.min(9, (duration * weights[i]!) / sum)
    const max = a.durationSec / speed
    const length = Math.min(max, Math.max(beat, Math.round((at + ideal) / beat) * beat - at))
    const source = Math.min(a.durationSec, length * speed)
    const inSec = Math.min(a.durationSec - source, Math.max(0, a.bestSec - source / 2))
    at += length
    return {
      slotId: 'shot-' + (i + 1),
      clipId: a.id,
      inSec,
      outSec: Math.min(a.durationSec, inSec + source),
      speed,
      alternativeClipIds: sorted
        .filter((b) => !selected.includes(b) && b.durationSec >= source && (speed === 1 || b.fps >= 50))
        .slice(0, 4)
        .map((b) => b.id),
    }
  })
  return {
    shots,
    aspectRatio: selected.filter((a) => a.height > a.width).length > selected.length / 2 ? '9:16' : '16:9',
    targetFps: fps,
    musicTrackId: 'postcards',
    title: {
      templateId: 'date-stamp',
      primaryText: selected[0]!.capturedAt.slice(0, 10).replaceAll('-', ' · '),
    },
  }
}

const openResponse = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1),
})
const geminiResponse = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({
          parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })).min(1),
        }),
      }),
    )
    .min(1),
})
function connection(director: Exclude<Director, 'local'>, env: NodeJS.ProcessEnv) {
  const prefix = director.toUpperCase()
  const key = env[prefix + '_API_KEY']?.trim()
  if (!key) throw new Error('Missing ' + prefix + '_API_KEY')
  const protocol =
    director === 'antigravity'
      ? z.enum(['openai', 'gemini']).parse(env.ANTIGRAVITY_API_PROTOCOL ?? 'openai')
      : director
  const base =
    env[prefix + '_BASE_URL'] ??
    (director === 'antigravity'
      ? undefined
      : director === 'openai'
        ? 'https://api.openai.com/v1'
        : 'https://generativelanguage.googleapis.com/v1beta')
  if (!base) throw new Error('Missing ANTIGRAVITY_BASE_URL')
  const url = new URL(base)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw new Error('Expected HTTPS API base or local test server')
  const model =
    env[prefix + '_MODEL_L2'] ??
    env[prefix + '_MODEL'] ??
    (protocol === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4.1-mini')
  return { base: url.href.replace(/\/$/, ''), protocol, key, model, first: env[prefix + '_MODEL_L1'] }
}
async function request(
  c: ReturnType<typeof connection>,
  model: string,
  prompt: string,
  assets: MediaAsset[],
  o: DirectOptions,
): Promise<unknown> {
  const gemini = c.protocol === 'gemini'
  const endpoint =
    c.base + (gemini ? '/models/' + encodeURIComponent(model) + ':generateContent' : '/chat/completions')
  const images = await Promise.all(
    assets.map(async (a) => (await readFile(a.thumbnail, { signal: o.signal })).toString('base64')),
  )
  const body = JSON.stringify(
    gemini
      ? {
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                ...images.map((data) => ({ inlineData: { mimeType: 'image/jpeg', data } })),
              ],
            },
          ],
          generationConfig: { responseMimeType: 'application/json' },
        }
      : {
          model,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                ...images.map((data) => ({
                  type: 'image_url',
                  image_url: { url: 'data:image/jpeg;base64,' + data },
                })),
              ],
            },
          ],
        },
  )
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (gemini) headers['x-goog-api-key'] = c.key
  else headers.Authorization = 'Bearer ' + c.key
  for (let attempt = 0; ; attempt++) {
    o.signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 60000)
    const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout
    let response: Response, raw: string
    try {
      response = await fetch(endpoint, { method: 'POST', redirect: 'error', body, headers, signal })
      raw = await response.text()
    } catch {
      o.signal?.throwIfAborted()
      if (attempt >= 2) throw new Error(timeout.aborted ? 'Director timeout' : 'Director network error')
      await delay(200 * 2 ** attempt, undefined, { signal: o.signal })
      continue
    }
    if (!response.ok) {
      if (attempt < 2 && (response.status === 429 || response.status === 408 || response.status >= 500)) {
        const seconds = Number(response.headers.get('retry-after'))
        await delay(Math.min(5000, seconds > 0 ? seconds * 1000 : 200 * 2 ** attempt), undefined, {
          signal: o.signal,
        })
        continue
      }
      throw new Error('Director HTTP ' + response.status)
    }
    try {
      const json: unknown = JSON.parse(raw)
      const content = gemini
        ? geminiResponse
            .parse(json)
            .candidates[0]!.content.parts.filter((p) => !p.thought && typeof p.text === 'string')
            .map((p) => p.text)
            .join('')
        : openResponse.parse(json).choices[0]!.message.content
      const trimmed = content.trim()
      const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
      return JSON.parse(fenced?.[1] ?? trimmed)
    } catch {
      throw new Error('Invalid director JSON')
    }
  }
}

function describe(assets: MediaAsset[]) {
  const days = new Map(
    [...new Set(assets.map((a) => a.capturedAt.slice(0, 10)))].map((day, i) => [day, i + 1]),
  )
  return JSON.stringify(
    assets.map(
      ({
        id,
        durationSec,
        fps,
        mark,
        brightness,
        sharpness,
        motion,
        audioActivity,
        bestSec,
        capturedAt,
        width,
        height,
        voiceEnergySec,
      }) => ({
        orientation: height > width ? 'portrait' : 'landscape',
        voiceSegmentCount: voiceEnergySec.length,
        id,
        durationSec,
        fps,
        mark,
        brightness,
        sharpness,
        motion,
        audioActivity,
        bestSec,
        day: days.get(capturedAt.slice(0, 10)),
      }),
    ),
  )
}
// Preserve chronology after keeping locked clips and selecting distinct moments first.
function shortlist(assets: MediaAsset[]) {
  if (assets.length < 2) throw new Error('Need at least two eligible director candidates')
  if (assets.length <= 24) return assets
  const chosen = new Set(assets.filter((a) => a.mark === 'must_keep'))
  const ranked = assets.filter((a) => a.mark !== 'must_keep').sort((a, b) => score(b) - score(a))
  for (const asset of ranked) {
    if (chosen.size >= 24) break
    if (!Array.from(chosen).some((other) => similar(asset, other))) chosen.add(asset)
  }
  for (const asset of ranked) {
    if (chosen.size >= 24) break
    chosen.add(asset)
  }
  return assets.filter((a) => chosen.has(a))
}

async function online(
  assets: MediaAsset[],
  director: Exclude<Director, 'local'>,
  duration: number,
  o: DirectOptions,
) {
  const c = connection(director, o.env ?? process.env)
  let candidates = assets
  if (c.first || assets.length > 24) {
    candidates = []
    for (let i = 0; i < assets.length; i += 24) {
      const batch = assets.slice(i, i + 24)
      const prompt =
        pack.instruction +
        '\nSelect highlights. Use an empty list if none qualify. Return only JSON {"clipIds":["id",...]}. Images follow list order. ' +
        describe(batch)
      const { clipIds } = z
        .object({ clipIds: z.array(z.string()) })
        .parse(await request(c, c.first ?? c.model, prompt, batch, o))
      if (clipIds.some((id) => !batch.some((a) => a.id === id))) throw new Error('Unknown shortlist clip')
      candidates.push(...batch.filter((a) => clipIds.includes(a.id) || a.mark === 'must_keep'))
    }
  }
  candidates = shortlist(candidates)
  const prompt = [
    pack.instruction,
    'Images correspond to the first 24 candidates. Any remaining locked clips are metadata only.',
    "Choose the user's requested format, track and grade where given. Keep cuts on musical beats, particularly through the climax.",
    'Return only JSON matching this schema. Use at least two shots. Images follow list order.',
    JSON.stringify(z.toJSONSchema(EditPlanSchema, { io: 'input' })),
    JSON.stringify({
      targetSeconds: duration,
      tracks: pack.tracks,
      aspectRatio: o.aspectRatio,
      targetFps: o.targetFps,
      gradeId: o.gradeId,
      musicTrackId: o.musicTrackId,
    }),
    describe(candidates),
  ].join('\n')
  // More than 24 locked clips still receive metadata, never an oversized image request.
  const images = candidates.slice(0, 24)
  return validatePlan(await request(c, c.model, prompt, images, o), { directory: '', assets: candidates })
}
export async function directEditPlan(catalog: MediaCatalog, o: DirectOptions = {}): Promise<EditPlan> {
  o.signal?.throwIfAborted()
  const director = o.director ?? selectDirector(o.env)
  const duration = z
    .number()
    .positive()
    .parse(o.durationSec ?? 50)
  const assets = catalog.assets.filter((a) => a.mark !== 'exclude')
  if (!assets.length) throw new Error('No eligible clips')
  const plan = director === 'local' ? local(assets, duration, o) : await online(assets, director, duration, o)
  o.signal?.throwIfAborted()
  return validatePlan(
    {
      ...plan,
      ...(o.gradeId && { gradeId: o.gradeId }),
      ...(o.aspectRatio && { aspectRatio: o.aspectRatio }),
      ...(o.targetFps && { targetFps: o.targetFps }),
      ...(o.musicTrackId && { musicTrackId: o.musicTrackId }),
      ...(o.title !== undefined && { title: { templateId: 'minimal-opening', primaryText: o.title } }),
      ...(o.titleCard !== undefined && { title: o.titleCard ?? undefined }),
    },
    catalog,
  )
}
