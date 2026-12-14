import {showTranscript,showSessions,showComposerTools} from './fixtures/folio.mjs'
import {openDocumentAction} from './fixtures/document-actions.mjs'
import {deliverySequence,deliveryState} from './fixtures/sequence-state.mjs'
import {ganttFixture,barFixture} from './fixtures/gantt-chart.mjs'
import {flowExtensions} from './fixtures/flow-extensions.mjs'
import recordDiagrams from './fixtures/er-class.json' with {type:'json'}
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rename, watch, writeFile, rm } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { createServer } from 'vite'
import { chromium } from 'playwright-core'
import { WebSocket } from 'ws'
import { chooseWorkspacePath, openWorkspaceChooser } from './fixtures/workspace-picker.mjs'
import { agentTrigger, effortRow, modelPill, modelRow, setHarness } from './fixtures/agent-settings.mjs'

test('the web host finishes accepted writes before exiting on EOF', async () => {
  const dir=await mkdtemp(join(tmpdir(),'workspace-stdio-drain-'))
  const sessionId='20000000-0000-4000-8000-000000000001'
  function send(requests) {
    const input=requests.map((request,id)=>JSON.stringify({id,sessionId,request})).join('\n')+'\n'
    const output=execFileSync('cargo',['run','--quiet','--manifest-path','src-tauri/Cargo.toml',
      '--bin','repo-workspace','--','--web-stdio',dir],{input,encoding:'utf8'})
    return output.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
      .filter(message=>Object.hasOwn(message,'id'))
  }
  try {
    const writes=['false','true'].map(value=>({command:'set_workspace_pref',args:{key:'sidebarCollapsed',value}}))
    const replies=send(writes)
    assert.deepEqual(replies.map(reply=>reply.id),[0,1])
    assert.ok(replies.every(reply=>Object.hasOwn(reply,'result')))
    const [reopened]=send([{command:'list_sessions',args:{}}])
    assert.equal(reopened.result.sidebarCollapsed,true)
  } finally {
    await rm(dir,{recursive:true,force:true})
  }
})

