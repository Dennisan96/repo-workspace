import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { join } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright-core'
import { chooseWorkspacePath } from './fixtures/workspace-picker.mjs'
import { setHarness } from './fixtures/agent-settings.mjs'

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/uioAAAAASUVORK5CYII='
const file=name=>({name,mimeType:'image/png',buffer:Buffer.from(png,'base64')})

test('the session sidebar manages chat lifecycles and queued images survive turns and a host restart', {timeout:150_000}, async ()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-sessions-'))
  const ops=join(dir,'relay-ops'), studio=join(dir,'planning-studio'), data=join(dir,'data')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server
  const start=async port=>{
    const app=await createServer({configFile:'vite.web.config.js',server:{port,strictPort:Boolean(port),hmr:false},logLevel:'error'})
    await app.listen()
    return app
  }
  try {
    for (const repo of [ops,studio]) {
      await mkdir(repo)
      execFileSync('git',['init','--quiet',repo])
    }
    const fixture=await readFile(new URL('./fixtures/session-management.cjs',import.meta.url))
    for (const provider of ['codex','claude']) await writeFile(join(dir,provider),fixture,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=data
    server=await start(0)
    const port=server.httpServer.address().port
    browser=await chromium.launch({channel:'chrome'})
    const context=await browser.newContext({viewport:{width:1310,height:830}})
    const page=await context.newPage()
    page.setDefaultTimeout(9000)
    const url='http://127.0.0.1:'+port
    let pushedArtifacts=0
    page.on('websocket',socket=>{
      socket.on('framereceived',({payload})=>{
        if (JSON.parse(payload).event==='workspace-artifact-update') pushedArtifacts++
      })
    })
    await page.goto(url)
    const button=(name,where=page)=>where.getByRole('button',{name,exact:true})
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    const sidebar=page.getByRole('navigation',{name:'Sessions'})
    const dialog=page.locator('#session-actions')
    const queue=page.getByRole('region',{name:'Queue tray'})
    const send=async value=>{await prompt.fill(value);await prompt.press('Enter')}
    const attach=async name=>{
      const chooser=page.waitForEvent('filechooser')
      await button('Attach image').press('Enter')
      await (await chooser).setFiles(file(name))
      await page.getByRole('list',{name:'Draft images'}).getByRole('img',{name}).waitFor()
    }
    const screenshot=async name=>{
      if (process.env.SESSION_MANAGEMENT_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.SESSION_MANAGEMENT_SCREENSHOT_DIR,name+'.png')})
    }
    const receipts=async()=> (await readFile(join(dir,'submissions.jsonl'),'utf8')).trim().split('\n').map(JSON.parse)
    const sessionId=()=>page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
    await chooseWorkspacePath(page,ops)
    await page.locator('#image-file').setInputFiles({name:'broken.png',mimeType:'image/png',buffer:Buffer.from('invalid')})
    await page.getByText('Choose a valid PNG, JPEG, or WebP image.',{exact:true}).waitFor()
    assert.equal(await page.getByRole('list',{name:'Draft images'}).isVisible(),false)
    await attach('dispatch-brief.png')
    await send('Hold Codex turn')
    await page.getByText('Codex accepted the message.',{exact:true}).waitFor()
    const codexId=await sessionId()
    await page.getByRole('list',{name:'Sent images'}).getByRole('img',{name:'dispatch-brief.png'}).waitFor()
    await page.getByRole('list',{name:'Draft images'}).waitFor({state:'hidden'})
    const peer=await context.newPage()
    peer.setDefaultTimeout(9000)
    await peer.goto(url)
    await peer.getByText('Codex accepted the message.',{exact:true}).waitFor()
    await button('Actions for Hold Codex turn',sidebar).press('Enter')
    await button('Rename',dialog).press('Enter')
    await dialog.getByRole('textbox',{name:'Session name'}).fill('Dispatch notes')
    await dialog.getByRole('textbox',{name:'Session name'}).press('Enter')
    await dialog.waitFor({state:'hidden'})
    await button('Dispatch notes',sidebar).waitFor()
    await button('Dispatch notes',peer.getByRole('navigation',{name:'Sessions'})).waitFor()
    for (let attempt=0; pushedArtifacts===0; attempt++) {
      assert.ok(attempt<100,'The fresh host did not push an artifact update.')
      await pause(40)
    }
    await button('Actions for Dispatch notes',sidebar).press('Enter')
    await button('Archive…',dialog).press('Enter')
    await button('Archive session',dialog).press('Enter')
    await dialog.getByText(/Finish the current turn/).waitFor()
    await button('Cancel',dialog).press('Enter')
    await dialog.waitFor({state:'hidden'})

    await prompt.evaluate((element,png)=>{
      const clipboardData=new DataTransfer()
      clipboardData.items.add(new File([Uint8Array.from(atob(png),c=>c.charCodeAt(0))],'queue-sketch.png',{type:'image/png'}))
      element.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}))
    },png)
    await page.getByRole('list',{name:'Draft images'}).getByRole('img',{name:'queue-sketch.png'}).waitFor()
    await prompt.fill('Check the dispatch sketch')
    await button('Queue').click()
    await queue.getByText('Check the dispatch sketch',{exact:true}).waitFor()
    await peer.getByRole('region',{name:'Queue tray'}).getByText('Check the dispatch sketch',{exact:true}).waitFor()
    assert.equal((await receipts()).length,1)
    assert.equal(await prompt.inputValue(),'')
    await button('Move to draft',queue).press('Enter')
    await queue.waitFor({state:'hidden'})
    assert.equal(await prompt.inputValue(),'Check the dispatch sketch')
    await page.getByRole('list',{name:'Draft images'}).getByRole('img',{name:'queue-sketch.png'}).waitFor()
    await button('Queue').press('Enter')
    const sketch=queue.getByRole('listitem').filter({hasText:'Check the dispatch sketch'})
    await sketch.waitFor()
    await send('Verify the retry schedule')
    const retry=queue.getByRole('listitem').filter({hasText:'Verify the retry schedule'})
    await retry.waitFor()
    await button('Move up',retry).press('Enter')
    await queue.getByRole('listitem').first().getByText('Verify the retry schedule',{exact:true}).waitFor()
    await button('Edit',sketch).press('Enter')
    const edit=queue.getByRole('textbox',{name:'Edit queued message'})
    await edit.fill('Check the updated dispatch sketch')
    await edit.press('Enter')
    await queue.getByText('Check the updated dispatch sketch',{exact:true}).waitFor()
    await queue.getByText('1 image',{exact:true}).waitFor()
    await prompt.fill('Keep my newer draft')
    await button('Swap with draft',retry).press('Enter')
    await queue.getByText('Keep my newer draft',{exact:true}).waitFor()
    assert.equal(await prompt.inputValue(),'Verify the retry schedule')
    await peer.waitForFunction(()=>document.querySelector('#prompt').value==='Verify the retry schedule')
    await screenshot('01-codex-queued-desktop')
    await peer.goto('about:blank')
    await page.goto('about:blank')
    await writeFile(join(dir,'release-codex'),'')
    for (let attempt=0; (await receipts()).length<3; attempt++) {
      assert.ok(attempt<100,'The host did not send the queued message after both tabs left.')
      await pause(40)
    }
    await page.goto(url)
    await page.getByRole('list',{name:'Sent images'}).getByRole('img',{name:'queue-sketch.png'}).waitFor()
    await queue.waitFor({state:'hidden'})
    await page.getByText('Response complete',{exact:true}).waitFor()
    await page.waitForFunction(()=>document.querySelector('#prompt').value==='Verify the retry schedule')
    const codex=(await receipts()).filter(entry=>entry.provider==='codex')
    assert.deepEqual(codex.map(item=>item.resumed),[false,true,true])
    assert.deepEqual(codex.map(item=>item.input[0].text),['Hold Codex turn','Keep my newer draft','Check the updated dispatch sketch'])
    assert.deepEqual([codex[0].input[1],codex[2].input[1]],Array(2).fill({type:'image',url:'data:image/png;base64,'+png}))

    await button('New agent session').click()
    await chooseWorkspacePath(page,studio)
    await setHarness(page,'claude')
    await send('Hold Claude turn')
    await page.getByText('Claude accepted the message.',{exact:true}).waitFor()
    const claudeId=await sessionId()
    await page.setViewportSize({width:390,height:844})
    await attach('whiteboard.png')
    await send('Interpret the whiteboard')
    await queue.getByText('Interpret the whiteboard',{exact:true}).waitFor()
    await send('Flag the narrow layout spacing')
    await queue.getByText('Flag the narrow layout spacing',{exact:true}).waitFor()
    await screenshot('02-claude-queued-compact')
    const bounds=await queue.boundingBox()
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=390,JSON.stringify(bounds))
    const filter=page.getByRole('combobox',{name:'Filter sessions by repository'})
    await filter.selectOption(await realpath(studio))
    assert.equal(await button('Dispatch notes',sidebar).count(),0)
    await filter.selectOption('')
    const search=page.getByRole('searchbox',{name:'Search sessions'})
    await search.fill('dispatch')
    await button('Dispatch notes',sidebar).waitFor()
    assert.equal(await button('Hold Claude turn',sidebar).count(),0)
    await search.fill('')
    await page.goto('about:blank')
    await peer.close()
    await server.close()
    server=await start(port)
    await page.goto(url)
    await queue.getByText('The preceding turn did not complete. Your queued messages are saved.',{exact:true}).waitFor()
    await queue.getByText('1 image',{exact:true}).waitFor()
    await screenshot('03-paused-compact')
    const spacing=queue.getByRole('listitem').filter({hasText:'Flag the narrow layout spacing'})
    await button('Remove',spacing).press('Enter')
    await spacing.waitFor({state:'detached'})
    assert.equal(await sessionId(),claudeId)
    assert.equal((await receipts()).filter(entry=>entry.provider==='claude').length,1)
    await queue.locator('#resume-queue:enabled').waitFor()
    await button('Resume queue',queue).press('Enter')
    await page.getByRole('list',{name:'Sent images'}).getByRole('img',{name:'whiteboard.png'}).waitFor()
    await page.getByText('Response complete',{exact:true}).waitFor()
    const claude=(await receipts()).filter(entry=>entry.provider==='claude')
    assert.deepEqual(claude.map(item=>item.resumed),[false,true])
    assert.deepEqual(claude[1].input[1],{type:'image',source:{type:'base64',media_type:'image/png',data:png}})

    await button('Actions for Hold Claude turn',sidebar).press('Enter')
    await button('Archive…',dialog).press('Enter')
    await button('Archive session',dialog).press('Enter')
    await dialog.waitFor({state:'hidden'})
    await button('Dispatch notes',sidebar).waitFor()
    assert.equal(await sessionId(),codexId)
    await button('Archived').press('Enter')
    await button('Hold Claude turn',sidebar).press('Enter')
    await button('Restore session').waitFor()
    assert.equal(await prompt.isVisible(),false)
    await page.getByRole('list',{name:'Sent images'}).getByRole('img',{name:'whiteboard.png'}).waitFor()
    await screenshot('03-archived-compact')
    await button('Restore session').press('Enter')
    await prompt.waitFor()
    await button('Actions for Hold Claude turn',sidebar).press('Enter')
    await button('Delete…',dialog).press('Enter')
    await button('Cancel',dialog).press('Enter')
    await button('Hold Claude turn',sidebar).waitFor()
    await button('Actions for Hold Claude turn',sidebar).press('Enter')
    await button('Delete…',dialog).press('Enter')
    await button('Delete session',dialog).press('Enter')
    await dialog.waitFor({state:'hidden'})
    await button('Dispatch notes',sidebar).waitFor()
    await page.reload()
    await button('Dispatch notes',sidebar).waitFor()
    assert.equal(await button('Hold Claude turn',sidebar).count(),0)
    await page.waitForFunction(()=>document.querySelector('#prompt').value==='Verify the retry schedule')
    const query=sql=>execFileSync('sqlite3',[join(data,'workspace.sqlite'),sql],{encoding:'utf8'}).trim()
    assert.equal(query(`SELECT count(*) FROM session_images WHERE session='${claudeId}'`),'0')
    assert.equal(query(`SELECT count(*) FROM session_images WHERE session='${codexId}'`),'2')
    assert.equal(query(`SELECT count(*) FROM chats WHERE session='${claudeId}'`),'0')
    assert.equal(query(`SELECT count(*) FROM chats WHERE session='${codexId}' AND instr(data, '${png}')=0`),'1')
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})
