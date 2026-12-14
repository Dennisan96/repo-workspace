import {openDocumentAction} from './fixtures/document-actions.mjs'
import {showSessions,showTranscript} from './fixtures/folio.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir,mkdtemp,readFile,rename,rm,symlink,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {chromium} from 'playwright-core'
import {createServer} from 'vite'
import { chooseWorkspacePath } from './fixtures/workspace-picker.mjs'

async function openFromPreview(page,source) {
  await source.click()
  await page.locator('#citation-preview').getByRole('button',{name:'Open code evidence',exact:true}).click()
}

const harness=String.raw`#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const thread='12f03873-d094-46a6-9357-c02a7ee7a0b1'
const send=msg=>console.log(JSON.stringify(msg))
function config(key){
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
function mcp(method,params){
  const request={jsonrpc:'2.0',id:1,method,params}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const {result}=JSON.parse(child.stdout)
  if(result.isError) throw Error(result.content[0].text)
  return result
}
const call=(name,args)=>JSON.parse(mcp('tools/call',{name,arguments:args}).content[0].text)

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start')send({id,result:{thread:{id:thread}}})
  if(method==='turn/start'){
    try {
      const question=params.input[0].text
      assert.match(question,/\[@1\].*\[@2\].*\[@3\]/)
      const ids=[...question.matchAll(/Code evidence ID: ([a-f0-9]{64})/g)].map(match=>match[1])
      assert.equal(ids.length,3)
      assert.ok(mcp('tools/list',{}).tools.some(tool=>tool.name==='inspect_code_evidence'))
      const [observed,dirty,whole]=ids.map(id=>call('inspect_code_evidence',{id}))
      assert.equal(observed.provenance,'verified_at_capture')
      assert.equal(observed.symbol,'scheduleRetry')
      assert.equal(observed.startLine,3)
      assert.equal(observed.endLine,6)
      assert.ok(observed.lines.some(line=>line.includes('dead-letter')))
      assert.equal(dirty.provenance,'working_copy')
      assert.ok(dirty.lines[0].includes('RETRY_LIMIT = 5'))
      assert.equal(whole.provenance,'working_copy')
      assert.equal(whole.startLine,1)
      assert.equal(whole.endLine,82)
      assert.equal(whole.lines.length,80)
      const rest=call('inspect_code_evidence',{id:ids[2],from_line:whole.nextLine})
      assert.deepEqual(rest.lines,['Delivery observation 81','Delivery observation 82'])
      assert.equal(rest.nextLine,null)
      call('create_document',{title:'Delivery retry design',operation_id:'retry-doc',markdown:[
        '## Observed behavior',
        'The worker schedules retries below the current attempt limit. '+observed.citation,
        '## Working copy',
        'A local draft raises the limit to five attempts. '+dirty.citation,
        '## Proposed change',
        'Record the attempt before scheduling the next delivery. '+observed.proposalContextCitation,
        'The working notes are context for the proposal. '+whole.proposalContextCitation,
      ].join('\n\n')})
      send({id,result:{turn:{id:'evidence-turn'}}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply',delta:'Drafted the design with captured code evidence.'}})
      send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
    } catch(error){send({id,error:{code:-32603,message:error.message}})}
  }
})
`

