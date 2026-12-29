import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { type EditPlan, type MediaCatalog, type MediaAsset } from './contracts.js'
import { assetRoot, cinematicMemories } from './style-pack.js'
import { validatePlan } from './provider.js'
import { copyTransforms, cameraShake, bindSource } from './openfilm-adapter.js'

const fixed = (n: number) => Number(n.toFixed(9))
const escapeText = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
export function cutsFor(plan: EditPlan, catalog: MediaCatalog) {
  const assets = new Map(catalog.assets.map((asset) => [asset.id, asset]))
  const fps = plan.targetFps
  const track = cinematicMemories.tracks.find((t) => t.id === plan.musicTrackId)!
  const beat = track.beatsSec[1]! - track.beatsSec[0]!
  let frame = 0
  return plan.shots.map((shot, index) => {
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

async function inputTransform(asset: MediaAsset, looks: string) {
  if (asset.hdr === 'SDR') return ''
  const profile = asset.hdr === 'HLG' ? 'hlg' : asset.hdr === 'PQ' ? 'pq' : 'apple-log'
  if (asset.hdr === 'Log' && !/apple[ -]?log/i.test(asset.transfer))
    throw new Error('Unknown Log profile. Convert source to Rec.709 first.')
  await copyTransforms(looks, profile)
  return `url(looks/in-${profile}.ctf) url(looks/out-rec709.ctf) `
}
export interface CompiledFilm {
  root: string
  files: string[]
  width: number
  height: number
  fps: number
  frames: number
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
    const lut = plan.gradeId + '.cube'
    await copyFile(join(assetRoot, lut), join(looks, lut))
    await copyFile(
      join(assetRoot, plan.musicTrackId + '.wav'),
      join(root, 'assets', plan.musicTrackId + '.wav'),
    )
    const video: string[] = [],
      ambient: [string[], string[]] = [[], []],
      files: string[] = []
    for (const [i, { asset, start, end, from, to, speed }] of cuts.entries()) {
      signal?.throwIfAborted()
      const info = await stat(asset.path)
      if (info.size !== asset.size || info.mtimeMs !== asset.mtimeMs)
        throw new Error('Source changed since scan')
      const ext = extname(asset.path)
      if (!/^\.[a-z0-9]+$/i.test(ext)) throw new Error('Invalid media extension')
      const src = 'assets/shot-' + i + ext
      await bindSource(root, src, asset.path)
      files.push(asset.path)
      const chain = await inputTransform(asset, looks)
      const shake = asset.motion > 0.4 ? await cameraShake(asset.path, from, to, signal) : 0
      const steady = shake > 0.008 ? '--of-stabilize: 28; ' : ''
      video.push(
        `<video data-openfilm-frame-cut="${plan.targetFps}" id="v${i}" at="${fixed(start)}" src="${src}#t=${fixed(from)},${fixed(to)}" speed="${speed}" muted style="object-fit: cover; ${steady}--of-lut: ${chain}url(looks/${lut})"></video>`,
      )
      // Detached audio: the picture never fades to black. Alternate lanes for a short J-cut.
      if (asset.hasAudio) {
        const lead = Math.min(0.02, from / speed, start - (cuts[i - 1]?.start ?? 0))
        const fade = Math.min(0.02, Math.floor((end - start) * 500) / 1000)
        const volume = asset.steadyAmbience
          ? 0.16
          : asset.voiceEnergySec.some(([a, b]) => a < to && b > from)
            ? 0.48
            : 0.23
        const role = asset.steadyAmbience ? 'ambience' : 'mixed'
        ambient[i % 2]!.push(
          `<audio data-sound-role="${role}" id="a${i}" at="${fixed(start - lead)}" src="${src}#t=${fixed(from - lead * speed)},${fixed(to)}" speed="${speed}" volume="${volume}" overrides='[{"fade":[${fade},${fade}]}]'></audio>`,
        )
      }
    }
    let title = ''
    if (plan.title) {
      const { templateId, primaryText, secondaryText } = plan.title
      const second = cuts[1]!
      const afterHook =
        templateId === 'minimal-opening' &&
        cuts.length >= 4 &&
        second.start <= 5 &&
        second.end - second.start >= 2.5
      const length = fixed(
        Math.min(3.8, duration * 0.85, afterHook ? second.end - second.start - 0.2 : Infinity),
      )
      const start =
        templateId === 'ending-card'
          ? duration - length
          : afterHook
            ? second.start + 0.1
            : Math.min(0.4, duration * 0.1)
      const page = await readFile(join(assetRoot, templateId + '.html'), 'utf8')
      const tokens: Record<string, string> = {
        PRIMARY: escapeText(primaryText),
        SECONDARY: escapeText(secondaryText ?? ''),
        DURATION: String(length),
      }
      await writeFile(
        join(root, 'title.html'),
        page.replace(/\{\{(PRIMARY|SECONDARY|DURATION)\}\}/g, (_, key: string) => tokens[key]!),
      )
      title = `<iframe id="title" src="title.html#t=0,${length}" at="${fixed(start)}"></iframe>`
    }
    const tracks = [
      title,
      video.join('\n'),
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
    return { root, files, width, height, fps: plan.targetFps, frames: Math.round(duration * plan.targetFps) }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}
