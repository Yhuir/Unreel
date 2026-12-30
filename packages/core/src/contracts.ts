import { z } from 'zod'

const id = z.string().min(1).max(128)
const seconds = z.number().nonnegative()
const positive = z.number().positive()
const int = z.number().int().positive()
export const gradeIds = ['south-sun', 'warm-caramel', 'moody-film', 'crisp-urban'] as const
export const GradeIdSchema = z.preprocess(
  (value) => (value === 'natural-film' ? 'south-sun' : value === 'warm-nostalgia' ? 'warm-caramel' : value),
  z.enum(gradeIds),
)
export type GradeId = z.infer<typeof GradeIdSchema>
export const scenePresetIds = ['travel-cinema', 'daily-journal', 'cafe-food', 'urban-doc'] as const
export const ScenePresetSchema = z.enum(scenePresetIds)
export type ScenePreset = z.infer<typeof ScenePresetSchema>
const template = z.enum(['minimal-opening', 'date-stamp', 'ending-card'])
export const templateIds = [
  ...template.options,
  'preview-title',
  'chapter-card',
  'prose-note',
  'detail-callout',
] as const
export const EditorialOptionsSchema = z.strictObject({
  scenePreset: ScenePresetSchema.optional(),
  copyMode: z.enum(['minimal', 'chapters', 'editorial']).optional(),
  previewHook: z.boolean().optional(),
  captions: z.boolean().optional(),
  allowSplits: z.boolean().optional(),
})
export type EditorialOptions = z.infer<typeof EditorialOptionsSchema>
export const ChapterTitleSchema = z.strictObject({
  primary: z.string().trim().min(1).max(28),
  secondary: z.string().trim().max(36).optional(),
  number: z.string().trim().max(12).optional(),
})
export const NoteSchema = z.strictObject({
  text: z.string().trim().min(1).max(36),
  style: z.enum(['prose-note', 'detail-callout']).optional(),
})
const aspect = z.enum(['16:9', '9:16'])
const fps = z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)])
export const TrackIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
const unit = z.number().min(0).max(1)
const span = z.tuple([seconds, seconds])

export const TitleCardSchema = z.strictObject({
  templateId: template,
  primaryText: z.string().trim().min(1).max(28),
  secondaryText: z.string().trim().max(36).optional(),
})

const byte = z.number().min(0).max(255)
export const ColorStatsSchema = z.object({
  yLow: byte,
  yAvg: byte,
  yHigh: byte,
  satAvg: byte,
  uAvg: byte,
  vAvg: byte,
})
export type ColorStats = z.infer<typeof ColorStatsSchema>
export const CoverLayoutSchema = z.enum(['editorial-center', 'handwritten-asym'])
export const CoverFrameSchema = z.strictObject({ clipId: id, atSec: seconds })
export const CoverSpecSchema = z.strictObject({
  frames: z.tuple([CoverFrameSchema, CoverFrameSchema, CoverFrameSchema]),
  title: z.string().max(48),
  subtitle: z.string().max(64).optional(),
  eyebrow: z.string().max(32).optional(),
  layout: CoverLayoutSchema,
  gradeId: GradeIdSchema.optional(),
})
export type CoverSpec = z.infer<typeof CoverSpecSchema>
export function speechText(text: string) {
  return text.replace(/[\s\p{Cc}]+/gu, ' ').trim()
}
export const TranscriptSegmentSchema = z
  .strictObject({
    startSec: seconds,
    endSec: positive,
    text: z.string().trim().min(1).max(200),
  })
  .refine((s) => s.endSec > s.startSec)
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>
export const TranscriptSchema = z
  .array(TranscriptSegmentSchema)
  .max(2048)
  .refine((rows) => rows.every((row, i) => !i || row.startSec >= rows[i - 1]!.endSec), 'Overlapping speech')
export const MediaKindSchema = z.enum(['video', 'photo'])
export const MediaAssetSchema = z.object({
  id,
  kind: MediaKindSchema.default('video'),
  path: z.string().min(1),
  normalizedPath: z.string().min(1).optional(),
  size: int,
  mtimeMs: z.number(),
  capturedAt: z.iso.datetime(),
  durationSec: positive,
  width: int,
  height: int,
  fps: positive,
  hasAudio: z.boolean(),
  transfer: z.string(),
  matrix: z.string().optional(),
  hdr: z.enum(['SDR', 'HLG', 'PQ', 'Log']),
  mark: z.enum(['auto', 'must_keep', 'exclude']).default('auto'),
  thumbnail: z.string(),
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
  colorStats: ColorStatsSchema.optional(),
  windRatio: unit.optional(),
  brightness: unit,
  sharpness: unit,
  exposure: unit,
  motion: unit,
  bestSec: seconds,
  audioActivity: unit,
  steadyAmbience: z.boolean().default(false),
  activeSec: z.array(span),
  voiceEnergySec: z.array(span),
  transcript: TranscriptSchema.optional(),
})
export type MediaAsset = z.infer<typeof MediaAssetSchema>
const sections = z.strictObject({ intro: seconds, build: seconds, climax: seconds, outro: seconds })
const musicShape = {
  id: TrackIdSchema,
  bpm: z.number().min(60).max(160),
  durationSec: z.number().min(5).max(1800),
  sections,
}
function orderedSections({
  sections: s,
  durationSec,
}: {
  sections: z.infer<typeof sections>
  durationSec: number
}) {
  return s.intro < s.build && s.build < s.climax && s.climax < s.outro && s.outro < durationSec
}
const publicText = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^/\\:\x00-\x1f]+$/)
export const MusicMetaSchema = z
  .strictObject({
    ...musicShape,
    title: publicText.optional(),
    mood: publicText.optional(),
  })
  .refine(orderedSections, 'Invalid music sections')