test('a question and document keep captured code when Git advances or the source disappears', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-evidence-'))
  const repo=join(dir,'repository'), folder=join(repo,'packages','delivery-service')
  const file='src/retry [worker].js', filePath=join(folder,file), notes='delivery-notes.md'
  const original=[
    'const RETRY_LIMIT = 3','',
    'export function scheduleRetry(job) {',
    "  if (job.attempt >= RETRY_LIMIT) return 'dead-letter'",
    "  return 'scheduled'",'}','',
    'export function recordRetry(job) {','  return scheduleRetry(job)','}','',
  ].join('\n')
  const git=(...args)=>execFileSync('git',['-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8'}).trim()
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const screenshots=process.env.REPO_WORKSPACE_CODE_EVIDENCE_SCREENSHOTS
  let browser,server
  try {
    await mkdir(join(folder,'src'),{recursive:true})
    await writeFile(filePath,original)
    await writeFile(join(repo,'outside.txt'),'This file is outside the bound folder.\n')
    await writeFile(join(dir,'codex'),harness,{mode:0o700})
    git('init','--quiet')
    git('config','user.name','Workspace evidence fixture')
    git('config','user.email','fixture@example.invalid')
    git('add',filePath,'outside.txt')
    git('commit','--quiet','-m','Implement delivery retry')
    await writeFile(join(folder,notes),Array.from({length:82},(_,index)=>'Delivery observation '+(index+1)).join('\n'))
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5175,strictPort:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage({viewport:{width:1440,height:960}})
    page.setDefaultTimeout(30000)
    const url='http://127.0.0.1:'+server.httpServer.address().port
    const modal=page.getByRole('dialog',{name:/code evidence/i})
    await page.goto(url)
    await chooseWorkspacePath(page,folder)
    await page.locator('#repo').getByText('delivery-service',{exact:true}).waitFor()
    assert.equal(await page.locator('.composer-tools #attach-code').count(),0)

    // Seed a draft created by the old composer to exercise saved evidence references.
    const sessionId=await page.locator('#sessions [aria-current="true"]').getAttribute('data-session')
    const capture=({path,startLine,endLine,symbol})=>page.evaluate(async args=>{
      const {invoke}=await import('/src/transport.js')
      const {revision}=await invoke('inspect_code_file',{sessionId:args.sessionId,path:args.path})
      return invoke('capture_code_evidence',{...args,revision})
    },{sessionId,path,startLine,endLine,symbol})
    const captured=git('rev-parse','HEAD')
    const verified=await capture({path:file,startLine:3,endLine:6,symbol:'scheduleRetry'})
    await writeFile(filePath,original.replace('RETRY_LIMIT = 3','RETRY_LIMIT = 5'))
    const working=await capture({path:file,startLine:1,endLine:6})
    const whole=await capture({path:notes})
    const question='Write a retry design using [@1] [@2] [@3]'
    await page.evaluate(async ({sessionId,question,captures})=>{
      const {invoke}=await import('/src/transport.js')
      const references=captures.map(({id,label,excerpt},index)=>({
        id:crypto.randomUUID(),number:index+1,codeEvidenceId:id,label,excerpt,anchor:null,
      }))
      await invoke('save_session_draft',{sessionId,text:question,references,textId:crypto.randomUUID(),version:crypto.randomUUID()})
    },{sessionId,question,captures:[verified,working,whole]})
    await page.reload()
    await page.getByRole('list',{name:'Chat references'}).getByText('delivery-notes.md:1–82 · Working copy').waitFor()
    assert.equal(await page.getByRole('textbox',{name:'Message'}).inputValue(),question)

    await page.getByRole('button',{name:'Send message'}).click()
    await page.getByText('Drafted the design with captured code evidence.').waitFor({state:'attached'})
    await page.getByRole('heading',{name:'Delivery retry design'}).waitFor()
    assert.equal(await page.locator('#document-changes').isVisible(),false)
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    const references=page.getByRole('button',{name:'Source 1, '+file+':3–6 (scheduleRetry)',exact:true})
    const observed=references.first(), proposed=references.last()
    const dirty=page.getByRole('button',{name:/Source 2, src\/retry \[worker\]\.js:1–6/})
    await proposed.waitFor()
    assert.equal(await references.count(),2)
    assert.equal(await observed.getAttribute('href'),await proposed.getAttribute('href'))
    assert.match(await proposed.textContent(),/^Proposed change context/)
    if(screenshots)await page.screenshot({path:join(screenshots,'03-cited-design.png')})

    git('rm','--quiet','-f',filePath)
    git('commit','--quiet','-m','Remove the original worker')
    assert.notEqual(git('rev-parse','HEAD'),captured)
    await openFromPreview(page,observed)
    await modal.getByText('Git commit '+captured,{exact:false}).waitFor()
    await modal.locator('.code-evidence-row.selected').getByText(/return 'dead-letter'/).waitFor()
    assert.equal(await modal.getByRole('status').isVisible(),false)
    if(screenshots)await page.screenshot({path:join(screenshots,'04-historical-source.png')})
    await modal.getByRole('button',{name:'Close code evidence'}).click()

    await openFromPreview(page,dirty)
    await modal.getByText('Showing the code captured for this citation.',{exact:false}).waitFor()
    await modal.getByText(/Working copy · Snapshot/).waitFor()
    await modal.getByText('const RETRY_LIMIT = 5',{exact:true}).waitFor()
    await modal.getByRole('button',{name:'Close code evidence'}).click()
    await showTranscript(page)
    await page.getByText('3 attached references',{exact:true}).click()
    await page.getByRole('button',{name:/Open code evidence.*scheduleRetry/}).click()
    await modal.getByText('Git commit '+captured,{exact:false}).waitFor()
    await page.keyboard.press('Escape')
    await modal.waitFor({state:'hidden'})

    const binding=await page.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      const {sessions}=await invoke('list_sessions',{sessionId:crypto.randomUUID()})
      const sessionId=sessions.find(record=>record.started).id
      return invoke('use_folder',{sessionId,sourceId:sessionId})
    })
    const moved=join(dir,'relocated')
    await rename(repo,moved)
    await symlink(moved,repo)
    // The already-open chat must also reject live operations after its bound
    // path changes, independent of the restored UI's disabled controls.
    const failures=await page.evaluate(async binding=>{
      const {invoke}=await import('/src/transport.js')
      const {sessions}=await invoke('list_sessions',{sessionId:crypto.randomUUID()})
      const sessionId=sessions.find(record=>record.started).id
      const {revision,chat}=await invoke('turn_snapshot',{sessionId})
      const runId=crypto.randomUUID()
      const errors=await Promise.allSettled([
        invoke('list_external_sessions',{sessionId,harness:'codex',binding}),
        invoke('turn_submit',{sessionId,runId,harness:'codex',resume:chat.remote,
          expectedRevision:revision,binding,prompt:'Continue',userItem:{id:runId,kind:'user',text:'Continue'}}),
      ])
      return errors.map(result=>result.reason?.message)
    },binding)
    assert.deepEqual(failures,Array(2).fill('The session folder is unavailable or has changed.'))
    const fresh=await browser.newPage({viewport:{width:1200,height:820}})
    fresh.setDefaultTimeout(30000)
    await fresh.goto(url)
    await fresh.getByText('The session folder is unavailable or has changed. The saved conversation and document are available.').waitFor()
    assert.equal(await fresh.getByRole('button',{name:'Send message'}).isDisabled(),true)
    assert.equal(await fresh.locator('#attach-code').count(),0)
    assert.equal(await fresh.getByRole('button',{name:'Open existing session'}).isVisible(),false)
    await openFromPreview(fresh,fresh.getByRole('button',{name:/Source 1,.*scheduleRetry/}).first())
    const fallback=fresh.getByRole('dialog',{name:'Code evidence',exact:true})
    await fallback.getByText('Showing the code captured for this citation.',{exact:false}).waitFor()
    await fallback.getByText("return 'scheduled'",{exact:true}).waitFor()
    await fresh.setViewportSize({width:450,height:730})
    if(screenshots)await fresh.screenshot({path:join(screenshots,'05-missing-source-narrow.png')})
    const {x,width}=await fallback.boundingBox()
    assert.ok(x>=0 && x+width<=450)
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if(oldData===undefined)delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

