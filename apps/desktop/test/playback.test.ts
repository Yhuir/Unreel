import { expect, it, vi, afterEach } from 'vitest'
import { connectPlayer } from '../src/renderer/playback'
import { useProject } from '../src/renderer/store'

afterEach(() => vi.unstubAllGlobals())
it('drives 120 frames and seek entirely through DOM refs without store updates', () => {
  const updates = vi.fn()
  const unsubscribe = useProject.subscribe(updates)
  const document = Object.assign(new EventTarget(), { querySelector: () => null })
  const video = Object.assign(new EventTarget(), {
    duration: 10,
    currentTime: 0,
    paused: false,
    ended: false,
  })
  const seek = Object.assign(new EventTarget(), {
    value: '',
    style: { setProperty: vi.fn() },
    setAttribute: vi.fn(),
  })
  const time = { textContent: '' }
  const children = Array.from({ length: 2 }, () => ({
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    scrollIntoView: vi.fn(),
  }))
  let next: FrameRequestCallback | undefined
  vi.stubGlobal('document', document)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    next = callback
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {
    next = undefined
  })
  const release = connectPlayer(
    { video, seek, time, strip: { children } } as unknown as Parameters<typeof connectPlayer>[0],
    [0, 1],
  )
  try {
    for (let i = 1; i <= 120; i++) {
      video.currentTime = i === 60 ? 0.9995 : i / 60
      next!(i)
      if (i === 60) expect(children[1]!.setAttribute).toHaveBeenCalledWith('aria-current', 'true')
    }
    expect(time.textContent).toBe('00:02 / 00:10')
    expect(seek.value).toBe('2000')
    expect(seek.setAttribute).toHaveBeenCalledTimes(3)
    expect(children[1]!.setAttribute).toHaveBeenCalledTimes(1)
    expect(children[0]!.removeAttribute).toHaveBeenCalledWith('aria-current')
    seek.value = '7500'
    seek.dispatchEvent(new Event('input'))
    expect(video.currentTime).toBe(7.5)
    expect(updates).not.toHaveBeenCalled()
  } finally {
    release()
    unsubscribe()
  }
  expect(next).toBeUndefined()
  seek.value = '0'
  seek.dispatchEvent(new Event('input'))
  expect(video.currentTime).toBe(7.5)
})
