import { create } from 'zustand'
import type { Bridge, Clip, Film, Library, Progress, Reply, Update } from '../shared/contracts'
declare global {
  interface Window {
    unreel: Bridge
  }
}
type Request = Parameters<Bridge['send']>[0]
type Task = 'importMusic' | 'pick' | 'generate' | 'edit' | 'export'
type State = {
  page: 1 | 2 | 3
  credits?: number
  library: Library
  film?: Film
  task?: Task
  pending: Clip[]
  count?: number
  progress?: Progress
  error?: string
  exported: boolean
}
const empty: State = { page: 1, library: { name: '', clips: [], skipped: 0 }, pending: [], exported: false }
export const useProject = create<State>(() => empty)
export const update = useProject.setState
// The worker accepts one job at a time. Keep every mark, including those queued
// before a page change. A worker restart invalidates its outstanding requests.
let generation = 0
let tail = Promise.resolve()
function ordered<T>(action: () => Promise<T>) {
  const result = tail.then(action)
  tail = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export function receive(event: Update) {
  if (event.type === 'credits') update({ credits: event.credits })
  else if (event.type === 'reset') {
    generation++
    update({ ...empty, error: event.message }, true)
  } else if (event.type === 'thumbnail')
    update((s) => ({ pending: [...s.pending, event.clip], count: event.total }))
  else update({ progress: event })
}
async function invoke(request: Request, files?: File[]): Promise<Reply> {
  try {
    return files ? await window.unreel.drop(files) : await window.unreel.send(request)
  } catch (error) {
    return { type: 'error', message: files ? '请拖入本地文件或文件夹。' : '无法连接制作引擎。' }
  }
}
export function send(request: Request) {
  if (request.type === 'cancel' || request.type === 'settings' || request.type === 'reveal')
    return invoke(request)
  return ordered(() => invoke(request))
}
export async function perform(request: Request, files?: File[]) {
  const { task, page } = useProject.getState()
  if (task) return
  const busy =
    request.type === 'importMusic' ||
    request.type === 'generate' ||
    request.type === 'pick' ||
    request.type === 'export' ||
    request.type === 'edit'
      ? request.type
      : undefined
  if (busy) update({ task: busy, progress: undefined, error: undefined, pending: [], count: undefined })
  const session = generation
  return ordered(async () => {
    if (session !== generation) return
    if ((request.type === 'edit' || request.type === 'export') && !useProject.getState().film) {
      update({ task: undefined, progress: undefined, pending: [] })
      return
    }
    if (!busy) update({ error: undefined })
    const reply = await invoke(request, files)
    if (session !== generation) return
    if (reply.type === 'library')
      update({ library: reply.library, page: 1, film: undefined, exported: false })
    if (reply.type === 'music')
      update((s) => ({
        library: {
          ...s.library,
          tracks: [...(s.library.tracks ?? []).filter((t) => t.id !== reply.track.id), reply.track],
        },
      }))
    if (reply.type === 'film') update({ film: reply.film, page: 3, exported: false })
    if (reply.type === 'error') update({ error: reply.message })
    if (reply.type === 'ok') {
      if (request.type === 'export') update({ exported: true })
      if (request.type === 'clear') update(empty, true)
      if (request.type === 'mark')
        update((s) => {
          const clips = s.library.clips.map((c) => (c.id === request.id ? { ...c, mark: request.mark } : c))
          const back = page === 1 && (s.page === 3 || clips.filter((c) => c.mark !== 'exclude').length < 2)
          return {
            library: { ...s.library, clips },
            ...(page === 1 && { film: undefined, exported: false }),
            ...(back && { page: 1 as const }),
          }
        })
    }
    update({ task: undefined, progress: undefined, pending: [] })
    return reply
  })
}
export function clock(seconds: number) {
  return [Math.floor(seconds / 60), Math.floor(seconds % 60)].map((n) => String(n).padStart(2, '0')).join(':')
}
export const grades = [
  ['south-sun', 'South Sun', '南欧暖阳'],
  ['warm-caramel', 'Warm Caramel', '暖焦糖'],
  ['moody-film', 'Moody Film', '暗调胶片'],
  ['crisp-urban', 'Crisp Urban', '清爽纪实'],
] as const
