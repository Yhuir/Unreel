import { constants } from 'node:fs'
import { open, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, relative, sep } from 'node:path'
import { Readable } from 'node:stream'

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header)
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return
  return { start, end }
}
export function inside(root: string, file: string) {
  const path = relative(root, file)
  return path !== '' && path.split(sep)[0] !== '..' && !isAbsolute(path)
}

// The URL contains only a per-session capability. Never resolve a URL as a filesystem path.
export class MediaAccess {
  private files = new Map<string, string>()
  private retired = new Set<string>()
  constructor(private root: string) {}
  retire(url: string) {
    const file = this.files.get(url)
    this.files.delete(url)
    if (
      !file ||
      !/^[a-f0-9]{64}$/.test(relative(this.root, dirname(file))) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(mp4|jpg)$/.test(basename(file))
    )
      return
    this.retired.add(file)
  }
  async sweep() {
    for (const file of [...this.retired]) {
      this.retired.delete(file)
      if ([...this.files.values()].includes(file)) continue
      try {
        if ((await realpath(file)) === file) await unlink(file)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EBUSY' || code === 'EPERM') this.retired.add(file)
        else if (code !== 'ENOENT') console.warn('无法清理旧预览', code)
      }
    }
  }
  grant(url: string, file: string) {
    if (
      !/^unreel-media:\/\/local\/[a-f0-9-]{36}$/.test(url) ||
      !inside(this.root, file) ||
      !['.webp', '.mp4', '.jpg'].includes(extname(file))
    )
      throw new Error('无效媒体')
    this.files.set(url, file)
  }
  retain(urls: ReadonlySet<string>) {
    for (const url of this.files.keys()) if (!urls.has(url)) this.files.delete(url)
  }
  clear() {
    this.files.clear()
    this.retired.clear()
  }
  async handle(request: Request): Promise<Response> {
    const path = this.files.get(request.url)
    if (!path) return new Response(null, { status: 403 })
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
    try {
      const canonical = await realpath(path)
      if (!inside(await realpath(this.root), canonical) || canonical !== path)
        return new Response(null, { status: 403 })
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      let streaming = false
      try {
        const info = await file.stat()
        if (!info.isFile()) return new Response(null, { status: 403 })
        const range = request.headers.get('range')
        const bytes = range === null ? { start: 0, end: info.size - 1 } : byteRange(range, info.size)
        if (!bytes)
          return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + info.size } })
        const { start, end } = bytes
        const headers = new Headers({
          'Accept-Ranges': 'bytes',
          'Content-Type': path.endsWith('.mp4')
            ? 'video/mp4'
            : path.endsWith('.jpg')
              ? 'image/jpeg'
              : 'image/webp',
          'Content-Length': String(end - start + 1),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        if (range) headers.set('Content-Range', `bytes ${start}-${end}/${info.size}`)
        const init = { headers, status: range ? 206 : 200 }
        if (request.method === 'HEAD' || info.size === 0) return new Response(null, init)
        const stream = file.createReadStream({ start, end, autoClose: true, signal: request.signal })
        const response = new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, init)
        streaming = true
        return response
      } finally {
        if (!streaming) await file.close()
      }
    } catch (error) {
      return new Response(null, { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 403 })
    }
  }
}