const agentSetup=String.raw`#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const thread='550e8400-e29b-41d4-a716-446655440000'
const send=msg=>console.log(JSON.stringify(msg))
function config(key){
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
function mcp(method,params){
  const request={jsonrpc:'2.0',id:1,method,params}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  return JSON.parse(child.stdout).result
}
function call(name,args){
  const result=mcp('tools/call',{name,arguments:args})
  if(result.isError) throw Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}
`

const autonomousHarness=agentSetup+String.raw`
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start')send({id,result:{thread:{id:thread}}})
  if(method==='turn/start'){
    try {
      const tools=mcp('tools/list',{}).tools
      const tool=tools.find(tool=>tool.name==='capture_code_evidence')
      assert.match(tool.description,/entire file text.*local SQLite/)
      assert.match(tool.description,/does not write repository files/)
      assert.equal(tool.annotations.readOnlyHint,false)
      assert.equal(mcp('tools/call',{name:'capture_code_evidence',arguments:{path:'../../outside.txt'}}).isError,true)
      assert.equal(mcp('tools/call',{name:'capture_code_evidence',arguments:{path:'external.js'}}).isError,true)
      const committed=call('capture_code_evidence',{
        path:'src/retry [worker].js',start_line:3,end_line:6,symbol:'scheduleRetry'
      })
      assert.equal(committed.provenance,'verified_at_capture')
      assert.equal(committed.symbol,'scheduleRetry')
      assert.match(committed.remoteUrl,/^https:\/\/github\.com\/acme\/delivery-platform\/blob\/[a-f0-9]{40}\/packages\/delivery-service\/src\/retry%20%5Bworker%5D\.js#L3-L6$/)
      const working=call('capture_code_evidence',{
        path:'src/local-draft.js',start_line:1,end_line:3
      })
      assert.equal(working.provenance,'working_copy')
      assert.equal(working.remoteUrl,undefined)
      call('create_document',{
        title:'Autonomous retry audit',
        operation_id:'autonomous-doc',
        markdown:[
          '## Current behavior',
          'Retries stop at the dead-letter threshold. '+committed.citation,
          '## Local draft',
          'Draft backoff helper for review. '+working.citation,
          '## Proposal',
          'Keep the retry guard intact. '+committed.proposalContextCitation,
        ].join('\n\n'),
      })
      send({id,result:{turn:{id:'auto-turn'}}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply',delta:'Captured verified evidence autonomously and drafted the audit.'}})
      send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
    } catch(error){send({id,error:{code:-32603,message:error.message}})}
  }
})
`

