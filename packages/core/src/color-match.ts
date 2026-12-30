import { createHash } from 'node:crypto'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ColorStats, GradeId, MediaAsset } from './contracts.js'
import { colorEngine, displayTransforms, photoGradeMapper } from './openfilm-adapter.js'
import { assetRoot } from './style-pack.js'

export const targets: Record<GradeId, ColorStats> = {
  'south-sun': { yLow: 28, yAvg: 76.5, yHigh: 143, satAvg: 12, uAvg: 121, vAvg: 134.5 },
  'warm-caramel': { yLow: 23, yAvg: 76, yHigh: 145, satAvg: 15.5, uAvg: 119, vAvg: 139.5 },
  'moody-film': { yLow: 24, yAvg: 67, yHigh: 132, satAvg: 10.5, uAvg: 121.3, vAvg: 135 },
  'crisp-urban': { yLow: 24, yAvg: 82, yHigh: 156, satAvg: 13, uAvg: 129, vAvg: 126 },
}
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x))
const step = (x: number, n: number) => Math.round(x / n) * n

export function matchShot(s: ColorStats | undefined, grade: GradeId) {
  if (!s) return null
  const t = targets[grade]
  if (
    Math.abs(s.yAvg - t.yAvg) <= 5 &&
    Math.abs(s.uAvg - t.uAvg) <= 3 &&
    Math.abs(s.vAvg - t.vAvg) <= 3 &&
    Math.abs(s.satAvg - t.satAvg) <= 4 &&
    Math.abs(s.yLow - t.yLow) <= 8 &&
    Math.abs(s.yHigh - t.yHigh) <= 12
  )
    return null
  const sky = s.yLow > 75
  // Anchor the mean, but leave room for the darkest decile. Never stretch a flat sky.
  const pivot = t.yAvg + 1 + (sky ? 9 : 0)
  const contrast = (t.yHigh - t.yLow) / Math.max(1, s.yHigh - s.yLow)
  const gain = step(
    clamp(Math.min(contrast, (pivot - 21) / Math.max(1, s.yAvg - s.yLow)), 0.3, sky ? 0.92 : 1.55),
    0.025,
  )
  const lift = step(pivot - 16 - (s.yAvg - 16) * gain, 2)
  // The print emulation contributes a small bias of its own. Preserve local hue
  // differences by correcting the mean chroma separately from the CDL slope.
  const sat = step(clamp(t.satAvg / Math.max(1, s.satAvg), 0.52, 1.12), 0.05)
  const u = step(clamp(t.uAvg - 128 - (s.uAvg - 128) * sat, -24, 24), 2)
  const v = step(clamp(t.vAvg - 128 - (s.vAvg - 128) * sat, -24, 24), 2)
  return { gain, lift, sat, u, v }
}
type Match = NonNullable<ReturnType<typeof matchShot>>
function distance(a: Match, b: Match) {
  return Math.hypot((a.gain - b.gain) * 60, a.lift - b.lift, (a.sat - b.sat) * 10, a.u - b.u, a.v - b.v)
}
// Deterministic farthest-first representatives, capped per timeline, not per camera.
function buckets(assets: MediaAsset[], grade: GradeId) {
  const matches = new Map<string, Match>()
  for (const asset of assets) {
    const match = matchShot(asset.colorStats, grade)
    if (match) matches.set(asset.id, match)
  }
  const candidates = [...matches.values()]
  if (!candidates.length) return matches
  const centers: Match[] = [candidates[0]!]
  while (centers.length < 6) {
    let max = -1,
      best = candidates[0]!
    for (const candidate of candidates) {
      const d = Math.min(...centers.map((c) => distance(candidate, c)))
      if (d > max) {
        best = candidate
        max = d
      }
    }
    if (max === 0) break
    centers.push(best)
  }
  for (const [id, m] of matches)
    matches.set(
      id,
      centers.reduce((a, b) => (distance(a, m) <= distance(b, m) ? a : b)),
    )
  return matches
}
type File = { name: string } & ({ path: string } | { text: string })
export async function gradeChains(assets: MediaAsset[], grade: GradeId) {
  const matches = buckets(assets, grade)
  const { newCtf, setOp, cdlXml } = await colorEngine()
  const palette = grade + '.cube'
  return (asset: MediaAsset): File[] => {
    const files: File[] = displayTransforms(asset.hdr, asset.transfer)
    const m = matches.get(asset.id) ?? matchShot(asset.colorStats, grade)
    if (m) {
      const { gain, lift, sat, u, v } = m
      const saturation = sat / gain
      const offset = [1.5748 * v, -0.187324 * u - 0.468124 * v, 1.8556 * u].map(
        (c) => lift / 219 + c / (224 * saturation),
      )
      const xml = cdlXml('match', { slope: [gain, gain, gain], offset, saturation })
      const hash = createHash('sha256').update(xml).digest('hex').slice(0, 16)
      files.push({ name: 'match-' + hash + '.ctf', text: setOp(newCtf(hash), 'match', xml) })
    }
    return [...files, { name: palette, path: join(assetRoot, palette) }]
  }
}
export async function stageGrades(
  assets: MediaAsset[],
  grade: GradeId,
  looks: string,
  chain?: Awaited<ReturnType<typeof gradeChains>>,
) {
  chain ??= await gradeChains(assets, grade)
  const staged = new Set<string>()
  const styles = new Map<string, string>()
  for (const asset of assets) {
    const files = chain(asset)
    for (const file of files) {
      if (staged.has(file.name)) continue
      const path = join(looks, file.name)
      if ('text' in file) await writeFile(path, file.text)
      else await copyFile(file.path, path)
      staged.add(file.name)
    }
    styles.set(asset.id, files.map((f) => 'url(looks/' + f.name + ')').join(' '))
  }
  return styles
}

export function readGradeFiles(files: File[]) {
  return Promise.all(
    files.map(async (f) => ({
      name: f.name,
      text: 'text' in f ? f.text : await readFile(f.path, 'utf8'),
    })),
  )
}

export function photoGrader() {
  const mappers = new Map<string, ReturnType<typeof photoGradeMapper>>()
  return async (files: File[], rgb: Buffer) => {
    const key = files.map((f) => f.name).join('/')
    let mapper = mappers.get(key)
    if (!mapper) {
      mapper = readGradeFiles(files).then(photoGradeMapper)
      mappers.set(key, mapper)
    }
    const apply = await mapper
    apply(rgb)
  }
}

// Style cards use a common poster. Evaluate its transforms directly, without
// launching a decoder or baking any of the four trial grades to disk.
export async function gradePreview(asset: MediaAsset, grade: GradeId, rgb: Buffer) {
  const chain = await gradeChains([asset], grade)
  const { compile, parseColorTransform } = await colorEngine()
  const ops = await Promise.all(
    chain(asset).map(async (f) =>
      parseColorTransform('text' in f ? f.text : await readFile(f.path, 'utf8'), f.name),
    ),
  )
  const apply = compile(ops.flat())
  const pixel = [0, 0, 0]
  const result = Buffer.alloc(rgb.length)
  for (let i = 0; i < rgb.length; i += 3) {
    apply(rgb[i]! / 255, rgb[i + 1]! / 255, rgb[i + 2]! / 255, pixel)
    for (let j = 0; j < 3; j++) result[i + j] = clamp(Math.round(pixel[j]! * 255), 0, 255)
  }
  return result
}