export type MusicMeta = z.infer<typeof MusicMetaSchema>
export const TrackSchema = z
  .object({
    ...musicShape,
    title: id,
    beatsSec: z.array(seconds).min(2).max(4801),
  })
  .refine(orderedSections, 'Invalid music sections')
  .refine(
    ({ beatsSec, durationSec }) => beatsSec.every((b, i) => b < durationSec && (!i || b > beatsSec[i - 1]!)),
    'Invalid beat grid',
  )
export const CustomTrackSchema = TrackSchema.safeExtend({
  id: TrackIdSchema.regex(/^local-/),
  path: z.string().regex(/\.(mp3|wav|m4a)$/i),
  size: int,
  mtimeMs: z.number(),
})
export type CustomTrack = z.infer<typeof CustomTrackSchema>
export const MediaCatalogSchema = z
  .object({
    directory: z.string(),
    assets: z.array(MediaAssetSchema),
    customTracks: z
      .array(CustomTrackSchema)
      .refine((ts) => new Set(ts.map((t) => t.id)).size === ts.length)
      .optional(),
    skipped: z.array(z.object({ path: z.string(), reason: z.string() })).optional(),
  })
  .refine((c) => new Set(c.assets.map((a) => a.id)).size === c.assets.length, 'Duplicate clip IDs')
export type MediaCatalog = z.infer<typeof MediaCatalogSchema>

export const StylePackSchema = z.object({
  id: z.literal('cinematic-memories'),
  grades: z.array(GradeIdSchema),
  templates: z.array(z.enum(templateIds)),
  tracks: z.array(TrackSchema),
  instruction: z.string().min(1),
})
export type StylePack = z.infer<typeof StylePackSchema>

export const EditShotSchema = z
  .strictObject({
    slotId: id,
    role: z.enum(['establish', 'hero', 'detail', 'transition', 'breathe', 'ending']).optional(),
    layout: z.enum(['full', 'split-2', 'split-3']).optional(),
    photoMotion: z.enum(['none', 'zoom-in', 'zoom-out']).optional(),
    companionClipIds: z.array(id).max(2).optional(),
    chapterTitle: ChapterTitleSchema.optional(),
    note: NoteSchema.optional(),
    clipId: id,
    inSec: seconds,
    outSec: positive,
    speed: z.number().min(0.5).max(2).default(1),
    alternativeClipIds: z.array(id).max(4).default([]),
  })
  .refine(
    ({ layout, companionClipIds: ids = [], clipId }) =>
      ids.length === (layout === 'split-3' ? 2 : layout === 'split-2' ? 1 : 0) &&
      new Set([clipId, ...ids]).size === ids.length + 1,
    'Invalid split companions',
  )
  .refine((s) => s.outSec > s.inSec, 'Invalid source range')
export type EditShot = z.infer<typeof EditShotSchema>
export const PlanFields = z.strictObject({
  ...EditorialOptionsSchema.omit({ allowSplits: true }).shape,
  stylePackId: z.literal('cinematic-memories').default('cinematic-memories'),
  gradeId: GradeIdSchema.default('south-sun'),
  musicTrackId: TrackIdSchema,
  musicCues: z
    .array(z.strictObject({ slotId: id, trackId: TrackIdSchema }))
    .max(2)
    .optional(),
  aspectRatio: aspect,
  targetFps: fps,
  shots: z.array(EditShotSchema).min(2),
  title: TitleCardSchema.optional(),
  cover: CoverSpecSchema.optional(),
})
export const EditPlanSchema = PlanFields.refine(
  ({ musicCues = [], shots }) =>
    new Set(musicCues.map((c) => c.slotId)).size === musicCues.length &&
    musicCues.every((c) => shots.findIndex((s) => s.slotId === c.slotId) > 0),
  'Invalid music cue anchor',
)
export type EditPlan = z.infer<typeof EditPlanSchema>

