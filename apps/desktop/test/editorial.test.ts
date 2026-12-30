import { mkdtemp, rm, stat, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { compileToOpenFilm, EditPlanSchema, validatePlan } from '@unreel/core'
import { clip, plan } from '../../../packages/core/test/fixtures'
import { command, type Change } from '../src/shared/contracts'
import { revise } from '../src/worker/edits'

it('keeps slot copy and panels consistent through ten consecutive edits and compiles the final state', async () => {
  const project = await mkdtemp(join(tmpdir(), 'unreel-edits-'))
  try {
    const assets = await Promise.all(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map(async (id) => {
        const path = join(project, id + '.mov')
        await writeFile(path, id)
        const { size, mtimeMs } = await stat(path)
        return clip(id, { path, size, mtimeMs, hasAudio: false })
      }),
    )
    const catalog = { directory: project, assets }
    let current = EditPlanSchema.parse({
      ...plan,
      copyMode: 'editorial',
      shots: assets.slice(0, 6).map(({ id }, i) => ({
        ...plan.shots[0],
        slotId: id,
        clipId: id,
        alternativeClipIds: ['g', 'h'],
        ...[
          { layout: 'split-3', companionClipIds: ['b', 'g'] },
          { chapterTitle: { primary: '删除' }, note: { text: '删除' } },
          { layout: 'split-2', companionClipIds: ['d'] },
          {},
          { layout: 'split-2', companionClipIds: ['i'] },
        ][i],
      })),
    })
    const title = { templateId: 'minimal-opening' as const, primaryText: '途中', secondaryText: '黄石' }
    const changes: Change[] = [
      { kind: 'remove', slot: 'b' },
      { kind: 'replace', slot: 'c', clip: 'h' },
      { kind: 'remove', slot: 'd' },
      {
        kind: 'copy',
        title,
        shots: [
          { slotId: 'e', chapterTitle: { primary: '天光' } },
          { slotId: 'a', note: { text: '黄昏' } },
        ],
      },
      { kind: 'grade', grade: 'moody-film' },
      { kind: 'music', music: 'shoreline' },
      { kind: 'replace', slot: 'c', clip: 'c' },
      { kind: 'replace', slot: 'a', clip: 'g' },
      { kind: 'remove', slot: 'f' },
      { kind: 'copy', title, shots: [{ slotId: 'a', note: { text: '再会' } }, { slotId: 'e' }] },
    ]
    expect(() => revise(current, catalog, { kind: 'copy', title, shots: [{ slotId: 'x' }] })).toThrow(
      'Invalid copy slot',
    )
    expect(() =>
      revise(current, catalog, { kind: 'copy', title, shots: [{ slotId: 'a' }, { slotId: 'a' }] }),
    ).toThrow('Invalid copy slot')
    const withoutPair = structuredClone(current)
    withoutPair.shots[4]!.layout = 'full'
    delete withoutPair.shots[4]!.companionClipIds
    const downgraded = revise(withoutPair, catalog, { kind: 'remove', slot: 'b' })
    expect(downgraded.shots[0]).toMatchObject({ layout: 'split-2', companionClipIds: ['g'] })
    expect(revise(downgraded, catalog, { kind: 'replace', slot: 'a', clip: 'g' }).shots[0]?.layout).toBe(
      'full',
    )
    for (const [i, change] of changes.entries()) {
      expect(command.safeParse({ type: 'edit', change }).success).toBe(true)
      current = revise(current, catalog, change)
      expect(validatePlan(current, catalog)).toEqual(current)
      if (i === 0) {
        expect(current.shots[0]?.layout).toBe('full')
        expect(JSON.stringify(current)).not.toContain('删除')
      }
      if (i === 2) expect(current.shots.find((s) => s.slotId === 'c')?.layout).toBe('full')
      if (i === 7) expect(current.shots[0]).toMatchObject({ clipId: 'g', note: { text: '黄昏' } })
    }
    expect(current.shots[0]?.note?.text).toBe('再会')
    expect(current.shots.at(-1)?.chapterTitle).toBeUndefined()
    expect((await compileToOpenFilm(catalog, current, { project })).starts).toEqual([0, 2, 4])
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

it('regenerates captions from remaining primary sources after replacement and removal', async () => {
  const project = await mkdtemp(join(tmpdir(), 'unreel-edit-speech-'))
  try {
    const assets = await Promise.all(
      Array.from('abcd', async (id) => {
        const path = join(project, id + '.mov')
        await writeFile(path, id)
        const { size, mtimeMs } = await stat(path)
        return clip(id, {
          path,
          size,
          mtimeMs,
          bestSec: 1,
          transcript: [{ startSec: 0.25, endSec: 1.25, text: 'spoken-' + id }],
        })
      }),
    )
    const catalog = { directory: project, assets }
    const base = EditPlanSchema.parse({
      ...plan,
      captions: true,
      shots: assets
        .slice(0, 3)
        .map(({ id }) => ({ slotId: id, clipId: id, inSec: 0, outSec: 2, alternativeClipIds: ['d'] })),
    })
    async function captions(edit: typeof base) {
      const film = await compileToOpenFilm(catalog, edit, { project })
      return readFile(join(film.root, 'captions.vtt'), 'utf8')
    }
    const first = await captions(base)
    expect(first).toMatch(/00:00:04.250 --> 00:00:05.250[^\n]*\nspoken-c/)
    const replaced = revise(base, catalog, { kind: 'replace', slot: 'b', clip: 'd' })
    const second = await captions(replaced)
    expect(second).not.toContain('spoken-b')
    expect(second).toMatch(/00:00:02.250 --> 00:00:03.250[^\n]*\nspoken-d/)
    const removed = revise(replaced, catalog, { kind: 'remove', slot: 'b' })
    const third = await captions(removed)
    expect(third).not.toMatch(/spoken-[bd]/)
    expect(third).toMatch(/00:00:02.250 --> 00:00:03.250[^\n]*\nspoken-c/)
    expect(third.match(/-->/g)).toHaveLength(2)
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

it('resets playback speed and photo motion when a slot changes media kind', async () => {
  const project = await mkdtemp(join(tmpdir(), 'unreel-photo-edit-'))
  try {
    const { default: sharp } = await import('sharp')
    const photo = join(project, 'photo.jpg')
    await sharp({
      create: { width: 320, height: 320, channels: 3, background: '#ca915d' },
    })
      .jpeg()
      .toFile(photo)
    const assets = await Promise.all(
      ['a', 'b', 'c'].map(async (id) => {
        const path = id === 'c' ? photo : join(project, id + '.mov')
        if (path !== photo) await writeFile(path, id)
        const { size, mtimeMs } = await stat(path)
        return clip(id, {
          kind: id === 'c' ? 'photo' : 'video',
          path,
          size,
          mtimeMs,
          hasAudio: false,
        })
      }),
    )
    const catalog = { directory: project, assets }
    const base = EditPlanSchema.parse({
      ...plan,
      shots: [{ ...plan.shots[0], alternativeClipIds: ['c'], speed: 1.5 }, plan.shots[1]],
    })
    const replaced = revise(base, catalog, {
      kind: 'replace',
      slot: 'a',
      clip: 'c',
    })
    expect(replaced.shots[0]).toMatchObject({
      inSec: 0,
      outSec: 2,
      speed: 1,
      photoMotion: 'zoom-in',
    })
    const compiled = await compileToOpenFilm(catalog, replaced, { project })
    expect(await readFile(join(compiled.root, 'film.html'), 'utf8')).toContain('assets/shot-0.jpg#t=0,')
    const restored = revise(replaced, catalog, {
      kind: 'replace',
      slot: 'a',
      clip: 'a',
    })
    expect(restored.shots[0]?.speed).toBe(1)
    expect(restored.shots[0]?.photoMotion).toBeUndefined()
    expect(validatePlan(restored, catalog)).toEqual(restored)
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})
