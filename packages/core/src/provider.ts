import { musicCatalog, musicMeta, musicManifest, type MusicCatalogProvider } from './music-catalog.js'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import {
  CloudRequestSchema,
  cloudTiers,
  type CloudRequest,
  EditPlanSchema,
  PlanFields,
  type MusicMeta,
  type Director,
  type EditorialOptions,
  type EditShot,
  type EditPlan,
  type MediaAsset,
  type MediaCatalog,
  type ScenePreset,
} from './contracts.js'
import {
  defaultScenePreset,
  editorialRules as rules,
  hasSpeech,
  score,
  companionRanges,
  musicWindows,
  scenePresets,
  shotFrames,
} from './editorial-rules.js'
import { cinematicMemories as pack, composeDirectorPrompt } from './style-pack.js'

type Upstream = Exclude<Director, 'local' | 'cloud'>
export interface CloudConnection {
  url: string
  token: string
  idempotencyKey: string
}
export interface DirectOptions extends EditorialOptions {
  cloud?: CloudConnection
  onCredits?: (credits: number) => void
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
export function selectDirector(env = process.env): Upstream {
  if (env.ANTIGRAVITY_API_KEY) return 'antigravity'
  if (env.GEMINI_API_KEY) return 'gemini'
  if (env.OPENAI_API_KEY) return 'openai'
  throw new Error('No director key configured. Choose --director local for offline editing.')
}

export function validatePlan(
  input: unknown,
  catalog: {
    customTracks?: MediaCatalog['customTracks']
    musicMeta?: MusicMeta
    assets: Array<
      Pick<MediaAsset, 'id' | 'mark' | 'durationSec' | 'fps'> & Partial<Pick<MediaAsset, 'kind' | 'bestSec'>>
    >
  },
) {
  const plan = EditPlanSchema.parse(input)
  const library = musicCatalog(catalog.customTracks)
  for (const id of [plan.musicTrackId, ...(plan.musicCues ?? []).map((c) => c.trackId)])
    if (!library.find(id) && id !== catalog.musicMeta?.id) throw new Error('Unknown music track')
  const assets = new Map(catalog.assets.filter((a) => a.mark !== 'exclude').map((a) => [a.id, a]))
  for (const frame of plan.cover?.frames ?? []) {
    const clip = assets.get(frame.clipId)
    if (!clip || frame.atSec >= clip.durationSec) throw new Error('Invalid cover frame')
  }
  const splits = scenePresets[plan.scenePreset ?? defaultScenePreset].splits
  for (const layout of ['split-2', 'split-3'] as const) {
    if (plan.shots.filter((s) => s.layout === layout).length > splits[layout])
      throw new Error('Too many ' + layout + ' shots')
  }
  let totalFrames = 0
  const slots = new Set<string>()
  const used = new Map<string, [number, number][]>()
  for (const shot of plan.shots) {
    const { slotId, clipId, inSec, outSec, speed, alternativeClipIds } = shot
    const clip = assets.get(clipId)
    const frames = shotFrames(shot, plan.targetFps)
    totalFrames += frames
    if (!clip || outSec > clip.durationSec || frames < 1)
      throw new Error('Unknown, excluded or out-of-range clip')
    if (clip.kind === 'photo' && speed !== 1) throw new Error('Photos require playback speed 1')
    if (shot.photoMotion !== undefined && clip.kind !== 'photo')
      throw new Error('Photo motion requires a photo')
    if (shot.layout?.startsWith('split-') && shot.photoMotion && shot.photoMotion !== 'none')
      throw new Error('Photo motion requires a full-screen shot')
    if (speed < 1 && clip.fps < 50) throw new Error('Slow motion requires 50 fps')
    if (slots.has(slotId)) throw new Error('Duplicate slot')
    slots.add(slotId)
    const ranges = used.get(clipId) ?? []
    if (clip.kind === 'photo' ? ranges.length > 0 : ranges.some(([a, b]) => a < outSec && b > inSec))
      throw new Error('Repeated footage')
    ranges.push([inSec, outSec])
    used.set(clipId, ranges)
    if (
      new Set([clipId, ...alternativeClipIds]).size !== alternativeClipIds.length + 1 ||
      alternativeClipIds.some((id) => {
        const a = assets.get(id)
        return (
          !a ||
          a.durationSec < outSec - inSec - 1e-6 ||
          (speed !== 1 && a.kind === 'photo') ||
          (speed < 1 && a.fps < 50)
        )
      })
    )
      throw new Error('Invalid alternative')
  }
  if (catalog.assets.some((a) => a.mark === 'must_keep' && !used.has(a.id)))
    throw new Error('Missing must_keep clip')
  if (
    totalFrames < rules.minMusicSegmentSeconds * plan.targetFps ||
    (plan.musicCues?.length && musicWindows(plan).cues.length !== plan.musicCues.length)
  )
    throw new Error('Music cues too close to the next chapter or end')
  companionRanges(plan, assets)
  return plan
}

function similar(a: MediaAsset, b: MediaAsset) {
  const distance = (BigInt('0x' + a.fingerprint) ^ BigInt('0x' + b.fingerprint))
    .toString(2)
    .replaceAll('0', '').length
  return distance <= 5 && Math.abs(a.brightness - b.brightness) < 0.06 && Math.abs(a.motion - b.motion) < 0.12
}

// Slide the source window without moving its beat on the timeline. A legal
// optimum is either the original window or one with an edge at a sentence.
function speechWindow(
  ideal: number,
  length: number,
  duration: number,
  spans: [number, number][],
  busy: [number, number][] = [],
) {
  const candidates = [
    ideal,
    0,
    duration - length,
    ...spans.flatMap(([a, b]) => [a, b, a - length, b - length]),
    ...busy.flatMap(([a, b]) => [b, a - length]),
  ]
  // Segments are sorted and disjoint. Find the first one still audible at t.
  const next = (t: number) => {
    let lo = 0,
      hi = spans.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (spans[mid]![1] <= t + 1e-7) lo = mid + 1
      else hi = mid
    }
    return spans[lo]
  }
  const whole = (from: number) => {
    const first = next(from)
    const end = next(from + length)
    return (
      first &&
      first[0] >= from - 1e-7 &&
      first[1] <= from + length + 1e-7 &&
      (!end || end[0] >= from + length - 1e-7)
    )
  }
  return candidates
    .map((from) => Math.min(from, duration - length))
    .sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))
    .find(
      (from) =>
        from >= 0 &&
        from + length <= duration &&
        whole(from) &&
        !busy.some(([a, b]) => a < from + length && b > from),
    )
}

