import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { bind } from '../src/main/ipc'
import { MediaAccess } from '../src/main/media-protocol'
import type { Reply } from '../src/shared/contracts'

const electron = vi.hoisted(() => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  safeStorage: { isAsyncEncryptionAvailable: async () => true },
  utilityProcess: { fork: vi.fn() },
  shell: {},
  dialog: {},
}))
vi.mock('electron', () => electron)
function setup() {
  const worker = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() })
  electron.utilityProcess.fork.mockReturnValue(worker)
  const sender = { mainFrame: {}, send: vi.fn() }
  let destroyed = false
  const win = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => destroyed,
    close: vi.fn(() => {
      destroyed = true
      win.emit('closed')
    }),
  })
  const quit = vi.fn()
  const media = new MediaAccess(tmpdir())
  bind(win as unknown as BrowserWindow, tmpdir(), join(tmpdir(), 'unreel-no-such-settings.json'), media, quit)
  const handler = electron.ipcMain.handle.mock.lastCall![1] as (
    event: object,
    request: unknown,
  ) => Promise<Reply>
  const call = (request: unknown) => handler({ sender, senderFrame: sender.mainFrame }, request)
  const finish = (reply: Reply) => worker.emit('message', { type: 'result', reply })
  return { win, quit, worker, call, finish, sender, media }
}
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})
it('allows settings and reveal during a write and distinguishes empty drops', async () => {
  const { call, finish } = setup()
  const mark = call({ type: 'mark', id: 'a', mark: 'must_keep' })
  expect((await call({ type: 'settings' })).type).toBe('settings')
  expect(await call({ type: 'reveal' })).toEqual({ type: 'ok' })
  expect(await call({ type: 'drop', paths: [] })).toMatchObject({
    type: 'error',
    message: expect.stringContaining('本地'),
  })
  finish({ type: 'ok' })
  await expect(mark).resolves.toEqual({ type: 'ok' })
})
it.each([false, true])('resumes deferred close once, including stalled cancellations (%s)', async (stall) => {
  vi.useFakeTimers()
  const { win, worker, quit, call, finish } = setup()
  const mark = call({ type: 'mark', id: 'a', mark: 'must_keep' })
  const event = { preventDefault: vi.fn() }
  win.emit('close', event)
  win.emit('close', event)
  expect(event.preventDefault).toHaveBeenCalledTimes(2)
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'cancel' })
  vi.advanceTimersByTime(4999)
  expect(win.close).not.toHaveBeenCalled()
  if (stall) vi.advanceTimersByTime(1)
  else finish({ type: 'cancelled' })
  await expect(mark).resolves.toEqual({ type: 'cancelled' })
  vi.advanceTimersByTime(5001)
  expect(quit).toHaveBeenCalledTimes(1)
  expect(win.close).toHaveBeenCalledTimes(1)
  expect(worker.kill).toHaveBeenCalledTimes(1)
})
it('notifies an idle window after an unexpected exit and revokes media', async () => {
  const { call, worker, finish, sender, media } = setup()
  const clear = vi.spyOn(media, 'clear')
  const pending = call({ type: 'size' })
  finish({ type: 'size', bytes: 0 })
  await pending
  worker.emit('exit', 1)
  expect(clear).toHaveBeenCalledOnce()
  expect(sender.send).toHaveBeenCalledWith('update', {
    type: 'reset',
    message: expect.stringContaining('重新导入'),
  })
})
it('cancels a failed media grant without forwarding a broken view', async () => {
  const { worker, call, finish, sender } = setup()
  const pending = call({ type: 'drop', paths: ['/videos'] })
  worker.emit('message', { type: 'grant', url: 'forbidden', file: '/private/secret' })
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'cancel' })
  finish({ type: 'ok' })
  expect(await pending).toMatchObject({ type: 'error', message: expect.stringContaining('授权') })
  expect(sender.send).toHaveBeenCalledOnce()
})
