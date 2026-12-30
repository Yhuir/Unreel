import { readFileSync } from 'node:fs'
import { musicManifest } from './music-catalog.js'
export { assetRoot } from './music-catalog.js'
import { gradeIds, StylePackSchema, templateIds } from './contracts.js'
import type { EditorialOptions } from './contracts.js'
import { defaultScenePreset, scenePresets } from './editorial-rules.js'

export const skillIds = [
  'l1-curation',
  'editorial-director',
  'pacing-and-rhythm',
  'film-color-harmony',
  'magazine-splits',
  'typography-and-copy',
  'soundscape-and-wind',
] as const
type SkillId = (typeof skillIds)[number]

export function loadSkills() {
  return Object.fromEntries(
    skillIds.map((id) => [
      id,
      readFileSync(new URL('../assets/cinematic-memories/skills/' + id + '.md', import.meta.url), 'utf8'),
    ]),
  ) as Record<SkillId, string>
}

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

// The lead paragraph is the model instruction. Later sections explain the
// decisions with examples. The sound guide also has one gated photo paragraph.
const skills = loadSkills()
const skillBlocks = (id: SkillId) => skills[id].trim().split(/\r?\n\r?\n/)
const instructionFor = (id: SkillId) => id + '\n' + skillBlocks(id)[1]!
const photoRhythm = () => {
  const match = /^## Photo rhythm\r?\n+([\s\S]+?)(?=\r?\n## |\s*$)/m.exec(skills['soundscape-and-wind'])
  if (!match) throw new Error('Missing Photo rhythm section in soundscape-and-wind skill')
  return '## Photo rhythm\n' + match[1]!.trim()
}

type PromptOptions = Pick<EditorialOptions, 'scenePreset' | 'allowSplits' | 'copyMode' | 'previewHook'> & {
  stage: 'l1' | 'l2'
  hasPhotos?: boolean
}

export function composeDirectorPrompt({
  stage,
  scenePreset = defaultScenePreset,
  hasPhotos,
  allowSplits,
  copyMode,
  previewHook,
}: PromptOptions) {
  const preset = scenePresets[scenePreset]
  if (stage === 'l1') return [instructionFor('l1-curation'), scenePreset + ': ' + preset.selection].join('\n')
  return [
    cinematicMemories.instruction.trim(),
    instructionFor('editorial-director'),
    instructionFor('pacing-and-rhythm'),
    instructionFor('film-color-harmony'),
    instructionFor('soundscape-and-wind'),
    hasPhotos && photoRhythm(),
    allowSplits !== false && instructionFor('magazine-splits'),
    copyMode !== 'minimal' && instructionFor('typography-and-copy'),
    scenePreset + ': ' + preset.direction,
    `Shot window: ${preset.shotSeconds.min}–${preset.shotSeconds.max} s. Suggested grade: ${preset.gradeId}. Score: ${preset.tracks.join(' / ')}.`,
    allowSplits !== false && `Scene caps: ${preset.splits['split-2']} split-2; ${preset.splits['split-3']} split-3.`,
    previewHook === false && 'Preview disabled.',
    copyMode === 'minimal' && 'Title only.',
    copyMode === 'chapters' && 'Title and chapter labels only.',
  ].filter(Boolean).join('\n')
}
