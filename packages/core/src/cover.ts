import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { OverlayOptions } from 'sharp'
import {
  CoverSpecSchema,
  type CoverSpec,
  type EditPlan,
  type MediaCatalog,
  type MediaAsset,
} from './contracts.js'
import { cutsFor } from './compiler.js'
import { gradeChains, photoGrader, readGradeFiles } from './color-match.js'
import { assertSourceRevision, media, pathKey } from './media.js'
import { gradedFrameSource, stageCube } from './openfilm-adapter.js'
import { photoPath } from './photos.js'

export function selectCoverSpec(
  plan: EditPlan,
  catalog: MediaCatalog,
  layout: CoverSpec['layout'] = 'editorial-center',
): CoverSpec {
  const cuts = cutsFor(plan, catalog)
  const used: MediaAsset[] = []
  function pick(row: number) {
    const score = ({ asset: a }: (typeof cuts)[number]) => {
      const range = a.colorStats ? (a.colorStats.yHigh - a.colorStats.yLow) / 219 : 0
      const role =
        row === 0
          ? (a.width > a.height ? 0.45 : 0) - a.motion + a.exposure + range * 0.5
          : row === 1
            ? (!a.steadyAmbience && a.voiceEnergySec.length ? 0.5 : 0) +
              0.5 * a.sharpness +
              1.4 * a.motion +
              a.exposure
            : a.sharpness + range
      const duplicate = used.some((b) => a.id === b.id)
      const similar = used.some(
        (b) =>
          (BigInt('0x' + a.fingerprint) ^ BigInt('0x' + b.fingerprint)).toString(2).replaceAll('0', '')
            .length < 10,
      )
      return role - (duplicate ? 10 : similar ? 3 : 0)
    }
    const { asset, from, to } = cuts.reduce((a, b) => (score(a) >= score(b) ? a : b))
    const repeat = used.includes(asset)
    used.push(asset)
    const margin = Math.min((to - from) / 4, 1 / asset.fps)
    const atSec =
      asset.kind === 'photo'
        ? 0
        : Math.max(
            from,
            Math.min(
              to - margin,
              repeat ? (asset.bestSec > (from + to) / 2 ? from + margin : to - margin) : asset.bestSec,
            ),
          )
    return { clipId: asset.id, atSec }
  }
  return {
    frames: [pick(0), pick(1), pick(2)],
    title: plan.title?.primaryText ?? '',
    subtitle: plan.title?.secondaryText,
    layout,
  }
}

