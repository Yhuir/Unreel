import { build } from 'esbuild'
import { rm } from 'node:fs/promises'
import { validateCommercialApiUrl } from './src/main/release-config.ts'

const commercialApiUrl = validateCommercialApiUrl(process.env.UNREEL_COMMERCIAL_API_URL)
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
    define: { __UNREEL_COMMERCIAL_API_URL__: JSON.stringify(commercialApiUrl ?? '') },
    external: ['electron', 'sharp', '@unreel/core', 'zod'],
  })
}
