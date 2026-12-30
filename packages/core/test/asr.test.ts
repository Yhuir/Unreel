import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { getEventListeners, once } from 'node:events'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { needsSpeechAsr, onlineAsr, transcribeCatalog } from '../src/asr.js'
import * as whisper from '../src/whisper.js'
import { installVerifiedModel, whisperBinary, whisperTranscribe, ensureWhisperModel } from '../src/whisper.js'
import { compileToOpenFilm, cutsFor } from '../src/compiler.js'
import { EditPlanSchema, TranscriptSchema, type MediaAsset } from '../src/contracts.js'
import { media } from '../src/media.js'
import { renderAndVerify } from '../src/pipeline.js'
import { directEditPlan } from '../src/provider.js'
import { scanDirectory, saveState } from '../src/scanner.js'
import { clip, plan } from './fixtures.js'

const root = await mkdtemp(join(tmpdir(), 'unreel-asr-'))
const directory = join(root, 'private-source')
const path = join(directory, 'private-name.mp4')
const segment = { startSec: 0.25, endSec: 1.25, text: '山间' }
const server = createServer(async (req, res) => {
  const parts: Buffer[] = []
  for await (const chunk of req) parts.push(Buffer.from(chunk))
  last = { url: req.url, headers: req.headers, body: Buffer.concat(parts).toString() }
  if (answer === 'wait') return
  if (answer === 'fail') res.statusCode = 401
  res.write(answer.slice(0, 2))
  res.end(answer.slice(2))
})
let answer = '',
  base = ''
let last: { url?: string; headers: IncomingHttpHeaders; body: string }
let voice: MediaAsset
beforeAll(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('mock server missing')
  base = 'http://127.0.0.1:' + addr.port
  await mkdir(directory)
  await media('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:duration=3',
    '-f',
    'lavfi',
    '-i',
    'sine=f=440:d=1.5,adelay=500:all=1,apad=whole_dur=3',
    '-c:a',
    'aac',
    '-c:v',
    'libx264',
    path,
  ])
  const { size, mtimeMs } = await stat(path)
  voice = clip('a', { path, size, mtimeMs, durationSec: 3, voiceEnergySec: [[0, 2]] })
})
afterAll(async () => {
  server.closeAllConnections()
  server.close()
  await rm(root, { recursive: true, force: true })
})

it('does no provider initialization, audio work or download for scenery, exclusions, cache hits or disabled captions', async () => {
  const assets = [clip('a'), { ...voice, hasAudio: false }, { ...voice, steadyAmbience: true }]
  expect(assets.map(needsSpeechAsr)).toEqual([false, false, false])
  expect(needsSpeechAsr(voice)).toBe(true)
  const transcribe = vi.fn()
  const network = vi.spyOn(globalThis, 'fetch')
  const readProvider = vi.fn(() => ({ transcribe }))
  const o = {
    get asrProvider() {
      return readProvider()
    },
  }
  try {
    expect(
      await transcribeCatalog(
        { directory, assets: [...assets, { ...voice, mark: 'exclude' }, { ...voice, transcript: [] }] },
        o,
      ),
    ).toBeUndefined()
    expect(
      await transcribeCatalog(
        { directory, assets: [voice] },
        {
          captions: false,
          get asrProvider() {
            return readProvider()
          },
        },
      ),
    ).toBeUndefined()
    expect(readProvider).not.toHaveBeenCalled()
    expect(transcribe).not.toHaveBeenCalled()
    expect(network).not.toHaveBeenCalled()
    expect(
      await transcribeCatalog(
        { directory, assets: [voice] },
        { director: 'local', env: { PATH: '', UNREEL_WHISPER_BIN: '' }, modelDir: root },
      ),
    ).toContain('whisper-cli')
    expect(network).not.toHaveBeenCalled()
  } finally {
    network.mockRestore()
  }
})

