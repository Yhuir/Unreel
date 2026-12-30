import type { EditorialOptions, EditPlan, GradeId, MediaAsset, ScenePreset } from './contracts.js'

export const defaultScenePreset = 'travel-cinema'

type SceneRules = {
  label: string
  gradeId: GradeId
  tracks: readonly [main: string, alternate: string]
  shotSeconds: { min: number; max: number }
  splits: { 'split-2': number; 'split-3': number }
  copyMode: NonNullable<EditorialOptions['copyMode']>
  previewHook: boolean
  selection: string
  direction: string
  copy: {
    chapters: readonly [string, string]
    note: NonNullable<EditPlan['shots'][number]['note']>
  }
  weights: { motion: number; voice: number; photo: number; sharpness: number }
}

export const scenePresets: Record<ScenePreset, SceneRules> = {
  'travel-cinema': {
    label: '旅行电影',
    gradeId: 'south-sun',
    tracks: ['postcards', 'shoreline'],
    shotSeconds: { min: 2, max: 4.2 },
    splits: { 'split-2': 2, 'split-3': 1 },
    copyMode: 'editorial',
    previewHook: true,
    selection: 'Favor geography, changing light and actions that establish a route.',
    direction: 'Lay out the route with wides and gestures. Save a full-screen pause for each change of place.',
    copy: {
      chapters: ['初见', '向远处去'],
      note: { text: '在这里，多停一会儿。', style: 'prose-note' },
    },
    weights: { motion: 0.4, voice: 0.12, photo: 0.13, sharpness: 0.26 },
  },
  'daily-journal': {
    label: '生活日常',
    gradeId: 'warm-caramel',
    tracks: ['gondola', 'shoreline'],
    shotSeconds: { min: 2.4, max: 4.6 },
    splits: { 'split-2': 1, 'split-3': 0 },
    copyMode: 'chapters',
    previewHook: false,
    selection: 'Favor exchanges, reactions and intelligible voices. Keep the reply with the gesture.',
    direction: 'Follow a gesture through its reaction and hold through the reply. Use everyday words for copy.',
    copy: {
      chapters: ['这一天', '后来'],
      note: { text: '把这一小段留下。', style: 'prose-note' },
    },
    weights: { motion: 0.15, voice: 0.38, photo: 0.11, sharpness: 0.23 },
  },
  'cafe-food': {
    label: '探店美食',
    gradeId: 'warm-caramel',
    tracks: ['coexistenz', 'postcards'],
    shotSeconds: { min: 1.6, max: 3.2 },
    splits: { 'split-2': 2, 'split-3': 1 },
    copyMode: 'editorial',
    previewHook: false,
    selection: 'Favor sharp textures, process gestures and stills that add a missing view.',
    direction: 'Follow preparation through serving. Build splits from action and detail. Use brief detail-callout labels.',
    copy: {
      chapters: ['近看', '换个角度'],
      note: { text: '细节', style: 'detail-callout' },
    },
    weights: { motion: 0.22, voice: 0.06, photo: 0.23, sharpness: 0.39 },
  },
  'urban-doc': {
    label: '城市纪实',
    gradeId: 'crisp-urban',
    tracks: ['street-at-night', 'gloomy-sadie'],
    shotSeconds: { min: 1.8, max: 3.5 },
    splits: { 'split-2': 2, 'split-3': 0 },
    copyMode: 'minimal',
    previewHook: false,
    selection: 'Favor clean geometry and purposeful motion through public space.',
    direction: 'Cut on crossings and architectural lines. Pair parallel geometry. Keep any chapter labels factual.',
    copy: {
      chapters: ['片段一', '片段二'],
      note: { text: '现场', style: 'detail-callout' },
    },
    weights: { motion: 0.52, voice: 0.06, photo: 0.09, sharpness: 0.34 },
  },
}

