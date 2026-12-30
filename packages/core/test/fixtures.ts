import { type EditShot, type MediaAsset, type MediaCatalog, EditPlanSchema } from '../src/contracts.js'
export function clip(id: string, overrides: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id,
    kind: 'video' as const,
    path: '/private/GPS-family/' + id + '.mov',
    width: 1920,
    height: 1080,
    fps: 30,
    transfer: 'bt709',
    hdr: 'SDR',
    durationSec: 6,
    capturedAt: '2024-05-12T12:00:00.000Z',
    size: 500,
    mtimeMs: 0,
    hasAudio: true,
    mark: 'auto',
    thumbnail: 'none',
    fingerprint: id === 'a' ? '0123abcd4567fedc' : 'fecda90123bcd890',
    brightness: 0.45,
    sharpness: 0.65,
    motion: 0.28,
    exposure: 0.8,
    bestSec: 3,
    steadyAmbience: false,
    audioActivity: 0.4,
    activeSec: [[0, 1]],
    voiceEnergySec: [],
    ...overrides,
  }
}
export const catalog: MediaCatalog = {
  directory: '/private',
  assets: [clip('a', { mark: 'must_keep' }), clip('b'), clip('c', { mark: 'exclude' })],
}
export const plan = EditPlanSchema.parse({
  musicTrackId: 'postcards',
  aspectRatio: '16:9',
  targetFps: 30,
  shots: ['a', 'b'].map((id) => ({ slotId: id, clipId: id, inSec: 0, outSec: 2 })),
})

const first = plan.shots[0]!
const second = plan.shots[1]!
const photoPanel = (shot: EditShot): EditShot => ({ ...shot, layout: 'split-2', companionClipIds: ['a'] })
export const photoReuseCases = [
  {
    name: 'photo-main-reuse',
    edit: { ...plan, shots: [first, { ...first, slotId: 'second', inSec: 2, outSec: 4 }] },
  },
  {
    name: 'photo-main-and-companion',
    edit: { ...plan, shots: [first, photoPanel(second)] },
  },
  {
    name: 'photo-two-companions',
    edit: { ...plan, shots: [photoPanel({ ...first, clipId: 'c' }), photoPanel(second)] },
  },
]