it('extracts bounded mono WAV, removes it, reuses the project transcript and invalidates a changed source', async () => {
  const project = join(root, 'cache')
  const catalog = await scanDirectory(directory, { project })
  const transcribe = vi.fn(async (wav: string) => {
    const bytes = await readFile(wav)
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF')
    expect(bytes.readUInt16LE(22)).toBe(1)
    expect(bytes.readUInt32LE(24)).toBe(16000)
    return [segment]
  })
  const options = { asrProvider: { transcribe } }
  expect(await transcribeCatalog(catalog, options)).toBeUndefined()
  expect(transcribe).toHaveBeenCalledOnce()
  await expect(stat(transcribe.mock.calls[0]![0])).rejects.toMatchObject({ code: 'ENOENT' })
  await saveState(project, { version: 1, catalog })
  const again = await scanDirectory(directory, { project })
  expect(again.assets[0]?.transcript).toEqual([segment])
  await transcribeCatalog(again, options)
  expect(transcribe).toHaveBeenCalledOnce()
  again.assets[0]!.mtimeMs--
  await saveState(project, { version: 1, catalog: again })
  expect((await scanDirectory(directory, { project })).assets[0]?.transcript).toBeUndefined()
})

const key = 'secret-test-credential'
const env = () => ({
  OPENAI_API_KEY: key,
  OPENAI_BASE_URL: base,
  ANTIGRAVITY_API_KEY: key,
  ANTIGRAVITY_BASE_URL: base,
  GEMINI_BASE_URL: base,
  GEMINI_API_KEY: key,
})
it('uses generic multipart audio with no file path and parses verbose JSON and VTT', async () => {
  answer = JSON.stringify({ segments: [{ start: 0.25, end: 1.25, text: ' 山间 ' }] })
  const asset = { ...voice }
  expect(
    await transcribeCatalog({ directory, assets: [asset] }, { director: 'openai', env: env() }),
  ).toBeUndefined()
  expect(asset.transcript).toEqual([segment])
  expect(last.url).toBe('/audio/transcriptions')
  expect(last.headers.authorization).toBe('Bearer ' + key)
  expect(last.body).toContain('filename="clip.wav"')
  expect(last.body).toContain('verbose_json')
  expect(last.body).toContain('RIFF')
  expect(last.body).not.toMatch(/private-source|private-name|unreel-asr-|secret-test/)
  answer = 'WEBVTT\n\n00:00:00.250 --> 00:00:01.250\n山间\n'
  await expect(onlineAsr('openai', env()).transcribe(path, AbortSignal.timeout(5000))).resolves.toEqual([
    segment,
  ])
})

it.each(['gemini', 'antigravity', 'chat'] as const)(
  'sends inline audio and requests strict sentence JSON over %s',
  async (mode) => {
    const text = JSON.stringify({ segments: [segment] })
    answer = JSON.stringify(
      mode === 'chat'
        ? { choices: [{ message: { content: text } }] }
        : { candidates: [{ content: { parts: [{ text }] } }] },
    )
    const asset = { ...voice }
    await transcribeCatalog(
      { directory, assets: [asset] },
      {
        director: mode === 'gemini' ? 'gemini' : undefined,
        env: { ...env(), ANTIGRAVITY_API_PROTOCOL: mode === 'chat' ? 'openai' : 'gemini' },
      },
    )
    expect(asset.transcript).toEqual([segment])
    if (mode === 'chat') {
      expect(last.url).toBe('/chat/completions')
      expect(last.body).toContain('input_audio')
      expect(last.headers.authorization).toBe('Bearer ' + key)
    } else {
      expect(last.url).toBe('/models/gemini-2.5-flash:generateContent')
      expect(last.body).toContain('"mimeType":"audio/wav"')
      expect(last.headers['x-goog-api-key']).toBe(key)
    }
    expect(last.body).toContain('UklGR')
    expect(last.body).toContain('"additionalProperties":false')
    expect(last.body).not.toMatch(/private-source|private-name|unreel-asr-|secret-test/)
  },
)
it('redacts upstream failures, treats timeout as optional and propagates cancellation', async () => {
  const provider = onlineAsr('openai', env())
  for (answer of ['fail', key, JSON.stringify({ segments: [{ start: 0, end: 1, text: key }] })]) {
    await expect(provider.transcribe(path, AbortSignal.timeout(3000))).rejects.toThrow(
      /^Speech transcription failed$/,
    )
  }
  answer = 'wait'
  const options = { asrProvider: provider, asrTimeoutMs: 350 }
  expect(await transcribeCatalog({ directory, assets: [voice] }, options)).toContain('超时')
  const c = new AbortController()
  const request = once(server, 'request')
  const result = transcribeCatalog(
    { directory, assets: [voice] },
    { ...options, asrTimeoutMs: 5000, signal: c.signal },
  )
  await request
  c.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  expect(voice.transcript).toBeUndefined()
})

