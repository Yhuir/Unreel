import { z } from 'zod'

const id = z.string().min(1).max(128)
const seconds = z.number().nonnegative()
const positive = z.number().positive()
const int = z.number().int().positive()
const grade = z.enum(['natural-film', 'warm-nostalgia', 'crisp-urban'])
const template = z.enum(['minimal-opening', 'date-stamp', 'ending-card'])
const aspect = z.enum(['16:9', '9:16'])
const fps = z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)])
const trackId = z.enum(['shoreline', 'postcards'])
const unit = z.number().min(0).max(1)
const span = z.tuple([seconds, seconds])

export const MediaAssetSchema = z.object({
  id,
  path: z.string().min(1),
  size: int,
  mtimeMs: z.number(),
  capturedAt: z.iso.datetime(),
  durationSec: positive,
  width: int,
  height: int,
  fps: positive,
  hasAudio: z.boolean(),
  transfer: z.string(),
  hdr: z.enum(['SDR', 'HLG', 'PQ', 'Log']),
  mark: z.enum(['auto', 'must_keep', 'exclude']).default('auto'),
  thumbnail: z.string(),
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
  brightness: unit,
  sharpness: unit,
  exposure: unit,
  motion: unit,
  bestSec: seconds,
  audioActivity: unit,
  steadyAmbience: z.boolean().default(false),
  activeSec: z.array(span),
  voiceEnergySec: z.array(span),
})
export type MediaAsset = z.infer<typeof MediaAssetSchema>
export const MediaCatalogSchema = z
  .object({
    directory: z.string(),
    assets: z.array(MediaAssetSchema),
    skipped: z.array(z.object({ path: z.string(), reason: z.string() })).optional(),
  })
  .refine((c) => new Set(c.assets.map((a) => a.id)).size === c.assets.length, 'Duplicate clip IDs')
export type MediaCatalog = z.infer<typeof MediaCatalogSchema>

export const StylePackSchema = z.object({
  id: z.literal('cinematic-memories'),
  grades: z.array(grade),
  templates: z.array(template),
  tracks: z.array(
    z.object({
      id: trackId,
      durationSec: positive,
      beatsSec: z.array(seconds).min(2),
      sections: z.object({ intro: seconds, build: seconds, climax: seconds, outro: seconds }),
    }),
  ),
  instruction: z.string().min(1),
})
export type StylePack = z.infer<typeof StylePackSchema>

export const EditShotSchema = z
  .strictObject({
    slotId: id,
    clipId: id,
    inSec: seconds,
    outSec: positive,
    speed: z.number().min(0.5).max(2).default(1),
    alternativeClipIds: z.array(id).max(4).default([]),
  })
  .refine((s) => s.outSec > s.inSec, 'Invalid source range')
export type EditShot = z.infer<typeof EditShotSchema>
export const EditPlanSchema = z.strictObject({
  stylePackId: z.literal('cinematic-memories').default('cinematic-memories'),
  gradeId: grade.default('natural-film'),
  musicTrackId: trackId,
  aspectRatio: aspect,
  targetFps: fps,
  shots: z.array(EditShotSchema).min(2),
  title: z
    .strictObject({
      templateId: template,
      primaryText: z.string().trim().min(1).max(28),
      secondaryText: z.string().max(36).optional(),
    })
    .optional(),
})
export type EditPlan = z.infer<typeof EditPlanSchema>

export const RenderOptionsSchema = z.object({
  out: z.string().regex(/\.mp4$/i),
  resolution: z.enum(['1080p', '4k']).default('1080p'),
  hardware: z.boolean().default(true),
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
  })
  .refine((r) => Math.abs(r.videoSec - r.audioSec) <= 0.25, 'A/V duration mismatch')
export const QualityReportSchema = MeasurementsSchema.safeExtend({
  encoder: z.string().min(1),
  lookPassed: z.literal(true),
})
export type QualityReport = z.infer<typeof QualityReportSchema>
export const DirectorSchema = z.enum(['antigravity', 'gemini', 'openai', 'local'])
export type Director = z.infer<typeof DirectorSchema>
export const UnreelProjectStateSchema = z.object({
  version: z.literal(1),
  catalog: MediaCatalogSchema,
  director: DirectorSchema.optional(),
  plan: EditPlanSchema.optional(),
  output: z.string().optional(),
  filmRoot: z.string().optional(),
  quality: QualityReportSchema.optional(),
})
export type UnreelProjectState = z.infer<typeof UnreelProjectStateSchema>
