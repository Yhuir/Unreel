#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { CoverSpecSchema, DirectorSchema, EditPlanSchema, RenderOptionsSchema, ScenePresetSchema } from './contracts.js'
import { runPipeline } from './pipeline.js'
import { loadState, saveState } from './scanner.js'
import { renderCover, selectCoverSpec } from './cover.js'
import { selectDirector } from './provider.js'

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      director: { type: 'string' },
      project: { type: 'string' },
      title: { type: 'string' },
      duration: { type: 'string' },
      grade: { type: 'string' },
      preset: { type: 'string' },
      music: { type: 'string' },
      'music-file': { type: 'string' },
      resolution: { type: 'string' },
      cover: { type: 'string' },
      layout: { type: 'string' },
      subtitle: { type: 'string' },
      eyebrow: { type: 'string' },
      'contact-sheet': { type: 'string' },
      captions: { type: 'boolean' },
      'no-captions': { type: 'boolean' },
      'model-dir': { type: 'string' },
      software: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  if (!values.help && positionals[0] === 'cover' && positionals.length === 2 && values.cover) {
    const project = positionals[1]!
    const state = await loadState(project)
    if (!state?.plan) throw new Error('Missing edit plan')
    const initial = state.cover ?? state.plan.cover ?? selectCoverSpec(state.plan, state.catalog)
    const spec = CoverSpecSchema.parse({
      ...initial,
      title: values.title ?? initial.title,
      subtitle: values.subtitle ?? initial.subtitle,
      eyebrow: values.eyebrow ?? initial.eyebrow,
      layout: values.layout ?? initial.layout,
    })
    await renderCover(state.plan, state.catalog, spec, values.cover, { filmRoot: state.filmRoot })
    await saveState(project, { ...state, cover: spec, plan: { ...state.plan, cover: spec } })
    console.log(values.cover)
    return
  }
  if (values.help || positionals[0] !== 'render' || positionals.length !== 2 || !values.out) {
    console.log(
      'unreel render <dir> --out <file.mp4> [--director local|antigravity|gemini|openai] [--preset travel-cinema|daily-journal|cafe-food|urban-doc] [--title NAME] [--duration SEC] [--resolution 1080p|4k] [--music ID | --music-file PATH] [--grade south-sun|warm-caramel|moody-film|crisp-urban] [--project DIR] [--contact-sheet FILE.png] [--cover FILE.jpg|auto] [--captions | --no-captions] [--model-dir DIR] [--software]',
    )
    console.log(
      'unreel cover <project> --cover FILE.jpg [--title NAME] [--subtitle TEXT] [--eyebrow TEXT] [--layout editorial-center|handwritten-asym]',
    )
    if (!values.help) process.exitCode = 2
    return
  }
  if (values.captions && values['no-captions']) throw new Error('Choose either --captions or --no-captions')
  const director = values.director ? DirectorSchema.parse(values.director) : selectDirector()
  const abort = new AbortController()
  process.once('SIGINT', () => abort.abort())
  process.once('SIGTERM', () => abort.abort())
  console.error('Director', director)
  let previous = ''
  const result = await runPipeline(positionals[1]!, {
    ...RenderOptionsSchema.parse({
      out: values.out,
      resolution: values.resolution,
      cover: values.cover === 'auto' ? true : values.cover,
      contactSheet: values['contact-sheet'],
      hardware: !values.software,
    }),
    director,
    captions: !values['no-captions'],
    modelDir: values['model-dir'],
    project: values.project,
    title: values.title,
    scenePreset: ScenePresetSchema.optional().parse(values.preset),
    durationSec: z.coerce.number().positive().optional().parse(values.duration),
    gradeId: values.grade === undefined ? undefined : EditPlanSchema.shape.gradeId.parse(values.grade),
    musicFile: values['music-file'],
    musicTrackId: EditPlanSchema.shape.musicTrackId.optional().parse(values.music),
    signal: abort.signal,
    onProgress(step, fraction) {
      const line = step + ' ' + Math.floor(fraction * 10) * 10 + '%'
      if (line !== previous) console.error(line)
      previous = line
    },
  })
  console.log(
    JSON.stringify(
      {
        output: result.output,
        project: result.project,
        director,
        skipped: result.skipped,
        captionWarning: result.captionWarning,
        quality: result.quality,
        cover: result.cover,
      },
      null,
      2,
    ),
  )
}
main().catch((error: unknown) => {
  console.error((error instanceof Error ? error.message : 'Render failed').replace(/openfilm/gi, 'engine'))
  process.exitCode = 1
})