test('browser tabs authenticate on startup and reconnect after a new server launch', {timeout:90_000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-bridge-auth-'))
  const oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser, server
  const start=async (port,strictPort)=>{
    server=await createServer({configFile:'vite.web.config.js',server:{port,strictPort,hmr:false},logLevel:'error'})
    await server.listen()
    return server.httpServer.address().port
  }
  try {
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    const repo=join(dir,'delivery-service')
    await mkdir(repo)
    const port=await start(5299,false), origin='http://127.0.0.1:'+port
    const socketUrl='ws://127.0.0.1:'+port+'/api/workspace'
    const rejection=(protocols, requestOrigin=origin)=>new Promise((resolve,reject)=>{
      const socket=new WebSocket(socketUrl,protocols,{origin:requestOrigin,handshakeTimeout:3000})
      socket.once('error',reject)
      socket.once('open',()=>{
        socket.terminate()
        reject(new Error('The browser bridge unexpectedly accepted the request.'))
      })
      socket.once('unexpected-response',(_request,response)=>{
        response.resume()
        resolve(response.statusCode)
      })
    })
    const credentials=()=>fetch(origin+'/api/workspace-credentials',{headers:{'X-Workspace-Client':'1'}})
    assert.equal(await rejection([]),403)
    assert.equal((await fetch(origin+'/api/workspace-credentials')).status,403)
    const response=await credentials()
    assert.equal(response.headers.get('Cache-Control'),'no-store')
    const {credential}=await response.json()
    assert.equal(await rejection(['repo-workspace','auth.'+credential],'http://localhost:'+port),403)

    browser=await chromium.launch({channel:'chrome'})
    const context=await browser.newContext()
    const first=await context.newPage()
    await first.addInitScript(()=>{
      window.WebSocket=class extends window.WebSocket {
        constructor(url,protocols) {
          super(url,protocols)
          if (new URL(url).pathname==='/api/workspace') window.workspaceFixtureSocket=this
        }
      }
    })
    const opened=first.waitForEvent('websocket',socket=>socket.url()===socketUrl)
    await first.goto(origin)
    const socket=await opened
    await chooseWorkspacePath(first,repo)
    const peer=await context.newPage()
    await peer.goto(origin)
    await peer.locator('#repo').filter({hasText:'delivery-service'}).waitFor()

    const closed=socket.waitForEvent('close')
    const replacement=first.waitForEvent('websocket',next=>next.url()===socketUrl)
    await first.evaluate(()=>window.workspaceFixtureSocket.close())
    await closed
    const sessions=await first.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      return invoke('list_sessions',{sessionId:'a0000000-0000-4000-8000-000000000000'})
    })
    await replacement
    assert.ok(sessions.activeSession)

    await server.close()
    assert.equal(await start(port,true),port)
    const renewed=await credentials()
    assert.equal((await renewed.json()).credential===credential,false)
    assert.equal(await rejection(['repo-workspace','auth.'+credential]),403)
    await first.reload()
    await first.locator('#repo').filter({hasText:'delivery-service'}).waitFor()
    if (process.env.HEADLESS_PREVIEW_SCREENSHOT_DIR) {
      await first.screenshot({path:join(process.env.HEADLESS_PREVIEW_SCREENSHOT_DIR,'browser-bridge-authenticated.png')})
    }
  } finally {
    await browser?.close()
    await server?.close()
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('unified picker preserves model and effort through real browser bridge sessions and shows generated titles', {timeout:90_000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'workspace-agent-settings-'))
  const repo=join(dir,'delivery-service')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.AGENT_SETTINGS_SCREENSHOT_DIR
  let browser,server
  try {
    await mkdir(join(repo,'docs'),{recursive:true})
    await writeFile(join(repo,'docs','delivery.md'),'# Delivery service\n\nRetry once.\n')
    execFileSync('git',['init','--quiet',repo])
    execFileSync('git',['-C',repo,'add','docs/delivery.md'])
    execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Fixture'])
    const fixture=await readFile(new URL('./fixtures/native-settings.cjs',import.meta.url))
    await Promise.all(['claude','codex'].map(agent=>writeFile(join(dir,agent),fixture,{mode:0o700})))
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5284,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:840},reducedMotion:'reduce'})
    page.setDefaultTimeout(8000)
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    const trigger=agentTrigger(page)
    const panel=page.getByRole('dialog',{name:'Agent settings'})
    const permission=panel.getByRole('combobox',{name:'Permission mode for next turn'})
    const effort=page.locator('#effort-picker-trigger')
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    const checkModel=label=>modelPill(page).getByText(label,{exact:true}).waitFor()
    const send=async message=>{await prompt.fill(message);await prompt.press('Enter')}
    const done=()=>page.getByText('Response complete',{exact:true}).waitFor()
    const audit=async()=> (await readFile(join(dir,'settings-audit'),'utf8')).trim().split('\n').map(JSON.parse)
    const shot=async name=>{if (screenshots) await page.screenshot({path:join(screenshots,name+'.png')})}
    const chooseModel=async value=>{
      await trigger.click()
      await modelRow(page,value).click()
      await panel.waitFor({state:'hidden'})
    }
    const chooseEffort=async value=>{await effort.click();await effortRow(page,value).click()}
    const tab=harness=>panel.locator('[data-harness="'+harness+'"]')
    const assertLayout=async()=>{
      const [bar,model,level,menu]=await Promise.all(
        ['.folio-stage .composer, .workspace-view:not(.folio-stage) .composer-tools','#agent-settings-label','#effort-picker-trigger','#agent-settings'].map(selector=>page.locator(selector).boundingBox()))
      assert.ok(model.width>=24 && model.x>=bar.x && model.x+model.width<=level.x,JSON.stringify({bar,model,level}))
      assert.ok(level.x+level.width<=bar.x+bar.width)
      assert.ok(Math.abs(model.y+model.height/2-level.y-level.height/2)<=2)
      assert.ok(menu.x>=bar.x && menu.x+menu.width<=bar.x+bar.width+1 && menu.y>=0,JSON.stringify(menu))
    }

    await page.locator('#agent-settings-trigger:enabled').waitFor()
    await trigger.press('Enter')
    await modelRow(page,'codex-extra').waitFor()
    assert.equal(await modelRow(page,'codex-hidden').count(),0)
    assert.equal(await permission.locator('option[value="on-request"]').count(),0)
    await page.keyboard.press('ArrowDown')
    assert.equal(await modelRow(page,'').evaluate(row=>row===document.activeElement),true)
    await shot('01-manuscript-open')
    await modelRow(page,'codex-selected').click()
    await checkModel('Selected Codex')
    await chooseEffort('high')
    assert.equal(await effort.innerText(),'High')
    await effort.click()
    await shot('09-effort-open')
    await page.keyboard.press('Escape')

    await trigger.click()
    await tab('claude').click()
    assert.ok(await modelRow(page,'haiku').isVisible(),'Claude fallback appears as soon as Claude is selected')
    await modelRow(page,'fixture-alias').click()
    await chooseEffort('low')
    await trigger.click()
    await tab('codex').click()
    assert.ok(await modelRow(page,'codex-selected').isVisible(),'Returning to Codex keeps its model options')
    await checkModel('Selected Codex')
    assert.equal(await effort.innerText(),'High')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(4300)
    await checkModel('Selected Codex')
    await shot('02-manuscript-closed')
    await chooseWorkspacePath(page,repo)
    await page.reload()
    await checkModel('Selected Codex')
    assert.equal(await effort.innerText(),'High')

    await send('Fresh Codex message')
    await page.getByText('Codex received the message.',{exact:true}).waitFor()
    assert.deepEqual((await audit()).filter(entry=>entry.method==='thread/start'),[
      {provider:'codex',method:'thread/start',model:'codex-selected'},
    ])
    assert.ok((await audit()).some(entry=>entry.method==='turn/start' && entry.effort==='high'))
    await trigger.click()
    assert.equal(await tab('claude').isDisabled(),true)
    await panel.getByText('Start a new session to switch agent').waitFor()
    await permission.selectOption('untrusted')
    await modelRow(page,'codex-extra').click()
    await checkModel('Extra Codex')

    await send('First queued draft')
    await page.locator('#queue-items').getByText('First queued draft',{exact:true}).waitFor()
    await prompt.fill('Replacement queued draft')
    await page.locator('#queue-items').getByRole('button',{name:'Edit',exact:true}).click()
    await page.getByRole('button',{name:'Swap with draft',exact:true}).click()
    await page.locator('#queue-items').getByText('Replacement queued draft',{exact:true}).waitFor()
    assert.equal(await prompt.inputValue(),'First queued draft')
    const swapped=await page.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      const sessionId=sessionStorage.getItem('workspace.activeSession')
      return (await invoke('turn_snapshot',{sessionId})).queue[0]
    })
    assert.deepEqual(swapped.settings,{model:'codex-extra',permissionMode:'untrusted'})
    await page.locator('#queue-items').getByRole('button',{name:'Remove',exact:true}).click()
    await page.locator('#queued-followup').waitFor({state:'hidden'})
    await prompt.fill('')
    await writeFile(join(dir,'release-codex'),'done')
    await done()
    await page.waitForTimeout(4300)
    await checkModel('Extra Codex')
    await trigger.click()
    await panel.getByText('Current turn · codex-rerouted',{exact:true}).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await trigger.evaluate(button=>button===document.activeElement),true)

    const title=page.locator('#session-title')
    const titleIs=text=>title.getByText(text,{exact:true}).waitFor()
    const generated='Plan the delivery service'
    await titleIs(generated)
    await page.locator('#sessions').getByText(generated,{exact:true}).waitFor()
    await page.reload()
    await titleIs(generated)
    await checkModel('Extra Codex')
    const id=await page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
    await page.locator('[data-actions="'+id+'"]').click()
    await page.getByRole('button',{name:'Rename',exact:true}).click()
    await page.locator('#session-name').fill('Delivery notes')
    await page.getByRole('button',{name:'Save name',exact:true}).click()
    await titleIs('Delivery notes')
    await send('Resume Codex with overrides')
    await page.getByText('Codex received the message.',{exact:true}).nth(1).waitFor()
    await done()
    assert.deepEqual((await audit()).filter(entry=>entry.method==='thread/resume'),[
      {provider:'codex',method:'thread/resume',model:'codex-extra',approvalPolicy:'untrusted',threadId:'70ee0edc-dcc9-4262-a1db-0698dbb0d727'},
    ])
    await page.reload()
    await titleIs('Delivery notes')
    const legacy=await page.evaluate(async sessionId=>{
      const {invoke}=await import('/src/transport.js')
      const {folder,identity}=await invoke('use_folder',{sessionId,sourceId:sessionId})
      return {key:'workspace.agent-settings.'+sessionId+'.'+JSON.stringify([folder,identity,'codex']),
        value:JSON.stringify({model:'codex-mini'})}
    },id)
    const peer=await browser.newPage()
    await peer.addInitScript(({key,value})=>localStorage.setItem(key,value),legacy)
    await peer.goto(page.url())
    await modelPill(peer).getByText('Extra Codex',{exact:true}).waitFor()
    assert.equal(await peer.evaluate(key=>localStorage.getItem(key),legacy.key),null)
    await peer.close()

    await page.getByRole('button',{name:'New agent session',exact:true}).click()
    await setHarness(page,'claude')
    await checkModel('Selected Claude')
    assert.equal(await effort.innerText(),'Low')
    await trigger.click()
    await modelRow(page,'fixture-alias').waitFor()
    assert.equal(await modelRow(page,' Auto ').count(),0)
    assert.equal(await modelRow(page,'default').count(),0)
    await modelRow(page,'').click()
    await chooseWorkspacePath(page,repo)
    await send('Fresh Claude message')
    await page.getByText('Claude received the message.',{exact:true}).waitFor()
    await done()
    assert.equal(Object.hasOwn((await audit()).find(entry=>entry.provider==='claude'),'model'),false)
    await chooseModel('fixture-alias')
    await chooseEffort('high')
    await page.reload()
    await checkModel('Selected Claude')
    assert.equal(await effort.innerText(),'High')
    await send('Resume Claude with effort')
    await page.getByText('Claude received the message.',{exact:true}).nth(1).waitFor()
    await done()
    assert.ok((await audit()).some(entry=>entry.provider==='claude' && entry.model==='fixture-alias' && entry.effort==='high'))
    await chooseModel('haiku')
    await effort.waitFor({state:'hidden'})
    await send('Resume Claude with Haiku')
    await page.getByText('Claude received the message.',{exact:true}).nth(2).waitFor()
    const haiku=(await audit()).find(entry=>entry.provider==='claude' && entry.model==='haiku')
    assert.ok(haiku)
    assert.equal(Object.hasOwn(haiku,'effort'),false)
    await chooseModel('blocked')
    await send('Check model recovery')
    await page.getByText('Choose Default under Model',{exact:false}).waitFor()
    assert.equal(await prompt.inputValue(),'Check model recovery')
    await chooseModel('fixture-alias')
    await prompt.press('Enter')
    await page.getByText('Claude received the message.',{exact:true}).nth(3).waitFor()
    await done()

    await page.getByRole('button',{name:'Repository documents',exact:true}).click()
    await page.getByRole('button',{name:/docs\/delivery\.md/}).click()
    await page.getByRole('heading',{name:'Delivery service',exact:true}).waitFor()
    await showTranscript(page)
    await showComposerTools(page)
    await page.locator('.pane-separator').press('Home')
    await trigger.click()
    await assertLayout()
    await shot('03-split-document-open')
    await page.keyboard.press('Escape')
    await shot('04-split-document-closed')
    await page.getByRole('button',{name:'Close document',exact:true}).click()
    await page.setViewportSize({width:390,height:844})
    const theme=async id=>{
      await page.keyboard.press(process.platform==='darwin' ? 'Meta+,' : 'Control+,')
      await page.getByRole('button',{name:'Appearance',exact:true}).click()
      await page.locator('[data-theme-option="'+id+'"]').click()
      await page.getByRole('button',{name:'Back to workspace'}).click()
    }
    for (const name of ['manuscript','editorial','obsidian','swiss','nordic','botanical','espresso']) {
      await theme(name)
      await trigger.click()
      await assertLayout()
      if (name==='manuscript' || name==='obsidian') await shot('05-'+name+'-mobile-open')
      await page.keyboard.press('Escape')
      if (name==='manuscript' || name==='obsidian') await shot('06-'+name+'-mobile-closed')
    }
    await page.setViewportSize({width:1280,height:840})
    await theme('obsidian')
    await trigger.click()
    await shot('07-obsidian-desktop-open')
    await page.keyboard.press('Escape')
    await shot('08-obsidian-desktop-closed')
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('design starters preserve drafts through folder recovery and turn a selected chat answer into one new document', {timeout:90_000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-design-start-'))
  const repo=join(dir,'csv-import-and-validation-service'), oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.DESIGN_START_SCREENSHOT_DIR
  let browser,server
  try {
    await mkdir(repo)
    const original='# Import guide\n\nKeep this file intact.\n'
    await writeFile(join(repo,'guide.md'),original)
    execFileSync('git',['init','--quiet',repo])
    execFileSync('git',['-C',repo,'add','guide.md'])
    const fixture=await readFile(new URL('./fixtures/design-start.cjs',import.meta.url))
    await writeFile(join(dir,'codex'),fixture,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:840},reducedMotion:'reduce'})
    page.setDefaultTimeout(10000)
    const button=name=>page.getByRole('button',{name,exact:true})
    const shot=async name=>{if (screenshots) await page.screenshot({path:join(screenshots,name+'.png')})}
    const prompt=page.locator('#prompt')
    const folder=page.getByRole('dialog',{name:'Open folder',exact:true})
    const field=folder.getByRole('textbox',{name:'Folder path'})
    const image=page.locator('#chat-images').getByText('batch.png')
    const newDesign=button('New design'), review=button('Review Markdown')
    const send=async text=>{await prompt.fill(text);await prompt.press('Enter')}
    const answer=page.locator('.assistant').filter({hasText:'Return a job ID'})
    const draft=answer.getByRole('button',{name:'Draft a decision record'})
    const revise=button('Revise design request')
    const snapshot=command=>page.evaluate(async command=>{
      const {invoke}=await import('/src/transport.js')
      return invoke(command,{sessionId:sessionStorage.getItem('workspace.activeSession')})
    },command)
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    await newDesign.waitFor()
    await review.waitFor()
    await page.setViewportSize({width:320,height:568})
    const [workspaceBounds,sendBounds]=await Promise.all([button('Select workspace').boundingBox(),button('Send message').boundingBox()])
    assert.ok(workspaceBounds && sendBounds && Math.abs(workspaceBounds.y-sendBounds.y)<=2,
      'Workspace and send belong to the same composer row at 320px')
    assert.ok(sendBounds.x+sendBounds.width<=320)
    assert.ok(await page.locator('.folder-compact-label').evaluate(label=>label.scrollWidth<=label.clientWidth))
    await page.setViewportSize({width:1280,height:840})
    await prompt.fill('Import a CSV in chunks.')
    const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Zgn0AAAAASUVORK5CYII='
    await page.locator('#image-file').setInputFiles({name:'batch.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')})
    await image.waitFor()
    await newDesign.press('Enter')
    await field.fill(join(repo,'missing'))
    await field.press('Enter')
    await page.locator('#folder-feedback').filter({hasNotText:/Loading folders/}).waitFor()
    assert.equal(await button('Choose folder').isDisabled(),true)
    await button('Cancel').click()
    assert.equal(await prompt.inputValue(),'Import a CSV in chunks.')
    assert.ok(await image.isVisible())
    await newDesign.press('Space')
    await field.fill(repo)
    await field.press('Enter')
    await button('Choose folder').click()
    await page.locator('#prompt:focus').waitFor()
    await page.locator('#repository-git-status').waitFor()
    for (const width of [320,430,550]) {
      await page.setViewportSize({width,height:740})
      const controls=page.locator('#agent-settings-trigger, #open-existing-session, #attach-image, #start')
      const fits=await controls.evaluateAll(buttons=>buttons.map(button=>button.clientWidth>0 && button.scrollWidth<=button.clientWidth))
      assert.deepEqual(fits,[true,true,true,true],`composer controls fit with a long workspace at ${width}px`)
      if (width<=430) {
        const model=page.locator('#agent-settings-label')
        assert.ok(await model.evaluate(el=>el.clientWidth>=el.scrollWidth),'the model has room beside the chat actions')
        const [folder,git]=await page.locator('#open, #repository-git-status').evaluateAll(
          buttons=>buttons.map(el=>el.getBoundingClientRect().toJSON()))
        assert.ok(folder.right<=git.x && Math.abs(folder.y+folder.height/2-git.y-git.height/2)<2,
          `workspace and branch share a row at ${width}px ${JSON.stringify({folder,git})}`)
      }
    }
    await page.setViewportSize({width:1280,height:840})
    const request=await prompt.inputValue()
    assert.match(request,/^Draft a new design[\s\S]+Import a CSV in chunks\.$/)
    await newDesign.click()
    assert.equal(await prompt.inputValue(),request)
    assert.ok(await image.isVisible())
    assert.equal(await page.locator('.chat-item').count(),0)
    await shot('new-design')
    await prompt.press('Enter')
    await page.getByRole('heading',{name:'Upload design'}).waitFor()
    await page.locator('#stop').waitFor({state:'hidden'})
    await showSessions(page)
    await button('New agent session').click()
    await page.setViewportSize({width:390,height:844})
    await prompt.fill('Check this guide.')
    await review.press('Enter')
    await page.locator('#recent-folders button').first().press('Enter')
    await page.getByRole('button',{name:/guide\.md/}).click()
    await page.locator('#body').getByText('Keep this file intact.').waitFor()
    await shot('review-markdown-compact')
    await button('Close document').click()
    assert.equal(await newDesign.isHidden(),true)
    assert.equal(await review.isHidden(),true)
    assert.equal(await prompt.inputValue(),'Check this guide.')
    await send('Should a million-row CSV import stream results or return a job ID?')
    await draft.waitFor()
    await send('What about storage?')
    await page.getByText('Keep results for one day.',{exact:true}).waitFor()
    await page.locator('#stop').waitFor({state:'hidden'})
    await prompt.fill('Include the timeout budget.')
    await draft.press('Enter')
    const decision=await prompt.inputValue()
    assert.match(decision,/decision record from \[@1\] in a new document.*rejected alternative.*open question/)
    assert.ok(decision.endsWith('Include the timeout budget.'))
    await draft.click()
    assert.equal(await prompt.inputValue(),decision)
    assert.equal(await page.locator('#chat-references li').count(),1)
    assert.equal(await page.locator('.chat-item.user').count(),2)
    await button('Find [@1] in chat').click()
    assert.ok(await answer.evaluate(item=>item===document.activeElement))
    await shot('decision-request-compact')
    await prompt.press('End')
    await page.keyboard.insertText(' Keep it brief.')
    await prompt.press('Enter')
    await revise.waitFor()
    const first=(await snapshot('turn_snapshot')).turn.userItem
    assert.match(first.text,/Keep it brief\./)
    assert.match(first.text,/> Return a job ID so the import/)
    assert.doesNotMatch(first.text,/Keep results for one day/)
    assert.ok(first.designRequestId)
    await prompt.fill('Mention polling.')
    await page.reload()
    await revise.waitFor()
    await revise.click()
    await revise.click()
    const retry=await prompt.inputValue()
    assert.ok(retry.endsWith('Mention polling.'))
    assert.equal(retry.match(/decision record/g).length,1)
    assert.equal(await page.locator('#chat-references li').count(),1)
    await shot('decision-recovery')
    await writeFile(join(dir,'retry'),'1')
    await prompt.press('Enter')
    await page.getByRole('heading',{name:'Import decision'}).waitFor()
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    await shot('decision-compact')
    await page.setViewportSize({width:1280,height:840})
    await page.locator('#stop').waitFor({state:'hidden'})
    await showTranscript(page)
    await page.getByText('Saved the decision record.',{exact:true}).waitFor()
    assert.equal(await page.locator('.assistant').last().locator('.draft-decision').count(),0)
    assert.equal(await answer.locator('.draft-decision').count(),0)
    await shot('decision-desktop')
    const sentAnswer=page.locator('.sent-references').filter({hasText:'Return a job ID'}).last()
    if (!await sentAnswer.evaluate(details=>details.open)) await sentAnswer.locator('summary').press('Enter')
    await sentAnswer.locator('.sent-reference-source').filter({hasText:'Return a job ID'}).click()
    assert.ok(await answer.evaluate(item=>item===document.activeElement))
    await openDocumentAction(page,'Edit Markdown')
    const editor=page.locator('#document-source-body')
    assert.ok(await editor.isEditable())
    assert.match(await editor.inputValue(),/## Decision[\s\S]+## Rejected alternative[\s\S]+## Open question/)
    await page.keyboard.press('Escape')
    assert.equal((await snapshot('turn_snapshot')).turn.userItem.designRequestId,first.designRequestId)
    const docs=(await snapshot('list_workspace_documents')).documents
    assert.equal(docs.filter(doc=>doc.title==='Import decision').length,1)
    assert.equal(docs.find(doc=>doc.title==='Import guide').version,1)
    assert.equal(await readFile(join(repo,'guide.md'),'utf8'),original)
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('Codex default reflects folder config and a rejected message retries once without disturbing drafts', {timeout:90_000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-codex-retry-'))
  const repo=join(dir,'batch-import'), unresolved=join(dir,'unresolved')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.AGENT_SETTINGS_SCREENSHOT_DIR
  let browser,server
  try {
    await mkdir(join(repo,'docs'),{recursive:true})
    await mkdir(unresolved)
    await writeFile(join(repo,'docs','imports.md'),'# Batch imports\n\nRetry the failed batch.\n')
    execFileSync('git',['init','--quiet',repo])
    execFileSync('git',['-C',repo,'add','docs/imports.md'])
    execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Fixture'])
    const fixture=await readFile(new URL('./fixtures/native-settings.cjs',import.meta.url))
    await writeFile(join(dir,'codex'),fixture,{mode:0o700})
    await writeFile(join(dir,'reject-default'),'1')
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5285,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:840},reducedMotion:'reduce'})
    page.setDefaultTimeout(12000)
    const shot=async name=>{if (screenshots) await page.screenshot({path:join(screenshots,name+'.png')})}
    const model=label=>modelPill(page).getByText(label,{exact:true}).waitFor()
    const trigger=agentTrigger(page)
    const prompt=page.locator('#prompt')
    const retry=page.getByRole('button',{name:'Choose model and retry…'})
    const dialog=page.getByRole('dialog',{name:'Retry message'})
    const choice=dialog.getByRole('combobox',{name:'Model'})
    const confirm=dialog.getByRole('button',{name:'Retry message'})
    const calls=async method=>(await readFile(join(dir,'settings-audit'),'utf8')).trim().split('\n').map(JSON.parse).filter(entry=>entry.method===method)
    const turns=()=>calls('turn/start')
    const select=async value=>{await trigger.click();await modelRow(page,value).click()}
    const snapshot=(command='turn_snapshot')=>page.evaluate(async command=>{
      const {invoke}=await import('/src/transport.js')
      const sessionId=sessionStorage.getItem('workspace.activeSession')
      return invoke(command,{sessionId})
    },command)
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    await model('codex-native')
    await page.locator('#settings-trigger').click()
    await page.getByRole('button',{name:'Agents',exact:true}).click()
    await page.getByLabel('Automatic thread titles').uncheck()
    const defaults=page.getByLabel('Codex default model',{exact:true})
    await defaults.locator('option:checked').filter({hasText:'Codex default · codex-native'}).waitFor({state:'attached'})
    assert.equal(await defaults.inputValue(),'')
    await page.getByRole('button',{name:'Back to workspace'}).click()
    await chooseWorkspacePath(page,repo)
    await model('codex-native')
    assert.equal(await page.locator('#effort-picker-trigger').isVisible(),false)
    await trigger.click()
    assert.equal(await modelRow(page,'').getAttribute('aria-selected'),'true')
    assert.equal(await modelRow(page,'codex-selected').getAttribute('aria-selected'),'false')
    await page.keyboard.press('Escape')
    await page.getByRole('button',{name:'Repository documents',exact:true}).click()
    await page.getByRole('button',{name:/docs\/imports\.md/}).click()
    await page.locator('#body').getByText('Retry the failed batch.').click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Comment',exact:true}).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill('Check idempotency first.')
    await page.getByRole('button',{name:'Save comment',exact:true}).click()
    await page.getByRole('button',{name:'Close document',exact:true}).click()
    await prompt.fill('Use $batch-ch')
    await page.locator('#commands').getByRole('button',{name:/batch-check/}).click()
    await prompt.press('End')
    await page.keyboard.insertText('What should we check before retrying a batch import?')
    const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Zgn0AAAAASUVORK5CYII='
    await page.locator('#image-file').setInputFiles({name:'batch.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')})
    await page.locator('#chat-images').getByText('batch.png').waitFor()
    await shot('codex-default')
    await prompt.press('Enter')
    await retry.waitFor()
    assert.equal((await snapshot()).turn.settings.model,'codex-native')
    assert.equal((await calls('thread/start'))[0].model,undefined)
    assert.equal(await page.getByText(/Codex can’t use codex-native/).count(),1)
    assert.equal(await prompt.inputValue(),'')
    await shot('codex-rejected')
    await prompt.fill('A newer draft')
    await retry.press('Enter')
    await dialog.getByText(/Check idempotency first/).waitFor()
    const preview=dialog.locator('#model-retry-preview')
    assert.match(await preview.innerText(),/Batch imports · Version 1 · docs\/imports\.md/)
    await dialog.getByRole('button',{name:/batch.png/}).waitFor()
    await dialog.getByText('$batch-check',{exact:true}).waitFor()
    await page.keyboard.press('Escape')
    await page.setViewportSize({width:390,height:740})
    await page.reload()
    await retry.waitFor()
    const box=await retry.boundingBox()
    assert.ok(box.x>=0 && box.x+box.width<=390 && box.y>=0 && box.y+box.height<=740)
    await shot('codex-rejected-compact')
    assert.equal((await turns()).length,1)
    await retry.press('Enter')
    await choice.locator('option[value="codex-selected"]').waitFor({state:'attached'})
    assert.match(await preview.innerText(),/Batch imports · Version 1 · docs\/imports\.md/)
    assert.ok(await confirm.isDisabled())
    assert.equal(await choice.evaluate(el=>el===document.activeElement),true)
    await choice.press('s')
    assert.equal(await choice.inputValue(),'codex-selected')
    await shot('codex-retry-compact')
    await confirm.press('Enter')
    await page.locator('#model-retry-send').evaluate(button=>button.click())
    await page.locator('#turn-state[data-state=completed]').waitFor()
    await page.reload()
    await model('Selected Codex')
    assert.equal(await prompt.inputValue(),'A newer draft')
    assert.equal(await retry.isVisible(),false)
    const delivered=await turns()
    assert.deepEqual(delivered.map(turn=>turn.model),['codex-native','codex-selected'])
    assert.deepEqual(delivered[1].input,delivered[0].input)
    assert.deepEqual(delivered[1].input.map(item=>item.type),['text','skill','image'])
    assert.match(delivered[1].input[0].text,/Check idempotency first/)
    const resumed=await calls('thread/resume')
    assert.equal(resumed.length,1)
    assert.equal(resumed[0].threadId,(await snapshot()).chat.remote)
    const sent=(await snapshot()).chat.items.filter(item=>item.kind==='user')
    assert.equal(sent.length,2)
    assert.deepEqual(sent[0].references,sent[1].references)
    const comments=(await snapshot('snapshot')).comments
    assert.deepEqual(comments.map(item=>item.reference.id),[sent[0].references[0].id])
    await shot('codex-retried-compact')
    await page.setViewportSize({width:1280,height:840})
    await select('')
    await model('codex-native')
    await page.reload()
    await model('codex-native')
    await trigger.click()
    await page.locator('#effective-model').getByText('Current turn · Selected Codex').waitFor()
    assert.equal(await modelRow(page,'').getAttribute('aria-selected'),'true')
    await page.keyboard.press('Escape')
    await prompt.press('Enter')
    await retry.waitFor()
    assert.equal((await snapshot()).turn.settings.model,'codex-native')
    assert.equal((await calls('thread/resume'))[1].model,undefined)
    await page.getByRole('button',{name:'New agent session',exact:true}).click()
    await chooseWorkspacePath(page,unresolved)
    await select('codex-selected')
    await select('')
    await page.reload()
    await model('Codex default')
    await trigger.click()
    await modelRow(page,'codex-selected').waitFor()
    assert.equal(await modelRow(page,'').getAttribute('aria-selected'),'true')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#effort-picker-trigger').isVisible(),false)
    await prompt.fill('Reject before acceptance')
    await prompt.press('Enter')
    await retry.waitFor()
    assert.equal(await prompt.inputValue(),'Reject before acceptance')
    await page.reload()
    await retry.click()
    await choice.selectOption('codex-selected')
    await confirm.evaluate(button=>{button.click();button.click()})
    await page.locator('#turn-state[data-state=completed]').waitFor()
    assert.equal(await prompt.inputValue(),'')
    await prompt.fill('Lose the acknowledgement')
    await prompt.press('Enter')
    await page.getByText('Delivery uncertain',{exact:true}).waitFor()
    await page.reload()
    await page.getByRole('button',{name:'Review delivery'}).waitFor()
    assert.equal(await retry.isVisible(),false)
    assert.ok(await page.getByRole('button',{name:'Send message'}).isDisabled())
    assert.equal(await prompt.inputValue(),'Lose the acknowledgement')
    assert.deepEqual((await turns()).map(turn=>turn.model),[
      'codex-native','codex-selected','codex-native','codex-native','codex-selected','codex-selected',
    ])
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('the browser workspace picker browses by keyboard and recovers from a stale recent', {timeout:90_000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'workspace-picker-'))
  const fixtures=join(dir,'teams-and-projects','customer-platform')
  const north=join(fixtures,'north','api'), south=join(fixtures,'south','api')
  const oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.WORKSPACE_PICKER_SCREENSHOT_DIR
  let server,browser
  try {
    for (const folder of [north,south]) {
      await mkdir(folder,{recursive:true})
      execFileSync('git',['init','--quiet',folder])
    }
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5268,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:840}})
    let holdHome
    const initialDraft=Promise.withResolvers()
    let waitingForDraft=true
    await page.routeWebSocket('**/api/workspace',socket=>{
      const upstream=socket.connectToServer()
      let homeRequest,draftRequest
      socket.onMessage(message=>{
        const {id,request}=JSON.parse(message)
        if (holdHome && request?.command==='list_folders' && request.args.path==='~') homeRequest=id
        if (waitingForDraft && request?.command==='read_session_draft') draftRequest=id
        upstream.send(message)
      })
      upstream.onMessage(message=>{
        const {id}=JSON.parse(message)
        if (waitingForDraft && id===draftRequest && draftRequest!==undefined) {
          waitingForDraft=false
          initialDraft.resolve(()=>socket.send(message))
        } else if (holdHome && id===homeRequest) {
          holdHome(()=>socket.send(message))
          holdHome=undefined
        } else socket.send(message)
      })
    })
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    const trigger=page.getByRole('button',{name:'Select workspace',exact:true})
    const prompt=page.getByRole('textbox',{name:'Message'})
    const draft='Trace where the API retries requests.'
    const switcher=page.getByRole('dialog',{name:'Recent workspaces'})
    const releaseDraft=await initialDraft.promise
    try {
      assert.equal(await prompt.getAttribute('aria-busy'),'true')
      await prompt.press('a')
      await prompt.press('Enter')
      assert.equal(await prompt.inputValue(),'')
      assert.equal(await page.getByRole('dialog',{name:'Open folder',exact:true}).isVisible(),false)
    } finally {releaseDraft()}
    await prompt.fill(draft)
    // Sending a new draft also opens the picker without submitting or binding it.
    await prompt.press('Enter')
    const chooser=page.getByRole('dialog',{name:'Open folder',exact:true})
    const field=chooser.getByRole('textbox',{name:'Folder path'})
    await chooser.waitFor()
    const home=await realpath(homedir())
    const waitForHome=()=>page.waitForFunction(folder=>document.querySelector('#folder-path').title===folder,home)
    await waitForHome()
    assert.equal(await field.inputValue(),home)
    assert.equal(await switcher.count(),0)
    await page.keyboard.press('Escape')
    await chooser.waitFor({state:'hidden'})
    await page.locator('#open:focus').waitFor()
    assert.equal(await prompt.inputValue(),draft)
    assert.equal(await trigger.isVisible(),true)

    // Deliver Home after the path is focused and selected, just before a fast paste.
    const pendingHome=new Promise(resolve=>{holdHome=resolve})
    await trigger.click()
    await field.selectText()
    const deliverHome=await pendingHome
    deliverHome()
    await waitForHome()
    await page.keyboard.insertText(fixtures)
    assert.equal(await field.inputValue(),fixtures)
    await field.press('Enter')
    const northRow=chooser.getByRole('button',{name:'north',exact:true})
    await northRow.waitFor()
    await northRow.focus()
    assert.equal(await field.inputValue(),await realpath(fixtures))
    if (screenshots) await page.screenshot({path:join(screenshots,'desktop-browser-folder-chooser.png')})
    await page.setViewportSize({width:390,height:844})
    await northRow.press('ArrowDown')
    await chooser.locator('button:focus').getByText('south',{exact:true}).waitFor()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await chooser.locator('button:focus').getByText('api',{exact:true}).waitFor()
    await page.keyboard.press('Enter')
    await chooser.getByText('No subfolders',{exact:true}).waitFor()
    assert.equal(await chooser.locator('#folder-target').innerText(),'api')
    if (screenshots) await page.screenshot({path:join(screenshots,'mobile-browser-choose-folder.png')})
    await page.keyboard.press('Enter')
    await chooser.waitFor({state:'hidden'})
    await page.locator('#prompt:focus').waitFor()
    assert.equal(await prompt.inputValue(),draft)
    assert.equal(await page.locator('#open').getAttribute('title'),await realpath(north))

    await page.getByRole('button',{name:'New agent session',exact:true}).click()
    assert.equal(await trigger.isVisible(),true)
    const compact=trigger.getByText('Workspace',{exact:true})
    assert.equal(await compact.isVisible(),true)
    assert.equal(await compact.evaluate(label=>label.scrollWidth<=label.clientWidth),true)
    if (screenshots) await page.screenshot({path:join(screenshots,'mobile-composer.png')})
    await chooseWorkspacePath(page,south)
    await page.locator('#open').click()
    const northRecent=switcher.getByRole('button',{name:/api .*\/north$/})
    const southRecent=switcher.getByRole('button',{name:/api .*\/south$/})
    await northRecent.waitFor()
    assert.equal(await southRecent.getAttribute('aria-current'),'true')
    if (screenshots) await page.screenshot({path:join(screenshots,'mobile-recent-workspaces.png')})
    await page.keyboard.press('Escape')
    await switcher.waitFor({state:'hidden'})

    await page.getByRole('button',{name:'New agent session',exact:true}).click()
    await prompt.fill('Check the south implementation.')
    await rename(north,join(fixtures,'north','moved-api'))
    await trigger.click()
    await northRecent.click()
    await switcher.getByRole('status').getByText('Could not open folder',{exact:false}).waitFor()
    assert.equal(await trigger.getAttribute('title'),'Select workspace')
    if (screenshots) await page.screenshot({path:join(screenshots,'mobile-stale-recent.png')})
    await mkdir(north)
    await northRecent.click()
    await switcher.getByRole('status').getByText('The session folder is unavailable or has changed.',{exact:true}).waitFor()
    assert.equal(await trigger.getAttribute('title'),'Select workspace')
    await southRecent.click()
    await switcher.waitFor({state:'hidden'})
    assert.equal(await page.locator('#open').getAttribute('title'),await realpath(south))
    assert.equal(await prompt.inputValue(),'Check the south implementation.')
    await page.reload()
    await page.locator('#open:enabled').waitFor()
    assert.equal(await page.locator('#open').getAttribute('title'),await realpath(south))
    assert.equal(await prompt.inputValue(),'Check the south implementation.')
  } finally {
    await browser?.close()
    await server?.close()
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('Codex skills are discovered before the first turn and submitted by exact path', {timeout:90_000}, async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'workspace-codex-skills-')))
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const north=join(dir,'north'), south=join(dir,'south'), empty=join(dir,'empty')
  let server, browser
  const audit=async()=>(await readFile(join(dir,'protocol.ndjson'),'utf8')).trim().split('\n').map(line=>JSON.parse(line))
  try {
    await Promise.all([mkdir(north),mkdir(south),mkdir(empty)])
    await writeFile(join(dir,'codex'),await readFile(new URL('./fixtures/codex-skills.cjs',import.meta.url)),{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5319,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:800}})
    const connecting=page.waitForEvent('websocket',socket=>new URL(socket.url()).pathname==='/api/workspace')
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    const socket=await connecting
    await setHarness(page,'codex')
    await chooseWorkspacePath(page,empty)
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    const menu=page.locator('#commands')
    await prompt.fill('/')
    await menu.getByText('No enabled Codex skills in this folder.').waitFor()
    await chooseWorkspacePath(page,north)
    await prompt.fill('/north')
    await menu.getByText('Finding Codex skills…').waitFor()
    await chooseWorkspacePath(page,south)
    await prompt.fill('/skills')
    const staleResponse=socket.waitForEvent('framereceived',frame=>frame.payload.toString().includes('north-only'))
    await writeFile(join(dir,'release-north'),'1')
    await staleResponse
    await menu.getByText(/Could not load Codex skills.*Fixture discovery unavailable/).waitFor()
    await menu.getByRole('button',{name:'Retry skill discovery'}).click()
    await menu.getByRole('button',{name:/release-check/}).waitFor()
    await prompt.press('Enter')
    await page.waitForFunction(()=>document.querySelector('#commands button')===document.activeElement,undefined,{timeout:3000})
    assert.equal(await prompt.inputValue(),'/skills')
    await page.keyboard.press('Escape')
    await page.getByRole('button',{name:'Send message',exact:true}).click()
    await page.waitForFunction(()=>document.querySelector('#commands button')===document.activeElement,undefined,{timeout:3000})
    assert.equal((await audit()).filter(entry=>entry.method==='skills/list' && entry.cwd===north).length,1)
    assert.equal((await audit()).filter(entry=>/^thread\/|^turn\//.test(entry.method)).length,0)
    assert.equal(await menu.getByText(/north-only|release-hidden|other-folder/).count(),0)

    const screenshots=process.env.HEADLESS_PREVIEW_SCREENSHOT_DIR
    if (screenshots) await page.screenshot({path:join(screenshots,'codex-skills-desktop.png')})
    await page.setViewportSize({width:390,height:720})
    const bounds=await menu.boundingBox()
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=390 && bounds.y+bounds.height<=720)
    if (screenshots) {
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
      await page.screenshot({path:join(screenshots,'codex-skills-compact.png')})
    }
    await page.setViewportSize({width:1280,height:800})

    await prompt.fill('/skills release-no')
    assert.equal(await menu.getByRole('button').count(),2)
    const selected=menu.getByRole('button',{name:/tools\/skills\/release-notes/})
    await selected.click()
    assert.equal(await prompt.inputValue(),'/release-notes ')
    await prompt.press('End')
    await page.keyboard.insertText('for the service')
    await page.waitForFunction(async()=>{
      const {invoke}=await import('/src/transport.js')
      const sessionId=sessionStorage.getItem('workspace.activeSession')
      const draft=await invoke('read_session_draft',{sessionId})
      return draft.text==='/release-notes for the service'
    },undefined,{polling:100})
    await page.reload()
    await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='/release-notes for the service')
    assert.equal(await prompt.inputValue(),'/release-notes for the service')
    const send=page.getByRole('button',{name:'Send message',exact:true})
    await send.click()
    const toolsSkill=join(south,'tools/skills/release-notes/SKILL.md')
    await page.getByText('Attached release-notes at '+toolsSkill,{exact:true}).waitFor()

    await prompt.fill('Use $release-ch tomorrow.')
    await prompt.press('Home')
    for (let index=0;index<'Use $release-ch'.length;index++) await prompt.press('ArrowRight')
    await menu.getByRole('button',{name:/release-check/}).waitFor()
    await prompt.press('ArrowDown')
    await page.keyboard.press('Enter')
    assert.deepEqual(await prompt.evaluate(el=>[el.value,el.selectionStart]),[
      'Use $release-check tomorrow.','Use $release-check '.length,
    ])
    await send.click()
    const checkSkill=join(south,'.agents/skills/release-check/SKILL.md')
    await page.getByText('Attached release-check at '+checkSkill,{exact:true}).waitFor()
    await page.getByText('Response complete',{exact:true}).waitFor()

    await prompt.fill('Use $release-no')
    await menu.getByRole('button',{name:/tools\/skills\/release-notes/}).click()
    await prompt.fill('Budget $20 for ordinary text.')
    await send.waitFor()
    await prompt.press('Enter')
    await page.getByText('Received an ordinary message.',{exact:true}).waitFor()
    const entries=await audit()
    assert.equal(entries.filter(entry=>entry.method==='thread/start').length,1)
    assert.equal(entries.filter(entry=>entry.method==='thread/resume').length,2)
    assert.deepEqual(entries.filter(entry=>entry.method==='turn/start').map(entry=>entry.params.input),[
      [{type:'text',text:'/release-notes for the service',text_elements:[]},{type:'skill',name:'release-notes',path:toolsSkill}],
      [{type:'text',text:'Use $release-check tomorrow.',text_elements:[]},{type:'skill',name:'release-check',path:checkSkill}],
      [{type:'text',text:'Budget $20 for ordinary text.',text_elements:[]}],
    ])
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('the browser bridge resumes a chat, previews an unsaved diagram, and recovers the saved document', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-web-test-'))
  const repo = join(dir, 'delivery-service')
  const oldPath = process.env.PATH
  const oldData = process.env.REPO_WORKSPACE_WEB_DATA
  let server, browser
  try {
    const checkout = await realpath('.')
    await mkdir(repo)
    // Deterministic harness peer. The real Rust launcher, store, stdio bridge
    // and browser transport all run, with no model account required.
    await writeFile(join(dir, 'codex'), `#!/usr/bin/env node
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const {existsSync}=require('node:fs')
const thread='11111111-1111-1111-1111-111111111111'
let resumed=false
const send=msg=>console.log(JSON.stringify(msg))
const audit=value=>require('node:fs').appendFileSync(${JSON.stringify(join(dir,'provider-actions'))},value+'\\n')
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
const artifact=(name,args)=>{
  const request={id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\\n',encoding:'utf8'})
  if (child.status!==0) throw Error(child.stderr || 'Artifact tool failed.')
  const result=JSON.parse(child.stdout).result
  if (result.isError) throw Error(result.content[0].text)
  return result.content
}
const draft=${JSON.stringify(await readFile(new URL('./fixtures/google-docs-review.md',import.meta.url),'utf8'))}
const diagram=${JSON.stringify(flowExtensions)}
const reviewDiagrams=${JSON.stringify([deliverySequence,deliveryState,ganttFixture,barFixture])}

function preview(source,candidate=diagram){
  const content=artifact('preview_diagram',{diagram:candidate})
  const report=JSON.parse(content.find(item=>item.type==='text').text)
  const image=content.find(item=>item.type==='image')
  if (report.diagramId!==candidate.id || report.widthSource!==source || image?.mimeType!=='image/png'){
    throw Error('Missing diagram report, panel width source, or PNG.')
  }
  const png=Buffer.from(image.data,'base64')
  if (png.readUInt32BE(0)!==0x89504e47 || png.readUInt32BE(16)!==report.image.width ||
    png.readUInt32BE(20)!==report.image.height) throw Error('PNG dimensions differ from the render report.')
  return report.panelWidth
}

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params,result}=JSON.parse(line)
  if(id===751 && !method){
    audit('approval '+result.decision)
    const timer=setInterval(()=>{
      if (!existsSync(${JSON.stringify(join(dir,'finish-approval'))})) return
      clearInterval(timer)
      send({method:'turn/completed',params:{threadId:thread,turn:{id:'turn',status:'completed'}}})
    },25)
  }
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start'||method==='thread/resume'){
    resumed=method==='thread/resume'&&params.threadId===thread
    send({id,result:{thread:{id:thread}}})
  }
  if(method==='turn/start'){
    audit('prompt '+params.input[0].text)
    if(params.input[0].text==='Preview after the last view closes.'){
      send({id,result:{turn:{id:'turn'}}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'waiting',delta:'Waiting for the preview.'}})
      const fs=require('node:fs')
      const gate=${JSON.stringify(join(dir,'start-preview'))}
      fs.watchFile(gate,{interval:40},stat=>{
        if(!stat.size)return
        fs.unwatchFile(gate)
        let outcome
        try {
          const width=preview('open_panel',diagram)
          for (const candidate of reviewDiagrams) {
            if (preview('open_panel',candidate)!==width) throw Error('Review diagram used a different saved panel width.')
          }
          outcome='Rendered without a view at '+width+' px.'
        } catch(error){ outcome=error.message }
        send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'preview',delta:outcome}})
        send({method:'turn/completed',params:{threadId:thread,turn:{id:'turn',status:'completed'}}})
        fs.writeFileSync(${JSON.stringify(join(dir,'preview-outcome'))},outcome)
      })
      return
    }
    let message=resumed?'Resumed after reload.':'Streaming the first turn.'
    try {
      if(params.input[0].text==='Create a design document.'){
        const width=preview('expected_panel',diagram)
        for (const graph of Object.values(${JSON.stringify(recordDiagrams)})){
          if (preview('expected_panel',graph)!==width) throw Error('Diagram types used different panel widths.')
        }
        if (JSON.parse(artifact('read_artifact',{})[0].text)!==null) throw Error('Preview staged a document.')
        artifact('create_document',{
          title:'Delivery retry design',
          markdown:draft,
          operation_id:'web-recovery-doc'})
        message='Previewed the draft at '+width+' px.'
      } else if(params.input[0].text==='Check the layout at this width.'){
        message='Previewed the open document at '+preview('open_panel',diagram)+' px.'
      } else if(params.input[0].text==='Clarify the delivery arrow.'){
        const current=JSON.parse(artifact('read_artifact',{})[0].text)
        artifact('suggest_diagram',{
          base_version_id:current.version,operation_id:'web-arrow-label',
          label_edit:{diagram_id:'delivery',element_kind:'edge',element_id:'dispatch',label:'Queue webhook delivery'}
        })
        message='The new arrow label is ready to review.'
      }
    } catch(error) {
      send({id,error:{code:-32603,message:error.message}})
      return
    }
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply',delta:message}})
    if(!resumed)send({id:751,method:'item/commandExecution/requestApproval',params:{
      threadId:thread,turnId:'turn',itemId:'check',command:'check delivery fixture',availableDecisions:['accept','decline']}})
    if(resumed)send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
  }
})
`, {mode:0o700})
    process.env.PATH = dir + ':' + oldPath
    process.env.REPO_WORKSPACE_WEB_DATA = join(dir, 'data')
    server = await createServer({configFile:'vite.web.config.js',server:{port:5174,strictPort:false},logLevel:'error'})
    await server.listen()
    browser = await chromium.launch({channel:'chrome'})
    const browserContext = await browser.newContext()
    const page = await browserContext.newPage()
    page.setDefaultTimeout(30000)
    page.on('dialog', dialog => dialog.accept())
    let primarySocket,holdChatUpdates=false
    let reviewGate=null
    const blockedUpdates=[]
    await page.routeWebSocket('**/api/workspace', socket=>{
      primarySocket=socket
      const upstream=socket.connectToServer()
      socket.onMessage(message=>{
        const {request}=JSON.parse(message)
        if (reviewGate && request?.command==='list_changes') {
          reviewGate.promise.then(()=>upstream.send(message))
        } else upstream.send(message)
      })
      upstream.onMessage(message=>{
        if (holdChatUpdates && JSON.parse(message).event==='workspace-chat-update') {
          blockedUpdates.push(message)
        } else socket.send(message)
      })
    })
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
    const chooser=await openWorkspaceChooser(page)
    await chooser.getByRole('button',{name:'Working folder',exact:true}).click()
    await page.getByRole('button',{name:'src-tauri',exact:true}).click()
    await page.getByRole('button',{name:'examples',exact:true}).waitFor()
    await page.getByRole('button',{name:'Parent folder'}).click()
    await page.getByRole('button',{name:'src-tauri',exact:true}).waitFor()
    await chooser.getByRole('button',{name:'Choose folder',exact:true}).click()
    await page.locator('#repo').getByText(basename(checkout),{exact:true}).waitFor()
    await page.reload()
    await openWorkspaceChooser(page)
    await page.locator('#folder-path').fill(join(dir,'missing'))
    await chooser.getByRole('button',{name:'Go',exact:true}).click()
    await page.getByText('Could not open folder',{exact:false}).waitFor()
    assert.equal(await chooser.getByRole('button',{name:'Choose folder',exact:true}).isDisabled(),true)
    const staleFolderTab=await browserContext.newPage()
    const staleConnection=staleFolderTab.waitForEvent('websocket',{predicate:socket=>socket.url().endsWith('/api/workspace')})
    await staleFolderTab.goto(page.url())
    await staleFolderTab.locator('#repo').getByText(basename(checkout),{exact:true}).waitFor()
    await staleFolderTab.locator('#repository-git-status').waitFor()
    await page.locator('#folder-path').fill(repo)
    await page.locator('#folder-path').press('Enter')
    await chooser.getByRole('button',{name:'Choose folder',exact:true}).click()
    await chooser.waitFor({state:'hidden'})
    await page.locator('#repo').getByText(basename(repo),{exact:true}).waitFor()
    await staleFolderTab.locator('#open').click()
    const backgroundStatus=(await staleConnection).waitForEvent('framereceived',{
      predicate:({payload})=>JSON.parse(payload).error?.includes('The session folder changed in another window.'),
    })
    await staleFolderTab.evaluate(()=>window.dispatchEvent(new Event('focus')))
    await backgroundStatus
    await staleFolderTab.locator('#recent-folders button[aria-current="true"]').click()
    await staleFolderTab.getByText('The selected folder changed. Choose the folder again.',{exact:true}).waitFor()
    await staleFolderTab.keyboard.press('Escape')
    const staleDraft=staleFolderTab.getByRole('textbox',{name:'Message',exact:true})
    await staleDraft.fill('Draft for the old folder')
    await staleFolderTab.getByRole('button',{name:'Send message'}).click()
    await staleFolderTab.getByText('The session folder changed in another window.',{exact:false}).waitFor()
    assert.equal(await staleDraft.inputValue(),'Draft for the old folder')
    assert.equal(await staleFolderTab.locator('#repo').innerText(),basename(checkout))
    assert.equal(await staleFolderTab.getByRole('button',{name:'Send message'}).isDisabled(),true)
    await assert.rejects(readFile(join(dir,'provider-actions')), {code:'ENOENT'})
    if (process.env.CROSS_CLIENT_SCREENSHOT_DIR) {
      await staleFolderTab.screenshot({path:join(process.env.CROSS_CLIENT_SCREENSHOT_DIR,'stale-folder-refused.png')})
    }
    await staleFolderTab.getByRole('button',{name:'Refresh folder',exact:true}).click()
    await staleFolderTab.locator('#repo').getByText(basename(repo),{exact:true}).waitFor()
    await staleFolderTab.getByText('Folder refreshed. Review your draft before sending.',{exact:true}).waitFor()
    assert.equal(await staleDraft.inputValue(),'Draft for the old folder')
    await assert.rejects(readFile(join(dir,'provider-actions')), {code:'ENOENT'})
    await staleFolderTab.reload()
    await staleFolderTab.locator('#repo').getByText(basename(repo),{exact:true}).waitFor()
    assert.equal(await staleDraft.inputValue(),'Draft for the old folder')
    await staleFolderTab.close()
    await page.locator('#prompt').fill('Review delivery retries.')
    await page.locator('#start').click()
    await page.getByText('Streaming the first turn.').waitFor()
    assert.equal(await page.locator('#open').isDisabled(),true)
    await page.reload()
    const allow=page.getByRole('button',{name:'Allow once',exact:true})
    await allow.waitFor()
    assert.equal(await page.getByText('Streaming the first turn.').count(),1)
    const secondTab=await browserContext.newPage()
    await secondTab.goto(page.url())
    const secondAllow=secondTab.getByRole('button',{name:'Allow once',exact:true})
    await secondAllow.waitFor()
    const activityTab=await browser.newPage({viewport:{width:1280,height:830}})
    await activityTab.goto(page.url())
    await activityTab.getByRole('button',{name:'New agent session',exact:true}).click()
    await activityTab.reload()
    const waitingRow=activityTab.getByRole('navigation',{name:'Sessions'})
      .getByRole('button',{name:'Review delivery retries.',exact:true})
    await waitingRow.locator('.needs-input').waitFor()
    assert.equal(await waitingRow.getAttribute('aria-current'),'false')
    if (process.env.CROSS_CLIENT_SCREENSHOT_DIR) {
      await activityTab.screenshot({path:join(process.env.CROSS_CLIENT_SCREENSHOT_DIR,'11-restored-attention.png')})
    }
    await activityTab.close()
    // Simulate a stale approval while allowing its forced recovery snapshot.
    holdChatUpdates=true
    try {
      await secondAllow.click()
      await secondAllow.waitFor({state:'hidden'})
      await page.getByRole('button',{name:'Decline',exact:true}).click()
      await page.getByText('This request was already answered or closed.',{exact:true}).waitFor()
      await allow.waitFor({state:'hidden'})
      assert.equal(await page.getByText('Working…',{exact:true}).isVisible(),true)
      if (process.env.CROSS_CLIENT_SCREENSHOT_DIR) {
        await page.screenshot({path:join(process.env.CROSS_CLIENT_SCREENSHOT_DIR,'stale-approval-closed.png')})
      }
    } finally {
      holdChatUpdates=false
      for (const message of blockedUpdates.splice(0)) primarySocket.send(message)
      await writeFile(join(dir,'finish-approval'),'')
    }
    await page.locator('#stop').waitFor({state:'hidden'})
    await secondTab.close()
    assert.deepEqual((await readFile(join(dir,'provider-actions'),'utf8')).trim().split('\n'),[
      'prompt Review delivery retries.', 'approval accept',
    ])
    await page.locator('#prompt').fill('Continue.')
    await page.locator('#start').click()
    await page.getByText('Resumed after reload.').waitFor()
    await page.locator('#stop').waitFor({state:'hidden'})
    await page.reload()
    await page.getByText('Resumed after reload.').waitFor()
    assert.equal(await page.locator('.user').count(),2)
    assert.equal(await page.locator('.document').isVisible(),false)

    await page.locator('#prompt').fill('Create a design document.')
    await page.locator('#start').click()
    await page.getByRole('heading',{name:'Delivery retry design'}).waitFor()
    const copyTrigger=page.getByRole('button',{name:'Export to Google Docs',exact:true})
    await page.getByRole('button',{name:'Document actions',exact:true}).click()
    assert.equal(await copyTrigger.isVisible(),true)
    assert.equal(await page.getByRole('button',{name:'Save to repository',exact:true}).isVisible(),true)
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#document-changes').isVisible(),false)
    const body=page.locator('#body')
    const draftWidth=await body.evaluate(element=>element.clientWidth)
    await page.getByText('Previewed the draft at '+draftWidth+' px.',{exact:true}).waitFor({state:'attached'})
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    await page.setViewportSize({width:660,height:800})
    const narrowWidth=await body.evaluate(element=>element.clientWidth)
    assert.ok(narrowWidth<draftWidth)
    await page.locator('#prompt').fill('Check the layout at this width.')
    await page.locator('#start').click()
    await page.getByText('Previewed the open document at '+narrowWidth+' px.',{exact:true}).waitFor({state:'attached'})

    const peer=await browser.newPage()
    let peerSocket,peerOffline=false,peerSnapshots=0,peerUpdates=0
    // Isolate idle reads from real notifications, including background source activity.
    const heldUpdates=[]
    let holdUpdates=true
    await peer.routeWebSocket('**/api/workspace',socket=>{
      if (peerOffline) {socket.close();return}
      peerSocket=socket
      const upstream=socket.connectToServer()
      socket.onMessage(message=>{
        if (JSON.parse(message).request?.command==='snapshot') peerSnapshots++
        upstream.send(message)
      })
      upstream.onMessage(message=>{
        if (JSON.parse(message).event==='workspace-artifact-update') {
          peerUpdates++
          if (holdUpdates) {heldUpdates.push(message);return}
        }
        socket.send(message)
      })
    })
    await peer.goto(page.url())
    await peer.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    const peerReads=peerSnapshots
    await new Promise(resolve=>setTimeout(resolve,1100))
    assert.equal(peerSnapshots,peerReads,'The second tab should not poll the document')
    holdUpdates=false
    for (const message of heldUpdates) peerSocket.send(message)
    const updates=peerUpdates
    await page.bringToFront()
    await page.locator('#prompt').fill('Clarify the delivery arrow.')
    await page.locator('#start').click()
    await page.getByText('The new arrow label is ready to review.').waitFor({state:'attached'})
    await page.getByRole('button',{name:'Changes',exact:true}).waitFor()
    assert.equal(await copyTrigger.isVisible(),false)
    const versionHistory=page.getByRole('button',{name:'Version history',exact:true})
    for (const [width,height,size] of [[1280,830,'normal'],[900,650,'narrow'],[390,740,'compact-browser']]) {
      await page.setViewportSize({width,height})
      await versionHistory.click()
      await page.getByRole('button',{name:/^Version 1/}).waitFor()
      assert.equal(await page.getByRole('button',{name:'Save to repository',exact:true}).isVisible(),false)
      const layout=await page.locator('.doc-toolbar').evaluate(toolbar=>{
        const measure=node=>{const {left,right,top,bottom}=node.getBoundingClientRect();return {left,right,top,bottom}}
        const menu=toolbar.querySelector('#history-menu')
        const version=menu.querySelector('button')
        const {left,right,top,bottom}=measure(version)
        return {toolbar:measure(toolbar),buttons:[...toolbar.querySelectorAll('button,summary')]
          .filter(button=>button.offsetWidth && !button.closest('#history-menu,#document-action-list')).map(measure),
          menu:measure(menu),historyReachable:version.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2))}
      })
      assert.ok(layout.buttons.length>=5)
      assert.ok(layout.buttons.every((button,index,buttons)=>
        button.left>=layout.toolbar.left && button.right<=layout.toolbar.right &&
        button.top>=layout.toolbar.top && button.bottom<=layout.toolbar.bottom &&
        buttons.slice(0,index).every(previous=>button.top>=previous.bottom || button.left>=previous.right)))
      assert.ok(layout.menu.left>=layout.toolbar.left && layout.menu.right<=layout.toolbar.right)
      assert.ok(layout.menu.top>=layout.toolbar.bottom && layout.menu.bottom<=height)
      assert.ok(layout.historyReachable)
      if (process.env.DOC01_SCREENSHOT_DIR) {
        await page.screenshot({path:join(process.env.DOC01_SCREENSHOT_DIR,'export-toolbar-'+size+'.png')})
      }
      await versionHistory.click()
    }
    await page.setViewportSize({width:1000,height:800})
    const receiver=await browserContext.newPage()
    await receiver.route('https://review-paste.test/',route=>route.fulfill({
      contentType:'text/html',body:`<!doctype html><meta charset="utf-8"><title>Paste verification</title>
        <style>body{margin:30px;font:15px/1.5 system-ui;color:#262425}h2{margin-top:18px}
        section{padding:16px 22px;max-width:680px;border:1px solid #ddd;border-radius:10px}img{max-width:100%}</style>
        <section id="review" contenteditable="true" aria-label="Review document"></section>
        <script>review.addEventListener('paste',event=>{
          window.pasted={text:event.clipboardData.getData('text/plain'),html:event.clipboardData.getData('text/html'),
            files:Array.from(event.clipboardData.files,file=>({type:file.type,size:file.size}))}
        })</script>`,
    }))
    await receiver.goto('https://review-paste.test/')
    const copy=page.getByRole('dialog',{name:'Copy for Google Docs'})
    const copyVersion=copy.getByRole('button',{name:'Copy version',exact:true})
    const openCopy=async version=>{
      await page.bringToFront()
      await openDocumentAction(page,'Export to Google Docs')
      await copy.getByText('Delivery retry design · Version '+version,{exact:true}).waitFor()
    }
    async function pasteRevision(version,expectedLabel) {
      await copyVersion.click()
      await copy.getByText('Version '+version+' copied.',{exact:true}).waitFor()
      assert.equal(await copy.getByRole('link',{name:'Open a new Google Doc'}).getAttribute('href'),
        'https://docs.google.com/document/create')
      if (process.env.DOC01_SCREENSHOT_DIR && version===1) {
        await page.screenshot({path:join(process.env.DOC01_SCREENSHOT_DIR,'copy-committed-version.png')})
      }
      await receiver.bringToFront()
      const review=receiver.locator('#review')
      await review.evaluate(node=>{node.replaceChildren();window.pasted=null})
      await review.click()
      await receiver.keyboard.press(process.platform==='darwin'?'Meta+v':'Control+v')
      await review.getByRole('heading',{name:'Retry policy'}).waitFor()
      assert.equal(await review.locator('ol li').count(),3)
      assert.equal(await review.locator('table tbody tr').count(),2)
      assert.match(await review.locator('pre').textContent(),/const key = `delivery:\$\{id\}`;\n  queue.send\(key\);/)
      assert.equal(await review.getByText('Delivery record (local evidence)',{exact:false}).count(),1)
      assert.equal(await review.getByRole('link',{name:'Public reference'}).getAttribute('href'),'https://example.com/review')
      assert.equal(await review.locator('a[href^="repo-evidence:"]').count(),0)
      assert.equal(await review.getByText('Delivery flow',{exact:true}).count(),1)
      await receiver.waitForFunction(()=>document.querySelector('#review img')?.naturalWidth>=640)
      assert.equal(await review.getByRole('img',{name:'Delivery flow'}).count(),1)
      await review.getByText('Events API → Delivery worker ('+expectedLabel+')',{exact:true}).waitFor()
      const {text,html}=await receiver.evaluate(()=>window.pasted)
      const columnWidths=await receiver.evaluate(markup=>{
        const exported=new DOMParser().parseFromString(markup,'text/html')
        return [...exported.querySelectorAll('table col')].map(col=>Number(col.getAttribute('width')))
      },html)
      assert.equal(columnWidths.length,2)
      assert.ok(columnWidths[0]>=90 && columnWidths[1]>columnWidths[0])
      assert.ok(Math.abs(columnWidths[0]+columnWidths[1]-600)<=2)
      const revision=text.match(new RegExp('Repo Workspace · Version '+version+' · ([0-9a-f]{16})'))?.[1]
      assert.ok(revision)
      assert.match(text,/1\. Record a delivery attempt\./)
      assert.match(text,/Timeout \| Retry after 30 seconds/)
      assert.match(text,/Delivery record \(local evidence\)/)
      assert.match(html,/data:image\/png;base64,iVBORw0KGgo/)
      assert.equal(text.includes('Queue webhook delivery'),expectedLabel==='Queue webhook delivery')
      if (process.env.DOC01_SCREENSHOT_DIR && version===1) {
        await review.screenshot({path:join(process.env.DOC01_SCREENSHOT_DIR,'ordinary-chrome-paste.png')})
      }
      await page.bringToFront()
      return revision
    }

    await openCopy(1)
    await page.evaluate(()=>{
      const write=navigator.clipboard.write.bind(navigator.clipboard)
      navigator.clipboard.write=items=>{
        navigator.clipboard.write=write
        return Promise.reject(new DOMException('Clipboard access denied','NotAllowedError'))
      }
    })
    await copyVersion.click()
    await copy.getByText('Clipboard access was blocked.',{exact:false}).waitFor()
    if (process.env.DOC01_SCREENSHOT_DIR) {
      await copy.screenshot({path:join(process.env.DOC01_SCREENSHOT_DIR,'copy-clipboard-denied.png')})
    }
    const firstRevision=await pasteRevision(1,'Queue delivery')
    await copy.getByText('Copy a diagram image separately',{exact:true}).click()
    await copy.getByRole('button',{name:'Copy image: Delivery flow'}).click()
    await copy.getByText('Image copied.',{exact:false}).waitFor()
    await receiver.bringToFront()
    const review=receiver.locator('#review')
    await review.evaluate(node=>{node.replaceChildren();window.pasted=null})
    await review.click()
    await receiver.keyboard.press(process.platform==='darwin'?'Meta+v':'Control+v')
    await receiver.waitForFunction(()=>document.querySelector('#review img')?.naturalWidth>=640)
    const files=await receiver.evaluate(()=>window.pasted.files)
    assert.equal(files[0]?.type,'image/png')
    assert.ok(files[0]?.size>1000)
    await page.bringToFront()
    await copy.getByRole('button',{name:'Close copy dialog'}).click()

    await peer.getByRole('button',{name:'Changes',exact:true}).waitFor()
    assert.ok(peerUpdates>updates,'The second tab must receive the artifact push')
    peerOffline=true
    peerSocket.close()
    // Opening Changes must not offer the previous version's cached edits while fetching the new ones.
    reviewGate=Promise.withResolvers()
    try {
      await page.locator('#document-changes').click()
      assert.equal(await page.getByRole('region',{name:'Review changes'}).getByRole('article').count(),0)
      assert.equal(await page.getByRole('button',{name:'Accept all',exact:true}).isVisible(),false)
    } finally {
      reviewGate.resolve()
      reviewGate=null
    }
    await page.getByRole('button',{name:'Accept all',exact:true}).click()
    await page.getByRole('button',{name:'Commit version',exact:true}).click()
    await page.getByRole('button',{name:'Queue webhook delivery',exact:true}).waitFor()
    await peer.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    peerOffline=false
    await peer.locator('#version').getByText('Version 2',{exact:true}).waitFor()
    await peer.getByRole('button',{name:'Queue webhook delivery',exact:true}).waitFor()
    await peer.close()
    await openCopy(2)
    assert.notEqual(await pasteRevision(2,'Queue webhook delivery'),firstRevision)
    await copy.getByRole('button',{name:'Close copy dialog'}).click()
    await page.getByRole('button',{name:'Version history'}).click()
    await page.getByRole('button',{name:'Version 1',exact:true}).click()
    await page.getByText('Viewing version 1',{exact:false}).waitFor()
    await openCopy(1)
    assert.equal(await pasteRevision(1,'Queue delivery'),firstRevision)
    await copy.getByRole('button',{name:'Close copy dialog'}).click()
    await receiver.close()

    const fresh=await browser.newPage()
    fresh.setDefaultTimeout(30000)
    await fresh.goto('http://127.0.0.1:' + server.httpServer.address().port)
    await fresh.getByRole('heading',{name:'Delivery retry design'}).waitFor()
    await showSessions(fresh)
    await fresh.locator('#sessions').getByRole('button',{name:'Review delivery retries.',exact:true}).waitFor()
    await fresh.locator('#close-sidebar').click()
    await showTranscript(fresh)
    await fresh.getByText('Create a design document.',{exact:true}).waitFor()
    await fresh.getByRole('heading',{name:'Delivery retry design'}).waitFor()
    await fresh.locator('#version').getByText('Version 2',{exact:true}).waitFor()
    await fresh.getByRole('button',{name:'Queue webhook delivery',exact:true}).waitFor()
    // The renderer keeps using the captured panel width after every view closes.
    await fresh.close()
    await page.bringToFront()
    const rememberedWidth=await page.locator('#body').evaluate(node=>node.clientWidth)
    await page.locator('#prompt').fill('Preview after the last view closes.')
    await page.getByRole('button',{name:'Send message',exact:true}).click()
    await page.getByText('Waiting for the preview.',{exact:true}).waitFor({state:'attached'})
    await page.close()
    const events = watch(dir, {signal:AbortSignal.timeout(30_000)})
    try {
      const finished = (async () => {
        for await (const event of events) if (event.filename==='preview-outcome') break
      })()
      await writeFile(join(dir,'start-preview'),'ready')
      await finished
    } finally {
      await events.return()
    }
    const outcome = await readFile(join(dir,'preview-outcome'),'utf8')
    assert.equal(outcome,'Rendered without a view at '+rememberedWidth+' px.')
    const reopened = await browserContext.newPage()
    await reopened.goto('http://127.0.0.1:' + server.httpServer.address().port)
    await reopened.locator('#artifact-title').waitFor()
    await showTranscript(reopened)
    await reopened.getByText(outcome,{exact:true}).waitFor()
    await reopened.locator('#version').getByText('Version 2',{exact:true}).waitFor()
    if (process.env.HEADLESS_PREVIEW_SCREENSHOT_DIR) {
      await reopened.screenshot({path:join(process.env.HEADLESS_PREVIEW_SCREENSHOT_DIR,'headless-preview-reopened.png')})
    }
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH = oldPath
    if (oldData === undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA = oldData
    await rm(dir, {recursive:true,force:true})
  }
})

