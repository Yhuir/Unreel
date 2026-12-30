import { dialog, ipcMain, safeStorage, shell, utilityProcess, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { mediaExtensions } from '@unreel/core'
import { command, type Job, type Reply, type WorkerMessage, type WorkerRequest } from '../shared/contracts'
import { AccountError, SettingsStore } from './settings'
import type { MediaAccess } from './media-protocol'

const billingHostname = /^(?:[a-z0-9-]+\.)*lemonsqueezy\.com$/

export function bind(
  window: BrowserWindow,
  cache: string,
  settingsFile: string,
  media: MediaAccess,
  resumeQuit: () => void,
  commercialUrl?: string,
) {
  const settings = new SettingsStore(settingsFile, safeStorage, commercialUrl)
  let child: Electron.UtilityProcess | undefined
  let pending: ((reply: Reply) => void) | undefined
  let output: string | undefined
  let posters: string[] = []
  let film: string | undefined
  let cover: string | undefined
  function retireCover() {
    if (cover) media.retire(cover)
    cover = undefined
  }
  let busy = false
  let closing = false
  let deadline: NodeJS.Timeout | undefined
  let cancelled = false
  let expectBillingReturn = false
  function settle(reply: Reply) {
    if (reply.type === 'cover' || reply.type === 'film' || reply.type === 'library') retireCover()
    if (reply.type === 'cover') cover = reply.url
    if (reply.type === 'library') {
      if (film) media.retire(film)
      posters = [...reply.library.clips.map((c) => c.poster), ...Object.values(reply.library.looks ?? {})]
      film = undefined
      output = undefined
    }
    if (reply.type === 'film') {
      if (film && film !== reply.film.url) media.retire(film)
      film = reply.film.url
    }
    if (
      reply.type === 'library' ||
      reply.type === 'film' ||
      reply.type === 'cancelled' ||
      reply.type === 'error'
    )
      media.retain(new Set([...posters, ...(film ? [film] : []), ...(cover ? [cover] : [])]))
    void media.sweep()
    pending?.(reply)
    pending = undefined
  }
  function reset(message: string) {
    posters = []
    cover = undefined
    film = undefined
    output = undefined
    media.clear()
    if (!window.isDestroyed() && !closing) window.webContents.send('update', { type: 'reset', message })
    settle({ type: 'error', message })
  }
  function start() {
    const worker = utilityProcess.fork(join(__dirname, 'worker.mjs'), [], { serviceName: 'Unreel Engine' })
    let grantFailed = false
    worker.on('message', (event: WorkerMessage) => {
      if (child !== worker || window.isDestroyed()) return
      if (grantFailed) {
        if (event.type === 'result') {
          child = undefined
          worker.kill()
          reset('媒体授权失败，请重新导入素材。')
        }
        return
      }
      if (event.type === 'result') settle(event.reply)
      else if (event.type === 'grant') {
        try {
          media.grant(event.url, event.file)
        } catch (error) {
          grantFailed = true
          cancel()
        }
      } else window.webContents.send('update', event)
    })
    worker.once('exit', () => {
      if (child !== worker) return
      child = undefined
      reset('制作引擎已停止，请重新导入素材。')
    })
    return worker
  }
  function run(job: Job) {
    if (cancelled) return Promise.resolve<Reply>({ type: 'cancelled' })
    child ??= start()
    return new Promise<Reply>((resolve) => {
      child!.postMessage({ type: 'run', job, cache } satisfies WorkerRequest)
      pending = resolve
    })
  }
  function cancel() {
    cancelled = true
    if (pending) child?.postMessage({ type: 'cancel' } satisfies WorkerRequest)
  }
  ipcMain.handle('unreel', async (event, raw: unknown): Promise<Reply> => {
    const parsed = command.safeParse(raw)
    if (
      !parsed.success ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    )
      return {
        type: 'error',
        message:
          typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'drop'
            ? '请拖入本地照片、视频或文件夹。'
            : '请检查输入内容及服务地址。',
      }
    const request = parsed.data
    if (request.type === 'cancel') {
      cancel()
      return { type: 'ok' }
    }
    if (request.type === 'reveal') {
      if (output) shell.showItemInFolder(output)
      return { type: 'ok' }
    }
    if (request.type === 'settings' || request.type === 'refreshAccount') {
      try {
        if (request.type === 'refreshAccount' && busy) return { type: 'cancelled' }
        const force = request.type === 'refreshAccount' && request.force === true
        if (request.type === 'refreshAccount' && expectBillingReturn) {
          expectBillingReturn = false
          settings.invalidateAccount()
        }
        return {
          type: 'settings',
          settings: await settings.read(!busy, { force, throttle: !!commercialUrl || request.type === 'refreshAccount' }),
        }
      } catch (error) {
        return { type: 'error', message: '无法读取设置，请检查文件权限。' }
      }
    }
    if (busy) return { type: 'error', message: '请等待当前操作完成。' }
    busy = true
    cancelled = false
    try {
      switch (request.type) {
        case 'importMusic': {
          const result = await dialog.showOpenDialog(window, {
            properties: ['openFile'],
            filters: [{ name: '音乐', extensions: ['mp3', 'wav', 'm4a'] }],
          })
          const file = result.filePaths[0]
          if (result.canceled || !file) return { type: 'cancelled' }
          return await run({ type: 'importMusic', file })
        }
        case 'pick':
        case 'drop': {
          const sources =
            request.type === 'drop'
              ? request.paths
              : (
                  await dialog.showOpenDialog(
                    window,
                    request.mode === 'files'
                      ? {
                          properties: ['openFile', 'multiSelections'],
                          filters: [{ name: '照片与视频', extensions: mediaExtensions }],
                        }
                      : { properties: ['openDirectory'] },
                  )
                ).filePaths
          if (!sources.length) return { type: 'cancelled' }
          return await run({ type: 'scan', sources })
        }
        case 'generate': {
          const connection = await settings.connection()
          try {
            return await run({ ...request, ...connection })
          } finally {
            if (connection.director === 'cloud') settings.invalidateAccount()
          }
        }
        case 'coverClose':
          retireCover()
          await media.sweep()
          return { type: 'ok' }
        case 'coverExport': {
          const result = await dialog.showSaveDialog(window, {
            defaultPath: 'Unreel.cover.jpg',
            filters: [{ name: 'JPEG', extensions: ['jpg', 'jpeg'] }],
          })
          if (result.canceled || !result.filePath) return { type: 'cancelled' }
          if (!/\.jpe?g$/i.test(result.filePath)) return { type: 'error', message: '请使用 JPG 扩展名。' }
          return await run({ ...request, out: result.filePath })
        }
        case 'export': {
          const result = await dialog.showSaveDialog(window, {
            defaultPath: 'Unreel.mp4',
            filters: [{ name: 'MP4', extensions: ['mp4'] }],
          })
          if (result.canceled || !result.filePath) return { type: 'cancelled' }
          if (!/\.mp4$/i.test(result.filePath)) return { type: 'error', message: '请使用 .mp4 扩展名。' }
          const reply = await run({ ...request, out: result.filePath })
          if (reply.type === 'ok') output = result.filePath
          return reply
        }
        case 'auth':
          return { type: 'settings', settings: await settings.authenticate(request) }
        case 'logout':
          expectBillingReturn = false
          return { type: 'settings', settings: await settings.logout() }
        case 'openCheckout':
        case 'openPortal': {
          const url = URL.parse(await settings.billingUrl(request))
          if (
            !url ||
            url.protocol !== 'https:' ||
            url.username ||
            url.password ||
            url.port ||
            !billingHostname.test(url.hostname)
          )
            throw new AccountError('支付链接不安全，无法打开。')
          await shell.openExternal(url.href)
          expectBillingReturn = true
          return { type: 'ok' }
        }
        case 'save':
          return { type: 'settings', settings: await settings.save(request.value) }
        case 'clear': {
          const reply = await run(request)
          if (reply.type === 'ok') {
            media.clear()
            cover = undefined
            posters = []
            film = undefined
            output = undefined
          }
          return reply
        }
        default:
          return await run(request)
      }
    } catch (error) {
      if (error instanceof AccountError) return { type: 'error', message: error.message }
      if (request.type === 'auth' || request.type === 'logout')
        return { type: 'error', message: '账号操作失败，请检查云端地址、网络和系统安全存储。' }
      const message =
        request.type === 'generate'
          ? '请检查导演模式、API Key 和服务地址。'
          : request.type === 'save'
            ? '设置未保存，请检查系统安全存储。'
            : '操作失败，请重试。'
      return { type: 'error', message }
    } finally {
      busy = false
      if (closing) finishClose()
    }
  })
  function finishClose() {
    clearTimeout(deadline)
    busy = false
    if (!window.isDestroyed()) window.close()
  }
  window.on('focus', () => {
    if (!closing && !window.isDestroyed()) window.webContents.send('update', { type: 'accountFocus' })
  })
  window.on('close', (event) => {
    if (!busy) return
    event.preventDefault()
    if (closing) return
    closing = true
    // Allow the engine adapter's two-second child-tree shutdown to complete first.
    deadline = setTimeout(() => {
      child?.kill()
      child = undefined
      settle({ type: 'cancelled' })
      finishClose()
    }, 5000)
    cancel()
  })
  window.on('closed', () => {
    clearTimeout(deadline)
    ipcMain.removeHandler('unreel')
    media.clear()
    child?.kill()
    child = undefined
    if (closing) resumeQuit()
  })
}
