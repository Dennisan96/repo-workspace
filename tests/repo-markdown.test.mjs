import {openDocumentAction} from './fixtures/document-actions.mjs'
import {showTranscript,showSessions,showComposerTools} from './fixtures/folio.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {mkdir,mkdtemp,readFile,rm,stat,symlink,writeFile} from 'node:fs/promises'
import {basename,join} from 'node:path'
import {tmpdir} from 'node:os'
import {chromium} from 'playwright-core'
import {createServer} from 'vite'
import { setHarness } from './fixtures/agent-settings.mjs'
import { chooseWorkspacePath } from './fixtures/workspace-picker.mjs'

const harness=String.raw`#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const thread='d1a66e59-3dfb-412a-a755-83c587ab3ec4'
const send=message=>console.log(JSON.stringify(message))
function config(key){
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
function call(name,args={}){
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const {result}=JSON.parse(child.stdout)
  if(result.isError) throw Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start' || method==='thread/resume')send({id,result:{thread:{id:thread}}})
  if(method==='turn/start'){
    try {
      const request=params.input[0].text
      const state=call('read_artifact')
      let reply
      if(request.includes('Plan our next release.')){
        const markdown=Array.from({length:48},(_,i)=>'## Delivery route '+(i+1)+'\n\nCheck the delivery window for route '+(i+1)+
          ' and pause dispatch if the queue is full.').join('\n\n')
        const created=call('create_document',{title:'Webhook Delivery Worker Proposal',operation_id:'release',markdown})
        call('suggest_changes',{doc_id:created.doc_id,base_version_id:created.version,operation_id:'retry',
          edits:[{target:'body',value:markdown.replace('window for route 35','window for route 35. Apply jitter before retrying')}]})
        reply='Prepared the release review.'
      } else if(request.includes('new design')){
        assert.equal(state,null)
        call('create_document',{title:'Backfill plan',operation_id:'new-design',
          markdown:'## Rollout\n\nStart with the oldest jobs.\n'})
        reply='Proposed the backfill plan.'
      } else if(state?.fields.title==='Backfill plan' || state?.initial_proposal_id){
        reply=request.startsWith('Consider both comments.') ? 'I considered both comments.' :
          request.includes('Document context') ? 'Review the backfill in oldest-first order.' : 'The backfill is ready to discuss.'
      } else {
        assert.ok(state.version>=1)
        assert.equal(state.initial_proposal_id,null)
        assert.equal(state.fields.title,'Retry worker design')
        assert.ok(state.fields.body.includes('"id":"retry-flow"'))
        if(request.includes('Propose')){
          const first=state.fields.body.includes('three times')
          call('suggest_changes',{doc_id:state.doc_id,base_version_id:state.version,operation_id:'change-'+state.version,
            edits:[{target:'body',value:state.fields.body.replace(first?'three times':'five times',first?'five times':'seven times')}]})
          reply='Proposed the retry limit.'
        } else {
          assert.equal(state.version,1)
          assert.ok(state.fields.body.includes('three times'))
          assert.equal(call('list_artifacts')[0].version,1)
          const list=call('list_documents')
          const current=list.documents.find(doc=>doc.file_path==='docs/architecture/retry-worker.md')
          assert.equal(current.doc_id,state.doc_id)
          assert.equal(list.pinned_doc_id,current.doc_id)
          const explicit=call('read_artifact',{doc_id:current.doc_id})
          assert.deepEqual(explicit,state)
          assert.deepEqual(explicit.source.lines[1],{line:2,text:'The worker retries three times.'})
          assert.ok(explicit.source.outline.some(section=>section.start_line===4 &&
            section.path.join(' > ')==='Operational signals'))
          reply=request.includes('Why cap retries?') ?
            'Three attempts give the endpoint time to recover. After that, the worker records the failure for review.' :
            'Read the imported design at version 1.'
        }
      }
      send({id,result:{turn:{id:'repo-doc-turn'}}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply-'+Date.now(),delta:reply}})
      send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
    } catch(error){send({id,error:{code:-32603,message:error.message}})}
  }
})
`

const getButton=(scope,name)=>scope.getByRole('button',{name,exact:true})

const expectPortable=(source,mermaid)=>source.replace(/```workspace-diagram\r?\n[^\r\n]+\r?\n```(?:\r?\n)?/,raw=>{
  const ending=raw.includes('\r\n')?'\r\n':'\n'
  const marker='<!-- repo-workspace-diagram:v1 '+Buffer.from(raw).toString('base64url')+' -->'
  return ['```mermaid',...mermaid,'```',marker].join(ending)+(raw.endsWith('\n')?ending:'')
})

