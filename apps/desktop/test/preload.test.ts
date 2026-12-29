import { expect, it, vi } from 'vitest'
import type { Bridge } from '../src/shared/contracts'

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), expose: vi.fn(), path: vi.fn() }))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: { invoke: ipc.invoke },
  webUtils: { getPathForFile: ipc.path },
}))
it('never sends empty OS paths through the drop bridge', async () => {
  await import('../src/preload/index')
  const bridge = ipc.expose.mock.lastCall![1] as Bridge
  const file = new File([], 'video.mp4')
  ipc.path.mockReturnValueOnce('')
  expect(await bridge.drop([file])).toMatchObject({ type: 'error', message: expect.stringContaining('本地') })
  expect(ipc.invoke).not.toHaveBeenCalled()
  ipc.path.mockReturnValueOnce('').mockReturnValueOnce('/video.mp4')
  await bridge.drop([file, file])
  expect(ipc.invoke).toHaveBeenCalledWith('unreel', { type: 'drop', paths: ['/video.mp4'] })
})