// The same limits travel in the director prompt and govern local choices and compilation.
export const editorialRules = {
  minMusicSegmentSeconds: 0.25,
  minMusicChapterSeconds: 2.5,
  shotSeconds: { min: 1.8, max: 4.5 },
  splits: { 'split-2': 2, 'split-3': 1 },
  preview: { minShots: 4, minBodySeconds: 18, minSeconds: 6, maxShots: 4, minShot: 1.4, maxShot: 2 },
  maxCopyFraction: 0.35,
  windThreshold: 0.45,
  windVolume: 0.06,
  voiceEnhance: 0.4,
  highpassHz: 120,
  leadSeconds: 0.02,
} as const

export function shotFrames(shot: EditPlan['shots'][number], fps: number) {
  return Math.floor(((shot.outSec - shot.inSec) * fps) / shot.speed + 1e-6)
}

// The gateway has no private beat grid. Reserve a full bridge plus half a second
// of score in whole frames, then let the compiler spend only the surplus on beat cuts.
export function musicWindows({
  shots,
  musicCues = [],
  targetFps,
}: Pick<EditPlan, 'shots' | 'musicCues' | 'targetFps'>) {
  const min = Math.ceil(editorialRules.minMusicChapterSeconds * targetFps)
  const anchors = new Set(musicCues.map((c) => c.slotId))
  const trimFrames = new Map<string, number>()
  let remaining = shots.reduce((sum, shot) => sum + shotFrames(shot, targetFps), 0)
  let start = shots[0]!.slotId
  let frames = 0
  for (const shot of shots) {
    if (anchors.has(shot.slotId) && frames >= min && remaining >= min) {
      trimFrames.set(start, frames - min)
      start = shot.slotId
      frames = 0
    }
    const count = shotFrames(shot, targetFps)
    frames += count
    remaining -= count
  }
  trimFrames.set(start, frames - min)
  const cues = musicCues.filter((c) => c.slotId !== shots[0]!.slotId && trimFrames.has(c.slotId))
  return { cues, trimFrames }
}

export function hasSpeech(a: MediaAsset, from = 0, to = a.durationSec) {
  return a.kind === 'video' && (
    a.transcript?.some((s) => s.startSec < to && s.endSec > from) ||
    (!a.steadyAmbience && a.voiceEnergySec.some(([start, end]) => start < to && end > from))
  )
}

export function score(a: MediaAsset, scenePreset: ScenePreset = defaultScenePreset) {
  const weights = scenePresets[scenePreset].weights
  return (
    a.sharpness * weights.sharpness +
    a.exposure * 0.32 +
    (a.kind === 'photo'
      ? weights.photo
      : Math.min(0.45, a.motion) * weights.motion + a.audioActivity * 0.1 + (hasSpeech(a) ? weights.voice : 0))
  )
}

// A photo occupies its entire virtual source window wherever it appears.
export function companionRanges<T extends { durationSec: number; bestSec?: number; kind?: MediaAsset['kind'] }>(
  plan: EditPlan,
  assets: Map<string, T>,
) {
  const reserved = plan.shots.map((s) => {
    const asset = assets.get(s.clipId)
    return asset?.kind === 'photo'
      ? { id: s.clipId, from: 0, to: asset.durationSec }
      : { id: s.clipId, from: s.inSec, to: s.outSec }
  })
  return plan.shots.map((shot) =>
    (shot.companionClipIds ?? []).map((id) => {
      const asset = assets.get(id)
      const length = (shot.outSec - shot.inSec) / shot.speed
      if (!asset || asset.durationSec < length - 1e-6) throw new Error('Invalid companion clip')
      const busy = reserved.filter((c) => c.id === id).sort((a, b) => a.from - b.from)
      const gaps = [0, ...busy.map((c) => c.to)].map((left, i) => ({
        left,
        right: busy[i]?.from ?? asset.durationSec,
      }))
      const ideal = (asset.bestSec ?? asset.durationSec / 2) - length / 2
      const choices = gaps
        .filter((g) => g.right - g.left >= length - 1e-6)
        .map((g) => Math.max(g.left, Math.min(g.right - length, ideal)))
      const from = choices.sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))[0]
      if (from === undefined) throw new Error('Repeated footage in companion clip')
      reserved.push(
        asset.kind === 'photo' ? { id, from: 0, to: asset.durationSec } : { id, from, to: from + length },
      )
      return { asset, from, to: from + length }
    }),
  )
}
