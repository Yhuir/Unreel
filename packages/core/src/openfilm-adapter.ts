// Only this module knows the pinned engine layout. Its CLI opens Studio even for look.
// Use the film plugin directly in a private process with its own link registry and no credentials.
import { MediaError } from './media.js'
import { createHash } from 'node:crypto'
import { execFileSync, fork } from 'node:child_process'
import fs, { realpath } from 'node:fs/promises'
import { join, isAbsolute, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const plugin = new URL('./plugins/film/lib/', import.meta.resolve('openfilm/package.json'))
type Cube = { size: number; lut: Float32Array; shaper: null }
interface ColorEngine {
  parseColorTransform(text: string, name: string): unknown[]
  compile(ops: unknown[]): (r: number, g: number, b: number, out: number[]) => void
  bake(ops: unknown[], options: { size: number }): Cube
  sampleBaked(cube: Cube, r: number, g: number, b: number, out: number[]): void
  cubeText(cube: Cube, title: string): string
  cdlXml(name: string, values: { slope: number[]; offset: number[]; saturation: number }): string
  newCtf(id: string): string
  setOp(ctf: string, name: string, xml: string): string
}
export const colorEngine = (): Promise<ColorEngine> => import(String('openfilm/color'))
export function displayTransforms(hdr: 'HLG' | 'PQ' | 'Log' | 'SDR', transfer: string) {
  if (hdr === 'SDR') return []
  if (hdr === 'Log' && !/apple[ -]?log/i.test(transfer))
    throw new MediaError('Unknown Log profile. Convert source to Rec.709 first.')
  const profile = hdr === 'HLG' ? 'hlg' : hdr === 'PQ' ? 'pq' : 'apple-log'
  return ['in-' + profile + '.ctf', 'out-rec709.ctf'].map((name) => ({
    name,
    path: fileURLToPath(import.meta.resolve('openfilm/color/transforms/' + name)),
  }))
}
type Transform = ReturnType<typeof displayTransforms>
const displays = new Map<string, Promise<(rgb: Buffer) => void>>()
async function makeDisplay(files: Transform) {
  const { parseColorTransform, bake, sampleBaked } = await colorEngine()
  const ops = await Promise.all(
    files.map(async (f) => parseColorTransform(await fs.readFile(f.path, 'utf8'), f.name)),
  )
  const table = bake(ops.flat(), { size: 65 })
  const sample = [0, 0, 0]
  return (rgb: Buffer) => {
    for (let i = 0; i < rgb.length; i += 3) {
      sampleBaked(table, rgb[i]! / 255, rgb[i + 1]! / 255, rgb[i + 2]! / 255, sample)
      for (let j = 0; j < 3; j++) rgb[i + j] = Math.max(0, Math.min(255, Math.round(sample[j]! * 255)))
    }
  }
}
export function displayMapper(files: Transform) {
  const key = files[0]?.name
  if (!key) return undefined
  const existing = displays.get(key)
  if (existing) return existing
  const ready = makeDisplay(files).catch((error) => {
    displays.delete(key)
    throw error
  })
  displays.set(key, ready)
  return ready
}

interface SeekableGrades {
  gradeRange(time: number[]): { from: number; to: number }
  gradeKey(file: string, luts: string[], fine: boolean, range: { from: number; to: number }): string | null
  gradedCopy(root: string, key: string): string | null
}
// A seekable graded clip already contains the engine's LUT pass. Reuse only a
// cache hit for this exact source revision, cut range and ordered transforms.
export async function gradedFrameSource(
  root: string,
  index: number,
  source: string,
  from: number,
  to: number,
  names: string[],
) {
  const file = join(root, 'assets', 'shot-' + index + extname(source))
  const [linked, original] = await Promise.all([
    fs.stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    }),
    fs.stat(source),
  ])
  if (!linked || linked.dev !== original.dev || linked.ino !== original.ino) return
  const { gradeKey, gradeRange, gradedCopy }: SeekableGrades = await import(
    String('openfilm/kernel/seekable')
  )
  const range = gradeRange([Number(from.toFixed(9)), Number(to.toFixed(9))])
  const key = gradeKey(
    file,
    names.map((name) => join(root, 'looks', name)),
    false,
    range,
  )
  const path = key && gradedCopy(root, key)
  if (path) return { path, origin: range.from }
}