it('checks streamed bytes and SHA-256 before publishing and verifies cached weights', async () => {
  const dir = join(root, 'weights')
  await mkdir(dir)
  const file = join(dir, 'ggml-base.bin')
  answer = 'weights'
  const model = { url: base, bytes: 7, sha256: createHash('sha256').update(answer).digest('hex') }
  const install = () => installVerifiedModel(file, model, AbortSignal.timeout(3000))
  expect(await install()).toBe(file)
  expect(await readFile(file, 'utf8')).toBe(answer)
  await expect(ensureWhisperModel({ modelDir: dir })).rejects.toThrow('size')
  await writeFile(file, 'changed')
  await expect(install()).rejects.toThrow('SHA-256')
  await rm(file)
  answer = 'changed'
  await expect(install()).rejects.toThrow('SHA-256')
  answer = 'too long'
  await expect(install()).rejects.toThrow('size limit')
  expect(await readdir(dir)).toEqual([])
})

it.runIf(process.platform !== 'win32')(
  'runs native CLI arguments, maps millisecond offsets and kills descendants on abort',
  async () => {
    const bin = join(root, 'whisper-cli')
    const wav = join(root, 'voice.wav')
    await writeFile(
      bin,
      `#!/bin/sh
printf '%s\\n' "$@" > "${wav}.args"
echo '{"transcription":[{"offsets":{"from":250,"to":1250},"text":"山间"}]}' > "${wav}.json"
`,
      { mode: 0o700 },
    )
    expect(await whisperBinary(root, { PATH: root })).toBe(bin)
    expect(await whisperTranscribe(bin, 'model', wav, AbortSignal.timeout(2000))).toEqual([segment])
    expect(await readFile(wav + '.args', 'utf8')).toMatch(/-t\n\d+\n-l\nauto\n--prompt\n.*简体中文.*\n-oj/)
    await writeFile(
      bin,
      `#!/bin/sh
sleep 20 &
echo $! > "${wav}.pid"
wait
`,
    )
    const c = new AbortController()
    const result = whisperTranscribe(bin, 'model', wav, c.signal)
    await vi.waitFor(() => stat(wav + '.pid'))
    const pid = Number(await readFile(wav + '.pid', 'utf8'))
    c.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
  },
)

it('keeps both director and final beat cuts out of complete sentences', async () => {
  const sentences = [
    { startSec: 0.35, endSec: 2.85, text: '第一句' },
    { startSec: 3.1, endSec: 5.9, text: '第二句' },
  ]
  const assets = ['a', 'b'].map((id) => clip(id, { transcript: sentences, bestSec: 3, fps: 60 }))
  const catalog = { directory, assets }
  const edit = await directEditPlan(catalog, { director: 'local', captions: true, durationSec: 6 })
  expect(edit.captions).toBe(true)
  expect(JSON.stringify(edit)).not.toMatch(/第一句|startSec|transcript/)
  for (const { from, to, speed } of cutsFor(edit, catalog)) {
    expect(speed).toBe(1)
    expect(sentences.some((s) => s.startSec >= from && s.endSec <= to)).toBe(true)
    expect(sentences.some((s) => [from, to].some((t) => t > s.startSec && t < s.endSec))).toBe(false)
    expect(to).toBeLessThanOrEqual(6)
  }
  const speechEnd = clip('a', { transcript: [{ ...segment, startSec: 1.5, endSec: 2.24 }] })
  const offbeat = { ...plan, shots: plan.shots.map((s) => ({ ...s, outSec: 2.3 })) }
  expect(cutsFor(offbeat, { directory, assets: [speechEnd, clip('b')] })[0]!.to).toBeCloseTo(2.3)
})

