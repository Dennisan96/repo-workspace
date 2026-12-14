import {showSessions} from './fixtures/folio.mjs'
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

test('the active session locator copies only the details needed to read each local timeline', {timeout:120_000}, async ()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-locator-'))
  const repo=join(dir,'dispatch-studio'), data=join(dir,"studio's local sessions")
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.SESSION_MANAGEMENT_SCREENSHOT_DIR
  let browser, server
  try {
    await mkdir(repo)
    execFileSync('git',['init','--quiet',repo])
    const fixture=await readFile(new URL('./fixtures/session-management.cjs',import.meta.url))
    for (const provider of ['codex','claude']) await writeFile(join(dir,provider),fixture,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=data
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    const url='http://127.0.0.1:'+server.httpServer.address().port
    browser=await chromium.launch({channel:'chrome'})
    const context=await browser.newContext({viewport:{width:1310,height:830}})
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:url})
    const page=await context.newPage()
    page.setDefaultTimeout(9000)
    await page.goto(url)
    const button=(name,where=page)=>where.getByRole('button',{name,exact:true})
    const sidebar=page.getByRole('navigation',{name:'Sessions'})
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    const info=button('Copy session locator')
    const copied=page.getByText('Session locator copied.',{exact:true})
    const manual=page.getByRole('textbox',{name:'Select and copy the session locator'})
    const sessionId=()=>page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
    const screenshot=async name=>{
      if (screenshots) await page.screenshot({path:join(screenshots,name+'.png')})
    }
    const send=async text=>{
      await prompt.fill(text)
      await prompt.press('Enter')
      await page.getByText('Response complete',{exact:true}).waitFor()
    }
    function parse(text,expectedId) {
      const match=text.match(/^Repo Workspace session ([a-f0-9-]{36})\nData directory: (".+")$/)
      assert.ok(match,'The clipboard contains only the locator')
      const [,key,directory]=match
      assert.equal(key,expectedId)
      assert.equal(JSON.parse(directory),data)
      return ['--data-dir', JSON.parse(directory), '--session', key]
    }
    function readTimeline(locator,id,...options) {
      return execFileSync('python3',['scripts/session-log.py',...parse(locator,id),...options],{encoding:'utf8'})
    }
    async function copy() {
      await info.click()
      await copied.waitFor()
      return page.evaluate(()=>navigator.clipboard.readText())
    }

    await chooseWorkspacePath(page,repo)
    await send('Check the dispatch schedule')
    const codexId=await sessionId()
    await prompt.fill('Keep this unsent dispatch draft')
    const codexLocator=await copy()
    await screenshot('locator-wide-success')
    assert.equal(await prompt.inputValue(),'Keep this unsent dispatch draft')
    assert.match(readTimeline(codexLocator,codexId),/harness\.start\s+\{"harness": "codex"\}/)

    await button('New agent session').click()
    await chooseWorkspacePath(page,repo)
    await setHarness(page,'claude')
    await send('Review the studio notes')
    const claudeId=await sessionId()
    assert.notEqual(claudeId,codexId)
    await prompt.fill('Keep this unsent studio draft')
    await page.setViewportSize({width:390,height:844})
    const claudeLocator=await copy()
    await screenshot('locator-compact-success')
    const bounds=await info.boundingBox()
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=390,JSON.stringify(bounds))
    const claudeTimeline=readTimeline(claudeLocator,claudeId)
    assert.match(claudeTimeline,/harness\.start\s+\{"harness": "claude"\}/)
    assert.doesNotMatch(claudeTimeline,/"harness": "codex"/)
    assert.doesNotMatch(readTimeline(codexLocator,codexId),/"harness": "claude"/)
    assert.match(readTimeline(codexLocator,codexId,'--chat'),/Check the dispatch schedule/)
    assert.match(readTimeline(claudeLocator,claudeId,'--chat'),/Review the studio notes/)

    await context.clearPermissions()
    await context.grantPermissions(['clipboard-read'],{origin:url})
    await info.press('Enter')
    await manual.waitFor()
    assert.equal(await manual.inputValue(),claudeLocator)
    assert.equal(await manual.evaluate(input=>input.value.slice(input.selectionStart,input.selectionEnd)),claudeLocator)
    assert.equal(await prompt.inputValue(),'Keep this unsent studio draft')
    await screenshot('locator-compact-fallback')
    await manual.press('Escape')
    await manual.waitFor({state:'hidden'})
    assert.ok(await info.evaluate(button=>button===document.activeElement))

    await context.grantPermissions(['clipboard-write'],{origin:url})
    // Hold a clipboard response until the chat changes to detect stale feedback.
    await page.evaluate(()=>{
      navigator.clipboard.writeText=()=>new Promise((_,reject)=>{window.rejectOldClipboard=reject})
    })
    await info.click()
    await button('Show sessions').click()
    await button('Check the dispatch schedule',sidebar).click()
    await page.evaluate(()=>{
      window.rejectOldClipboard(new Error('Clipboard request expired'))
      delete navigator.clipboard.writeText
    })
    assert.equal(await manual.isVisible(),false)
    assert.equal(await copy(),codexLocator)
    assert.equal(await prompt.inputValue(),'Keep this unsent dispatch draft')

    await page.setViewportSize({width:1310,height:830})
    await button('Actions for Check the dispatch schedule',sidebar).press('Enter')
    const dialog=page.locator('#session-actions')
    await button('Rename',dialog).press('Enter')
    const name=dialog.getByRole('textbox',{name:'Session name'})
    await name.fill('Renamed dispatch notes')
    await name.press('Enter')
    await page.locator('#session-title').getByText('Renamed dispatch notes',{exact:true}).waitFor()
    assert.equal(await copy(),codexLocator)
    await page.reload()
    await page.locator('#session-title').getByText('Renamed dispatch notes',{exact:true}).waitFor()
    assert.equal(await copy(),codexLocator)

    await button('New agent session').click()
    await page.locator('#session-title').getByText('New session',{exact:true}).waitFor()
    const emptyId=await sessionId()
    const trace=join(data,'session-events',emptyId+'.jsonl')
    // A selected session normally records a UI event. Simulate an older saved session with no event history.
    for (let attempt=0;; attempt++) {
      try {await rm(trace);break}
      catch (error) {if (error.code!=='ENOENT' || attempt>=40) throw error;await pause(50)}
    }
    assert.equal(readTimeline(await copy(),emptyId).trim(),'No event trace recorded for this session.')
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('design search isolates same-named workspaces through rename, archive and restore', {timeout:90_000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-search-'))
  const oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server
  t.after(async()=>{
    await browser?.close()
    await server?.close()
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  })
  const folders=['east','west'].map(region=>join(dir,region,'dispatch'))
  for (const [index,folder] of folders.entries()) {
    await mkdir(join(folder,'docs'),{recursive:true})
    await writeFile(join(folder,'docs','worker.md'),'# Delivery policy\n\n'+(index?'West':'East')+' rollout.\n')
    await writeFile(join(folder,'docs','retry.md'),'# Retry limits\n\nAllow two attempts.\n')
  }
  process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
  server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
  await server.listen()
  browser=await chromium.launch({channel:'chrome'})
  const page=await browser.newPage({viewport:{width:1280,height:820}})
  page.setDefaultTimeout(12000)
  const button=(name,where=page)=>where.getByRole('button',{name,exact:true})
  const sidebar=page.getByRole('navigation',{name:'Sessions'})
  const search=page.getByRole('searchbox',{name:'Search sessions'})
  const filter=page.getByRole('combobox',{name:'Filter sessions by repository'})
  const dialog=page.locator('#session-actions')
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const designs=sidebar.locator('.design-open')
  const east=designs.filter({hasText:'east/dispatch'})
  const west=designs.filter({hasText:'west/dispatch'})
  const open=async name=>{
    await button('Repository documents').click()
    await page.locator('#repository-documents').getByRole('button',{name}).click()
    await page.locator('#artifact-title').getByText(name).waitFor()
  }
  await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
  await chooseWorkspacePath(page,folders[0])
  await open(/Delivery policy/)
  await open(/Retry limits/)
  await showSessions(page)
  const actions=button('Actions for Retry limits',sidebar)
  await actions.focus()
  await page.locator('#document-chats [aria-current="true"]').waitFor({state:'attached'})
  assert.ok(await actions.evaluate(el=>el===document.activeElement),'finishing the document open preserves sidebar focus')
  await page.keyboard.press('Enter')
  await button('Rename',dialog).press('Enter')
  const name=dialog.getByRole('textbox',{name:'Session name'})
  await name.fill('East planning')
  await name.press('Enter')
  await dialog.waitFor({state:'hidden'})
  await button('Close sessions').click()
  await prompt.fill('East only')
  await showSessions(page)
  await button('New agent session').click()
  await chooseWorkspacePath(page,folders[1])
  await open(/Delivery policy/)
  await prompt.fill('West only')
  await showSessions(page)
  await button('New agent session').click()
  await page.reload()
  await page.setViewportSize({width:390,height:844})
  await button('Show sessions').click()
  await search.fill('DOCS/woR')
  await east.waitFor()
  await west.waitFor()
  assert.equal(await designs.count(),2)
  assert.match(await east.innerText(),/Last chat · East planning/)
  assert.equal(await designs.evaluateAll(nodes=>nodes.every(node=>node.scrollWidth<=node.clientWidth)),true)
  const shots=process.env.SESSION_MANAGEMENT_SCREENSHOT_DIR
  if (shots) await page.screenshot({path:join(shots,'design-folders.png'),animations:'disabled'})
  await filter.selectOption(await realpath(folders[0]))
  assert.equal(await designs.count(),1)
  assert.match(await designs.innerText(),/East planning/)
  await search.fill('unknown file')
  await button('Clear search and filters').press('Enter')
  assert.equal(await filter.inputValue(),'')
  assert.equal(await search.inputValue(),'')
  assert.ok(await search.evaluate(input=>input===document.activeElement))
  await search.fill('east/dispatch')
  await button('East planning',sidebar).waitFor()
  await search.fill('docs/wor')
  await east.press('Enter')
  await page.locator('#body').getByText('East rollout.').waitFor()
  await button('Show chat').click()
  assert.equal(await prompt.inputValue(),'East only')
  await page.setViewportSize({width:1280,height:820})
  await showSessions(page)
  await search.fill('')
  await button('Actions for East planning',sidebar).press('Enter')
  await button('Archive…',dialog).press('Enter')
  await button('Archive session',dialog).press('Enter')
  await dialog.waitFor({state:'hidden'})
  await showSessions(page)
  await search.fill('docs/worker')
  assert.equal(await designs.count(),1)
  assert.doesNotMatch(await designs.innerText(),/East planning/)
  await designs.click()
  await page.locator('#body').getByText('West rollout.').waitFor()
  assert.equal(await prompt.inputValue(),'West only')
  await showSessions(page)
  await button('Archived').press('Enter')
  assert.equal(await designs.count(),1)
  assert.match(await designs.innerText(),/East planning/)
  await designs.press('Enter')
  await page.locator('#body').getByText('East rollout.').waitFor()
  // Opening the design must leave the archived session's action focused.
  assert.ok(await button('Restore session').evaluate(el=>el===document.activeElement))
  await page.keyboard.press('Enter')
  await showSessions(page)
  await east.waitFor()
  assert.equal(await designs.count(),2)
  assert.equal(await prompt.inputValue(),'East only')
  await page.reload()
  await page.locator('#artifact-title').getByText('Delivery policy').waitFor()
  await showSessions(page)
  await search.fill('docs/worker')
  await east.waitFor()
  assert.equal(await designs.count(),2)
})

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
    // The host can push the queue before the initiating tab receives its updated draft.
    const editablePrompt=prompt.and(page.locator(':read-write'))
    const pressQueueButton=(name,where=queue)=>where.getByRole('button',{name,exact:true,disabled:false}).press('Enter')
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
    await button('Queue message').click()
    await queue.getByText('Check the dispatch sketch',{exact:true}).waitFor()
    await peer.getByRole('region',{name:'Queue tray'}).getByText('Check the dispatch sketch',{exact:true}).waitFor()
    assert.equal((await receipts()).length,1)
    assert.equal(await editablePrompt.inputValue(),'')
    await pressQueueButton('Edit')
    await pressQueueButton('Move to draft')
    await queue.waitFor({state:'hidden'})
    assert.equal(await editablePrompt.inputValue(),'Check the dispatch sketch')
    await page.getByRole('list',{name:'Draft images'}).getByRole('img',{name:'queue-sketch.png'}).waitFor()
    await pressQueueButton('Queue message',page)
    const sketch=queue.getByRole('listitem').filter({hasText:'Check the dispatch sketch'})
    await sketch.waitFor()
    await send('Verify the retry schedule')
    const retry=queue.getByRole('listitem').filter({hasText:'Verify the retry schedule'})
    await retry.waitFor()
    await pressQueueButton('Move up',retry)
    await queue.getByRole('listitem').first().getByText('Verify the retry schedule',{exact:true}).waitFor()
    await pressQueueButton('Edit',sketch)
    const edit=queue.getByRole('textbox',{name:'Edit queued message'})
    await edit.fill('Check the updated dispatch sketch')
    await edit.press('Enter')
    await queue.getByText('Check the updated dispatch sketch',{exact:true}).waitFor()
    await queue.getByText('1 image',{exact:true}).waitFor()
    await prompt.fill('Keep my newer draft')
    await pressQueueButton('Edit',retry)
    await pressQueueButton('Swap with draft')
    await queue.getByText('Keep my newer draft',{exact:true}).waitFor()
    assert.equal(await editablePrompt.inputValue(),'Verify the retry schedule')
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
    const openDrawer=()=>button('Show sessions').click()
    const closeDrawer=()=>button('Close sessions').click()
    await attach('whiteboard.png')
    await send('Interpret the whiteboard')
    await queue.getByText('Interpret the whiteboard',{exact:true}).waitFor()
    await send('Flag the narrow layout spacing')
    await queue.getByText('Flag the narrow layout spacing',{exact:true}).waitFor()
    await screenshot('02-claude-queued-compact')
    const bounds=await queue.boundingBox()
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=390,JSON.stringify(bounds))
    await openDrawer()
    const filter=page.getByRole('combobox',{name:'Filter sessions by repository'})
    await filter.selectOption(await realpath(studio))
    assert.equal(await button('Dispatch notes',sidebar).count(),0)
    await filter.selectOption('')
    const search=page.getByRole('searchbox',{name:'Search sessions'})
    await search.fill('dispatch')
    await button('Dispatch notes',sidebar).waitFor()
    assert.equal(await button('Hold Claude turn',sidebar).count(),0)
    await search.fill('')
    await closeDrawer()
    await page.goto('about:blank')
    await peer.close()
    await server.close()
    server=await start(port)
    await page.goto(url)
    await queue.getByText('The preceding turn did not complete. Your queued messages are saved.',{exact:true}).waitFor()
    await queue.getByText('1 image',{exact:true}).waitFor()
    await screenshot('03-paused-compact')
    const spacing=queue.getByRole('listitem').filter({hasText:'Flag the narrow layout spacing'})
    await pressQueueButton('Remove',spacing)
    await spacing.waitFor({state:'detached'})
    assert.equal(await sessionId(),claudeId)
    assert.equal((await receipts()).filter(entry=>entry.provider==='claude').length,1)
    await pressQueueButton('Resume queue')
    await page.getByRole('list',{name:'Sent images'}).getByRole('img',{name:'whiteboard.png'}).waitFor()
    await page.getByText('Response complete',{exact:true}).waitFor()
    const claude=(await receipts()).filter(entry=>entry.provider==='claude')
    assert.deepEqual(claude.map(item=>item.resumed),[false,true])
    assert.deepEqual(claude[1].input[1],{type:'image',source:{type:'base64',media_type:'image/png',data:png}})

    await openDrawer()
    await button('Actions for Hold Claude turn',sidebar).press('Enter')
    await button('Archive…',dialog).press('Enter')
    await button('Archive session',dialog).press('Enter')
    await dialog.waitFor({state:'hidden'})
    await openDrawer()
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
    await openDrawer()
    await button('Actions for Hold Claude turn',sidebar).press('Enter')
    await button('Delete…',dialog).press('Enter')
    await button('Cancel',dialog).press('Enter')
    await button('Hold Claude turn',sidebar).waitFor()
    await button('Actions for Hold Claude turn',sidebar).press('Enter')
    await button('Delete…',dialog).press('Enter')
    await button('Delete session',dialog).press('Enter')
    await dialog.waitFor({state:'hidden'})
    await openDrawer()
    await button('Dispatch notes',sidebar).waitFor()
    await page.reload()
    await openDrawer()
    await button('Dispatch notes',sidebar).waitFor()
    assert.equal(await button('Hold Claude turn',sidebar).count(),0)
    await page.waitForFunction(()=>document.querySelector('#prompt').value==='Verify the retry schedule')
    const query=sql=>execFileSync('sqlite3',[join(data,'workspace.sqlite'),sql],{encoding:'utf8'}).trim()
    assert.equal(query(`SELECT count(*) FROM session_images WHERE session='${claudeId}'`),'0')
    assert.equal(query(`SELECT count(*) FROM session_images WHERE session='${codexId}'`),'2')
    assert.equal(query(`SELECT count(*) FROM chat_records WHERE session='${claudeId}'`),'0')
    assert.equal(query(`SELECT count(*) FROM chat_items WHERE session='${claudeId}'`),'0')
    assert.equal(query(`SELECT count(*) FROM chat_records WHERE session='${codexId}' AND instr(data, '${png}')=0`),'1')
    assert.equal(query(`SELECT count(*) FROM chat_items WHERE session='${codexId}' AND instr(data, '${png}')>0`),'0')
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('unread replies rank across workspaces until their completed chat is visible and focused', {timeout:120_000}, async ()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-unread-replies-'))
  const ops=join(dir,'relay-ops'), studio=join(dir,'planning-studio')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser, server
  const start=async (port=0)=>{
    server=await createServer({configFile:'vite.web.config.js',server:{port,strictPort:Boolean(port),hmr:false},logLevel:'error'})
    await server.listen()
    return server.httpServer.address().port
  }
  try {
    for (const repo of [ops,studio]) {
      await mkdir(repo)
      execFileSync('git',['init','--quiet',repo])
    }
    const fixture=await readFile(new URL('./fixtures/session-management.cjs',import.meta.url))
    for (const provider of ['codex','claude']) await writeFile(join(dir,provider),fixture,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    const port=await start()
    const url='http://127.0.0.1:'+port
    browser=await chromium.launch({channel:'chrome'})
    const context=await browser.newContext({viewport:{width:1280,height:820}})
    const page=await context.newPage()
    page.setDefaultTimeout(12000)
    let catalogReads=0, acknowledgements=0, claudeSessionId
    let delayCompletion=false
    const resumeChat=Promise.withResolvers()
    const heldCheckpoint=Promise.withResolvers()
    await page.routeWebSocket('**/api/workspace',socket=>{
      const host=socket.connectToServer()
      socket.onMessage(payload=>{
        const {request}=JSON.parse(payload)
        if (request?.command==='list_sessions') catalogReads++
        if (request?.command==='acknowledge_completion') acknowledgements++
        host.send(payload)
      })
      host.onMessage(payload=>{
        const {result,payload:frame}=JSON.parse(payload)
        const completedChat=result?.turn?.state==='completed' && result.chat?.harness==='claude'
        const completedFrame=frame?.kind==='checkpoint' && frame.sessionId===claudeSessionId && frame.turn?.state==='completed'
        if (delayCompletion && (completedFrame || completedChat)) {
          if (completedFrame) heldCheckpoint.resolve(frame)
          void resumeChat.promise.then(()=>socket.send(payload))
        } else socket.send(payload)
      })
    })
    const foreground=async tab=>{
      const cdp=await context.newCDPSession(tab)
      await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:false})
      await tab.bringToFront()
    }
    await page.goto(url)
    await foreground(page)
    const sidebar=page.getByRole('navigation',{name:'Sessions'})
    const button=(name,where=page)=>where.getByRole('button',{name,exact:true})
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    const search=page.getByRole('searchbox',{name:'Search sessions'})
    const filter=page.getByRole('combobox',{name:'Filter sessions by repository'})
    const codex='Hold the dispatch review', claude='Hold the planning review'
    const order=async (...titles)=>{
      await page.waitForFunction(titles=>JSON.stringify(
        [...document.querySelectorAll('#sessions .session-unread .session-row-copy > span')].map(item=>item.textContent)
      )===JSON.stringify(titles),titles)
    }
    const send=async value=>{await prompt.fill(value);await prompt.press('Enter')}
    const release=provider=>writeFile(join(dir,'release-'+provider),'')
    const screenshot=async name=>{
      const directory=process.env.SESSION_MANAGEMENT_SCREENSHOT_DIR
      if (directory) {
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
        await page.screenshot({path:join(directory,name+'.png'),animations:'disabled'})
      }
    }

    await chooseWorkspacePath(page,ops)
    await send(codex)
    await page.getByText('Codex accepted the message.',{exact:true}).waitFor()
    await button('New agent session').click()
    await chooseWorkspacePath(page,studio)
    await setHarness(page,'claude')
    await send(claude)
    await page.getByText('Claude accepted the message.',{exact:true}).waitFor()
    claudeSessionId=await page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
    await button('New agent session').click()
    await prompt.fill('Keep this draft while replies come in')
    await release('codex')
    await order(codex)
    await button(codex,sidebar).focus()
    // Let the catalog report completion while the mounted chat still shows a running turn.
    delayCompletion=true
    await release('claude')
    await order(claude,codex)
    const checkpoint=await heldCheckpoint.promise
    assert.equal(checkpoint.unreadCompletion.runId,checkpoint.turn.runId)
    assert.equal(await button(codex,sidebar).evaluate(row=>row===document.activeElement),true)
    assert.equal(await sidebar.locator('.session-row').first().getAttribute('aria-description'),'Unread reply. planning-studio')
    delayCompletion=false
    resumeChat.resolve()
    assert.equal(await prompt.inputValue(),'Keep this draft while replies come in')
    assert.equal(await button(codex,sidebar).count(),1)
    assert.equal(await button(claude,sidebar).count(),1)
    await screenshot('unread-replies-desktop')
    await page.setViewportSize({width:390,height:844})
    await button('Show sessions').click()
    await screenshot('unread-replies-narrow')
    await page.waitForFunction(()=>{
      const bounds=document.querySelector('#sessions .session-unread')?.getBoundingClientRect()
      return innerWidth===390 && bounds?.width>0 && bounds.left>=0 && bounds.right<=innerWidth
    })
    await page.setViewportSize({width:1280,height:820})

    await filter.selectOption(await realpath(ops))
    await order(codex)
    await filter.selectOption('')
    await search.fill('planning')
    await order(claude)
    await search.fill('')
    const dialog=page.locator('#session-actions')
    await button('Actions for '+claude,sidebar).press('Enter')
    await button('Archive…',dialog).press('Enter')
    await button('Archive session',dialog).press('Enter')
    await dialog.waitFor({state:'hidden'})
    await order(codex)
    await button('Archived').press('Enter')
    await order(claude)
    await button('Actions for '+claude,sidebar).press('Enter')
    await button('Restore',dialog).press('Enter')
    await dialog.waitFor({state:'hidden'})
    await button('Archived').press('Enter')
    await order(claude,codex)

    await page.goto('about:blank')
    await server.close()
    await start(port)
    await page.goto(url)
    await order(claude,codex)
    await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='Keep this draft while replies come in')
    await page.setViewportSize({width:390,height:844})
    await button('Show sessions').click()
    await button(claude,sidebar).press('Enter')
    await page.getByText('Claude accepted the message.',{exact:true}).waitFor()
    await order(codex)
    assert.equal(await page.locator('#session-title').textContent(),claude)
    assert.equal(await button('Show sessions').getAttribute('aria-expanded'),'false')
    await screenshot('unread-replies-opened-narrow')
    await page.setViewportSize({width:1280,height:820})

    // A completion in the focused chat is acknowledged while the other reply stays unread.
    await rm(join(dir,'release-claude'))
    await send('Hold the foreground planning summary')
    await page.locator('#turn-state[data-state="running"]').waitFor()
    const seenBefore=acknowledgements
    await release('claude')
    await page.locator('#turn-state[data-state="completed"]').waitFor()
    for (let attempt=0; acknowledgements===seenBefore; attempt++) {
      assert.ok(attempt<120,'The visible foreground reply was never acknowledged.')
      await pause(40)
    }
    await order(codex)

    // A new completion in the selected chat can remain unread while another tab has focus.
    await rm(join(dir,'release-claude'))
    await send('Hold the follow-up planning review\n'+
      Array.from({length:70},(_,index)=>`Planning item ${index+1}`).join('\n'))
    await page.locator('#turn-state[data-state="running"]').waitFor()
    const messages=page.getByRole('region',{name:'Agent chat'}).locator('#messages')
    const reply=messages.locator('.chat-item.assistant:last-child')
    await reply.waitFor()
    await reply.scrollIntoViewIfNeeded()
    const peer=await context.newPage()
    await foreground(peer)
    await page.waitForFunction(()=>!document.hasFocus())
    await release('claude')
    await page.locator('#turn-state[data-state="completed"]').waitFor()
    await order(claude,codex)
    await messages.evaluate(list=>{list.scrollTop=0})
    await page.waitForFunction(()=>{
      const list=document.querySelector('#messages')
      return list.querySelector('.chat-item.assistant:last-child').getBoundingClientRect().top>
        list.getBoundingClientRect().bottom
    })
    const beforeFocus={catalogReads,acknowledgements}
    await foreground(page)
    await page.waitForFunction(()=>document.hasFocus())
    for (let attempt=0; catalogReads===beforeFocus.catalogReads; attempt++) {
      assert.ok(attempt<120,'The window did not refresh the catalog on focus.')
      await pause(40)
    }
    assert.equal(acknowledgements,beforeFocus.acknowledgements)
    assert.equal(await messages.evaluate(list=>list.scrollTop),0)
    await order(claude,codex)
    await messages.evaluate(list=>{list.scrollTop=list.scrollHeight})
    await order(codex)
    await peer.close()

    // The drawer covers the selected chat. Closing it reveals the new reply.
    await rm(join(dir,'release-claude'))
    await send('Hold the mobile planning reply')
    await page.locator('#turn-state[data-state="running"]').waitFor()
    await page.setViewportSize({width:390,height:844})
    await button('Show sessions').click()
    await release('claude')
    await order(claude,codex)
    await button('Close sessions').click()
    await order(codex)
    await page.setViewportSize({width:1280,height:820})

    await button(codex,sidebar).press('Enter')
    await page.getByText('Codex accepted the message.',{exact:true}).waitFor()
    await order()
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('busy composer shortcuts, queue steering, and Claude resume work through the WebSocket host', {timeout:120_000}, async ()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-steering-'))
  const repo=join(dir,'release-notes'), data=join(dir,'data')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server
  try {
    await mkdir(repo)
    execFileSync('git',['init','--quiet',repo])
    const fixture=await readFile(new URL('./fixtures/session-management.cjs',import.meta.url))
    for (const provider of ['codex','claude']) await writeFile(join(dir,provider),fixture,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=data
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:820}})
    page.setDefaultTimeout(12000)
    const url='http://127.0.0.1:'+server.httpServer.address().port
    await page.goto(url)
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    const queue=page.getByRole('region',{name:'Queue tray'})
    const row=text=>queue.getByRole('listitem').filter({hasText:text})
    const primary=page.locator('#start:visible')
    const send=async (value,key='Enter')=>{await prompt.fill(value);await prompt.press(key)}
    const sent=text=>page.locator('.chat-item.user:not([data-pending])').filter({hasText:text})
    const screenshot=async name=>{
      const directory=process.env.STEERING_SCREENSHOT_DIR
      if (directory) await page.screenshot({path:join(directory,name+'.png'),animations:'disabled'})
    }
    const expectDraft=async value=>page.waitForFunction(value=>document.querySelector('.workspace-view:not([hidden]) #prompt')?.value===value,value)
    const setCompact=async ()=>{
      await page.setViewportSize({width:390,height:820})
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
      const layout=await page.locator('#composer-actions:visible').evaluate(el=>{
        const composer=el.closest('.composer').getBoundingClientRect()
        return [...el.children].filter(button=>!button.hidden).every(button=>{
          const bounds=button.getBoundingClientRect()
          return bounds.left>=composer.left && bounds.right<=composer.right && bounds.right<=window.innerWidth
            && bounds.top>=composer.top && bounds.bottom<=composer.bottom && bounds.bottom<=window.innerHeight
        })
      })
      assert.equal(layout,true)
    }

    await chooseWorkspacePath(page,repo)
    await send('Hold Codex release notes')
    await page.getByText('Codex accepted the message.',{exact:true}).waitFor()
    const peer=await browser.newPage({viewport:{width:1280,height:820}})
    const sessionId=await page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
    await peer.addInitScript(id=>sessionStorage.setItem('workspace.activeSession',id),sessionId)
    const peerFrames=[]
    peer.on('websocket',socket=>socket.on('framereceived',({payload})=>{
      const message=JSON.parse(payload)
      if (message.event==='workspace-chat-update') peerFrames.push(message.payload)
    }))
    await peer.goto(url)
    await peer.getByText('Codex accepted the message.',{exact:true}).waitFor()
    const original=peer.locator('.chat-item.user').filter({hasText:'Hold Codex release notes'})
    const originalCard=await original.elementHandle()
    await send('Summarize the release risks')
    await row('Summarize the release risks').waitFor()
    assert.equal(await primary.getAttribute('aria-label'),'Queue message')
    await prompt.fill('Keep the scope on the release')
    await screenshot('codex-desktop-controls')
    await setCompact()
    await screenshot('codex-compact-controls')
    await page.setViewportSize({width:1280,height:820})
    await prompt.press('ControlOrMeta+Enter')
    await sent('Keep the scope on the release').waitFor()
    await peer.locator('.chat-item.user').getByText('Keep the scope on the release',{exact:true}).waitFor()
    assert.ok(peerFrames.some(frame=>frame.kind==='checkpoint' && frame.ops.some(op=>
      op.type==='upsertItem' && op.item.steered && op.item.text==='Keep the scope on the release')))
    assert.equal(await original.evaluate((card,before)=>card===before,originalCard),true)
    await peer.close()
    await expectDraft('')

    await send('Save a note about the rollout')
    await row('Save a note about the rollout').waitFor()
    await send('Draft stays in the composer','ControlOrMeta+Shift+Enter')
    await sent('Summarize the release risks').waitFor()
    assert.equal(await prompt.inputValue(),'Draft stays in the composer')
    await row('Save a note about the rollout').getByRole('button',{name:'Steer',exact:true}).click()
    await sent('Save a note about the rollout').waitFor()
    assert.equal(await prompt.inputValue(),'Draft stays in the composer')
    assert.equal(await page.locator('.steered-badge').count(),0)
    const messages=await page.locator('.chat-item').allTextContents()
    const index=text=>messages.findIndex(message=>message.includes(text))
    assert.ok(index('Codex accepted')<index('Keep the scope') && index('Keep the scope')<index('Codex continued'))
    assert.ok(index('Summarize the release risks')<index('Save a note about the rollout'))
    await screenshot('codex-desktop-transcript')
    await setCompact()
    await screenshot('codex-compact-transcript')
    await page.setViewportSize({width:1280,height:820})

    await send('Keep this rejected draft','ControlOrMeta+Enter')
    await page.waitForFunction(()=>{
      const button=document.querySelector('#start')
      return button?.disabled===true && /being steered/.test(button.title || '')
    })
    assert.match(await primary.getAttribute('title'),/being steered/)
    assert.equal(await prompt.inputValue(),'Keep this rejected draft')
    await writeFile(join(dir,'reject-steer'),'')
    await page.getByText('This review turn cannot be steered.',{exact:true}).waitFor()
    assert.equal(await prompt.inputValue(),'Keep this rejected draft')

    await page.locator('#settings-trigger').click()
    await page.getByRole('button',{name:'Agents',exact:true}).click()
    await page.locator('[data-busy-submit-option=steer]').click()
    await page.getByRole('button',{name:'Back to workspace'}).click()
    assert.equal(await primary.getAttribute('aria-label'),'Steer turn')
    await send('Check wording for operators')
    await sent('Check wording for operators').waitFor()
    await expectDraft('')
    await send('Queue a second pass','ControlOrMeta+Enter')
    await row('Queue a second pass').getByRole('button',{name:'Steer',exact:true}).click()
    await sent('Queue a second pass').waitFor()
    await queue.waitFor({state:'hidden'})
    await page.getByText('Response complete',{exact:true}).waitFor()
    await send('Hold for approval')
    await page.getByText('Waiting for your input',{exact:true}).waitFor()
    await prompt.fill('Queue while waiting for input')
    assert.equal(await primary.isDisabled(),true)
    assert.match(await primary.getAttribute('title'),/pending request/)
    await prompt.press('ControlOrMeta+Enter')
    const queuedDuringInput=row('Queue while waiting for input')
    await queuedDuringInput.waitFor()
    assert.equal(await queuedDuringInput.getByRole('button',{name:'Steer',exact:true}).isDisabled(),true)
    await page.getByRole('button',{name:'Stop response'}).click()
    await page.locator('#turn-state[data-state=interrupted]').waitFor()

    await page.getByRole('button',{name:'New agent session'}).click()
    await chooseWorkspacePath(page,repo)
    await setHarness(page,'claude')
    await send('Hold Claude release review')
    await page.getByText('Claude accepted the message.',{exact:true}).waitFor()
    await send('Check the rollout checklist','ControlOrMeta+Enter')
    await row('Check the rollout checklist').waitFor()
    await prompt.fill('Hold higher priority wording')
    assert.equal(await primary.getAttribute('aria-label'),'Steer turn')
    assert.match(await primary.getAttribute('title'),/Interrupt current step and continue/)
    await screenshot('claude-desktop-controls')
    await setCompact()
    await screenshot('claude-compact-controls')
    await prompt.press('Enter')
    await sent('Hold higher priority wording').waitFor()
    await page.getByText('Claude saved the final partial response.',{exact:true}).waitFor()
    assert.equal(await page.locator('.chat-item.notice').count(),0)
    await screenshot('claude-compact-resumed')
    const resumedReceipts=async()=> (await readFile(join(dir,'submissions.jsonl'),'utf8')).trim().split('\n').map(JSON.parse).filter(row=>row.provider==='claude')
    assert.deepEqual((await resumedReceipts()).map(row=>[row.resumed,row.input[0].text]),[
      [false,'Hold Claude release review'],[true,'Hold higher priority wording'],
    ])
    await row('Check the rollout checklist').waitFor()
    assert.equal(await page.locator('#queue-paused:visible').count(),0)
    await writeFile(join(dir,'release-claude'),'')
    await sent('Check the rollout checklist').waitFor()
    await queue.waitFor({state:'hidden'})
    await page.getByText('Response complete',{exact:true}).waitFor()
    assert.deepEqual((await resumedReceipts())[2].input[0].text,'Check the rollout checklist')
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})
