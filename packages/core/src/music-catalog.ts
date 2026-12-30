import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { gradeIds, TrackSchema, type CustomTrack, type GradeId, type MusicMeta } from './contracts.js'

export const assetRoot = fileURLToPath(new URL('../assets/cinematic-memories/', import.meta.url))
const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const MusicManifestEntrySchema = TrackSchema.safeExtend({
  author: z.string().min(1),
  mood: z.string().min(1),
  gradeId: z.enum(gradeIds),
  sourceUrl: z.url({ protocol: /^https$/ }),
  sourcePage: z.url({ protocol: /^https$/ }),
  licenseUrl: z.literal('https://creativecommons.org/publicdomain/zero/1.0/'),
  sourceSha256: digest,
  archiveMember: z.string().min(1).optional(),
  archiveSha256: digest.optional(),
  sourceDurationSec: z.number().positive().optional(),
}).refine((t) => Boolean(t.archiveMember) === Boolean(t.archiveSha256), 'Incomplete music archive entry')
export const musicManifest = z
  .array(MusicManifestEntrySchema)
  .refine(
    (ts) =>
      new Set(ts.map((t) => t.id)).size === ts.length &&
      gradeIds.every((g) => ts.some((t) => t.gradeId === g)),
    'Invalid music catalog',
  )
  .parse(JSON.parse(readFileSync(join(assetRoot, 'music-manifest.json'), 'utf8')))

type Track = CustomTrack | (z.infer<typeof TrackSchema> & { path: string; mood: string; gradeId: GradeId })
export interface MusicCatalogProvider {
  tracks: readonly Track[]
  find(id: string): Track | undefined
  recommend(grade: GradeId, except?: string): Track
}

export function musicCatalog(customTracks: CustomTrack[] = []): MusicCatalogProvider {
  const builtin = musicManifest.map((t) => ({ ...t, path: join(assetRoot, 'music', t.id + '.m4a') }))
  const tracks = [...builtin, ...customTracks]
  return {
    tracks,
    find: (id) => tracks.find((t) => t.id === id),
    recommend(grade, except) {
      return (
        builtin.find((t) => t.gradeId === grade && t.id !== except) ?? builtin.find((t) => t.id !== except)!
      )
    },
  }
}

// Only this projection may be passed to a director. A local basename can itself be private.
export function musicMeta(track: Track): MusicMeta {
  const { id, bpm, durationSec, sections } = track
  return { id, bpm, durationSec, sections, ...('mood' in track && { mood: track.mood, title: track.title }) }
}