it('writes one film-relative track, escapes hostile cue text, wraps bilingual pages and suppresses competing notes', async () => {
  const text =
    '<script>x</script> -->\n\n00:00.000 --> 99:00.000\n<unclosed ' +
    '黄石公园'.repeat(12) +
    ' long English words'.repeat(4)
  const assets = Array.from('abcdefg', (id) => ({
    ...voice,
    id,
    durationSec: 10,
    transcript: [{ startSec: 1, endSec: 3, text: id === 'a' ? text : 'speech-' + id }],
  }))
  expect(TranscriptSchema.safeParse(assets[0]!.transcript).success).toBe(true)
  const catalog = { directory, assets }
  const edit = EditPlanSchema.parse({
    ...plan,
    previewHook: true,
    captions: true,
    shots: assets.slice(0, 5).map(({ id }, i) => ({
      clipId: id,
      slotId: id,
      inSec: 0.5,
      outSec: i === 0 ? 8.5 : 4.5,
      speed: i === 0 ? 2 : 1,
      ...(i === 0 && { layout: 'split-2', companionClipIds: ['g'], note: { text: '不应出现' } }),
    })),
  })
  const film = await compileToOpenFilm(catalog, edit, { project: root })
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  expect(html.match(/<track /g)).toHaveLength(1)
  expect(html).toMatch(/<section>\s*<track kind="captions" src="captions.vtt"[^>]*>\s*<\/section>/)
  expect(html).not.toContain('note-0')
  expect(html).toContain('"volume":[')
  const vtt = await readFile(join(film.root, 'captions.vtt'), 'utf8')
  expect(vtt).toContain('WEBVTT\n\nSTYLE\n::cue')
  expect(vtt).toContain('background: transparent')
  expect(vtt).toContain('text-shadow:')
  expect(vtt).not.toMatch(/<script|<unclosed|speech-g/)
  expect(vtt).toContain('&lt;script&gt;')
  expect(vtt).toContain('--&gt;')
  const { readVtt }: { readVtt(s: string): { cues: { start: number; end: number; text: string }[] } } =
    await import(String('openfilm/kernel/webvtt'))
  const { cues } = readVtt(vtt)
  expect(film.previewDurationSec).toBeGreaterThan(0)
  expect(cues[0]!.start).toBeCloseTo(film.previewDurationSec + 0.25)
  expect(cues.at(-5)!.end).toBeCloseTo(film.previewDurationSec + 1.25)
  expect(cues.at(-4)!.start).toBeCloseTo(film.starts[1]! + 0.5)
  expect(cues.length).toBeGreaterThan(6)
  expect(vtt.match(/-->/g)).toHaveLength(cues.length)
  for (const [i, cue] of cues.entries()) {
    expect(cue.start).toBeGreaterThanOrEqual(cues[i - 1]?.end ?? 0)
    expect(cue.text.split('\n').length).toBeLessThanOrEqual(2)
    expect(cue.text).not.toMatch(/[\p{Script=Han}]{19}/u)
  }
  const off = await compileToOpenFilm(catalog, { ...edit, captions: false }, { project: root })
  expect(await readdir(off.root)).not.toContain('captions.vtt')
  expect(await readFile(join(off.root, 'film.html'), 'utf8')).toContain('note-0')
})

const longLine = '中'.repeat(199) + '🌄' + '文'.repeat(100)
const irregular = [
  { startSec: 1, endSec: 1.5, text: ' 第二段 ' },
  { startSec: 0.1, endSec: 0.2, text: 'covered' },
  { startSec: -0.2, endSec: 1.02, text: '  第\u0000一\t   段 ' },
  { startSec: 1.5, endSec: 1.75, text: '  \n\u0007' },
  { startSec: 1.6, endSec: 1.6, text: 'zero' },
  { startSec: 1.75, endSec: 2.75, text: longLine },
]
const expected = [
  { startSec: 0, endSec: 1.02, text: '第 一 段' },
  { startSec: 1.02, endSec: 1.5, text: '第二段' },
  { startSec: 1.75, endSec: 1.75 + 199 / 300, text: '中'.repeat(199) },
  { startSec: 1.75 + 199 / 300, endSec: 2.75, text: '🌄' + '文'.repeat(100) },
]