test('Claude approval expires on host restart and the resumed turn reuses the committed creation receipt', {timeout:120_000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-claude-restart-'))
  const repo = join(dir, 'delivery')
  const oldPath = process.env.PATH
  const oldData = process.env.REPO_WORKSPACE_WEB_DATA
  let browser, server
  async function startServer(port) {
    const instance = await createServer({configFile:'vite.web.config.js',
      server:{port, strictPort:port !== 0, hmr:false}, logLevel:'error'})
    await instance.listen()
    return instance
  }
  try {
    await mkdir(repo)
    await writeFile(join(dir,'claude'),await readFile(new URL('./fixtures/claude-review.cjs',import.meta.url)),{mode:0o700})
    process.env.PATH = dir + ':' + oldPath
    process.env.REPO_WORKSPACE_WEB_DATA = join(dir,'data')
    server = await startServer(0)
    const port = server.httpServer.address().port
    browser = await chromium.launch({channel:'chrome'})
    const page = await browser.newPage()
    await page.goto('http://127.0.0.1:'+port)
    await chooseWorkspacePath(page,repo)
    await setHarness(page,'claude')
    await page.locator('#prompt').fill('Prepare the delivery decision.')
    await page.getByRole('button',{name:'Send message',exact:true}).click()
    const decline = page.getByRole('button',{name:'Decline',exact:true})
    await decline.waitFor()
    await page.getByRole('heading',{name:'Delivery decision'}).waitFor()

    // Leave the old frontend before restarting. Its reconnect can navigate
    // concurrently with a manual reload as soon as the server returns.
    await page.goto('about:blank')
    await server.close()
    server = await startServer(port)
    await page.goto('http://127.0.0.1:'+port)
    await page.getByText('Created the delivery decision.',{exact:true}).waitFor({state:'attached'})
    await page.getByRole('heading',{name:'Delivery decision'}).waitFor()
    await page.getByRole('button',{name:'Send message',exact:true}).waitFor()
    assert.equal(await decline.count(),0)
    await page.locator('#prompt').fill('Resume the decision review.')
    await page.getByRole('button',{name:'Send message',exact:true}).click()
    await decline.waitFor()
    const original = JSON.parse(await readFile(join(dir,'original-tool'),'utf8'))
    const lateCall = {id:1,method:'tools/call',params:{name:'suggest_changes',arguments:{
      base_version_id:1,operation_id:'late-edit',edits:[{field:'markdown',value:'Outdated draft.'}],
    }}}
    const late = JSON.parse(execFileSync(original.command,original.args,{
      input:JSON.stringify(lateCall)+'\n',encoding:'utf8',
    })).result
    assert.equal(late.isError,true)
    assert.match(late.content[0].text,/turn has ended/)
    await decline.click()
    await page.getByText('Read was deny.',{exact:true}).waitFor({state:'attached'})
    await page.locator('#stop').waitFor({state:'hidden'})

    const receipts = (await readFile(join(dir,'staged'),'utf8')).trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(receipts.map(item=>item.resumed),[false,true])
    assert.deepEqual(receipts[0].creation,receipts[1].creation)
    assert.equal(receipts[0].creation.status,'committed')
    assert.equal(receipts[0].creation.version,1)
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    assert.equal(await page.locator('#document-changes').isVisible(),false)
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH = oldPath
    if (oldData === undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA = oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('patch_document stages targeted multi-hunk edits through MCP and commits selectively in the browser', {timeout:120_000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-patch-document-'))
  const repo = join(dir, 'delivery-spec')
  const oldPath = process.env.PATH
  const oldData = process.env.REPO_WORKSPACE_WEB_DATA
  let server, browser
  try {
    await mkdir(repo)
    await writeFile(join(dir, 'codex'), `#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const thread='22222222-2222-2222-2222-222222222222'
const send=msg=>console.log(JSON.stringify(msg))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
const mcp=(method,params={})=>{
  const request={id:1,jsonrpc:'2.0',method,params}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\\n',encoding:'utf8'})
  if (child.status!==0) throw Error(child.stderr || 'MCP process failed.')
  return JSON.parse(child.stdout).result
}
const call=(name,args={})=>{
  const result=mcp('tools/call',{name,arguments:args})
  if (result.isError) throw Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}
const callError=(name,args={})=>{
  const result=mcp('tools/call',{name,arguments:args})
  assert.equal(result.isError,true,'Expected error from '+name)
  return result.content[0].text
}
const initialBody=[
  '# Delivery Spec',
  '',
  'Retry three times before dead-lettering.',
  '',
  '## Architecture',
  '',
  '\`\`\`workspace-diagram',
  '{"id":"delivery","nodes":[{"id":"router","label":"Router"},{"id":"worker","label":"Worker"}],"edges":[{"id":"send","from":"router","to":"worker","label":"Send"}]}',
  '\`\`\`',
  '',
  '### Router',
  '',
  'Routes incoming events.',
  '',
  '## Rollout',
  '',
  '### Router',
  '',
  'Start at 5% traffic.',
  '',
  '## Risks',
  '',
  'Queue backlog.',
  '',
].join('\\n')

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start'||method==='thread/resume')send({id,result:{thread:{id:thread}}})
  if(method==='turn/start'){
    try {
      const text=params.input[0].text
      let reply=''
      if(text==='Draft and refine the delivery spec.'){
        const init=mcp('initialize',{protocolVersion:'2025-11-25'})
        assert.match(init.instructions,/patch_document/)
        const listed=mcp('tools/list',{})
        assert.ok(listed.tools.some(tool=>tool.name==='patch_document'))
        const created=call('create_document',{
          title:'Delivery Spec',
          markdown:initialBody,
          operation_id:'spec-create',
        })
        assert.equal(created.status,'committed')
        assert.equal(created.version,1)
        assert.equal(created.review_location,undefined)
        assert.deepEqual(call('create_document',{
          title:'Delivery Spec',markdown:initialBody,operation_id:'spec-create'
        }),created)
        const draftPatchArgs={
          base_version_id:1,

          operation_id:'spec-draft-patch',
          comment_replies:[{comment_id:'draft-note',reply:'Clarified router ownership in the draft.'}],
          patches:[
            {kind:'section',heading:'Architecture > Router',mode:'replace_body',content:'Routes signed incoming events.'}
          ],
        }
        const draftPatched=call('patch_document',draftPatchArgs)
        assert.equal(draftPatched.status,'pending')
        assert.equal(draftPatched.review_location,'Document → Changes')
        assert.deepEqual(call('patch_document',draftPatchArgs),draftPatched)
        reply='Draft spec refined with patch_document.'
      } else if(text.startsWith('Apply targeted multi-hunk revisions.')){
        const current=call('read_artifact',{})
        assert.equal(current.version,2)
        assert.match(
          callError('patch_document',{
            base_version_id:2,operation_id:'bad-ambiguous-anchor',
            patches:[{kind:'anchor',find:'### Router',replace:'### Edge Router'}],
          }),
          /Ambiguous anchor text matched 2 locations/
        )
        assert.match(
          callError('patch_document',{
            base_version_id:2,operation_id:'bad-ambiguous-section',
            patches:[{kind:'section',heading:'Router',mode:'replace_body',content:'Ambiguous.'}],
          }),
          /Ambiguous section heading/
        )
        assert.match(
          callError('patch_document',{
            base_version_id:2,operation_id:'bad-diagram-slice',
            patches:[{kind:'line_range',start_line:7,end_line:8,mode:'replace',content:'Corrupted.'}],
          }),
          /partially overlaps a workspace-diagram fence/
        )
        const multiArgs={
          base_version_id:2,
          operation_id:'spec-multi-hunk',
          comment_replies:[{comment_id:'review-42',reply:'Updated retry budget, canary rollout, and risk mitigation.'}],
          patches:[
            {kind:'anchor',find:'Retry three times',replace:'Retry five times'},
            {kind:'section',heading:'Rollout > Router',mode:'replace_body',content:'Start at 15% canary traffic.'},
            {kind:'line_range',start_line:23,mode:'insert_after',content:'Alert if backlog exceeds 1,000 events.'},
          ],
        }
        const staged=call('patch_document',multiArgs)
        assert.equal(staged.status,'pending')
        assert.equal(staged.review_location,'Document → Changes')
        assert.deepEqual(call('patch_document',multiArgs),staged)
        reply='Staged three targeted hunks for review.'
      } else if(text==='Verify committed patches and retries.'){
        const current=call('read_artifact',{})
        assert.equal(current.version,4)
        assert.ok(current.fields.body.includes('Retry five times before dead-lettering.'))
        assert.ok(current.fields.body.includes('Start at 15% canary traffic.'))
        assert.ok(current.fields.body.includes('Alert if backlog exceeds 1,000 events.'))
        assert.ok(current.fields.body.includes('"id":"delivery"'))
        assert.ok(current.addressed_comments.some(c=>c.comment_id==='review-42' && c.version===4))
        const discussion=call('list_comments',{}).comments.find(item=>item.reference.comment==='Who owns the retry budget?')
        assert.deepEqual(discussion.replies.map(item=>[item.author_kind,item.source,item.version,item.reply]),[
          ['agent','chat',2,'Staged three targeted hunks for review.'],
          ['human','direct',3,'Does the pilot use the same budget?'],
          ['human','direct',4,'Who signs off on rollout?'],
        ])
        const answer=call('reply_to_comment',{
          comment_id:discussion.comment_id,operation_id:'follow-up-answer',reply:'The rollout owner signs off.',
        })
        assert.equal(answer.author_kind,'agent')
        const retried=call('patch_document',{
          base_version_id:2,
          operation_id:'spec-multi-hunk',
          comment_replies:[{comment_id:'review-42',reply:'Updated retry budget, canary rollout, and risk mitigation.'}],
          patches:[
            {kind:'anchor',find:'Retry three times',replace:'Retry five times'},
            {kind:'section',heading:'Rollout > Router',mode:'replace_body',content:'Start at 15% canary traffic.'},
            {kind:'line_range',start_line:23,mode:'insert_after',content:'Alert if backlog exceeds 1,000 events.'},
          ],
        })
        assert.equal(retried.status,'applied')
        assert.match(
          callError('patch_document',{
            base_version_id:4,operation_id:'stale-anchor-v4',
            patches:[{kind:'anchor',find:'Retry three times',replace:'Retry seven times'}],
          }),
          /Anchor text not found/
        )
        reply='Verified committed patches, retries, and stale anchor rejection.'
      }
      send({id,result:{turn:{id:'turn'}}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply-'+Date.now(),delta:reply}})
      send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
    } catch(error){
      send({id,error:{code:-32603,message:error.stack || error.message}})
    }
  }
})
`, {mode:0o700})
    process.env.PATH = dir + ':' + oldPath
    process.env.REPO_WORKSPACE_WEB_DATA = join(dir, 'data')
    server = await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false},logLevel:'error'})
    await server.listen()
    browser = await chromium.launch({channel:'chrome'})
    const page = await browser.newPage()
    page.setDefaultTimeout(30000)
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
    await chooseWorkspacePath(page, repo)

    // Turn 1: committed creation followed by a reviewable patch
    await page.locator('#prompt').fill('Draft and refine the delivery spec.')
    await page.locator('#start').click()
    await page.getByText('Draft spec refined with patch_document.',{exact:true}).waitFor({state:'attached'})
    await page.locator('#stop').waitFor({state:'hidden'})
    await page.locator('#document-changes').click()
    await page.getByRole('button',{name:'Accept all',exact:true}).click()
    await page.getByRole('button',{name:'Commit version',exact:true}).click()
    await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
    await page.locator('#body').getByText('Routes signed incoming events.',{exact:true}).waitFor()

    // Turn 2: multi-hunk patch_document + selective commit across two versions
    await page.locator('#body').getByText('Retry three times before dead-lettering.',{exact:true}).click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Comment',exact:true}).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill('Who owns the retry budget?')
    await page.getByRole('button',{name:'Save comment',exact:true}).click()
    await page.locator('#prompt').fill('Apply targeted multi-hunk revisions.')
    await page.locator('#start').click()
    await page.getByText('Staged three targeted hunks for review.',{exact:true}).waitFor({state:'attached'})
    await page.locator('#stop').waitFor({state:'hidden'})
    await page.locator('#document-changes').click()
    const queue = page.locator('#change-queue')
    const acceptButtons = queue.locator('.change-accept')
    await queue.getByText('Retry five times', {exact:false}).waitFor()
    assert.equal(await acceptButtons.count(), 3)
    // Accept only the first hunk and commit Version 3.
    await acceptButtons.first().click()
    await page.getByRole('button',{name:'Commit version',exact:true}).click()
    await page.locator('#version').getByText('Version 3',{exact:true}).waitFor()
    await page.locator('#body').getByText('Retry five times before dead-lettering.',{exact:true}).waitFor()

    const discussion=await page.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      const sessionId=sessionStorage.getItem('workspace.activeSession')
      const doc=await invoke('snapshot',{sessionId})
      const thread=doc.comments.find(item=>item.reference.comment==='Who owns the retry budget?')
      const args={sessionId,docId:doc.doc_id,commentId:thread.reference.id,operationId:'pilot-budget',
        reply:'Does the pilot use the same budget?'}
      const first=await invoke('post_comment_reply',args)
      const retry=await invoke('post_comment_reply',args)
      return {first,retry,args}
    })
    assert.equal(discussion.first.version,3)
    assert.equal(discussion.first.author_kind,'human')
    assert.equal(discussion.first.turn_id,null)
    assert.deepEqual(discussion.retry,discussion.first)

    // Remaining two hunks stay queued and cleanly rebased on Version 3.
    await page.locator('#document-changes').click()
    await queue.getByText('Retry five times', {exact:false}).waitFor({state:'detached'})
    await queue.getByText('Start at 15% canary traffic.', {exact:false}).waitFor()
    assert.equal(await acceptButtons.count(), 2)
    await page.getByRole('button',{name:'Accept all',exact:true}).click()
    await page.getByRole('button',{name:'Commit version',exact:true}).click()
    await page.locator('#version').getByText('Version 4',{exact:true}).waitFor()
    await page.locator('#body').getByText('Start at 15% canary traffic.',{exact:true}).waitFor()
    await page.locator('#body').getByText('Alert if backlog exceeds 1,000 events.',{exact:false}).waitFor()

    await page.reload()
    await page.locator('#version').getByText('Version 4',{exact:true}).waitFor()
    const second=await page.evaluate(async(args)=>{
      const {invoke}=await import('/src/transport.js')
      return invoke('post_comment_reply',{...args,operationId:'rollout-signoff',reply:'Who signs off on rollout?'})
    },discussion.args)
    assert.equal(second.version,4)
    assert.notEqual(second.reply_id,discussion.first.reply_id)

    // Turn 3: verify read_artifact, published comment reply, idempotent retry, and stale anchor rejection
    await page.locator('#prompt').fill('Verify committed patches and retries.')
    await page.locator('#start').click()
    await page.getByText('Verified committed patches, retries, and stale anchor rejection.',{exact:true}).waitFor({state:'attached'})
    await page.locator('#stop').waitFor({state:'hidden'})
    await page.locator('#document-comments').click()
    const threadCard=page.locator('#comment-panel .comment-card').filter({hasText:'Who owns the retry budget?'})
    await threadCard.getByText('The rollout owner signs off.',{exact:true}).waitFor()
    assert.deepEqual(await threadCard.locator('.comment-reply-text').allTextContents().then(texts=>texts.map(text=>text.trim())),[
      'Staged three targeted hunks for review.',
      'Does the pilot use the same budget?',
      'Who signs off on rollout?',
      'The rollout owner signs off.',
    ])
    if (process.env.THREAD_REPLIES_SCREENSHOT_DIR) {
      await page.screenshot({path:join(process.env.THREAD_REPLIES_SCREENSHOT_DIR,'thread-replies.png')})
    }
    await page.locator('#close-comments').click()
    await page.getByRole('button',{name:'Version history',exact:true}).click()
    await page.locator('#history-menu').getByRole('button',{name:'Version 3',exact:true}).click()
    await page.getByText('Viewing version 3 · Read-only',{exact:true}).waitFor()
    await page.locator('#document-comments').click()
    await threadCard.getByText('Does the pilot use the same budget?',{exact:true}).waitFor()
    assert.equal(await threadCard.getByText('Who signs off on rollout?',{exact:true}).count(),0)
    assert.equal(await threadCard.getByText('The rollout owner signs off.',{exact:true}).count(),0)
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH = oldPath
    if (oldData === undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA = oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('rendered flow references preview and stage the same label as a full diagram in Chrome',{timeout:120_000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-label-edit-')),repo=join(dir,'delivery')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server
  try {
    await mkdir(repo)
    const harness=await readFile(new URL('./fixtures/diagram-operations.cjs',import.meta.url))
    await writeFile(join(dir,'codex'),harness,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1360,height:940},reducedMotion:'reduce'})
    const errors=[]
    page.on('pageerror',error=>errors.push(error.message))
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    await chooseWorkspacePath(page,repo)
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true})
    const send=async reply=>{
      await button('Send message').click()
      await page.getByText(reply,{exact:true}).waitFor({state:'attached'})
      await page.locator('#stop').waitFor({state:'hidden'})
    }
    const queue=page.getByRole('region',{name:'Review changes'})
    const body=page.locator('#body')
    const part=(id,scope=body)=>scope.locator('[data-diagram-element="'+id+'"]')
    const labels=scope=>scope.locator('[data-diagram-element]').evaluateAll(parts=>
      Object.fromEntries(parts.map(({dataset})=>[dataset.diagramElement,dataset.diagramLabel])))
    await prompt.fill('Draft the delivery API flow.')
    await send('Created the delivery API flow.')
    await part('reply').waitFor()
    const original=await labels(body)
    assert.equal(original.reply,original.enqueue)
    for (const [mode,id,label] of [
      ['edge','reply','202 Accepted'],['full diagram','reply','202 Accepted'],['node','api','Delivery service'],
    ]) {
      await prompt.fill('Rename this to '+label+' using the '+mode+' path. ')
      await part(id).locator('[data-diagram-anchor]').click()
      await button('Add to chat').click()
      assert.match(await prompt.inputValue(),/\[@\d+\]/)
      await send('Staged '+mode+' for review.')
      await button('Changes').click()
      await part(id,queue.locator('.added')).waitFor()
      assert.equal(await queue.getByRole('article').count(),1)
      assert.deepEqual(await labels(queue.locator('.removed')),original)
      assert.deepEqual(await labels(queue.locator('.added')),{...original,[id]:label})
      const screenshots=process.env.DIAGRAM_OPERATIONS_SCREENSHOT_DIR
      if (screenshots) {
        await part(id,queue.locator('.added')).scrollIntoViewIfNeeded()
        await page.screenshot({path:join(screenshots,'rename-'+mode+'.png')})
      }
      if (mode==='node') {
        await button('Accept all',queue).click()
        await button('Commit version',queue).click()
        await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
        await page.reload()
        await part(id).waitFor()
        assert.deepEqual(await labels(body),{...original,[id]:label})
      } else {
        await queue.getByRole('button',{name:/^Discard suggestion \d+$/}).click()
        await queue.waitFor({state:'hidden'})
      }
    }
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('targeted diagram proposals survive a direct human canvas commit in Chrome', {timeout:120_000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'workspace-diagram-operations-'))
  const realClick=process.env.DIAGRAM_OPERATIONS_CLICK_REPO
  const repo=realClick || join(dir,'click')
  const screenshots=process.env.DIAGRAM_OPERATIONS_SCREENSHOT_DIR
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const normal={width:1360,height:940}, compact={width:390,height:844}
  let browser,server
  try {
    if (realClick) {
      const core=await readFile(join(repo,'src/click/core.py'),'utf8')
      const completion=await readFile(join(repo,'src/click/shell_completion.py'),'utf8')
      assert.match(core,/rv = shell_complete\(/)
      assert.match(completion,/completions = self.get_completions/)
    } else {
      await mkdir(repo)
    }
    const harness=await readFile(new URL('./fixtures/diagram-operations.cjs',import.meta.url))
    await writeFile(join(dir,'codex'),harness,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:normal,reducedMotion:'reduce'})
    const errors=[]
    page.on('pageerror',error=>errors.push(error.message))
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    await chooseWorkspacePath(page,repo)
    const send=async (message,reply)=>{
      await page.getByRole('textbox',{name:'Message',exact:true}).fill(message)
      await page.getByRole('button',{name:'Send message',exact:true}).click()
      await page.getByText(reply,{exact:true}).waitFor({state:'attached'})
      await page.locator('#stop').waitFor({state:'hidden'})
    }
    const version=number=>page.locator('#version').getByText('Version '+number,{exact:true}).waitFor()
    const changes=page.getByRole('button',{name:'Changes',exact:true})
    const queue=page.getByRole('region',{name:'Review changes'})
    const commit=()=>queue.getByRole('button',{name:'Commit version',exact:true}).click()
    const acceptAll=()=>queue.getByRole('button',{name:'Accept all',exact:true}).click()
    const body=page.locator('#body')
    const node=(id,scope=body)=>scope.locator('[data-diagram-element="'+id+'"]')
    const box=node('request').locator('[data-diagram-anchor]')
    const center=()=>box.evaluate(el=>{
      const {x,y,width,height}=el.getBBox()
      return [x+width/2,y+height/2]
    })
    const openDocument=async ()=>{
      const button=page.getByRole('button',{name:'Document',exact:true,expanded:false})
      if (await button.isVisible()) await button.click()
    }
    const capture=async name=>{
      if (!screenshots) return
      await page.screenshot({path:join(screenshots,name+'-normal.png')})
      await page.setViewportSize(compact)
      await openDocument()
      await page.screenshot({path:join(screenshots,name+'-compact.png')})
      await page.setViewportSize(normal)
    }

    await send('Draft Click’s shell completion flow.','Staged the Click completion diagram.')
    await version(1)
    await box.waitFor()
    const original=await center()
    assert.equal(await node('resolve').count(),0)
    await capture('01-before')

    await send('Show where Click resolves completion candidates.','Staged candidate resolution for review.')
    await changes.click()
    const agent=queue.locator('.change-group').filter({has:page.getByRole('heading',{name:/^Codex · Suggestion/})})
    const proposed=agent.locator('.added')
    await node('resolve',proposed).waitFor()
    assert.equal(await agent.getByRole('article').count(),1)
    const preview=agent.getByRole('checkbox',{name:/^Preview suggestion/})
    const discard=page.getByRole('button',{name:/^Discard suggestion \d+$/})
    const viewDocument=()=>queue.getByRole('button',{name:'View document',exact:true}).click()
    await preview.check()
    await viewDocument()
    await node('resolve').waitFor()
    await node('request').press('F2')
    await page.getByRole('status').getByText('Turn off the suggestion preview to edit the saved diagram.',{exact:true}).waitFor()
    assert.equal(await page.getByRole('dialog',{name:/^Edit diagram/}).count(),0)
    await capture('02-preview')
    await page.getByRole('button',{name:/^End preview of suggestion/}).click()
    await node('resolve').waitFor({state:'detached'})
    await node('request').press('F2')
    const rename=page.getByRole('dialog',{name:/^Edit diagram/})
    await rename.getByRole('textbox',{name:'Node label'}).waitFor()
    await rename.getByRole('button',{name:'Cancel',exact:true}).click()
    await changes.click()
    await preview.check()
    await viewDocument()
    await discard.click()
    await node('resolve').waitFor({state:'detached'})
    await changes.waitFor({state:'hidden'})
    await page.reload()
    await openDocument()
    await version(1)
    await box.waitFor()
    assert.equal(await node('resolve').count(),0)
    assert.equal(await changes.isVisible(),false)
    await send('Stage candidate resolution again.','Staged candidate resolution again.')

    await body.getByRole('button',{name:'Edit diagram Click shell completion',exact:true}).click()
    const editor=page.getByRole('dialog',{name:'Edit diagram · Click shell completion'})
    const editorBox=node('request',editor).locator('[data-diagram-anchor]')
    await editorBox.scrollIntoViewIfNeeded()
    const rect=await editorBox.boundingBox()
    await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2)
    await page.mouse.down()
    await page.mouse.move(rect.x+rect.width/2+26,rect.y+rect.height/2+12,{steps:6})
    await page.mouse.up()
    const moved=await editorBox.evaluate(el=>{
      const {x,y,width,height}=el.getBBox()
      return [x+width/2,y+height/2]
    })
    assert.notDeepEqual(moved,original)
    assert.deepEqual(await center(),original)
    await editor.getByRole('button',{name:'Commit version',exact:true}).click()
    await editor.waitFor({state:'hidden'})
    await version(2)
    assert.deepEqual(await center(),moved)

    await changes.click()
    await agent.getByRole('button',{name:'Use proposed change',exact:true}).waitFor()
    await capture('03-discard-in-changes')
    await agent.getByRole('button',{name:/^Discard suggestion \d+$/}).click()
    await queue.waitFor({state:'hidden'})
    await send('Restage candidate resolution on the saved layout.','Staged candidate resolution on the saved layout.')
    await changes.click()
    await node('resolve',proposed).waitFor()
    await acceptAll()
    await commit()
    await version(3)
    await page.reload()
    await openDocument()
    await version(3)
    await node('resolve').waitFor()
    assert.deepEqual(await center(),moved)
    await capture('04-reopened')
    await send('Verify the committed Click completion diagram.','Verified the reopened diagram and saved layout.')
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('document diagram shortcuts commit through the canvas while agent proposals stay reviewable', {timeout:120_000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'workspace-node-move-'))
  const repo=join(dir,'delivery-service')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.DIAGRAM_MOVE_SCREENSHOT_DIR
  let browser,server
  try {
    await mkdir(repo)
    const harness=await readFile(new URL('./fixtures/diagram-node-move.cjs',import.meta.url))
    await writeFile(join(dir,'codex'),harness,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:840},hasTouch:true,reducedMotion:'reduce'})
    const pageErrors=[]
    page.on('pageerror',error=>pageErrors.push(error.message))
    let workspaceSocket,artifactReads=0
    page.on('websocket',socket=>{
      if (!socket.url().endsWith('/api/workspace')) return
      workspaceSocket=socket
      socket.on('framesent',({payload})=>{
        if (JSON.parse(payload).request?.command==='snapshot') artifactReads++
      })
    })
    const nextArtifactPush=()=>workspaceSocket.waitForEvent('framereceived',{
      predicate:({payload})=>JSON.parse(payload).event==='workspace-artifact-update',
    })
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    await chooseWorkspacePath(page,repo)
    const send=async (message,reply)=>{
      await page.getByRole('textbox',{name:'Message',exact:true}).fill(message)
      await page.getByRole('button',{name:'Send message',exact:true}).click()
      await page.getByText(reply,{exact:true}).waitFor({state:'attached'})
      await page.locator('#stop').waitFor({state:'hidden'})
    }
    await send('Draft the delivery diagram.','Staged the delivery diagram.')
    page.setDefaultTimeout(10_000)
    const changes=page.getByRole('button',{name:'Changes',exact:true})
    const queue=page.locator('#change-queue')
    const commit=queue.getByRole('button',{name:'Commit version'})

    const figure=page.locator('#body .workspace-diagram[data-diagram-id="delivery"]')
    const stage=figure.locator('.workspace-diagram-stage')
    const part=(id,parent=figure)=>parent.locator('[data-diagram-element="'+id+'"]')
    const box=(id,parent=figure)=>part(id,parent).locator('[data-diagram-anchor]')
    const wire=part('send').locator('.workspace-diagram-wire')
    const point=(id,parent=figure)=>box(id,parent).evaluate(el=>{
      const {x,y,width,height}=el.getBBox()
      return [x+width/2,y+height/2]
    })
    await figure.waitFor()
    const router=await point('router')
    const worker=await point('email')
    const webhooks=await point('webhook')
    const audit=await point('audit')
    const originalPath=await wire.getAttribute('d')
    const actions=page.getByRole('group',{name:'Document review actions'})
    const status=page.locator('#diagram-move-preview')
    const editor=page.getByRole('dialog',{name:'Edit diagram · Event routing'})
    const saveCanvas=()=>editor.getByRole('button',{name:'Commit version',exact:true}).click()
    const cancelCanvas=async()=>{
      await editor.getByRole('button',{name:'Cancel',exact:true}).click()
      await page.locator('.diagram-canvas-editor').waitFor({state:'detached'})
    }
    const version=number=>page.locator('#version').getByText('Version '+number,{exact:true}).waitFor()
    const dragRouter=async (dx,dy)=>{
      await box('router').scrollIntoViewIfNeeded()
      const node=await box('router').boundingBox()
      await page.mouse.move(node.x+node.width/2,node.y+node.height/2)
      await page.mouse.down()
      await page.mouse.move(node.x+node.width/2+dx,node.y+node.height/2+dy,{steps:6})
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)))
    }
    await dragRouter(32,16)
    const draftMove=await point('router')
    await page.mouse.up()
    await editor.waitFor()
    assert.deepEqual(await point('router',editor),draftMove)
    assert.deepEqual(await point('router'),draftMove)
    await cancelCanvas()
    assert.deepEqual(await point('router'),router)
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()

    await box('router').click()
    await actions.getByRole('button',{name:'Comment',exact:true}).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill('Which service owns routing?')
    await page.getByRole('button',{name:'Save comment',exact:true}).click()
    await dragRouter(76,32)
    assert.notDeepEqual(await point('router'),router)
    assert.equal(await figure.locator('.moving-node-target').count(),1)
    assert.notEqual(await wire.getAttribute('d'),originalPath)
    const movedDuringPush=await point('router')
    const reads=artifactReads
    const pushed=nextArtifactPush()
    const unrelated=await page.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      return invoke('suggest',{
        sessionId:sessionStorage.getItem('workspace.activeSession'),
        base:1,op:'during-node-move',edits:[{target:'title',value:'Updated title'}],
      })
    })
    await pushed
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    assert.equal(artifactReads,reads,'A push should defer document reads while the diagram gesture is active')
    assert.deepEqual(await point('router'),movedDuringPush)
    assert.equal(await figure.locator('.moving-node-target').count(),1)
    // Esc during a gesture restores the original scene without staging.
    await page.keyboard.press('Escape')
    await page.mouse.up()
    assert.deepEqual(await point('router'),router)
    assert.equal(await editor.isVisible(),false)
    await changes.waitFor()
    await page.evaluate(async proposalId=>{
      const {invoke}=await import('/src/transport.js')
      await invoke('dismiss',{sessionId:sessionStorage.getItem('workspace.activeSession'),id:proposalId})
    },unrelated.proposal_id)
    await changes.waitFor({state:'hidden'})

    await send('Review this comment.','Staged a label and a separate layout change.')
    await dragRouter(83,48)
    const moved=await point('router')
    if (screenshots) await page.screenshot({path:join(screenshots,'01-moving-node.png')})
    await page.mouse.up()
    await editor.waitFor()
    assert.deepEqual(await point('router',editor),moved)
    assert.deepEqual(await point('router'),moved)
    assert.deepEqual(await point('email',editor),worker)
    assert.deepEqual(await point('webhook',editor),webhooks)
    const movedPort=await part('send',editor).locator('.workspace-diagram-wire').evaluate(el=>{
      const start=el.getPointAtLength(0)
      return [start.x,start.y]
    })
    assert.equal(movedPort[1],moved[1]+28)
    if (screenshots) await page.screenshot({path:join(screenshots,'02-desktop-drag-draft.png')})
    await saveCanvas()
    await editor.waitFor({state:'hidden'})
    await version(2)
    assert.deepEqual(await point('router'),moved)

    // Apply the agent's separate label while leaving its competing move pending.
    await changes.click()
    const label=queue.getByRole('article').filter({hasText:'Node label · router'})
    const layout=queue.getByRole('article').filter({hasText:'Node position · router'})
    await layout.getByRole('button',{name:'Use proposed change',exact:true}).waitFor()
    assert.equal(await layout.count(),1)
    await label.getByRole('button',{name:'Accept',exact:true}).click()
    await commit.click()
    await version(3)
    assert.deepEqual(await point('router'),moved)
    assert.equal(await part('router').getAttribute('data-diagram-label'),'Delivery router')

    const marker=page.getByRole('button',{name:/Read addressed comment on/})
    const thread=page.getByRole('dialog',{name:'Comment thread',exact:true})
    await marker.click()
    await thread.getByText('Which service owns routing?',{exact:true}).waitFor()
    await thread.getByText('The delivery router owns routing.',{exact:true}).waitFor()
    assert.equal(await part('router').getAttribute('aria-pressed'),'true')
    await page.keyboard.press('Escape')
    await changes.click()
    const pendingMove=queue.getByRole('article').filter({hasText:'Node position · router'})
    await pendingMove.getByRole('button',{name:'Use proposed change',exact:true}).waitFor()
    assert.equal(await pendingMove.count(),1)
    assert.deepEqual(await point('router',pendingMove.getByRole('group',{name:'Current version'})),moved)
    const alternative=pendingMove.getByRole('group',{name:'Proposed change'})
    assert.deepEqual(await point('router',alternative),[270,95])
    assert.equal(await part('router',alternative).getAttribute('data-diagram-label'),'Delivery router')
    await queue.getByRole('button',{name:'View document',exact:true}).click()

    await page.setViewportSize({width:390,height:844})
    await page.getByRole('button',{name:'Close document',exact:true}).click()
    await page.reload()
    const documentButton=page.getByRole('button',{name:'Document',exact:true,expanded:false})
    await documentButton.click()
    await queue.getByRole('button',{name:'View document',exact:true}).click()
    await figure.waitFor()
    assert.deepEqual(await point('router'),moved)
    await marker.click()
    await thread.getByText('The delivery router owns routing.',{exact:true}).waitFor()
    if (screenshots) await page.screenshot({path:join(screenshots,'03-reopened-anchor-compact.png')})
    await page.keyboard.press('Escape')

    await figure.getByRole('button',{name:'Scroll diagram right',exact:true}).click()
    await page.waitForFunction(()=>document.querySelector('#body .workspace-diagram-stage').scrollLeft>0)
    await part('audit').focus()
    await page.keyboard.press('Enter')
    await actions.getByRole('button',{name:'Comment',exact:true}).waitFor()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await actions.getByRole('button',{name:'Move node',exact:true}).locator(':scope:focus').waitFor()
    await page.keyboard.press('Enter')
    await status.getByText(/Use arrow keys to move Audit log/).waitFor()
    await page.keyboard.press('ArrowDown')
    assert.deepEqual(await point('audit'),[audit[0],audit[1]+12])
    await page.keyboard.press('Escape')
    assert.deepEqual(await point('audit'),audit)
    await part('audit').press('Enter')
    await actions.getByRole('button',{name:'Move node',exact:true}).click()
    await page.keyboard.press('Shift+ArrowDown')
    await page.keyboard.press('Enter')
    await editor.waitFor()
    assert.deepEqual(await point('audit',editor),[audit[0],audit[1]+40])
    assert.deepEqual(await point('audit'),[audit[0],audit[1]+40])
    await part('audit',editor).locator(':scope:focus').waitFor()
    if (screenshots) await page.screenshot({path:join(screenshots,'04-narrow-keyboard-draft.png')})
    await saveCanvas()
    await editor.waitFor({state:'hidden'})
    await version(4)
    assert.deepEqual(await point('router'),moved)
    assert.deepEqual(await point('audit'),[audit[0],audit[1]+40])
    await part('audit').locator(':scope:focus').waitFor()
    await box('router').scrollIntoViewIfNeeded()
    const touch=await page.context().newCDPSession(page)
    const nodeBox=await box('router').boundingBox(), canvas=await stage.boundingBox()
    const x=Math.round(nodeBox.x+nodeBox.width/2), y=Math.round(nodeBox.y+nodeBox.height/2)
    const dx=x>canvas.x+canvas.width/2?-7:7
    const contact={x,y,id:1}
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[contact]})
    for (let step=1;step<=5;step++) {
      await touch.send('Input.dispatchTouchEvent',{type:'touchMove',
        touchPoints:[{...contact,x:x+step*dx,y:y+step*5}]})
    }
    await figure.locator('.moving-node-target').waitFor()
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)))
    const touched=await point('router')
    assert.notDeepEqual(touched,moved)
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    await editor.waitFor()
    assert.deepEqual(await point('router',editor),touched)
    assert.deepEqual(await point('router'),touched)
    await cancelCanvas()
    assert.deepEqual(await point('router'),moved)
    assert.notEqual(await wire.getAttribute('d'),originalPath)

    await part('audit').press('F2')
    const nodeLabel=editor.getByRole('textbox',{name:'Node label',exact:true})
    await nodeLabel.locator(':scope:focus').waitFor()
    await nodeLabel.fill('Delivery audit')
    if (screenshots) await page.screenshot({path:join(screenshots,'05-narrow-inline-rename.png')})
    await nodeLabel.press('Enter')
    assert.equal(await part('audit').getAttribute('data-diagram-label'),'Audit log')
    await saveCanvas()
    await editor.waitFor({state:'hidden'})
    await version(5)
    assert.equal(await part('audit').getAttribute('data-diagram-label'),'Delivery audit')

    await box('send').dblclick()
    const edgeLabel=editor.getByRole('textbox',{name:'Edge label',exact:true})
    await edgeLabel.locator(':scope:focus').waitFor()
    await edgeLabel.fill('Queue email')
    await saveCanvas()
    await editor.waitFor({state:'hidden'})
    await version(6)
    assert.equal(await part('send').getAttribute('data-diagram-label'),'Queue email')

    await page.getByRole('button',{name:'Version history',exact:true}).click()
    await page.getByRole('button',{name:'Version 1',exact:true}).click()
    await page.getByText('Viewing version 1 · Read-only',{exact:true}).waitFor()
    assert.deepEqual(await point('router'),router)
    assert.equal(await part('router').getAttribute('role'),null)
    await page.getByRole('button',{name:'Back to latest',exact:true}).click()
    assert.deepEqual(await point('router'),moved)
    assert.equal(await part('send').getAttribute('data-diagram-label'),'Queue email')

    // A concurrent commit refreshes the document but leaves the modal draft
    // intact until the store rejects the stale version on commit.
    await part('send').press('F2')
    await edgeLabel.fill('Stale email label')
    const current=page.locator('#version').getByText('Version 7',{exact:true})
    await page.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      const sessionId=sessionStorage.getItem('workspace.activeSession')
      const {proposal_id:id}=await invoke('suggest',{
        sessionId,base:6,op:'concurrent-title',edits:[{target:'title',value:'Concurrent title'}],
      })
      await invoke('apply',{sessionId,head:6,ids:[id]})
    })
    await current.waitFor()
    assert.equal(await edgeLabel.inputValue(),'Stale email label')
    await edgeLabel.press('Enter')
    await saveCanvas()
    await editor.getByText('The document changed. Close the editor and reopen the latest diagram.',{exact:true}).waitFor()
    await editor.getByRole('button',{name:'Close editor',exact:true}).click()
    await current.waitFor()
    assert.equal(await part('send').getAttribute('data-diagram-label'),'Queue email')
    await changes.click()
    await pendingMove.getByRole('button',{name:'Use proposed change',exact:true}).waitFor()
    assert.deepEqual(pageErrors,[])
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('Appearance syncs across browser tabs and restores SQLite preferences after a cache-free reload', {timeout:90_000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'workspace-theme-'))
  const oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser, server
  try {
    process.env.REPO_WORKSPACE_WEB_DATA=dir
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false},logLevel:'error'})
    await server.listen()
    const url='http://127.0.0.1:'+server.httpServer.address().port
    browser=await chromium.launch({channel:'chrome'})
    const firstPaint=await browser.newPage({javaScriptEnabled:false})
    await firstPaint.goto(url)
    await firstPaint.locator('html[data-theme="manuscript"][data-color-scheme="light"]').waitFor()
    assert.equal(await firstPaint.locator('html').evaluate(node=>getComputedStyle(node).backgroundColor),'rgb(241, 238, 228)')
    await firstPaint.close()
    const context=await browser.newContext({viewport:{width:1280,height:840}})
    const first=await context.newPage()
    const peer=await context.newPage()
    const trigger=page=>page.locator('#settings-trigger')
    for (const page of [first,peer]) {
      await page.goto(url)
      await page.locator('#prompt').waitFor()
      assert.equal(await page.locator('html').getAttribute('data-theme'),'manuscript')
      await trigger(page).click()
    }

    await first.getByRole('radio',{name:/Editorial Paper/}).click()
    await peer.locator('html[data-theme="editorial"][data-color-scheme="light"]').waitFor()
    assert.equal(await peer.getByRole('radio',{name:/Editorial Paper/}).getAttribute('aria-checked'),'true')
    assert.equal(await peer.locator('#settings-trigger-theme').innerText(),'Editorial Paper')

    const font=page=>page.getByRole('radiogroup',{name:'Document headings'})
    const density=page=>page.getByRole('radiogroup',{name:'Interface density'})
    await Promise.all([
      peer.getByRole('radio',{name:/Obsidian Studio/}).click(),
      font(first).getByRole('radio',{name:'Serif',exact:true}).click(),
    ])
    await density(peer).getByRole('radio',{name:'Compact',exact:true}).click()
    for (const page of [first,peer]) {
      await page.locator('html[data-theme="obsidian"][data-color-scheme="dark"][data-doc-font="serif"][data-density="compact"]').waitFor()
      assert.equal(await page.getByRole('radio',{name:/Obsidian Studio/}).getAttribute('aria-checked'),'true')
      assert.equal(await font(page).getByRole('radio',{name:'Serif',exact:true}).getAttribute('aria-checked'),'true')
      assert.equal(await density(page).getByRole('radio',{name:'Compact',exact:true}).getAttribute('aria-checked'),'true')
    }
    const screenshotDir=process.env.HEADLESS_PREVIEW_SCREENSHOT_DIR
    if (screenshotDir) await first.screenshot({path:join(screenshotDir,'appearance-obsidian.png')})

    await first.evaluate(()=>localStorage.clear())
    await first.reload()
    await first.locator('#prompt').waitFor()
    assert.equal(await first.locator('html').getAttribute('data-theme'),'obsidian')
    assert.equal(await first.locator('#settings-trigger-theme').innerText(),'Obsidian Studio')
    await first.locator('html[data-doc-font="serif"][data-density="compact"]').waitFor()
    assert.deepEqual(await first.evaluate(()=>Object.fromEntries(Object.entries(localStorage))), {
      'workspace.theme':'obsidian','workspace.docFont':'serif','workspace.uiDensity':'compact',
      'workspace.sidebarCollapsed.cache':'false',
    })
    await trigger(first).click()
    assert.equal(await font(first).getByRole('radio',{name:'Serif',exact:true}).getAttribute('aria-checked'),'true')
    assert.equal(await density(first).getByRole('radio',{name:'Compact',exact:true}).getAttribute('aria-checked'),'true')
    await first.getByRole('radio',{name:/Espresso Desk/}).click()
    await peer.locator('html[data-theme="espresso"][data-color-scheme="dark"]').waitFor()
    await peer.close()
    await first.evaluate(()=>localStorage.clear())
    await first.reload()
    await first.locator('#prompt').waitFor()
    await first.locator('html[data-theme="espresso"][data-color-scheme="dark"]').waitFor()
    assert.equal(await first.locator('#settings-trigger-theme').innerText(),'Espresso Desk')
  } finally {
    await browser?.close()
    await server?.close()
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('SQLite persists session catalog, unsent drafts, queued references and review selections across an isolated browser', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-sqlite-sot-'))
  const repo = join(dir, 'repo')
  const oldPath = process.env.PATH
  const oldData = process.env.REPO_WORKSPACE_WEB_DATA
  let browser, server
  const codexFixture = String.raw`#!/usr/bin/env node
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const thread='44444444-4444-4444-8444-444444444444'
const send=msg=>console.log(JSON.stringify(msg))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
const call=(name,args={})=>{
  const child=spawnSync(config('command'),config('args'),{
    input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n',
    encoding:'utf8',
  })
  return JSON.parse(JSON.parse(child.stdout).result.content[0].text)
}
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start'||method==='thread/resume')send({id,result:{thread:{id:thread}}})
  if(method==='turn/start'){
    const doc=call('read_artifact')
    if(!doc){
      call('create_document',{title:'SQLite Truth',operation_id:'create-doc',markdown:'Alpha line.\n\nBeta line.\n'})
    } else {
      call('suggest_changes',{base_version_id:doc.version,operation_id:'two-hunks',edits:[{target:'body',value:'Alpha updated.\n\nBeta updated.\n'}]})
    }
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply-'+Date.now(),delta:'Proposal staged.'}})
    send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
  }
})
`
  try {
    await mkdir(repo)
    await writeFile(join(dir, 'codex'), codexFixture, {mode:0o700})
    process.env.PATH = dir + ':' + oldPath
    process.env.REPO_WORKSPACE_WEB_DATA = join(dir, 'data')
    server = await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false},logLevel:'error'})
    await server.listen()
    const url = 'http://127.0.0.1:' + server.httpServer.address().port
    browser = await chromium.launch({channel:'chrome'})

    const firstContext = await browser.newContext()
    const firstPage = await firstContext.newPage()
    firstPage.setDefaultTimeout(30_000)
    await firstPage.goto(url)
    await chooseWorkspacePath(firstPage, repo)
    await firstPage.locator('#repo').getByText('repo', {exact:true}).waitFor()

    await firstPage.locator('#prompt').fill('Draft the doc.')
    await firstPage.getByRole('button', {name:'Send message',exact:true}).click()
    await firstPage.getByRole('heading', {name:'SQLite Truth', exact:true}).waitFor()
    await firstPage.locator('#version').getByText('Version 1', {exact:true}).waitFor()

    await firstPage.locator('#prompt').fill('Stage two hunks.')
    await firstPage.getByRole('button', {name:'Send message',exact:true}).click()
    await firstPage.locator('#stop').waitFor({state:'hidden'})
    await firstPage.locator('#document-changes').waitFor()

    // Select only the first hunk in Changes (leaving it uncommitted as a pending review selection).
    await firstPage.locator('#document-changes').click()
    await firstPage.getByRole('button', {name:'Accept', exact:true}).first().click()
    await firstPage.getByText('1 accepted for this version', {exact:true}).waitFor()
    await firstPage.getByRole('button', {name:'View document', exact:true}).click()

    // Add an unsent comment reference + unsent draft text.
    await firstPage.locator('#body').getByText('Alpha line.', {exact:true}).click()
    await firstPage.getByRole('group', {name:'Document review actions'}).getByRole('button', {name:'Comment', exact:true}).click()
    await firstPage.getByRole('textbox', {name:'Comment for the agent'}).fill('Keep alpha crisp.')
    await firstPage.getByRole('button', {name:'Save comment', exact:true}).click()
    await firstPage.locator('#prompt').fill('Unsent draft stored only in SQLite')

    assert.deepEqual(await firstPage.evaluate(()=>Object.fromEntries(Object.entries(localStorage))),
      {'workspace.theme':'manuscript','workspace.docFont':'theme','workspace.uiDensity':'comfortable','workspace.sidebarCollapsed.cache':'false'})
    await firstPage.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      const {activeSession}=await invoke('list_sessions',{sessionId:crypto.randomUUID()})
      for (let i=0;i<20;i++) {
        const draft=await invoke('read_session_draft',{sessionId:activeSession})
        if (draft?.text==='Unsent draft stored only in SQLite') return
        await new Promise(r=>setTimeout(r,25))
      }
      throw new Error('Draft did not flush to SQLite')
    })
    await firstContext.close()

    // Open a completely isolated browser context (zero localStorage / zero sessionStorage).
    const secondContext = await browser.newContext()
    const secondPage = await secondContext.newPage()
    secondPage.setDefaultTimeout(30_000)
    await secondPage.goto(url)
    await secondPage.getByRole('heading', {name:'SQLite Truth', exact:true}).waitFor()
    assert.deepEqual(await secondPage.evaluate(()=>Object.fromEntries(Object.entries(localStorage))),
      {'workspace.theme':'manuscript','workspace.docFont':'theme','workspace.uiDensity':'comfortable','workspace.sidebarCollapsed.cache':'false'})
    await secondPage.waitForFunction(()=>document.querySelector('#prompt')?.value==='Unsent draft stored only in SQLite')
    await secondPage.getByRole('button', {name:'Edit unsent comment: Keep alpha crisp.', exact:true}).waitFor()
    await secondPage.locator('#document-changes').click()
    await secondPage.getByText('1 accepted for this version', {exact:true}).waitFor()
    await secondContext.close()
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH = oldPath
    if (oldData === undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA = oldData
    await rm(dir, {recursive:true,force:true})
  }
})

