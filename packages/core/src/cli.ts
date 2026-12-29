#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { DirectorSchema, EditPlanSchema, RenderOptionsSchema } from './contracts.js'
import { runPipeline } from './pipeline.js'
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
      music: { type: 'string' },
      resolution: { type: 'string' },
      'contact-sheet': { type: 'string' },
      software: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  if (values.help || positionals[0] !== 'render' || positionals.length !== 2 || !values.out) {
    console.log(
      'unreel render <dir> --out <file.mp4> [--director local|antigravity|gemini|openai] [--title NAME] [--duration SEC] [--resolution 1080p|4k] [--music shoreline|postcards] [--grade natural-film|warm-nostalgia|crisp-urban] [--project DIR] [--contact-sheet FILE.png] [--software]',
    )
    if (!values.help) process.exitCode = 2
    return
  }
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
      contactSheet: values['contact-sheet'],
      hardware: !values.software,
    }),
    director,
    project: values.project,
    title: values.title,
    durationSec: z.coerce.number().positive().optional().parse(values.duration),
    gradeId: values.grade === undefined ? undefined : EditPlanSchema.shape.gradeId.parse(values.grade),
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
        quality: result.quality,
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
