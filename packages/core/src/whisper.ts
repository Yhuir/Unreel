import { runtimeEnvironment, terminateTree } from './process-tree.js'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, lstat, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { z } from 'zod'

const base = {
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
  sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
  bytes: 147951465,
}

function allowedModelUrl(url: string, source: string) {
  if (!URL.canParse(url)) return false
  const target = new URL(url)
  return (
    target.protocol === 'https:' ||
    (target.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) &&
      target.origin === new URL(source).origin)
  )
}

export async function installVerifiedModel(file: string, model: typeof base, signal: AbortSignal) {
  signal.throwIfAborted()
  const existing = await lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e
    return undefined
  })
  const hash = createHash('sha256')
  if (existing) {
    if (!existing.isFile() || existing.size !== model.bytes) throw new Error('Invalid model size')
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
    if (hash.digest('hex') !== model.sha256) throw new Error('Invalid model SHA-256')
    return file
  }
  const tmp = file + '.' + randomUUID() + '.part'
  try {
    if (!allowedModelUrl(model.url, model.url)) throw new Error('Model download rejected')
    const response = await fetch(model.url, { signal })
    if (
      !response.ok ||
      !response.body ||
      !allowedModelUrl(response.url, model.url) ||
      Number(response.headers.get('content-length')) > model.bytes
    ) {
      await response.body?.cancel()
      throw new Error('Model download rejected')
    }
    let n = 0
    const output = await open(tmp, 'wx', 0o600)
    try {
      for await (const data of response.body) {
        signal.throwIfAborted()
        n += data.byteLength
        if (n > model.bytes) throw new Error('Model exceeds size limit')
        hash.update(data)
        await output.writeFile(data, { signal })
      }
    } finally {
      await output.close()
    }
    if (n !== model.bytes || hash.digest('hex') !== model.sha256) throw new Error('Invalid model SHA-256')
    signal.throwIfAborted()
    await rename(tmp, file)
    return file
  } finally {
    await rm(tmp, { force: true })
  }
}

export async function ensureWhisperModel({ modelDir, signal }: { modelDir: string; signal?: AbortSignal }) {
  signal?.throwIfAborted()
  await mkdir(modelDir, { recursive: true, mode: 0o700 })
  const deadline = AbortSignal.timeout(300000)
  return installVerifiedModel(
    join(modelDir, 'ggml-base.bin'),
    base,
    signal ? AbortSignal.any([signal, deadline]) : deadline,
  )
}

export async function whisperBinary(modelDir: string, env: NodeJS.ProcessEnv) {
  const name = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'
  const paths = [
    env.UNREEL_WHISPER_BIN,
    join(modelDir, 'bin', name),
    ...(env.PATH ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, name)),
  ]
  for (const path of paths) {
    if (!path) continue
    try {
      await access(path, constants.X_OK)
      if ((await stat(path)).isFile()) return resolve(path)
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
}

const result = z.object({
  transcription: z
    .array(
      z.object({
        offsets: z.object({ from: z.number(), to: z.number() }),
        text: z.string(),
      }),
    )
    .max(2048),
})

export async function whisperTranscribe(
  bin: string,
  model: string,
  wav: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
) {
  signal.throwIfAborted()
  const win = process.platform === 'win32'
  const args = [
    '-m',
    model,
    '-f',
    wav,
    '-t',
    String(Math.min(8, availableParallelism())),
    '-l',
    'auto',
    '--prompt',
    '以下是简体中文的转写。',
    '-oj',
    '-of',
    wav,
  ]
  await new Promise<void>((done, fail) => {
    const child = spawn(bin, args, {
      stdio: 'ignore',
      detached: !win,
      windowsHide: true,
      env: runtimeEnvironment(env),
    })
    function stop() {
      if (!child.pid) return
      try {
        terminateTree(child.pid)
      } catch {
        child.kill('SIGKILL')
      }
    }
    const cleanup = () => signal.removeEventListener('abort', stop)
    signal.addEventListener('abort', stop, { once: true })
    child.once('error', (error) => {
      cleanup()
      fail(signal.aborted ? signal.reason : error)
    })
    child.once('close', (code) => {
      cleanup()
      if (signal.aborted) fail(signal.reason)
      else if (code !== 0) fail(new Error('Whisper failed'))
      else done()
    })
  })
  const file = wav + '.json'
  if ((await stat(file)).size > 4 * 1024 * 1024) throw new Error('Whisper output too large')
  const parsed = result.parse(JSON.parse(await readFile(file, { encoding: 'utf8', signal })))
  return parsed.transcription.map(({ offsets, text }) => ({
    startSec: offsets.from / 1000,
    endSec: offsets.to / 1000,
    text,
  }))
}
