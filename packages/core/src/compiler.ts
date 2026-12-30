import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { type EditPlan, type MediaAsset, type MediaCatalog, type templateIds } from './contracts.js'
import { assetRoot, cinematicMemories } from './style-pack.js'
import { media } from './media.js'
import { editorialRules as rules, companionRanges, score } from './editorial-rules.js'
import { validatePlan } from './provider.js'
import { stageGrades } from './color-match.js'
import { cameraShake, bindSource } from './openfilm-adapter.js'

const fixed = (n: number) => Number(n.toFixed(9))
const escapeText = (s: string) =>
  s
    .trim()
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

type Cut = { asset: MediaAsset; start: number; end: number; from: number; to: number; speed: number }

function previewCuts(plan: EditPlan, body: Cut[]): Cut[] {
  const p = rules.preview
  if (!plan.previewHook || body.length < p.minShots || body.at(-1)!.end < p.minBodySeconds) return []
  const fps = plan.targetFps
  const ranked = body
    .map((cut, i) => ({
      cut,
      weight: score(cut.asset) + (plan.shots[i]!.role === 'hero' ? 1 : 0),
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

export function cutsFor(plan: EditPlan, catalog: MediaCatalog) {
  const assets = new Map(catalog.assets.map((asset) => [asset.id, asset]))
  const fps = plan.targetFps
  const track = cinematicMemories.tracks.find((t) => t.id === plan.musicTrackId)!
  const beat = track.beatsSec[1]! - track.beatsSec[0]!
  let frame = 0
  const body = plan.shots.map((shot, index) => {
    const asset = assets.get(shot.clipId)!
    const start = frame / fps
    const ideal = start + (shot.outSec - shot.inSec) / shot.speed
    // Use the latest beat within the source trim. Never extend across a neighbouring take.
    const max = Math.floor(((shot.outSec - shot.inSec) * fps) / shot.speed + 1e-6)
    const beatSec = Math.floor((ideal + 1e-7) / beat) * beat
    const aligned = Math.round(beatSec * fps) - frame
    const count = index < plan.shots.length - 1 && aligned >= fps * 0.5 ? Math.min(max, aligned) : max
    if (count < 1) throw new Error('Shot shorter than one frame')
    frame += count
    return {
      asset,
      start,
      end: frame / fps,
      from: shot.inSec,
      to: shot.inSec + (count / fps) * shot.speed,
      speed: shot.speed,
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

function music(duration: number, trackId: EditPlan['musicTrackId']) {
  const track = cinematicMemories.tracks.find((t) => t.id === trackId)!
  const segments: string[] = []
  let at = 0
  while (at < duration - 1e-6) {
    const from = at === 0 ? 0 : track.sections.build
    const remaining = duration - at
    const length = Math.min(
      remaining,
      (remaining > track.durationSec - from ? track.sections.outro : track.durationSec) - from,
    )
    const fade = [at === 0 ? 0.02 : 0.012, remaining - length < 1e-6 ? Math.min(0.85, length * 0.45) : 0.012]
    segments.push(
      `<audio id="music-${segments.length}" data-sound-role="music" at="${fixed(at)}" src="assets/${trackId}.wav#t=${fixed(from)},${fixed(from + length)}" overrides='[${JSON.stringify({ fade, audio: { duck: 12 } })}]'></audio>`,
    )
    at += length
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
    const styles = await stageGrades(
      [...cuts, ...panels.flat()].map((c) => c.asset),
      plan.gradeId,
      looks,
    )
    await copyFile(
      join(assetRoot, plan.musicTrackId + '.wav'),
      join(root, 'assets', plan.musicTrackId + '.wav'),
    )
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
        paper.push(
          `<img id="paper-${i}" at="${fixed(start)}" src="assets/paper.png#t=0,${fixed(end - start)}" style="object-fit: cover">`,
        )
      }
      for (const [j, cell] of cells.entries()) {
        signal?.throwIfAborted()
        const info = await stat(cell.asset.path)
        if (info.size !== cell.asset.size || info.mtimeMs !== cell.asset.mtimeMs)
          throw new Error('Source changed since scan')
        const ext = extname(cell.asset.path)
        if (!/^\.[a-z0-9]+$/i.test(ext)) throw new Error('Invalid media extension')
        const key = index < 0 ? 'preview-' + i : j ? index + '-panel-' + j : String(index)
        const src = 'assets/shot-' + key + ext
        await bindSource(root, src, cell.asset.path)
        files.push(cell.asset.path)
        const shake =
          cell.asset.motion > 0.4 ? await cameraShake(cell.asset.path, cell.from, cell.to, signal) : 0
        const steady = shake > 0.008 ? '--of-stabilize: 28; ' : ''
        video[j]!.push(
          `<video data-openfilm-frame-cut="${plan.targetFps}" id="v${key}" at="${fixed(start)}" src="${src}#t=${fixed(cell.from)},${fixed(cell.to)}" speed="${cell.speed}" muted style="object-fit: cover; ${boxes[j]}${steady}--of-lut: ${styles.get(cell.asset.id)!}"></video>`,
        )
        if (j || !asset.hasAudio) continue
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
    const tracks = [
      await titleTrack(root, plan, cuts),
      ...video.map((lane) => lane.join('\n')),
      paper.join('\n'),
      ...ambient.map((a) => a.join('\n')),
      music(duration, plan.musicTrackId),
    ]
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=${width}, height=${height}"></head><body>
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
async function titleTrack(root: string, plan: EditPlan, cuts: ReturnType<typeof cutsFor>) {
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
    if (shot.note)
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