// Same content key and grid as the pinned engine's seekable stageGrade.
// Reuse its exact file when available. A stand-alone cover need not have a film build.
export async function stageCube(
  files: { name: string; text: string }[],
  destination: string,
  filmRoot?: string,
) {
  if (files.length === 1) return fs.writeFile(destination, files[0]!.text)
  const hash = (text: string) => createHash('sha1').update(text).digest('hex').slice(0, 16)
  const key = hash(['65', ...files.map((file) => hash(file.text))].join('\0'))
  if (filmRoot) {
    try {
      await fs.copyFile(join(filmRoot, '.openfilm', 'cache', 'seek', 'grade-' + key + '.cube'), destination)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  let cube = cubeCache.get(key)
  if (!cube) {
    const { parseColorTransform, bake, cubeText } = await colorEngine()
    const ops = files.flatMap((file) => parseColorTransform(file.text, file.name))
    cube = cubeText(bake(ops, { size: 65 }), 'Unreel')
    if (cubeCache.size >= 6) cubeCache.delete(cubeCache.keys().next().value!)
    cubeCache.set(key, cube)
  }
  await fs.writeFile(destination, cube)
}
const cubeCache = new Map<string, string>()

interface Reference {
  name: string
  to: string
  directory: boolean
  added: number
}
interface MediaLinks {
  addLinkedPlaces(files: string[]): void
  mediaReferences(root: string): Reference[]
  changeMediaReferences(root: string, update: (entries: Reference[]) => Reference[]): void
}
const mediaLinks = (): Promise<MediaLinks> => import(String('openfilm/kernel/media-links'))
function unsupportedLink(error: unknown) {
  return [
    'EXDEV',
    'EPERM',
    'EACCES',
    'ENOTSUP',
    'EOPNOTSUPP',
    'ENOSYS',
    'EINVAL',
    'EMLINK',
    'UNKNOWN',
  ].includes((error as NodeJS.ErrnoException).code ?? '')
}
export async function bindSource(root: string, name: string, path: string) {
  const target = join(root, name)
  try {
    await fs.link(path, target)
    return
  } catch (error) {
    if (!unsupportedLink(error)) throw error
  }
  try {
    await fs.symlink(path, target, 'file')
    return
  } catch (error) {
    if (!unsupportedLink(error)) throw error
  }
  // Non-admin Windows accounts and removable drives may support neither link type.
  const to = await realpath(path)
  const links = await mediaLinks()
  links.changeMediaReferences(root, (entries) => [
    ...entries,
    { name, to, directory: false, added: Date.now() },
  ])
}

export function assertLook(check: { ok: boolean; lines: string[] }) {
  const blocking = check.lines.filter((line) =>
    /^! .*?(text cut off|repeated footage|clips overlap|nothing is drawn|one flat color|every frame looks the same)/i.test(
      line,
    ),
  )
  if (!check.ok || blocking.length)
    throw new Error('Film check failed: ' + clean((check.ok ? blocking : check.lines).join(' ')))
}

interface EngineJob {
  root: string
  files: string[]
  render?: { out: string; fps: number; hardware: boolean }
  proxy?: { source: string; height: number }
}
interface EngineOptions {
  signal?: AbortSignal
  onProgress?: (completed: number, total: number) => void
}
type Message = { result: string } | { error: string } | { done: number; total: number }
type FilmPlugin = {
  look: (
    args: string[],
    options: { offline: boolean; count: number },
  ) => Promise<{ ok: boolean; lines: string[] }>
  render: (
    args: string[],
    options: NonNullable<EngineJob['render']> & {
      loudness: number
      signal: AbortSignal
      onProgress: (n: number, total: number) => void
    },
  ) => Promise<{ encoder: string }>
}
type Proxies = {
  ensurePlayback: (root: string, path: string, height: number) => Promise<{ state: string }>
  readyProxy: (root: string, path: string, height: number) => string | null
}
const clean = (message: string) => message.replace(/openfilm/gi, 'engine').slice(-1500)
async function execute(job: EngineJob, signal: AbortSignal) {
  const links = await mediaLinks()
  signal.throwIfAborted()
  links.addLinkedPlaces(job.files)
  if (job.proxy) {
    const { source, height } = job.proxy
    const proxies: Proxies = await import(String('openfilm/kernel/server/proxies'))
    for (;;) {
      signal.throwIfAborted()
      const state = await proxies.ensurePlayback(job.root, source, height)
      if (state.state === 'ready') {
        const path = proxies.readyProxy(job.root, source, height)
        if (path) return path
        throw new Error('Missing playback proxy')
      }
      if (state.state === 'failed') throw new Error('Playback proxy failed')
      await sleep(250, undefined, { signal })
    }
  }
  if (!job.render) throw new Error('No render settings')
  // 0.6.0 look always checks cuts, gaps, shuffled frame determinism, overrides and audio.
  const { look }: Pick<FilmPlugin, 'look'> = await import(new URL('look.mjs', plugin).href)
  const check = await look([job.root], { offline: true, count: 12 })
  assertLook(check)
  signal.throwIfAborted()
  const { render }: Pick<FilmPlugin, 'render'> = await import(new URL('render.mjs', plugin).href)
  signal.throwIfAborted()
  const result = await render([job.root], {
    ...job.render,
    loudness: -14,
    signal,
    onProgress(done, total) {
      process.send?.({ done, total })
    },
  })
  return result.encoder
}
if (process.env.UNREEL_ENGINE_WORKER === '1' && process.send) {
  const controller = new AbortController()
  process.on('message', (job: EngineJob | 'cancel') => {
    if (job === 'cancel') {
      controller.abort()
      // look has no AbortSignal option. Closing its browser releases pending page operations.
      void import(String('openfilm/browser'))
        .then(({ closeBrowsers }: { closeBrowsers: () => Promise<void> }) => closeBrowsers())
        .catch((error) => console.error(clean(String(error))))
      return
    }
    const finish = (message: Message) => process.send?.(message, () => process.disconnect())
    execute(job, controller.signal).then(
      (result) => finish({ result }),
      (error) => finish({ error: clean(String(error)) }),
    )
  })
}

function terminateTree(pid: number) {
  if (process.platform === 'win32') {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return
  }
  // Playwright can start a separate process group. Kill these groups first,
  // then the worker's, without signalling the invoking app.
  const groups = new Set<number>()
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8' }).trim().split('\n')
    const children = new Map<number, number[]>()
    for (const row of rows) {
      const [id, parent, group] = row.trim().split(/\s+/).map(Number)
      if (!id || !parent || !group) continue
      const list = children.get(parent) ?? []
      list.push(id)
      children.set(parent, list)
      if (id === group) groups.add(id)
    }
    const descendants = [pid]
    for (const parent of descendants) descendants.push(...(children.get(parent) ?? []))
    for (const id of descendants.reverse()) if (id !== pid && groups.has(id)) killGroup(id)
  } finally {
    killGroup(pid)
  }
}
function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

export function runEngine(job: EngineJob, options: EngineOptions = {}): Promise<string> {
  const { signal, onProgress } = options
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      UNREEL_ENGINE_WORKER: '1',
      ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }),
      OPENFILM_HOME: join(job.root, '.engine'),
      OPENFILM_NO_BROWSER: '1',
    }
    for (const name of [
      'PATH',
      'HOME',
      'TEMP',
      'TMP',
      'TMPDIR',
      'USERPROFILE',
      'SystemRoot',
      'PATHEXT',
      'ComSpec',
      'WINDIR',
      'SystemDrive',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramData',
      'HOMEDRIVE',
      'HOMEPATH',
      'LOCALAPPDATA',
      'APPDATA',
      'PLAYWRIGHT_BROWSERS_PATH',
    ]) {
      if (process.env[name]) env[name] = process.env[name]
    }
    const worker = fork(new URL(import.meta.url), [], {
      env,
      silent: true,
      detached: process.platform !== 'win32',
      execArgv: import.meta.url.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : [],
    })
    let result: string | undefined,
      failure: string | undefined,
      log = ''
    worker.stdout?.resume()
    worker.stderr?.on('data', (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-1200)
    })
    let timer: NodeJS.Timeout | undefined
    const cancel = () => {
      if (timer) return
      if (worker.connected) worker.send('cancel')
      timer = setTimeout(() => {
        if (!worker.pid || worker.exitCode !== null || worker.signalCode !== null) return
        try {
          terminateTree(worker.pid)
        } catch (error) {
          failure = clean(String(error))
          worker.kill('SIGKILL')
        }
      }, 2000)
    }
    signal?.addEventListener('abort', cancel, { once: true })
    worker.on('message', (message: Message) => {
      if ('done' in message) {
        if (signal?.aborted || failure) return
        try {
          onProgress?.(message.done, message.total)
        } catch (error) {
          failure = clean(String(error))
          cancel()
        }
      } else if ('error' in message) failure = message.error
      else result = message.result
    })
    worker.on('error', (error) => {
      failure = clean(error.message)
    })
    worker.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (signal?.aborted) reject(signal.reason)
      else if (code !== 0 || failure || !result)
        reject(new Error(failure ?? 'Renderer failed: ' + clean(log)))
      else resolve(result)
    })
    worker.send(job)
  })
}
export async function createPlaybackProxy(root: string, source: string, signal?: AbortSignal) {
  if (!/^assets\/shot-\d+\.[a-z0-9]+$/i.test(source) || !isAbsolute(root))
    throw new Error('Invalid project source')
  signal?.throwIfAborted()
  const ref = (await mediaLinks())
    .mediaReferences(root)
    .find((entry) => entry.name === source && !entry.directory)
  const original = await realpath(ref?.to ?? join(root, source))
  return runEngine({ root, files: [original], proxy: { source, height: 720 } }, { signal })
}

// Use frame-to-frame camera movement, not visual activity: a moving subject
// or a smooth pan alone should not cost field of view.
export async function cameraShake(path: string, from: number, to: number, signal?: AbortSignal) {
  const {
    motionOf,
  }: {
    motionOf: (
      file: string,
      opts: { input: string[]; signal?: AbortSignal },
    ) => Promise<{ moves: [number, number, number][] }>
  } = await import(String('openfilm/kernel/stabilize'))
  signal?.throwIfAborted()
  const { moves } = await motionOf(path, {
    input: ['-ss', String(from), '-t', String(Math.min(to - from, 2))],
    signal,
  }).catch((error) => {
    signal?.throwIfAborted()
    throw error
  })
  signal?.throwIfAborted()
  const changes = moves
    .slice(1)
    .map(([x, y], i) => {
      const [px, py] = moves[i]!
      return Math.hypot(x - px, y - py)
    })
    .sort((a, b) => a - b)
  return changes[Math.floor(changes.length * 0.75)] ?? 0
}