export const RenderOptionsSchema = z.object({
  out: z.string().regex(/\.mp4$/i),
  resolution: z.enum(['1080p', '4k']).default('1080p'),
  hardware: z.boolean().default(true),
  cover: z.union([z.boolean(), z.string().regex(/\.jpe?g$/i)]).optional(),
  contactSheet: z
    .string()
    .regex(/\.png$/i)
    .optional(),
})
export type RenderOptions = z.input<typeof RenderOptionsSchema>
export const MeasurementsSchema = z
  .object({
    width: int,
    height: int,
    videoSec: positive,
    audioSec: positive,
    frames: int,
    colorSpace: z.literal('bt709'),
    colorTransfer: z.literal('bt709'),
    colorPrimaries: z.literal('bt709'),
    lufs: z.number().min(-16).max(-12),
    peakDbtp: z.number().max(-1),
    blackFrames: z.literal(0),
    colorSpread: z.object({ y: byte, u: byte, v: byte, samples: int }).optional(),
  })
  .refine((r) => Math.abs(r.videoSec - r.audioSec) <= 0.25, 'A/V duration mismatch')
export const QualityReportSchema = MeasurementsSchema.safeExtend({
  encoder: z.string().min(1),
  lookPassed: z.literal(true),
})
export type QualityReport = z.infer<typeof QualityReportSchema>
export const DirectorSchema = z.enum(['antigravity', 'gemini', 'openai', 'local', 'cloud'])
export type Director = z.infer<typeof DirectorSchema>
export const UnreelProjectStateSchema = z.object({
  version: z.literal(1),
  catalog: MediaCatalogSchema,
  director: DirectorSchema.optional(),
  plan: EditPlanSchema.optional(),
  cover: CoverSpecSchema.optional(),
  output: z.string().optional(),
  imageOutputs: z.array(MediaAssetSchema.pick({ path: true, size: true, mtimeMs: true })).max(2).optional(),
  filmRoot: z.string().optional(),
  quality: QualityReportSchema.optional(),
})
export type UnreelProjectState = z.infer<typeof UnreelProjectStateSchema>

export const cloudTiers = {
  short: { durationSec: 50, credits: 10 },
  standard: { durationSec: 120, credits: 25 },
  long: { durationSec: 210, credits: 45 },
} as const
export type CloudTier = keyof typeof cloudTiers
const publicId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const summary = z
  .strictObject({
    id: publicId,
    kind: MediaKindSchema.optional(),
    durationSec: positive,
    fps: positive,
    mark: z.enum(['auto', 'must_keep']),
    orientation: z.enum(['portrait', 'landscape']),
    voiceSegmentCount: z.int().nonnegative(),
    speechSpans: z.array(span).max(64).optional(),
    day: int,
    brightness: unit,
    sharpness: unit,
    motion: unit,
    audioActivity: unit,
    bestSec: seconds,
  })
  .refine(
    ({ speechSpans, durationSec }) =>
      !speechSpans ||
      speechSpans.every(([a, b], i) => a < b && b <= durationSec && (!i || a >= speechSpans[i - 1]![1])),
  )
const thumbnail = z.base64().refine((value) => {
  const jpeg = Buffer.from(value, 'base64')
  // Scanner emits metadata-free MJPEG. Reject EXIF/XMP (APP1), including GPS.
  return (
    jpeg.length >= 4 &&
    jpeg.readUInt16BE(0) === 0xffd8 &&
    jpeg.readUInt16BE(jpeg.length - 2) === 0xffd9 &&
    !jpeg.includes(Buffer.from([0xff, 0xe1]))
  )
})
export const CloudRequestSchema = z
  .strictObject({
    ...EditorialOptionsSchema.shape,
    idempotencyKey: publicId,
    tier: z.enum(['short', 'standard', 'long']),
    stylePackId: z.literal('cinematic-memories'),
    gradeId: GradeIdSchema,
    musicTrackId: TrackIdSchema,
    musicMeta: MusicMetaSchema.optional(),
    aspectRatio: aspect,
    targetFps: fps,
    durationSec: positive,
    title: z
      .string()
      .trim()
      .min(1)
      .max(28)
      .regex(/^[^/\\]+$/)
      .nullable(),
    clips: z.array(summary).min(2).max(5000),
    thumbnails: z.array(thumbnail).min(2).max(24),
  })
  .refine(
    (v) =>
      (!v.musicMeta || v.musicMeta.id === v.musicTrackId) &&
      cloudTiers[v.tier].durationSec === v.durationSec &&
      v.thumbnails.length === Math.min(v.clips.length, 24) &&
      new Set(v.clips.map((clip) => clip.id)).size === v.clips.length,
  )
export type CloudRequest = z.infer<typeof CloudRequestSchema>
