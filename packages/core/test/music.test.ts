import { afterAll, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import {
  analyzeMusic,
  withMusic,
  musicCatalog,
  MusicManifestEntrySchema,
  cutsFor,
  musicManifest,
  musicMeta,
  assetRoot,
  gradeIds,
  EditPlanSchema,
  validatePlan,
  compileToOpenFilm,
  renderAndVerify,
  loadState,
  saveState,
  directEditPlan,
} from '../src/index.js'
import * as mediaModule from '../src/media.js'
import { media } from '../src/media.js'
import { catalog, clip, plan } from './fixtures.js'

const root = await mkdtemp(join(tmpdir(), 'unreel-music-'))
afterAll(() => rm(root, { recursive: true, force: true }))

it('pins every full recording, verifies the offline cache and preserves both legacy IDs', async () => {
  const library = musicCatalog()
  expect(library.find('postcards')?.title).toBe('Red Hair, Blue Sky')
  expect(library.find('shoreline')?.title).toBe('Hop')
  expect(musicManifest.length).toBeGreaterThanOrEqual(6)
  expect(musicManifest.length).toBeLessThanOrEqual(8)
  const licenses = await readFile(join(assetRoot, 'MUSIC_LICENSES.md'), 'utf8')
  for (const gradeId of gradeIds) {
    const picked = await directEditPlan(catalog, { director: 'local', gradeId })
    expect(library.recommend(gradeId)).toMatchObject({ gradeId, id: picked.musicTrackId })
  }
  for (const t of musicManifest) {
    expect(t.licenseUrl).toBe('https://creativecommons.org/publicdomain/zero/1.0/')
    for (const value of [t.title, t.author, t.sourceSha256, t.sourcePage, t.sourceUrl, t.licenseUrl])
      expect(licenses).toContain(value)
    expect(t.sourceSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(t.durationSec).toBeGreaterThanOrEqual(120)
    expect(t.durationSec).toBeLessThanOrEqual(210)
    expect(t.beatsSec.length).toBeGreaterThan(100)
    const path = library.find(t.id)!.path
    const data = await readFile(path)
    expect(await readFile(path + '.sha256', 'utf8')).toBe(
      t.sourceSha256 + ' ' + createHash('sha256').update(data).digest('hex'),
    )
    expect(data.indexOf('moov')).toBeLessThan(data.indexOf('mdat'))
    const probe = await media('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path])
    const info = JSON.parse(probe.data.toString()).streams[0]
    expect(info).toMatchObject({ codec_name: 'aac', channels: 2, sample_rate: '48000' })
    expect(Number(info.duration)).toBeCloseTo(t.durationSec, 1)
    expect(Number(info.bit_rate)).toBeGreaterThan(175000)
  }
})

it('requires an archive member and the archive hash together', () => {
  const track = musicManifest.find((t) => t.archiveMember)!
  expect(MusicManifestEntrySchema.safeParse(track).success).toBe(true)
  for (const field of ['archiveMember', 'archiveSha256'])
    expect(MusicManifestEntrySchema.safeParse({ ...track, [field]: undefined }).success).toBe(false)
})

const pulse =
  'aevalsrc=sin(2*PI*440*t)*if(lt(mod(t\\,0.625)\\,0.055)\\,0.6\\,0.015)*if(lt(t\\,4)\\,0.2\\,if(lt(t\\,9)\\,0.5\\,if(lt(t\\,15)\\,1\\,0.2))):s=48000:d=18'
it.each(['mp3', 'wav', 'm4a'])(
  'estimates a 96 BPM %s pulse, saves only local metadata and detects changed sources',
  async (ext) => {
    const path = join(root, 'private song.' + ext)
    await media('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', pulse, path])
    const t = await analyzeMusic(path)
    expect(t.bpm).toBeCloseTo(96, 0)
    expect(t.beatsSec[4]! - t.beatsSec[0]!).toBeCloseTo(2.5, 1)
    expect(t.sections.build).toBeGreaterThan(3)
    expect(t.sections.build).toBeLessThan(5)
    expect(t.sections.climax).toBeGreaterThan(9)
    expect(t.sections.outro).toBeCloseTo(15, 0)
    expect(musicMeta(t)).toEqual({ id: t.id, bpm: t.bpm, durationSec: t.durationSec, sections: t.sections })
    const imported = withMusic(withMusic(catalog, t), t)
    expect(imported.customTracks).toEqual([t])
    const edit = validatePlan({ ...plan, musicTrackId: t.id }, imported)
    await saveState(root, { catalog: imported, version: 1, plan: edit })
    expect((await loadState(root))?.catalog.customTracks).toEqual([t])
    await writeFile(path, 'modified')
    const local = { ...imported, assets: await assetsForCompile() }
    await expect(compileToOpenFilm(local, edit, { project: root })).rejects.toThrow('Music changed')
  },
)

it('falls back to container duration for an N/A audio stream duration', async () => {
  const path = join(root, 'duration.wav')
  await media('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', pulse, path])
  const probe = vi.spyOn(mediaModule, 'media').mockResolvedValueOnce({
    data: Buffer.from(
      JSON.stringify({ streams: [{ codec_name: 'pcm_s16le', duration: 'N/A' }], format: { duration: '18' } }),
    ),
    log: '',
  })
  try {
    expect((await analyzeMusic(path)).durationSec).toBe(18)
    expect(probe.mock.calls.map(([command]) => command)).toEqual(['ffprobe', 'ffmpeg'])
  } finally {
    probe.mockRestore()
  }
})

it('reports a removed import and a replaced parent directory as changed music', async () => {
  const dir = join(root, 'moved')
  await mkdir(dir)
  const path = join(dir, 'song.wav')
  await media('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', pulse, path])
  const track = await analyzeMusic(path)
  const local = withMusic({ ...catalog, assets: await assetsForCompile() }, track)
  const edit = { ...plan, musicTrackId: track.id }
  await rm(path)
  await expect(compileToOpenFilm(local, edit, { project: root })).rejects.toThrow(
    /^Music changed since import$/,
  )
  await rm(dir, { recursive: true })
  await writeFile(dir, 'was a directory')
  await expect(compileToOpenFilm(local, edit, { project: root })).rejects.toThrow(
    /^Music changed since import$/,
  )
})

