// Like the cover dialog, exercise native focus and form submission in Chromium.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/renderer/', import.meta.url)),
    loader: 'tsx',
    contents: `
    import {createRoot} from 'react-dom/client'
    import {Screen} from './Screen'
    import {update} from './store'
    const shots=['first','second'].map(slotId=>({slotId,clipId:slotId,alternativeClipIds:[]}))
    const film={starts:[6,10],previewDurationSec:6.333333333333333,plan:{shots}}
    update({film,library:{clips:shots.map(s=>({id:s.clipId}))}})
    window.changes=[]
    window.unreel={send: async ({change})=>{window.changes.push(change);return {type:'ok'}}}
    createRoot(document.querySelector('div')).render(<Screen film={film}/>)
  `,
  },
  bundle: true,
  jsx: 'automatic',
  write: false,
})
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  await page.setContent('<div></div>')
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.getByText(/预告 6\.3 秒/).waitFor()
  await page.getByRole('button', { name: '文案' }).click()
  const row = page.getByRole('group', { name: '镜头 2' })
  const title = row.getByLabel('章节标题')
  const submit = page.getByRole('button', { name: '应用文案' })
  for (const name of ['章号', '章节副标题']) {
    await row.getByLabel(name).fill('第二章')
    await title.fill('   ')
    await submit.click()
    assert.deepEqual(await page.evaluate(() => window.changes), [])
    assert.match(await row.textContent(), /请填写章节标题/)
    assert.equal(await title.getAttribute('aria-invalid'), 'true')
    assert.equal(await title.evaluate((e) => e === document.activeElement), true)
    await row.getByLabel(name).fill('')
  }
  await row.getByLabel('章号').fill('02')
  await title.fill('雨后')
  await submit.click()
  await page.waitForFunction(() => window.changes.length > 0)
  const changes = await page.evaluate(() => window.changes)
  assert.equal(changes.length, 1)
  assert.equal(changes[0].kind, 'copy')
  assert.deepEqual(changes[0].shots[1].chapterTitle, { primary: '雨后', number: '02', secondary: undefined })
  console.log('Preview duration rounded, incomplete chapter blocked and focused, one corrected batch sent')
} finally {
  await browser.close()
}
