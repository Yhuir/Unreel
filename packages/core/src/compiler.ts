import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import {
  speechText,
  type EditPlan,
  type MediaAsset,
  type MediaCatalog,
  type templateIds,
} from './contracts.js'
import { assetRoot, musicCatalog, type MusicCatalogProvider } from './music-catalog.js'
import { assertSourceRevision, media } from './media.js'
import {
  editorialRules as rules,
  companionRanges,
  scenePresets,
  score,
  shotFrames,
  musicWindows,
} from './editorial-rules.js'
import { validatePlan } from './provider.js'
import { gradeChains, photoGrader, stageGrades } from './color-match.js'
import { cameraShake, bindSource } from './openfilm-adapter.js'
import { photoPath } from './photos.js'

const fixed = (n: number) => Number(n.toFixed(9))
const escapeCue = (s: string) =>
  s.trim().replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const escapeText = (s: string) => escapeCue(s).replaceAll('"', '&quot;').replaceAll("'", '&#39;')

type Cut = {
  asset: MediaAsset
  start: number
  end: number
  from: number
  to: number
  speed: number
  photoMotion?: EditPlan['shots'][number]['photoMotion']
}

function previewCuts(plan: EditPlan, body: Cut[]): Cut[] {
  const p = rules.preview
  if (!plan.previewHook || body.length < p.minShots || body.at(-1)!.end < p.minBodySeconds) return []
  const fps = plan.targetFps
  const ranked = body
    .map((cut, i) => ({
      cut,
      weight: score(cut.asset, plan.scenePreset) + (plan.shots[i]!.role === 'hero' ? 1 : 0),
      frames: Math.min(Math.round((cut.end - cut.start) * fps), p.maxShot * fps),
    }))
    .filter((c) => c.frames >= p.minShot * fps)
    .sort((a, b) => b.weight - a.weight)
  const selected: typeof ranked = []
  for (const candidate of ranked) {
    if (!selected.some((s) => s.cut.asset.id === candidate.cut.asset.id)) selected.push(candidate)
    if (selected.length === p.maxShots) break
  }
  const total = selected.reduce((n, c) => n + c.frames, 0)
  if (total < p.minSeconds * fps) return []
  // Keep the hook on a downbeat and never loop back to its last image.
  if (selected.at(-1)!.cut.asset.id === body[0]!.asset.id) selected.unshift(selected.pop()!)
  const lengths = selected.map(({ frames }) => frames)
  const floorFrames = Math.ceil(p.minShot * fps)
  let extra = total - p.minSeconds * fps
  while (extra > 0) {
    const eligible = lengths.filter((n) => n > floorFrames).length
    if (!eligible) break
    const share = Math.ceil(extra / eligible)
    for (const [i, n] of lengths.entries()) {
      const trim = Math.min(n - floorFrames, share, extra)
      lengths[i] = n - trim
      extra -= trim
    }
  }
  let frame = 0
  return selected.map(({ cut }, i) => {
    const start = frame / fps
    frame += lengths[i]!
    const length = (lengths[i]! / fps) * cut.speed
    const from = Math.max(cut.from, Math.min(cut.to - length, cut.asset.bestSec - length / 2))
    return { ...cut, start, end: frame / fps, from, to: from + length }
  })
}

