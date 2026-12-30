import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { writePoster } from './poster'
import {
  compileToOpenFilm,
  cutsFor,
  posterFrame,
  renderAndVerify,
  runPipeline,
  saveState,
  scanDirectory,
  type EditPlan,
  type PosterSource,
  type MediaCatalog,
} from '@unreel/core'
import { inside } from '../main/media-protocol'
import type { Clip, Progress, WorkerMessage, WorkerRequest, Reply } from '../shared/contracts'
import { controller } from './controller'
import { revise } from './edits'

type Session = {
  project: string
  root: string
  sources: string[]
  catalog: MediaCatalog
  plan?: EditPlan
  output?: string
}
let current: Session | undefined
const send = (message: WorkerMessage) => process.parentPort.postMessage(message)
function grant(file: string) {
  const url = 'unreel-media://local/' + randomUUID()
  send({ type: 'grant', url, file })
  return url
}
async function size(dir: string): Promise<number> {
  let bytes = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) bytes += await size(path)
    if (entry.isFile()) {
      const info = await lstat(path)
      if (info.nlink === 1) bytes += info.size
    }
  }
  return bytes
}
const progress = (step: Progress['step'], fraction = 0) => send({ type: 'progress', step, fraction })
const view = (plan: EditPlan, catalog: MediaCatalog, output: string): Reply => ({
  type: 'film',
  film: { url: grant(output), plan, starts: cutsFor(plan, catalog).map((c) => c.start) },
})
const listen = controller(async (job, cache, signal) => {
  if (job.type === 'size') return { type: 'size', bytes: await size(cache) }
  if (job.type === 'clear') {
    await rm(cache, { recursive: true, force: true })
    await mkdir(cache, { recursive: true, mode: 0o700 })
    current = undefined
    return { type: 'ok' }
  }
  if (job.type === 'scan') {
    const sources = await Promise.all(job.sources.map((f) => realpath(f)))
    if (sources.some((source) => source === cache || inside(cache, source)))
      throw new Error('Invalid source directory')
    const first = sources[0]!
    const root = (await stat(first)).isDirectory() ? first : dirname(first)
    const project = join(cache, createHash('sha256').update(JSON.stringify(sources)).digest('hex'))
    await mkdir(project, { recursive: true, mode: 0o700 })
    if (!(await lstat(project)).isDirectory()) throw new Error('Invalid project folder')
    const posters = new Map<string, Clip>()
    const poster = (a: PosterSource) =>
      join(
        project,
        createHash('sha256')
          .update(JSON.stringify([a.path, a.size, a.mtimeMs]))
          .digest('hex') + '.webp',
      )
    const catalog = await scanDirectory(root, {
      sources,
      project,
      signal,
      ignore: [cache],
      async onPreview(a, stop, total) {
        const file = poster(a)
        try {
          if (!(await lstat(file)).isFile()) throw new Error('Invalid poster')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          const temp = join(project, randomUUID() + '.webp')
          try {
            await writePoster(await posterFrame(a, stop), temp, stop)
            stop.throwIfAborted()
            await rename(temp, file)
          } finally {
            await rm(temp, { force: true })
          }
        }
        const clip = {
          id: a.id,
          name: basename(a.path),
          mark: a.mark,
          capturedAt: a.capturedAt,
          duration: a.durationSec,
          poster: grant(poster(a)),
        }
        posters.set(a.id, clip)
        send({ type: 'thumbnail', clip, done: posters.size, total })
      },
    })
    current = { catalog, project, root, sources }
    return {
      type: 'library',
      library: {
        clips: catalog.assets.map((a) => posters.get(a.id)!),
        skipped: catalog.skipped?.length ?? 0,
        name: basename(root),
      },
    }
  }
  if (!current) throw new Error('No project')
  const { project, root, sources, catalog, plan } = current
  if (job.type === 'mark') {
    if (!catalog.assets.some((a) => a.id === job.id)) throw new Error('Unknown asset')
    const updated = {
      ...catalog,
      assets: catalog.assets.map((a) => (a.id === job.id ? { ...a, mark: job.mark } : a)),
    }
    const invalid =
      job.mark === 'exclude' || (job.mark === 'must_keep' && !plan?.shots.some((s) => s.clipId === job.id))
    const next = invalid ? undefined : plan
    await saveState(project, {
      version: 1,
      catalog: updated,
      plan: next,
      output: next ? current.output : undefined,
    })
    current = { ...current, catalog: updated, plan: next }
    return { type: 'ok' }
  }
  const preview = join(project, randomUUID() + '.mp4')
  if (job.type === 'generate') {
    const result = await runPipeline(root, {
      ...job.options,
      director: job.director,
      env: job.env,
      cloud: job.cloud,
      onCredits: (credits) => send({ type: 'credits', credits }),
      project,
      signal,
      out: preview,
      sources: catalog.assets.map((a) => a.path),
      onProgress: progress,
    })
    current = { ...current, catalog: result.catalog, plan: result.plan, output: preview }
    return view(result.plan, result.catalog, preview)
  }
  if (!plan) throw new Error('No film')
  const editing = job.type === 'edit'
  const next = editing ? revise(plan, catalog, job.change) : plan
  const resolution = editing ? '1080p' : job.resolution
  const out = editing ? preview : job.out
  if (!editing) {
    const dest = join(await realpath(dirname(out)), basename(out))
    const key = (file: string) => file.normalize('NFC').toLowerCase()
    const target = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (
      inside(cache, dest) ||
      target?.isSymbolicLink() ||
      catalog.assets.some((a) => key(a.path) === key(dest)) ||
      catalog.skipped?.some((a) => key(a.path) === key(dest)) ||
      sources.some((f) => key(f) === key(dest))
    )
      throw new Error('Refusing to replace an input video')
  }
  progress('compile')
  const film = await compileToOpenFilm(catalog, next, { project, resolution, signal })
  try {
    progress('renderAndVerify')
    const quality = await renderAndVerify(
      film,
      { out, resolution },
      { signal, onProgress: (done, total) => progress('renderAndVerify', (done / total) * 0.95) },
    )
    if (!editing) return { type: 'ok' }
    await saveState(project, { version: 1, plan: next, catalog, output: preview, quality })
    current = { ...current, plan: next, output: preview }
    return view(next, catalog, preview)
  } finally {
    await rm(film.root, { recursive: true, force: true })
  }
}, send)
process.parentPort.on('message', ({ data }: { data: WorkerRequest }) => void listen(data))
