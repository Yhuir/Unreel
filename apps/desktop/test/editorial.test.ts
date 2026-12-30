import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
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