type Music = MusicCatalogProvider['tracks'][number]
function bridgeLength(track: Music) {
  const beat = 60 / track.bpm
  const phase = track.beatsSec[0]!
  return Math.max(1.2, Math.min(2, Math.round((1.6 + phase) / beat) * beat - phase))
}
function musicFor(plan: EditPlan, catalog: MediaCatalog) {
  const library = musicCatalog(catalog.customTracks)
  const main = library.find(plan.musicTrackId)!
  const changes = new Map(plan.musicCues?.map((c) => [c.slotId, library.find(c.trackId)!]))
  return { main, changes }
}
export function cutsFor(plan: EditPlan, catalog: MediaCatalog) {
  const assets = new Map(catalog.assets.map((asset) => [asset.id, asset]))
  const fps = plan.targetFps
  const { main, changes } = musicFor(plan, catalog)
  let track = main,
    origin = 0
  const budgets = changes.size ? musicWindows(plan).trimFrames : undefined
  let remaining = Infinity
  let frame = 0
  const minShotSeconds = plan.scenePreset ? scenePresets[plan.scenePreset].shotSeconds.min : rules.shotSeconds.min
  const body = plan.shots.map((shot, index) => {
    const asset = assets.get(shot.clipId)!
    const start = frame / fps
    const ideal = start + (shot.outSec - shot.inSec) / shot.speed
    // Use the latest beat within the source trim. Never extend across a neighbouring take.
    const max = shotFrames(shot, fps)
    remaining = budgets?.get(shot.slotId) ?? remaining
    const change = changes.get(shot.slotId)
    if (change) {
      track = change
      origin = start + bridgeLength(track)
    }
    const elapsed = ideal - origin
    const cycle = Math.floor(Math.max(0, elapsed) / track.durationSec) * track.durationSec
    const local = elapsed - cycle
    // Preserve the trim if a transient falls just after the last usable frame.
    const beat = track.beatsSec.findLast((t) => t <= local + 0.08)
    const aligned = beat === undefined ? max : Math.round((origin + cycle + beat) * fps) - frame
    const alignedEnd = shot.inSec + (Math.min(max, aligned) / fps) * shot.speed
    const interrupts = asset.transcript?.some((s) => s.startSec < alignedEnd && s.endSec > alignedEnd)
    const count =
      !interrupts &&
      index < plan.shots.length - 1 &&
      aligned >= fps * (asset.kind === 'photo' ? 1.8 : minShotSeconds) &&
      max - aligned <= remaining
        ? Math.min(max, aligned)
        : max
    remaining -= max - count
    if (count < 1) throw new Error('Shot shorter than one frame')
    frame += count
    return {
      asset,
      start,
      end: frame / fps,
      from: shot.inSec,
      to: shot.inSec + (count / fps) * shot.speed,
      speed: shot.speed,
      photoMotion: shot.photoMotion,
    }
  })
  const preview = previewCuts(plan, body)
  const previewDurationSec = preview.at(-1)?.end ?? 0
  for (const cut of body) {
    cut.start = Math.round((cut.start + previewDurationSec) * fps) / fps
    cut.end = Math.round((cut.end + previewDurationSec) * fps) / fps
  }
  // Preserve the public array of body cuts used by cover selection and older clients.
  return Object.assign(body, { preview, previewDurationSec, starts: body.map((c) => c.start) })
}

// Even a single ASR interval may contain enough pauses for renderer VAD
// to exceed FFmpeg's aeval expression limit. Use bounded linear ramps
// whenever we have timing evidence, with the same 12 dB reduction.
function narrationLevels(cuts: Cut[], start: number, length: number) {
  const dips: [number, number][] = []
  for (const cut of cuts) {
    if (cut.asset.kind === 'photo') continue
    const spans = cut.asset.transcript?.length
      ? cut.asset.transcript.map(({ startSec, endSec }) => [startSec, endSec] as const)
      : cut.asset.steadyAmbience
        ? []
        : cut.asset.voiceEnergySec
    for (const [a, b] of spans) {
      const from = Math.max(0, cut.start - start + (Math.max(a, cut.from) - cut.from) / cut.speed)
      const to = Math.min(length, cut.start - start + (Math.min(b, cut.to) - cut.from) / cut.speed)
      if (to <= from) continue
      const last = dips.at(-1)
      if (last && from - last[1] < 1.2) last[1] = Math.max(last[1], to)
      else dips.push([from, to])
    }
  }
  if (!dips.length) return { audio: { duck: 12 } }
  // Bound the expression even for very long scores by holding through short pauses.
  while (dips.length > 32) {
    let closest = 1
    for (let i = 2; i < dips.length; i++)
      if (dips[i]![0] - dips[i - 1]![1] < dips[closest]![0] - dips[closest - 1]![1]) closest = i
    dips[closest - 1]![1] = dips[closest]![1]
    dips.splice(closest, 1)
  }
  const levels = new Map<number, number>()
  for (const [from, to] of dips) {
    const a = Math.round(from * 1000) / 1000,
      b = Math.round(to * 1000) / 1000
    if (a > 0) levels.set(Math.max(0, a - 0.18), 1)
    levels.set(a, 0.2512)
    levels.set(b, 0.2512)
    if (length - b >= 0.001) levels.set(Math.min(length, b + 0.65), 1)
  }
  return { volume: [...levels] }
}