test('agents capture code evidence autonomously and export portable citations to Google Docs and repo Markdown', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-doc07-'))
  const repo=join(dir,'repository'), folder=join(repo,'packages','delivery-service')
  const file='src/retry [worker].js', filePath=join(folder,file)
  const localFile='src/local-draft.js', localPath=join(folder,localFile)
  const original=[
    'const RETRY_LIMIT = 3','',
    'export function scheduleRetry(job) {',
    "  if (job.attempt >= RETRY_LIMIT) return 'dead-letter'",
    "  return 'scheduled'",'}','',
  ].join('\n')
  const draftCode=[
    'export function nextBackoff(attempt) {',
    '  return Math.min(30_000, attempt * 1000)',
    '}','',
  ].join('\n')
  const git=(...args)=>execFileSync('git',['-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8'}).trim()
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server
  try {
    await mkdir(join(folder,'src'),{recursive:true})
    await writeFile(filePath,original)
    await writeFile(join(repo,'outside.txt'),'Outside bound folder.\n')
    await symlink(join(repo,'outside.txt'),join(folder,'external.js'))
    await writeFile(join(dir,'codex'),autonomousHarness,{mode:0o700})
    git('init','--quiet')
    git('config','user.name','Workspace DOC-07 fixture')
    git('config','user.email','fixture@example.invalid')
    git('remote','add','origin','git@github.com:acme/delivery-platform.git')
    git('add',filePath,'outside.txt')
    git('commit','--quiet','-m','Add retry worker')
    const commit=git('rev-parse','HEAD')
    await writeFile(localPath,draftCode)

    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:5176,strictPort:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const url='http://127.0.0.1:'+server.httpServer.address().port
    const context=await browser.newContext({viewport:{width:1400,height:920}})
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:url})
    const page=await context.newPage()
    page.setDefaultTimeout(30000)

    await page.goto(url)
    await chooseWorkspacePath(page,folder)

    // Agent autonomously investigates and cites without any human attachment.
    await page.getByRole('textbox',{name:'Message'}).fill('Investigate retry handling and draft an audit.')
    await page.getByRole('button',{name:'Send message'}).click()
    await page.getByText('Captured verified evidence autonomously and drafted the audit.').waitFor({state:'attached'})
    await page.getByRole('heading',{name:'Autonomous retry audit'}).waitFor()
    assert.equal(await page.locator('#document-changes').isVisible(),false)
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()

    const sourceCheck=page.getByRole('button',{name:'2 sources',exact:true})
    const sourcesPanel=page.getByRole('dialog',{name:'Sources · Version 1',exact:true})
    assert.equal(await sourcesPanel.isVisible(),false)
    await sourceCheck.click()
    await sourcesPanel.getByRole('status').getByText('All 2 sources match.',{exact:true}).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await sourceCheck.evaluate(element=>element===document.activeElement),true)

    // Inspect freshly captured committed citation in-app and verify permalink link in modal.
    const expectedPermalink=`https://github.com/acme/delivery-platform/blob/${commit}/packages/delivery-service/src/retry%20%5Bworker%5D.js#L3-L6`
    const modal=page.getByRole('dialog',{name:'Code evidence',exact:true})
    await openFromPreview(page,page.getByRole('button',{name:/Source 1, src\/retry \[worker\]\.js:3–6/}).first())
    await modal.getByText('Git commit '+commit,{exact:false}).waitFor()
    const permalink=modal.getByRole('link',{name:/Open permalink/})
    assert.equal(await permalink.getAttribute('href'),expectedPermalink)
    await context.route(expectedPermalink.split('#')[0],route=>route.fulfill({body:'Commit-pinned worker source'}))
    const [remote]=await Promise.all([page.waitForEvent('popup'),permalink.click()])
    await remote.getByText('Commit-pinned worker source',{exact:true}).waitFor()
    assert.equal(remote.url(),expectedPermalink)
    await remote.close()
    await modal.getByRole('button',{name:'Close code evidence'}).click()

    // Copy for Google Docs: verify remote permalink + toggleable source evidence appendix.
    const receiver=await context.newPage()
    await receiver.route('https://doc07-paste.test/',route=>route.fulfill({
      contentType:'text/html',
      body:`<!doctype html><meta charset="utf-8"><section id="paste" contenteditable="true"></section>
        <script>paste.addEventListener('paste',e=>{window.pasted={text:e.clipboardData.getData('text/plain'),html:e.clipboardData.getData('text/html')}})</script>`,
    }))
    await receiver.goto('https://doc07-paste.test/')

    await page.bringToFront()
    await openDocumentAction(page,'Export to Google Docs')
    const copyDialog=page.getByRole('dialog',{name:'Copy for Google Docs'})
    await copyDialog.getByText('Autonomous retry audit · Version 1',{exact:true}).waitFor()
    const appendixBox=copyDialog.getByRole('checkbox',{name:/Include source evidence appendix \(1 local capture\)/})
    await appendixBox.waitFor()
    assert.equal(await appendixBox.isChecked(),true)

    const pasteCopy=async()=>{
      await copyDialog.getByRole('button',{name:'Copy version',exact:true}).click()
      await copyDialog.getByText('Version 1 copied.',{exact:true}).waitFor()
      await receiver.bringToFront()
      const box=receiver.locator('#paste')
      await box.evaluate(node=>{node.replaceChildren();window.pasted=null})
      await box.click()
      await receiver.keyboard.press(process.platform==='darwin'?'Meta+v':'Control+v')
      await receiver.waitForFunction(()=>Boolean(window.pasted))
      const data=await receiver.evaluate(()=>window.pasted)
      await page.bringToFront()
      return data
    }

    const withAppendix=await pasteCopy()
    assert.equal(withAppendix.html.includes('repo-evidence:'),false)
    assert.ok(withAppendix.html.includes(expectedPermalink))
    assert.ok(withAppendix.html.includes('<h2>Source evidence</h2>'))
    assert.ok(withAppendix.text.includes('src/local-draft.js:1–3'))
    assert.ok(withAppendix.text.includes('Math.min(30_000, attempt * 1000)'))

    await appendixBox.uncheck()
    const withoutAppendix=await pasteCopy()
    assert.equal(withoutAppendix.html.includes('repo-evidence:'),false)
    assert.ok(withoutAppendix.html.includes(expectedPermalink))
    assert.equal(withoutAppendix.html.includes('<h2>Source evidence</h2>'),false)
    assert.equal(withoutAppendix.text.includes('Math.min(30_000, attempt * 1000)'),false)
    await copyDialog.getByRole('button',{name:'Close copy dialog'}).click()

    // Save to repository Markdown and verify portable citations on disk.
    await openDocumentAction(page,'Save to repository')
    const saveDialog=page.locator('#repository-save')
    await saveDialog.getByLabel('New Markdown path').fill('docs/retry-audit.md')
    await saveDialog.getByRole('button',{name:'Save Markdown',exact:true}).click()
    await saveDialog.getByText('Saved version 1 to docs/retry-audit.md.').waitFor()
    await saveDialog.getByRole('button',{name:'Close repository save'}).click()

    const savedMarkdown=await readFile(join(folder,'docs/retry-audit.md'),'utf8')
    assert.equal(savedMarkdown.includes('repo-evidence:'),false)
    assert.ok(savedMarkdown.includes(`(${expectedPermalink})`))
    assert.ok(savedMarkdown.includes('(../src/local-draft.js#L1-L3)'))

    // Re-checking save status reports exact match.
    await openDocumentAction(page,'Save to repository')
    await saveDialog.getByText('Version 1 matches the repository file.').waitFor()
    await saveDialog.getByRole('button',{name:'Close repository save'}).click()

    // Delete the original committed file in Git, then reopen saved Markdown in a brand-new chat.
    git('rm','--quiet','-f',filePath)
    git('commit','--quiet','-m','Remove retry worker after audit')
    await sourceCheck.click()
    await sourcesPanel.getByRole('status').getByText('1 needs review · 1 matching',{exact:true}).waitFor()
    await showSessions(page)
    await page.getByRole('button',{name:'New agent session'}).press('Enter')
    await sourcesPanel.waitFor({state:'hidden'})
    await chooseWorkspacePath(page,folder)
    await page.getByRole('button',{name:'Repository documents',exact:true}).click()
    const picker=page.getByRole('dialog',{name:'Repository documents'})
    await picker.getByRole('button',{name:/Autonomous retry audit.*docs\/retry-audit\.md/}).click()
    await page.getByRole('heading',{name:'Autonomous retry audit',exact:true}).waitFor()

    await sourceCheck.click()
    const reopenedCheck=page.getByRole('dialog',{name:/Sources · Version/})
    await reopenedCheck.getByRole('status').getByText('1 needs review · 1 matching',{exact:true}).waitFor()
    await reopenedCheck.getByText('View 2 results',{exact:true}).click()
    assert.deepEqual(await reopenedCheck.locator('.citation-check-state').allTextContents(),['Missing','Current'])
    await page.keyboard.press('Escape')

    // Click saved commit-pinned GitHub permalink -> opens interactive in-app viewer from Git history!
    await openFromPreview(page,page.getByRole('button',{name:/Source 1, src\/retry \[worker\]\.js:3–6/}).first())
    await modal.getByText('Git commit '+commit,{exact:false}).waitFor()
    await modal.locator('.code-evidence-row.selected').getByText(/return 'dead-letter'/).waitFor()
    assert.equal(await modal.getByRole('link',{name:/Open permalink/}).getAttribute('href'),expectedPermalink)
    await modal.getByRole('button',{name:'Close code evidence'}).click()

    // Click saved relative link for working copy -> opens interactive in-app viewer!
    await openFromPreview(page,page.getByRole('button',{name:/Source 2, src\/local-draft\.js:1–3/}))
    await modal.getByText('src/local-draft.js:1–3',{exact:false}).waitFor()
    await modal.locator('.code-evidence-row.selected').getByText(/Math\.min\(30_000, attempt \* 1000\)/).waitFor()
    await modal.getByRole('button',{name:'Close code evidence'}).click()
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if(oldData===undefined)delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})

