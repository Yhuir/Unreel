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
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false }),
  },
  utilityProcess: { fork: vi.fn() },
  shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
  dialog: { showOpenDialog: vi.fn() },
}))
vi.mock('electron', () => electron)
function setup(settingsFile = join(tmpdir(), 'unreel-no-such-settings.json'), commercialUrl?: string) {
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
  bind(win as unknown as BrowserWindow, tmpdir(), settingsFile, media, quit, commercialUrl)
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
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function billingFixture(run: (session: ReturnType<typeof setup>) => Promise<void>) {
  const path = join(tmpdir(), randomUUID() + '.json')
  const cloud = 'https://commercial.example'
  const session = Buffer.from(JSON.stringify({ url: cloud, token: 'fixture' })).toString('base64')
  await writeFile(path, JSON.stringify({ director: 'cloud', cloud, protocol: 'openai', base: '', session }))
  try {
    await run(setup(path, cloud))
  } finally {
    await rm(path)
  }
}

it.each([
  'http://unreel.lemonsqueezy.com/checkout',
  'javascript:alert(1)',
  'file:///tmp/checkout',
  'data:text/plain,checkout',
  'https://alice:pass@unreel.lemonsqueezy.com/checkout',
  'https://unreel.lemonsqueezy.com:8443/checkout',
  'https://evil-lemonsqueezy.com/checkout',
  'https://lemonsqueezy.com.evil.com/checkout',
  'https://unreel.lemonsqueezy.com@evil.com/checkout',
  'https://.lemonsqueezy.com/checkout',
  'https://a..lemonsqueezy.com/billing',
  'https://lemonsqueezy.com./checkout',
])('rejects unsafe URLs returned by either billing endpoint (%s)', async (url) => {
  await billingFixture(async ({ call }) => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({ url }))
    vi.stubGlobal('fetch', fetch)
    await expect(call({ type: 'openCheckout', product: 'plus' })).resolves.toMatchObject({
      type: 'error',
      message: expect.stringContaining('不安全'),
    })
    await expect(call({ type: 'openPortal' })).resolves.toMatchObject({
      type: 'error',
      message: expect.stringContaining('不安全'),
    })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(electron.shell.openExternal).not.toHaveBeenCalled()
  })
})

it('opens only gateway billing links and bypasses the cooldown once after checkout and portal', async () => {
  await billingFixture(async ({ call, win, sender }) => {
    const checkout = 'https://unreel.lemonsqueezy.com/checkout/buy/plus'
    const portal = 'https://lemonsqueezy.com/billing'
    const user = { id: randomUUID(), email: 'buyer@example.com', status: 'active', credits: 10 }
    const readMe = vi.fn(() => Response.json({ user, logs: [] }))
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe('error')
      if (url.endsWith('/me')) return readMe()
      if (url.endsWith('/catalog')) return Response.json({ products: [] })
      if (url.endsWith('/checkout')) {
        expect(JSON.parse(String(init.body))).toEqual({ product: 'plus' })
        return Response.json({ url: checkout })
      }
      if (url.endsWith('/portal')) return Response.json({ url: portal })
      throw new Error('Unexpected URL')
    })
    vi.stubGlobal('fetch', fetch)
    const focus = () => call({ type: 'refreshAccount' })
    const credits = async (value: number) =>
      expect(await focus()).toMatchObject({ type: 'settings', settings: { account: { credits: value } } })
    await credits(10)
    await expect(call({ type: 'openCheckout', product: 'plus', url: checkout })).resolves.toMatchObject({ type: 'error' })
    await expect(call({ type: 'openCheckout', product: 'plus' })).resolves.toEqual({ type: 'ok' })
    user.credits = 160
    win.emit('focus')
    expect(sender.send).toHaveBeenCalledWith('update', { type: 'accountFocus' })
    await credits(160)
    await credits(160)
    expect(readMe).toHaveBeenCalledTimes(2)
    user.credits = 150
    user.status = 'disabled'
    await expect(call({ type: 'refreshAccount', force: true })).resolves.toMatchObject({
      settings: { account: { status: 'disabled', credits: 150 } },
    })
    await expect(call({ type: 'openPortal' })).resolves.toEqual({ type: 'ok' })
    await credits(150)
    await credits(150)
    expect(readMe).toHaveBeenCalledTimes(4)
    expect(electron.shell.openExternal.mock.calls).toEqual([[checkout], [portal]])
  })
})

it('consumes the billing return exemption on manual refresh before the next focus', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  await billingFixture(async ({ call, win }) => {
    const user = { id: randomUUID(), email: 'buyer@example.com', credits: 10 }
    const readMe = vi.fn(() => Response.json({ user, logs: [] }))
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/me')) return readMe()
      if (url.endsWith('/catalog')) return Response.json({ products: [] })
      return Response.json({ url: 'https://unreel.lemonsqueezy.com/checkout/buy/plus' })
    })
    await expect(call({ type: 'refreshAccount' })).resolves.toMatchObject({
      settings: { account: { credits: 10 } },
    })
    await expect(call({ type: 'openCheckout', product: 'plus' })).resolves.toEqual({ type: 'ok' })
    user.credits = 160
    await expect(call({ type: 'refreshAccount', force: true })).resolves.toMatchObject({
      settings: { account: { credits: 160 } },
    })
    win.emit('focus')
    await expect(call({ type: 'refreshAccount' })).resolves.toMatchObject({
      settings: { account: { credits: 160 } },
    })
    expect(readMe).toHaveBeenCalledTimes(2)
  })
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