it('rejects video-only, empty, damaged, short, unsupported and cancelled inputs', async () => {
  const path = join(root, 'no-audio.m4a')
  await media('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=s=32x32:d=6',
    '-c:v',
    'libx264',
    '-f',
    'mp4',
    path,
  ])
  await expect(analyzeMusic(path)).rejects.toThrow('audio')
  for (const data of ['', 'damaged']) {
    await writeFile(path, data)
    await expect(analyzeMusic(path)).rejects.toThrow()
  }
  const short = join(root, 'short.wav')
  await media('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=2', short])
  await expect(analyzeMusic(short)).rejects.toThrow('5–1800')
  await expect(analyzeMusic('music.ogg')).rejects.toThrow('extension')
  await expect(analyzeMusic(short, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
})

it('accepts only unique non-opening anchors and catalogued tracks', () => {
  const cue = { slotId: 'b', trackId: 'shoreline' }
  for (const musicCues of [
    [{ ...cue, at: 1 }],
    [{ ...cue, slotId: 'a' }],
    [{ ...cue, slotId: 'gone' }],
    [cue, cue],
    [cue, cue, cue],
  ])
    expect(EditPlanSchema.safeParse({ ...plan, musicCues }).success).toBe(false)
  expect(() => validatePlan({ ...plan, musicCues: [{ ...cue, trackId: 'unknown' }] }, catalog)).toThrow(
    'music track',
  )
  const shots = plan.shots.map((s) => ({ ...s, outSec: 2.5 }))
  expect(validatePlan({ ...plan, shots, musicCues: [cue] }, catalog).musicCues).toEqual([cue])
})

it('reserves full music windows in whole output frames, even after beat alignment and speed changes', () => {
  const assets = ['a', 'b', 'c'].map((id) => clip(id))
  const local = { ...catalog, assets }
  const edit = {
    ...plan,
    shots: assets.map(({ id }) => ({ ...plan.shots[0]!, slotId: id, clipId: id, speed: 2, outSec: 5 })),
    musicCues: [
      { slotId: 'c', trackId: 'gondola' },
      { slotId: 'b', trackId: 'shoreline' },
    ],
  }
  const accepted = validatePlan(edit, local)
  expect(cutsFor(accepted, local).map((cut) => cut.end - cut.start)).toEqual([2.5, 2.5, 2.5])
  for (const i of [0, 1, 2]) {
    const shots = edit.shots.map((shot, j) => (j === i ? { ...shot, outSec: 4.99 } : shot))
    expect(() => validatePlan({ ...edit, shots }, local)).toThrow('Music cues too close')
  }
  expect(() => validatePlan({ ...edit, targetFps: 25 }, local)).toThrow('Music cues too close')
})

