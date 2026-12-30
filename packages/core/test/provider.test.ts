import { createServer, type IncomingHttpHeaders } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { catalog, plan } from './fixtures.js'
import { directEditPlan } from '../src/provider.js'
import { media } from '../src/media.js'

const root = await mkdtemp(join(tmpdir(), 'unreel-http-'))
const requests: { url?: string; headers: IncomingHttpHeaders; payload: string }[] = []
const open = (result: unknown) =>
  JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] })
const gemini = JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }] })
let responses: (string | number | 'hang')[] = []
let base: string
const server = createServer(async (req, res) => {
  const reply = responses.shift() ?? 500
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  requests.push({ url: req.url, headers: req.headers, payload: Buffer.concat(chunks).toString() })
  if (reply === 'hang') return
  res.setHeader('content-type', 'application/json')
  if (typeof reply === 'number') {
    res.statusCode = reply
    res.end('secret error message')
  } else res.end(reply)
})
beforeAll(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('HTTP server failed')
  base = 'http://127.0.0.1:' + address.port + '/v1'
  const { data } = await media('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=480x90',
    '-frames:v',
    '1',
    '-c:v',
    'mjpeg',
    '-f',
    'image2pipe',
    '-',
  ])
  const image = join(root, 'thumb.jpg')
  await writeFile(image, data)
  for (const asset of catalog.assets) asset.thumbnail = asset.mark === 'exclude' ? 'never-read' : image
})
afterAll(async () => {
  server.closeAllConnections()
  server.close()
  await rm(root, { recursive: true, force: true })
})
beforeEach(() => {
  requests.length = 0
  responses = []
})
const env = () => ({
  ANTIGRAVITY_API_KEY: 'sample-secret',
  ANTIGRAVITY_BASE_URL: base + '/',
  ANTIGRAVITY_MODEL_L2: 'director-v2',
})

