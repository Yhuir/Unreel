import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'

const root = fileURLToPath(new URL('../packages/core/assets/cinematic-memories/', import.meta.url))
const tracks = JSON.parse(await readFile(join(root, 'music-manifest.json'), 'utf8'))
const dir = join(root, 'music')
const verify = process.argv.includes('--verify')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const tools = { timeout: 120000, windowsHide: true, encoding: 'utf8' }
const maxDownload = 256 * 1024 * 1024
async function readDownload(response) {
  if (!response.body) throw new Error('Empty music download')
  if (Number(response.headers.get('content-length')) > maxDownload) {
    await response.body.cancel()
    throw new Error('Music download exceeds 256 MiB')
  }
  const chunks = []
  let size = 0
  // Exiting the async iterator also cancels a chunked or incorrectly sized response.
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxDownload) throw new Error('Music download exceeds 256 MiB')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

async function download(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const signal = AbortSignal.timeout(300000)
    let next = new URL(url)
    try {
      for (let count = 0; count <= 5; count++) {
        if (next.protocol !== 'https:') throw new Error('Expected HTTPS')
        const response = await fetch(next, {
          signal,
          redirect: 'manual',
          headers: { 'User-Agent': 'Unreel/2.0 (desktop music asset builder)' },
        })
        if (response.status === 200) return await readDownload(response)
        await response.body?.cancel()
        const location = response.headers.get('location')
        if (response.status >= 300 && response.status < 400 && location) {
          next = new URL(location, next)
          continue
        }
        if (response.status === 429 || response.status >= 500)
          throw new Error('Temporarily unavailable: ' + response.status)
        throw new Error('Download failed: ' + response.status)
      }
      throw new Error('Too many redirects')
    } catch (error) {
      if (
        attempt === 2 ||
        !(signal.aborted || error instanceof TypeError || error.message.startsWith('Temporarily'))
      )
        throw error
      await delay(2000 * (attempt + 1))
    }
  }
}
function probe(path, track) {
  const {
    streams: [a],
  } = JSON.parse(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a:0', '-show_streams', '-of', 'json', path],
      tools,
    ),
  )
  if (
    a?.codec_name !== 'aac' ||
    a.sample_rate !== '48000' ||
    a.channels !== 2 ||
    !(Math.abs(Number(a.duration) - track.durationSec) < 0.08)
  )
    throw new Error('Invalid music asset: ' + track.id)
}
async function build(url, group) {
  const missing = []
  for (const track of group) {
    const out = join(dir, track.id + '.m4a')
    const stamp = out + '.sha256'
    if (existsSync(out) && existsSync(stamp)) {
      const checksum = sha(await readFile(out))
      if ((await readFile(stamp, 'utf8')) === track.sourceSha256 + ' ' + checksum) {
        try {
          probe(out, track)
          console.log('Verified', track.id, checksum)
          continue
        } catch (error) {
          if (verify || error.code === 'ENOENT' || error.code === 'EACCES') throw error
          console.warn('Rebuilding invalid music asset:', track.id, error.message)
          await rm(stamp)
          await rm(out)
        }
      }
    }
    if (verify) throw new Error('Missing or modified asset: ' + track.id)
    missing.push(track)
  }
  if (!missing.length) return
  console.log('Downloading', url)
  const bytes = await download(url)
  const archive = missing[0].archiveSha256
  if (archive && sha(bytes) !== archive) throw new Error('Archive SHA-256 mismatch: ' + url)
  const files =
    archive && unzipSync(bytes, { filter: (f) => missing.some((t) => t.archiveMember === f.name) })
  for (const track of missing) {
    const source = archive ? files[track.archiveMember] : bytes
    if (!source || track.archiveSha256 !== archive || sha(source) !== track.sourceSha256)
      throw new Error('Source SHA-256 mismatch: ' + track.id)
    const temp = await mkdtemp(join(dir, '.fetch-'))
    try {
      const input = join(temp, 'source'),
        encoded = join(temp, 'output.m4a'),
        stamp = join(temp, 'checksum')
      await writeFile(input, source)
      execFileSync(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-xerror',
          '-i',
          input,
          '-map',
          '0:a:0',
          '-map_metadata',
          '-1',
          '-t',
          String(track.durationSec),
          '-ar',
          '48000',
          '-ac',
          '2',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          encoded,
        ],
        tools,
      )
      probe(encoded, track)
      const result = await readFile(encoded)
      await writeFile(stamp, track.sourceSha256 + ' ' + sha(result))
      const out = join(dir, track.id + '.m4a')
      await rename(encoded, out)
      await rename(stamp, out + '.sha256')
      console.log(
        track.id,
        track.sourceSha256,
        track.durationSec + 's',
        track.bpm + ' BPM',
        result.length + ' bytes',
      )
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
}
if (!verify) await mkdir(dir, { recursive: true })
for (const track of tracks) {
  if (
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(track.id) ||
    !/^[a-f0-9]{64}$/.test(track.sourceSha256) ||
    Boolean(track.archiveMember) !== Boolean(track.archiveSha256)
  )
    throw new Error('Invalid manifest entry')
}
// Keep at most one archive and its selected members in memory.
for (const [url, group] of Map.groupBy(tracks, (t) => t.sourceUrl)) await build(url, group)
