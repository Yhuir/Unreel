import { it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyzeMusic, compileToOpenFilm, validatePlan, withMusic } from '@unreel/core'
import { MessageChannel } from 'node:worker_threads'
import { once } from 'node:events'
import { controller } from '../src/worker/controller'
import { command, type WorkerRequest } from '../src/shared/contracts'
import { revise } from '../src/worker/edits'
import { clip, plan } from '../../../packages/core/test/fixtures'

it('cancels via port, waits for cleanup, then accepts another job', async () => {
  const { port1, port2 } = new MessageChannel()
  let cleanup = false
  const receive = controller(
    async (job, _cache, signal) => {
      if (job.type === 'size') return { type: 'size', bytes: 12 }
      port2.postMessage('started')
      await once(signal, 'abort')
      cleanup = true
      signal.throwIfAborted()
      throw new Error('expected to abort')
    },
    (message) => port2.postMessage(message),
  )
  port2.on('message', receive)
  const send = (request: WorkerRequest) => port1.postMessage(request)
  try {
    send({ type: 'run', cache: 'tmp', job: { type: 'scan', sources: ['a'] } })
    expect(await once(port1, 'message')).toEqual(['started'])
    send({ type: 'cancel' })
    expect(await once(port1, 'message')).toEqual([{ type: 'result', reply: { type: 'cancelled' } }])
    expect(cleanup).toBe(true)
    send({ type: 'run', cache: 'tmp', job: { type: 'size' } })
    expect(await once(port1, 'message')).toEqual([{ type: 'result', reply: { type: 'size', bytes: 12 } }])
  } finally {
    port1.close()
    port2.close()
  }
})
it('rejects path injection, malformed marks, unsafe endpoints and oversized titles', () => {
  for (const value of [
    { type: 'pick', paths: ['/'] },
    { type: 'export', resolution: '4k', out: '/etc/a.mp4' },
    { type: 'mark', id: 'a', mark: 'locked' },
    {
      type: 'save',
      value: { director: 'local', cloud: '', protocol: 'openai', base: 'http://insecure.example' },
    },
    {
      type: 'edit',
      change: { kind: 'title', title: { templateId: 'ending-card', primaryText: '字'.repeat(29) } },
    },
  ])
    expect(command.safeParse(value).success).toBe(false)
})
it('never relays raw engine errors or keys', async () => {
  const messages: unknown[] = []
  await controller(
    async () => {
      throw new Error('engine token: private-value')
    },
    (m) => messages.push(m),
  )({ type: 'run', cache: '', job: { type: 'size' } })
  expect(messages).toMatchObject([{ type: 'result', reply: { type: 'error' } }])
  expect(JSON.stringify(messages)).not.toContain('private-value')
})
const catalog = { directory: '/', assets: ['a', 'b', 'c', 'd'].map((id) => clip(id)) }
const three = {
  ...plan,
  shots: [...plan.shots, { ...plan.shots[0]!, slotId: 'c', clipId: 'c', alternativeClipIds: ['d'] }],
}
it('swaps only valid alternatives, recenters the trim and preserves the prior plan', () => {
  const next = revise(three, catalog, { kind: 'replace', slot: 'c', clip: 'd' })
  expect(next.shots[2]).toMatchObject({ clipId: 'd', inSec: 2, outSec: 4, alternativeClipIds: ['c'] })
  expect(three.shots[2]!.clipId).toBe('c')
  expect(() => revise(three, catalog, { kind: 'replace', slot: 'c', clip: 'b' })).toThrow()
})
it('protects locks, the two-shot floor and validates titles', () => {
  expect(revise(three, catalog, { kind: 'remove', slot: 'c' })).toEqual(plan)
  expect(() => revise(plan, catalog, { kind: 'remove', slot: 'a' })).toThrow()
  const locked = {
    ...catalog,
    assets: [...catalog.assets.slice(0, 2), clip('c', { mark: 'must_keep' }), clip('d')],
  }
  expect(() => revise(three, locked, { kind: 'remove', slot: 'c' })).toThrow()
  expect(() => revise(three, locked, { kind: 'replace', slot: 'c', clip: 'd' })).toThrow()
  const title = { templateId: 'date-stamp' as const, primaryText: '海风', secondaryText: '2003' }
  const next = revise(plan, catalog, { kind: 'title', title })
  expect(next.title).toEqual(title)
  expect(revise(next, catalog, { kind: 'title', title: null }).title).toBeUndefined()
  expect(() =>
    revise(plan, catalog, { kind: 'title', title: { ...title, primaryText: '字'.repeat(29) } }),
  ).toThrow()
})

it('removes deleted and newly opening anchors and clears chapter cues on score replacement', () => {
  const edit = {
    ...three,
    shots: three.shots.map((s) => ({ ...s, outSec: 3 })),
    musicCues: [
      { slotId: 'b', trackId: 'shoreline' },
      { slotId: 'c', trackId: 'gondola' },
    ],
  }
  for (const slot of ['a', 'b'])
    expect(revise(edit, catalog, { kind: 'remove', slot }).musicCues).toEqual([edit.musicCues[1]])
  expect(revise(edit, catalog, { kind: 'music', music: 'coexistenz' }).musicCues).toBeUndefined()
  expect(edit.musicCues).toHaveLength(2)
})

async function compileCatalog(directory: string) {
  const assets = await Promise.all(
    ['a', 'b', 'c', 'd'].map(async (id) => {
      const path = join(directory, id + '.mp4')
      await writeFile(path, id)
      const { size, mtimeMs } = await stat(path)
      return clip(id, { path, size, mtimeMs, hasAudio: false })
    }),
  )
  return { directory, assets }
}

it('keeps usable cues and drops short chapters when successive tail shots are deleted', async () => {
  const project = await mkdtemp(join(tmpdir(), 'unreel-tail-'))
  try {
    const local = await compileCatalog(project)
    const cue = { slotId: 'b', trackId: 'shoreline' }
    const initial = validatePlan(
      {
        ...plan,
        shots: local.assets.map(({ id }, i) => ({
          ...plan.shots[0]!,
          slotId: id,
          clipId: id,
          outSec: i === 0 ? 3 : 1.5,
        })),
        musicCues: [cue],
      },
      local,
    )
    const first = revise(initial, local, { kind: 'remove', slot: 'd' })
    expect(first.musicCues).toEqual([cue])
    expect((await compileToOpenFilm(local, first, { project })).starts).toHaveLength(3)
    const second = revise(first, local, { kind: 'remove', slot: 'c' })
    expect(second.musicCues).toBeUndefined()
    expect((await compileToOpenFilm(local, second, { project })).starts).toHaveLength(2)
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

it('asks for reimport when a local track was deleted before compilation', async () => {
  const project = await mkdtemp(join(tmpdir(), 'unreel-import-'))
  try {
    const path = join(project, 'private.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=6', path])
    const track = await analyzeMusic(path)
    const local = withMusic(await compileCatalog(project), track)
    const edit = revise(plan, local, { kind: 'music', music: track.id })
    await rm(path)
    const messages: unknown[] = []
    await controller(
      async () => {
        await compileToOpenFilm(local, edit, { project })
        return { type: 'ok' }
      },
      (m) => messages.push(m),
    )({
      type: 'run',
      cache: project,
      job: { type: 'export', resolution: '1080p', out: join(project, 'film.mp4') },
    })
    expect(messages).toEqual([
      { type: 'result', reply: { type: 'error', message: '配乐文件已变更，请重新导入。' } },
    ])
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})
