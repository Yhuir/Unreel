import {
  snapSpeech,
  defaultScenePreset,
  musicWindows,
  scenePresets,
  validatePlan,
  type EditPlan,
  type MediaCatalog,
} from '@unreel/core'
import type { Change } from '../shared/contracts'

export function revise(plan: EditPlan, catalog: MediaCatalog, change: Change): EditPlan {
  const next = structuredClone(plan)
  switch (change.kind) {
    case 'copy': {
      next.title = change.title ?? undefined
      const slots = new Map(next.shots.map((s) => [s.slotId, s]))
      for (const row of change.shots) {
        const shot = slots.get(row.slotId)
        if (!shot) throw new Error('Invalid copy slot')
        slots.delete(row.slotId)
        shot.chapterTitle = row.chapterTitle
        shot.note = row.note
      }
      break
    }
    case 'title':
      next.title = change.title ?? undefined
      break
    case 'grade':
      next.gradeId = change.grade
      break
    case 'music':
      next.musicTrackId = change.music
      delete next.musicCues
      break
    case 'remove':
    case 'replace': {
      const shot = next.shots.find((s) => s.slotId === change.slot)
      if (!shot || catalog.assets.find((a) => a.id === shot.clipId)?.mark === 'must_keep')
        throw new Error('镜头已锁定或不存在')
      const removed = shot.clipId
      let changedToPhoto = false
      if (change.kind === 'remove') {
        if (next.shots.length <= 2) throw new Error('至少保留两个镜头')
        next.shots = next.shots.filter((s) => s !== shot)
      } else {
        const clip = catalog.assets.find((a) => a.id === change.clip)
        if (
          !clip ||
          !shot.alternativeClipIds.includes(clip.id) ||
          next.shots.some((s) => s.clipId === clip.id)
        )
          throw new Error('备选镜头不可用')
        const duration = shot.outSec - shot.inSec
        const previous = catalog.assets.find((a) => a.id === removed)
        if (previous?.kind !== clip.kind) shot.speed = 1
        if (clip.kind === 'photo') {
          shot.inSec = 0
          changedToPhoto = previous?.kind !== 'photo'
        } else {
          delete shot.photoMotion
          shot.inSec = Math.max(0, Math.min(clip.durationSec - duration, clip.bestSec - duration / 2))
        }
        shot.outSec = Math.min(clip.durationSec, shot.inSec + duration)
        shot.alternativeClipIds = shot.alternativeClipIds.map((id) => (id === clip.id ? shot.clipId : id))
        shot.clipId = clip.id
      }
      if (next.musicCues) {
        next.musicCues = musicWindows(next).cues
        if (!next.musicCues.length) delete next.musicCues
      }
      // Preserve unaffected layouts first. A triptych may lose a panel when both diptychs are already occupied.
      const conflicts = new Set([removed, shot.clipId])
      let pairs = next.shots.filter(
        (s) => s.layout === 'split-2' && !s.companionClipIds?.some((id) => conflicts.has(id)),
      ).length
      for (const s of next.shots) {
        if (!s.companionClipIds?.length) continue
        const ids = s.companionClipIds.filter((id) => !conflicts.has(id))
        if (ids.length === s.companionClipIds.length) continue
        if (ids.length && pairs < scenePresets[next.scenePreset ?? defaultScenePreset].splits['split-2']) {
          s.layout = 'split-2'
          s.companionClipIds = ids
          pairs++
        } else {
          s.layout = 'full'
          delete s.companionClipIds
        }
      }
      if (changedToPhoto && (!shot.layout || shot.layout === 'full')) shot.photoMotion = 'zoom-in'
      break
    }
  }
  return validatePlan(change.kind === 'replace' ? snapSpeech(next, catalog.assets) : next, catalog)
}
