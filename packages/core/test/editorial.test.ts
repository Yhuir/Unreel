import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EditPlanSchema, type MediaCatalog } from '../src/contracts.js'
import { assetRoot, cinematicMemories } from '../src/style-pack.js'
import { directEditPlan, validatePlan } from '../src/provider.js'
import { compileToOpenFilm, cutsFor } from '../src/compiler.js'
import { loadState, saveState } from '../src/scanner.js'
import { renderAndVerify } from '../src/pipeline.js'
import { media } from '../src/media.js'
import { assertLook } from '../src/openfilm-adapter.js'
import { clip, catalog, plan } from './fixtures.js'

const root = await mkdtemp(join(tmpdir(), 'unreel-m2-'))
const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
const special = '黄石 A & <B> "C" \'雪\''
const edit = EditPlanSchema.parse({
  ...plan,
  previewHook: true,
  copyMode: 'editorial',
  targetFps: 24,
  title: { templateId: 'minimal-opening', primaryText: special, secondaryText: special },
  shots: ids.slice(0, 5).map((id, i) => ({
    slotId: id,
    clipId: id,
    inSec: 0,
    outSec: 4,
    ...[
      { chapterTitle: { primary: special, secondary: special, number: '1<&"' } },
      { layout: 'split-2', companionClipIds: ['f'] },
      { role: 'hero', note: { text: special, style: 'detail-callout' } },
      { layout: 'split-3', companionClipIds: ['g', 'h'] },
      { note: { text: special, style: 'prose-note' } },
    ][i],
  })),
})
const source: MediaCatalog = { directory: root, assets: [] }
beforeAll(async () => {
  for (const [i, id] of ids.entries()) {
    const path = join(root, id + '.mp4')
    const colors = ['blue', 'red', 'purple', 'red', 'gold', 'lime', 'lime', 'blue']
    await media('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=' + colors[i] + ':s=320x180:r=24:d=4,drawbox=x=0:y=120:w=320:h=30:c=white:t=fill',
      ...(i < 2
        ? ['-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*50*t)+0.1*sin(2*PI*500*t):s=48000:d=4', '-c:a', 'aac']
        : []),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ])
    const { size, mtimeMs } = await stat(path)
    source.assets.push(
      clip(id, {
        path,
        size,
        mtimeMs,
        durationSec: 4,
        hasAudio: i < 2,
        windRatio: 0.45,
        voiceEnergySec: i === 1 ? [[1, 2]] : [[4, 5]],
        mark: 'must_keep',
        fps: 24,
      }),
    )
  }
  for (const a of source.assets.slice(5)) a.mark = 'auto'
}, 30000)
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

it('round trips strict legacy and anchored states, refuses timeline copy and illegal panels', async () => {
  for (const state of [
    { version: 1 as const, catalog, plan },
    { version: 1 as const, catalog: source, plan: edit },
  ]) {
    await saveState(root, state)
    expect(await loadState(root)).toEqual(state)
  }
  expect(() => EditPlanSchema.parse({ ...edit, startSec: 0 })).toThrow()
  for (const patch of [
    { note: { text: 'x', startSec: 1 } },
    { chapterTitle: { primary: 'x', endSec: 1 } },
    { chapterTitle: { primary: 'a'.repeat(29) } },
    { note: { text: 'a'.repeat(37) } },
    { layout: 'full', companionClipIds: ['b'] },
    { layout: 'split-3', companionClipIds: ['b', 'b'] },
    { layout: 'split-2', companionClipIds: ['a'] },
    { layout: 'split-2', companionClipIds: ['missing'] },
    { layout: 'split-3', companionClipIds: ['b'] },
    { layout: 'split-2', companionClipIds: [] },
  ]) {
    expect(() =>
      validatePlan({ ...edit, shots: [{ ...edit.shots[0], ...patch }, ...edit.shots.slice(1)] }, source),
    ).toThrow()
  }
  expect(() =>
    validatePlan(edit, { assets: source.assets.map((a) => (a.id === 'f' ? { ...a, mark: 'exclude' } : a)) }),
  ).toThrow('companion')
  for (const [layout, count, companions] of [
    ['split-2', 3, ['f']],
    ['split-3', 2, ['g', 'h']],
  ] as const)
    expect(() =>
      validatePlan(
        {
          ...edit,
          shots: edit.shots.map((s, i) => (i < count ? { ...s, layout, companionClipIds: companions } : s)),
        },
        source,
      ),
    ).toThrow('Too many ' + layout)
  expect(() =>
    validatePlan({ ...edit, shots: [...edit.shots, { ...edit.shots[0], slotId: 'repeat' }] }, source),
  ).toThrow('Repeated footage')
  const conflicting = structuredClone(edit)
  conflicting.shots[1]!.companionClipIds = ['c']
  expect(() => validatePlan(conflicting, source)).toThrow('Repeated footage in companion')
  expect(() => assertLook({ ok: true, lines: ['! Repeated footage'] })).toThrow('Film check failed')
})