test('repository documents preserve Markdown through review, save, conflict recovery and a fresh chat',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-markdown-'))
  const repo=join(dir,'delivery'), appRepo=join(dir,'backfill')
  const relative='docs/architecture/retry-worker.md', file=join(repo,relative)
  const graph={id:'retry-flow',title:'Delivery flow',nodes:[{id:'worker',label:'Retry worker'},{id:'queue',label:'Delivery queue'}],
    edges:[{id:'requeue',from:'worker',to:'queue',label:'Requeue'}]}
  const href='repo-evidence:'+ 'a'.repeat(64)
  const original=[
    '\ufeff---','owner: delivery','---','','# Retry worker design ###','','The worker retries three times.','',
    '## Operational signals','','- Export attempt counts','- Record failure reasons','',
    '| Signal | Owner |','| --- | --- |','| Retries | Delivery |','',
    '[Captured source]('+href+')','','```workspace-diagram',JSON.stringify(graph),'```','',
    '## Response contract','','Return 202 after the queue accepts the job. Completion is reported separately.','',
    '## Idempotency','','Record the request key alongside the queued job. A duplicate request returns the existing job ID.','',
    '## Backoff','','Space retries across the existing delivery window. If an endpoint stays unavailable, retain the failure for review.','',
    '## Rollout','','Start with one delivery route. Compare queue acceptance times and retry counts before enabling the worker for the remaining routes.','',
  ].join('\r\n')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.REPO_WORKSPACE_MARKDOWN_SCREENSHOTS
  let browser,server,page,fresh
  function git(cwd,...args){return execFileSync('git',['-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8'}).trim()}
  try {
    await mkdir(join(repo,'docs','architecture'),{recursive:true})
    await mkdir(appRepo)
    await writeFile(file,original,{mode:0o600})
    await writeFile(join(repo,'docs','unrelated.md'),'Separate design\n===============\n\nDo not modify this file.\n')
    await writeFile(join(dir,'private.md'),'# Private source\nNever list this text.\n')
    await symlink(join(dir,'private.md'),join(repo,'docs','blocked-file.md'))
    await symlink(dir,join(repo,'docs','linked'))
    for(const folder of [repo,appRepo]){
      git(folder,'init','--quiet')
      git(folder,'config','user.name','Workspace Markdown fixture')
      git(folder,'config','user.email','fixture@example.invalid')
    }
    git(repo,'add','docs')
    git(repo,'commit','--quiet','-m','Add design documents')
    await writeFile(join(dir,'codex'),harness,{mode:0o700})
    const gitGate=join(dir,'hold-next-save'), gitStarted=join(dir,'save-reached-git')
    const gitRelease=join(dir,'release-save')
    const gitExecutable=execFileSync('which',['git'],{encoding:'utf8'}).trim()
    await writeFile(join(dir,'git'),`#!/usr/bin/env node
const {spawnSync}=require('node:child_process')
const {existsSync,renameSync}=require('node:fs')
const args=process.argv.slice(2)
const complete=()=>{
  const real=spawnSync(${JSON.stringify(gitExecutable)},args,{stdio:'inherit'})
  process.exit(real.status??1)
}
const gate=${JSON.stringify(gitGate)}, started=${JSON.stringify(gitStarted)}
const released=${JSON.stringify(gitRelease)}
let held=false
if (args.includes('check-ignore') && existsSync(gate)) {
  try { renameSync(gate,started); held=true } catch (error) {
    if (error.code!=='ENOENT') throw error
  }
}
if (!held) complete()
else {
  const deadline=Date.now()+20_000
  const wait=setInterval(()=>{
    if (existsSync(released)) { clearInterval(wait); complete() }
    else if (Date.now()>deadline) process.exit(1)
  },10)
}
`,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5197,strictPort:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const url='http://127.0.0.1:'+server.httpServer.address().port
    page=await browser.newPage({viewport:{width:1320,height:860}})
    page.setDefaultTimeout(30_000)
    const choose=async(page,folder)=>{
      await chooseWorkspacePath(page,folder)
      await page.locator('#repo').getByText(basename(folder),{exact:true}).waitFor()
    }
    const open=async(page,query)=>{
      await getButton(page,'Repository documents').click()
      const picker=page.getByRole('dialog',{name:'Repository documents'})
      await picker.getByLabel('Find by title or path').fill(query)
      assert.equal(await picker.getByRole('button',{name:/Private source/}).count(),0)
      await picker.getByRole('button',{name:/Retry worker design.*docs\/architecture\/retry-worker\.md/}).waitFor()
      if(screenshots && query==='Retry worker design') await page.screenshot({path:join(screenshots,'01-find-document.png')})
      await picker.getByRole('button',{name:/Retry worker design.*docs\/architecture\/retry-worker\.md/}).click()
      await page.getByRole('heading',{name:'Retry worker design',exact:true}).waitFor()
      assert.equal(await page.getByRole('heading',{name:'Retry worker design',exact:true}).count(),1)
    }
    const submit=async(page,message,reply)=>{
      await page.getByRole('textbox',{name:'Message'}).fill(message)
      await getButton(page,'Send message').click()
      await page.getByText(reply,{exact:true}).last().waitFor({state:'attached'})
      await showTranscript(page)
      await page.getByText(reply,{exact:true}).last().waitFor()
    }
    const commit=async page=>{
      // The document can be closed on a compact viewport after chatting.
      if(!await page.locator('.document').isVisible()) await getButton(page,'Document').click()
      const queue=page.getByRole('region',{name:'Review changes'})
      const changes=page.locator('#document-changes')
      await queue.or(changes).filter({visible:true}).first().waitFor()
      if(!await queue.isVisible()) await changes.click()
      await getButton(queue,'Accept all').click()
      await getButton(queue,'Commit version').click()
      await queue.waitFor({state:'hidden'})
    }
    const save=async page=>{
      await openDocumentAction(page,'Save to repository')
      return page.locator('#repository-save')
    }
    const closeSave=page=>getButton(page,'Close repository save').click()
    const content=()=>readFile(file,'utf8')
    await page.goto(url)
    await choose(page,repo)
    await page.locator('#repository-git-status').getByText(/ · Clean$/).waitFor()
    await open(page,'Retry worker design')
    assert.equal(await page.locator('#session-title').isVisible(),false)
    const initialChat=page.locator('#document-chats button[aria-current=true]')
    await initialChat.waitFor({state:'attached'})
    assert.equal(await initialChat.isVisible(),false)
    assert.equal(await initialChat.getAttribute('aria-current'),'true')
    assert.equal(await initialChat.locator('small').textContent(),'Codex')
    assert.equal(await page.locator('#document-path').getAttribute('title'),relative)
    assert.equal(await page.locator('[data-diagram-element="worker"]').getAttribute('data-diagram-label'),'Retry worker')
    assert.equal(await page.getByRole('link',{name:'Captured source'}).getAttribute('href'),href)
    await getButton(page,'Version history').click()
    await page.getByRole('button',{name:/^Version 1/}).waitFor()
    await getButton(page,'Version history').click()
    await openDocumentAction(page,'Export to Google Docs')
    await page.getByText('Retry worker design · Version 1',{exact:true}).waitFor()
    await getButton(page,'Close copy dialog').click()
    let dialog=await save(page)
    await dialog.getByText('Write committed version 1',{exact:false}).waitFor()
    assert.equal(await getButton(dialog,'Save Markdown').isEnabled(),true)
    await closeSave(page)
    assert.equal(await content(),original)
    await page.reload()
    await page.getByRole('heading',{name:'Retry worker design',exact:true}).waitFor()
    assert.equal(await page.locator('#open').isEnabled(),false)
    assert.equal(await page.locator('#agent-settings-trigger').isEnabled(),true)
    const recovered=await browser.newPage()
    await recovered.goto(url)
    await recovered.getByRole('heading',{name:'Retry worker design',exact:true}).waitFor()
    await showSessions(recovered)
    assert.equal(await recovered.getByRole('navigation',{name:'Sessions'}).getByRole('button',{name:'Retry worker design',exact:true}).count(),1)
    assert.equal(await recovered.locator('#open').isEnabled(),false)
    assert.equal(await recovered.locator('#agent-settings-trigger').isEnabled(),true)
    await recovered.close()
    const paper=page.getByRole('complementary',{name:'Session document'})
    const margin=page.getByRole('region',{name:'Agent chat'})
    const actions=page.getByRole('group',{name:'Document review actions'})
    const prompt=page.getByRole('textbox',{name:'Message'})
    const scroller=paper.locator('.scroll')
    const quote='The worker retries three times.'
    const passage=paper.getByText(quote,{exact:true})
    assert.equal(await margin.isVisible(),false)
    assert.equal(await prompt.isVisible(),true)
    assert.ok((await paper.boundingBox()).width>=1300)
    await getButton(paper,'Show chat').click()
    await margin.getByRole('heading',{name:'Chat'}).waitFor()
    const [readingBounds,marginBounds]=await Promise.all([paper.boundingBox(),margin.boundingBox()])
    assert.equal(readingBounds.x+readingBounds.width,marginBounds.x)
    assert.ok(marginBounds.width/(readingBounds.width+marginBounds.width)>=.29)
    assert.ok(marginBounds.width/(readingBounds.width+marginBounds.width)<=.31)
    assert.equal(await paper.evaluate(node=>getComputedStyle(node).backgroundColor),'rgb(255, 255, 255)')
    await passage.scrollIntoViewIfNeeded()
    await passage.evaluate(node=>{
      const range=document.createRange()
      range.selectNodeContents(node)
      const selection=document.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await getButton(actions,'Add to chat').click()
    await submit(page,'Why cap retries?','Three attempts give the endpoint time to recover. After that, the worker records the failure for review.')
    const locate=margin.getByRole('button',{name:'Find [@1] in document: '+quote,exact:true})
    await locate.waitFor()
    await paper.locator('.document-reference-highlight').first().waitFor()
    await locate.click()
    if(screenshots) await page.screenshot({path:join(screenshots,'manuscript-desktop.png')})

    await page.setViewportSize({width:820,height:860})
    await showComposerTools(page)
    const controls=await page.locator('.composer-tools').evaluate(toolbar=>{
      const workspace=toolbar.querySelector('#repo')
      const actions=toolbar.closest('.composer')
      const repository=toolbar.parentElement.querySelector('#repository-git-label')
      return {workspaceFits:workspace.clientWidth>=workspace.scrollWidth,
        repositoryFits:repository.clientWidth>0 && repository.clientWidth>=repository.scrollWidth,
        actionsFit:actions.clientWidth>=actions.scrollWidth}
    })
    assert.deepEqual(controls,{workspaceFits:true,repositoryFits:true,actionsFit:true})
    if(screenshots) await page.screenshot({path:join(screenshots,'manuscript-narrow-split.png')})
    await getButton(page,'Composer tools').click()
    await getButton(page,'Close chat').click()

    await prompt.fill('What should happen after the last retry?')
    await page.setViewportSize({width:390,height:844})
    await scroller.evaluate(node=>{node.scrollTop=0})
    const compactToolbar=await paper.locator('.doc-toolbar').boundingBox()
    const firstParagraph=await passage.boundingBox()
    assert.ok(compactToolbar.height<=44,'compact document actions fit a single row')
    assert.ok(firstParagraph.y<245,'the opening paragraph is visible near the title')
    if(screenshots) await page.screenshot({path:join(screenshots,'manuscript-narrow-opening.png')})
    await paper.getByRole('heading',{name:'Rollout',exact:true}).scrollIntoViewIfNeeded()
    const scrollPosition=await scroller.evaluate(node=>node.scrollTop)
    assert.ok(scrollPosition>0)
    await getButton(paper,'Show chat').click()
    await margin.getByRole('heading',{name:'Chat'}).waitFor()
    assert.equal(await paper.isVisible(),false)
    assert.equal(await getButton(page,'Close chat').evaluate(node=>node===document.activeElement),true)
    assert.equal(await prompt.inputValue(),'What should happen after the last retry?')
    await getButton(page,'Close chat').click()
    assert.equal(await scroller.evaluate(node=>node.scrollTop),scrollPosition)
    await getButton(paper,'Show chat').click()
    await locate.click()
    assert.ok(await scroller.evaluate(node=>node.scrollTop)<scrollPosition)
    if(screenshots) await page.screenshot({path:join(screenshots,'manuscript-narrow-paper.png')})
    await paper.locator('[data-diagram-element="worker"]').press('Enter')
    await getButton(actions,'Add to chat').click()
    assert.match(await prompt.inputValue(),/What should happen after the last retry\?/)
    await page.getByRole('button',{name:'Find [@1] in document',exact:true}).waitFor()
    if(screenshots) await page.screenshot({path:join(screenshots,'manuscript-narrow-chat.png')})
    await page.setViewportSize({width:1320,height:860})
    assert.ok(await paper.isVisible())

    const second=await browser.newPage({viewport:{width:1080,height:750}})
    second.setDefaultTimeout(30_000)
    await second.goto(url)
    await second.getByRole('heading',{name:'Retry worker design',exact:true}).waitFor()
    await showSessions(second)
    await second.getByRole('navigation',{name:'Sessions'}).getByRole('button',{name:'Retry worker design',exact:true}).waitFor()
    await getButton(second,'New agent session').click()
    await choose(second,repo)
    await open(second,'retry-worker.md')
    const attachedChats=second.getByRole('group',{name:'Attached chats'})
    const firstChat=getButton(attachedChats,'Retry worker design Codex 1')
    const secondChat=getButton(attachedChats,'Retry worker design Codex 2')
    await firstChat.waitFor()
    await secondChat.waitFor()
    const originalId=await firstChat.getAttribute('data-session-id')
    const activeChat=await firstChat.getAttribute('aria-current')==='true' ? firstChat : secondChat
    const otherChat=activeChat===firstChat ? secondChat : firstChat
    await second.setViewportSize({width:390,height:844})
    const [firstChip,secondChip,newChat]=await Promise.all([
      firstChat.boundingBox(), secondChat.boundingBox(), second.locator('#new-chat-on-document').boundingBox(),
    ])
    const midline=box=>box.y+box.height/2
    assert.equal(firstChip.y,secondChip.y)
    assert.ok(Math.abs(midline(firstChip)-midline(newChat))<2,'attached chats and the new chat action share one row')
    const activeId=await activeChat.getAttribute('data-session-id')
    const otherId=await otherChat.getAttribute('data-session-id')
    const activeSession=async id=>second.waitForFunction(expected=>sessionStorage.getItem('workspace.activeSession')===expected,id)
    await otherChat.click()
    await activeSession(otherId)
    await activeChat.click()
    await activeSession(activeId)
    assert.equal(await firstChat.getAttribute('data-session-id'),originalId)
    await second.setViewportSize({width:1080,height:750})
    await submit(page,'Propose a retry limit.','Proposed the retry limit.')
    assert.equal(await content(),original)
    await commit(page)
    await page.locator('#body').getByText('The worker retries five times.',{exact:true}).waitFor()
    assert.equal(await content(),original)
    dialog=await save(page)
    const peer=await browser.newPage()
    peer.setDefaultTimeout(10_000)
    await peer.goto(url)
    await peer.getByRole('heading',{name:'Retry worker design',exact:true}).waitFor()
    await showSessions(peer)
    await getButton(peer,'New agent session').click()
    await choose(peer,repo)
    await writeFile(gitGate,'')
    try {
      await getButton(dialog,'Save Markdown').click()
      const deadline=Date.now()+10_000
      while (!existsSync(gitStarted) && Date.now()<deadline) await delay(10)
      assert.ok(existsSync(gitStarted),'the save reached the gated Git path check')
      await getButton(peer,'Repository documents').click()
      const peerPicker=peer.getByRole('dialog',{name:'Repository documents'})
      await peerPicker.getByLabel('Find by title or path').fill('Separate design')
      await peerPicker.getByRole('button',{name:/Separate design.*docs\/unrelated\.md/}).click()
      await peer.getByRole('heading',{name:'Separate design',exact:true}).waitFor()
      assert.equal(await content(),original)
    } finally {
      await writeFile(gitRelease,'')
      await peer.close()
    }
    await dialog.getByText('Saved version 2 to '+relative+'.').waitFor()
    await closeSave(page)
    const published=expectPortable(original.replace('three times','five times'),[
      '---','title: "Delivery flow"','---','flowchart TD','  n0["Retry worker"]','  n1["Delivery queue"]','  n0 -->|"Requeue"| n1',
    ])
    assert.equal(await content(),published)
    assert.equal((await stat(file)).mode & 0o777,0o600)
    assert.equal(git(repo,'status','--porcelain'),'M '+relative)

    await second.setViewportSize({width:360,height:740})
    // Both chats share the same first-class Document, so second immediately reflects version 2.
    await second.locator('#body').getByText('The worker retries five times.',{exact:true}).waitFor()
    const compactExternal=published.replace('five times','six times')
    await writeFile(file,compactExternal)
    const secondSave=await save(second)
    await secondSave.getByRole('heading',{name:'Reconcile repository edits'}).waitFor()
    assert.match(await secondSave.getByLabel('Repository Markdown').textContent(),/six times/)
    assert.match(await secondSave.getByLabel('Workspace Markdown').textContent(),/five times/)
    if(screenshots) await second.screenshot({path:join(screenshots,'05-compact-conflict.png')})
    await getButton(secondSave,'Use repository version').click()
    await secondSave.getByText('Repository version loaded as version 3.').waitFor()
    await closeSave(second)
    await second.locator('#body').getByText('The worker retries six times.',{exact:true}).waitFor()
    await writeFile(file,published)
    const restoreSave=await save(second)
    await getButton(restoreSave,'Use repository version').click()
    await restoreSave.getByText('Repository version loaded as version 4.').waitFor()
    await closeSave(second)
    await page.locator('#version').getByText('Version 4',{exact:true}).waitFor()

    await submit(page,'Propose a second retry limit.','Proposed the retry limit.')
    await commit(page)
    const pending=published.replace('five times','seven times')
    const firstExternal=published.replace('Export attempt counts','Export attempt counts per route')
    const latestExternal=firstExternal.replace('Record failure reasons','Record all failure reasons')
    dialog=await save(page)
    await dialog.getByText('Write committed version 5', {exact:false}).waitFor()
    // Change the file after seeing the save-ready state. Git behaves like any
    // other writer and cannot bypass the final check.
    await writeFile(file,firstExternal)
    git(repo,'add',relative)
    git(repo,'commit','--quiet','-m','Count attempts per route')
    await getButton(dialog,'Save Markdown').click()
    await dialog.getByRole('heading',{name:'Reconcile repository edits'}).waitFor()
    assert.equal(await dialog.getByLabel('Workspace Markdown').textContent(),pending)
    assert.equal(await dialog.getByLabel('Repository Markdown').textContent(),firstExternal)
    if(screenshots) await page.screenshot({path:join(screenshots,'02-conflict-comparison.png')})

    await getButton(dialog,'Merge manually').click()
    const merged=pending.replace('Export attempt counts','Export attempt counts per route')
    const mergeBox=dialog.getByLabel('Merged Markdown')
    await mergeBox.fill(merged.replaceAll('\r\n','\n'))
    await writeFile(file,latestExternal)
    await getButton(dialog,'Commit merged version').click()
    await dialog.getByText('A version changed while this dialog was open.',{exact:false}).waitFor()
    assert.equal(await dialog.getByLabel('Repository Markdown').textContent(),latestExternal)
    assert.equal(await mergeBox.inputValue(),merged.replaceAll('\r\n','\n'))
    assert.equal(await content(),latestExternal)
    const mergedLatest=merged.replace('Record failure reasons','Record all failure reasons')
    await mergeBox.fill(mergedLatest.replaceAll('\r\n','\n'))
    await getButton(dialog,'Commit merged version').click()
    await dialog.getByText('Reconciliation recorded.',{exact:false}).waitFor()
    assert.equal(await content(),latestExternal)
    if(screenshots) await page.screenshot({path:join(screenshots,'03-reconciled-local.png')})
    await getButton(dialog,'Save Markdown').click()
    await dialog.getByText('Saved version 6 to '+relative+'.').waitFor()
    await closeSave(page)
    assert.equal(await content(),mergedLatest)

    await rm(file)
    dialog=await save(page)
    await dialog.getByText('This file is missing.').waitFor()
    assert.equal(await getButton(dialog,'Use repository version').isVisible(),false)
    await getButton(dialog,'Review diff').click()
    await dialog.getByText('This path is absent from the working tree.',{exact:false}).waitFor()
    await getButton(dialog,'HEAD').click()
    await dialog.getByRole('region',{name:'Markdown diff'}).getByText('− The worker retries five times.',{exact:true}).waitFor()
    await getButton(dialog,'Keep workspace version').click()
    await dialog.getByText('Reconciliation recorded.',{exact:false}).waitFor()
    await assert.rejects(content,{code:'ENOENT'})
    await getButton(dialog,'Save Markdown').click()
    await dialog.getByText('Saved version 6 to '+relative+'.').waitFor()
    await closeSave(page)
    assert.equal(await content(),mergedLatest)
    await page.reload()
    await page.locator('#body').getByText('The worker retries seven times.',{exact:true}).waitFor()
    dialog=await save(page)
    await dialog.getByText('Version 6 matches the repository file.').waitFor()
    await closeSave(page)

    fresh=await browser.newPage({viewport:{width:320,height:760}})
    fresh.setDefaultTimeout(30_000)
    await fresh.goto(url)
    await getButton(fresh,'Show sessions').click()
    await fresh.getByRole('navigation',{name:'Sessions'}).getByRole('button',{name:'Retry worker design',exact:true}).first().waitFor()
    await getButton(fresh,'Close sessions').click()
    await getButton(fresh,'Close document').click()
    await getButton(fresh,'New agent session').click()
    await choose(fresh,repo)
    await open(fresh,'architecture/retry')
    await fresh.locator('#body').getByText('The worker retries seven times.',{exact:true}).waitFor()
    assert.equal(await fresh.getByRole('link',{name:'Captured source'}).getAttribute('href'),href)
    await fresh.getByRole('link',{name:'Captured source'}).click()
    await fresh.getByText('This code capture is unavailable in this repository.').waitFor()
    await getButton(fresh,'Close code evidence').click()
    assert.equal(await fresh.locator('[data-diagram-element="requeue"]').getAttribute('data-diagram-label'),'Requeue')
    await fresh.locator('[data-diagram-element="worker"]').focus()
    await fresh.keyboard.press('Enter')
    await getButton(fresh,'Suggest edit').waitFor()
    if(screenshots) await fresh.screenshot({path:join(screenshots,'04-compact-fresh-reopen.png')})
    await getButton(fresh,'Close document').click()
    await getButton(fresh,'New agent session').click()
    await choose(fresh,appRepo)
    await getButton(fresh,'Repository documents').click()
    await fresh.getByText('No Markdown files found in this workspace.').waitFor()
    await getButton(fresh,'Close repository documents').click()
    await submit(fresh,'Create a new design.','Proposed the backfill plan.')
    if (!await fresh.locator('.document').isVisible()) await getButton(fresh,'Document').click()
    await fresh.getByRole('heading',{name:'Backfill plan',exact:true}).waitFor()
    await fresh.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    const appSave=await save(fresh)
    const path=appSave.getByLabel('New Markdown path')
    await path.waitFor()
    assert.equal(await path.inputValue(),'docs/backfill-plan.md')
    await getButton(appSave,'Review diff').click()
    await appSave.getByText('This path is absent from the working tree.',{exact:false}).waitFor()
    await getButton(appSave,'HEAD').click()
    await appSave.getByText('No HEAD commit yet.',{exact:false}).waitFor()
    await getButton(appSave,'Review diff').click()
    await path.fill('../private.md')
    await getButton(appSave,'Save Markdown').click()
    await appSave.getByText('Choose a Markdown path inside the workspace',{exact:false}).waitFor()
    assert.equal(await readFile(join(dir,'private.md'),'utf8'),'# Private source\nNever list this text.\n')
    await path.fill('docs/backfill-plan.md')
    await getButton(appSave,'Save Markdown').click()
    await appSave.getByText(/Saved version 1/).waitFor()
    if(screenshots) await fresh.screenshot({path:join(screenshots,'06-new-document-saved.png')})
    assert.equal(await readFile(join(appRepo,'docs','backfill-plan.md'),'utf8'),
      '# Backfill plan\n\n## Rollout\n\nStart with the oldest jobs.\n')
    assert.equal(await readFile(join(repo,'docs','unrelated.md'),'utf8'),'Separate design\n===============\n\nDo not modify this file.\n')
  } catch(error) {
    if(screenshots && page) await (fresh || page).screenshot({path:join(screenshots,'failure.png')})
    throw error
  } finally {
    await browser?.close()
    await server?.close()
    if(oldPath===undefined) delete process.env.PATH
    else process.env.PATH=oldPath
    if(oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('sidebar returns to a long workspace design, draft reference and pending review by title', {timeout:90_000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-design-search-'))
  const repo=join(dir,'dispatch')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const shots=process.env.REPO_WORKSPACE_MARKDOWN_SCREENSHOTS
  let browser,server
  t.after(async()=>{
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  })
  await mkdir(repo)
  await writeFile(join(dir,'codex'),harness,{mode:0o700})
  process.env.PATH=dir+':'+oldPath
  process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
  server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
  await server.listen()
  browser=await chromium.launch({channel:'chrome'})
  const page=await browser.newPage({viewport:{width:1320,height:860}})
  page.setDefaultTimeout(12000)
  const button=name=>getButton(page,name)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const sidebar=page.getByRole('navigation',{name:'Sessions'})
  const search=page.getByRole('searchbox',{name:'Search sessions'})
  const design=sidebar.locator('.design-open')
  const id=()=>page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
  const shot=async name=>{
    if (shots) await page.screenshot({path:join(shots,'design-'+name+'.png'),animations:'disabled'})
  }
  const anchor=page.locator('#body').getByRole('heading',{name:'Delivery route 35',exact:true})
  const expectAnchor=()=>page.waitForFunction(()=>{
    const pane=document.querySelector('.document .scroll')?.getBoundingClientRect()
    const target=[...document.querySelectorAll('#body h2')].find(h=>h.textContent==='Delivery route 35')?.getBoundingClientRect()
    return target?.height>0 && target.top>=pane.top && target.bottom<=pane.bottom
  })
  await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
  await chooseWorkspacePath(page,repo)
  await prompt.fill('Plan our next release.')
  await prompt.press('Enter')
  await page.locator('#messages').getByText('Prepared the release review.').waitFor({state:'attached'})
  await page.locator('#stop').waitFor({state:'hidden'})
  const original=await id()
  await button('New chat on this document').click()
  await page.waitForFunction(old=>sessionStorage.getItem('workspace.activeSession')!==old,original)
  await page.locator('#body').getByText('Delivery route 35',{exact:true}).waitFor()
  const attached=await id()
  assert.notEqual(original,attached)
  await showSessions(page)
  await getButton(sidebar,'Actions for Webhook Delivery Worker Proposal').click()
  await getButton(page.locator('#session-actions'),'Rename').click()
  await page.locator('#session-name').fill('Retry timing')
  await page.locator('#session-name').press('Enter')
  await getButton(sidebar,'Retry timing').waitFor()
  await button('Close sessions').click()
  const namedChat=getButton(page.getByRole('group',{name:'Attached chats'}),'Retry timing Codex')
  assert.equal(await namedChat.getAttribute('data-matches-title'),null)
  await prompt.fill('Check the queue before rollout.')
  await anchor.click()
  await getButton(page.getByRole('group',{name:'Document review actions'}),'Add to chat').click()
  await button('Find [@1] in document').waitFor()
  await anchor.evaluate(el=>el.scrollIntoView({block:'center'}))
  await expectAnchor()
  await showSessions(page)
  await button('New agent session').click()
  await prompt.fill('Leave this unrelated draft alone')
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='Leave this unrelated draft alone')
  await getButton(sidebar,'Recent designs').press('Enter')
  await design.waitFor()
  await search.fill('woRKer proPosal')
  assert.equal(await design.count(),1)
  assert.match(await design.innerText(),/dispatch · v1 · Workspace draft/)
  assert.match(await design.innerText(),/Last chat · Retry timing/)
  assert.equal(await sidebar.locator('.session-row').count(),0)
  await getButton(sidebar,'1 other chat').press('Enter')
  await sidebar.getByRole('button',{name:/Open Webhook Delivery Worker Proposal in Plan our next release/}).waitFor()
  await shot('results')
  await design.press('Enter')
  await expectAnchor()
  assert.equal(await id(),attached)
  assert.match(await prompt.inputValue(),/Check the queue before rollout/)
  await button('Find [@1] in document').waitFor()
  await shot('restored')
  const pending=getButton(sidebar,'Review 1 pending for Webhook Delivery Worker Proposal')
  await showSessions(page)
  await pending.press('Enter')
  const queue=page.getByRole('region',{name:'Review changes'})
  await queue.getByText(/Apply jitter before retrying/).first().waitFor()
  await shot('pending')
  await getButton(queue,'View document').click()
  await expectAnchor()
  await showSessions(page)
  await button('New agent session').click()
  await page.setViewportSize({width:390,height:844})
  await page.reload()
  await button('Show sessions').click()
  await search.fill('WORKER proposal')
  await design.waitFor()
  await shot('compact-results')
  await design.click()
  await expectAnchor()
  assert.equal(await id(),attached)
  await shot('compact-reading')
  await button('Show sessions').click()
  await pending.click()
  await queue.getByText(/Apply jitter before retrying/).first().waitFor()
  await shot('compact-pending')
  await getButton(queue,'View document').click()
  await button('Show chat').click()
  await button('Find [@1] in document').waitFor()
  assert.match(await prompt.inputValue(),/Check the queue before rollout/)
  await button('Show sessions').click()
  await getButton(sidebar,'1 other chat').click()
  await sidebar.getByRole('button',{name:/Open Webhook Delivery Worker Proposal in Plan our next release/}).click()
  await page.locator('#artifact-title').getByText('Webhook Delivery Worker Proposal',{exact:true}).waitFor()
  assert.equal(await id(),original)
  await button('Show chat').click()
  assert.equal(await prompt.inputValue(),'')
  assert.equal(await button('Find [@1] in document').count(),0)

  // Replace the passage from the original chat. The second chat's saved
  // anchors no longer exist, so opening the renamed design starts at the top.
  await page.setViewportSize({width:1320,height:860})
  await showSessions(page)
  await pending.click()
  await getButton(queue,'Accept all').click()
  await getButton(queue,'Commit version').click()
  await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  await openDocumentAction(page,'Edit Markdown')
  const editor=page.getByRole('dialog',{name:'Edit Markdown',exact:true})
  await editor.getByLabel('Document title').fill('Regional dispatch plan')
  await editor.getByLabel('Markdown source').fill(Array.from({length:50},(_,i)=>
    '## Region '+i+'\n\nSend through the regional relay.').join('\n\n'))
  await getButton(editor,'Review changes').click()
  await getButton(queue,'Accept all').click()
  await getButton(queue,'Commit version').click()
  await page.locator('#version').getByText('Version 3',{exact:true}).waitFor()
  await showSessions(page)
  await button('New agent session').click()
  await page.reload()
  await search.fill('Worker Proposal')
  // A chat may still match the original name independently of the design.
  assert.equal(await design.count(),0)
  await search.fill('no such design or chat')
  await button('Clear search and filters').waitFor()
  await search.fill('regional dispatch')
  await design.waitFor()
  assert.equal(await design.count(),1)
  assert.match(await design.innerText(),/dispatch · v3/)
  assert.equal(await pending.count(),0)
  await getButton(sidebar,'1 other chat').click()
  await getButton(sidebar,'Open Regional dispatch plan in Retry timing').click()
  await page.locator('#artifact-title').getByText('Regional dispatch plan',{exact:true}).waitFor()
  assert.equal(await id(),attached)
  assert.equal(await page.locator('.document .scroll').evaluate(node=>node.scrollTop),0)
  await button('Find [@1] in document').waitFor()
})

test('an unsaved document keeps its title, shared comments and selected agent across chats', {timeout:90_000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-draft-chat-'))
  const repo=join(dir,'backfill')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const shots=process.env.REPO_WORKSPACE_MARKDOWN_SCREENSHOTS
  let browser,server
  t.after(async()=>{
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  })
  await mkdir(repo)
  await writeFile(join(dir,'codex'),harness,{mode:0o700})
  await writeFile(join(dir,'claude'),await readFile(new URL('./fixtures/native-settings.cjs',import.meta.url)),{mode:0o700})
  process.env.PATH=dir+':'+oldPath
  process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
  server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
  await server.listen()
  browser=await chromium.launch({channel:'chrome'})
  const page=await browser.newPage({viewport:{width:1320,height:860}})
  const button=name=>getButton(page,name)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const body=page.locator('#body')
  const sidebar=page.getByRole('navigation',{name:'Sessions'})
  const comments=page.getByRole('region',{name:'Comments'})
  const id=()=>page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
  const row=session=>sidebar.locator('[data-session="'+session+'"]')
  const send=async message=>{
    await prompt.fill(message)
    await button('Send message').click()
    await page.locator('#messages .user .message-body').filter({hasText:message}).waitFor({state:'attached'})
    await page.locator('#stop').waitFor({state:'hidden'})
  }
  await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
  await chooseWorkspacePath(page,repo)
  const original=await id()
  await send('Create a new design.')
  await page.getByRole('heading',{name:'Backfill plan',exact:true}).waitFor()
  const actions=page.getByRole('group',{name:'Document review actions'})
  await body.getByText('Start with the oldest jobs.',{exact:true}).click()
  await getButton(actions,'Comment').click()
  await page.getByRole('textbox',{name:'Comment for the agent'}).fill('Which jobs should go first?')
  await button('Save comment').click()
  await send('Explain the rollout order.')
  await showTranscript(page)
  await page.locator('#messages').getByText('Review the backfill in oldest-first order.',{exact:true}).waitFor()
  await body.getByRole('heading',{name:'Rollout',exact:true}).click()
  await getButton(actions,'Add to chat').click()
  await send('Review this heading.')
  const inDocument=page.getByRole('button',{name:'Read comment on Start with the oldest jobs.',exact:true})
  await inDocument.waitFor()
  assert.equal(await page.locator('.document-reference-highlight').count(),2)
  await inDocument.click()
  const peek=page.getByRole('dialog',{name:'Comment thread',exact:true})
  await peek.getByText('Review the backfill in oldest-first order.',{exact:true}).waitFor()
  await peek.getByText('Agent reply in chat',{exact:true}).waitFor()
  if (shots) await page.screenshot({path:join(shots,'09-draft-comment-desktop.png')})
  await button('Close comment preview').click()
  const ambiguous=['How long is the backfill window?','Should it be split by region?']
  for (const question of ambiguous) {
    await body.getByRole('heading',{name:'Rollout',exact:true}).click()
    await getButton(actions,'Comment').click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill(question)
    await button('Save comment').click()
  }
  await send('Consider both comments.')

  await button('New chat on this document').click()
  await page.waitForFunction(old=>sessionStorage.getItem('workspace.activeSession')!==old,original)
  await body.getByText('Start with the oldest jobs.',{exact:true}).waitFor()
  await showSessions(page)
  await sidebar.getByRole('button',{name:'Backfill plan',exact:true}).waitFor()
  await button('Close sessions').click()
  const attached=await id()
  assert.notEqual(attached,original)
  await page.locator('#agent-settings-trigger:enabled').waitFor({state:'attached'})
  assert.equal(await page.locator('#open').isEnabled(),false)
  assert.equal(await page.locator('#repo').textContent(),'backfill')
  await setHarness(page,'claude')
  await showSessions(page)
  await row(original).click()
  await showSessions(page)
  await row(attached).click()
  assert.equal(await page.locator('#agent-settings-provider').getAttribute('data-harness'),'claude')
  await send('Review the open backfill draft.')
  await showTranscript(page)
  await page.locator('#messages').getByText('Claude received the message.',{exact:true}).waitFor()
  await page.reload()
  await page.getByRole('heading',{name:'Backfill plan',exact:true}).waitFor()
  await showSessions(page)
  await row(attached).waitFor()
  assert.equal(await row(attached).innerText(),'Backfill plan\nbackfill')
  await button('Close sessions').click()
  await page.getByRole('heading',{name:'Backfill plan',exact:true}).waitFor()
  assert.equal(await page.locator('#agent-settings-provider').getAttribute('data-harness'),'claude')
  await page.setViewportSize({width:390,height:844})
  await button('Comments').click()
  const card=comments.locator('.comment-card').filter({hasText:'Which jobs should go first?'})
  await card.getByText('Review the backfill in oldest-first order.',{exact:true}).waitFor()
  for (const question of ambiguous) {
    const open=comments.locator('.comment-card').filter({hasText:question})
    await open.waitFor()
    assert.equal(await open.locator('.comment-reply').count(),0)
  }
  if (shots) await page.screenshot({path:join(shots,'10-shared-draft-comment-compact.png')})
  await getButton(card,'View in chat').click()
  await page.waitForFunction(id=>sessionStorage.getItem('workspace.activeSession')===id,original)
  await page.locator('#messages .chat-item:focus').getByText('Explain the rollout order.',{exact:true}).waitFor()
  assert.equal(await page.locator('.document').isVisible(),false)
})

test('multiple chats across harnesses share document history, comments and code evidence while one chat switches documents', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-multidoc-'))
  const repo=join(dir,'service')
  const specPath='docs/spec.md', rolloutPath='docs/rollout.md', codePath='src/worker.js'
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser, server
  const codexFixture=String.raw`#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const thread='22222222-2222-4222-8222-222222222222'
const send=msg=>console.log(JSON.stringify(msg))
function config(key){
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
function call(name,args={}){
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const {result}=JSON.parse(child.stdout)
  if(result.isError) throw Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start'||method==='thread/resume')send({id,result:{thread:{id:thread}}})
  if(method==='turn/start'){
    try {
      const text=params.input[0].text
      const commentId=text.match(/Comment ID: ([a-f0-9-]{36})/)?.[1]
      const evidenceId=text.match(/Code evidence ID: ([a-f0-9]{64})/)?.[1]
      const state=call('read_artifact')
      const ev=evidenceId
        ? call('inspect_code_evidence',{id:evidenceId})
        : call('capture_code_evidence',{path:'src/worker.js',start_line:1,end_line:1})
      const citation=' '+ev.citation
      call('suggest_changes',{
        base_version_id:state.version,
        operation_id:'codex-edit-'+state.version,
        edits:[{target:'body',value:state.fields.body.replace('Initial spec.','Codex updated spec.'+citation)}],
        ...(commentId ? {comment_replies:[{comment_id:commentId,reply:'Codex addressed your comment with code evidence.'}]} : {}),
      })
      send({id,result:{turn:{id:'codex-turn'}}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply',delta:'Codex staged version 2.'}})
      send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
    } catch(error){send({id,error:{code:-32603,message:error.message}})}
  }
})
`
  const claudeFixture=String.raw`#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const session='33333333-3333-4333-8333-333333333333'
const send=msg=>console.log(JSON.stringify(msg))
const mcpIndex=process.argv.indexOf('--mcp-config')
const serverConfig=JSON.parse(process.argv[mcpIndex+1]).mcpServers.workspace_artifacts
function call(name,args={}){
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}
  const child=spawnSync(serverConfig.command,serverConfig.args,{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const {result}=JSON.parse(child.stdout)
  if(result.isError) throw Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}
send({type:'system',subtype:'init',session_id:session,model:'claude-test',permissionMode:'default',slash_commands:[]})
createInterface({input:process.stdin}).on('line',line=>{
  const msg=JSON.parse(line)
  if(msg.type==='user'){
    const state=call('read_artifact')
    assert.equal(state.version,2)
    assert.match(state.fields.body,/Codex updated spec\./)
    call('suggest_changes',{
      base_version_id:state.version,
      operation_id:'claude-edit-v3',
      edits:[{target:'body',value:state.fields.body+'\nClaude review complete.\n'}],
    })
    send({type:'assistant',session_id:session,message:{id:'claude-reply',content:[{type:'text',text:'Claude staged version 3.'}]}})
    send({type:'result',subtype:'success',is_error:false,session_id:session})
  }
})
`
  try {
    await mkdir(join(repo,'docs'),{recursive:true})
    await mkdir(join(repo,'src'),{recursive:true})
    await writeFile(join(repo,specPath),'# Shared Spec\n\nInitial spec.\n')
    await writeFile(join(repo,rolloutPath),'# Rollout Plan\n\nRollout phase one.\n')
    await writeFile(join(repo,codePath),'export const MAX_ATTEMPTS = 5\n')
    await writeFile(join(dir,'codex'),codexFixture,{mode:0o700})
    await writeFile(join(dir,'claude'),claudeFixture,{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const url='http://127.0.0.1:'+server.httpServer.address().port
    const page=await browser.newPage({viewport:{width:1360,height:860}})
    page.setDefaultTimeout(30_000)

    await page.goto(url)
    await chooseWorkspacePath(page,repo)
    await page.locator('#repo').getByText(basename(repo),{exact:true}).waitFor()

    // Chat 1 (Codex): open docs/spec.md, leave a comment, and commit Version 2 with agent-captured code evidence.
    await getButton(page,'Repository documents').click()
    await page.getByRole('button',{name:/Shared Spec.*docs\/spec\.md/}).click()
    await page.getByRole('heading',{name:'Shared Spec',exact:true}).waitFor()
    const evidenceModal=page.getByRole('dialog',{name:/code evidence/i})

    await page.locator('#body').getByText('Initial spec.',{exact:true}).click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Comment',exact:true}).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill('Cite worker max attempts.')
    await page.getByRole('button',{name:'Save comment',exact:true}).click()

    await page.getByRole('textbox',{name:'Message'}).fill('Update spec using')
    await getButton(page,'Send message').click()
    await page.getByText('Codex staged version 2.',{exact:true}).waitFor({state:'attached'})
    await page.locator('#document-changes').click()
    await getButton(page,'Accept all').click()
    await getButton(page,'Commit version').click()
    await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()

    // Attach Chat 2 (Claude Code!) to the SAME Document via "New chat on this document".
    const originalSession=await page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
    await page.getByRole('button',{name:'New chat on this document',exact:true}).click()
    await page.waitForFunction(id=>sessionStorage.getItem('workspace.activeSession')!==id,originalSession)
    await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
    await setHarness(page,'claude')
    await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()

    // Verify Chat 2 sees shared version history, comments, Codex's addressed reply, and captured code evidence!
    await getButton(page,'Version history').click()
    await page.getByRole('button',{name:/^Version 2/}).waitFor()
    await page.getByRole('button',{name:/^Version 1/}).waitFor()
    await getButton(page,'Version history').click()

    await page.getByRole('button',{name:/Source 1, src\/worker\.js/}).click()
    await getButton(page,'Open code evidence').click()
    await evidenceModal.getByText('export const MAX_ATTEMPTS = 5',{exact:true}).waitFor()
    await getButton(page,'Close code evidence').click()

    await getButton(page,'Comments').click()
    await page.getByText('Cite worker max attempts.',{exact:true}).waitFor()
    await page.getByText('Codex addressed your comment with code evidence.',{exact:true}).waitFor()
    await getButton(page,'Resolve').click()
    await page.getByText('Comment resolved.',{exact:true}).waitFor()
    await page.locator('#close-comments').click()

    // Claude Code proposes Version 3 on the SAME document.
    await page.getByRole('textbox',{name:'Message'}).fill('Review with Claude.')
    await getButton(page,'Send message').click()
    await page.getByText('Claude staged version 3.',{exact:true}).waitFor({state:'attached'})
    await page.locator('#document-changes').click()
    await getButton(page,'Accept all').click()
    await getButton(page,'Commit version').click()
    await page.locator('#version').getByText('Version 3',{exact:true}).waitFor()
    await page.locator('#body').getByText('Claude review complete.',{exact:true}).waitFor()
    const screenshots=process.env.REPO_WORKSPACE_MARKDOWN_SCREENSHOTS
    if (screenshots) await page.screenshot({path:join(screenshots,'07-shared-chats.png')})

    // Switch back to Chat 1 (Codex) via the attached chat chip -> sees Version 3 immediately!
    await page.locator('#document-chats button').filter({hasText:'Codex'}).click()
    await page.locator('#version').getByText('Version 3',{exact:true}).waitFor()
    await page.locator('#body').getByText('Claude review complete.',{exact:true}).waitFor()

    // In Chat 1 (same chat!), open a SECOND repository document docs/rollout.md without error!
    await getButton(page,'Repository documents').click()
    await page.getByRole('button',{name:/Rollout Plan.*docs\/rollout\.md/}).click()
    await page.getByRole('heading',{name:'Rollout Plan',exact:true}).waitFor()
    await page.locator('#body').getByText('Rollout phase one.',{exact:true}).waitFor()

    // Reference passage from Rollout Plan, then switch back to Shared Spec and verify clicking [@1] switches back!
    await page.locator('#body').getByText('Rollout phase one.',{exact:true}).click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Add to chat',exact:true}).click()
    await getButton(page,'Repository documents').click()
    await page.getByRole('button',{name:/Shared Spec.*docs\/spec\.md/}).click()
    await page.getByRole('heading',{name:'Shared Spec',exact:true}).waitFor()
    await page.getByRole('button',{name:'Find [@1] in document',exact:true}).click()
    await page.getByRole('heading',{name:'Rollout Plan',exact:true}).waitFor()
    await page.setViewportSize({width:390,height:844})
    await page.reload()
    await getButton(page,'Show chat').click()
    await page.getByRole('button',{name:'Find [@1] in document',exact:true}).click()
    await getButton(page,'Close chat').waitFor({state:'hidden'})
    await page.getByRole('heading',{name:'Rollout Plan',exact:true}).waitFor()
    await page.locator('#body').getByText('Rollout phase one.',{exact:true}).waitFor()
    if (screenshots) await page.screenshot({path:join(screenshots,'08-rollout-after-reload.png')})
  } finally {
    await browser?.close()
    await server?.close()
    if(oldPath===undefined) delete process.env.PATH
    else process.env.PATH=oldPath
    if(oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('Git review scopes Markdown discovery, comparison and terminal handoff to the selected package', {timeout:90_000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-markdown-git-'))
  const repo=join(dir,"monorepo's checkout"), workspace=join(repo,'packages','billing app')
  const relative="-owner's plan.md", path=join(workspace,relative)
  const branch="feature/owner's-plan"
  const body='\n\n```workspace-diagram\n{"id":"retry-flow","nodes":[{"id":"worker","label":"Worker"}],"edges":[]}\n```\n'
  const source=count=>'# Retry worker design\n\nThe worker retries '+count+' times.'+body
  const oldEnv={path:process.env.PATH,data:process.env.REPO_WORKSPACE_WEB_DATA}
  const shots=process.env.REPO_WORKSPACE_MARKDOWN_SCREENSHOTS
  let server,browser,page
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim()
  try {
    await mkdir(join(workspace,'RFC drafts'),{recursive:true})
    await mkdir(join(workspace,'library'),{recursive:true})
    await mkdir(join(repo,'packages','shipping'))
    const sibling='packages/shipping/README.md'
    await writeFile(join(repo,sibling),'# Shipping design\n')
    await writeFile(join(repo,relative),'# Root decoy\nRoot HEAD content.\n')
    await writeFile(join(repo,'.gitignore'),'ignored/\n')
    await writeFile(join(workspace,'.gitignore'),'private *.md\n')
    await writeFile(join(workspace,'RFC drafts','overview.markdown'),'# Preferred architecture\n')
    await writeFile(path,source('two'))
    // A search result can be outside the first page. Git skips unrelated
    // source files and workspace discovery reads only the Markdown titles.
    for(let batch=0;batch<10;batch++) {
      await Promise.all(Array.from({length:125},(_,index)=>{
        const n=batch*125+index
        return writeFile(join(workspace,'library',n<80?'document-'+n+'.md':'source-'+n+'.ts'),
          n<80?'# Library design '+n+'\n':'export {}\n')
      }))
    }
    git('init','--quiet','-b',branch)
    git('config','user.name','Workspace Git fixture')
    git('config','user.email','fixture@example.invalid')
    git('config','commit.gpgsign','false')
    git('config','core.hooksPath','/dev/null')
    git('add','.')
    git('commit','--quiet','-m','Add monorepo designs')
    const baseline=git('rev-parse','HEAD')
    await mkdir(join(workspace,'ignored'))
    await writeFile(join(workspace,'ignored','ignored.md'),'# Ignore me\n')
    await writeFile(join(workspace,'private design.md'),'# Private design\n')
    await writeFile(join(workspace,'RFC drafts','new draft.md'),'# Untracked rollout\n\nA local draft.\n')
    await symlink(join(repo,relative),join(workspace,'linked.md'))
    await writeFile(path,source('three'))
    await writeFile(join(dir,'codex'),harness,{mode:0o700})
    process.env.PATH=dir+':'+oldEnv.path
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5277,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    page=await browser.newPage({viewport:{width:1280,height:820}})
    page.setDefaultTimeout(15_000)
    const url='http://127.0.0.1:'+server.httpServer.address().port
    await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:url})
    await page.goto(url)
    await chooseWorkspacePath(page,workspace)
    const indicator=page.locator('#repository-git-status')
    await indicator.getByText(branch+' · Dirty').waitFor()
    if(shots) await page.screenshot({path:join(shots,'09-branch-status.png')})
    await getButton(page,'Repository documents').click()
    const picker=page.getByRole('dialog',{name:'Repository documents'})
    const search=picker.getByLabel('Find by title or path')
    const rows=picker.getByRole('list',{name:'Markdown documents'}).getByRole('button')
    await getButton(picker,'More documents').waitFor()
    assert.equal(await rows.count(),60)
    await getButton(picker,'More documents').click()
    assert.ok(await rows.count()>80)
    await search.fill('private design')
    await picker.getByText('No titles or paths match your search.').waitFor()
    await search.fill('linked')
    await picker.getByText('No titles or paths match your search.').waitFor()
    await search.fill('root decoy')
    await picker.getByText('No titles or paths match your search.').waitFor()
    await search.fill('ignore me')
    await picker.getByText('No titles or paths match your search.').waitFor()
    await search.fill('Library design 79')
    await rows.getByText('Library design 79',{exact:true}).waitFor()
    await search.fill('')
    await picker.getByText('Preferred folders',{exact:true}).click()
    await picker.getByLabel('One workspace-relative folder per line').fill('RFC drafts\n.')
    await getButton(picker,'Save folders').click()
    await picker.getByText('Preferred folders saved.',{exact:true}).waitFor()
    assert.match(await rows.first().innerText(),/RFC drafts\//)
    assert.match(await rows.nth(1).innerText(),/Preferred architecture/)
    if(shots) await page.screenshot({path:join(shots,'10-preferred-folders.png')})
    await search.fill(relative)
    await rows.getByText('Retry worker design',{exact:true}).click()
    await page.getByRole('heading',{name:'Retry worker design',exact:true}).waitFor()
    await page.getByRole('textbox',{name:'Message'}).fill('Propose a retry limit.')
    await getButton(page,'Send message').click()
    await page.getByText('Proposed the retry limit.',{exact:true}).waitFor({state:'attached'})
    await page.locator('#document-changes').click()
    const queue=page.getByRole('region',{name:'Review changes'})
    await getButton(queue,'Accept all').click()
    await getButton(queue,'Commit version').click()
    await queue.waitFor({state:'hidden'})
    assert.equal(await readFile(path,'utf8'),source('three'))

    await page.setViewportSize({width:390,height:780})
    await openDocumentAction(page,'Save to repository')
    const save=page.getByRole('dialog',{name:'Save to repository'})
    await getButton(save,'Review diff').click()
    const diff=save.getByRole('region',{name:'Markdown diff'})
    await diff.getByText('− The worker retries three times.',{exact:true}).waitFor()
    await diff.getByText('+ The worker retries five times.',{exact:true}).waitFor()
    await getButton(save,'HEAD').click()
    await diff.getByText('− The worker retries two times.',{exact:true}).waitFor()
    await save.getByText('HEAD ('+baseline.slice(0,8)+') → workspace version 2',{exact:true}).waitFor()
    assert.equal(await diff.getByText('Root HEAD content.').count(),0)
    if(shots) await page.screenshot({path:join(shots,'11-head-comparison-compact.png')})
    assert.equal(git('rev-parse','HEAD'),baseline)
    assert.equal(git('diff','--cached','--name-only'),'')

    await writeFile(path,source('four'))
    await getButton(save,'Save Markdown').click()
    const conflict=page.getByRole('dialog',{name:'Reconcile repository edits'})
    await conflict.getByText('The file changed while you were saving.',{exact:false}).waitFor()
    assert.equal(await readFile(path,'utf8'),source('four'))
    await getButton(conflict,'Review diff').click()
    const conflictDiff=conflict.getByRole('region',{name:'Markdown diff'})
    await conflictDiff.getByText('− The worker retries four times.',{exact:true}).waitFor()
    await getButton(conflict,'HEAD').click()
    await conflictDiff.getByText('− The worker retries two times.',{exact:true}).waitFor()
    if(shots) await page.screenshot({path:join(shots,'13-conflict-head-comparison.png')})
    await getButton(conflict,'Keep workspace version').click()
    await save.getByText('Reconciliation recorded.',{exact:false}).waitFor()
    assert.equal(await readFile(path,'utf8'),source('four'))
    await getButton(save,'Save Markdown').click()
    await save.getByText('Saved version 2 to '+relative+'.',{exact:true}).waitFor()
    assert.equal(await readFile(path,'utf8'),expectPortable(source('five'),[
      'flowchart TD','  n0["Worker"]',
    ]))
    assert.equal(git('rev-parse','HEAD'),baseline)
    assert.equal(git('diff','--cached','--name-only'),'')
    assert.equal(await readFile(join(repo,relative),'utf8'),'# Root decoy\nRoot HEAD content.\n')
    await save.getByText('Git handoff',{exact:true}).click()
    await getButton(save,'Copy Git commands').click()
    await save.getByText('Copied to clipboard.',{exact:true}).waitFor()
    const commands=await page.evaluate(()=>navigator.clipboard.readText())
    assert.match(commands,/--literal-pathspecs add -- '-owner'\\''s plan\.md'/)
    await getButton(save,'Copy PR command').click()
    await save.getByText('Copied to clipboard.',{exact:true}).waitFor()
    const pr=await page.evaluate(()=>navigator.clipboard.readText())
    assert.match(pr,/billing app' && gh pr create --web$/)
    if(shots) await page.screenshot({path:join(shots,'12-optional-handoff-compact.png')})
    await writeFile(join(repo,sibling),'# Shipping changes staged elsewhere\n')
    git('add','--',sibling)
    execFileSync('/bin/sh',['-ec',commands],{cwd:dir,stdio:'pipe'})
    assert.equal(git('show','--format=','--name-only','HEAD'),'packages/billing app/'+relative)
    assert.equal(git('diff','--cached','--name-only'),sibling)
    git('reset','--',sibling)
    git('restore','--',sibling)
    await getButton(save,'Close repository save').click()

    await page.setViewportSize({width:1280,height:820})
    git('checkout','--detach','--quiet')
    await showComposerTools(page)
    await indicator.click()
    await indicator.getByText(/Detached HEAD at [a-f0-9]{8} · Dirty/).waitFor()
    await getButton(page,'Close document').click()
    await getButton(page,'New agent session').click()
    await chooseWorkspacePath(page,workspace)
    await getButton(page,'Repository documents').click()
    await picker.getByLabel('Find by title or path').fill('Untracked rollout')
    await rows.getByText('Untracked rollout',{exact:true}).click()
    await page.getByRole('heading',{name:'Untracked rollout',exact:true}).waitFor()
    await openDocumentAction(page,'Save to repository')
    await getButton(save,'Review diff').click()
    await save.getByText('No differences from Working tree.',{exact:true}).waitFor()
    await getButton(save,'HEAD').click()
    await save.getByText('This path is absent from HEAD.',{exact:false}).waitFor()
    await diff.getByText('+ A local draft.',{exact:false}).waitFor()
    await getButton(save,'Close repository save').click()
    await getButton(page,'Close document').click()

    await getButton(page,'New agent session').click()
    await chooseWorkspacePath(page,workspace)
    await page.getByRole('textbox',{name:'Message'}).fill('Create a new design.')
    await getButton(page,'Send message').click()
    await page.getByRole('heading',{name:'Backfill plan',exact:true}).waitFor()
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    await openDocumentAction(page,'Save to repository')
    const newPath=save.getByLabel('New Markdown path')
    await newPath.waitFor()
    assert.equal(await newPath.inputValue(),'RFC drafts/backfill-plan.md')
    await newPath.fill('private new.md')
    await getButton(save,'Save Markdown').click()
    await save.getByText('Git ignores this Markdown path.',{exact:false}).waitFor()
    await assert.rejects(readFile(join(workspace,'private new.md')),{code:'ENOENT'})
    await newPath.fill('RFC drafts/backfill-plan.md')
    await getButton(save,'Save Markdown').click()
    await save.getByText('Saved version 1 to RFC drafts/backfill-plan.md.',{exact:true}).waitFor()
    await getButton(save,'Close repository save').click()
    await getButton(page,'Close document').click()

    const plain=join(dir,'plain folder')
    await mkdir(plain)
    await writeFile(join(plain,'README.markdown'),'# Plain Markdown\n\nLocal text.\n')
    await getButton(page,'New agent session').click()
    await chooseWorkspacePath(page,plain)
    await getButton(page,'Repository documents').click()
    await rows.getByText('Plain Markdown',{exact:true}).click()
    await page.getByRole('heading',{name:'Plain Markdown',exact:true}).waitFor()
    assert.equal(await indicator.isVisible(),false)
    await openDocumentAction(page,'Save to repository')
    await getButton(save,'Review diff').click()
    await save.getByText('No differences from Working tree.',{exact:true}).waitFor()
    assert.equal(await getButton(save,'HEAD').isVisible(),false)
  } catch(error) {
    if(shots && page) await page.screenshot({path:join(shots,'git-context-failure.png')})
    throw error
  } finally {
    await browser?.close()
    await server?.close()
    if(oldEnv.path===undefined) delete process.env.PATH
    else process.env.PATH=oldEnv.path
    if(oldEnv.data===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldEnv.data
    await rm(dir,{recursive:true,force:true})
  }
})

test('canvas diagram edits commit together and survive history, reload, and a portable save', {timeout:120_000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-portable-diagram-'))
  const repo=join(dir,'delivery')
  const path=join(repo,'delivery.md')
  const shots=process.env.PORTABLE_DIAGRAM_SCREENSHOTS
  const oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server,page
  const graph={id:'routing',title:'Event routing',nodes:[
    {id:'api',label:'Ingest API',kind:'service',position:[125,73]},
    {id:'queue',label:'Jobs queue',kind:'queue'},
    {id:'store',label:'Delivery store',kind:'database'},
    {id:'partner',label:'Legacy partner',kind:'external'},
  ],edges:[
    {id:'dispatch',from:'api',to:'queue',label:'Dispatch'},
    {id:'write',from:'queue',to:'store',label:'Write event'},
    {id:'legacy',from:'partner',to:'api',label:'Legacy call'},
    {id:'unused',from:'partner',to:'store',label:'Unused delivery'},
  ],groups:[
    {id:'trusted',label:'Processing boundary',nodes:['api','queue']},
    {id:'storage',label:'Storage boundary',nodes:['store']},
  ],layout:{main_path:['dispatch','write']}}
  const original=['# Delivery architecture','','Deliver events asynchronously.','','```workspace-diagram',JSON.stringify(graph),'```',''].join('\n')
  const getGraph=content=>{
    const encoded=content.match(/<!-- repo-workspace-diagram:v1 ([\w-]+) -->/g)
    assert.equal(encoded?.length,1)
    const source=Buffer.from(encoded[0].split(' ')[2],'base64url').toString('utf8')
    return JSON.parse(source.split('\n')[1])
  }
  const start=async(name,width)=>{
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,name)
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    page=await browser.newPage({viewport:{width,height:840},hasTouch:true})
    page.setDefaultTimeout(15_000)
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    await chooseWorkspacePath(page,repo)
    await getButton(page,'Repository documents').click()
    await page.getByRole('button',{name:/Delivery architecture.*delivery\.md/}).click()
    await page.getByRole('heading',{name:'Delivery architecture',exact:true}).waitFor()
  }
  const figure=()=>page.locator('#body [data-diagram-id="routing"]')
  const node=id=>figure().locator('[data-diagram-kind="node"][data-diagram-element="'+id+'"]')
  const edge=id=>figure().locator('[data-diagram-kind="edge"][data-diagram-element="'+id+'"]')
  const editor=()=>page.getByRole('dialog',{name:'Edit diagram · Event routing'})
  const edit=async()=>{
    await getButton(figure(),'Edit diagram Event routing').click()
    await editor().waitFor()
    return editor()
  }
  const part=(id,scope=editor())=>scope.locator('[data-diagram-element="'+id+'"]')
  const shape=(id,scope)=>part(id,scope).locator('[data-diagram-anchor]')
  const select=async id=>shape(id).click()
  const rename=async(id,label,gesture='keyboard')=>{
    if (gesture==='pointer') await shape(id).dblclick()
    else await part(id).press('F2')
    const input=editor().getByRole('textbox',{name:/^(Node|Edge) label$/})
    await input.fill(label)
    await input.press('Enter')
  }
  const call=(name,args={})=>page.evaluate(async ({name,args})=>{
    const {invoke}=await import('/src/transport.js')
    return invoke(name,{sessionId:sessionStorage.getItem('workspace.activeSession'),...args})
  },{name,args})
  const center=(id,scope)=>shape(id,scope).evaluate(rect=>{
    const {x,y,width,height}=rect.getBBox()
    return [x+width/2,y+height/2]
  })
  const blankPoint=canvas=>canvas.locator('.workspace-diagram-stage > svg').evaluate(el=>{
    const stage=el.parentElement
    stage.scrollTop=stage.scrollHeight
    stage.scrollLeft=0
    const {left,top}=stage.getBoundingClientRect()
    for (const offsetY of [48,90,130]) {
      for (const offsetX of [120,60,210]) {
        const x=left+offsetX, y=top+stage.clientHeight-offsetY
        if ([-22,0,22].every(dx=>[-15,0,15].every(dy=>document.elementFromPoint(x+dx,y+dy)===el))) return {x,y}
      }
    }
    throw new Error('No clear placement point in the visible canvas')
  })
  const capture=async name=>{
    if (shots) await page.screenshot({path:join(shots,name+'.png')})
  }
  const commit=async()=>{
    await getButton(editor(),'Commit version').click()
    await editor().waitFor({state:'hidden'})
  }
  const save=async()=>{
    await openDocumentAction(page,'Save to repository')
    const dialog=page.getByRole('dialog',{name:'Save to repository'})
    await getButton(dialog,'Save Markdown').click()
    await dialog.getByText(/Saved version .* delivery\.md/).waitFor()
    await getButton(dialog,'Close repository save').click()
    return readFile(path,'utf8')
  }
  try {
    await mkdir(repo)
    execFileSync('git',['init','--quiet',repo])
    await writeFile(path,original)
    browser=await chromium.launch({channel:'chrome'})
    await start('first-data',1280)
    await figure().locator('.workspace-diagram-group').first().waitFor()
    assert.deepEqual(await figure().locator('.workspace-diagram-group-label').allTextContents(),
      ['Processing boundary','Storage boundary'])
    assert.equal(await node('api').locator('[data-diagram-node-kind="service"]').count(),1)
    assert.equal(await node('partner').locator('[data-diagram-node-kind="external"]').count(),1)
    await edge('dispatch').locator('[data-diagram-anchor]').click()
    await getButton(page.getByRole('group',{name:'Document review actions'}),'Comment').click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill('Which route carries deliveries?')
    await getButton(page,'Save comment').click()
    await page.locator('.document-feedback-badge').waitFor()

    const initial=await call('snapshot')
    const pending=await call('suggest',{base:initial.version,op:'canvas-agent-title',
      edits:[{target:'title',value:'Agent delivery architecture'}]})
    await getButton(page,'Changes').waitFor()

    let canvas=await edit()
    const tools=canvas.getByRole('group',{name:'Diagram tools'})
    const actions=canvas.getByRole('group',{name:'Selection actions'})
    const add=()=>getButton(tools,'Add box')
    const connect=()=>getButton(tools,'Connect')
    const selectTool=()=>getButton(tools,'Select')
    const handle=()=>getButton(canvas,'Connect from selected box')
    const labelInput=()=>canvas.getByRole('textbox',{name:'Node label'})
    const arrowPreview=canvas.locator('.diagram-connection-preview')
    assert.deepEqual((await tools.getByRole('button').allTextContents()).map(label=>label.trim()),['Select','Add box','Connect'])
    assert.equal(await selectTool().getAttribute('aria-pressed'),'true')
    assert.equal(await actions.count(),0)
    assert.equal(await connect().isEnabled(),true)
    await capture('00-editor-desktop')
    assert.equal(await getButton(canvas,'Commit version').isDisabled(),true)
    await select('api')
    await getButton(canvas,'Move').click()
    assert.equal(await part('api').evaluate(node=>node.classList.contains('moving-node-target')),true)
    await part('api').press('ArrowRight')
    await add().press('Enter')
    assert.equal(await add().getAttribute('aria-pressed'),'true')
    assert.equal(await page.evaluate(()=>document.activeElement.tagName),'svg')
    await page.keyboard.press('Enter')
    await labelInput().fill('Temporary node')
    await labelInput().press('Enter')
    assert.equal(await selectTool().getAttribute('aria-pressed'),'true')
    await connect().press('Enter')
    await page.keyboard.press('Enter')
    assert.equal(await part('api').getAttribute('aria-pressed'),'true')
    await page.keyboard.press('Tab')
    await arrowPreview.waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await arrowPreview.count(),0)
    assert.equal(await actions.count(),0)
    assert.equal(await selectTool().getAttribute('aria-pressed'),'true')

    await select('api')
    let point=await blankPoint(canvas)
    await page.mouse.click(point.x,point.y)
    assert.equal(await actions.count(),0)
    await add().click()
    point=await blankPoint(canvas)
    await page.mouse.click(point.x,point.y)
    await labelInput().fill('Pointer box')
    await labelInput().press('Enter')
    await page.setViewportSize({width:390,height:844})
    await add().tap()
    const touchPoint=await blankPoint(canvas)
    await page.touchscreen.tap(touchPoint.x,touchPoint.y)
    await labelInput().fill('Touch box')
    await labelInput().press('Enter')
    const touchBox=getButton(canvas,'Touch box')
    await handle().tap()
    await touchBox.tap()
    const loop=canvas.getByRole('button',{name:'Touch box → Touch box',exact:true})
    await loop.waitFor()
    await getButton(canvas,'Delete').tap()
    await connect().tap()
    await shape('api').tap()
    await shape('queue').tap({position:{x:8,y:8}})
    const connection=getButton(canvas,'Ingest API → Jobs queue')
    await connection.waitFor()
    await capture('00b-touch-connection-compact')
    await connection.press('Delete')
    await part('api').press('Enter')
    await page.keyboard.press('Tab')
    await handle().locator(':scope:focus').waitFor()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await connection.waitFor()

    await touchBox.scrollIntoViewIfNeeded()
    const touchBoxId=await touchBox.getAttribute('data-diagram-element')
    const touchStart=await center(touchBoxId)
    const touchBounds=await shape(touchBoxId).boundingBox()
    const touch=await page.context().newCDPSession(page)
    const contact={x:Math.round(touchBounds.x+touchBounds.width/2),y:Math.round(touchBounds.y+touchBounds.height/2),id:1}
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[contact]})
    for (const dx of [12,24,36]) {
      await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...contact,x:contact.x+dx}]})
    }
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    await touch.detach()
    assert.notDeepEqual(await center(touchBoxId),touchStart)
    assert.equal(await touchBox.getAttribute('aria-pressed'),'true')

    const nodes=canvas.locator('[data-diagram-kind="node"]')
    while (await nodes.count()>1) {
      const count=await nodes.count()
      await nodes.last().press('Delete')
      assert.equal(await nodes.count(),count-1)
    }
    await nodes.first().press('Delete')
    assert.equal(await nodes.count(),1)
    assert.equal(await getButton(actions,'Delete').isDisabled(),true)
    await getButton(canvas,'Cancel').click()
    await canvas.waitFor({state:'hidden'})
    assert.deepEqual(await call('list_versions'),[initial.version])
    assert.equal(await figure().getByRole('button',{name:'Temporary node'}).count(),0)

    await page.setViewportSize({width:1280,height:840})
    canvas=await edit()
    await add().click()
    const blank=await blankPoint(canvas)
    await page.mouse.move(blank.x-22,blank.y-15)
    await page.mouse.down()
    await page.mouse.move(blank.x+22,blank.y+15,{steps:5})
    const footprint=rect=>{
      const {x,y,width,height}=rect.getBBox()
      return [x,y,width,height]
    }
    const outlined=await canvas.locator('.diagram-draw-box').evaluate(footprint)
    await capture('01-drawing-box-desktop')
    await page.mouse.up()
    const label=canvas.getByRole('textbox',{name:'Node label'})
    await label.waitFor()
    await capture('01b-inline-label-desktop')
    await label.fill('Audit #Store')
    await label.press('Enter')
    const audit=canvas.getByRole('button',{name:'Audit #Store',exact:true})
    const auditId=await audit.getAttribute('data-diagram-element')
    assert.deepEqual(await shape(auditId).evaluate(footprint),outlined)
    await canvas.getByLabel('Node kind').selectOption('database')
    await canvas.getByLabel('Group').selectOption('storage')
    await select(auditId)
    const beforeMove=await center(auditId)
    const auditBox=await shape(auditId).boundingBox()
    await page.mouse.move(auditBox.x+auditBox.width/2,auditBox.y+auditBox.height/2)
    await page.mouse.down()
    await page.mouse.move(auditBox.x+auditBox.width/2+20,auditBox.y+auditBox.height/2-18,{steps:5})
    await page.mouse.up()
    assert.notDeepEqual(await center(auditId),beforeMove)
    const pointerPosition=await center(auditId)
    await getButton(canvas,'Move').click()
    await part(auditId).press('ArrowRight')
    await part(auditId).press('Enter')
    assert.deepEqual(await center(auditId),[pointerPosition[0]+12,pointerPosition[1]])

    await connect().click()
    await select('queue')
    assert.equal(await part('queue').getAttribute('aria-pressed'),'true')
    await shape(auditId).hover({position:{x:10,y:8}})
    await arrowPreview.waitFor()
    assert.equal(await part(auditId).evaluate(node=>node.classList.contains('diagram-connection-target')),true)
    await capture('01c-connection-preview-desktop')
    await shape(auditId).click({position:{x:10,y:8}})
    const newEdge=canvas.locator('[data-diagram-kind="edge"][aria-pressed="true"]')
    const newEdgeId=await newEdge.getAttribute('data-diagram-element')
    assert.equal(await newEdge.getAttribute('aria-label'),'Jobs queue → Audit #Store')
    assert.equal(await newEdge.locator('.workspace-diagram-edge-badge').count(),0)
    await rename(newEdgeId,'Audit | Write','pointer')
    await rename('queue','Dispatch queue')
    await select('dispatch')
    await getButton(canvas,'Change target').click()
    await select(auditId)
    await select('write')
    await getButton(canvas,'Change source').click()
    await part('api').press('Enter')
    await select('write')
    await getButton(canvas,'Change source').click()
    await part('queue').press('Enter')

    await page.setViewportSize({width:390,height:844})
    await select('api')
    await canvas.locator('.workspace-diagram-stage').evaluate(stage=>{stage.scrollTop=stage.scrollHeight})
    await getButton(canvas,'Rename').click()
    const scrolledLabel=canvas.getByRole('textbox',{name:'Node label'})
    assert.equal(await scrolledLabel.evaluate(input=>{
      const bounds=input.getBoundingClientRect()
      return document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2)===input
    }),true)
    await scrolledLabel.press('Escape')
    await select('unused')
    await part('unused').press('Delete')
    await select('partner')
    await getButton(canvas,'Delete').click()
    await select(auditId)
    await capture('02-draft-compact')
    assert.deepEqual(await call('list_versions'),[initial.version])
    assert.equal((await call('snapshot')).fields.body,initial.fields.body)
    await commit()

    const committed=await call('snapshot')
    assert.deepEqual(await call('list_versions'),[initial.version+1,initial.version])
    assert.deepEqual(committed.pending.map(item=>item.id),[pending.proposal_id])
    assert.ok(committed.fields.body.includes('Deliver events asynchronously.'))
    await edge('dispatch').waitFor()
    assert.match(await edge('dispatch').getAttribute('aria-description'),/Ingest API → Audit #Store/)
    await page.locator('.document-feedback-badge').waitFor()
    assert.equal(await node('partner').count(),0)
    assert.equal(await edge('legacy').count(),0)
    assert.equal(await edge('unused').count(),0)

    await page.reload()
    const documentButton=page.getByRole('button',{name:'Document',exact:true,expanded:false})
    if (await documentButton.isVisible()) await documentButton.click()
    await figure().waitFor()
    const history=page.getByRole('region',{name:'Version history'})
    await getButton(page,'Version history').click()
    await getButton(history,'Compare versions').click()
    const comparison=page.getByRole('dialog',{name:'Compare versions',exact:true})
    await part('partner',comparison.locator('.removed')).waitFor()
    await part(auditId,comparison.locator('.added')).waitFor()
    await page.keyboard.press('Escape')
    await comparison.waitFor({state:'hidden'})
    await getButton(page,'Version history').click()
    await getButton(history,'Version '+initial.version).click()
    await node('partner').waitFor()
    assert.equal(await node(auditId).count(),0)
    await getButton(page,'Back to latest').click()
    await node(auditId).waitFor()
    await capture('03-saved-document-compact')
    const published=await save()
    assert.match(published,/```mermaid\n---\ntitle: "Event routing"/)
    assert.match(published,/subgraph g1\["Storage boundary"\]/)
    assert.match(published,/Audit #35;Store/)
    assert.doesNotMatch(published,/```workspace-diagram/)
    const firstGraph=getGraph(published)
    assert.deepEqual(firstGraph.nodes.find(item=>item.id==='api'),graph.nodes[0])
    assert.deepEqual(firstGraph.groups[1].nodes,['store',auditId])
    assert.deepEqual(firstGraph.edges.find(item=>item.id==='dispatch'),
      {id:'dispatch',from:'api',to:auditId,label:'Dispatch'})
    assert.deepEqual(firstGraph.edges.find(item=>item.id===newEdgeId),
      {id:newEdgeId,from:'queue',to:auditId,label:'Audit | Write'})
    assert.ok(!firstGraph.layout?.main_path?.length)
    if (shots) await writeFile(join(shots,'portable-routing.md'),published)

    canvas=await edit()
    await rename('api','Stale label')
    const newer={base:committed.version,operation:'canvas-peer-edit',
      body:committed.fields.body.replace('Deliver events asynchronously.','Deliver events in order.')}
    assert.equal(await call('commit_diagram_edit',newer),committed.version+1)
    assert.equal(await call('commit_diagram_edit',newer),committed.version+1)
    await getButton(canvas,'Commit version').click()
    await canvas.getByText('The document changed. Close the editor and reopen the latest diagram.').waitFor()
    await capture('04-conflict-compact')
    assert.equal(await getButton(canvas,'Commit version').isDisabled(),true)
    assert.equal(await part('api').getAttribute('data-diagram-label'),'Stale label')
    await getButton(canvas,'Close editor').click()
    await canvas.waitFor({state:'hidden'})
    assert.equal(await node('api').getAttribute('data-diagram-label'),'Ingest API')
    await page.locator('#body').getByText('Deliver events in order.',{exact:true}).waitFor()
    assert.deepEqual(await call('list_versions'),[committed.version+1,committed.version,initial.version])

    await page.close()
    await server.close()

    await start('fresh-data',1280)
    assert.deepEqual(await node('api').locator('[data-diagram-anchor]').evaluate(rect=>{
      const {x,y,width,height}=rect.getBBox()
      return [x+width/2,y+height/2]
    }),[125,73])
    assert.equal(await node(auditId).locator('[data-diagram-node-kind="database"]').count(),1)
    assert.match(await edge('dispatch').getAttribute('aria-description'),/Ingest API → Audit #Store/)
    if (shots) {
      await page.screenshot({path:join(shots,'04-fresh-repository-reopen.png')})
    }
    canvas=await edit()
    await select('dispatch')
    await getButton(canvas,'Change target').click()
    await select('queue')
    await commit()
    const savedAgain=await save()
    const reopenedGraph=getGraph(savedAgain)
    assert.deepEqual(reopenedGraph.nodes,firstGraph.nodes)
    assert.deepEqual(reopenedGraph.groups,firstGraph.groups)
    assert.equal(reopenedGraph.edges.find(item=>item.id==='dispatch').to,'queue')
    canvas=await edit()
    await part('dispatch').press('F2')
    const edgeLabel=canvas.getByRole('textbox',{name:'Edge label'})
    await edgeLabel.fill('Send for delivery')
    await commit()
    assert.equal(await edge('dispatch').getAttribute('data-diagram-label'),'Send for delivery')
    assert.equal(execFileSync('git',['status','--porcelain'],{cwd:repo,encoding:'utf8'}).trim(),'?? delivery.md')
  } finally {
    await browser?.close()
    await server?.close()
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

test('document history compares, stages restore and source changes, and navigates long historical and live Markdown', {timeout:120_000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-history-tools-'))
  const repo=join(dir,'repo')
  const shots=process.env.DOCUMENT_HISTORY_SCREENSHOTS
  const previous=process.env.REPO_WORKSPACE_WEB_DATA
  let server,browser,page
  const source=[
    '', '## Overview', '', 'Retry budget is 2.', '', 'Inspect the queue **backlog** before rollout.', '',
    ...Array.from({length:18},(_,index)=>['## Check '+(index+1),'','Review the deployment gates for this stage.','']).flat(),
    '## Rollout risk', '', 'A queue backlog may postpone release.', '', '### Recovery', '',
    'Measure queue backlog after recovery.', '',
  ].join('\n')
  const title='Delivery RFC'
  const laterTitle='Delivery RFC · Updated'
  const path=join(repo,'delivery.md')
  const sourceTwo=source.replace('Retry budget is 2.','Retry budget is 4.')
  const sourceThree=sourceTwo.replace('Retry budget is 4.','Retry budget is 6.')
  try {
    await mkdir(repo)
    execFileSync('git',['init','--quiet',repo])
    await writeFile(path,'# '+title+'\n'+source)
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    page=await browser.newPage({viewport:{width:1280,height:840},reducedMotion:'reduce'})
    const errors=[]
    page.on('pageerror',error=>errors.push(error.message))
    page.setDefaultTimeout(15_000)
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    await chooseWorkspacePath(page,repo)
    await getButton(page,'Repository documents').click()
    await page.getByRole('button',{name:/Delivery RFC.*delivery\.md/}).click()
    await page.getByRole('heading',{name:title,exact:true}).waitFor()
    const editor=page.getByRole('dialog',{name:'Edit Markdown',exact:true})
    const markdown=editor.getByLabel('Markdown source')
    const queue=page.getByRole('region',{name:'Review changes'})
    const history=page.getByRole('region',{name:'Version history'})
    const comparison=page.getByRole('dialog',{name:'Compare versions',exact:true})
    const compareChanges=comparison.locator('#version-compare-changes')
    const version=number=>page.locator('#version').getByText('Version '+number,{exact:true}).waitFor()
    const openSource=()=>openDocumentAction(page,'Edit Markdown')
    const review=async(text,note,number)=>{
      await queue.waitFor()
      await queue.getByText(text,{exact:true}).waitFor()
      await getButton(queue,'Accept all').click()
      if (note) await queue.getByLabel('Revision note').fill(note)
      if (shots && number===2) await page.screenshot({path:join(shots,'02-commit-note.png')})
      await getButton(queue,'Commit version').click()
      await version(number)
    }
    await version(1)
    await openSource()
    assert.equal(await markdown.inputValue(),source)
    await markdown.fill(sourceTwo)
    if (shots) await page.screenshot({path:join(shots,'01-edit-markdown.png')})
    await page.keyboard.press('Escape')
    await editor.waitFor({state:'hidden'})
    await openSource()
    assert.equal(await markdown.inputValue(),sourceTwo)
    await getButton(editor,'Review changes').click()
    assert.match(await page.locator('#version').textContent(),/^Version 1\b/)
    await review('Retry budget is 4.','Expand the retry window.',2)

    await openSource()
    await editor.getByLabel('Document title').fill(laterTitle)
    await markdown.fill(sourceThree)
    await markdown.press('Control+Enter')
    await review('Retry budget is 6.','',3)
    await page.getByRole('heading',{name:laterTitle,exact:true}).waitFor()

    await getButton(page,'Version history').click()
    await history.getByText('Expand the retry window.',{exact:true}).waitFor()
    await getButton(history,'Compare versions').click()
    await comparison.getByLabel('From version').selectOption('1')
    await comparison.getByLabel('To version').selectOption('3')
    await compareChanges.getByText('Retry budget is 2.',{exact:true}).waitFor()
    await compareChanges.getByText('Retry budget is 6.',{exact:true}).waitFor()
    await compareChanges.getByText(laterTitle,{exact:true}).waitFor()
    if (shots) await page.screenshot({path:join(shots,'03-compare-versions.png')})
    await getButton(comparison,'Source').click()
    assert.equal(await getButton(comparison,'Source').getAttribute('aria-pressed'),'true')
    await page.keyboard.press('Escape')
    await comparison.waitFor({state:'hidden'})

    await getButton(page,'Outline').click()
    const outline=page.getByRole('navigation',{name:'Document outline'})
    await getButton(outline,'Rollout risk').press('Enter')
    await page.locator('#body h2:focus').getByText('Rollout risk',{exact:true}).waitFor()
    assert.ok(await page.locator('.document .scroll').evaluate(el=>el.scrollTop)>0)
    await outline.waitFor({state:'hidden'})

    await page.setViewportSize({width:390,height:844})
    await getButton(page,'Version history').click()
    await getButton(history,'Version 1').click()
    await page.getByText('Viewing version 1 · Read-only',{exact:true}).waitFor()
    await getButton(page,'Document actions').click()
    assert.equal(await getButton(page,'Edit Markdown').isVisible(),false)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+f')
    const find=page.getByRole('searchbox',{name:'Find in document'})
    await find.fill('queue backlog')
    await page.getByText('1 of 3',{exact:true}).waitFor()
    await find.press('Enter')
    await page.getByText('2 of 3',{exact:true}).waitFor()
    await find.press('Shift+Enter')
    await page.getByText('1 of 3',{exact:true}).waitFor()
    await page.locator('.document-find-match.active').first().waitFor()
    if (shots) await page.screenshot({path:join(shots,'04-find-historical-compact.png')})
    await find.press('Escape')
    await find.waitFor({state:'hidden'})

    await getButton(page,'Restore as suggestion').click()
    await queue.waitFor()
    if (shots) await page.screenshot({path:join(shots,'05-review-restore-compact.png')})
    await review('Retry budget is 2.','Restore the original rollout.',4)
    await page.getByRole('heading',{name:title,exact:true}).waitFor()
    await openSource()
    assert.equal(await markdown.inputValue(),source)
    await page.keyboard.press('Escape')
    await getButton(page,'Version history').click()
    await history.getByText('Restore the original rollout.',{exact:true}).waitFor()
    await getButton(history,'Version 3').click()
    await page.getByRole('heading',{name:laterTitle,exact:true}).waitFor()
    await page.getByText('Viewing version 3 · Read-only',{exact:true}).waitFor()
    await getButton(page,'Back to latest').click()
    await version(4)
    assert.deepEqual(errors,[])
  } catch(error) {
    if (shots && page) await page.screenshot({path:join(shots,'history-fixture-failure.png')}).catch(()=>{})
    throw error
  } finally {
    await browser?.close()
    await server?.close()
    if (previous===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=previous
    await rm(dir,{recursive:true,force:true})
  }
})

test('comment follow-ups wait for a combined Send from inline and compact detached threads', {timeout:120_000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-follow-up-send-'))
  const repo=join(dir,'repo')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.COMMENT_FOLLOW_UP_SCREENSHOT_DIR
  const root='Who owns the retry budget?'
  const originalAnswer='The delivery team owns the budget.'
  const attachedBeforeEdit='Is the retry budget shared?'
  const attached='Do all delivery routes share the retry budget?'
  const detached='Does the pilot use the same budget?'
  const removed='Please remove this duplicate question.'
  const sibling='How long are delivery records retained?'
  const message='Review these questions together before rollout.'
  const finalAnswer='The pilot and all delivery routes share one retry budget.'
  const initialMessage='Review the retry budget.'
  const passage='## Retry policy\n\nRetry three times before dead-lettering.'
  const source=['# Delivery guide',passage,'## Retention\n\nKeep delivery outcomes for review.',
    ...Array.from({length:12},(_,index)=>'## Rollout gate '+(index+1)+'\n\nRecord the outcome before continuing.')].join('\n\n')
  let browser,server
  t.after(async()=>{
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  })
  await mkdir(repo)
  execFileSync('git',['init','--quiet',repo])
  await writeFile(join(repo,'delivery.md'),source+'\n')
  if (screenshots) await mkdir(screenshots,{recursive:true})
  const auditPath=join(dir,'provider-prompts')
  await writeFile(auditPath,'')
  const fixture={auditPath,root,originalAnswer,attachedBeforeEdit,attached,detached,removed,sibling,message,finalAnswer,initialMessage}
  await writeFile(join(dir,'codex'),String.raw`#!/usr/bin/env node
const assert=require('node:assert/strict')
const {appendFileSync}=require('node:fs')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const data=${JSON.stringify(fixture)}
const threadId='23a43727-a4a6-42a8-bc5d-d6ad462cc519'
const send=value=>console.log(JSON.stringify(value))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
function tool(name,args={}) {
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const {result}=JSON.parse(child.stdout)
  assert.ok(!result.isError,result.content[0].text)
  return JSON.parse(result.content[0].text)
}
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/start' || method==='thread/resume') send({id,result:{thread:{id:threadId}}})
  if (method!=='turn/start') return
  try {
    const prompt=params.input[0].text
    appendFileSync(data.auditPath,JSON.stringify(prompt)+'\n')
    const {doc_id,comments}=tool('list_comments')
    const root=comments.find(item=>item.reference.comment===data.root)
    assert.ok(root,'MCP can read the original comment')
    const blocks=prompt.split(/(?:^|\n)\[@\d+\] /)
    const originalTurn=prompt.startsWith(data.initialMessage)
    if (originalTurn) {
      assert.ok(blocks.some(block=>block.includes(data.root) && block.includes(root.comment_id)))
    } else {
      assert.ok(prompt.startsWith(data.message))
      assert.ok(prompt.includes(data.sibling))
      assert.ok(comments.some(item=>item.reference.comment===data.sibling))
      assert.ok(!prompt.includes(data.attachedBeforeEdit))
      assert.ok(!prompt.includes(data.removed))
      for (const followUp of [data.attached,data.detached]) {
        const block=blocks.find(block=>block.includes(followUp))
        assert.ok(block,'The provider prompt contains '+followUp)
        assert.ok(block.includes(root.comment_id),'The follow-up supplies the exact original thread ID')
        assert.ok(block.includes(doc_id),'The agent can address the thread after switching documents')
        assert.ok(!comments.some(item=>item.reference.comment===followUp),'No follow-up becomes a separate thread')
      }
      assert.ok(root.replies.some(entry=>entry.reply===data.originalAnswer))
      assert.deepEqual(root.replies.filter(entry=>entry.author_kind==='human').map(entry=>entry.reply),
        [data.attached,data.detached])
    }
    const answer=originalTurn ? data.originalAnswer : data.finalAnswer
    const args={comment_id:root.comment_id,operation_id:originalTurn?'answer-root':'answer-follow-ups',reply:answer}
    const receipt=tool('reply_to_comment',args)
    assert.deepEqual(tool('reply_to_comment',args),receipt,'The agent can safely retry the reply')
    const latest=tool('list_comments').comments.find(item=>item.comment_id===root.comment_id)
    assert.equal(latest.replies.filter(item=>item.reply===answer).length,1)
    const turnId=originalTurn ? 'original' : 'combined'
    send({id,result:{turn:{id:turnId}}})
    send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'answer',delta:answer}})
    send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
  } catch (error) {
    console.error(error.stack)
    send({id,error:{code:-32603,message:error.message}})
  }
})
`,{mode:0o700})
  process.env.PATH=dir+':'+oldPath
  process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
  server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
  await server.listen()
  browser=await chromium.launch({channel:'chrome'})
  const page=await browser.newPage({viewport:{width:1280,height:840},reducedMotion:'reduce'})
  page.setDefaultTimeout(10_000)
  const capture=name=>screenshots && page.screenshot({path:join(screenshots,name+'.png')})
  const button=(name,scope=page)=>getButton(scope,name)
  const version=number=>page.locator('#version').getByText('Version '+number,{exact:true}).waitFor({state:'attached'})
  const card=scope=>scope.locator('.comment-card').filter({hasText:root})
  const peek=page.getByRole('dialog',{name:'Comment thread'})
  const sidebar=page.getByRole('region',{name:'Comments'})
  const thread=card(sidebar)
  const chat=page.getByRole('region',{name:'Agent chat'})
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const references=page.getByRole('list',{name:'Document references'})
  const chip=(text,kind='reply')=>button('Edit unsent '+kind+': '+text,references)
  const feedback=page.locator('.composer')
  const followUpInput=feedback.getByRole('textbox',{name:'Reply to comment',exact:true})
  const saveReply=button('Save reply',feedback)
  const submittedPrompts=async()=> (await readFile(auditPath,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  const addComment=async (heading,text)=>{
    await page.getByRole('heading',{name:heading,exact:true}).click()
    await button('Comment',page.getByRole('group',{name:'Document review actions'})).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill(text)
    await button('Save comment').click()
    await chip(text,'comment').waitFor()
  }
  const saveFollowUp=async (scope,text,shot,retry=false)=>{
    await button('Reply',scope).click()
    if (retry) {
      const tooLong='a'.repeat(4001)
      await followUpInput.fill(tooLong)
      await saveReply.click()
      await feedback.getByText('Reply is too long. Shorten it and try again.',{exact:true}).waitFor()
      assert.equal(await followUpInput.inputValue(),tooLong)
      await followUpInput.press('ControlOrMeta+a')
      await followUpInput.press('Backspace')
      assert.equal(await followUpInput.inputValue(),'')
    }
    await followUpInput.fill(text)
    assert.equal(await followUpInput.inputValue(),text)
    await saveReply.click()
    await chip(text).waitFor()
    if (shot) await capture(shot)
    assert.equal(await followUpInput.isVisible(),false,'Saving closes the reply editor')
    assert.equal(await page.getByText('Reply posted.',{exact:true}).count(),0)
    assert.equal(await scope.getByText(text,{exact:true}).count(),0,'Saving leaves the shared thread unchanged')
  }
  const showChat=async()=>{
    if (!await prompt.isVisible()) await button('Show chat').click()
    await prompt.waitFor()
  }
  const showDocument=async()=>{
    if (await button('Close chat').isVisible()) await button('Close chat').click()
    if (!await page.locator('#body').isVisible() && !await sidebar.isVisible()) {
      await button('Document').click()
    }
  }

  await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
  await chooseWorkspacePath(page,repo)
  await button('Repository documents').click()
  await page.getByRole('button',{name:/Delivery guide.*delivery\.md/}).click()
  await version(1)
  await addComment('Retry policy',root)
  await prompt.fill(initialMessage)
  await button('Send message').click()
  await showTranscript(page)
  await chat.getByText(originalAnswer,{exact:true}).waitFor()
  await page.locator('#stop').waitFor({state:'hidden'})

  await addComment('Retention',sibling)
  await prompt.fill(message)
  await page.getByRole('button',{name:/^Read addressed comment on Retry policy$/}).click()
  await card(peek).getByText(originalAnswer,{exact:true}).waitFor()
  await saveFollowUp(card(peek),attachedBeforeEdit,'01-inline-desktop')
  await chip(sibling,'comment').waitFor()
  assert.equal(await prompt.inputValue(),message)
  assert.equal((await submittedPrompts()).length,1)

  await chip(attachedBeforeEdit).click()
  const edit=page.getByRole('textbox',{name:'Edit unsent reply',exact:true})
  assert.equal(await edit.inputValue(),attachedBeforeEdit)
  await edit.fill(attached)
  await button('Save changes').click()
  await chip(attached).waitFor()
  assert.equal(await chip(attachedBeforeEdit).count(),0)

  await openDocumentAction(page,'Edit Markdown')
  const editor=page.getByRole('dialog',{name:'Edit Markdown',exact:true})
  const markdown=editor.getByLabel('Markdown source')
  await markdown.fill((await markdown.inputValue()).replace(passage+'\n\n',''))
  await button('Review changes',editor).click()
  const queue=page.getByRole('region',{name:'Review changes'})
  await button('Accept all',queue).click()
  await button('Commit version',queue).click()
  await version(2)
  await page.setViewportSize({width:390,height:844})
  await showDocument()
  await button('Comments').click()
  await thread.getByText('Original text changed',{exact:true}).waitFor()
  await thread.getByText(originalAnswer,{exact:true}).waitFor()
  assert.equal(await thread.getByText(attached,{exact:true}).count(),0)
  await capture('02-detached-compact')
  await saveFollowUp(thread,detached)
  await showChat()
  await chip(detached).waitFor()
  await showDocument()
  if (!await thread.isVisible()) await button('Comments').click()
  await saveFollowUp(thread,removed,undefined,true)
  await showChat()
  await button('Remove reference to '+removed,references).click()
  assert.equal(await chip(removed).count(),0)
  assert.equal((await submittedPrompts()).length,1)

  await page.reload()
  await showChat()
  assert.equal(await prompt.inputValue(),message)
  await chip(sibling,'comment').waitFor()
  for (const text of [attached,detached]) await chip(text).waitFor()
  assert.equal(await chip(removed).count(),0)
  await capture('03-combined-compact-draft')
  await button('Send message').click()
  await showTranscript(page)
  await chat.getByText(finalAnswer,{exact:true}).waitFor()
  await page.locator('#stop').waitFor({state:'hidden'})
  assert.equal((await submittedPrompts()).length,2)

  await page.reload()
  await version(2)
  await showDocument()
  if (!await sidebar.isVisible()) await button('Comments').click()
  await thread.getByText(finalAnswer,{exact:true}).waitFor()
  const posted=await thread.locator('.comment-reply-text').allTextContents()
  assert.deepEqual(posted.map(value=>value.trim()),[originalAnswer,attached,detached,finalAnswer])
  await capture('04-reloaded-compact-thread')
})
