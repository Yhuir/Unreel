import { execFile } from 'node:child_process'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Metadata } from 'sharp'
import type { MediaAsset } from './contracts.js'
import { MediaError } from './media.js'

const exec = promisify(execFile)
const heic = /\.(heic|heif)$/i
const conversions = new Set<Promise<void>>()

function exifDate(exif: Buffer | undefined) {
  if (!exif) return NaN
  const tiff = exif.subarray(exif.subarray(0, 6).toString('ascii') === 'Exif\0\0' ? 6 : 0)
  if (tiff.length < 8) return NaN
  const order = tiff.toString('ascii', 0, 2)
  if (order !== 'II' && order !== 'MM') return NaN
  const u16 = (at: number) => (order === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  const u32 = (at: number) => (order === 'II' ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at))
  if (u16(2) !== 42) return NaN
  function find(ifd: number, tag: number) {
    if (ifd < 8 || ifd > tiff.length - 2) return
    const end = ifd + 2 + 12 * u16(ifd)
    if (end > tiff.length) return
    for (let at = ifd + 2; at < end; at += 12) if (u16(at) === tag) return at
  }
  const sub = find(u32(4), 0x8769)
  if (sub === undefined || u16(sub + 2) !== 4 || u32(sub + 4) !== 1) return NaN
  const ifd = u32(sub + 8)
  function ascii(tag: number) {
    const entry = find(ifd, tag)
    if (entry === undefined || u16(entry + 2) !== 2) return
    const size = u32(entry + 4)
    const at = size <= 4 ? entry + 8 : u32(entry + 8)
    if (size > 32 || at + size > tiff.length) return
    return tiff.toString('ascii', at, at + size).split('\0', 1)[0]?.trim()
  }
  const date = /^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)$/.exec(ascii(0x9003) ?? '')
  if (!date) return NaN
  const iso = `${date[1]}-${date[2]}-${date[3]}T${date[4]}`
  const utc = Date.parse(iso + 'Z')
  if (!Number.isFinite(utc) || !new Date(utc).toISOString().startsWith(iso + '.')) return NaN
  const offset = ascii(0x9011)
  if (offset && /^[+-]\d\d:\d\d$/.test(offset)) {
    const zoned = Date.parse(iso + offset)
    if (Number.isFinite(zoned)) return zoned
  }
  return Date.parse(iso)
}

async function sips(path: string, out: string, signal: AbortSignal) {
  while (conversions.size >= 2) await Promise.race(conversions)
  signal.throwIfAborted()
  const job = exec('/usr/bin/sips', ['-s', 'format', 'jpeg', path, '--out', out], {
    signal,
    timeout: 20_000,
    killSignal: 'SIGKILL',
    maxBuffer: 128 * 1024,
  })
  const settled = job.then(
    () => undefined,
    () => undefined,
  )
  conversions.add(settled)
  try {
    await job
  } finally {
    conversions.delete(settled)
  }
}

export async function normalizePhoto(path: string, size: number, photos: string, signal: AbortSignal) {
  const { default: sharp } = await import('sharp')
  const isHeic = heic.test(path)
  if (isHeic && size > 100 * 1024 * 1024) throw new MediaError('HEIC/HEIF exceeds 100 MiB')
  const convert = isHeic && process.platform === 'darwin'
  const temp = convert ? await mkdtemp(join(photos, '.convert-')) : undefined
  try {
    let original: Metadata | undefined
    if (temp) {
      // Some builds can inspect HEIF metadata even when their decoder cannot open its image.
      original = await sharp(path)
        .metadata()
        .catch((error: unknown) => {
          signal.throwIfAborted()
          if (!(error instanceof Error)) throw error
          return undefined
        })
    }
    const source = temp ? join(temp, 'photo.jpg') : path
    if (temp) await sips(path, source, signal)
    const image = sharp(source)
    const metadata = await image.metadata()
    const originalDate = exifDate(original?.exif)
    const date = Number.isFinite(originalDate) ? originalDate : exifDate(metadata.exif)
    if (Math.min(metadata.width ?? 0, metadata.pageHeight ?? metadata.height ?? 0) < 320)
      throw new MediaError('Photo resolution is below 320 pixels')
    const normalized = await image
      .rotate()
      .toColorspace('srgb')
      .resize(3840, 3840, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#000' })
      .jpeg({ quality: 96, chromaSubsampling: '4:4:4' })
      .toBuffer({ resolveWithObject: true })
    signal.throwIfAborted()
    return { ...normalized, date }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof MediaError) throw error
    if (isHeic)
      throw new MediaError('Cannot decode HEIC/HEIF photo on this computer', {
        cause: error,
      })
    throw new MediaError('Cannot decode photo', { cause: error })
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true })
  }
}

export async function photoPath(asset: Pick<MediaAsset, 'path' | 'normalizedPath'>) {
  if (!asset.normalizedPath) return asset.path
  const info = await lstat(asset.normalizedPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    return undefined
  })
  if (!info?.isFile() || !info.size) throw new MediaError('Cached photo is missing. Import the source again.')
  return asset.normalizedPath
}