test('native history previews scoped pictures and atomically attaches paged Codex and Claude transcripts', {timeout:120_000}, async () => {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'workspace-native-history-')))
  const repo=join(dir,'sample'), data=join(dir,'data'), config=join(dir,'claude-data')
  const env={PATH:process.env.PATH,REPO_WORKSPACE_WEB_DATA:process.env.REPO_WORKSPACE_WEB_DATA,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR}
  const shots=process.env.NATIVE_HISTORY_SCREENSHOTS
  const exact=(scope,name)=>scope.getByRole('button',{name,exact:true})
  const ids={
    codex:'286e118b-09f5-4f43-8a42-9b414068a690',
    claude:'74582da0-09a4-4dd9-9bcb-a388c6d4db04',
    child:'335dfbf9-46c7-4ec1-840e-b9dc5f87a30d',
  }
  let server,browser,page
  const start=async(port=0)=>{
    server=await createServer({configFile:'vite.web.config.js',server:{port,strictPort:Boolean(port),hmr:false},logLevel:'error'})
    await server.listen()
    return server.httpServer.address().port
  }
  const db=(query)=>execFileSync('sqlite3',[join(data,'workspace.sqlite'),query],{encoding:'utf8'}).trim()
  const writeLines=(file,entries)=>writeFile(file,entries.map(value=>JSON.stringify(value)).join('\n')+'\n')
  try {
    await mkdir(repo)
    for (const provider of ['codex','claude']) {
      await writeFile(join(dir,provider),await readFile(new URL('./fixtures/native-handoff.cjs',import.meta.url)),{mode:0o700})
    }
    process.env.PATH=dir+':'+env.PATH
    process.env.REPO_WORKSPACE_WEB_DATA=data
    process.env.CLAUDE_CONFIG_DIR=config
    const port=await start()
    const url='http://127.0.0.1:'+port
    browser=await chromium.launch({channel:'chrome'})
    page=await browser.newPage({viewport:{width:1320,height:850}})
    page.setDefaultTimeout(15000)
    await page.goto(url)
    const png=async(width,label)=>page.evaluate(({width,label})=>{
      const canvas=document.createElement('canvas')
      canvas.width=width
      canvas.height=180
      const context=canvas.getContext('2d')
      context.fillStyle='#f7f9ff'
      context.fillRect(0,0,width,180)
      context.fillStyle='#1b365d'
      context.font='bold 24px sans-serif'
      context.fillText(label,24,48)
      context.font='16px sans-serif'
      context.fillText('Delivery stages by weekday',24,78)
      for (const [i,h] of [22,38,28,50,44,60].entries()) context.fillRect(24+i*42,154-h,27,h)
      return canvas.toDataURL('image/png').split(',')[1]
    },{width,label})
    const mainPicture=await png(420,'Delivery overview')
    const childPicture=await png(320,'Child analysis')
    const source=join(repo,'delivery-overview.png')
    await writeFile(source,Buffer.from(mainPicture,'base64'))
    const savedDir=join(repo,'generated_images',ids.codex)
    const savedCover=join(savedDir,'cover.png')
    await mkdir(savedDir,{recursive:true})
    await writeFile(savedCover,Buffer.from(mainPicture,'base64'))
    const codex=join(dir,'codex-transcript')
    const codexTurns=[
      {id:'older',items:[{type:'userMessage',id:'start',content:[
        {type:'text',text:'Original Codex question'},
        {type:'image',url:'data:image/png;base64,'+mainPicture},
        {type:'text',text:'End of original question'},
      ]}]},
      {id:'recent',items:[
        {type:'userMessage',id:'user',content:[{type:'text',text:'Recover the delivery overview'}]},
        {type:'agentMessage',id:'answer',phase:'final_answer',text:'The **delivery overview** is ready.\n\n![Workspace overview](delivery-overview.png)\n\n![Deleted chart](not-there.png)\n\n![Cover chart]('+savedCover+')'},
        {type:'mcpToolCall',id:'mixed',server:'example',tool:'inspect_batch',status:'completed',result:{content:[
          {type:'text',text:'Report before image'},
          {type:'image',mimeType:'image/png',data:childPicture,annotations:{title:'Batch image'}},
          {type:'text',text:'Report after image'},
        ]}},
        {type:'mcpToolCall',id:'compact',server:'workspace_artifacts',tool:'preview_diagram',status:'completed',result:{content:[
          {type:'text',text:'{"content":[{"type":"image","data":"[30 chars truncated…]'},
        ]}},
        {type:'imageGeneration',id:'unavailable',status:'completed',fileId:'provider-reference-only'},
        {type:'imageGeneration',id:'cover',status:'completed',savedPath:savedCover},
        {type:'collabAgentToolCall',id:'spawn',tool:'spawnAgent',status:'completed',senderThreadId:ids.codex,receiverThreadIds:[ids.child]},
      ]},
    ]
    await writeLines(codex,codexTurns)
    await writeLines(join(dir,'codex-child-transcript'),[{id:'child-turn',items:[
      {type:'agentMessage',id:'answer',text:'The child checked the delivery stages.'},
      {type:'imageGeneration',id:'child-picture',status:'completed',result:childPicture},
    ]}])

    const bucket=join(config,'projects',repo.replace(/[^A-Za-z0-9]/g,'-'))
    const subagents=join(bucket,ids.claude,'subagents')
    await mkdir(subagents,{recursive:true})
    const claude=join(bucket,ids.claude+'.jsonl')
    const cl=[]
    const add=(kind,content,extra={})=>{
      cl.push({uuid:randomUUID(),parentUuid:cl.at(-1)?.uuid || null,type:kind,sessionId:ids.claude,cwd:repo,message:{content},...extra})
    }
    add('user','Original Claude question')
    for (let i=1;i<=240;i++) add(i%2 ? 'assistant' : 'user','History entry '+i)
    const inlineExample='Embedded chart ![inline chart](data:image/png;base64,'+'A'.repeat(75*1024)+') end.'
    add('assistant',inlineExample)
    add('assistant',[{type:'text',text:'The **delivery overview** is ready.\n\n![Workspace overview](delivery-overview.png)'},
      {type:'tool_use',id:'agent-call',name:'Agent',input:{prompt:'Check child details'}}])
    add('user',[{type:'tool_result',tool_use_id:'agent-call',content:'Child result ready'}],{toolUseResult:{agentId:'native-child'}})
    add('assistant',[{type:'image',annotations:{title:'Claude image-only reply'},source:{type:'base64',media_type:'image/png',data:mainPicture}}])
    await writeLines(claude,cl)
    await writeLines(join(subagents,'agent-native-child.jsonl'),[{
      uuid:randomUUID(),parentUuid:null,type:'assistant',agentId:'native-child',isSidechain:true,sessionId:ids.claude,cwd:repo,
      message:{content:[
        {type:'text',text:'The child checked the delivery stages.'},
        {type:'image',annotations:{title:'Claude child picture'},source:{type:'base64',media_type:'image/png',data:childPicture}},
        {type:'text',text:'After the **child chart**.'},
        {type:'text',text:inlineExample},
      ]},
    }])
    await chooseWorkspacePath(page,repo)
    const picker=page.getByRole('dialog',{name:'Open existing session',exact:true})
    const open=exact(page,'Open existing session')
    const view=async(scope,name,width)=>{
      const trigger=exact(scope,'View '+name)
      await trigger.click()
      const imageDialog=page.getByRole('dialog',{name,exact:true})
      const image=imageDialog.locator('img')
      await image.waitFor()
      assert.equal(await image.evaluate(async img=>{await img.decode();return img.naturalWidth}),width)
      return {trigger,imageDialog}
    }
    // A separate browser context receives catalog changes only from the host.
    const peer=await browser.newPage()
    const catalogUpdates=new Set()
    peer.on('websocket',socket=>socket.on('framereceived',({payload})=>{
      const {event,payload:frame}=JSON.parse(String(payload))
      if (event==='workspace-chat-update' && frame.scope==='catalog') catalogUpdates.add(frame.sessionId)
    }))
    await peer.goto(url)
    const peerSessions=peer.getByRole('navigation',{name:'Sessions'})
    await peerSessions.waitFor()
    for (const provider of ['codex','claude']) {
      await setHarness(page,provider)
      const prompt=page.getByRole('textbox',{name:'Message',exact:true})
      await prompt.fill('Keep this '+provider+' draft')
      const label=provider==='codex' ? 'Native Codex history' : 'Original Claude question'
      if(provider==='claude') await page.setViewportSize({width:390,height:844})
      const before=db('SELECT count(*) FROM session_images')
      await open.click()
      await picker.getByRole('button',{name:new RegExp(label)}).click()
      const picture=provider==='codex' ? 'Generated image' : 'Claude child picture'
      const child=picker.locator('.existing-session-message.child').filter({hasText:'The child checked the delivery stages.'})
      await child.waitFor()
      if (provider==='claude') {
        const ordered=(await child.locator('.message-body > *').allTextContents()).map(text=>text.trim())
        assert.deepEqual(ordered.slice(0,3),['The child checked the delivery stages.','Claude child picture','After the child chart.'])
        assert.match(ordered[3],/^Embedded chart .* end\.$/)
        assert.ok(!ordered[3].includes('data:image'))
        assert.equal(await child.locator('strong').getByText('child chart',{exact:true}).count(),1)
      } else {
        assert.equal(await child.getByRole('button',{name:'View Generated image',exact:true}).count(),1)
        const answer=picker.locator('.existing-session-message.assistant:not(.child)').filter({hasText:'The delivery overview is ready.'})
        assert.equal(await answer.getByRole('button',{name:'View Cover chart',exact:true}).count(),1)
        assert.equal(await picker.locator('.existing-session-message.assistant:not(.child)').getByRole('button',{name:'View Generated image',exact:true}).count(),0)
      }
      const {trigger,imageDialog}=await view(picker.locator('.existing-session-message.child'),picture,320)
      const bounds=await imageDialog.boundingBox()
      assert.ok(bounds.x>=0 && bounds.x+bounds.width<=page.viewportSize().width+1)
      if (shots) await page.screenshot({path:join(shots,provider+'-preview.png')})
      await page.keyboard.press('Escape')
      await imageDialog.waitFor({state:'hidden'})
      await page.waitForFunction(el=>el===document.activeElement,await trigger.elementHandle())
      if (provider==='codex') {
        const mixed=picker.locator('.existing-session-message.activity').filter({hasText:'inspect_batch'})
        assert.deepEqual((await mixed.locator('.message-body > *').allTextContents()).map(text=>text.trim()),['Report before image','Batch image','Report after image'])
        await picker.getByText('The provider truncated this image result.',{exact:true}).waitFor()
        await picker.getByText('The provider did not supply bytes for this image reference.',{exact:true}).waitFor()
        await exact(picker,'View Deleted chart').click()
        const missing=page.getByRole('dialog',{name:'Deleted chart',exact:true})
        await missing.getByText('Image content is unavailable.',{exact:true}).waitFor()
        await page.keyboard.press('Escape')
        await missing.waitFor({state:'hidden'})
      }
      await exact(picker,'Saved sessions').click()
      assert.equal(await picker.locator('.chat-image-viewer').count(),0)
      await page.keyboard.press('Escape')
      await picker.waitFor({state:'hidden'})
      assert.equal(await prompt.inputValue(),'Keep this '+provider+' draft')
      assert.equal(db('SELECT count(*) FROM session_images'),before)
      assert.equal(db("SELECT count(*) FROM chat_records WHERE json_extract(data,'$.external')"),provider==='codex' ? '0' : '1')

      await open.click()
      await picker.getByRole('button',{name:new RegExp(label)}).click()
      const first=picker.locator('.existing-session-message').first()
      const anchor=await first.elementHandle()
      const older=exact(picker,'Load earlier messages')
      await older.waitFor()
      await first.scrollIntoViewIfNeeded()
      const viewBefore=await anchor.evaluate(el=>el.getBoundingClientRect().top)
      assert.ok(viewBefore>=0 && viewBefore<page.viewportSize().height)
      await older.click()
      const oldest=picker.locator('#external-session-messages .message-body').getByText(provider==='codex' ? 'Original Codex question' : 'Original Claude question',{exact:true})
      if (provider==='claude') {
        for (let i=0;i<9;i++) {
          await page.waitForFunction(()=>!document.getElementById('older-external-messages').disabled)
          await older.click()
        }
      }
      await oldest.waitFor()
      const viewAfter=await anchor.evaluate(el=>el.getBoundingClientRect().top)
      assert.ok(Math.abs(viewAfter-viewBefore)<4,provider+' reading position moved from '+viewBefore+' to '+viewAfter)
      if (provider==='codex') {
        const original=picker.locator('.existing-session-message.user').filter({hasText:'Original Codex question'})
        assert.deepEqual((await original.locator('.message-body > *').allTextContents()).map(text=>text.trim()),
          ['Original Codex question','Attached image','End of original question'])
        const changed=structuredClone(codexTurns)
        changed[1].items[2].result.content[1].data=mainPicture
        await writeLines(codex,changed)
        await exact(picker,'Continue session').click()
        await picker.getByRole('status').getByText(/session history changed/i).waitFor()
        assert.equal(db('SELECT count(*) FROM session_images'),before)
        assert.equal(db("SELECT count(*) FROM chat_records WHERE json_extract(data,'$.external')"),'0')
        await writeLines(codex,codexTurns)
      }
      await exact(picker,'Continue session').click()
      await picker.waitFor({state:'hidden'})
      await page.locator('#messages').getByText(provider==='codex' ? 'Original Codex question' : 'Original Claude question',{exact:true}).waitFor()
      await exact(peerSessions,label).waitFor()
      const attachedId=await page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
      assert.ok(catalogUpdates.has(attachedId),'The host published the newly attached session to the other browser.')
      assert.ok(Number(db('SELECT count(*) FROM session_images'))>Number(before))
      assert.equal(db("SELECT count(*) FROM chat_records WHERE instr(data,'data:image')>0"),'0')
      assert.equal(db("SELECT count(*) FROM chat_items WHERE instr(data,'data:image')>0"),'0')
      const workspaceImage=await view(page.locator('#messages'),'Workspace overview',420)
      await page.keyboard.press('Escape')
      await workspaceImage.imageDialog.waitFor({state:'hidden'})
      if (provider==='codex') {
        assert.equal(await page.locator('#messages').getByRole('button',{name:'View Generated image',exact:true}).count(),0)
        const original=page.locator('#messages .message-body').filter({hasText:'Original Codex question'})
        assert.deepEqual((await original.locator(':scope > *').allTextContents()).map(text=>text.trim()),
          ['Original Codex question','Attached image','End of original question'])
        await page.getByRole('button',{name:'New agent session',exact:true}).click()
        await chooseWorkspacePath(page,repo)
      } else {
        await page.getByRole('button',{name:/Subagents, 1 total/}).click()
        const dialog=page.locator('.subagent-dialog')
        await dialog.locator('.subagent-row').click()
        const message=dialog.locator('.assistant .message-body').filter({hasText:'The child checked the delivery stages.'})
        assert.deepEqual((await message.locator(':scope > *').allTextContents()).slice(0,3).map(text=>text.trim()),
          ['The child checked the delivery stages.','Claude child picture','After the child chart.'])
        const childImage=await view(message,'Claude child picture',320)
        await page.keyboard.press('Escape')
        await childImage.imageDialog.waitFor({state:'hidden'})
        await page.keyboard.press('Escape')
        await dialog.waitFor({state:'hidden'})
      }
    }
    await peer.close()
    await rename(source,source+'.moved')
    await rename(claude,claude+'.moved')
    await rename(codex,codex+'.moved')
    await server.close()
    await start(port)
    await page.reload()
    const saved=await view(page.locator('#messages'),'Workspace overview',420)
    await page.keyboard.press('Escape')
    await saved.imageDialog.waitFor({state:'hidden'})
    const imageOnly=await view(page.locator('#messages'),'Claude image-only reply',420)
    await page.keyboard.press('Escape')
    await imageOnly.imageDialog.waitFor({state:'hidden'})
  } catch(error) {
    if (shots && page) await page.screenshot({path:join(shots,'native-history-failure.png')})
    throw error
  } finally {
    await browser?.close()
    await server?.close()
    for (const [key,value] of Object.entries(env)) {
      if(value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    await rm(dir,{recursive:true,force:true})
  }
})

