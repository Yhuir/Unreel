import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Bridge, Command, Update } from '../shared/contracts'

const invoke = (request: Command) => ipcRenderer.invoke('unreel', request)
const bridge: Bridge = {
  send(request) {
    // Paths can only originate in the native picker or a real OS-backed File.
    if ((request as Command).type === 'drop') throw new Error('请拖入本地照片、视频或文件夹')
    return invoke(request)
  },
  drop(files) {
    const paths = files.map((file) => webUtils.getPathForFile(file)).filter(Boolean)
    if (!paths.length)
      return Promise.resolve({
        type: 'error',
        message: '请拖入本地照片、视频或文件夹。',
      })
    return invoke({ type: 'drop', paths })
  },
  listen(callback) {
    const listener = (_event: Electron.IpcRendererEvent, update: Update) => callback(update)
    ipcRenderer.on('update', listener)
    return () => ipcRenderer.off('update', listener)
  },
}
contextBridge.exposeInMainWorld('unreel', bridge)