const recoveryHarness=agentSetup+String.raw`
const file='src/delivery.js'
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start'||method==='thread/resume')send({id,result:{thread:{id:thread}}})
  if(method!=='turn/start')return
  const prompt=params.input[0].text
  const turnId='capture-turn'
  const emit=(method,item)=>send({method,params:{threadId:thread,turnId,item}})
  const tool=(id,tool,args,completion)=>{
    const data={id,type:'mcpToolCall',server:'workspace_artifacts',tool}
    emit('item/started',{...data,status:'inProgress',arguments:args})
    emit('item/completed',{...data,...completion})
  }
  const finish=status=>send({method:'turn/completed',params:{threadId:thread,turn:{id:turnId,status}}})
  send({id,result:{turn:{id:turnId}}})
  try {
    const capture=()=>{
      const args={path:file,start_line:2,end_line:4}
      const result=mcp('tools/call',{name:'capture_code_evidence',arguments:args})
      assert.ok(!result.isError)
      tool('captured','capture_code_evidence',args,{status:'completed',result})
      return JSON.parse(result.content[0].text)
    }
    if(prompt.includes('Continue without the missing citation.')){
      assert.match(prompt,/Do not retry capture or use other sources/)
      assert.match(prompt,/mark them as unverified/)
      call('create_document',{title:'Proposed delivery',operation_id:'no-citations',
        markdown:'Propose bounded retries. **Unverified** — current retry behavior needs review.'})
      emit('item/completed',{id:'reply',type:'agentMessage',text:'Saved the proposal without a citation.'})
      return finish('completed')
    }
    if(prompt.includes('Corrected range')){
      const args={path:file,start_line:12,end_line:15}
      const result=mcp('tools/call',{name:'capture_code_evidence',arguments:args})
      assert.equal(result.isError,true)
      tool('range','capture_code_evidence',args,{status:'failed',result})
      capture()
      return finish('completed')
    }
    if(prompt.includes('Authorized')){
      const evidence=capture()
      assert.equal(evidence.provenance,'verified_at_capture')
      assert.equal(evidence.lines.length,3)
      assert.ok(!JSON.stringify(evidence).includes('outside-range'))
      call('create_document',{title:'Delivery',operation_id:'delivery',
        markdown:'The handler schedules a delivery. '+evidence.citation})
      return finish('completed')
    }
    if(prompt.includes('additional')){
      const args={path:'../outside.js'}
      const result=mcp('tools/call',{name:'capture_code_evidence',arguments:args})
      assert.equal(result.isError,true)
      tool('denied','capture_code_evidence',args,{status:'completed',result})
      return finish('completed')
    }
    if(prompt.includes('Partial')){
      const evidence=capture()
      call('create_document',{title:'Partial design',operation_id:'partial',
        markdown:'A delivery is scheduled. '+evidence.citation})
      tool('blocked','capture_code_evidence',{path:'notes.md'},{status:'declined'})
      return finish('interrupted')
    }
    const args={diagram:{id:'delivery',title:'Delivery flow',nodes:[{id:'send',label:'Send delivery'}],edges:[]}}
    const result=mcp('tools/call',{name:'preview_diagram',arguments:args})
    assert.ok(!result.isError,result.content[0].text)
    tool('preview','preview_diagram',args,{status:'completed',result})
    tool('blocked','capture_code_evidence',{path:file},{status:'failed',error:{message:'Automatic review declined this capture.'}})
    finish('interrupted')
  } catch(error){
    emit('item/completed',{id:'error-message',type:'agentMessage',text:error.message})
    finish('failed')
  }
})
`