// Keep only the last unlettered picture for the current film. Recheck sources
// even on a hit: editing text must never silently export a changed file.
const lastPicture = new WeakMap<EditPlan, { keys: string[]; rgb: Buffer }>()
async function triptych(
  plan: EditPlan,
  catalog: MediaCatalog,
  spec: CoverSpec,
  dir: string,
  signal?: AbortSignal,
  filmRoot?: string,
) {
  const cuts = cutsFor(plan, catalog)
  const timeline = [
    ...cuts.map((c) => c.asset),
    ...plan.shots.flatMap((s) =>
      (s.companionClipIds ?? []).map((id) => catalog.assets.find((a) => a.id === id)!),
    ),
  ]
  const chain = await gradeChains(timeline, spec.gradeId ?? plan.gradeId)
  const rows = await Promise.all(
    spec.frames.map(async ({ clipId, atSec }) => {
      const asset = catalog.assets.find((a) => a.id === clipId)
      if (!asset || asset.mark === 'exclude' || atSec >= asset.durationSec)
        throw new Error('Invalid cover frame')
      await assertSourceRevision(asset)
      if (asset.kind === 'photo')
        return {
          asset,
          atSec: 0,
          path: await photoPath(asset),
          files: chain(asset),
        }
      const margin = Math.min(0.5, 2 / Math.max(1, asset.fps))
      return {
        asset,
        atSec: Math.max(0, Math.min(atSec, asset.durationSec - margin)),
        path: asset.path,
        files: chain(asset),
      }
    }),
  )
  const keys = rows.map(({ asset, atSec, path, files }) =>
    JSON.stringify([asset.path, asset.size, asset.mtimeMs, path, atSec, files.map((f) => f.name)]),
  )
  const cached = lastPicture.get(plan)
  if (cached && keys.every((key, i) => cached.keys[i] === key)) return cached.rgb
  const inputs: string[][] = [],
    filters: string[] = []
  const tables = new Map<string, string>()
  const gradePhoto = photoGrader()
  const bytes = 1080 * 480 * 3
  const parts: Buffer[] = []
  const videoRows: number[] = []
  for (const [i, { asset, atSec, path, files }] of rows.entries()) {
    signal?.throwIfAborted()
    const prior = cached?.keys.indexOf(keys[i]!) ?? -1
    if (cached && prior >= 0) {
      parts[i] = cached.rgb.subarray(bytes * prior, bytes * (prior + 1))
      continue
    }
    if (asset.kind === 'photo') {
      const { default: sharp } = await import('sharp')
      const rgb = await sharp(path)
        .rotate()
        .toColorspace('srgb')
        .resize(1080, 480, { fit: 'cover', position: 'centre' })
        .flatten({ background: '#000' })
        .raw()
        .toBuffer()
      signal?.throwIfAborted()
      await gradePhoto(files, rgb)
      parts[i] = rgb
      continue
    }
    videoRows.push(i)
    const index = cuts.findIndex((c) => c.asset.id === asset.id && c.from <= atSec && atSec < c.to)
    const cut = cuts[index]
    const copy =
      filmRoot &&
      cut &&
      (await gradedFrameSource(
        filmRoot,
        index,
        asset.path,
        cut.from,
        cut.to,
        files.map((f) => f.name),
      ))
    if (copy) {
      inputs.push(['-ss', String(Math.max(0, atSec - copy.origin)), '-threads', '4', '-i', copy.path])
      filters.push(
        `trim=end_frame=1,setpts=PTS-STARTPTS,scale=1080:480:force_original_aspect_ratio=increase:in_color_matrix=bt709,format=rgb24,crop=1080:480,setsar=1`,
      )
      continue
    }
    const key = files.map((f) => f.name).join('/')
    let table = tables.get(key)
    if (!table) {
      table = 'grade-' + tables.size + '.cube'
      await stageCube(await readGradeFiles(files), join(dir, table), filmRoot)
      tables.set(key, table)
    }
    inputs.push(['-ss', String(atSec), '-threads', '5', '-i', resolve(asset.path)])
    const matrix = asset.matrix && asset.matrix !== 'unknown' ? 'auto' : 'bt709'
    filters.push(
      'trim=end_frame=1,setpts=PTS-STARTPTS,scale=1080:480:force_original_aspect_ratio=increase:in_color_matrix=' +
        matrix +
        ',format=gbrp16le,crop=1080:480,setsar=1,lut3d=file=' +
        table +
        ':interp=tetrahedral,format=rgb24',
    )
  }
  async function decode(args: string[]) {
    const { data } = await media(
      'ffmpeg',
      ['-v', 'error', ...args, '-frames:v', '1', '-f', 'rawvideo', '-'],
      signal,
      undefined,
      undefined,
      dir,
    )
    return data
  }
  if (inputs.length) {
    const graph = filters.map((filter, i) => `[${i}:V:0]${filter}[row${i}]`)
    if (inputs.length > 1) {
      const layers = filters.map((_, i) => `[row${i}]`).join('')
      graph.push(`${layers}vstack=inputs=${inputs.length}:shortest=1,format=rgb24[out]`)
    }
    const video = await decode([
      ...inputs.flat(),
      '-filter_complex_threads',
      '4',
      '-filter_complex',
      graph.join(';'),
      '-map',
      inputs.length === 1 ? '[row0]' : '[out]',
    ])
    if (video.length === inputs.length * bytes) {
      for (const [i, row] of videoRows.entries()) parts[row] = video.subarray(i * bytes, (i + 1) * bytes)
    } else {
      // A VFR source can end before its nominal duration. Retry only empty seeks at the start.
      for (const [i, input] of inputs.entries()) {
        const filter = ['-map', '0:V:0', '-vf', filters[i]!]
        let row = await decode([...input, ...filter])
        if (!row.length && input[0] === '-ss' && input[1] !== '0')
          row = await decode(['-ss', '0', ...input.slice(2), ...filter])
        if (row.length !== bytes) throw new Error('Missing cover frame')
        parts[videoRows[i]!] = row
      }
    }
  }
  const data = Buffer.concat(parts)
  if (data.length !== bytes * 3) throw new Error('Missing cover frame')
  lastPicture.set(plan, { keys, rgb: data })
  return data
}