test('terminal handoff keeps the saved provider conversation, document and draft across clients', {timeout:90_000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'workspace-handoff-'))
  const repo=join(await realpath(dir),"Delivery team's repository")
  const screenshots=process.env.REPO_WORKSPACE_HANDOFF_SCREENSHOTS
  const env={PATH:process.env.PATH,REPO_WORKSPACE_WEB_DATA:process.env.REPO_WORKSPACE_WEB_DATA,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR}
  const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
  let browser,server,child,page
  try {
    await mkdir(repo)
    await writeFile(join(repo,'delivery.js'),'export const maxRetries = 3\n')
    execFileSync('git',['init','--quiet',repo])
    const fixture=await readFile(new URL('./fixtures/native-handoff.cjs',import.meta.url))
    for (const provider of ['codex','claude']) await writeFile(join(dir,provider),fixture,{mode:0o700})
    process.env.PATH=dir+':'+env.PATH
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,"workspace's saved chats")
    process.env.CLAUDE_CONFIG_DIR=join(dir,'claude-config')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5296,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const context=await browser.newContext({viewport:{width:1320,height:820}})
    const url='http://127.0.0.1:'+server.httpServer.address().port
    await context.grantPermissions(['clipboard-read','clipboard-write'])
    page=await context.newPage()
    await page.goto(url)
    const dialog=page.locator('#native-handoff')
    const prompt=page.getByRole('textbox',{name:'Message'})
    const prepare=button(dialog,'Prepare command')
    const status=dialog.getByRole('status')
    const mark=(provider,name)=>join(dir,provider+'-'+name)
    const launch=async command=>{
      child=spawn('/bin/sh',['-c','exec '+command],{stdio:['ignore','ignore','pipe']})
      let stderr=''
      child.stderr.on('data',data=>{stderr+=data})
      return {exited:once(child,'exit'),stderr:()=>stderr}
    }
    const providers={
      codex:'286e118b-09f5-4f43-8a42-9b414068a690',
      claude:'74582da0-09a4-4dd9-9bcb-a388c6d4db04',
    }
    for (const [provider,id] of Object.entries(providers)) {
      await chooseWorkspacePath(page,repo)
      await setHarness(page,provider)
      await prompt.fill('Create a delivery design.')
      await prompt.press('Enter')
      await page.getByText('Proposed the delivery design.',{exact:true}).waitFor({state:'attached'})
      await page.locator('#artifact-title').waitFor()
      await showComposerTools(page)
      const trigger=button(page,'Continue in terminal')
      if (provider==='codex') {
        await page.getByText('Waiting for your input',{exact:true}).waitFor()
        await trigger.click()
        await prepare.click()
        await status.getByText(/This chat is in use/).waitFor()
        await page.keyboard.press('Escape')
        await button(page,'Decline').click()
      }
      await page.getByText('Response complete',{exact:true}).waitFor()
      if (provider==='codex') {
        const existing=page.getByRole('dialog',{name:'Open existing session',exact:true})
        await button(page,'Open existing session').click()
        await existing.getByRole('button',{name:/Native Codex history/}).click()
        await existing.getByText('Proposed the delivery design.',{exact:true}).waitFor()
        await button(existing,'Continue session').click()
        await existing.waitFor({state:'hidden'})
        assert.equal(await page.locator('#messages').getByText('Proposed the delivery design.',{exact:true}).count(),1)
      }

      await prompt.fill('Draft for '+provider+' with reference ')
      await page.locator('#body').getByText('Retry from the delivery queue.').click()
      await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Add to chat',exact:true}).click()
      const draft=await prompt.inputValue()
      assert.match(draft,/\[@1\]/)

      await trigger.press('Enter')
      await dialog.getByText(id,{exact:true}).waitFor()
      await button(dialog,'Save to repository').click()
      const save=page.getByRole('dialog',{name:'Save to repository'})
      const relative="docs/Owner's "+provider+".md"
      await save.getByLabel('New Markdown path').fill(relative)
      await button(save,'Save Markdown').click()
      await save.getByText('Saved version 1 to '+relative+'.',{exact:true}).waitFor()
      await button(save,'Close repository save').press('Enter')
      await dialog.getByText(relative,{exact:true}).waitFor()
      await button(dialog,'Copy path').click()
      await status.getByText('Path copied.',{exact:true}).waitFor()
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),relative)
      assert.match(await readFile(join(repo,relative),'utf8'),/Retry from the delivery queue/)

      if (provider==='codex') {
        await writeFile(mark(provider,'wrong-folder'),'yes')
        await prepare.click()
        await status.getByText(/unavailable in the selected project folder/).waitFor()
        await rm(mark(provider,'wrong-folder'))
        await writeFile(mark(provider,'provider-active'),'yes')
        await prepare.click()
        await status.getByText(/in use in Codex/).waitFor()
        await rm(mark(provider,'provider-active'))
        if(screenshots) await page.screenshot({path:join(screenshots,'01-handoff-ready.png')})
      } else {
        await page.keyboard.press('Escape')
        await button(page,'Close document').click()
        await page.setViewportSize({width:390,height:844})
        await trigger.press('Enter')
        await dialog.getByText(relative,{exact:true}).waitFor()
      }

      await prepare.click()
      const copy=button(dialog,'Copy command')
      await copy.waitFor()
      await copy.press('Enter')
      await status.getByText('Command copied.',{exact:true}).waitFor()
      const command=await page.evaluate(()=>navigator.clipboard.readText())
      assert.equal(command,await dialog.locator('pre').textContent())
      assert.match(command,/--resume-native/)
      assert.match(command,/saved chats/)
      if(screenshots) await page.screenshot({path:join(screenshots,(`02-${provider}-command.png`))})
      const bounds=await dialog.boundingBox()
      assert.ok(bounds.x>=0 && bounds.x+bounds.width<=page.viewportSize().width)

      const {exited,stderr}=await launch(command)
      await Promise.race([
        (async()=>{
          for (let attempt=0;attempt<160;attempt++) {
            try { await readFile(mark(provider,'terminal'));break } catch (error) {
              if (error.code!=='ENOENT') throw error
              if (attempt===159) assert.fail('Terminal fixture did not start.')
              await new Promise(resolve=>setTimeout(resolve,50))
            }
          }
        })(),
        exited.then(()=>assert.fail(stderr() || 'Terminal exited before starting.')),
      ])
      await button(dialog,'Return to chat').click()
      await status.getByText(/close its terminal/).waitFor()
      assert.equal(await button(dialog,'End handoff').isVisible(),false)
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      await page.waitForFunction(()=>document.activeElement?.id==='open-native-handoff')

      const second=await browser.newPage({viewport:{width:1320,height:820}})
      await second.goto(url)
      await second.getByText('Terminal handoff active',{exact:true}).waitFor()
      assert.equal(await button(second,'Send message').isEnabled(),false)
      assert.equal(await second.getByRole('textbox',{name:'Message'}).inputValue(),draft)
      await page.reload()
      await page.getByText('Terminal handoff active',{exact:true}).waitFor()
      assert.equal(await prompt.inputValue(),draft)
      await writeFile(mark(provider,'exit'),'exit')
      assert.deepEqual(await exited,[0,null],stderr())
      child=null

      await button(page,'Return to chat').click()
      await dialog.getByText(id,{exact:true}).waitFor()
      if (provider==='codex') {
        await writeFile(mark(provider,'active-writer'),'yes')
        await button(dialog,'Return to chat').click()
        await status.getByText(/in use in Codex/).waitFor()
        await rm(mark(provider,'active-writer'))
      }
      await button(dialog,'Return to chat').click()
      await showTranscript(page)
      await showTranscript(second)
      await page.getByText('Read the repository design in '+provider+' terminal.',{exact:true}).waitFor()
      await second.getByText('Read the repository design in '+provider+' terminal.',{exact:true}).waitFor()
      await second.close()
      const caption=provider==='codex' ? 'Generated image' : 'Terminal picture'
      const returned=page.locator('#messages').getByRole('button',{name:'View '+caption,exact:true})
      await returned.click()
      const viewer=page.getByRole('dialog',{name:caption,exact:true})
      assert.equal(await viewer.locator('img').evaluate(async image=>{await image.decode();return image.naturalWidth}),1)
      await page.keyboard.press('Escape')
      await viewer.waitFor({state:'hidden'})
      assert.equal(await page.locator('#messages').getByText('Proposed the delivery design.',{exact:true}).count(),1)
      assert.equal(await prompt.inputValue(),draft)
      assert.match(await page.locator('#chat-references').innerText(),/Retry from the delivery queue/)
      const stale=await launch(command)
      assert.deepEqual(await stale.exited,[1,null])
      assert.match(stale.stderr(),/This handoff ended/)
      child=null

      if (provider==='claude') await page.setViewportSize({width:1320,height:820})
      await showComposerTools(page)
      await trigger.click()
      await prepare.click()
      await copy.waitFor()
      // Returning an unused command revokes it and preserves both the chat and its draft.
      await button(dialog,'Return to chat').click()
      await dialog.waitFor({state:'hidden'})
      assert.equal(await prompt.inputValue(),draft)
      assert.equal(await returned.count(),1)
      await prompt.press('Enter')
      await page.getByText('Resumed the workspace conversation.',{exact:true}).waitFor()
      await page.getByText('Response complete',{exact:true}).waitFor()
      const audit=(await readFile(mark(provider,'audit'),'utf8')).trim().split('\n').map(JSON.parse)
      assert.deepEqual(audit.filter(entry=>entry.mode==='terminal'),[
        {mode:'terminal',args:provider==='codex' ? ['resume','--no-daemon','--',id] : ['--resume',id],cwd:repo},
      ])
      assert.deepEqual(audit.filter(entry=>entry.mode==='workspace'),[
        {mode:'workspace',resume:null,cwd:repo},{mode:'workspace',resume:id,cwd:repo},
      ])
      if (provider==='codex') {
        assert.deepEqual(audit.filter(entry=>entry.mode==='approval'),[{mode:'approval',decision:'decline'}])
        await trigger.click()
        await prepare.click()
        await copy.waitFor()
        await writeFile(mark(provider,'missing'),'yes')
        await button(dialog,'Return to chat').click()
        await status.getByText(/Could not verify the original Codex conversation/).waitFor()
        await button(dialog,'End handoff').click()
        await dialog.waitFor({state:'hidden'})
        await page.getByText('Terminal handoff ended. The saved conversation ID is unchanged.',{exact:true}).waitFor()
        await rm(mark(provider,'missing'))
        await showSessions(page)
        await button(page,'New agent session').click()
      }
    }
  } catch(error) {
    if(screenshots && page) await page.screenshot({path:join(screenshots,'failure.png')})
    throw error
  } finally {
    if (child) {
      for (const provider of ['codex','claude']) await writeFile(join(dir,provider+'-exit'),'exit').catch(()=>{})
      if (child.exitCode===null) await once(child,'exit')
    }
    await browser?.close()
    await server?.close()
    for (const [key,value] of Object.entries(env)) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    await rm(dir,{recursive:true,force:true})
  }
})

