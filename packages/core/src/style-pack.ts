import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StylePackSchema } from './contracts.js'

export const assetRoot = fileURLToPath(new URL('../assets/cinematic-memories/', import.meta.url))
// Original recordings. Measured 90 BPM with a downbeat just before each bar boundary.
export const cinematicMemories = StylePackSchema.parse({
  id: 'cinematic-memories',
  grades: ['natural-film', 'warm-nostalgia', 'crisp-urban'],
  templates: ['minimal-opening', 'date-stamp', 'ending-card'],
  tracks: ['shoreline', 'postcards'].map((id) => ({
    id,
    durationSec: 32,
    beatsSec: Array.from({ length: 48 }, (_, i) => (i * 2) / 3),
    sections: { intro: 0, build: 16 / 3, climax: 16, outro: 80 / 3 },
  })),
  instruction: readFileSync(
    new URL('../assets/cinematic-memories/director-skill.md', import.meta.url),
    'utf8',
  ),
})
