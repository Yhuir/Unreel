import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { readFile } from 'node:fs/promises'

const tracks = JSON.parse(
  await readFile(
    new URL('../../../packages/core/assets/cinematic-memories/music-manifest.json', import.meta.url),
    'utf8',
  ),
)
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/renderer/', import.meta.url)),
    loader: 'tsx',
    contents: `
    import {createRoot} from 'react-dom/client'
    import {Direct} from './Direct'
    import {Screen} from './Screen'
    import {update} from './store'
    const root=createRoot(document.querySelector('main'))
    const clips=['a','b'].map((id,i)=>({id,kind:i?'photo':'video',capturedAt:'2026-01-01T00:00:00Z'}))
    update({page:2,library:{tracks:window.tracks,clips}})
    const track={id:'local-song',title:'Song',bpm:96}
    window.unreel={send:async request=>{
      if(request.type==='importMusic')return {type:'music',track}
      if(request.type==='generate'){
        window.captions=request.options.captions
        const plan={...request.options,shots:clips.map(({id})=>({slotId:id,clipId:id,alternativeClipIds:[]}))}
        const film={plan,starts:[0,3]}
        root.render(<Screen film={film}/>)
        return {type:'film',film}
      }
      if(request.type==='edit')window.change=request.change
      return {type:'ok'}
    }}
    root.render(<Direct settingsOpen={false}/>)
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
  await page.evaluate((t) => {
    window.tracks = t
  }, tracks)
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.getByText('根据 2 项素材自动编排', { exact: true }).waitFor()
  const button = (name) => page.getByRole('button', { name })
  await button(/Warm Caramel/).click()
  assert.equal(await button(/Gondellied/).getAttribute('aria-pressed'), 'true')
  await button('导入本地音乐').click()
  await button(/Song.*96 BPM/).waitFor()
  assert.equal(await button(/Song.*96 BPM/).getAttribute('aria-pressed'), 'true')
  const captions = page.getByRole('switch', { name: '口播字幕' })
  assert.equal(await captions.isChecked(), true)
  await captions.press('Space')
  assert.equal(await captions.isChecked(), false)
  await button('开始制作').click()
  const select = page.getByLabel('切换配乐')
  await select.waitFor()
  assert.equal(await page.evaluate(() => window.captions), false)
  assert.equal(await select.inputValue(), 'local-song')
  assert.equal(await select.locator('option').count(), tracks.length + 1)
  await select.selectOption('gondola')
  await page.waitForFunction(() => window.change)
  assert.deepEqual(await page.evaluate(() => window.change), { kind: 'music', music: 'gondola' })
  console.log('Grade recommendation, import selection and playback track switching passed')
} finally {
  await browser.close()
}