it('uses the priority provider for OpenAI vision, retries transient HTTP failures and validates each level', async () => {
  responses = [429, 503, open({ clipIds: ['b'] }), open(plan)]
  const output = await directEditPlan(catalog, {
    env: { ...env(), GEMINI_API_KEY: 'unused', ANTIGRAVITY_MODEL_L1: 'shortlist' },
  })
  expect(output).toEqual(plan)
  expect(requests).toHaveLength(4)
  expect(requests[0]!.payload).toContain('"model":"shortlist"')
  const prompt = (i: number): string => JSON.parse(requests[i]!.payload).messages[0].content[0].text
  expect(prompt(2)).toContain('l1-curation')
  expect(prompt(2)).toContain('Favor geography')
  expect(prompt(2)).not.toMatch(/magazine-splits|typography-and-copy/)
  const req = requests[3]!
  expect(req.url).toBe('/v1/chat/completions')
  expect(req.headers.authorization).toBe('Bearer sample-secret')
  expect(req.payload).toContain('"model":"director-v2"')
  expect(req.payload.match(/data:image\/jpeg;base64,/g)).toHaveLength(2)
  expect(req.payload).toContain('beatsSec')
  expect(prompt(3)).toContain('editorial-director')
  expect(prompt(3)).not.toContain('l1-curation')
  expect(req.payload).not.toMatch(/private|GPS-family|sample-secret|never-read|2024-05-12/)
})
it('injects the selected scene and photo instructions using only L2 candidates', async () => {
  const assets = catalog.assets.map((a) => a.id === 'b' ? { ...a, kind: 'photo' as const } : a)
  const options = {
    env: { ...env(), ANTIGRAVITY_MODEL_L1: 'shortlist' },
    scenePreset: 'urban-doc' as const,
    allowSplits: false,
  }
  responses = [open({ clipIds: ['b'] }), open(plan)]
  expect(await directEditPlan({ ...catalog, assets }, options)).toMatchObject({
    scenePreset: 'urban-doc',
    gradeId: 'crisp-urban',
    musicTrackId: 'street-at-night',
    copyMode: 'minimal',
  })
  const first: string = JSON.parse(requests[0]!.payload).messages[0].content[0].text
  const second: string = JSON.parse(requests[1]!.payload).messages[0].content[0].text
  expect(first).toContain('Favor clean geometry')
  expect(first).not.toContain('Photo rhythm')
  expect(second).toContain('Cut on crossings')
  expect(second).toContain('## Photo rhythm')
  expect(second).not.toMatch(/magazine-splits|typography-and-copy/)
})
it.each(['gemini', 'antigravity'] as const)('speaks Gemini over HTTP with %s', async (director) => {
  responses = [gemini]
  const result = await directEditPlan(catalog, {
    director,
    env: {
      ...env(),
      ANTIGRAVITY_API_PROTOCOL: 'gemini',
      GEMINI_API_KEY: 'direct',
      GEMINI_BASE_URL: base,
      GEMINI_MODEL: 'director-v2',
    },
  })
  expect(result).toEqual(plan)
  expect(requests[0]!.url).toBe('/v1/models/director-v2:generateContent')
  expect(requests[0]!.headers['x-goog-api-key']).toBe(director === 'gemini' ? 'direct' : 'sample-secret')
  expect(requests[0]!.payload).toContain('"inlineData"')
  expect(requests[0]!.payload).toContain('"responseMimeType":"application/json"')
})
it('supports direct OpenAI configuration', async () => {
  responses = [open(plan)]
  expect(await directEditPlan(catalog, { env: { OPENAI_API_KEY: 'o', OPENAI_BASE_URL: base } })).toEqual(plan)
  expect(requests[0]!.headers.authorization).toBe('Bearer o')
})
it('rejects malformed protocol and edit responses without fallback or authentication leaks', async () => {
  responses = [401, 'broken', '{"choices":[{"message":{"content":"oops"}}]}', open({ ...plan, shots: [] })]
  await expect(directEditPlan(catalog, { env: env() })).rejects.toThrow(/^Director HTTP 401$/)
  for (let i = 0; i < 2; i++)
    await expect(directEditPlan(catalog, { env: env() })).rejects.toThrow('Invalid director JSON')
  await expect(directEditPlan(catalog, { env: env() })).rejects.toThrow('shots')
  expect(requests).toHaveLength(4)
})
it('times out with bounded retries and propagates cancellation', async () => {
  responses = ['hang', 'hang', 'hang']
  await expect(directEditPlan(catalog, { env: env(), timeoutMs: 100 })).rejects.toThrow('timeout')
  expect(requests).toHaveLength(3)
  const controller = new AbortController()
  responses = ['hang']
  const received = once(server, 'request')
  const result = directEditPlan(catalog, { env: env(), signal: controller.signal })
  await received
  controller.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
})
it('rejects missing or unsafe endpoints and keys before sending data', async () => {
  for (const config of [
    {},
    { ANTIGRAVITY_API_KEY: 'a' },
    { ...env(), ANTIGRAVITY_API_PROTOCOL: 'other' },
    { ...env(), ANTIGRAVITY_BASE_URL: 'http://example.org' },
  ]) {
    await expect(directEditPlan(catalog, { env: config, director: 'antigravity' })).rejects.toThrow()
  }
  expect(requests).toHaveLength(0)
})
it('ignores thinking and non-text parts, parses one fenced JSON block, rejects trailing prose', async () => {
  const fence = '\x60\x60\x60'
  const body = JSON.stringify(plan)
  const block = '  ' + fence + 'json\r\n' + body + '\r\n' + fence + '  '
  const gem = (parts: unknown[]) => JSON.stringify({ candidates: [{ content: { parts } }] })
  const wrapped = (content: string) => JSON.stringify({ choices: [{ message: { content } }] })
  responses = [
    gem([
      { text: 'private analysis', thought: true },
      { thoughtSignature: 'abc' },
      { text: block.slice(0, 22) },
      { text: block.slice(22) },
    ]),
    wrapped(block),
    wrapped(block + ' extra'),
    gem([{ thought: true, text: body }]),
  ]
  const options = { env: { ...env(), ANTIGRAVITY_API_PROTOCOL: 'gemini' } }
  expect(await directEditPlan(catalog, options)).toEqual(plan)
  expect(await directEditPlan(catalog, { env: env() })).toEqual(plan)
  await expect(directEditPlan(catalog, { env: env() })).rejects.toThrow('Invalid director JSON')
  await expect(directEditPlan(catalog, options)).rejects.toThrow('Invalid director JSON')
})
it('limits L2 images, accepts an empty batch, preserves locked clips and reports orientation', async () => {
  const extras = Array.from({ length: 71 }, (_, i) => ({
    ...catalog.assets[1]!,
    id: 'id-' + i,
    sharpness: 0.25,
  }))
  const assets = [
    ...extras,
    {
      ...catalog.assets[0]!,
      width: 360,
      height: 640,
      sharpness: 0,
      voiceEnergySec: [[0, 1] as [number, number]],
    },
    catalog.assets[1]!,
  ]
  const batch = (n: number) =>
    open({
      clipIds: assets
        .slice(n, n + 24)
        .filter((a) => a.id !== 'a')
        .map((a) => a.id),
    })
  responses = [batch(0), open({ clipIds: [] }), batch(48), batch(72), open(plan)]
  const result = await directEditPlan({ ...catalog, assets }, { env: env() })
  expect(result).toEqual(plan)
  expect(requests).toHaveLength(5)
  const payload = requests[4]!.payload
  expect(payload.match(/data:image\/jpeg;base64,/g)).toHaveLength(24)
  expect(payload).toContain('portrait')
  expect(payload).toContain('voiceSegmentCount')
  expect(payload).not.toContain('id-34')
})
it('fails before L2 when the global shortlist has fewer than two eligible assets', async () => {
  responses = [open({ clipIds: [] })]
  await expect(directEditPlan(catalog, { env: { ...env(), ANTIGRAVITY_MODEL_L1: 'first' } })).rejects.toThrow(
    'two eligible',
  )
  expect(requests).toHaveLength(1)
})
it('keeps all locked metadata even if the locks alone exceed the image limit', async () => {
  const assets = Array.from({ length: 26 }, (_, i) => ({ ...catalog.assets[0]!, id: 'lock-' + i }))
  const all = { ...plan, shots: assets.map((a) => ({ ...plan.shots[0]!, slotId: a.id, clipId: a.id })) }
  responses = [open({ clipIds: [] }), open({ clipIds: [] }), open(all)]
  const result = await directEditPlan({ ...catalog, assets }, { env: env() })
  expect(result.shots.map((s) => s.clipId)).toEqual(assets.map((a) => a.id))
  expect(requests[2]!.payload).toContain('lock-25')
  expect(requests[2]!.payload.match(/data:image\/jpeg;base64,/g)).toHaveLength(24)
})