test('citation capture keeps a clean tree and offers explicit recovery after a blocked preview or partial draft',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-citation-'))
  const repo=join(dir,'repo'),data=join(dir,'data'),file='src/delivery.js'
  const git=(...args)=>execFileSync('git',['-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8'}).trim()
  const sql=query=>execFileSync('sqlite3',['-cmd','.timeout 5000',join(data,'workspace.sqlite'),query],{encoding:'utf8'}).trim()
  const screenshots=process.env.REPO_WORKSPACE_CODE_EVIDENCE_SCREENSHOTS
  const oldPath=process.env.PATH,oldData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server
  try {
    const source="// outside-range\nexport function deliver() {\n  return 'scheduled'\n}\n"
    await mkdir(join(repo,'src'),{recursive:true})
    await writeFile(join(repo,file),source)
    await writeFile(join(repo,'notes.md'),'Separate document.\n')
    await writeFile(join(dir,'outside.js'),'Outside the session.\n')
    await writeFile(join(dir,'codex'),recoveryHarness,{mode:0o700})
    git('init','--quiet')
    git('add','.')
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','Delivery')
    const commit=git('rev-parse','HEAD')
    const checkTree=()=>{
      assert.equal(git('status','--porcelain'),'')
      assert.equal(git('diff','HEAD'),'')
      assert.equal(git('rev-parse','HEAD'),commit)
    }
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=data
    server=await createServer({configFile:'vite.web.config.js',server:{port:5197,strictPort:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const desktop={width:1400,height:900}
    const page=await browser.newPage({viewport:desktop})
    page.setDefaultTimeout(18000)
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    const message=page.getByRole('textbox',{name:'Message'})
    const submit=page.getByRole('button',{name:'Send message'})
    const ask=async text=>{await message.fill(text);await submit.click()}
    const notice=page.locator('.capture-result[data-current]')
    await chooseWorkspacePath(page,repo)
    const initial='Preview a delivery design. Cite only src/delivery.js and leave files unchanged.'
    await ask(initial)
    await notice.getByText('Automatic review declined this capture.',{exact:false}).waitFor()
    await notice.getByText(file,{exact:true}).waitFor()
    assert.match(await notice.innerText(),/Diagram preview generated.*No editable draft/)
    await page.locator('.tool-image-shortcut button').waitFor()
    assert.equal(sql('SELECT count(*) FROM code_evidence'),'0')
    assert.equal(sql('SELECT count(*) FROM doc_versions'),'0')
    checkTree()
    for(const [label,size] of [['desktop',desktop],['compact',{width:420,height:740}]]){
      await page.setViewportSize(size)
      await notice.scrollIntoViewIfNeeded()
      const box=await notice.boundingBox()
      assert.ok(box.x>=0 && box.x+box.width<=size.width)
      assert.ok(await notice.evaluate(el=>el.scrollWidth<=el.clientWidth))
      if(screenshots)await page.screenshot({path:join(screenshots,'capture-'+label+'.png')})
    }
    await notice.getByRole('button',{name:'Stop here'}).click()
    await notice.getByText('Stopped here. No follow-up sent.').waitFor()
    assert.equal(await message.inputValue(),'')
    await page.reload()
    await notice.getByRole('button',{name:'Revise request'}).click()
    assert.equal(await message.inputValue(),initial)
    await message.fill('Preserve my draft.')
    await notice.getByRole('button',{name:'Revise request'}).click()
    assert.equal(await message.inputValue(),'Preserve my draft.')
    await notice.getByRole('button',{name:'Continue without citation'}).click()
    assert.match(await message.inputValue(),/^Preserve my draft\.\n\nContinue without.*unverified\.$/)
    assert.equal(sql('SELECT count(*) FROM turn_runs'),'1')
    await page.setViewportSize(desktop)
    await submit.click()
    await page.getByRole('heading',{name:'Proposed delivery'}).waitFor()
    await page.locator('#body').getByText('Unverified',{exact:true}).waitFor()
    await page.reload()
    await page.getByRole('heading',{name:'Proposed delivery'}).waitFor()
    await showTranscript(page)
    await page.getByText('Saved the proposal without a citation.').waitFor()
    await page.locator('.capture-result').getByText(file,{exact:true}).waitFor()
    assert.equal(await notice.count(),0)
    assert.equal(sql('SELECT count(*) FROM code_evidence'),'0')
    checkTree()

    await ask('Check an additional file outside the workspace.')
    await notice.getByText('../outside.js',{exact:true}).waitFor()
    assert.match(await notice.innerText(),/relative to the session folder/)
    await page.getByRole('heading',{name:'Proposed delivery'}).waitFor()
    assert.match(await notice.innerText(),/saved draft was available in Document/)
    assert.equal(sql('SELECT count(*) FROM code_evidence'),'0')
    checkTree()

    await showSessions(page)
    await page.getByRole('button',{name:'New agent session'}).click()
    await chooseWorkspacePath(page,repo)
    await ask('Authorized capture of src/delivery.js lines 2–4.')
    await page.getByRole('heading',{name:'Delivery',exact:true}).waitFor()
    const saved=JSON.parse(sql('SELECT snapshot FROM code_evidence'))
    assert.equal(saved.source.path,file)
    assert.equal(saved.source.text,source)
    assert.equal(saved.source.revision.commit,commit)
    assert.deepEqual([saved.startLine,saved.endLine],[2,4])
    assert.equal(await notice.count(),0)
    const link=page.getByRole('button',{name:/Source 1, src\/delivery\.js:2–4/})
    await openFromPreview(page,link)
    const modal=page.getByRole('dialog',{name:'Code evidence',exact:true})
    await modal.getByText('Git commit '+commit,{exact:false}).waitFor()
    assert.equal(await modal.locator('.code-evidence-row.selected').count(),3)
    await modal.getByRole('button',{name:'Close code evidence'}).click()
    checkTree()

    await showSessions(page)
    await page.getByRole('button',{name:'New agent session'}).click()
    await chooseWorkspacePath(page,repo)
    await ask('Partial design. Capture only src/delivery.js.')
    await page.getByRole('heading',{name:'Partial design'}).waitFor()
    await showTranscript(page)
    await notice.getByText('notes.md',{exact:true}).waitFor()
    assert.match(await notice.innerText(),/No reason provided\./)
    assert.match(await notice.innerText(),/draft.*Document/)
    await page.getByRole('heading',{name:'Partial design'}).waitFor()
    await link.waitFor()
    assert.doesNotMatch(await notice.innerText(),/later capture/)
    if(screenshots)await page.screenshot({path:join(screenshots,'capture-partial.png')})
    await ask('Corrected range for delivery.js after a line number error.')
    await notice.getByText(/later capture of this file succeeded/).waitFor()
    assert.match(await notice.innerText(),/Check the cited lines/)
    await link.waitFor()
    assert.equal(sql('SELECT count(*) FROM code_evidence'),'1')
    checkTree()
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if(oldData===undefined)delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})