it('derives a stable hook only for long enough bodies, and honors local copy and split settings', async () => {
  const cuts = cutsFor(edit, source)
  expect(cuts.starts).toEqual([6, 10, 14, 18, 22])
  expect(cuts.previewDurationSec).toBe(6)
  expect(new Set(cuts.preview.map((c) => c.asset.id)).size).toBe(4)
  expect(cuts.preview.every((c) => c.end - c.start >= 1.4 && c.end - c.start <= 2)).toBe(true)
  expect(cutsFor({ ...edit, shots: edit.shots.slice(0, 4) }, source).previewDurationSec).toBe(0)
  const minimal = await directEditPlan(source, {
    director: 'local',
    copyMode: 'minimal',
    allowSplits: false,
    previewHook: false,
  })
  expect(minimal.shots.every((s) => !s.note && !s.layout && !s.chapterTitle)).toBe(true)
  const local = await directEditPlan(source, {
    director: 'local',
    copyMode: 'editorial',
    allowSplits: true,
    previewHook: true,
  })
  expect(local.shots.some((s) => s.chapterTitle)).toBe(true)
  expect(local.shots.some((s) => s.note)).toBe(true)
  expect(local.shots.some((s) => s.layout === 'split-2')).toBe(true)
  expect(cutsFor(local, source).previewDurationSec).toBe(6)
})