async function music(
  root: string,
  plan: EditPlan,
  catalog: MediaCatalog,
  cuts: Cut[],
  files: string[],
  signal?: AbortSignal,
) {
  const { main, changes } = musicFor(plan, catalog)
  const chapters = [{ at: 0, track: main }]
  for (const [i, shot] of plan.shots.entries()) {
    const track = changes.get(shot.slotId)
    if (track) chapters.push({ at: cuts[i]!.start, track })
  }
  const segments: string[] = []
  const bound = new Set<string>()
  for (const [index, { at, track }] of chapters.entries()) {
    signal?.throwIfAborted()
    const end = chapters[index + 1]?.at ?? cuts.at(-1)!.end
    let start = index ? at + bridgeLength(track) : 0
    if (end - start < rules.minMusicSegmentSeconds)
      throw new Error('Music cues too close to the next chapter or end')
    const ext = extname(track.path).toLowerCase()
    if (!/^\.(mp3|wav|m4a)$/.test(ext)) throw new Error('Invalid music extension')
    const src = 'assets/score-' + track.id + ext
    if (!bound.has(track.id)) {
      const info = await stat(track.path).catch((error: NodeJS.ErrnoException) => {
        if ('size' in track && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
          throw new Error('Music changed since import')
        throw error
      })
      if (
        !info.isFile() ||
        !info.size ||
        ('size' in track && (info.size !== track.size || info.mtimeMs !== track.mtimeMs))
      )
        throw new Error('Music changed since import')
      await bindSource(root, src, track.path)
      files.push(track.path)
      bound.add(track.id)
    }
    let repeat = false
    while (end - start >= rules.minMusicSegmentSeconds) {
      const length = Math.min(track.durationSec, end - start)
      const last = end - (start + length) < rules.minMusicSegmentSeconds
      const fade = [
        Math.min(length * 0.45, repeat ? 0.12 : index ? 1.1 : 0.02),
        Math.min(length * 0.45, !last ? 0.12 : chapters[index + 1] ? 1.2 : 0.85),
      ]
      segments.push(
        `<audio id="music-${segments.length}" data-sound-role="music" at="${fixed(start)}" src="${src}#t=0,${fixed(length)}" overrides='[${JSON.stringify({ fade, ...narrationLevels(cuts, start, length) })}]'></audio>`,
      )
      start += length
      repeat = true
    }
  }
  return segments.join('\n')
}

export interface CompiledFilm {
  root: string
  files: string[]
  width: number
  height: number
  fps: number
  frames: number
  starts: number[]
  previewDurationSec: number
  hasCaptions: boolean
  sampleFrames?: number[]
}
export async function compileToOpenFilm(
  catalog: MediaCatalog,
  input: EditPlan,
  options: { project: string; resolution?: '1080p' | '4k'; signal?: AbortSignal },
): Promise<CompiledFilm> {
  const plan = validatePlan(input, catalog)
  const { signal } = options
  signal?.throwIfAborted()
  const cuts = cutsFor(plan, catalog)
  const duration = cuts.at(-1)!.end
  const scale = options.resolution === '4k' ? 2 : 1
  const width = (plan.aspectRatio === '16:9' ? 1920 : 1080) * scale,
    height = (plan.aspectRatio === '16:9' ? 1080 : 1920) * scale
  const project = resolve(options.project)
  await mkdir(project, { recursive: true })
  const root = await mkdtemp(join(project, 'film-'))
  const looks = join(root, 'looks')
  try {
    await writeFile(join(root, '.unreel-build'), 'building')
    await mkdir(looks)
    await mkdir(join(root, 'assets'))
    const all = [...cuts.preview, ...cuts]
    const ranges = companionRanges(plan, new Map(catalog.assets.map((a) => [a.id, a])))
    const panels = ranges.map((cells, i) =>
      cells.map(({ asset, from }) => {
        const { start, end } = cuts[i]!
        return { asset, start, end, from, to: Math.min(asset.durationSec, from + (end - start)), speed: 1 }
      }),
    )
    const used = [...cuts, ...panels.flat()].map((c) => c.asset)
    const chain = await gradeChains(used, plan.gradeId)
    const styles = await stageGrades(
      used.filter((a) => a.kind === 'video'),
      plan.gradeId,
      looks,
      chain,
    )
    const gradePhoto = photoGrader()
    const still = (id: string, src: string, start: number, end: number, style = '') =>
      `<img data-openfilm-frame-cut="${plan.targetFps}" id="${id}" alt="" at="${String(start)}" src="${src}#t=0,${String(end - start)}" style="object-fit: cover; ${style}">`
    const video: string[][] = [[], [], []],
      ambient: string[][] = [[], []],
      files: string[] = []
    const paper: string[] = []
    for (const [i, cut] of all.entries()) {
      const index = i - cuts.preview.length
      const { asset, start, end, from, to, speed } = cut
      const cells = [cut, ...(panels[index] ?? [])]
      const boxes = panelBoxes(width, height, cells.length)
      if (cells.length > 1) {
        if (!paper.length) {
          const { default: sharp } = await import('sharp')
          await sharp({ create: { width: 16, height: 16, channels: 3, background: '#f5f1e8' } })
            .png()
            .toFile(join(root, 'assets', 'paper.png'))
        }
        paper.push(still('paper-' + i, 'assets/paper.png', start, end))
      }
      for (const [j, cell] of cells.entries()) {
        signal?.throwIfAborted()
        await assertSourceRevision(cell.asset)
        files.push(cell.asset.path)
        if (cell.asset.kind === 'photo') {
          const { default: sharp } = await import('sharp')
          const key = index < 0 ? 'preview-' + i : j ? index + '-p' + j : String(index)
          const src = 'assets/shot-' + key + '.jpg'
          const { data, info } = await sharp(await photoPath(cell.asset))
            .rotate()
            .toColorspace('srgb')
            .flatten({ background: '#000' })
            .raw()
            .toBuffer({ resolveWithObject: true })
          signal?.throwIfAborted()
          await gradePhoto(chain(cell.asset), data)
          await sharp(data, { raw: info })
            .jpeg({ quality: 96, chromaSubsampling: '4:4:4' })
            .toFile(join(root, src))
          const motion =
            cells.length === 1 && (cut.photoMotion === 'zoom-in' || cut.photoMotion === 'zoom-out')
              ? `animation: ${cut.photoMotion === 'zoom-in' ? 'kb-in' : 'kb-out'} var(--clip-length) linear both;`
              : ''
          video[j]!.push(still('v' + key, src, start, end, boxes[j] + motion))
          continue
        }
        const ext = extname(cell.asset.path)
        if (!/^\.[a-z0-9]+$/i.test(ext)) throw new Error('Invalid media extension')
        const key = index < 0 ? 'preview-' + i : j ? index + '-panel-' + j : String(index)
        const src = 'assets/shot-' + key + ext
        await bindSource(root, src, cell.asset.path)
        const shake =
          cell.asset.motion > 0.4 ? await cameraShake(cell.asset.path, cell.from, cell.to, signal) : 0
        const steady = shake > 0.008 ? '--of-stabilize: 28; ' : ''
        video[j]!.push(
          `<video data-openfilm-frame-cut="${plan.targetFps}" id="v${key}" at="${String(start)}" src="${src}#t=${fixed(cell.from)},${fixed(cell.to)}" speed="${cell.speed}" muted style="object-fit: cover; ${boxes[j]}${steady}--of-lut: ${styles.get(cell.asset.id)!}"></video>`,
        )
        if (j || !asset.hasAudio || (index < 0 && asset.transcript?.length)) continue
        // A split shares the primary soundtrack. Adjacent J-cuts alternate lanes.
        const lead = Math.min(rules.leadSeconds, from / speed, start - (all[i - 1]?.start ?? 0))
        const fade = Math.min(rules.leadSeconds, Math.floor((end - start) * 500) / 1000)
        const voice = asset.voiceEnergySec.some(([a, b]) => a < to && b > from)
        const windy = (asset.windRatio ?? 0) >= rules.windThreshold
        const clean = windy && voice
        const volume = windy && !voice ? rules.windVolume : voice ? 0.48 : asset.steadyAmbience ? 0.16 : 0.23
        const role = !voice && (windy || asset.steadyAmbience) ? 'ambience' : 'mixed'
        const begin = from - lead * speed
        let sound = src + '#t=' + fixed(begin) + ',' + fixed(to)
        if (clean) {
          const wav = 'assets/clean-a' + i + '.wav'
          await media(
            'ffmpeg',
            [
              '-v',
              'error',
              '-ss',
              String(fixed(begin)),
              '-i',
              asset.path,
              '-t',
              String(fixed(to - begin)),
              '-map',
              '0:a:0',
              '-vn',
              '-af',
              'highpass=f=' + rules.highpassHz + ':poles=2',
              '-ar',
              '48000',
              '-c:a',
              'pcm_s16le',
              join(root, wav),
            ],
            signal,
          )
          sound = wav + '#t=0,' + fixed(to - begin)
        }
        const overrides = [{ fade: [fade, fade], ...(clean && { audio: { enhance: rules.voiceEnhance } }) }]
        ambient[i % 2]!.push(
          `<audio data-sound-role="${role}" id="a${i}" at="${fixed(start - lead)}" src="${sound}" speed="${speed}" volume="${volume}" overrides='${JSON.stringify(overrides)}'></audio>`,
        )
      }
    }
    const captions = await captionTrack(root, plan, cuts, signal)
    const tracks = [
      captions.track,
      await titleTrack(root, plan, cuts, captions.active),
      ...video.map((lane) => lane.join('\n')),
      paper.join('\n'),
      ...ambient.map((a) => a.join('\n')),
      await music(root, plan, catalog, cuts, files, signal),
    ]
    const keyframes = all.some((c) => c.photoMotion === 'zoom-in' || c.photoMotion === 'zoom-out')
      ? `<style>
@keyframes kb-in { from { scale: 1 } to { scale: 1.05 } }
@keyframes kb-out { from { scale: 1.05 } to { scale: 1 } }
</style>`
      : ''
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=${width}, height=${height}">${keyframes}</head><body>
${tracks
  .filter(Boolean)
  .map((track) => '<section>\n' + track + '\n</section>')
  .join('\n')}
</body></html>`
    await writeFile(join(root, 'film.html'), html, { signal })
    return {
      root,
      files,
      width,
      height,
      starts: cuts.starts,
      previewDurationSec: cuts.previewDurationSec,
      hasCaptions: captions.active.size > 0,
      sampleFrames: all.map((c) => Math.floor(((c.start + c.end) * plan.targetFps) / 2)),
      fps: plan.targetFps,
      frames: Math.round(duration * plan.targetFps),
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

function panelBoxes(width: number, height: number, count: number) {
  if (count === 1) return ['']
  const horizontal = width > height
  const long = Math.max(width, height),
    short = Math.min(width, height)
  const margin = short / 54,
    gap = short / 90
  const span = long - 2 * margin - gap * (count - 1)
  const size = Math.floor(span / count / 2) * 2
  return Array.from({ length: count }, (_, i) => {
    const at = margin + i * (size + gap)
    const length = i === count - 1 ? long - margin - at : size
    const [x, y, w, h] = horizontal
      ? [at, margin, length, short - 2 * margin]
      : [margin, at, short - 2 * margin, length]
    return `left: ${x}px; top: ${y}px; width: ${w}px; height: ${h}px; `
  })
}

type Card = {
  id: string
  template: (typeof templateIds)[number]
  primary: string
  secondary?: string
  number?: string
}
const captionStyle = `::cue {
  background: transparent;
  padding: 0;
  color: rgba(255, 253, 248, 0.96);
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.72), 0 0 2px rgba(0, 0, 0, 0.6);
  font-family: 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Segoe UI', system-ui, sans-serif;
  font-size: min(3.65cqh, 4.15cqw);
  font-weight: 500;
  line-height: 1.38;
}`

// Count a Latin character as about half an ideograph. Page longer
// sentences over their own interval instead of stacking extra rows.
function captionPages(text: string) {
  const chars = Array.from(speechText(text))
  const lines: string[] = []
  while (chars.length) {
    let width = 0,
      end = 0,
      boundary = 0
    for (const c of chars) {
      width += /[ -~]/.test(c) ? 0.56 : 1
      if (width > 18) break
      end++
      if (/[\s，。！？、,;.!?]/u.test(c)) boundary = end
    }
    if (end < chars.length && boundary >= end / 2) {
      end = boundary
      if (chars.length - end < 8) {
        const middle = chars.findIndex((c, i) => i >= chars.length / 2 - 2 && /\s/.test(c))
        if (middle > 0 && middle < end) end = middle + 1
      }
    }
    const line = chars.splice(0, end).join('').trim()
    if (line) lines.push(escapeCue(line))
  }
  const pages: string[] = []
  for (let i = 0; i < lines.length; i += 2) pages.push(lines.slice(i, i + 2).join('\n'))
  return pages
}

type Cue = {
  id: string
  start: number
  end: number
  settings: string
  text: string
}
async function captionTrack(root: string, plan: EditPlan, cuts: Cut[], signal?: AbortSignal) {
  const active = new Set<Cut>()
  const cues: Cue[] = []
  if (!plan.captions) return { track: '', active }
  for (const cut of cuts) {
    if (cut.asset.kind === 'photo') continue
    for (const segment of cut.asset.transcript ?? []) {
      const start = cut.start + (Math.max(segment.startSec, cut.from) - cut.from) / cut.speed
      const end = Math.min(cut.end, cut.start + (segment.endSec - cut.from) / cut.speed)
      if (end <= start) continue
      const pages = captionPages(segment.text)
      const at = (i: number) => Math.round(1000 * (start + ((end - start) * i) / pages.length)) / 1000
      for (const [i, text] of pages.entries()) {
        if (at(i + 1) <= at(i)) continue
        active.add(cut)
        cues.push({
          id: String(cues.length + 1),
          start: at(i),
          end: at(i + 1),
          settings: 'line:91%,end position:50% size:90% align:center',
          text,
        })
      }
    }
  }
  if (!cues.length) return { track: '', active }
  const {
    writeVtt,
  }: {
    writeVtt(data: {
      header: string
      notes: string[]
      regions: string[]
      styles: string[]
      cues: Cue[]
    }): string
  } = await import(String('openfilm/kernel/webvtt'))
  const vtt = writeVtt({ header: 'WEBVTT', notes: [], regions: [], styles: [captionStyle], cues })
  await writeFile(join(root, 'captions.vtt'), vtt, { signal })
  return { track: '<track kind="captions" src="captions.vtt" label="口播字幕">', active }
}

async function titleTrack(root: string, plan: EditPlan, cuts: ReturnType<typeof cutsFor>, active: Set<Cut>) {
  const cards = new Map<Cut, Card[]>()
  function add(cut: Cut, card: Card) {
    const group = cards.get(cut) ?? []
    group.push(card)
    cards.set(cut, group)
  }
  const last = cuts.at(-1)!
  const hook = cuts.preview.at(-1)
  const title = plan.title
  if (title && title.templateId !== 'ending-card') {
    add(hook ?? cuts[0]!, {
      id: 'title',
      template: hook && title.templateId === 'minimal-opening' ? 'preview-title' : title.templateId,
      primary: title.primaryText,
      secondary: title.secondaryText,
    })
  }
  for (const [i, shot] of plan.shots.entries()) {
    if (shot.chapterTitle)
      add(cuts[i]!, { ...shot.chapterTitle, id: 'chapter-' + i, template: 'chapter-card' })
    if (shot.note && (shot.note.style === 'detail-callout' || !active.has(cuts[i]!)))
      add(cuts[i]!, { id: 'note-' + i, template: shot.note.style ?? 'prose-note', primary: shot.note.text })
  }
  if (title && (title.templateId === 'ending-card' || plan.copyMode === 'editorial')) {
    add(last, {
      id: title.templateId === 'ending-card' ? 'title' : 'ending',
      template: 'ending-card',
      primary: title.primaryText,
      secondary: title.secondaryText,
    })
  }
  const fps = plan.targetFps
  const count = [...cards.values()].reduce((n, g) => n + g.length, 0)
  if (!count) return ''
  const budget = Math.floor((last.end * fps * rules.maxCopyFraction) / count)
  const track: string[] = []
  for (const [cut, group] of cards) {
    const available = Math.round((cut.end - cut.start) * fps)
    const span = Math.floor(available / group.length)
    if (!span || !budget) throw new Error('Shot too short for copy')
    for (const [i, card] of group.entries()) {
      const length = Math.min(span, budget, Math.round(fps * (card.id.startsWith('note') ? 2.2 : 3.2)))
      const at = Math.round(cut.start * fps) + i * span + Math.floor((span - length) / 2)
      const page = await readFile(join(assetRoot, card.template + '.html'), 'utf8')
      const tokens: Record<string, string> = {
        PRIMARY: card.primary,
        SECONDARY: card.secondary ?? '',
        NUMBER: card.number ?? '',
      }
      await writeFile(
        join(root, card.id + '.html'),
        page.replace(/\{\{(PRIMARY|SECONDARY|NUMBER)\}\}/g, (_, key: string) => escapeText(tokens[key]!)),
      )
      const fade = fixed(Math.min(0.34, length / fps / 4))
      track.push(
        `<iframe id="${card.id}" src="${card.id}.html#t=0,${fixed(length / fps)}" at="${fixed(at / fps)}" overrides='[{"fade":[${fade},${fade}]}]'></iframe>`,
      )
    }
  }
  return track.join('\n')
}