it.each(['openai', 'gemini'] as const)(
  'repairs unordered, empty, overlapping and long %s sentences before strict validation',
  async (director) => {
    const response = (segments: typeof irregular) =>
      JSON.stringify(
        director === 'openai'
          ? { segments: segments.map(({ text, startSec: start, endSec: end }) => ({ text, start, end })) }
          : { candidates: [{ content: { parts: [{ text: JSON.stringify({ segments }) }] } }] },
      )
    answer = response(irregular)
    const asset = { ...voice }
    expect(await transcribeCatalog({ directory, assets: [asset] }, { director, env: env() })).toBeUndefined()
    expect(asset.transcript).toEqual(expected)
    expect(TranscriptSchema.parse(asset.transcript)).toEqual(expected)
    // A leaked key must still be rejected even if normalization would discard the row.
    answer = response([...irregular, { startSec: 1, endSec: 1, text: key }])
    await expect(onlineAsr(director, env()).transcribe(path, AbortSignal.timeout(3000))).rejects.toThrow(
      /^Speech transcription failed$/,
    )
  },
)

it('releases abort listeners immediately on spawn error', async () => {
  const signal = new AbortController().signal
  await expect(whisperTranscribe(join(root, 'no-such-binary'), 'model', path, signal)).rejects.toMatchObject({
    code: 'ENOENT',
  })
  expect(getEventListeners(signal, 'abort')).toHaveLength(0)
})

it.runIf(process.platform !== 'win32')(
  'normalizes whisper-cli offsets and passes only runtime environment overrides',
  async () => {
    const bin = join(root, 'native-cli')
    const vars = {
      PATH: root,
      TEMP: 'tmp-a',
      TMP: 'tmp-b',
      USERPROFILE: 'profile',
      LOCALAPPDATA: 'local',
      WINDIR: 'windows',
      SystemDrive: 'C:',
    }
    const transcription = irregular.map(({ startSec, endSec, text }) => ({
      offsets: { from: startSec * 1000, to: endSec * 1000 },
      text,
    }))
    const dump = join(root, 'environment.json')
    await writeFile(
      bin,
      `#!${process.execPath}
const fs=require('node:fs')
fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env))
fs.writeFileSync(process.argv.at(-1)+'.json',JSON.stringify(${JSON.stringify({ transcription })}))
`,
      { mode: 0o700 },
    )
    const asset = { ...voice }
    const model = vi.spyOn(whisper, 'ensureWhisperModel').mockResolvedValue('model')
    try {
      const env = { ...vars, UNREEL_WHISPER_BIN: bin, OPENAI_API_KEY: key, USER_SECRET: 'hidden' }
      expect(
        await transcribeCatalog(
          { directory, assets: [asset] },
          { asrProvider: 'local-whisper', modelDir: root, env },
        ),
      ).toBeUndefined()
      expect(model).toHaveBeenCalledOnce()
      expect(asset.transcript).toEqual(expected)
    } finally {
      model.mockRestore()
    }
    const childEnv = JSON.parse(await readFile(dump, 'utf8'))
    expect(childEnv).toMatchObject(vars)
    expect(childEnv).not.toHaveProperty('OPENAI_API_KEY')
    expect(childEnv).not.toHaveProperty('USER_SECRET')
    expect(Object.values(childEnv)).not.toContain('undefined')
  },
)

