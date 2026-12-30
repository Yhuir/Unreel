import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { compileToOpenFilm, cutsFor } from '../src/compiler.js'
import { scenePresetIds, type MediaCatalog } from '../src/contracts.js'
import { scenePresets } from '../src/editorial-rules.js'
import { directEditPlan, validatePlan } from '../src/provider.js'
import { loadState, saveState } from '../src/scanner.js'
import { assetRoot, composeDirectorPrompt, loadSkills, skillIds } from '../src/style-pack.js'
import { clip } from './fixtures.js'

it('ships exactly seven substantive, executable skills and composes within both byte budgets', async () => {
  const skills = loadSkills()
  expect(skillIds).toHaveLength(7)
  const files = (await readdir(join(assetRoot, 'skills'))).filter((name) => name.endsWith('.md'))
  expect(files.sort()).toEqual(skillIds.map((id) => id + '.md').sort())
  for (const id of skillIds) {
    const words = skills[id].trim().split(/\s+/).length
    expect(words).toBeGreaterThanOrEqual(150)
    expect(words).toBeLessThanOrEqual(320)
    const stage = id === 'l1-curation' ? 'l1' : 'l2'
    expect(composeDirectorPrompt({ stage, hasPhotos: true })).toContain(skills[id].split('\n\n')[1])
  }

  for (const scenePreset of scenePresetIds) {
    const preset = scenePresets[scenePreset]
    const l1 = composeDirectorPrompt({ stage: 'l1', scenePreset, hasPhotos: true })
    expect(l1).toContain(preset.selection)
    expect(Buffer.byteLength(l1)).toBeLessThanOrEqual(1200)
    for (const id of skillIds.slice(1)) expect(l1).not.toContain(id)

    const all = composeDirectorPrompt({ stage: 'l2', scenePreset, hasPhotos: true })
    expect(all).toContain(preset.direction)
    expect(all).toContain('## Photo rhythm')
    expect(all).toContain('1.8–2.8 s')
    expect(all).toContain('photoMotion')
    expect(all).not.toContain('l1-curation')
    expect(Buffer.byteLength(all)).toBeLessThanOrEqual(3800)
    for (const id of skillIds.slice(1)) expect(all).toContain(id)
  }

  const videosOnly = composeDirectorPrompt({ stage: 'l2', allowSplits: false, copyMode: 'minimal' })
  expect(videosOnly).not.toMatch(/magazine-splits|typography-and-copy|Photo rhythm|photoMotion/)
  for (const id of ['editorial-director', 'pacing-and-rhythm', 'film-color-harmony', 'soundscape-and-wind']) {
    expect(videosOnly).toContain(id)
  }
  expect(composeDirectorPrompt({ stage: 'l2', allowSplits: false, hasPhotos: true })).not.toContain('magazine-splits')
  expect(composeDirectorPrompt({ stage: 'l2', copyMode: 'minimal', hasPhotos: true })).not.toContain('typography-and-copy')
  expect(composeDirectorPrompt({ stage: 'l2', hasPhotos: false })).not.toContain('## Photo rhythm')
})