it('uses even panel coordinates and full LUTs at both aspect ratios and resolutions', async () => {
  for (const aspectRatio of ['16:9', '9:16'] as const)
    for (const resolution of ['1080p', '4k'] as const) {
      const film = await compileToOpenFilm(source, { ...edit, aspectRatio }, { project: root, resolution })
      const html = await readFile(join(film.root, 'film.html'), 'utf8')
      const cells = html.split('\n').filter((line) => line.includes('<video') && line.includes('left:'))
      expect(cells).toHaveLength(5)
      for (const cell of cells) {
        expect(cell).not.toMatch(/%|calc\(/)
        expect(cell).toContain('south-sun.cube')
        const coords = [...cell.matchAll(/(?:left|top|width|height): (\d+)px/g)].map((m) => Number(m[1]))
        expect(coords).toHaveLength(4)
        expect(coords.every((n) => n % 2 === 0)).toBe(true)
        expect(coords[0]! + coords[2]!).toBeLessThan(film.width)
        expect(coords[1]! + coords[3]!).toBeLessThan(film.height)
      }
      expect(film.files).toContain(source.assets[7]!.path)
    }
})

it('renders a legal hook, escaped cards, distinct colored panels and filters only windy speech', async () => {
  const film = await compileToOpenFilm(source, edit, { project: root })
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  expect(film.starts).toEqual([6, 10, 14, 18, 22])
  expect(film.previewDurationSec).toBe(6)
  expect(html).toMatch(/id="a4"[^>]*volume="0.06"/)
  expect(html).toMatch(/id="a5"[^>]*clean-a5.wav[^>]*"enhance":0.4/)
  expect(html).not.toMatch(/denoise|equalizer|clean-a4.wav/)
  const amplitude = async (path: string, hz: number) => {
    const { data } = await media('ffmpeg', [
      '-v',
      'error',
      '-i',
      path,
      '-vn',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-f',
      'f32le',
      '-',
    ])
    let sin = 0,
      cos = 0
    for (let i = 4800; i < 48000; i++) {
      const x = (2 * Math.PI * hz * i) / 48000
      sin += data.readFloatLE(4 * i) * Math.sin(x)
      cos += data.readFloatLE(4 * i) * Math.cos(x)
    }
    return Math.hypot(sin, cos)
  }
  const gain = async (hz: number) =>
    (await amplitude(join(film.root, 'assets', 'clean-a5.wav'), hz)) /
    (await amplitude(source.assets[1]!.path, hz))
  const low = await gain(50),
    voice = await gain(500)
  console.log('wind filter amplitude ratios', low, voice)
  expect(low).toBeLessThan(0.22)
  expect(voice).toBeGreaterThan(0.95)
  const cards = [...html.matchAll(/<iframe id="([^"]+)" src="[^"]+#t=0,([\d.]+)" at="([\d.]+)"/g)]
  expect(cards).toHaveLength(5)
  for (const [, id, length, start] of cards) {
    const page = await readFile(join(film.root, id + '.html'), 'utf8')
    expect(page).toContain('黄石 A &amp; &lt;B&gt; &quot;C&quot; &#39;雪&#39;')
    expect(page).toContain("default-src 'none'; style-src 'unsafe-inline'\"")
    expect(page).not.toMatch(/https?:|\{\{/)
    const slot = (
      { title: 4.5, 'chapter-0': 6, 'note-2': 14, 'note-4': 22, ending: 22 } as Record<string, number>
    )[id!]!
    expect(Number(start)).toBeGreaterThanOrEqual(slot)
    expect(Number(start) + Number(length)).toBeLessThanOrEqual(slot + (id === 'title' ? 1.5 : 4) + 1e-6)
  }
  const out = join(root, 'editorial.mp4')
  expect(await renderAndVerify(film, { out })).toMatchObject({
    blackFrames: 0,
    lookPassed: true,
    frames: 624,
  })
  for (const [at, colors] of [
    [12, [0, 1]],
    [20, [0, 1, 2]],
  ] as const) {
    const { data } = await media('ffmpeg', [
      '-v',
      'error',
      '-ss',
      String(at),
      '-i',
      out,
      '-frames:v',
      '1',
      '-vf',
      'scale=96:54',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-',
    ])
    for (const [i, color] of colors.entries()) {
      const atPixel = 3 * (96 * 26 + Math.floor(((i + 0.5) * 96) / colors.length))
      const rgb = [...data.subarray(atPixel, atPixel + 3)]
      expect(rgb[color]!).toBeGreaterThan(100)
      expect(rgb[color]!).toBeGreaterThan(Math.max(...rgb.filter((_, k) => k !== color)) + 50)
    }
  }
})

it('redistributes preview frames when the final highlight has reached the 1.4 second floor', () => {
  const lengths = [4, 4, 4, 4, 4, 1.42]
  const assets = lengths.map((_, i) => clip(ids[i]!, { sharpness: [1, 0.9, 0.8, 0.2, 0.1, 0.7][i] }))
  const uneven = EditPlanSchema.parse({
    ...plan,
    previewHook: true,
    shots: assets.map(({ id }, i) => ({ slotId: id, clipId: id, inSec: 0, outSec: lengths[i] })),
  })
  const cuts = cutsFor(uneven, { directory: root, assets })
  expect(cuts.preview.map((c) => c.asset.id)).toEqual(['a', 'b', 'c', 'f'])
  expect(cuts.previewDurationSec).toBe(6)
  expect(cuts.starts).toEqual([6, 10, 14, 18, 22, 26])
  for (const at of cuts.starts) expect((at * 30) % 20).toBe(0)
  expect(cuts.preview.map((c) => Math.round((c.end - c.start) * 30))).toEqual([46, 46, 46, 42])
})

it('discards disabled model fields before strict validation but still rejects enabled and unknown fields', async () => {
  const thumbnail = join(root, 'thumb.jpg')
  await writeFile(thumbnail, Buffer.from([255, 216, 255, 217]))
  const input = { directory: root, assets: catalog.assets.map((a) => ({ ...a, thumbnail })) }
  const options = {
    env: { OPENAI_API_KEY: 'test', OPENAI_BASE_URL: 'http://127.0.0.1:8888' },
    copyMode: 'minimal' as const,
    allowSplits: false,
    previewHook: false,
  }
  const bad = {
    ...plan,
    previewHook: true,
    copyMode: 'editorial',
    shots: plan.shots.map((s) => ({
      ...s,
      layout: 'split-2',
      companionClipIds: ['missing'],
      chapterTitle: { primary: '' },
      note: { text: '' },
    })),
  }
  const reply = (value: unknown) =>
    Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] })
  const fetch = vi.spyOn(globalThis, 'fetch')
  try {
    fetch.mockResolvedValueOnce(reply(bad))
    expect(await directEditPlan(input, options)).toEqual({ ...plan, previewHook: false, copyMode: 'minimal' })
    fetch.mockResolvedValueOnce(reply(bad))
    await expect(directEditPlan(input, { ...options, allowSplits: true })).rejects.toThrow('companion')
    fetch.mockResolvedValueOnce(reply({ ...bad, startSec: 1 }))
    await expect(directEditPlan(input, options)).rejects.toThrow('startSec')
    fetch.mockResolvedValueOnce(Response.json({ plan: bad, credits: 4 }))
    expect(
      await directEditPlan(input, {
        ...options,
        director: 'cloud',
        cloud: { url: 'http://127.0.0.1:8888', token: 'test', idempotencyKey: 'm2' },
      }),
    ).toEqual({ ...plan, previewHook: false, copyMode: 'minimal' })
  } finally {
    fetch.mockRestore()
  }
})

