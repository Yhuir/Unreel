import { validatePlan, type EditPlan, type MediaCatalog } from '@unreel/core'
import type { Change } from '../shared/contracts'

export function revise(plan: EditPlan, catalog: MediaCatalog, change: Change): EditPlan {
  const next = structuredClone(plan)
  switch (change.kind) {
    case 'title':
      next.title = change.title ?? undefined
      break
    case 'grade':
      next.gradeId = change.grade
      break
    case 'music':
      next.musicTrackId = change.music
      break
    case 'remove':
    case 'replace': {
      const shot = next.shots.find((s) => s.slotId === change.slot)
      if (!shot || catalog.assets.find((a) => a.id === shot.clipId)?.mark === 'must_keep')
        throw new Error('镜头已锁定或不存在')
      if (change.kind === 'remove') {
        if (next.shots.length <= 2) throw new Error('至少保留两个镜头')
        next.shots = next.shots.filter((s) => s !== shot)
        break
      }
      const clip = catalog.assets.find((a) => a.id === change.clip)
      if (!clip || !shot.alternativeClipIds.includes(clip.id) || next.shots.some((s) => s.clipId === clip.id))
        throw new Error('备选镜头不可用')
      const duration = shot.outSec - shot.inSec
      shot.inSec = Math.max(0, Math.min(clip.durationSec - duration, clip.bestSec - duration / 2))
      shot.outSec = Math.min(clip.durationSec, shot.inSec + duration)
      shot.alternativeClipIds = shot.alternativeClipIds.map((id) => (id === clip.id ? shot.clipId : id))
      shot.clipId = clip.id
      break
    }
  }
  return validatePlan(next, catalog)
}