function speechSpans(asset: MediaAsset): [number, number][] {
  return asset.kind === 'photo' ? [] : (asset.transcript?.map((s) => [s.startSec, s.endSec]) ?? [])
}

export function snapSpeech(plan: EditPlan, assets: Array<MediaAsset | CloudRequest['clips'][number]>) {
  if (!assets.some((a) => ('path' in a ? a.transcript?.length : a.speechSpans?.length))) return plan
  const clips = new Map(assets.map((a) => [a.id, a]))
  const panels = companionRanges(plan, clips).flat()
  for (const shot of plan.shots) {
    const asset = clips.get(shot.clipId)!
    const spans = asset.kind === 'photo' ? [] : 'path' in asset ? speechSpans(asset) : asset.speechSpans
    if (!spans?.length) continue
    const busy: [number, number][] = []
    for (const other of plan.shots)
      if (other !== shot && other.clipId === asset.id) busy.push([other.inSec, other.outSec])
    for (const panel of panels) if (panel.asset.id === asset.id) busy.push([panel.from, panel.to])
    const length = shot.outSec - shot.inSec
    const from = speechWindow(shot.inSec, length, asset.durationSec, spans, busy)
    if (from !== undefined) {
      shot.inSec = from
      shot.outSec = from + length
    }
  }
  return plan
}

