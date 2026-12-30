import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EditPlanSchema } from '../src/contracts.js'
import { directEditPlan, validatePlan, selectDirector } from '../src/provider.js'
import { cutsFor } from '../src/compiler.js'
import { detectTransfer } from '../src/scanner.js'
import { assetRoot, cinematicMemories } from '../src/style-pack.js'
import { catalog, clip, plan } from './fixtures.js'

describe('plan and local director', () => {
  it('uses minimal model fields and rejects mixing controls', () => {
    expect(plan.shots[0]).toMatchObject({ speed: 1, alternativeClipIds: [] })
    expect(() =>
      EditPlanSchema.parse({ ...plan, shots: [{ ...plan.shots[0], ambientVolume: 1 }, plan.shots[1]] }),
    ).toThrow()
  })
  it('requires explicit offline choice and prioritizes the configured provider', () => {
    expect(() => selectDirector({})).toThrow('--director local')
    expect(selectDirector({ ANTIGRAVITY_API_KEY: 'a', GEMINI_API_KEY: 'g', OPENAI_API_KEY: 'o' })).toBe(
      'antigravity',
    )
  })
  it('detects HLG, PQ, Log and SDR', () => {
    expect(['arib-std-b67', 'smpte2084', 'log100', 'bt709'].map((x) => detectTransfer(x))).toEqual([
      'HLG',
      'PQ',
      'Log',
      'SDR',
    ])
  })
  it('rejects excluded clips, unknown alternates, repeated takes, invalid speed, trims, and omitted mandatory material', () => {
    for (const shot of [
      { clipId: 'c' },
      { alternativeClipIds: ['c'] },
      { clipId: 'a' },
      { speed: 0.5 },
      { outSec: 6.1 },
      { inSec: 2 },
      { slotId: 'a' },
    ]) {
      expect(() =>
        validatePlan({ ...plan, shots: [plan.shots[0], { ...plan.shots[1], ...shot }] }, catalog),
      ).toThrow()
    }
    expect(() =>
      validatePlan(
        { ...plan, shots: [{ ...plan.shots[0], clipId: 'b', inSec: 3, outSec: 5 }, plan.shots[1]] },
        catalog,
      ),
    ).toThrow('must_keep')
  })
  it('keeps mandatory clips, rejects duplicates, selects eligible slow motion and stays deterministic', async () => {
    const input = {
      ...catalog,
      assets: [
        clip('a', { mark: 'must_keep', sharpness: 0 }),
        clip('b', { fps: 50 }),
        clip('d', { fps: 30 }),
        clip('c', { mark: 'exclude' }),
      ],
    }
    const direct = () => directEditPlan(input, { director: 'local', durationSec: 8 })
    const result = await direct()
    expect(await direct()).toEqual(result)
    expect(result.shots.map((s) => s.clipId)).toEqual(['a', 'b'])
    expect(result.shots.map((s) => s.speed)).toEqual([1, 0.5])
    const cuts = cutsFor(result, input)
    expect(cuts[0]!.end).toBe(cuts[1]!.start)
    expect(
      Math.min(...cinematicMemories.tracks[0]!.beatsSec.map((b) => Math.abs(b - cuts[0]!.end))),
    ).toBeLessThanOrEqual(0.04)
  })
  it('shortens insufficient footage instead of repeating', async () => {
    await expect(
      directEditPlan(
        { ...catalog, assets: [clip('a'), clip('a2', { fingerprint: clip('a').fingerprint })] },
        { director: 'local' },
      ),
    ).rejects.toThrow('distinct')
  })
  it('ships natural 33-point cubes and controlled seekable pages', async () => {
    for (const grade of cinematicMemories.grades) {
      const rows = (await readFile(join(assetRoot, grade + '.cube'), 'utf8')).trim().split(/\r?\n/)
      expect(rows[1]).toBe('LUT_3D_SIZE 33')
      expect(rows.slice(4)).toHaveLength(33 ** 3)
      const mid = rows[4 + 16 * (33 ** 2 + 33 + 1)]!.split(' ').map(Number)
      expect(Math.max(...mid) - Math.min(...mid)).toBeLessThan(0.04)
    }
    for (const template of cinematicMemories.templates) {
      const html = await readFile(join(assetRoot, template + '.html'), 'utf8')
      expect(html).toContain('window.film')
      expect(html).not.toMatch(/backdrop-filter|https?:|requestAnimationFrame/)
    }
  })
})

it('applies a complete title card or removes the default date on request', async () => {
  const titleCard = { templateId: 'ending-card' as const, primaryText: '旅行', secondaryText: '夏日' }
  expect((await directEditPlan(catalog, { director: 'local', titleCard })).title).toEqual(titleCard)
  expect((await directEditPlan(catalog, { director: 'local', titleCard: null })).title).toBeUndefined()
})
