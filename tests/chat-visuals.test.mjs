import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp,mkdir,readFile,rm,writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'vite'
import { chromium } from 'playwright-core'
import { chooseWorkspacePath } from './fixtures/workspace-picker.mjs'
import { setHarness } from './fixtures/agent-settings.mjs'

test('both providers preview and publish a recoverable, interactive visual in a document-free chat',{timeout:120_000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-visuals-'))
  const saved=Object.fromEntries(['PATH','REPO_WORKSPACE_WEB_DATA','CLAUDE_CONFIG_DIR'].map(key=>[key,process.env[key]]))
  const data=join(dir,'data')
  const shots=process.env.REPO_WORKSPACE_VISUAL_SCREENSHOTS
  const sql=query=>execFileSync('sqlite3',['-cmd','.timeout 5000',join(data,'workspace.sqlite'),query],{encoding:'utf8'}).trim()
  let browser,server
  try {
    process.env.PATH=dir+':'+saved.PATH
    process.env.REPO_WORKSPACE_WEB_DATA=data
    process.env.CLAUDE_CONFIG_DIR=join(dir,'claude-config')
    const fixture=await readFile(new URL('./fixtures/chat-visuals.cjs',import.meta.url))
    for (const provider of ['codex','claude']) await writeFile(join(dir,provider),fixture,{mode:0o700})
    const repo=join(dir,'benchmarks')
    await mkdir(repo)
    server=await createServer({configFile:'vite.web.config.js',server:{
      port:5301,strictPort:false,hmr:false,
      headers:{'Content-Security-Policy':"default-src 'self'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; style-src 'self' 'unsafe-inline'"},
    },logLevel:'error'})
    await server.listen()
    const url='http://127.0.0.1:'+server.httpServer.address().port
    browser=await chromium.launch({channel:'chrome'})
    for (const provider of ['codex','claude']) {
      const page=await browser.newPage({viewport:{width:1320,height:820},reducedMotion:'reduce'})
      await page.addInitScript(()=>{
        window.WebSocket=class extends window.WebSocket {
          constructor(url,protocols) {
            super(url,protocols)
            if (new URL(url).pathname==='/api/workspace') window.visualSocket=this
          }
        }
      })
      await page.goto(url)
      if (provider==='claude') await page.locator('#new-session').click()
      await chooseWorkspacePath(page,repo)
      await setHarness(page,provider)
      const prompt=page.getByRole('textbox',{name:'Message',exact:true})
      const card=page.locator('.chat-visual')
      const trigger=card.getByRole('button',{name:'Expand Benchmark timings'})
      const summary='Measurement notes'
      const message=page.locator('.message-body strong').getByText('indexed',{exact:true})
      const notes=scope=>scope.frameLocator('iframe').getByText(summary,{exact:true})
      const hint=scope=>scope.frameLocator('iframe').getByText('Median of 20 local runs after warm-up.',{exact:true})
      await prompt.fill('Show these benchmark timings as an inline bar chart.')
      await prompt.press('Enter')
      await trigger.waitFor({timeout:35000})
      assert.equal(await card.count(),1)
      const run=await card.getAttribute('data-visual-turn')
      const screenshot=await readFile(join(dir,provider+'-preview.png'))
      if (shots) await writeFile(join(shots,`${provider}-agent-preview.png`),screenshot)
      const screenshotPixels=await page.evaluate(async encoded=>{
        const bytes=Uint8Array.from(atob(encoded),char=>char.charCodeAt(0))
        const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}))
        const canvas=new OffscreenCanvas(bitmap.width,bitmap.height)
        const context=canvas.getContext('2d')
        context.drawImage(bitmap,0,0)
        const {data}=context.getImageData(0,0,bitmap.width,bitmap.height)
        let bars=0,labels=0
        for (let y=50;y<155;y++) {
          for (let x=0;x<bitmap.width;x++) {
            const i=(y*bitmap.width+x)*4
            if (data[i]===152 && data[i+1]===83 && data[i+2]===54) bars++
            if (x>=278 && data[i]===52 && data[i+1]===44 && data[i+2]===36) labels++
          }
        }
        bitmap.close()
        return {bars,labels}
      },screenshot.toString('base64'))
      assert.ok(screenshotPixels.bars>100,'The screenshot contains a painted benchmark bar')
      assert.ok(screenshotPixels.labels>20,'The narrow screenshot includes values at the right edge')
      const receipt=JSON.parse(await readFile(join(dir,provider+'-receipt.json'),'utf8'))
      assert.match(receipt.visualId,/^[a-f0-9-]{36}$/)
      assert.equal(sql(`SELECT count(*) FROM session_visuals WHERE id='${receipt.visualId}' AND run='${run}'`),'1')
      assert.equal(sql(`SELECT count(*) FROM session_documents WHERE session_id=(SELECT session FROM session_visuals WHERE id='${receipt.visualId}')`),'0')

      const frame=card.locator('iframe')
      const scope=card.frameLocator('iframe')
      assert.equal(await frame.getAttribute('sandbox'),'')
      assert.equal(await frame.evaluate(el=>el.contentDocument),null)
      assert.match(await scope.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'),/default-src 'none'/)
      assert.equal(await scope.locator('script, a, link, form, iframe').count(),0)
      await notes(card).click()
      await hint(card).waitFor()
      await writeFile(join(dir,provider+'-finish'),'')
      await message.waitFor()
      await page.getByText('Response complete',{exact:true}).waitFor()
      assert.equal(await page.locator('.message-body pre code').getByText('<p>ordinary code sample</p>').count(),1)
      assert.equal(await card.count(),1)
      // Streaming and duplicate tool delivery preserve the mounted inline frame.
      await hint(card).waitFor()
      await notes(card).click()

      for (const width of [1320,390]) {
        await page.setViewportSize({width,height:820})
        await trigger.scrollIntoViewIfNeeded()
        const bounds=await card.boundingBox()
        assert.ok(bounds.x>=0 && bounds.x+bounds.width<=width+1)
        const scrollTop=await page.locator('#messages').evaluate(el=>el.scrollTop)
        if (shots) await page.screenshot({path:join(shots,`${provider}-${width}-inline.png`)})
        await notes(card).click()
        await hint(card).waitFor()
        await trigger.press('Enter')
        const dialog=page.getByRole('dialog',{name:'Benchmark timings'})
        const close=dialog.getByRole('button',{name:'Close'})
        await close.waitFor()
        assert.equal(await close.evaluate(el=>document.activeElement===el),true)
        const expanded=await dialog.boundingBox()
        assert.ok(expanded.x>=0 && expanded.x+expanded.width<=width+1)
        const summary=notes(dialog)
        await summary.waitFor()
        await hint(dialog).waitFor()
        await page.keyboard.press('Tab')
        assert.equal(await summary.evaluate(el=>el.ownerDocument.activeElement===el),true)
        if (shots) await page.screenshot({path:join(shots,`${provider}-${width}-expanded.png`)})
        await page.keyboard.press('Enter')
        await hint(dialog).waitFor({state:'hidden'})
        await page.keyboard.press('Shift+Tab')
        assert.equal(await close.evaluate(el=>document.activeElement===el),true)
        await page.keyboard.press(width===390?'Escape':'Enter')
        await dialog.waitFor({state:'hidden'})
        await hint(card).waitFor({state:'hidden'})
        await page.waitForFunction(el=>el===document.activeElement,await trigger.elementHandle())
        assert.ok(Math.abs(await page.locator('#messages').evaluate(el=>el.scrollTop)-scrollTop)<=2)
      }

      await page.setViewportSize({width:1320,height:820})
      await page.locator('#settings-trigger').click()
      await page.getByRole('radio',{name:/Obsidian Studio/}).click()
      await page.keyboard.press('Escape')
      await scope.locator('html').waitFor()
      await scope.locator('html').evaluate(html=>new Promise((resolve,reject)=>{
        let tries=0
        const check=()=>{
          if (getComputedStyle(html).backgroundColor==='rgb(19, 23, 33)') resolve()
          else if (++tries>90) reject(new Error('The visual did not adopt the workspace theme'))
          else requestAnimationFrame(check)
        }
        check()
      }))

      const replacement=page.waitForEvent('websocket',socket=>socket.url().endsWith('/api/workspace'))
      await page.evaluate(()=>window.visualSocket.close())
      await replacement
      await page.waitForFunction(()=>window.visualSocket.readyState===WebSocket.OPEN)
      assert.equal(await card.count(),1)
      assert.equal(await card.getAttribute('data-visual-turn'),run)

      const session=await page.locator('#sessions [aria-current="true"]').getAttribute('data-session')
      await page.locator('#new-session').click()
      await card.waitFor({state:'hidden'})
      await page.locator(`#sessions [data-session="${session}"]`).click()
      await trigger.waitFor()
      await page.reload()
      await card.waitFor()
      await trigger.scrollIntoViewIfNeeded()
      await trigger.press('Enter')
      const reopened=page.getByRole('dialog',{name:'Benchmark timings'})
      await reopened.waitFor()
      await page.keyboard.press('Escape')
      await reopened.waitFor({state:'hidden'})
      await prompt.fill('Continue after chart')
      await prompt.press('Enter')
      await page.getByText('The follow-up is complete.',{exact:true}).waitFor()
      assert.equal(await card.count(),1)
      assert.equal(await card.getAttribute('data-visual-turn'),run)

      sql(`CREATE TABLE visual_fixture_backup AS SELECT * FROM session_visuals WHERE id='${receipt.visualId}';
        DELETE FROM session_visuals WHERE id='${receipt.visualId}'`)
      await page.reload()
      await card.scrollIntoViewIfNeeded()
      await card.getByText('This visual could not be loaded.',{exact:true}).waitFor()
      await card.getByRole('button',{name:'Retry'}).click()
      await card.getByText('This visual could not be loaded.',{exact:true}).waitFor()
      assert.equal(await message.count(),1)
      if (shots) {
        await page.screenshot({path:join(shots,`${provider}-missing.png`)})
      }
      sql('INSERT INTO session_visuals SELECT * FROM visual_fixture_backup; DROP TABLE visual_fixture_backup')
      await card.getByRole('button',{name:'Retry'}).press('Enter')
      await trigger.waitFor()
      await page.waitForFunction(el=>el===document.activeElement,await trigger.elementHandle())
      await notes(card).waitFor()
      await page.locator('#settings-trigger').click()
      await page.getByRole('radio',{name:/Manuscript/}).click()
      await page.close()
    }
  } finally {
    await browser?.close()
    await server?.close()
    for (const [key,value] of Object.entries(saved)) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    await rm(dir,{recursive:true,force:true})
  }
})