it('rejects an HTTP downgrade after a model redirect, including HTTPS to loopback', async () => {
  const dir = join(root, 'redirect')
  await mkdir(dir)
  const file = join(dir, 'ggml-base.bin')
  const model = {
    url: 'https://models.invalid/base',
    bytes: 7,
    sha256: createHash('sha256').update('weights').digest('hex'),
  }
  const spy = vi.spyOn(globalThis, 'fetch')
  try {
    for (const url of [base, 'http://models.invalid/weights']) {
      const response = new Response('weights')
      Object.defineProperty(response, 'url', { value: url })
      spy.mockResolvedValueOnce(response)
      await expect(installVerifiedModel(file, model, AbortSignal.timeout(3000))).rejects.toThrow(
        'download rejected',
      )
      expect(await readdir(dir)).toEqual([])
    }
  } finally {
    spy.mockRestore()
  }
})

it('uses only WebVTT escapes and reports whether a visible track was actually compiled', async () => {
  const compile = (text: string) =>
    compileToOpenFilm(
      { directory, assets: ['a', 'b'].map((id) => ({ ...voice, id, transcript: [{ ...segment, text }] })) },
      { ...plan, captions: true },
      { project: root },
    )
  const empty = await compile(' \t\n\u0000\u0001')
  expect(empty.hasCaptions).toBe(false)
  expect(await readdir(empty.root)).not.toContain('captions.vtt')
  const quote = await compile(`"It's" <sun> & sky`)
  expect(quote.hasCaptions).toBe(true)
  const vtt = await readFile(join(quote.root, 'captions.vtt'), 'utf8')
  expect(vtt).toContain(`"It's" &lt;sun&gt; &amp; sky`)
  expect(vtt).not.toMatch(/&quot;|&#39;/)
})

it('renders long single speech intervals with internal pauses using bounded 12 dB volume ramps across a music bridge', async () => {
  const word = join(root, 'word.aiff')
  if (process.platform === 'darwin')
    execFileSync('/usr/bin/say', ['-v', 'Samantha', '-r', '185', '-o', word, 'Hello there.'])
  // Use separated voice bursts on macOS and a pulsed tone where say is not available.
  const source =
    process.platform === 'darwin' ? ['-i', word] : ['-f', 'lavfi', '-i', 'sine=frequency=350:duration=0.7']
  const assets: MediaAsset[] = []
  for (const id of ['a', 'b']) {
    const path = join(root, id + '.mp4')
    await media('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=24:duration=10',
      ...source,
      '-af',
      'atrim=duration=1,aresample=48000,apad=whole_dur=2.5,aloop=loop=3:size=120000',
      '-t',
      '10',
      '-c:a',
      'aac',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ])
    const { size, mtimeMs } = await stat(path)
    assets.push(
      clip(id, {
        path,
        size,
        mtimeMs,
        durationSec: 10,
        voiceEnergySec: [[0, 9]],
        transcript: id === 'a' ? [] : [{ startSec: 0, endSec: 9, text: 'Hello there.' }],
      }),
    )
  }
  const { log } = await media('ffmpeg', [
    '-i',
    assets[0]!.path,
    '-vn',
    '-af',
    'silencedetect=n=-48dB:d=1.2',
    '-f',
    'null',
    '-',
  ])
  expect(log.match(/silence_start:/g)?.length).toBeGreaterThanOrEqual(3)
  const edit = {
    ...plan,
    captions: true,
    targetFps: 24 as const,
    shots: plan.shots.map((s) => ({ ...s, outSec: 10 })),
    musicCues: [{ slotId: 'b', trackId: 'coexistenz' }],
  }
  const film = await compileToOpenFilm({ directory, assets }, edit, { project: root })
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  const music = html.split('\n').filter((line) => line.includes('data-sound-role="music"'))
  expect(music).toHaveLength(2)
  for (const line of music) {
    expect(line).toContain('"volume":[[0,0.2512]')
    expect(line).not.toContain('"duck"')
  }
  expect(music[0]).toContain('"fade":[0.02,1.2]')
  expect(music[1]).toContain('"fade":[1.1,0.85]')
  const quality = await renderAndVerify(film, { out: join(root, 'pauses.mp4') })
  expect(quality.lookPassed).toBe(true)
  expect(quality.blackFrames).toBe(0)
  expect(quality.peakDbtp).toBeLessThanOrEqual(-1)
})
