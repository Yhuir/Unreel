import { build } from 'esbuild'
import { rm } from 'node:fs/promises'
await rm('dist', { recursive: true, force: true })
for (const [name, file, format] of [
  ['main', 'main/index', 'cjs'],
  ['preload', 'preload/index', 'cjs'],
  ['worker', 'worker/engine-worker', 'esm'],
]) {
  await build({
    entryPoints: ['src/' + file + '.ts'],
    outfile: 'dist/' + name + '.' + (format === 'esm' ? 'mjs' : 'cjs'),
    target: 'node22',
    platform: 'node',
    format,
    bundle: true,
    external: ['electron', 'sharp', '@unreel/core', 'zod'],
  })
}