// Keep a modest share of each available kind when a rank cutoff favors the other.
function keepMixed(selected: MediaAsset[], ranked: MediaAsset[]) {
  if (selected.length < 2) return
  for (const kind of ['photo', 'video'] as const) {
    const candidates = ranked.filter((a) => a.kind === kind)
    if (!candidates.length) continue
    const fraction = Math.min(0.25, candidates.length / ranked.length)
    const minimum = Math.max(1, Math.round(selected.length * fraction))
    for (let count = selected.filter((a) => a.kind === kind).length; count < minimum; count++) {
      const last = selected.findLastIndex((a) => a.kind !== kind && a.mark !== 'must_keep')
      if (last < 0) break
      const next = candidates.find((a) => !selected.some((b, i) => i !== last && similar(a, b)))
      if (!next) break
      selected[last] = next
    }
  }
}

function localPlan(
  assets: MediaAsset[],
  duration: number,
  o: DirectOptions,
  track: MusicCatalogProvider['tracks'][number],
) {
  const scene = scenePresets[o.scenePreset ?? defaultScenePreset]
  const rank = (asset: MediaAsset) => score(asset, o.scenePreset)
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
    .sort((a, b) => rank(b) - rank(a))
  const limit = Math.max(2, Math.round(duration / ((scene.shotSeconds.min + scene.shotSeconds.max) / 2)))
  for (const a of sorted) {
    if (selected.length >= limit) break
    if (!selected.some((b) => similar(a, b))) selected.push(a)
  }
  if (selected.length < 2) throw new Error('Need at least two distinct usable clips')
  keepMixed(selected, sorted)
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
      move(best(start, end, rank), start)
      move(
        best(start + 1, end, (a) => a.exposure - 0.8 * a.motion),
        end - 1,
      )
      move(
        best(start + 1, end - 1, (a) => a.motion + 0.25 * a.sharpness),
        start + Math.floor((end - start) * 0.64),
      )
    }
    // Break up long runs of stills using nearby footage from the same day.
    for (let i = start + 2; i < end; i++) {
      if (
        selected[i - 2]!.kind !== 'photo' ||
        selected[i - 1]!.kind !== 'photo' ||
        selected[i]!.kind !== 'photo'
      )
        continue
      const video = selected.findIndex((a, j) => j > i && j < end && a.kind === 'video')
      if (video >= 0) selected.splice(i, 0, ...selected.splice(video, 1))
    }
    start = end
  }
  const fps = o.targetFps ?? 30
  const weights: number[] = selected.map((_, i) =>
    i === selected.length - 1 ? 1.35 : i === 0 ? 1.12 : i / selected.length >= 0.5 ? 0.8 : 1,
  )
  const sum = weights.reduce((a, b) => a + b)
  const beat = 60 / track.bpm
  const phase = track.beatsSec[0]!
  let at = 0
  const shots: EditShot[] = selected.map((a, i) => {
    const photo = a.kind === 'photo'
    const shortest = photo ? 1.8 : scene.shotSeconds.min
    const longest = photo ? 2.8 : scene.shotSeconds.max
    const speed = !photo && !hasSpeech(a) && a.fps >= 50 && a.motion > 0.23 && fps <= 30 ? 0.5 : 1
    const ideal = Math.min(longest, Math.max(shortest, (duration * weights[i]!) / sum))
    const max = a.durationSec / speed
    const nearest = phase + Math.round((at + ideal - phase) / beat) * beat - at
    const onBeat = nearest < shortest ? nearest + beat : nearest > longest ? nearest - beat : nearest
    let length = Math.min(max, onBeat >= shortest && onBeat <= longest ? onBeat : ideal)
    const spans = speechSpans(a)
    if (spans.length) {
      // Try nearby beats before accepting a partial sentence. The end of
      // the source is also a legal cut when a full take fits the shot limit.
      const choices = [
        length,
        ...Array.from(
          { length: Math.ceil(longest / beat) },
          (_, n) => nearest + (n + 1) * beat,
        ),
        ...Array.from(
          { length: Math.ceil(longest / beat) },
          (_, n) => nearest - (n + 1) * beat,
        ),
        max,
      ]
      const whole = choices
        .filter((n) => n >= shortest && n <= Math.min(max, longest))
        .sort((a, b) => Math.abs(a - length) - Math.abs(b - length))
        .find((n) => speechWindow(a.bestSec - n / 2, n, max, spans) !== undefined)
      if (whole !== undefined) length = whole
    }
    const source = Math.min(a.durationSec, length * speed)
    const preferred = photo ? 0 : Math.min(a.durationSec - source, Math.max(0, a.bestSec - source / 2))
    const inSec = spans.length
      ? (speechWindow(preferred, source, a.durationSec, spans) ?? preferred)
      : preferred
    at += length
    return {
      slotId: 'shot-' + (i + 1),
      clipId: a.id,
      inSec,
      outSec: Math.min(a.durationSec, inSec + source),
      speed,
      ...(photo && { photoMotion: i % 2 ? 'zoom-out' : 'zoom-in' }),
      alternativeClipIds: sorted
        .filter(
          (b) =>
            !selected.includes(b) &&
            b.durationSec >= source &&
            (speed === 1 || (b.kind === 'video' && b.fps >= 50)),
        )
        .slice(0, 4)
        .map((b) => b.id),
    }
  })
  const mode = o.copyMode ?? 'minimal'
  const last = shots.length - 1
  const climax = Math.floor(shots.length * 0.64)
  for (const [i, shot] of shots.entries()) {
    shot.role =
      i === 0
        ? 'establish'
        : i === last
          ? 'ending'
          : i === climax
            ? 'hero'
            : i === last - 1
              ? 'breathe'
              : i % 2
                ? 'detail'
                : 'transition'
  }
  // Prefer clean location audio near the dramatic turn, leaving the last shots for the ending.
  const transition =
    [climax, climax - 1, climax + 1].find((i) => {
      const a = selected[i]
      return (
        i >= 4 &&
        i < last - 1 &&
        a?.hasAudio &&
        (a.windRatio ?? 0) < rules.windThreshold &&
        a.audioActivity > 0
      )
    }) ?? climax
  if (mode !== 'minimal' && shots.length >= 4) {
    shots[1]!.chapterTitle = { number: '01', primary: scene.copy.chapters[0] }
    if (shots.length >= 8) shots[transition]!.chapterTitle = { number: '02', primary: scene.copy.chapters[1] }
    if (mode === 'editorial') {
      const noteSlot = scene.copy.note.style === 'detail-callout' && shots.length >= 6 ? 3 : last - 1
      shots[noteSlot]!.note = { ...scene.copy.note }
    }
  }
  if (o.allowSplits && shots.length >= 5) {
    const reserved = new Set<string>()
    const placements: [number, number][] = scene.splits['split-2'] > 0 ? [[2, 1]] : []
    if (scene.splits['split-3'] && shots.length >= 7) placements.push([last - 2, 2])
    if (scene.splits['split-2'] > 1 && shots.length >= 12) placements.push([last - 4, 1])
    for (const [index, count] of placements) {
      const shot = shots[index]!
      if (shot.note || shot.chapterTitle || hasSpeech(selected[index]!, shot.inSec, shot.outSec)) continue
      const length = (shot.outSec - shot.inSec) / shot.speed
      const companions = sorted
        .filter((a) => {
          if (reserved.has(a.id) || a.id === shot.clipId || a.durationSec < length) return false
          const primary = shots.find((s) => s.clipId === a.id)
          return (
            !primary ||
            (a.kind === 'video' && Math.max(primary.inSec, a.durationSec - primary.outSec) >= length)
          )
        })
        .sort(
          (a, b) =>
            Number(selected.includes(a)) - Number(selected.includes(b)) ||
            Number(a.kind === selected[index]!.kind) - Number(b.kind === selected[index]!.kind),
        )
        .slice(0, count)
      if (companions.length !== count) continue
      shot.companionClipIds = companions.map((a) => a.id)
      shot.layout = count === 1 ? 'split-2' : 'split-3'
      delete shot.photoMotion
      for (const a of companions) reserved.add(a.id)
    }
  }
  const chapter = shots[transition]!
  const [mainTrackId, alternateTrackId] = scene.tracks
  const switchMusic =
    chapter.chapterTitle &&
    !('size' in track) &&
    shots.slice(transition).reduce((sum, s) => sum + (s.outSec - s.inSec) / s.speed, 0) >= 5
  const musicCues = switchMusic
    ? musicWindows({
        shots,
        targetFps: fps,
        musicCues: [{ slotId: chapter.slotId, trackId: track.id === alternateTrackId ? mainTrackId : alternateTrackId }],
      }).cues
    : []
  return {
    shots,
    ...(musicCues.length && { musicCues }),
    aspectRatio: selected.filter((a) => a.height > a.width).length > selected.length / 2 ? '9:16' : '16:9',
    targetFps: fps,
    gradeId: o.gradeId ?? scene.gradeId,
    musicTrackId: track.id,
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
export function modelContent(raw: string, gemini: boolean): unknown {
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
}
function apiBase(base: string) {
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
  return url.href.replace(/\/$/, '')
}
export function connection(director: Upstream, env: NodeJS.ProcessEnv) {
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
  const model =
    env[prefix + '_MODEL_L2'] ??
    env[prefix + '_MODEL'] ??
    (protocol === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4.1-mini')
  return { base: apiBase(base), protocol, key, model, first: env[prefix + '_MODEL_L1'] }
}
async function thumbnails(assets: MediaAsset[], o: DirectOptions) {
  return Promise.all(
    assets.map(async (a) => (await readFile(a.thumbnail, { signal: o.signal })).toString('base64')),
  )
}
async function request(
  c: ReturnType<typeof connection>,
  model: string,
  prompt: string,
  images: string[],
  o: DirectOptions | { signal: AbortSignal; managed: true },
): Promise<unknown> {
  const managed = 'managed' in o
  const retries = managed ? 0 : 2
  const gemini = c.protocol === 'gemini'
  const endpoint =
    c.base + (gemini ? '/models/' + encodeURIComponent(model) + ':generateContent' : '/chat/completions')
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
    const timeout = managed ? o.signal : AbortSignal.timeout(o.timeoutMs ?? 60000)
    const signal = !managed && o.signal ? AbortSignal.any([timeout, o.signal]) : timeout
    let response: Response, raw: string
    try {
      response = await fetch(endpoint, { method: 'POST', redirect: 'error', body, headers, signal })
      raw = await response.text()
    } catch {
      o.signal?.throwIfAborted()
      if (attempt >= retries) throw new Error(timeout.aborted ? 'Director timeout' : 'Director network error')
      await delay(200 * 2 ** attempt, undefined, { signal: o.signal })
      continue
    }
    if (!response.ok) {
      if (
        attempt < retries &&
        (response.status === 429 || response.status === 408 || response.status >= 500)
      ) {
        const seconds = Number(response.headers.get('retry-after'))
        await delay(Math.min(5000, seconds > 0 ? seconds * 1000 : 200 * 2 ** attempt), undefined, {
          signal: o.signal,
        })
        continue
      }
      throw new Error('Director HTTP ' + response.status)
    }
    try {
      return modelContent(raw, gemini)
    } catch {
      throw new Error('Invalid director JSON')
    }
  }
}

function describe(assets: MediaAsset[]): CloudRequest['clips'] {
  const days = new Map(
    [...new Set(assets.map((a) => a.capturedAt.slice(0, 10)))].map((day, i) => [day, i + 1]),
  )
  return assets.map(
    ({
      id,
      kind,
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
      transcript,
    }) => {
      if (mark === 'exclude') throw new Error('Excluded director candidate')
      return {
        orientation: height > width ? 'portrait' : 'landscape',
        voiceSegmentCount: voiceEnergySec.length,
        ...(transcript?.length && { speechSpans: transcript.slice(0, 64).map((s) => [s.startSec, s.endSec]) }),
        id,
        kind,
        durationSec,
        fps,
        mark,
        brightness,
        sharpness,
        motion,
        audioActivity,
        bestSec,
        day: days.get(capturedAt.slice(0, 10))!,
      }
    },
  )
}
// Preserve chronology after keeping locked clips and selecting distinct moments first.
function shortlist(assets: MediaAsset[], scenePreset?: ScenePreset) {
  if (assets.length < 2) throw new Error('Need at least two eligible director candidates')
  if (assets.length <= 24) return assets
  const chosen = new Set(assets.filter((a) => a.mark === 'must_keep'))
  const ranked = assets
    .filter((a) => a.mark !== 'must_keep')
    .sort((a, b) => score(b, scenePreset) - score(a, scenePreset))
  for (const asset of ranked) {
    if (chosen.size >= 24) break
    if (!Array.from(chosen).some((other) => similar(asset, other))) chosen.add(asset)
  }
  for (const asset of ranked) {
    if (chosen.size >= 24) break
    chosen.add(asset)
  }
  const selection = [...chosen]
  keepMixed(selection, ranked)
  const result = new Set(selection)
  return assets.filter((a) => result.has(a))
}

async function online(
  assets: MediaAsset[],
  director: Upstream,
  duration: number,
  o: DirectOptions,
  meta?: MusicMeta,
) {
  const c = connection(director, o.env ?? process.env)
  let candidates = assets
  if (c.first || assets.length > 24) {
    candidates = []
    const instruction = composeDirectorPrompt({ stage: 'l1', scenePreset: o.scenePreset })
    for (let i = 0; i < assets.length; i += 24) {
      const batch = assets.slice(i, i + 24)
      const prompt =
        instruction +
        '\nSelect highlights. Use an empty list if none qualify. Return only JSON {"clipIds":["id",...]}. Images follow list order. ' +
        JSON.stringify(describe(batch))
      const { clipIds } = z
        .object({ clipIds: z.array(z.string()) })
        .parse(await request(c, c.first ?? c.model, prompt, await thumbnails(batch, o), o))
      if (clipIds.some((id) => !batch.some((a) => a.id === id))) throw new Error('Unknown shortlist clip')
      candidates.push(...batch.filter((a) => clipIds.includes(a.id) || a.mark === 'must_keep'))
    }
  }
  candidates = shortlist(candidates, o.scenePreset)
  const prompt = planPrompt(describe(candidates), duration, o, meta)
  const images = await thumbnails(candidates.slice(0, 24), o)
  const result = await request(c, c.model, prompt, images, o)
  return validatePlan(applyDirectives(result, o), { assets: candidates, musicMeta: meta })
}
function directives({ scenePreset, copyMode, previewHook, allowSplits, captions }: EditorialOptions) {
  return { scenePreset, copyMode, previewHook, allowSplits, captions }
}

function presetDirectives(options: EditorialOptions): EditorialOptions {
  if (options.scenePreset === undefined) return directives(options)
  const preset = scenePresets[options.scenePreset]
  return {
    ...directives(options),
    copyMode: options.copyMode ?? preset.copyMode,
    previewHook: options.previewHook ?? preset.previewHook,
    allowSplits: options.allowSplits ?? true,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Ignore disabled features before parsing. Leave every other property, including unknown
// keys and malformed shots, for the strict plan and catalog checks.
function applyDirectives(input: unknown, options: EditorialOptions) {
  if (!isRecord(input) || !Array.isArray(input.shots)) return input
  const mode = options.copyMode ?? input.copyMode
  const clean = { ...input }
  delete clean.captions
  delete clean.scenePreset
  const shots = input.shots.map((raw: unknown) => {
    if (!isRecord(raw)) return raw
    const shot = { ...raw }
    if (options.allowSplits === false) {
      delete shot.layout
      delete shot.companionClipIds
    }
    if (mode === 'minimal') delete shot.chapterTitle
    if (mode === 'minimal' || mode === 'chapters') delete shot.note
    return shot
  })
  return {
    ...clean,
    ...(options.scenePreset !== undefined && { scenePreset: options.scenePreset }),
    ...(options.captions !== undefined && { captions: options.captions }),
    shots,
    ...(options.previewHook !== undefined && { previewHook: options.previewHook }),
    ...(options.copyMode !== undefined && { copyMode: options.copyMode }),
  }
}

function planPrompt(clips: CloudRequest['clips'], duration: number, o: DirectOptions, meta?: MusicMeta) {
  const hasPhotos = clips.some((clip) => clip.kind === 'photo')
  const preset = scenePresets[o.scenePreset ?? defaultScenePreset]
  return [
    composeDirectorPrompt({ stage: 'l2', ...directives(o), hasPhotos }),
    'Images correspond to the first 24 candidates. Any remaining locked clips are metadata only.',
    'Candidates without kind are videos. Omit musicCues when musicMeta is absent.',
    o.allowSplits === false && 'Omit layout and companionClipIds.',
    'Return only JSON matching this schema. Use at least two shots. Images follow list order.',
    JSON.stringify(z.toJSONSchema(PlanFields.omit({ cover: true, captions: true }), { io: 'input' })),
    JSON.stringify({
      editorialRules: { ...rules, shotSeconds: preset.shotSeconds, splits: preset.splits },
      ...directives(o),
      targetSeconds: duration,
      grades: pack.grades,
      tracks: musicManifest.map(({ id, title, gradeId, bpm, durationSec, sections, mood, beatsSec }) => ({
        id,
        title,
        gradeId,
        bpm,
        durationSec,
        sections,
        mood,
        beatsSec: beatsSec.slice(0, 8),
      })),
      musicMeta: meta,
      aspectRatio: o.aspectRatio,
      targetFps: o.targetFps,
      gradeId: o.gradeId,
      musicTrackId: o.musicTrackId,
    }),
    JSON.stringify(clips),
  ].filter(Boolean).join('\n')
}

// Server entry point. Only validated summaries and bytes cross this boundary.
// A paid request gets one bounded attempt, with no implicit model fallback.
export function prepareCloudDirector(env: NodeJS.ProcessEnv) {
  const c = connection(selectDirector(env), env)
  if (!c.model.trim()) throw new Error('Missing director model')
  return async function directCloudRequest(input: CloudRequest, signal: AbortSignal) {
    const { clips, thumbnails, durationSec, gradeId, musicTrackId, targetFps, aspectRatio, title } = input
    const format = { gradeId, musicTrackId, targetFps, aspectRatio }
    const legacy =
      input.scenePreset === undefined &&
      input.copyMode === undefined &&
      input.previewHook === undefined &&
      input.allowSplits === undefined
    const options: EditorialOptions = legacy
      ? { copyMode: 'minimal', previewHook: false, allowSplits: false, captions: input.captions }
      : presetDirectives(input)
    const prompt = planPrompt(clips, durationSec, { ...format, ...options }, input.musicMeta)
    const result = await request(c, c.model, prompt, thumbnails, { signal, managed: true })
    const catalog = { assets: clips, musicMeta: input.musicMeta }
    const clean = applyDirectives(result, options)
    if (!input.musicMeta && isRecord(clean)) delete clean.musicCues
    if (clips.every((clip) => clip.kind === undefined) && isRecord(clean) && Array.isArray(clean.shots)) {
      // Clients that predate media kinds use a strict shot schema without photoMotion.
      for (const shot of clean.shots as unknown[]) if (isRecord(shot)) delete shot.photoMotion
    }
    const plan = validatePlan(clean, catalog)
    const formatted = validatePlan(
      {
        ...plan,
        ...format,
        title: title ? { templateId: 'minimal-opening', primaryText: title } : undefined,
      },
      catalog,
    )
    const output = validatePlan(snapSpeech(formatted, clips), catalog)
    if (JSON.stringify(output).includes(c.key)) throw new Error('Unsafe model output')
    if (legacy) {
      delete output.previewHook
      delete output.copyMode
      for (const shot of output.shots) delete shot.role
    }
    return output
  }
}

export class CloudError extends Error {
  constructor(
    readonly status: number,
    readonly refunded = false,
  ) {
    super('Cloud director HTTP ' + status)
  }
}
async function cloudPlan(assets: MediaAsset[], duration: number, o: DirectOptions, meta: MusicMeta) {
  if (!o.cloud?.token) throw new CloudError(401)
  const { url, token, idempotencyKey } = o.cloud
  const endpoint = apiBase(url) + '/v1/ai/direct'
  const candidates = shortlist(assets, o.scenePreset)
  const body = CloudRequestSchema.safeParse({
    idempotencyKey,
    ...directives(o),
    tier: Object.entries(cloudTiers).find(([, v]) => v.durationSec === duration)?.[0],
    durationSec: duration,
    stylePackId: pack.id,
    gradeId: o.gradeId ?? scenePresets[defaultScenePreset].gradeId,
    musicTrackId: meta.id,
    musicMeta: meta,
    aspectRatio:
      o.aspectRatio ??
      (candidates.filter((a) => a.height > a.width).length > candidates.length / 2 ? '9:16' : '16:9'),
    targetFps: o.targetFps ?? 30,
    title: o.title ?? null,
    clips: describe(candidates),
    thumbnails: await thumbnails(candidates.slice(0, 24), o),
  })
  if (!body.success) throw new CloudError(400)
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 75000)
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: o.signal ? AbortSignal.any([timeout, o.signal]) : timeout,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body.data),
  }).catch(() => {
    o.signal?.throwIfAborted()
    throw new CloudError(0)
  })
  // A proxy can also return a 502/504. Only the ledger can confirm a refund.
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    o.signal?.throwIfAborted()
    throw new CloudError(response.status)
  }
  if (!response.ok) {
    const refunded = z
      .object({ error: z.enum(['director_failed_refunded', 'director_timeout_refunded']) })
      .safeParse(payload)
    throw new CloudError(response.status, refunded.success)
  }
  const result = z
    .strictObject({
      plan: z.preprocess((raw) => applyDirectives(raw, o), EditPlanSchema),
      credits: z.int().nonnegative(),
    })
    .safeParse(payload)
  if (!result.success) throw new CloudError(0)
  const plan = validatePlan(result.data.plan, { assets: candidates, musicMeta: meta })
  o.onCredits?.(result.data.credits)
  return plan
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
  const library = musicCatalog(catalog.customTracks)
  const preset = scenePresets[o.scenePreset ?? defaultScenePreset]
  const track = o.musicTrackId
    ? library.find(o.musicTrackId)
    : o.scenePreset === undefined && o.gradeId !== undefined
      ? library.recommend(o.gradeId)
      : library.find(preset.tracks[0])
  if (!track) throw new Error('Unknown music track')
  if (o.scenePreset !== undefined) {
    o = {
      ...o,
      ...presetDirectives(o),
      gradeId: o.gradeId ?? preset.gradeId,
      musicTrackId: track.id,
    }
  }
  const plan =
    director === 'local'
      ? localPlan(assets, duration, o, track)
      : director === 'cloud'
        ? await cloudPlan(assets, duration, o, musicMeta(track))
        : await online(assets, director, duration, o, musicMeta(track))
  o.signal?.throwIfAborted()
  const output = validatePlan(
    {
      ...plan,
      ...(o.scenePreset !== undefined && { scenePreset: o.scenePreset }),
      ...(o.captions !== undefined && { captions: o.captions }),
      ...(o.previewHook !== undefined && { previewHook: o.previewHook }),
      ...(o.copyMode !== undefined && { copyMode: o.copyMode }),
      ...(o.gradeId && { gradeId: o.gradeId }),
      ...(o.aspectRatio && { aspectRatio: o.aspectRatio }),
      ...(o.targetFps && { targetFps: o.targetFps }),
      ...(o.musicTrackId && { musicTrackId: o.musicTrackId }),
      ...(o.title !== undefined && { title: { templateId: 'minimal-opening', primaryText: o.title } }),
      ...(o.titleCard !== undefined && { title: o.titleCard ?? undefined }),
    },
    catalog,
  )
  return assets.some((a) => a.transcript?.length) ? validatePlan(snapSpeech(output, assets), catalog) : output
}
