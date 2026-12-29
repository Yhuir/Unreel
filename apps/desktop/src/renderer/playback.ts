import { clock } from './store'
type Player = { video: HTMLVideoElement; seek: HTMLInputElement; time: HTMLElement; strip: HTMLElement }
export function connectPlayer({ video, seek, time, strip }: Player, starts: number[]) {
  let frame = 0
  let current = -1
  const events = new AbortController()
  const { signal } = events
  function paint() {
    const duration = Number.isFinite(video.duration) ? video.duration : 0
    const t = video.currentTime
    const stamp = clock(t) + ' / ' + clock(duration)
    if (time.textContent !== stamp) {
      time.textContent = stamp
      seek.setAttribute('aria-valuetext', stamp)
    }
    const fraction = duration ? t / duration : 0
    seek.value = String(fraction * 10000)
    seek.style.setProperty('--played', fraction * 100 + '%')
    const active = starts.findLastIndex((s) => s <= t + 1e-3)
    if (active !== current) {
      strip.children[current]?.removeAttribute('aria-current')
      const card = strip.children[active]
      card?.setAttribute('aria-current', 'true')
      card?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      current = active
    }
  }
  function tick() {
    paint()
    if (!video.paused && !video.ended) frame = requestAnimationFrame(tick)
  }
  function refresh() {
    cancelAnimationFrame(frame)
    tick()
  }
  for (const name of ['play', 'pause', 'ended', 'seeked', 'loadedmetadata'])
    video.addEventListener(name, refresh, { signal })
  seek.addEventListener(
    'input',
    () => {
      if (Number.isFinite(video.duration)) video.currentTime = (video.duration * Number(seek.value)) / 10000
      paint()
    },
    { signal },
  )
  document.addEventListener(
    'keydown',
    (e) => {
      if (
        document.querySelector('dialog[open]') ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        (e.target instanceof Element && e.target.closest('input,select,textarea,button'))
      )
        return
      if (e.code === 'Space') {
        e.preventDefault()
        if (!e.repeat) toggle(video)
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault()
        if (Number.isFinite(video.duration))
          video.currentTime = Math.min(
            video.duration,
            Math.max(0, video.currentTime + (e.key === 'ArrowLeft' ? -1 : 1)),
          )
      }
    },
    { signal },
  )
  refresh()
  return () => {
    events.abort()
    cancelAnimationFrame(frame)
  }
}
export function toggle(video: HTMLVideoElement) {
  if (video.paused)
    void video.play().catch((error: DOMException) => {
      if (error.name !== 'AbortError') video.dispatchEvent(new Event('error'))
    })
  else video.pause()
}
