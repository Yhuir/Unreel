import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
export default defineConfig({
  base: './',
  resolve: {
    alias: {
      '@unreel/core/cloud-tiers': fileURLToPath(new URL('../../packages/core/src/cloud-tiers.ts', import.meta.url)),
      '@unreel/core/editorial-rules': fileURLToPath(new URL('../../packages/core/src/editorial-rules.ts', import.meta.url)),
      '@unreel/core': fileURLToPath(new URL('../../packages/core/src/index.ts', import.meta.url)),
    },
  },
  plugins: [react(), tailwind()],
  build: { outDir: 'dist/renderer', target: 'esnext' },
})
