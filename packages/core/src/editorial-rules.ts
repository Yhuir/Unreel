import type { EditPlan, MediaAsset } from './contracts.js'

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

export const score = (a: MediaAsset) =>
  a.sharpness * 0.26 +
  a.exposure * 0.32 +
  Math.min(0.45, a.motion) * 0.4 +
  a.audioActivity * 0.1 +
  (!a.steadyAmbience && a.voiceEnergySec.length ? 0.12 : 0)

// Reserve original trims before placing panels, including for paid plans before a charge is finalized.
export function companionRanges<T extends { durationSec: number; bestSec?: number }>(
  plan: EditPlan,
  assets: Map<string, T>,
) {
  const reserved = plan.shots.map((s) => ({ id: s.clipId, from: s.inSec, to: s.outSec }))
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
      reserved.push({ id, from, to: from + length })
      return { asset, from, to: from + length }
    }),
  )
}
