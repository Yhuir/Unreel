import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { CoverSpecSchema } from '@unreel/core'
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
  dialog: { showOpenDialog: vi.fn() },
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
  const media = new MediaAccess(realpathSync.native(tmpdir()))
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
it('replaces and releases only the cover capability and refuses renderer-provided paths', async () => {
  const { call, worker, finish, media } = setup()
  const spec = CoverSpecSchema.parse({
    frames: ['a', 'b', 'c'].map((clipId) => ({ clipId, atSec: 1 })),
    title: 'Travel',
    layout: 'editorial-center',
  })
  const project = join(realpathSync.native(tmpdir()), randomBytes(32).toString('hex'))
  await mkdir(project)
  const get = (url: string) => media.handle(new Request(url))
  async function preview() {
    const file = join(project, randomUUID() + '.jpg')
    await writeFile(file, 'preview')
    const url = 'unreel-media://local/' + randomUUID()
    const pending = call({ type: 'coverPreview', spec })
    worker.emit('message', { type: 'grant', url, file })
    finish({ type: 'cover', url, spec })
    expect(await pending).toMatchObject({ type: 'cover', url })
    return { url, file }
  }
  try {
    const first = await preview()
    const second = await preview()
    expect((await get(first.url)).status).toBe(403)
    await vi.waitFor(async () => {
      await expect(readFile(first.file)).rejects.toMatchObject({ code: 'ENOENT' })
    })
    const response = await get(second.url)
    expect(response.headers.get('Content-Type')).toBe('image/jpeg')
    expect(await response.text()).toBe('preview')
    expect(await call({ type: 'coverExport', out: second.file, spec })).toMatchObject({ type: 'error' })
    expect(await call({ type: 'coverClose' })).toEqual({ type: 'ok' })
    expect((await get(second.url)).status).toBe(403)
    await expect(readFile(second.file)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

it('accepts only a native picker result for local music and keeps cancellation inert', async () => {
  const { call, worker, finish } = setup()
  expect(await call({ type: 'importMusic', file: '/fake.wav' })).toMatchObject({ type: 'error' })
  expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled()
  electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
  expect(await call({ type: 'importMusic' })).toEqual({ type: 'cancelled' })
  expect(worker.postMessage).not.toHaveBeenCalled()
  electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/picked.mp3'] })
  const result = call({ type: 'importMusic' })
  await vi.waitFor(() =>
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ job: { type: 'importMusic', file: '/picked.mp3' } }),
    ),
  )
  const reply = { type: 'music', track: { id: 'local-file', title: 'picked', bpm: 92 } } as const
  finish(reply)
  expect(await result).toEqual(reply)
})

it('keeps the folder picker separate from multi-select photo and video import', async () => {
  const { call, worker, finish } = setup()
  electron.dialog.showOpenDialog.mockResolvedValueOnce({
    canceled: true,
    filePaths: [],
  })
  await expect(call({ type: 'pick' })).resolves.toEqual({ type: 'cancelled' })
  expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith(expect.anything(), {
    properties: ['openDirectory'],
  })
  expect(worker.postMessage).not.toHaveBeenCalled()
  const paths = ['/picked.mov', '/picked.heic', '/picked.png']
  electron.dialog.showOpenDialog.mockResolvedValueOnce({
    canceled: false,
    filePaths: paths,
  })
  const result = call({ type: 'pick', mode: 'files' })
  await vi.waitFor(() =>
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ job: { type: 'scan', sources: paths } }),
    ),
  )
  expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith(expect.anything(), {
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: '照片与视频',
        extensions: expect.arrayContaining(['mov', 'jpeg', 'png', 'webp', 'heic', 'heif']),
      },
    ],
  })
  finish({ type: 'ok' })
  await expect(result).resolves.toEqual({ type: 'ok' })
})