it('sends only the selected local timing metadata to the cloud director', async () => {
  const track = {
    id: 'local-selected',
    title: 'private birthday',
    path: '/private/party.wav',
    size: 4000,
    mtimeMs: 1234,
    bpm: 96,
    durationSec: 18,
    beatsSec: [0, 0.625, 1.25],
    sections: { intro: 0, build: 4, climax: 10, outro: 15 },
  }
  const expected = { ...plan, musicTrackId: track.id }
  responses = [JSON.stringify({ plan: expected, credits: 0 })]
  const result = await directEditPlan(
    { ...catalog, customTracks: [track] },
    {
      director: 'cloud',
      musicTrackId: track.id,
      cloud: { url: base.slice(0, -3), token: 'token', idempotencyKey: 'custom' },
    },
  )
  expect(result).toEqual(expected)
  const payload = requests[0]!.payload
  expect(JSON.parse(payload).musicMeta).toEqual({
    id: track.id,
    bpm: 96,
    durationSec: 18,
    sections: track.sections,
  })
  expect(payload).not.toMatch(/private|party|beatsSec|mtimeMs|customTracks/)
})

it('sends only speech boundaries and snaps the online result without sharing the transcript', async () => {
  responses = [open({ ...plan, captions: false })]
  const assets = catalog.assets.map((a) => ({
    ...a,
    transcript: [{ startSec: 1, endSec: 2.5, text: 'private spoken name' }],
  }))
  const output = await directEditPlan({ ...catalog, assets }, { env: env(), captions: true })
  expect(output.captions).toBe(true)
  expect(output.shots[0]).toMatchObject({ inSec: 0.5, outSec: 2.5 })
  const request = JSON.parse(requests[0]!.payload)
  const prompt = request.messages[0].content[0].text
  expect(prompt).toContain('"speechSpans":[[1,2.5]]')
  expect(prompt).not.toMatch(/private spoken name|GPS-family/)
})