test('Changes commits adjacent agent prose proposed before or after a direct node move', {timeout:120_000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-diagram-prose-'))
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const shots=process.env.DIAGRAM_PROSE_SCREENSHOT_DIR
  let server,browser,page
  try {
    const fixture=await readFile(new URL('./fixtures/diagram-adjacent-prose.cjs',import.meta.url))
    await writeFile(join(dir,'codex'),fixture,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    page=await browser.newPage({viewport:{width:1280,height:840}})
    page.setDefaultTimeout(15_000)
    const errors=[]
    page.on('pageerror',error=>errors.push(error.message))
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
    const send=async(prompt,reply)=>{
      await page.getByRole('textbox',{name:'Message',exact:true}).fill(prompt)
      await button(page,'Send message').click()
      await page.getByText(reply,{exact:true}).waitFor({state:'attached'})
      await page.locator('#stop').waitFor({state:'hidden'})
    }
    const queue=page.getByRole('region',{name:'Review changes'})
    const editor=page.getByRole('dialog',{name:'Edit diagram · Delivery path'})
    const commit=version=>page.locator('#version').getByText('Version '+version,{exact:true}).waitFor()
    const figure=page.locator('#body [data-diagram-id="rollout"]')
    const router=figure.locator('[data-diagram-element="router"] [data-diagram-anchor]')
    const coordinate=()=>router.evaluate(el=>{
      const {x,y,width,height}=el.getBBox()
      return [x+width/2,y+height/2]
    })
    for (const [index,proseFirst,ending] of [[0,false,'without trailing newline'],[1,true,'without trailing newline'],[2,true,'with trailing newline']]) {
      if (index) {
        await showSessions(page)
        await button(page,'New agent session').click()
      }
      const repo=join(dir,'rollout-'+index)
      await mkdir(repo)
      await chooseWorkspacePath(page,repo)
      await send('Draft the rollout document '+ending+'.','Staged the rollout document.')
      await commit(1)
      const initial=await coordinate()
      await router.click()
      const actions=page.getByRole('group',{name:'Document review actions'})
      await button(actions,'Comment').click()
      await page.getByRole('textbox',{name:'Comment for the agent'}).fill('Track this rollout node.')
      await button(page,'Save comment').click()
      const marker=button(page,'Read addressed comment on Router')
      const commentId=await page.locator('.document-feedback-badge').getAttribute('data-reference-id')
      const prose=()=>send('Add the rollout validation section '+ending+'.','Staged the adjacent validation section.')
      if (proseFirst) await prose()

      await router.scrollIntoViewIfNeeded()
      const box=await router.boundingBox()
      const x=box.x+box.width/2, y=box.y+box.height/2
      await page.mouse.move(x,y)
      await page.mouse.down()
      await page.mouse.move(x+47,y+32,{steps:5})
      const moved=await coordinate()
      assert.notDeepEqual(moved,initial)
      await page.mouse.up()
      await button(editor,'Commit version').click()
      await commit(2)
      assert.deepEqual(await coordinate(),moved)
      if (!proseFirst) await prose()

      await button(page,'Changes').click()
      await queue.getByText('Rollout validation',{exact:true}).waitFor()
      const cards=queue.getByRole('article')
      assert.equal(await cards.count(),1)
      assert.equal(await queue.getByText('Overlaps another suggestion.',{exact:false}).count(),0)
      await button(cards,'Accept').click()
      if (shots && index===0) await page.screenshot({path:join(shots,'01-adjacent-edits-accepted.png')})
      await button(queue,'Commit version').click()
      await commit(3)
      await page.locator('#body').getByRole('heading',{name:'Rollout validation',exact:true}).waitFor()
      assert.deepEqual(await coordinate(),moved)
      await figure.locator('[data-diagram-element="deliver"]').waitFor()
      assert.equal(await page.locator('#body').getByText('Keep this introduction unchanged.').count(),1)
      assert.ok(commentId)
      assert.equal(await marker.getAttribute('data-reference-id'),commentId)
      await marker.click()
      const thread=page.getByRole('dialog',{name:'Comment thread',exact:true})
      await thread.getByText('Track this rollout node.').waitFor()
      await thread.getByText('The router stays the rollout reference.').waitFor()
      await page.keyboard.press('Escape')
      if (shots && index===0) await page.screenshot({path:join(shots,'02-adjacent-edits-committed.png')})
      await send('Verify the committed rollout source.','Verified the exact committed rollout source and diagram IDs.')
    }
    assert.deepEqual(errors,[])
  } catch (error) {
    if (page && shots) {
      await page.screenshot({path:join(shots,'fixture-failure.png')}).catch(()=>{})
    }
    throw error
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('chat push streams before SQLite checkpoints, isolates subscriptions, and recovers across reconnects', {timeout:90_000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-chat-stream-'))
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const repo=join(dir,'streaming-repo'), thread='54c0e3ee-3eb3-470e-b33d-1e247679fa62'
  const otherSession='c0000000-0000-4000-8000-000000000001'
  const outputPattern=/\[(\d+):(\d+)\]/g
  let browser, server
  async function start(port) {
    server=await createServer({configFile:'vite.web.config.js',server:{port,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    return server.httpServer.address().port
  }
  try {
    await mkdir(repo)
    await writeFile(join(dir,'codex'),`#!/usr/bin/env node
const {existsSync,appendFileSync,writeFileSync}=require('node:fs')
const {createInterface}=require('node:readline')
const thread=${JSON.stringify(thread)}
const dir=${JSON.stringify(dir)}
const send=message=>process.stdout.write(JSON.stringify(message)+'\\n')
const delta=(delta,itemId='reply')=>send({method:'item/agentMessage/delta',params:{threadId:thread,itemId,delta}})
createInterface({input:process.stdin}).on('close',()=>process.exit()).on('line',line=>{
  const {id,method}=JSON.parse(line)
  if(method==='initialize') send({id,result:{}})
  if(method==='skills/list') send({id,result:{data:[]}})
  if(method==='thread/start'||method==='thread/resume') send({id,result:{thread:{id:thread}}})
  if(method!=='turn/start') return
  appendFileSync(dir+'/submissions','submitted\\n')
  writeFileSync(dir+'/host-pid',String(process.ppid))
  send({id,result:{turn:{id:'turn'}}})
  delta('Live partial. ')
  let i=0
  const timer=setInterval(()=>{
    if(i<36){
      if(i>=18&&!existsSync(dir+'/continue')) return
      delta('['+i+':'+Date.now()+']')
      i++
    }else if(existsSync(dir+'/overflow')){
      clearInterval(timer)
      delta('Large frame '+ 'x'.repeat(288*1024),'large')
    }
  },11)
})
`,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    const port=await start(5298)
    const url='http://127.0.0.1:'+port
    browser=await chromium.launch({channel:'chrome'})
    async function openPage(preferred) {
      const context=await browser.newContext()
      const page=await context.newPage()
      page.setDefaultTimeout(20_000)
      await page.addInitScript(sessionId=>{
        if (sessionId) sessionStorage.setItem('workspace.activeSession',sessionId)
        window.chatFixtureSnapshots=0
        window.WebSocket=class extends window.WebSocket {
          constructor(url,protocols) {
            super(url,protocols)
            if (new URL(url).pathname==='/api/workspace') window.chatFixtureSocket=this
          }
          send(data) {
            const message=JSON.parse(data)
            if (message.request?.command==='turn_submit') window.chatFixtureSubmission=message
            if (message.request?.command==='turn_snapshot') window.chatFixtureSnapshots++
            super.send(data)
          }
        }
      },preferred)
      await page.goto(url)
      return page
    }
    const first=await openPage()
    await chooseWorkspacePath(first,repo)
    const sessionId=await first.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
    assert.ok(sessionId)
    await first.evaluate(async id=>{
      const {invoke}=await import('/src/transport.js')
      await invoke('upsert_session',{sessionId:id,session:{title:'Isolated session',harness:'codex'}})
    },otherSession)
    const [peer,isolated]=await Promise.all([openPage(sessionId),openPage(otherSession)])
    await isolated.locator('#session-title').getByText('Isolated session',{exact:true}).waitFor()
    async function subscribe(page,id) {
      await page.evaluate(async id=>{
        const transport=await import('/src/transport.js')
        window.chatFixtureTransport=transport
        window.chatFixtureFrames=[]
        await transport.subscribeChatUpdates(frame=>window.chatFixtureFrames.push({frame,at:Date.now()}))
        await transport.subscribeChatSession(id)
      },id)
      await page.waitForFunction(()=>window.chatFixtureTransport.getChatStreamState().healthy)
    }
    await Promise.all([subscribe(first,sessionId),subscribe(peer,sessionId),subscribe(isolated,otherSession)])
    const read=page=>page.evaluate(async sessionId=>{
      const {invoke}=await import('/src/transport.js')
      return invoke('turn_snapshot',{sessionId})
    },sessionId)

    await peer.locator('#repo').filter({hasText:'streaming-repo'}).waitFor()
    const pollCounts=await Promise.all([first,peer].map(page=>page.evaluate(()=>window.chatFixtureSnapshots)))
    const message=first.getByRole('textbox',{name:'Message',exact:true})
    await message.fill('Exercise the chat stream')
    await message.press('Enter')
    for (const page of [first,peer]) {
      await page.waitForFunction(()=>window.chatFixtureFrames.some(({frame})=>
        frame.kind==='delta'&&frame.ops.some(op=>op.item?.text?.includes('Live partial.'))))
    }
    for (const page of [first,peer]) await page.locator('#messages .assistant').getByText(/Live partial\./).waitFor()
    // The fixture is still holding the turn open. Give both fallback timers a chance to run.
    await first.waitForTimeout(1300)
    assert.deepEqual(await Promise.all([first,peer].map(page=>page.evaluate(()=>window.chatFixtureSnapshots))),pollCounts)
    assert.equal((await read(peer)).turn.state,'running')
    const screenshot=process.env.CHAT_STREAM_SCREENSHOT
    if (screenshot) await first.screenshot({path:screenshot})
    assert.ok(await isolated.evaluate(sessionId=>window.chatFixtureFrames.some(({frame})=>
      frame.sessionId===sessionId&&frame.kind==='invalidate'&&frame.scope==='catalog'),sessionId))
    assert.deepEqual(await isolated.evaluate(()=>window.chatFixtureFrames
      .filter(({frame})=>frame.kind!=='invalidate'||frame.scope!=='catalog')),[])

    for (const page of [first,peer]) {
      await page.waitForFunction(()=>window.chatFixtureFrames.some(({frame})=>
        frame.kind==='delta'&&frame.ops.some(op=>op.text?.includes('[17:'))))
    }
    const before=await read(peer)
    assert.equal(before.streamCursor.runId,before.turn.runId)
    const generation=await peer.evaluate(async()=>{
      const transport=await import('/src/transport.js')
      const {generation}=transport.getChatStreamState()
      window.chatFixtureSocket.close()
      return generation
    })
    await writeFile(join(dir,'continue'),'go')
    await peer.waitForFunction(old=>{
      const state=window.chatFixtureTransport.getChatStreamState()
      return state.healthy&&state.generation>old
    },generation)
    await first.waitForFunction(()=>window.chatFixtureFrames.some(({frame})=>
      frame.kind==='delta'&&frame.ops.some(op=>op.text?.includes('[35:'))))
    await peer.locator('#messages .assistant').getByText(/\[35:/).waitFor()
    const replay=await peer.evaluate(async ({sessionId,before})=>{
      const {replayChatUpdates}=await import('/src/transport.js')
      return replayChatUpdates(sessionId,before.streamCursor,before.revision)
    },{sessionId,before})
    assert.equal(replay.hostEpoch,before.streamCursor.hostEpoch)
    assert.ok(replay.frames.some(frame=>frame.kind==='delta'),JSON.stringify({cursor:before.streamCursor,replay}))
    for (let i=0;i<replay.frames.length;i++) {
      assert.equal(replay.frames[i].seq,before.streamCursor.throughSeq+i+1)
    }
    for (const page of [first,peer]) {
      const captured=await page.evaluate(()=>window.chatFixtureFrames)
      const samples=captured.flatMap(({at,frame})=>frame.kind==='delta'
        ?frame.ops.flatMap(op=>Array.from((op.text??op.item?.text??'').matchAll(/\[(\d+):(\d+)\]/g),match=>at-Number(match[2])))
        :[]).sort((a,b)=>a-b)
      assert.ok(samples.length>=18)
      const p95=samples[Math.ceil(samples.length*.95)-1]
      t.diagnostic(`provider fixture to browser p95: ${p95} ms (${samples.length} samples)`)
      const limit=process.env.CI ? 250 : 100
      assert.ok(p95<limit,`expected provider-to-browser p95 (${p95} ms) < ${limit} ms`)
    }
    assert.match((await read(first)).chat.items.find(item=>item.id.endsWith(':reply')).text,outputPattern)

    const submit=await first.evaluate(()=>window.chatFixtureSubmission)
    const queuedId='d0000000-0000-4000-8000-000000000001'
    const nextId='d0000000-0000-4000-8000-000000000002'
    const draftVersion='fixture-followup-draft'
    const queueItem=(id,text,version)=>first.evaluate(async ({sessionId,request,id,text,version,runId})=>{
      const {invoke}=window.chatFixtureTransport
      await invoke('save_session_draft',{sessionId,text,textId:id,references:[],version})
      await invoke('queue_followup',{sessionId,afterRun:runId,draftVersion:version,submission:{
        ...request.args,runId:id,prompt:text,userItem:{id,kind:'user',text},
      }})
    },{...submit,id,text,version,runId:before.turn.runId})
    const queue=peer.getByRole('region',{name:'Queue tray'})
    const queueRows=queue.getByRole('listitem')
    const expectQueue=async ids=>{
      await peer.waitForFunction(ids=>{
        const latest=window.chatFixtureFrames.findLast(({frame})=>frame.scope==='followup')?.frame
        return latest?.queue?.map(item=>item.id).join(',')===ids.join(',') &&
          (latest?.followup?.id ?? null)===(ids[0] ?? null)
      },ids)
      await peer.waitForFunction(ids=>Array.from(document.querySelectorAll('#queue-items > [data-id]'),
        row=>row.dataset.id).join(',')===ids.join(','),ids)
    }
    await queueItem(queuedId,'Queued fixture follow-up',draftVersion)
    await queueItem(nextId,'Second fixture follow-up','fixture-next-draft')
    await expectQueue([queuedId,nextId])
    await queueRows.first().getByText('Queued fixture follow-up',{exact:true}).waitFor()
    await queueRows.last().getByText('Second fixture follow-up',{exact:true}).waitFor()
    const draftFrame=await peer.evaluate(version=>window.chatFixtureFrames.find(({frame})=>
      frame.scope==='draft'&&frame.draftVersion===version)?.frame,draftVersion)
    assert.deepEqual(Object.keys(draftFrame).sort(),
      ['draftVersion','durableRevision','hostEpoch','kind','runId','scope','seq','sessionId','v'])
    await first.evaluate(({sessionId,nextId,queuedId})=>window.chatFixtureTransport.invoke('reorder_followup',
      {sessionId,id:nextId,beforeId:queuedId}),{sessionId,nextId,queuedId})
    await expectQueue([nextId,queuedId])
    await first.evaluate(({sessionId,nextId})=>
      window.chatFixtureTransport.invoke('restore_followup',{sessionId,id:nextId}),{sessionId,nextId})
    await expectQueue([queuedId])
    await first.evaluate(sessionId=>window.chatFixtureTransport.invoke('clear_queue',{sessionId}),sessionId)
    await expectQueue([])
    await queue.waitFor({state:'hidden'})

    await writeFile(join(dir,'overflow'),'go')
    // The peer must have automatically restored its subscription to receive this.
    for (const page of [first,peer]) {
      await page.waitForFunction(()=>window.chatFixtureFrames.some(({frame})=>
        frame.kind==='invalidate'&&frame.scope==='snapshot'))
    }
    // A large delta triggers a snapshot notice before its SQLite write.
    // Wait for the checkpoint covering that exact delta before reading it.
    await peer.waitForFunction(()=>{
      const frames=window.chatFixtureFrames
      const notice=frames.find(({frame})=>frame.kind==='invalidate'&&frame.scope==='snapshot').frame
      return frames.some(({frame})=>frame.kind==='checkpoint'&&frame.runId===notice.runId&&
        frame.throughSeq>=notice.seq)
    })
    const hasLargeFrame=snapshot=>snapshot.chat.items.some(item=>item.text?.startsWith('Large frame ')&&item.text.length>288*1024)
    assert.ok(hasLargeFrame(await read(peer)),'The checkpoint did not persist the overflowed frame.')
    assert.ok(await isolated.evaluate(()=>window.chatFixtureFrames.every(({frame})=>frame.scope==='catalog')))

    const hostPid=Number(await readFile(join(dir,'host-pid'),'utf8'))
    assert.ok(hostPid>1&&hostPid!==process.pid)
    process.kill(hostPid,'SIGKILL')
    await peer.waitForFunction(oldEpoch=>{
      const state=window.chatFixtureTransport.getChatStreamState()
      return state.healthy&&state.hostEpoch!==oldEpoch
    },replay.hostEpoch)
    const recovered=await read(peer)
    assert.equal(recovered.streamCursor,undefined)
    assert.equal(recovered.turn.state,'interrupted')
    assert.equal(recovered.turn.runId,before.turn.runId)
    assert.ok(recovered.chat.items.some(item=>item.text?.startsWith('Live partial.')))
    assert.ok(hasLargeFrame(recovered),'The overflowed frame was lost after restart.')
    const duplicate=await peer.evaluate(async ({sessionId,request})=>{
      const {invoke}=await import('/src/transport.js')
      return invoke(request.command,{sessionId,...request.args})
    },submit)
    assert.equal(duplicate.turn.state,'interrupted')
    assert.equal(await readFile(join(dir,'submissions'),'utf8'),'submitted\n')
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('command output streams into an expanded tool row and reconciles on completion', {timeout:90_000}, async ()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-command-output-'))
  const repo=join(dir,'streaming-repo')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server
  try {
    await mkdir(repo)
    const fixture=String.raw`#!/usr/bin/env node
const {existsSync}=require('node:fs')
const {createInterface}=require('node:readline')
const threadId='54c0e3ee-3eb3-470e-b33d-1e247679fa62', turnId='turn'
const dir=__FIXTURE_DIRECTORY__
const send=message=>process.stdout.write(JSON.stringify(message)+'\n')
const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
const shell=(method,status,aggregatedOutput)=>event(method,{item:{
  id:'shell',type:'commandExecution',command:'npm run build',status,aggregatedOutput
}})
const delta=text=>event('item/commandExecution/outputDelta',{itemId:'shell',delta:text})
const summary=(method,delta)=>event(method,{itemId:'reason',summaryIndex:0,delta})
createInterface({input:process.stdin}).on('close',()=>process.exit()).on('line',line=>{
  const {id,method}=JSON.parse(line)
  if(method==='initialize') send({id,result:{}})
  if(method==='skills/list') send({id,result:{data:[]}})
  if(method==='thread/start') send({id,result:{thread:{id:threadId}}})
  if(method!=='turn/start') return
  send({id,result:{turn:{id:turnId}}})
  shell('item/started','inProgress',null)
  delta('Starting build\n'+'x'.repeat(240)+'\n')
  const progress=setInterval(()=>{
    if (!existsSync(dir+'/progress')) return
    clearInterval(progress)
    delta('Compiled workspace\n')
    delta('Bundling renderers…\n')
    summary('item/reasoning/summaryTextDelta','Checking the ')
    summary('item/reasoning/summaryTextDelta','generated assets.')
    summary('item/reasoning/textDelta','PRIVATE THINKING')
    const complete=setInterval(()=>{
      if (!existsSync(dir+'/finish')) return
      clearInterval(complete)
      shell('item/completed','completed','Build complete.\n')
      delta('STALE OUTPUT')
      event('turn/completed',{turn:{id:turnId,status:'completed'}})
    },20)
  },20)
})
`
    await writeFile(join(dir,'codex'),fixture.replace('__FIXTURE_DIRECTORY__',()=>JSON.stringify(dir)),{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5194,strictPort:true,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:840}})
    const frames=[]
    page.on('websocket',socket=>socket.on('framereceived',({payload})=>{
      const message=JSON.parse(String(payload))
      if (message.event==='workspace-chat-update') frames.push(message.payload)
    }))
    await page.goto('http://127.0.0.1:5194')
    await chooseWorkspacePath(page,repo)
    const message=page.getByRole('textbox',{name:'Message',exact:true})
    await message.fill('Build the workspace')
    await message.press('Enter')
    const group=page.locator('#messages > .tool-history')
    const liveHeading=group.getByLabel('Running npm run build, 1 tool call, 1 running',{exact:true})
    await liveHeading.press('Enter')
    const verb=liveHeading.locator('.tool-history-verb')
    await verb.evaluate(node=>{window.commandHighlight=node.getAnimations()[0]})
    const row=group.locator('.tool-history-row')
    await row.locator('summary').click()
    const output=row.locator('pre')
    await output.getByText(/Starting build/).waitFor()
    const horizontal=await output.evaluate(pre=>{
      // Exercise scroll preservation with an unwrapped terminal line.
      pre.style.whiteSpace='pre'
      pre.scrollLeft=80
      window.originalOutput=pre.firstChild
      return pre.scrollLeft
    })
    assert.ok(horizontal>0)
    await writeFile(join(dir,'progress'),'go')
    await output.getByText(/Bundling renderers…/).waitFor()
    assert.ok(await verb.evaluate(node=>node.getAnimations()[0]===window.commandHighlight))
    assert.ok(await row.locator('summary').evaluate(node=>node===document.activeElement))
    await row.getByRole('img',{name:'Working',exact:true}).waitFor()
    assert.equal(await output.evaluate(pre=>pre.firstChild===window.originalOutput),true)
    assert.equal(await output.evaluate(pre=>pre.scrollLeft),horizontal)
    await output.evaluate(pre=>pre.style.removeProperty('white-space'))
    await row.evaluate(element=>element.scrollIntoView({block:'nearest'}))
    const progress=page.locator('#messages > .provider-progress')
    await progress.getByText('Progress summary',{exact:true}).click()
    await progress.getByText('Checking the generated assets.',{exact:true}).waitFor()
    assert.equal(await group.locator('.tool-history-row').count(),1)
    assert.equal(await liveHeading.isVisible(),true)
    assert.doesNotMatch(await page.locator('#messages').innerText(),/PRIVATE THINKING/)

    const live=frames.filter(frame=>frame.kind==='delta').flatMap(frame=>frame.ops)
    assert.ok(live.some(op=>op.type==='appendOutput' && op.text.includes('Compiled workspace')))
    const screenshots=process.env.HEADLESS_PREVIEW_SCREENSHOT_DIR
    if (screenshots) await page.screenshot({path:join(screenshots,'live-command-output.png')})

    await writeFile(join(dir,'finish'),'go')
    await page.getByText('Response complete',{exact:true}).waitFor()
    await output.getByText(/Build complete/).waitFor()
    await row.getByRole('img',{name:'Done',exact:true}).waitFor()
    assert.equal(await output.textContent(),'npm run build\nBuild complete.\n')
    assert.equal(await row.evaluate(details=>details.open),true)
    assert.equal(await group.evaluate(details=>details.open),true)
    await page.reload()
    await group.getByLabel('1 tool call, Done',{exact:true}).click()
    await row.getByText('Run command',{exact:true}).click()
    assert.equal(await output.textContent(),'npm run build\nBuild complete.\n')
  } finally {
    await browser?.close()
    await server?.close()
    if (oldPath===undefined) delete process.env.PATH
    else process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('preview receipts retain large PNGs and provider image output survives the browser bridge', {timeout:120_000}, async()=>{
  const {createHash}=await import('node:crypto')
  const dir=await mkdtemp(join(tmpdir(),'workspace-output-images-'))
  const data=join(dir,'data')
  const repo=join(dir,'output-project')
  const envNames=['PATH','REPO_WORKSPACE_WEB_DATA','REPO_WORKSPACE_PREVIEW_BROWSER']
  const oldEnv=Object.fromEntries(envNames.map(name=>[name,process.env[name]]))
  let server,browser
  async function serve() {
    server=await createServer({configFile:'vite.web.config.js',server:{port:5349,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    return 'http://127.0.0.1:'+server.httpServer.address().port
  }
  try {
    await mkdir(repo)
    for (const [source,target] of [['output-image-codex.cjs','codex'],['output-image-browser.cjs','preview-browser']]) {
      const script=await readFile(new URL('./fixtures/'+source,import.meta.url),'utf8')
      await writeFile(join(dir,target),'#!/usr/bin/env node\n'+script,{mode:0o700})
    }
    process.env.PATH=dir+':'+oldEnv.PATH
    process.env.REPO_WORKSPACE_WEB_DATA=data
    process.env.REPO_WORKSPACE_PREVIEW_BROWSER=join(dir,'preview-browser')
    const origin=await serve()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1280,height:830}})
    page.setDefaultTimeout(30000)
    const frames=[]
    page.on('websocket',socket=>socket.on('framereceived',({payload})=>{
      const message=JSON.parse(String(payload))
      if (message.event==='workspace-chat-update') frames.push(message.payload)
    }))
    const row=id=>page.locator('.tool-history-row[data-chat-item$=":call-'+id+'"]')
    const openPreview=async id=>{
      const preview=row(id)
      await preview.locator('summary').click()
      return preview
    }
    await page.goto(origin)
    await chooseWorkspacePath(page,repo)
    const draftPng='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Zgn0AAAAASUVORK5CYII='
    await page.locator('#image-file').setInputFiles({name:'fixture-upload.png',mimeType:'image/png',buffer:Buffer.from(draftPng,'base64')})
    await page.getByText('fixture-upload.png',{exact:true}).waitFor()
    await page.getByRole('textbox',{name:'Message',exact:true}).fill('Check the output preview receipts.')
    await page.getByRole('button',{name:'Send message'}).click()
    await page.locator('#stop').waitFor({state:'visible'})
    await page.getByRole('list',{name:'Sent images'}).getByText('fixture-upload.png',{exact:true}).waitFor()
    await page.locator('#messages > .tool-history > summary').click()
    const large=await openPreview('large-preview')
    const image=large.getByRole('img',{name:'Large diagram'})
    await image.scrollIntoViewIfNeeded()
    await large.locator('img[src]').waitFor()
    await image.evaluate(img=>img.decode())
    assert.ok(await page.locator('#stop').isVisible())
    assert.match(await large.locator('.chat-output-parts pre').textContent(),/"diagramId":"large-preview"/)
    const screenshotDir=process.env.OUTPUT_IMAGE_SCREENSHOT_DIR
    if (screenshotDir) await page.screenshot({path:join(screenshotDir,'output-image-session.png')})
    const missingPreview=await openPreview('missing-preview')
    await missingPreview.getByText('Image content is unavailable.',{exact:true}).waitFor()
    assert.equal(await missingPreview.locator('img').count(),0)
    await writeFile(join(data,'finish-preview-turn'),'go')
    await page.locator('#stop').waitFor({state:'hidden'})
    await page.getByText('Preview checks finished.',{exact:true}).waitFor()

    const {sessionId,items,revision}=await page.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      const {activeSession:sessionId}=await invoke('list_sessions',{sessionId:crypto.randomUUID()})
      const {chat,revision}=await invoke('turn_snapshot',{sessionId})
      return {sessionId,items:chat.items,revision}
    })
    const fixture=JSON.parse(await readFile(join(data,'fixture-output.json'),'utf8'))
    assert.ok(fixture.serializedSize>6*1024*1024)
    assert.ok(!JSON.stringify(items).includes('base64'))
    assert.ok(!JSON.stringify(items).includes('...'))
    const previewItems=['large-preview','small-preview','receipt-only','missing-preview'].map(id=>
      items.find(item=>item.id.endsWith(':call-'+id)))
    const previews=previewItems.map(item=>item.parts)
    for (const [index,id] of ['large-preview','small-preview','receipt-only'].entries()) {
      assert.equal(JSON.parse(previews[index][0].text).diagramId,id)
      assert.equal(previews[index][1].type,'image')
      assert.equal(previews[index][1].slot,1)
      assert.match(previews[index][1].imageId,/^out-/)
    }
    assert.equal(JSON.parse(previews[3][0].text).diagramId,'missing-preview')
    assert.equal(previews[3][1].reason,'Image content is unavailable.')
    const ids=previews.slice(0,3).map(parts=>parts[1].imageId)
    assert.equal(new Set(ids).size,3)
    const checkpoints=frames.filter(frame=>frame.sessionId===sessionId && frame.kind==='checkpoint')
    const pushedPreviews=checkpoints.flatMap(frame=>frame.ops).filter(op=>
      op.type==='upsertItem' && previewItems.some(item=>item.id===op.item.id) && op.item.parts?.[1]?.imageId)
    assert.deepEqual([...new Set(pushedPreviews.map(op=>op.item.parts[1].imageId))],[ids[1],ids[0],ids[2]])
    assert.doesNotMatch(JSON.stringify(checkpoints),/base64|iVBORw0KGgo|_workspacePreviewReceipt/)
    assert.equal(createHash('sha256').update(Buffer.from((await image.getAttribute('src')).split(',')[1],'base64')).digest('hex'),fixture.hashes[0])
    const titles=['Large diagram','Second diagram','Opaque receipt diagram']
    assert.deepEqual(previews.slice(0,3).map(parts=>parts[1].caption),titles)
    const providerItem=id=>items.find(item=>item.id.endsWith(':'+id))
    const answer=providerItem('answer')
    assert.match(answer.text,/Preview checks finished/)
    assert.equal(answer.parts[0].reason,'Unsupported image source or format.')
    assert.equal(answer.parts[1].sourcePath,fixture.savedPath)
    assert.equal(answer.parts[1].imageId,ids[1])
    assert.equal(answer.markdownImages[0].imageId,ids[1])
    assert.equal(answer.parts.length,2)
    assert.equal(items.filter(item=>item.kind==='assistant'&&!item.childId).length,1)
    const childPreview=items.find(item=>item.childId && item.id.endsWith(':entry:"call-small-preview"'))
    const childAnswer=items.find(item=>item.childId && item.kind==='assistant')
    assert.ok(childPreview?.parts?.[1].imageId)
    assert.notEqual(childPreview.parts[1].imageId,ids[1])
    assert.equal(childAnswer.parts[0].imageId,childPreview.parts[1].imageId)
    assert.equal(providerItem('viewed-image').parts[0].imageId,ids[1])
    assert.equal(providerItem('unbound-view').parts[0].reason,'Unsupported image source or format.')
    assert.equal(providerItem('dynamic-image').state,'Failed')
    for (const [item,labels] of [
      [providerItem('dynamic-image'),['Before dynamic','After dynamic']],
      [providerItem('function-image'),['Before function','After function']],
    ]) {
      assert.deepEqual(item.parts.map(part=>part.type),['text','image','text'])
      assert.deepEqual([item.parts[0].text,item.parts[2].text],labels)
      assert.equal(item.parts[1].imageId,ids[1])
    }
    assert.equal(providerItem('withheld-image').parts[0].text,'Hydrated result')
    assert.equal(providerItem('withheld-image').parts[1].imageId,ids[1])
    const external=providerItem('external-image').parts
    assert.equal(external[0].text,'Before external image')
    assert.equal(external[1].reason,'The provider truncated this image result.')
    assert.equal(external[2].text,'After external image')
    ids.push(childPreview.parts[1].imageId)
    const transcriptPath=join(data,'session-events',sessionId+'.jsonl')
    const trace=await readFile(transcriptPath,'utf8')
    assert.ok(trace.includes('call-large-preview'))
    assert.ok(!trace.includes('base64') && !trace.includes('iVBORw0KGgo') && !trace.includes('_workspacePreviewReceipt'))

    await page.reload()
    await page.locator('#messages > .tool-history > summary').click()
    const restoredRow=await openPreview('large-preview')
    const restoredPreview=restoredRow.getByRole('img',{name:'Large diagram'})
    await restoredPreview.scrollIntoViewIfNeeded()
    await restoredRow.locator('img[src]').waitFor()
    await restoredPreview.evaluate(img=>img.decode())
    assert.deepEqual(await restoredPreview.evaluate(img=>[img.naturalWidth,img.naturalHeight]),
      [previews[0][1].width,previews[0][1].height])

    await server.close()
    await rename(repo,repo+'-moved')
    const reopened=await serve()
    await page.goto(reopened)
    const restored=await page.evaluate(async({sessionId,ids})=>{
      const {invoke}=await import('/src/transport.js')
      const {chat,revision}=await invoke('turn_snapshot',{sessionId})
      const results=[]
      for (const id of ids) {
        const {url}=await invoke('read_session_image',{sessionId,id})
        const image=new Image()
        image.src=url
        await image.decode()
        results.push({url,width:image.naturalWidth,height:image.naturalHeight})
      }
      const error=await invoke('read_session_image',{sessionId:crypto.randomUUID(),id:ids[0]})
        .then(()=>'',error=>error.message)
      return {items:chat.items,revision,results,error}
    },{sessionId,ids})
    assert.deepEqual(restored.items,items)
    assert.equal(restored.revision,revision)
    assert.match(restored.error,/unavailable/)
    for(const [index,{url,width,height}] of restored.results.entries()) {
      const png=Buffer.from(url.split(',')[1],'base64')
      assert.equal(createHash('sha256').update(png).digest('hex'),fixture.hashes[index])
      const part=index===3 ? childPreview.parts[1] : previews[index][1]
      assert.deepEqual([width,height],[part.width,part.height])
    }
    const group=page.locator('#messages > .tool-history').first()
    const generated=page.locator('#messages').getByRole('button',{name:'View Generated preview',exact:true})
    await generated.press('Enter')
    const generatedImage=page.getByRole('dialog',{name:'Generated preview',exact:true}).getByRole('img')
    await generatedImage.waitFor()
    assert.ok(await generatedImage.getAttribute('src')===restored.results[1].url)
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#messages').getByRole('button',{name:'View Generated image',exact:true}).count(),0)
    await group.locator('.tool-history-heading').click()
    for (const [index,title] of titles.entries()) {
      const action={name:'View '+title,exact:true}
      const row=group.locator('.tool-history-row').filter({has:page.getByRole('button',{...action,includeHidden:true})})
      await row.locator('summary').click()
      const report=row.locator('.tool-history-result pre')
      await report.waitFor({state:'visible'})
      assert.equal(JSON.parse(await report.textContent()).title,title)
      const thumbnail=row.getByRole('button',action)
      await thumbnail.press('Enter')
      const viewer=page.getByRole('dialog',{name:title,exact:true})
      const image=viewer.getByRole('img',{name:title,exact:true})
      await image.waitFor()
      assert.ok(await image.getAttribute('src')===restored.results[index].url,'The viewer shows the saved bytes for '+title)
      if (screenshotDir && index===0) await page.screenshot({path:join(screenshotDir,'output-image-lazy-read.png')})
      await page.keyboard.press('Escape')
      assert.ok(await thumbnail.evaluate(button=>document.activeElement===button))
    }
    const receipts=execFileSync('sqlite3',[join(data,'workspace.sqlite'),'SELECT count(*) FROM preview_receipts'],{encoding:'utf8'})
    assert.equal(receipts.trim(),'0')

    // Restore the selected folder binding before sending through the composer.
    await rename(repo+'-moved',repo)
    await page.reload()
    const sendTurn=async text=>{
      await page.getByRole('textbox',{name:'Message',exact:true}).fill(text)
      await page.getByRole('button',{name:'Send message'}).click()
      await page.locator('#stop').waitFor({state:'visible'})
      await page.locator('#stop').waitFor({state:'hidden',timeout:5000})
    }
    await sendTurn('Unresolvable reference')
    const missing=await page.evaluate(async sessionId=>{
      const {invoke}=await import('/src/transport.js')
      const {chat}=await invoke('turn_snapshot',{sessionId})
      return chat.items.find(item=>item.id.endsWith(':generated-answer:absent-image'))
    },sessionId)
    assert.equal(missing.kind,'assistant')
    assert.equal(missing.parts[0].reason,'The provider did not supply bytes for this image reference.')
    await sendTurn('Continue after image')
    await page.getByText('Next turn completed.',{exact:true}).waitFor()
  } finally {
    await browser?.close()
    await server?.close()
    for (const [name,value] of Object.entries(oldEnv)) {
      if (value===undefined) delete process.env[name]
      else process.env[name]=value
    }
    await rm(dir,{recursive:true,force:true})
  }
})