it('changes selection, pacing, split usage, music and copy across four locally compiled plans', async () => {
  const project = await mkdtemp(join(tmpdir(), 'unreel-scenes-'))
  try {
    // Compilation only needs actual image bytes and revision-stable video paths
    // for these clips. The render suite exercises the produced timeline with real video.
    const assets = await Promise.all(Array.from({ length: 30 }, async (_, i) => {
      const id = 'clip-' + i
      const photo = i % 3 === 1
      const path = join(project, id + (photo ? '.jpg' : '.mp4'))
      if (photo) {
        await sharp({ create: { width: 48, height: 32, channels: 3, background: '#b88d61' } }).jpeg().toFile(path)
      } else {
        await writeFile(path, id)
      }
      const { size, mtimeMs } = await stat(path)
      const fingerprint = (BigInt(i + 1) * 0x9e3779b97f4a7c15n & 0xffffffffffffffffn).toString(16).padStart(16, '0')
      return clip(id, {
        path, size, mtimeMs, fingerprint,
        kind: photo ? 'photo' : 'video',
        mark: i === 0 ? 'must_keep' : 'auto',
        capturedAt: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(),
        brightness: 0.25 + (i % 9) * 0.05,
        sharpness: 0.48 + (i % 6) * 0.077,
        motion: photo ? 0 : 0.05 + (i % 7) * 0.05,
        hasAudio: false,
        voiceEnergySec: [],
      })
    }))
    const catalog: MediaCatalog = { directory: project, assets }
    const plans = await Promise.all(scenePresetIds.map((scenePreset) => directEditPlan(catalog, {
      director: 'local',
      durationSec: 34,
      scenePreset,
    })))
    expect(plans.map((plan) => plan.gradeId)).toEqual(['south-sun', 'warm-caramel', 'warm-caramel', 'crisp-urban'])
    expect(plans.map((plan) => plan.musicTrackId)).toEqual(['postcards', 'gondola', 'coexistenz', 'street-at-night'])
    expect(plans.map((plan) => plan.copyMode)).toEqual(['editorial', 'chapters', 'editorial', 'minimal'])
    expect(new Set(plans.map((plan) => plan.shots.map(({ clipId }) => clipId).sort().join(','))).size).toBe(4)
    expect(new Set(plans.map((plan) => plan.shots.map((s) => (s.outSec - s.inSec) / s.speed).join(','))).size).toBe(4)

    for (const plan of plans) {
      expect(validatePlan(plan, catalog)).toEqual(plan)
      const scene = scenePresets[plan.scenePreset!]
      const pairs = plan.shots.filter((s) => s.layout === 'split-2')
      const triptychs = plan.shots.filter((s) => s.layout === 'split-3')
      expect(pairs.length).toBeGreaterThan(0)
      expect(pairs.length).toBeLessThanOrEqual(scene.splits['split-2'])
      expect(triptychs.length).toBe(scene.splits['split-3'])
      if (scene.copyMode === 'minimal') expect(plan.shots.every((s) => !s.note && !s.chapterTitle)).toBe(true)
      else expect(plan.shots.some((s) => s.chapterTitle?.primary === scene.copy.chapters[0])).toBe(true)
      if (scene.copyMode === 'editorial') expect(plan.shots.some((s) => s.note?.style === scene.copy.note.style)).toBe(true)

      const cuts = cutsFor(plan, catalog)
      expect(new Set(cuts.map((cut) => cut.asset.kind))).toEqual(new Set(['photo', 'video']))
      for (const cut of cuts) {
        const window = cut.asset.kind === 'photo' ? { min: 1.8, max: 2.8 } : scene.shotSeconds
        expect(cut.end - cut.start).toBeGreaterThanOrEqual(window.min - 1 / plan.targetFps)
        expect(cut.end - cut.start).toBeLessThanOrEqual(window.max + 1e-6)
      }
      const film = await compileToOpenFilm(catalog, plan, { project })
      expect(film.starts).toEqual(cuts.starts)
    }

    const { scenePreset: omitted, ...oldPlan } = plans[0]!
    expect(omitted).toBe('travel-cinema')
    await saveState(project, { version: 1, catalog, plan: oldPlan })
    expect((await loadState(project))?.plan).toEqual(validatePlan(oldPlan, catalog))
    await expect(directEditPlan(catalog, {
      director: 'local',
      scenePreset: 'urban-doc',
      gradeId: 'moody-film',
      musicTrackId: 'shoreline',
      copyMode: 'chapters',
      allowSplits: false,
    })).resolves.toMatchObject({
      scenePreset: 'urban-doc', gradeId: 'moody-film', musicTrackId: 'shoreline', copyMode: 'chapters',
    })
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})