// Pango may abort the process while resolving a color emoji font. Strip the
// entire sequence before shaping, including flags, keycaps, selectors and joiners.
function cleanText(value = '') {
  const clean = value
    .replace(/[0-9#*]\uFE0F?\u20E3/gu, '')
    .replace(
      /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\p{Variation_Selector}\p{Cf}\p{Cs}]/gu,
      '',
    )
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()
  return /[^\p{M}\s]/u.test(clean) ? clean : ''
}
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
async function compose(rgb: Buffer, spec: CoverSpec) {
  const { default: sharp } = await import('sharp')
  const center = spec.layout === 'editorial-center'
  const layers: OverlayOptions[] = []
  let sum = 0,
    count = 0
  for (let y = 600; y < 840; y += 4)
    for (let x = center ? 150 : 60; x < (center ? 930 : 800); x += 4) {
      const i = 3 * (1080 * y + x)
      sum += 0.2126 * rgb[i]! + 0.7152 * rgb[i + 1]! + 0.0722 * rgb[i + 2]!
      count++
    }
  const mean = sum / count
  const light = mean > 162
  const ink = light ? '#221e19' : '#fff9eb'
  const title = cleanText(spec.title)
  const subtitle = cleanText(spec.subtitle)
  const eyebrow = cleanText(spec.eyebrow)
  const hasText = title || subtitle || eyebrow
  if (hasText) {
    const opacity = light ? 0.3 : Math.min(0.48, 0.13 + mean / 500)
    layers.push({
      input: Buffer.from(
        `<svg width="1080" height="480" xmlns="http://www.w3.org/2000/svg"><radialGradient id="wash" cx="${center ? '50%' : '32%'}" cy="50%" r="50%"><stop stop-color="${light ? '#fff7e4' : '#0b0b0d'}" stop-opacity="${opacity}"/><stop offset="1" stop-opacity="0"/></radialGradient><rect width="1080" height="480" fill="url(#wash)"/></svg>`,
      ),
      top: 480,
      left: 0,
    })
  }
  async function text(
    s: string,
    font: string,
    color: string,
    y: number,
    width: number,
    height: number,
    role: 'title' | 'subtitle' | 'eyebrow',
  ) {
    if (!s) return
    const isEyebrow = role === 'eyebrow'
    const spacing = isEyebrow ? 5 : role === 'subtitle' ? 4 : 0
    const markup =
      '<span foreground="' + color + '" letter_spacing="' + spacing * 1024 + '">' + escape(s) + '</span>'
    const wrap = role === 'title' && s.length > 12 ? { width, height, wrap: 'word-char' as const } : {}
    const { data, info } = await sharp({
      text: { text: markup, font, rgba: true, align: center ? 'center' : 'left', ...wrap },
    })
      .resize({ width, height, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer({ resolveWithObject: true })
    const left = center ? Math.round((1080 - info.width) / 2) : 74
    const top = Math.round(y - info.height / 2)
    const glow = light ? [255, 247, 231] : [22, 18, 12]
    const margin = 12
    const halo = await sharp(data)
      .extend({ top: margin, bottom: margin, left: margin, right: margin, background: '#0000' })
      .linear([0, 0, 0, isEyebrow ? 2 : 1], [...glow, 0])
      .blur(isEyebrow ? 2 : 4)
      .png()
      .toBuffer()
    layers.push({ input: halo, left: left - margin, top: top - margin }, { input: data, top, left })
  }
  const serif =
    'Baskerville,Georgia,Times New Roman,Songti SC,SimSun,PingFang SC,Microsoft YaHei,serif Italic 164'
  const script =
    'Snell Roundhand,Segoe Script,Brush Script MT,Kaiti SC,KaiTi,PingFang SC,Microsoft YaHei,cursive 184'
  const sans = 'Helvetica Neue,Segoe UI,PingFang SC,Microsoft YaHei,sans-serif'
  await text(eyebrow, sans + ' Medium 36', light ? '#9E2A2B' : '#F5E2C8', 611, 690, 32, 'eyebrow')
  await text(title, center ? serif : script, ink, 716, center ? 886 : 842, center ? 138 : 152, 'title')
  await text(subtitle, sans + ' Light 36', ink, title ? 826 : 722, 850, 32, 'subtitle')
  return sharp(rgb, { raw: { width: 1080, height: 1440, channels: 3 } })
    .composite(layers)
    .jpeg({ quality: 96, chromaSubsampling: '4:4:4' })
    .toBuffer()
}

export async function renderCover(
  plan: EditPlan,
  catalog: MediaCatalog,
  input: CoverSpec,
  out: string,
  { signal, filmRoot }: { signal?: AbortSignal; filmRoot?: string } = {},
) {
  const spec = CoverSpecSchema.parse(input)
  signal?.throwIfAborted()
  const key = pathKey(out)
  if (
    !/\.jpe?g$/i.test(out) ||
    catalog.assets.some((a) => pathKey(a.path) === key || (a.normalizedPath && pathKey(a.normalizedPath) === key)) ||
    catalog.skipped?.some((a) => pathKey(a.path) === key)
  )
    throw new Error('Invalid cover output')
  const dir = await mkdtemp(join(tmpdir(), 'unreel-cover-'))
  const tmp = join(dirname(out), '.' + randomUUID() + '.jpg')
  try {
    const rgb = await triptych(plan, catalog, spec, dir, signal, filmRoot)
    const jpeg = await compose(rgb, spec)
    await mkdir(dirname(out), { recursive: true })
    await writeFile(tmp, jpeg, { flag: 'wx', signal })
    signal?.throwIfAborted()
    await rename(tmp, out)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { force: true })
  }
}
