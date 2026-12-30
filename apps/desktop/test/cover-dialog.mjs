// Run with node apps/desktop/test/cover-dialog.mjs after @unreel/core install:browser.
// Use Chromium for native <dialog> cancellation and inherited fieldset disabling.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/renderer/', import.meta.url)),
    loader: 'tsx',
    contents: `
      import {createRoot} from 'react-dom/client'
      import {CoverDialog} from './Dialogs'
      import {update} from './store'
      update({library:{clips:[{id:'a',name:'lake',duration:5,kind:'video'},{id:'b',name:'photo',duration:6,kind:'photo'}]}})
      const root = createRoot(document.querySelector('main'))
      root.render(<CoverDialog close={() => root.unmount()} />)
    `,
  },
  bundle: true,
  jsx: 'automatic',
  write: false,
})
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  await page.setContent('<main></main>')
  await page.evaluate(() => {
    window.commands = []
    window.previews = []
    window.unreel = {
      send: async ({ type, spec }) => {
        window.commands.push(type)
        if (type === 'coverExport')
          return new Promise((resolve) => {
            window.finish = () => resolve({ type: 'ok' })
          })
        if (type === 'coverPreview') {
          window.previews.push(spec)
          return {
            type: 'cover',
            url: 'about:blank',
            spec: spec ?? {
              frames: Array(3).fill({ clipId: 'a', atSec: 1 }),
              title: 'Lake',
              layout: 'editorial-center',
            },
          }
        }
        return { type: 'ok' }
      },
    }
  })
  await page.addScriptTag({ content: outputFiles[0].text })
  const dialog = page.locator('dialog[open]')
  const photo = dialog.getByRole('button', { name: 'photo' })
  await photo.click()
  await page.waitForFunction(() => window.previews.at(-1)?.frames[0]?.clipId === 'b')
  assert.deepEqual(await page.evaluate(() => window.previews.at(-1).frames[0]), { clipId: 'b', atSec: 0 })
  assert.equal(await photo.getAttribute('title'), 'photo')
  await photo.click()
  await dialog.getByText('导出封面 JPG').click()
  await dialog.getByText('正在保存…').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await dialog.count(), 1)
  assert.equal(await dialog.locator('input:enabled,button:enabled').count(), 0)
  await page.evaluate(() => window.finish())
  await dialog.getByText('已保存 JPG 封面').waitFor()
  assert.equal(await dialog.getByLabel('封面标题').isEnabled(), true)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => window.commands.includes('coverClose'))
  assert.equal(await dialog.count(), 0)
  assert.deepEqual(await page.evaluate(() => window.commands), [
    'coverPreview',
    'coverPreview',
    'coverExport',
    'coverClose',
  ])
  console.log('Cover save locks editing and Escape, then restores controls and allows close')
} finally {
  await browser.close()
}
