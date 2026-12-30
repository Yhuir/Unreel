import { execFileSync } from 'node:child_process'
import { mkdir, cp, copyFile, access, stat, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import sharp from 'sharp'
import { assetRoot, cinematicMemories, loadSkills, skillIds } from '@unreel/core'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { path as ffmpeg } from '@seankit/ffmpeg'
import { path as ffprobe } from '@seankit/ffprobe'

process.chdir(dirname(fileURLToPath(import.meta.url)))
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
for (const file of [
  'music-manifest.json',
  'MUSIC_LICENSES.md',
  ...cinematicMemories.tracks.map((t) => join('music', t.id + '.m4a')),
]) {
  const info = await stat(join(assetRoot, file))
  if (!info.isFile() || !info.size) throw new Error('Missing or empty music asset: ' + file)
}

await access(join(assetRoot, 'director-skill.md'))
for (const template of cinematicMemories.templates) await access(join(assetRoot, template + '.html'))
const skillFiles = (await readdir(join(assetRoot, 'skills'))).filter((name) => name.endsWith('.md'))
const skills = loadSkills()
if (skillFiles.length !== skillIds.length || skillIds.some((id) => !skillFiles.includes(id + '.md') || !skills[id].trim()))
  throw new Error('Director skills are missing, empty or undeclared')

// Speech models belong in userData/models, never in staged application resources.
for (const dir of ['dist', assetRoot, join(engine, 'models')]) {
  for (const file of await readdir(dir, { recursive: true })) {
    if (/(?:ggml[-_]|whisper).+\.(?:bin|gguf|onnx)$/i.test(file))
      throw new Error('Unexpected speech model in package resources')
  }
}