it('preserves an explicit date stamp during a preview and removes whitespace from empty decorations', async () => {
  const dated = structuredClone(edit)
  dated.title = { templateId: 'date-stamp', primaryText: ' 2026 ', secondaryText: '  ' }
  dated.shots[0]!.chapterTitle = { primary: ' 初见 ', number: '  ', secondary: '　' }
  const parsed = EditPlanSchema.parse(dated)
  expect(parsed.title?.secondaryText).toBe('')
  expect(parsed.shots[0]?.chapterTitle).toEqual({ primary: '初见', number: '', secondary: '' })
  const film = await compileToOpenFilm(source, dated, { project: root })
  expect(film.previewDurationSec).toBe(6)
  const template = await readFile(join(assetRoot, 'date-stamp.html'), 'utf8')
  expect(await readFile(join(film.root, 'title.html'), 'utf8')).toBe(
    template.replace('{{PRIMARY}}', '2026').replace('{{SECONDARY}}', ''),
  )
  expect(await readFile(join(film.root, 'chapter-0.html'), 'utf8')).toContain('<b></b><h1>初见</h1><p></p>')
})

it('caps panel fragments at source duration within rounding tolerance', async () => {
  const short = {
    ...source,
    assets: source.assets.map((a) => (a.id === 'f' ? { ...a, durationSec: 3.9999995 } : a)),
  }
  const film = await compileToOpenFilm(short, edit, { project: root })
  expect(await readFile(join(film.root, 'film.html'), 'utf8')).toContain('shot-1-panel-1.mp4#t=0,3.9999995')
})
it('prioritizes Latin serif fonts before local Chinese fallbacks in every template', async () => {
  for (const name of cinematicMemories.templates) {
    expect(await readFile(join(assetRoot, name + '.html'), 'utf8')).toContain(
      "--serif: Georgia, 'Times New Roman', 'Songti SC', 'STSong', 'Noto Serif CJK SC', 'NSimSun', 'SimSun', 'PingFang SC', 'Microsoft YaHei', serif;",
    )
  }
})
