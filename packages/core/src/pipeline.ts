import { transcribeCatalog, type AsrOptions } from './asr.js'
import { analyzeMusic, withMusic } from './music-analysis.js'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import {
  MeasurementsSchema,
  QualityReportSchema,
  RenderOptionsSchema,
  type RenderOptions,
  type UnreelProjectState,
} from './contracts.js'
import { existsSync } from 'node:fs'
import { loadState, scanDirectory, saveState, type ScanOptions } from './scanner.js'
import { directEditPlan, selectDirector, type DirectOptions } from './provider.js'
import { compileToOpenFilm, type CompiledFilm } from './compiler.js'
import { renderCover, selectCoverSpec } from './cover.js'
import { runEngine } from './openfilm-adapter.js'
import { media, probe, rate, pathKey } from './media.js'

export async function checkOutput(file: string, film: CompiledFilm, signal?: AbortSignal) {
  const { video, audio } = await probe(file, signal)
  if (!audio) throw new Error('Missing audio stream')
  if (
    !Number.isFinite(rate(video.avg_frame_rate)) ||
    video.width !== film.width ||
    video.height !== film.height ||
    Number(video.nb_frames) !== film.frames ||
    Math.abs(rate(video.avg_frame_rate) - film.fps) > 0.01
  )
    throw new Error('Unexpected frame count, resolution or rate')
  if (Math.abs(Number(video.start_time ?? 0) - Number(audio.start_time ?? 0)) > 0.25)
    throw new Error('A/V start mismatch')
  const select = film.sampleFrames?.map((n) => 'eq(n,' + n + ')').join('+')
  const samples = select
    ? ",metadata=mode=delete:key=lavfi.blackframe.pblack,select='" +
      select +
      "',scale=160:90:flags=area,signalstats,metadata=mode=print:file=-"
    : ''
  const { data, log } = await media(
    'ffmpeg',
    [
      '-nostats',
      '-xerror',
      '-i',
      file,
      '-vf',
      'blackframe=amount=98:threshold=32,metadata=mode=print:key=lavfi.blackframe.pblack:file=-' + samples,
      '-af',
      'ebur128=peak=true:framelog=verbose',
      '-f',
      'null',
      '-',
    ],
    signal,
  )
  const summary = log.slice(log.lastIndexOf('Summary:'))
  const metadata = data.toString()
  const values = (key: string) =>
    [...metadata.matchAll(new RegExp('lavfi[.]signalstats[.]' + key + 'AVG=([0-9.]+)', 'g'))].map((m) =>
      Number(m[1]),
    )
  const spread = (v: number[]) => Math.max(...v) - Math.min(...v)
  const y = values('Y')
  return MeasurementsSchema.parse({
    colorSpread: select
      ? { samples: y.length, y: spread(y), u: spread(values('U')), v: spread(values('V')) }
      : undefined,
    width: video.width,
    height: video.height,
    frames: Number(video.nb_frames),
    videoSec: Number(video.duration),
    audioSec: Number(audio.duration),
    colorSpace: video.color_space,
    colorTransfer: video.color_transfer,
    colorPrimaries: video.color_primaries,
    blackFrames: metadata.match(/lavfi\.blackframe\.pblack=/g)?.length ?? 0,
    lufs: Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1]),
    peakDbtp: Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(summary)?.[1]),
  })
}

async function contactSheet(file: string, path: string, film: CompiledFilm, signal?: AbortSignal) {
  const count = Math.min(12, film.frames)
  const numbers = Array.from({ length: count }, (_, i) => Math.floor(((i + 0.5) * film.frames) / count))
  const select = numbers.map((n) => 'eq(n,' + n + ')').join('+')
  const landscape = film.width > film.height
  const filter = `select='${select}',scale=${landscape ? '640:360' : '360:640'}:flags=lanczos,tile=${landscape ? '3x4' : '4x3'}:nb_frames=${count}:padding=3:color=0x121212`
  await mkdir(dirname(path), { recursive: true })
  await media(
    'ffmpeg',
    ['-v', 'error', '-i', file, '-vf', filter, '-frames:v', '1', '-update', '1', '-y', path],
    signal,
  )
}
export async function renderAndVerify(
  film: CompiledFilm,
  input: RenderOptions,
  control: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
) {
  const options = RenderOptionsSchema.parse(input)
  const out = resolve(options.out)
  const sheet = options.contactSheet && resolve(options.contactSheet)
  const { signal } = control
  signal?.throwIfAborted()
  const outputs = new Set([out, ...(sheet ? [sheet] : [])].map(pathKey))
  if (film.files.some((file) => outputs.has(pathKey(file))))
    throw new Error('Cannot overwrite source media')
  await mkdir(dirname(out), { recursive: true })
  const tmp = join(dirname(out), '.' + randomUUID() + '.mp4')
  const tempSheet = sheet && join(dirname(sheet), '.' + randomUUID() + '.png')
  try {
    const encoder = await runEngine(
      { root: film.root, files: film.files, render: { out: tmp, fps: film.fps, hardware: options.hardware } },
      control,
    )
    const quality = QualityReportSchema.parse({
      ...(await checkOutput(tmp, film, signal)),
      encoder,
      lookPassed: true,
    })
    if (tempSheet) await contactSheet(tmp, tempSheet, film, signal)
    signal?.throwIfAborted()
    if (sheet && tempSheet) await rename(tempSheet, sheet)
    await rename(tmp, out)
    return quality
  } finally {
    await rm(tmp, { force: true })
    if (tempSheet) await rm(tempSheet, { force: true })
  }
}

type Step = 'scan' | 'direct' | 'compile' | 'renderAndVerify'
export type PipelineOptions = DirectOptions &
  AsrOptions &
  RenderOptions &
  Pick<ScanOptions, 'concurrency' | 'marks' | 'onAsset' | 'sources'> & {
    musicFile?: string
    project?: string
    onProgress?: (step: Step, fraction: number) => void
  }
