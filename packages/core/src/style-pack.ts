import { readFileSync } from 'node:fs'
import { musicManifest } from './music-catalog.js'
export { assetRoot } from './music-catalog.js'
import { gradeIds, StylePackSchema, templateIds } from './contracts.js'

export const skillIds = [
  'editorial-director',
  'pacing-and-rhythm',
  'film-color-harmony',
  'magazine-splits',
  'typography-and-copy',
  'soundscape-and-wind',
] as const
export const cinematicMemories = StylePackSchema.parse({
  id: 'cinematic-memories',
  grades: gradeIds,
  templates: templateIds,
  tracks: musicManifest,
  instruction: readFileSync(
    new URL('../assets/cinematic-memories/director-skill.md', import.meta.url),
    'utf8',
  ),
})