async function assetsForCompile() {
  return Promise.all(
    ['a', 'b'].map(async (id) => {
      const path = join(root, id + '.mp4')
      await writeFile(path, id)
      const { size, mtimeMs } = await stat(path)
      return clip(id, { size, mtimeMs, path, durationSec: 100, hasAudio: false })
    }),
  )
}
it('plays through the full first recording before fading into a continuation', async () => {
  const edit = { ...plan, shots: plan.shots.map((s) => ({ ...s, outSec: 90 })) }
  const film = await compileToOpenFilm({ ...catalog, assets: await assetsForCompile() }, edit, {
    project: root,
  })
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  expect(html).toContain('id="music-1" data-sound-role="music" at="136.136"')
  expect(html).toContain('score-postcards.m4a#t=0,136.136')
})

it('rejects a sub-quarter-second score before compilation and never emits a tiny loop tail', async () => {
  const short = { ...plan, shots: plan.shots.map((s) => ({ ...s, outSec: 0.1 })) }
  expect(() => validatePlan(short, catalog)).toThrow('Music cues too close')
  const assets = await assetsForCompile()
  const edit = { ...plan, shots: plan.shots.map((s) => ({ ...s, outSec: 68.2 })) }
  const film = await compileToOpenFilm({ ...catalog, assets }, edit, { project: root })
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  expect(film.frames / film.fps).toBeGreaterThan(136.136)
  expect(film.frames / film.fps).toBeLessThan(136.386)
  expect(html).toContain('score-postcards.m4a#t=0,136.136')
  expect(html).not.toContain('id="music-1"')
})

it('renders a real chapter bridge preserving only the location tone between two recordings', async () => {
  const assets = await Promise.all(
    ['a', 'b'].map(async (id, i) => {
      const path = join(root, 'bridge-' + id + '.mp4')
      await media('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        (i ? 'smptebars' : 'testsrc2') + '=size=320x180:rate=30:duration=5',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=997:sample_rate=48000:duration=5',
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
        path,
      ])
      const { size, mtimeMs } = await stat(path)
      return clip(id, { path, size, mtimeMs, steadyAmbience: true, durationSec: 5 })
    }),
  )
  const edit = {
    ...plan,
    shots: plan.shots.map((s) => ({ ...s, outSec: 5 })),
    musicCues: [{ slotId: 'b', trackId: 'coexistenz' }],
  }
  const film = await compileToOpenFilm({ ...catalog, assets }, edit, { project: root })
  const html = await readFile(join(film.root, 'film.html'), 'utf8')
  const boundary = film.starts[1]!
  expect(html).toContain('score-postcards.m4a#t=0,' + Number(boundary.toFixed(9)) + '"')
  expect(html).toContain('"fade":[0.02,1.2]')
  const start = Number(/id="music-1" data-sound-role="music" at="([\d.]+)"/.exec(html)?.[1])
  expect(start - boundary).toBeGreaterThanOrEqual(1.2)
  expect(start - boundary).toBeLessThanOrEqual(2)
  const out = join(root, 'bridge.mp4')
  const result = await renderAndVerify(film, { out })
  expect(result.lufs).toBeGreaterThanOrEqual(-16)
  expect(result.lufs).toBeLessThanOrEqual(-12)
  expect(result.peakDbtp).toBeLessThanOrEqual(-1)
  const { data } = await media('ffmpeg', [
    '-v',
    'error',
    '-i',
    out,
    '-ac',
    '1',
    '-ar',
    '8000',
    '-f',
    's16le',
    'pipe:1',
  ])
  // Orthogonal projection removes the known location tone. Any score remains broadband.
  function levels(from: number) {
    let power = 0,
      sin = 0,
      cos = 0
    for (let i = 0; i < 8000; i++) {
      const sample = data.readInt16LE((Math.round(from * 8000) + i) * 2)
      const angle = (2 * Math.PI * i * 997) / 8000
      sin += sample * Math.sin(angle)
      cos += sample * Math.cos(angle)
      power += sample * sample
    }
    const tone = (2 * (sin * sin + cos * cos)) / 8000
    return { tone, rest: power - tone }
  }
  const gap = levels(boundary + 0.2)
  expect(gap.tone).toBeGreaterThan(8000 * 50 ** 2)
  expect(gap.rest).toBeLessThan(gap.tone * 0.05)
  expect(levels(1).rest).toBeGreaterThan(gap.rest * 10)
  expect(levels(start + 1.2).rest).toBeGreaterThan(gap.rest * 10)
})