// Only collect completed, compiler-owned builds that existed before this run.
async function completedFilms(project: string) {
  const old: string[] = []
  for (const entry of await readdir(project, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^film-[a-z0-9_-]{6}$/i.test(entry.name)) continue
    const root = join(project, entry.name)
    const marker = join(root, '.unreel-build')
    const owned = existsSync(marker)
    // Legacy projects predate the ownership marker. Require both our generated
    // edit structure and private link registry, never just a directory name.
    if (!owned && existsSync(join(root, '.engine', 'links.json')) && existsSync(join(root, 'film.html'))) {
      const html = await readFile(join(root, 'film.html'), 'utf8')
      if (
        html.includes('data-openfilm-frame-cut=') &&
        html.includes('src="assets/shot-0.') &&
        html.includes('id="music-0" data-sound-role="music"')
      )
        old.push(root)
    } else if (owned && (await readFile(marker, 'utf8')) === 'complete') old.push(root)
  }
  return old
}

export async function runPipeline(directory: string, options: PipelineOptions) {
  if (options.musicFile !== undefined && options.musicTrackId !== undefined)
    throw new Error('Choose either --music or --music-file')
  const settings = RenderOptionsSchema.parse(options)
  const director = options.director ?? selectDirector(options.env)
  const project = resolve(options.project ?? settings.out.slice(0, -4) + '.unreel')
  const output = resolve(settings.out)
  const cover = settings.cover && (settings.cover === true ? output.slice(0, -4) + '.cover.jpg' : resolve(settings.cover))
  const images = [...(cover ? [cover] : []), ...(settings.contactSheet ? [resolve(settings.contactSheet)] : [])]
  const { signal, onProgress } = options
  const progress = (step: Step, fraction = 0) => {
    signal?.throwIfAborted()
    onProgress?.(step, fraction)
  }
  progress('scan')
  const previous = await loadState(project)
  const sameSource = previous && pathKey(previous.catalog.directory) === pathKey(directory)
  const relativeOut = relative(pathKey(directory), pathKey(output))
  if (!isAbsolute(relativeOut) && relativeOut.split(sep)[0] !== '..' && existsSync(output)) {
    if (!sameSource || !previous.output || pathKey(previous.output) !== pathKey(output))
      throw new Error('Refusing to replace an input video')
  }
  // Sidecars inside the import directory are themselves valid photo formats.
  const generated: string[] = []
  for (const image of sameSource ? previous.imageOutputs ?? [] : []) {
    const info = await stat(image.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      return undefined
    })
    if (info?.isFile() && info.size === image.size && info.mtimeMs === image.mtimeMs)
      generated.push(image.path)
  }
  let catalog = await scanDirectory(directory, {
    ...options,
    project,
    ignore: [output, ...generated],
    onAsset(asset, done, total) {
      options.onAsset?.(asset, done, total)
      progress('scan', done / total)
    },
  })
  const inputs = new Set([
    ...catalog.assets.flatMap((a) => a.normalizedPath ? [a.path, a.normalizedPath] : [a.path]),
    ...(catalog.skipped ?? []).map((a) => a.path),
  ].map(pathKey))
  if (images.some((path) => inputs.has(pathKey(path)))) throw new Error('Cannot overwrite source media')
  progress('scan', 1)
  progress('direct')
  let musicTrackId = options.musicTrackId
  if (options.musicFile !== undefined) {
    const track = await analyzeMusic(options.musicFile, signal)
    catalog = withMusic(catalog, track)
    musicTrackId = track.id
  }
  const captions = options.captions ?? true
  const captionWarning = await transcribeCatalog(catalog, { ...options, director, captions })
  signal?.throwIfAborted()
  if (captions && catalog.assets.some((a) => a.transcript)) {
    const state = await loadState(project)
    await saveState(project, { ...state, version: 1, catalog })
  }
  const plan = await directEditPlan(catalog, { ...options, captions, musicTrackId, director })
  progress('compile')
  const stale = await completedFilms(project)
  const film = await compileToOpenFilm(catalog, plan, { project, resolution: settings.resolution, signal })
  let quality
  try {
    progress('renderAndVerify')
    quality = await renderAndVerify(film, settings, {
      signal,
      onProgress: (n, total) => onProgress?.('renderAndVerify', (0.95 * n) / total),
    })
    if (cover) {
      plan.cover ??= selectCoverSpec(plan, catalog)
      await renderCover(plan, catalog, plan.cover, cover, { signal, filmRoot: film.root })
    }
    const state: UnreelProjectState = {
      cover: plan.cover,
      version: 1,
      director,
      catalog,
      plan,
      filmRoot: film.root,
      output,
      imageOutputs: await Promise.all(images.map(async (path) => {
        const { size, mtimeMs } = await stat(path)
        return { path, size, mtimeMs }
      })),
      quality,
    }
    await writeFile(join(film.root, '.unreel-build'), 'complete')
    await saveState(project, state)
  } catch (error) {
    await rm(film.root, { recursive: true, force: true })
    throw error
  }
  for (const root of stale) {
    const prefix = pathKey(root) + sep
    if (
      [output, cover, settings.contactSheet, ...catalog.assets.map((a) => a.path)].some(
        (path) => path && pathKey(path).startsWith(prefix),
      )
    )
      continue
    try {
      await rm(root, { recursive: true, force: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTEMPTY') throw error
    }
  }
  onProgress?.('renderAndVerify', 1)
  return {
    output,
    cover,
    project,
    film,
    plan,
    quality,
    director,
    catalog,
    captionWarning,
    skipped: catalog.skipped ?? [],
  }
}
