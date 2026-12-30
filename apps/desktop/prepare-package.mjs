import { execFileSync } from 'node:child_process'
import { mkdir, cp, copyFile, access } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import sharp from 'sharp'
import { assetRoot, cinematicMemories } from '@unreel/core'
import { createRequire } from 'node:module'
import { path as ffmpeg } from '@seankit/ffmpeg'
import { path as ffprobe } from '@seankit/ffprobe'

const require = createRequire(import.meta.url)
const run = (script, args = []) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' })
const support = 'dist/support'
const tools = join(support, 'tools')
const licenses = join(support, 'licenses')
await mkdir(tools, { recursive: true })
await mkdir(licenses, { recursive: true })
await sharp('icon.svg').png().toFile(join(support, 'icon.png'))

// Stage native dependencies on the target OS and architecture, outside asar.
for (const path of [ffmpeg, ffprobe]) {
  if (!path) throw new Error('Missing media tools for this platform')
  const terms = execFileSync(path, ['-hide_banner', '-L'], { encoding: 'utf8' })
  if (!terms.includes('GNU General Public License') || terms.includes('nonfree'))
    throw new Error('Unsupported media tools license')
  await copyFile(path, join(tools, basename(path)))
  for (const file of ['LICENSE', 'BUILDINFO.json', 'README.md']) {
    await copyFile(join(dirname(path), '..', file), join(licenses, basename(path) + '-' + file))
  }
}
const playwright = join(dirname(require.resolve('playwright-core/package.json')), 'cli.js')
run(playwright, ['install', 'chromium-headless-shell'])
const report = run(playwright, ['install', '--dry-run', 'chromium-headless-shell'])
const browser = report.match(/Install location:\s*(.+chromium_headless_shell-\d+)/)?.[1]
if (!browser) throw new Error('Cannot locate Chromium headless shell')
await cp(browser, join(support, 'browsers', basename(browser)), { recursive: true })

const core = createRequire(require.resolve('@unreel/core'))
const engine = dirname(core.resolve('openfilm/package.json'))
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md'])
  await copyFile(join(engine, name), join(licenses, 'engine-' + name))
await copyFile('../../LICENSE', join(licenses, 'Unreel-LICENSE'))
for (const name of [
  'react',
  'react-dom',
  'zustand',
  'lucide-react',
  '@tanstack/react-virtual',
  'tailwindcss',
]) {
  await copyFile(join('node_modules', name, 'LICENSE'), join(licenses, name.replace('/', '-') + '-LICENSE'))
}
for (const grade of cinematicMemories.grades) await access(join(assetRoot, grade + '.cube'))
for (const track of cinematicMemories.tracks) await access(join(assetRoot, track.id + '.wav'))
