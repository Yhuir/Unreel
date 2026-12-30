import { app, BrowserWindow, protocol, session } from 'electron'
import { join, delimiter } from 'node:path'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { MediaAccess } from './media-protocol'
import { bind } from './ipc'
import { commercialApiUrl } from './release-config'

app.setName('Unreel')
const releaseUrl = commercialApiUrl(app.isPackaged)
let quitting = false
app.on('before-quit', () => {
  quitting = true
})
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'unreel-media',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true },
  },
])
app.whenReady().then(async () => {
  const data = app.getPath('userData')
  const dir = join(data, 'projects')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new Error('缓存目录无效')
  const cache = await realpath(dir)
  const media = new MediaAccess(cache)
  protocol.handle('unreel-media', (request) => media.handle(request))
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  const bin = join(process.resourcesPath, 'tools')
  process.env.PATH = [
    bin,
    process.env.PATH,
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
  ].join(delimiter)
  if (app.isPackaged) process.env.PLAYWRIGHT_BROWSERS_PATH = join(process.resourcesPath, 'browsers')
  function createWindow() {
    const mac = process.platform === 'darwin'
    const window = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 980,
      minHeight: 700,
      backgroundColor: '#0B0C0E',
      title: 'Unreel',
      autoHideMenuBar: true,
      show: false,
      ...(mac
        ? ({
            titleBarStyle: 'hiddenInset',
            vibrancy: 'under-window',
            trafficLightPosition: { x: 18, y: 23 },
          } as const)
        : ({
            titleBarStyle: 'hidden',
            backgroundMaterial: 'mica',
            titleBarOverlay: { height: 60, color: '#0b0c0e', symbolColor: '#f5f4f0' },
          } as const)),
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    bind(
      window,
      cache,
      join(data, 'settings.json'),
      media,
      () => {
        if (quitting) app.quit()
      },
      releaseUrl,
    )
    window.once('ready-to-show', () => window.show())
    void window.loadFile(join(__dirname, 'renderer', 'index.html'), { query: { platform: process.platform } })
  }
  createWindow()
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow()
  })
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
