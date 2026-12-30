import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  CoverSpecSchema,
  loadState,
  renderCover,
  renderAndVerify,
  compileToOpenFilm,
  cutsFor,
  runPipeline,
  scanDirectory,
} from '@unreel/core'
import { catalog, plan } from '../../../packages/core/test/fixtures'
import type { Job, WorkerMessage } from '../src/shared/contracts'

vi.mock('@unreel/core', async (original) => ({
  ...(await original<typeof import('@unreel/core')>()),
  renderCover: vi.fn(),
  renderAndVerify: vi.fn(),
  compileToOpenFilm: vi.fn(),
  cutsFor: vi.fn(() =>
    Object.assign([{ start: 6 }, { start: 8 }], { starts: [6, 8], previewDurationSec: 6 }),
  ),
  runPipeline: vi.fn(),
  scanDirectory: vi.fn(),
}))
it('uses the pipeline rescan in the returned cuts and the next edit', async () => {
  const cache = await realpath(await mkdtemp(join(tmpdir(), 'engine-cache-')))
  const source = await mkdtemp(join(tmpdir(), 'engine-source-'))
  const updated = {
    ...catalog,
    assets: catalog.assets.map((a) => ({ ...a, size: a.size + 10, mtimeMs: 99 })),
  }
  vi.mocked(scanDirectory).mockResolvedValue(catalog)
  vi.mocked(runPipeline).mockResolvedValue({
    catalog: updated,
    plan,
    film: { root: cache, hasCaptions: false },
  } as Awaited<ReturnType<typeof runPipeline>>)
  vi.mocked(compileToOpenFilm).mockRejectedValue(new Error('stop before rendering'))
  const messages: WorkerMessage[] = []
  const port = Object.assign(new EventEmitter(), {
    postMessage: (message: WorkerMessage) => {
      messages.push(message)
      if (message.type === 'result') port.emit('done', message.reply)
    },
  })
  async function run(job: Job) {
    const result = once(port, 'done')
    port.emit('message', { data: { type: 'run', job, cache } })
    return (await result)[0] as unknown
  }
  const parent = Object.getOwnPropertyDescriptor(process, 'parentPort')
  Object.defineProperty(process, 'parentPort', { value: port, configurable: true })
  try {
    await import('../src/worker/engine-worker')
    expect(await run({ type: 'scan', sources: [source] })).toMatchObject({ type: 'library' })
    expect(
      await run({
        type: 'generate',
        director: 'local',
        env: {},
        options: {
          captions: false,
          durationSec: 50,
          gradeId: 'south-sun',
          musicTrackId: 'postcards',
          titleCard: null,
        },
      }),
    ).toMatchObject({ type: 'film', film: { starts: [6, 8], previewDurationSec: 6, hasCaptions: false } })
    expect(vi.mocked(runPipeline).mock.lastCall?.[1]).toMatchObject({
      captions: false,
      modelDir: join(cache, '..', 'models'),
    })
    expect(vi.mocked(cutsFor).mock.lastCall?.[1]).toBe(updated)
    const spec = CoverSpecSchema.parse({
      frames: ['a', 'b', 'a'].map((clipId, i) => ({ clipId, atSec: i })),
      layout: 'editorial-center',
      title: '桂林',
    })
    messages.length = 0
    expect(await run({ type: 'coverPreview', spec })).toMatchObject({
      type: 'cover',
      spec,
      url: expect.stringMatching(/^unreel-media:/),
    })
    expect(messages.map((e) => e.type)).toEqual(['grant', 'result'])
    expect(await run({ type: 'coverExport', out: join(source, 'cover.jpg'), spec })).toEqual({ type: 'ok' })
    expect(await run({ type: 'coverExport', out: join(cache, 'forbidden.jpg'), spec })).toMatchObject({
      type: 'error',
    })
    expect(renderCover).toHaveBeenCalledTimes(2)
    expect(compileToOpenFilm).not.toHaveBeenCalled()
    expect(renderAndVerify).not.toHaveBeenCalled()
    expect(runPipeline).toHaveBeenCalledTimes(1)
    expect(await run({ type: 'edit', change: { kind: 'title', title: null } })).toMatchObject({
      type: 'error',
    })
    expect(vi.mocked(compileToOpenFilm).mock.lastCall?.[0]).toBe(updated)
    const project = vi.mocked(runPipeline).mock.lastCall![1]!.project!
    expect(await loadState(project)).toMatchObject({ cover: spec, output: expect.stringMatching(/\.mp4$/) })
    const build = await mkdtemp(join(cache, 'film-'))
    vi.mocked(compileToOpenFilm).mockResolvedValueOnce({
      root: build,
      files: [],
      width: 1920,
      height: 1080,
      frames: 120,
      fps: 30,
      starts: [0, 2],
      previewDurationSec: 0,
      hasCaptions: false,
    })
    const copy = {
      kind: 'copy' as const,
      title: null,
      shots: [
        { slotId: 'a', chapterTitle: { primary: '初见' } },
        { slotId: 'b', note: { text: '傍晚' } },
      ],
    }
    const before = vi.mocked(compileToOpenFilm).mock.calls.length
    expect(await run({ type: 'edit', change: copy })).toMatchObject({
      type: 'film',
      film: { hasCaptions: false, plan: { shots: copy.shots } },
    })
    expect(compileToOpenFilm).toHaveBeenCalledTimes(before + 1)
    expect(renderAndVerify).toHaveBeenCalledTimes(1)
    expect(await run({ type: 'mark', id: 'b', mark: 'exclude' })).toEqual({ type: 'ok' })
    const saved = await loadState(project)
    expect(saved?.catalog.assets[1]?.mark).toBe('exclude')
    expect(saved?.plan).toBeUndefined()
    expect(saved?.cover).toBeUndefined()
    expect(saved?.output).toBeUndefined()
    expect(await run({ type: 'coverPreview' })).toMatchObject({ type: 'error' })
    expect(renderCover).toHaveBeenCalledTimes(2)
  } finally {
    if (parent) Object.defineProperty(process, 'parentPort', parent)
    else Reflect.deleteProperty(process, 'parentPort')
    await rm(cache, { recursive: true, force: true })
    await rm(source, { recursive: true, force: true })
  }
})
