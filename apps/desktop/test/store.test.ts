import { afterEach, expect, it, vi } from 'vitest'
import { plan } from '../../../packages/core/test/fixtures'
import type { Bridge, Reply } from '../src/shared/contracts'
import { perform, receive, send, update, useProject } from '../src/renderer/store'

const film = { plan, starts: [0, 2], url: 'unreel-media://local/preview' }
const library = {
  name: 'travel',
  skipped: 0,
  clips: ['a', 'b', 'c'].map((id) => ({
    id,
    kind: 'video' as const,
    name: id,
    poster: id,
    mark: 'auto' as const,
    duration: 2,
    capturedAt: '2026-01-01T00:00:00.000Z',
  })),
}
function setup() {
  const first = Promise.withResolvers<Reply>()
  const call = vi.fn<Bridge['send']>().mockResolvedValue({ type: 'ok' }).mockReturnValueOnce(first.promise)
  vi.stubGlobal('window', { unreel: { send: call } })
  update({ page: 1, library, film, exported: true, pending: [] }, true)
  return { first, call }
}
afterEach(() => vi.unstubAllGlobals())
it('serializes marks with cache stats, bypasses the queue for settings and never leaves a blank screen', async () => {
  const { first, call } = setup()
  const a = perform({ type: 'mark', id: 'a', mark: 'must_keep' })
  const b = perform({ type: 'mark', id: 'b', mark: 'exclude' })
  const usage = send({ type: 'size' })
  await Promise.resolve()
  await send({ type: 'settings' })
  expect(call.mock.calls.map(([r]) => r.type)).toEqual(['mark', 'settings'])
  update({ page: 3 })
  first.resolve({ type: 'ok' })
  await Promise.all([a, b, usage])
  expect(call.mock.calls.map(([r]) => r.type)).toEqual(['mark', 'settings', 'mark', 'size'])
  expect(useProject.getState()).toMatchObject({ page: 1, film: undefined, exported: false })
  expect(useProject.getState().library.clips.map((c) => c.mark)).toEqual(['must_keep', 'exclude', 'auto'])
})
it('exports after a pending storyboard lock and preserves the active film', async () => {
  const { first, call } = setup()
  update({ page: 3, exported: false })
  const lock = perform({ type: 'mark', id: 'a', mark: 'must_keep' })
  const output = perform({ type: 'export', resolution: '1080p' })
  await Promise.resolve()
  expect(call).toHaveBeenCalledTimes(1)
  first.resolve({ type: 'ok' })
  await Promise.all([lock, output])
  expect(call.mock.calls.map(([r]) => r.type)).toEqual(['mark', 'export'])
  expect(useProject.getState()).toMatchObject({ page: 3, film, exported: true })
})
it('drops stale responses and queued actions when the engine exits', async () => {
  const { first, call } = setup()
  const a = perform({ type: 'mark', id: 'a', mark: 'must_keep' })
  const b = perform({ type: 'mark', id: 'b', mark: 'exclude' })
  await Promise.resolve()
  receive({ type: 'reset', message: '重新导入' })
  first.resolve({ type: 'ok' })
  await Promise.all([a, b])
  expect(call).toHaveBeenCalledTimes(1)
  expect(useProject.getState().film).toBeUndefined()
  expect(useProject.getState()).toMatchObject({ page: 1, library: { clips: [] }, error: '重新导入' })
})

it('merges the selected local song once, even on reimport', async () => {
  const { first, call } = setup()
  const reply = { type: 'music', track: { id: 'local-demo', title: 'demo', bpm: 96 } } as const
  first.resolve(reply)
  expect(await perform({ type: 'importMusic' })).toEqual(reply)
  call.mockResolvedValueOnce(reply)
  await perform({ type: 'importMusic' })
  expect(useProject.getState().library.tracks).toEqual([reply.track])
})
