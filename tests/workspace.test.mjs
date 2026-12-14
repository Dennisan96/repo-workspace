import {showTranscript,showSessions,showComposerTools} from './fixtures/folio.mjs'
import {openDocumentAction} from './fixtures/document-actions.mjs'
import {deliverySequence,deliveryState} from './fixtures/sequence-state.mjs'
import {ganttFixture,barFixture,lineFixture} from './fixtures/gantt-chart.mjs'
import recordDiagrams from './fixtures/er-class.json' with {type:'json'}
import {flowExtensions} from './fixtures/flow-extensions.mjs'
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { chromium, webkit } from 'playwright-core'
import { invoiceDiagram, scoreInvoiceDiagram } from './fixtures/invoice-diagram.mjs'
import { agentTrigger, effortRow, modelPill, modelRow, setHarness } from './fixtures/agent-settings.mjs'
import { resolveDocFont, resolveTheme, resolveUiDensity } from '../src/themes.js'

let browser
before(async () => {
  browser = process.env.TEST_BROWSER==='webkit' ? await webkit.launch() : await chromium.launch({channel:'chrome'})
})
after(async () => { await browser?.close() })

async function openChanges(page) {
  const queue=page.getByRole('region',{name:'Review changes'})
  if (!await queue.isVisible()) await page.getByRole('button',{name:'Changes',exact:true}).click()
  return queue
}

function viewDocument(queue) {
  return queue.getByRole('button',{name:'View document',exact:true}).click()
}

async function previewSuggestion(page,id) {
  const queue=await openChanges(page)
  await queue.getByRole('checkbox',{name:'Preview suggestion '+id,exact:true}).check()
  await viewDocument(queue)
}

async function acceptAllChanges(page) {
  const queue=await openChanges(page)
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
}

async function workspace(t, withArtifact=true, pageOptions, bindOnOpen=true) {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-ui-'))
  const db = join(dir, 'artifact.sqlite')
  const context=await browser.newContext(pageOptions)
  const page=await context.newPage()
  page.setDefaultTimeout(3500)
  t.after(async () => { await page.context().close(); await rm(dir, {recursive:true,force:true}) })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(() => assert.deepEqual(errors, []))
  const state = {beforeSuggest:undefined,harnesses:[
    {id:'codex',label:'Codex',available:true,canDiscoverCommands:false,canListSessions:true},
    {id:'claude',label:'Claude Code',available:false,canDiscoverCommands:true,canListSessions:true},
  ], folder:dir, bindings:new Map(), screens:new Map(), nativeSelections:0,
    chats:new Map(), submissions:[], answers:[], events:[],
    sessions:[], prefs:{}, agentSettings:new Map(), drafts:new Map(), pendingSubmissions:new Map(), docReviews:new Map()}
  const binding=folder=>({folder,identity:'fixture:'+folder})
  const snapshot=sessionId=>state.chats.get(sessionId) || {revision:0,chat:{remote:null,commands:[],items:[]},turn:null}
  const storeSnapshot=(sessionId,chat,turn)=> {
    const next={revision:snapshot(sessionId).revision+1,chat,turn}
    state.chats.set(sessionId,next)
    return next
  }
  const waiting=new Map()
  state.waitForTurn=index=>{
    if (state.submissions[index]) return Promise.resolve(state.submissions[index])
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('No host submission at index '+index)),3500)
      waiting.set(index,submission=>{clearTimeout(timer);resolve(submission)})
    })
  }
  state.update=(index,{items=[],commands,remote,settings,...change}={})=>{
    const submission=state.submissions[index]
    assert.ok(submission,'A fixture update requires a claimed turn')
    const {sessionId,userItem,runId}=submission
    const before=snapshot(sessionId)
    assert.equal(before.turn.runId,runId)
    const chat=structuredClone(before.chat)
    const turn={...before.turn,...change}
    if (remote!==undefined) chat.remote=remote
    if (commands) chat.commands=commands
    if (settings) {
      chat.settings=settings
      turn.settings=settings
    }
    if (turn.accepted && !before.turn.accepted) {
      chat.items.push(userItem)
      chat.title ||= (userItem.title ?? userItem.displayText ?? userItem.text).replace(/\s+/g,' ').slice(0,70)
    }
    for (const output of items) {
      const id=runId+':'+output.id
      const found=chat.items.findIndex(item=>item.id===id)
      const item={...output,id}
      if (found===-1) chat.items.push(item)
      else chat.items[found]=item
    }
    return storeSnapshot(sessionId,chat,turn)
  }
  state.accept=async(index,change={})=>{
    const submission=await state.waitForTurn(index)
    state.update(index,{accepted:true,state:'running',remote:submission.resume || 'fixture-'+index,...change})
    return submission
  }
  state.complete=(index,items=[])=>state.update(index,{state:'completed',requests:[],items})
  const mutations=new Set(['create_document','suggest','apply','dismiss','commit_changes','resolve_comment','reopen_comment'])
  state.push=frame=>page.evaluate(payload=>window.pushWorkspaceChat(payload),{v:1,hostEpoch:'fixture',...frame})
  state.emitArtifact=()=>Promise.all(context.pages().map(tab=>tab.evaluate(()=>window.pushWorkspaceArtifact?.()).catch(()=>{})))
  const store = (cmd,args) => {
    const result=JSON.parse(execFileSync(resolve('src-tauri/target/debug/examples/test_host'),[db],{
      input:JSON.stringify({cmd,args:args ?? {}}),encoding:'utf8',
    }))
    if (mutations.has(cmd)) void state.emitArtifact()
    return result
  }
  const seedLegacyDocument=({title,markdown,op})=>{
    store('snapshot')
    const fixture=new DatabaseSync(db)
    try {
      fixture.exec('BEGIN')
      fixture.prepare('INSERT INTO documents(id,title) VALUES (?,?)').run('default',title)
      fixture.prepare('INSERT INTO doc_versions(doc_id,version,doc) VALUES (?,1,?)')
        .run('default',JSON.stringify({title:'',body:''}))
      const {lastInsertRowid:proposal_id}=fixture.prepare(
        "INSERT INTO doc_proposals(doc_id,author,op,base,edits) VALUES (?,'codex',?,1,?)"
      ).run('default',op,JSON.stringify([{target:'title',value:title},{target:'body',value:markdown}]))
      fixture.exec('COMMIT')
      void state.emitArtifact()
      return {proposal_id:Number(proposal_id)}
    } finally {
      fixture.close()
    }
  }
  if (withArtifact) {
    const creation=store('suggest',{base:0,op:'fixture',edits:[{target:'body',value:'The router dispatches delivery events.'}]})
    store('apply',{head:1,ids:[creation.proposal_id]})
  }
  await page.context().route('https://workspace.test/**', route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html'
    return route.fulfill({path:join(resolve('dist'), name)})
  })
  await page.context().exposeFunction('host', async (cmd,args) => {
    const {sessionId, ...data}=args
    if(cmd==='trace_ui'){state.events.push({sessionId,...data});return}
    if(cmd==='choose_repo') {
      state.nativeSelections++
      const folder=state.nativeFolder ? await state.nativeFolder() : state.folder
      if (!folder) return null
      state.bindings.set(sessionId,folder)
      return binding(folder)
    }
    if(cmd==='repo_git_status') {
      assert.deepEqual(data.binding,binding(state.bindings.get(sessionId)))
      return null
    }
    if(cmd==='copy_review') return state.copyReview?.(data.content)
    if(cmd==='check_citations') return state.checkCitations(data)
    if(cmd==='read_citation_upkeep_history') return state.citationActivity?.(data) || {entries:[]}
    if(cmd==='read_citation_upkeep' || cmd==='set_citation_upkeep') {
      const folder=state.bindings.get(sessionId)
      assert.ok(folder)
      assert.deepEqual(data.binding,binding(folder))
      state.citationModes ||= new Map()
      if (cmd==='set_citation_upkeep') {
        if (state.failUpkeepSave) throw new Error('Fixture storage failure')
        state.citationModes.set(folder,data.mode)
      }
      return {mode:state.citationModes.get(folder) || 'automatic'}
    }
    if(cmd==='open_code_evidence' && state.openCodeEvidence) return state.openCodeEvidence(data)
    if(cmd==='use_folder') {
      await state.beforeUseFolder?.()
      const path=state.bindings.get(args.sourceId)
      assert.ok(path)
      if (data.expectedFolder && data.expectedFolder!==path) throw new Error('The selected folder changed. Choose the folder again.')
      state.bindings.set(sessionId,path);return binding(path)
    }
    if(cmd==='save_chat') {
      assert.equal(data.expectedRevision,0)
      assert.equal(snapshot(sessionId).revision,0)
      return storeSnapshot(sessionId,JSON.parse(data.data),null)
    }
    if(cmd==='read_chat') return state.chats.has(sessionId) ? JSON.stringify(snapshot(sessionId).chat) : null
    if(cmd==='chat_stream_replay') {
      if (!state.pushEnabled) throw new Error('Push unavailable in this fixture')
      return {hostEpoch:'fixture',frames:[]}
    }
    if(cmd==='turn_snapshot') {
      await state.beforeSnapshot?.(args)
      const current=snapshot(sessionId)
      return current.revision===data.since ? null : current
    }
    if(cmd==='turn_submit') {
      state.submitAttempts=(state.submitAttempts || 0)+1
      const current=snapshot(sessionId)
      if (current.turn?.runId===data.runId) return current
      if (current.revision!==data.expectedRevision) throw new Error('The chat changed. Refresh it before sending.')
      if (['starting','running','awaiting_input'].includes(current.turn?.state)) throw new Error('A turn is already active.')
      if (current.turn?.state==='uncertain' && !current.turn.uncertainAcknowledged) throw new Error('Review the uncertain delivery before sending another message.')
      assert.ok(state.bindings.get(sessionId))
      assert.deepEqual(data.binding,binding(state.bindings.get(sessionId)))
      assert.equal(data.userItem.id,data.runId)
      const chat={...current.chat,harness:data.harness,external:data.external}
      const next=storeSnapshot(sessionId,chat,{runId:data.runId,state:'starting',accepted:false,requests:[],userItem:data.userItem})
      const index=state.submissions.length
      const submission={sessionId,...data}
      state.submissions.push(submission)
      waiting.get(index)?.(submission)
      waiting.delete(index)
      await state.afterSubmit?.(index)
      return next
    }
    if(cmd==='turn_answer') {
      const current=snapshot(sessionId)
      if (current.turn?.runId!==data.runId || !current.turn.requests.some(request=>request.id===data.requestId)) {
        throw new Error('This request is no longer pending.')
      }
      state.answers.push({sessionId,...data})
      const requests=current.turn.requests.filter(request=>request.id!==data.requestId)
      return storeSnapshot(sessionId,current.chat,{...current.turn,requests,state:requests.length?'awaiting_input':'running'})
    }
    if(cmd==='turn_stop') {
      const current=snapshot(sessionId)
      assert.equal(current.turn?.runId,data.runId)
      return storeSnapshot(sessionId,current.chat,{...current.turn,requests:[],state:'interrupted',error:'Turn stopped.'})
    }
    if(cmd==='turn_acknowledge_uncertain') {
      const current=snapshot(sessionId)
      if (current.turn?.runId!==data.runId || current.turn.state!=='uncertain') {
        throw new Error('This uncertain delivery is no longer current. Refresh the chat.')
      }
      return storeSnapshot(sessionId,current.chat,{...current.turn,uncertainAcknowledged:true})
    }
    if(cmd==='list_sessions') {
      await state.beforeCatalogRead?.()
      return {
        dataDirectory:dir,
        sessions:state.sessions.map(s=>({...s,draft:state.drafts.get(s.id)?.text ?? s.draft ?? '',
          turnState:snapshot(s.id).turn?.state,turnRevision:snapshot(s.id).revision})),
        activeSession:state.prefs.activeSession || null,
        sidebarCollapsed:state.prefs.sidebarCollapsed==='true',
        theme:resolveTheme(state.prefs.theme).id,
        docFont:resolveDocFont(state.prefs.docFont),
        uiDensity:resolveUiDensity(state.prefs.uiDensity),
        busySubmitBehavior:state.prefs.busySubmitBehavior ?? 'queue',
        agentDefaults:{harness:state.prefs.defaultHarness || 'codex',
          models:Object.fromEntries(['codex','claude'].map(h=>[h,state.prefs['lastModel:'+h] || null])),
          efforts:Object.fromEntries(['codex','claude'].map(h=>[h,state.prefs['lastEffort:'+h] || null])),
          autoThreadTitles:state.prefs.autoThreadTitles!=='false'},
      }
    }
    if(cmd==='upsert_session') {
      const existing=state.sessions.find(s=>s.id===sessionId)
      if (existing) Object.assign(existing,data.session)
      else state.sessions.unshift({id:sessionId,title:'New session',folder:null,harness:'codex',started:false,nativeChat:false,repoDocument:false,activeDocId:null,...data.session})
      return state.sessions.find(s=>s.id===sessionId)
    }
    if(cmd==='manage_session') {
      const record=state.sessions.find(session=>session.id===sessionId)
      const {kind,title}=data.operation
      if (kind==='rename') Object.assign(record,{title,customTitle:true})
      if (kind==='archive') record.archivedAt=Date.now()
      if (kind==='restore') record.archivedAt=null
      if (kind==='delete') {
        state.sessions.splice(state.sessions.indexOf(record),1)
        return {deleted:true}
      }
      return {title:record.title,customTitle:record.customTitle,archivedAt:record.archivedAt}
    }
    if(cmd==='read_agent_settings' || cmd==='set_agent_setting') {
      if (data.binding) assert.deepEqual(data.binding,binding(state.bindings.get(sessionId)))
      const unbound=JSON.stringify([sessionId,null,data.harness])
      const key=JSON.stringify([sessionId,data.binding,data.harness])
      const saved=state.agentSettings.get(key) || {}
      if (cmd==='read_agent_settings') {
        const result={...state.agentSettings.get(unbound),...saved}
        await state.beforeSettingsRead?.(data)
        return result
      }
      await state.beforeSettingsWrite?.(data)
      saved[data.field]=data.value
      state.agentSettings.set(key,saved)
      if (data.field!=='permissionMode') {
        state.prefs[(data.field==='model' ? 'lastModel:' : 'lastEffort:')+data.harness]=data.value || ''
      }
      return null
    }
    if(cmd==='set_workspace_pref') {
      if (!['activeSession','sidebarCollapsed','theme','docFont','uiDensity','busySubmitBehavior','defaultHarness','autoThreadTitles','lastModel:claude','lastModel:codex','lastEffort:claude','lastEffort:codex'].includes(data.key)) throw new Error('Unsupported workspace preference')
      if (data.key==='theme' && resolveTheme(data.value).id!==data.value) throw new Error('Unknown workspace theme')
      if (data.key==='docFont' && resolveDocFont(data.value)!==data.value) throw new Error('Unknown document heading font')
      if (data.key==='uiDensity' && resolveUiDensity(data.value)!==data.value) throw new Error('Unknown interface density')
      if (data.key==='busySubmitBehavior' && !['queue','steer'].includes(data.value)) throw new Error('Unknown follow-up behavior')
      state.prefs[data.key]=data.value
      return null
    }
    if(cmd==='migrate_client_state') {
      const p=data.payload || {}
      for (const s of [...(p.sessions || [])].reverse()) {
        if (!state.sessions.some(existing=>existing.id===s.id)) state.sessions.unshift({...s})
      }
      for (const [sid,d] of Object.entries(p.drafts || {})) {
        if (!state.drafts.has(sid)) state.drafts.set(sid,d)
      }
      for (const sub of p.pendingSubmissions || []) {
        const key=sub.sessionId+':'+sub.runId
        if (!state.pendingSubmissions.has(key)) state.pendingSubmissions.set(key,sub)
      }
      for (const rev of p.docReviewStates || []) {
        const key=rev.sessionId+':'+(rev.docId || 'default')
        if (!state.docReviews.has(key)) {
          state.docReviews.set(key,{
            docId:rev.docId || 'default',
            reviewFormat:rev.reviewFormat===2 ? 2 : 2,
            reviewHead:rev.reviewFormat===2 ? (rev.reviewHead ?? null) : null,
            reviewAccepted:rev.reviewFormat===2 ? (rev.reviewAccepted || []) : [],
            previewedProposal:rev.previewedProposal ?? null,
            feedbackPreviews:rev.feedbackPreviews || [],
            fieldDrafts:rev.fieldDrafts || {},
            panelState:rev.panelState ?? null,
          })
        }
      }
      for (const [k,v] of Object.entries(p.prefs || {})) {
        if (k==='theme' && resolveTheme(v).id!==v) continue
        if (k==='docFont' && resolveDocFont(v)!==v) continue
        if (k==='uiDensity' && resolveUiDensity(v)!==v) continue
        if (!(k in state.prefs)) state.prefs[k]=v
      }
      return {ok:true}
    }
    if(cmd==='read_session_draft') {
      const stored=state.drafts.get(sessionId) || {text:'',textId:'initial',references:[],version:''}
      if (data.sinceVersion!==undefined && data.sinceVersion===stored.version) return null
      return stored
    }
    if(cmd===state.failWrite) throw new Error('Fixture storage failure')
    if(cmd==='save_session_draft') {
      state.drafts.set(sessionId,{images:state.drafts.get(sessionId)?.images,text:data.text,textId:data.textId,references:data.references,version:data.version})
      return null
    }
    if (cmd==='add_session_image' || cmd==='remove_session_image') {
      const previous=state.drafts.get(sessionId) || {text:'',textId:'initial',references:[]}
      const images=previous.images || []
      const draft={...previous,version:crypto.randomUUID(),images:cmd==='add_session_image'
        ? [...images,{id:crypto.randomUUID(),name:data.image.name,mime:data.image.mime,data:data.image.data}]
        : images.filter(image=>image.id!==data.id)}
      state.drafts.set(sessionId,draft)
      return draft
    }
    if (cmd==='read_session_image') {
      state.imageReads ||= []
      state.imageReads.push(data.id)
      if (state.readSavedImage) return state.readSavedImage(data)
      const image=state.drafts.get(sessionId)?.images?.find(image=>image.id===data.id)
      if (!image) throw new Error('Image not found')
      return {url:'data:'+image.mime+';base64,'+image.data}
    }
    if(cmd==='save_pending_submission') {
      await state.beforePendingSubmission?.()

      state.pendingSubmissions.set(sessionId+':'+data.runId,{text:data.text,textId:data.textId,references:data.references})
      return null
    }
    if(cmd==='consume_pending_submission') {
      const key=sessionId+':'+data.runId
      const sub=state.pendingSubmissions.get(key) || null
      state.pendingSubmissions.delete(key)
      return sub
    }
    if(cmd==='delete_pending_submission') {
      state.pendingSubmissions.delete(sessionId+':'+data.runId)
      return null
    }
    if(cmd==='read_doc_review_state') {
      const docId=data.docId || 'default'
      return state.docReviews.get(sessionId+':'+docId) || {
        docId,reviewFormat:2,reviewHead:null,reviewAccepted:[],
        previewedProposal:null,feedbackPreviews:[],fieldDrafts:{},panelState:null,
      }
    }
    if(cmd==='save_doc_review_state') {
      const docId=data.docId || 'default'
      const key=sessionId+':'+docId
      const current=state.docReviews.get(key) || {
        docId,reviewFormat:2,reviewHead:null,reviewAccepted:[],
        previewedProposal:null,feedbackPreviews:[],fieldDrafts:{},panelState:null,
      }
      const next={...current,...data.patch}
      state.docReviews.set(key,next)
      return next
    }
    if(cmd==='list_repo_documents' || cmd==='set_repo_document_roots') {
      const folder=state.bindings.get(sessionId)
      assert.ok(folder)
      assert.deepEqual(data.binding,binding(folder))
      state.documentRoots ||= new Map()
      if (cmd==='set_repo_document_roots') {
        if (state.failRootsSave) throw new Error('Fixture storage failure')
        state.documentRoots.set(folder,data.roots)
        return data.roots
      }
      return {entries:[],roots:state.documentRoots.get(folder) || ['docs']}
    }
    if(cmd==='list_workspace_documents') return {activeDocId:'default',documents:[]}
    if(cmd==='list_harnesses') return state.getHarnesses ? state.getHarnesses() : state.harnesses
    if(cmd==='list_harness_commands') return state.discoverCommands?.(state.bindings.get(sessionId),data.harness) || []
    if(cmd==='list_harness_settings') return state.discoverSettings?.(data.harness) || {}
    if(cmd==='list_external_sessions') return state.listExternal?.(data)
    if(cmd==='read_external_session') return {...await state.readExternal?.(data),pageId:data.cursor || 'latest'}
    if(cmd==='read_external_session_image') return state.readExternalImage?.(data)
    if(cmd==='attach_external_session') {
      const folder=state.bindings.get(sessionId)
      assert.deepEqual(data.binding,binding(folder))
      const known=state.sessions.find(s=>s.upstreamId===data.upstreamId && s.folder===folder && s.harness===data.harness)
      if (known) return known
      const history=await Promise.all(data.pages.map(({cursor})=>state.readExternal({...data,cursor})))
      const {session}=history[0]
      const id=data.upstreamId
      const record={id,title:session.title,folder,harness:data.harness,started:true,nativeChat:true,external:true,upstreamId:id}
      const items=history.reverse().flatMap(page=>page.messages).map(item=>({...item,id:'native:'+data.harness+':'+item.id}))
      state.bindings.set(id,folder)
      state.sessions.unshift(record)
      storeSnapshot(id,{remote:id,harness:data.harness,external:true,commands:[],items},null)
      return record
    }
    if(cmd==='read_screen') return state.screens.get(sessionId) || null
    if(cmd==='record_diagram_preview_width') {
      state.previewWidths?.push({width:data.width,source:data.source})
      return null
    }
    if(cmd==='snapshot') {
      await state.beforeArtifactSnapshot?.()
      if (state.artifactSnapshot) return state.artifactSnapshot(data)
    }
    if(cmd==='suggest') await state.beforeSuggest?.()
    if(cmd==='dismiss') await state.beforeDiscard?.(data)
    if(cmd==='resolve_comment') await state.beforeResolve?.()
    if(cmd==='post_comment_reply' && state.postCommentReply) return state.postCommentReply(data)
    return store(cmd,data)
  })
  await page.context().addInitScript(() => {
    const callbacks=new Map()
    const listeners=new Map()
    let sequence=0
    window.pushWorkspaceArtifact=()=>{
      for (const [id,{event,handler}] of listeners) {
        if (event==='workspace-artifact-update') callbacks.get(handler)?.({id,event,payload:sequence++})
      }
    }
    window.pushWorkspaceChat=payload=>{
      for (const [id,{event,handler}] of listeners) {
        if (event==='workspace-chat-update') callbacks.get(handler)?.({id,event,payload})
      }
    }
    window.__TAURI_INTERNALS__ = {
      transformCallback: callback=>{
        const id=++sequence
        callbacks.set(id,callback)
        return id
      },
      invoke: (cmd,args) => {
        if(cmd==='plugin:event|listen') {
          const id=++sequence
          listeners.set(id,args)
          return Promise.resolve(id)
        }
        if(cmd==='plugin:event|unlisten') {
          listeners.delete(args.eventId)
          return Promise.resolve()
        }
        if(cmd==='workspace_request')return window.host(args.request.command,{sessionId:args.sessionId,...args.request.args})
        return window.host(cmd,args)
      }
    }
  })
  async function open() {
    await page.goto('https://workspace.test')
    if (bindOnOpen && !state.bindings.size) {
      await page.locator('#open').click()
      await page.locator('#repo').getByText(state.folder.split('/').pop(),{exact:true}).waitFor()
    }
    if (withArtifact) {
      await page.locator('.document:visible, .document-button:visible').first().waitFor()
      if(await page.locator('.document').isHidden())await page.locator('.document-button').click()
      await page.getByRole('button',{name:'Email events',exact:true}).waitFor()
    }
  }
  await open()
  return {page,open,state,store,seedLegacyDocument}
}

test('Folio keeps one composer, approvals, and responses with the open document',async t=>{
  const {page,state}=await workspace(t,true,{viewport:{width:1320,height:860},reducedMotion:'reduce'})
  const button=name=>page.getByRole('button',{name,exact:true})
  const documentPane=page.getByRole('complementary',{name:'Session document'})
  const chat=page.getByRole('region',{name:'Agent chat'})
  const composer=page.locator('.composer')
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const shots=process.env.FOLIO_LAYOUT_SCREENSHOTS
  const capture=async name=>{if (shots) await page.screenshot({path:join(shots,name+'.png')})}
  const documentWidth=await documentPane.evaluate(element=>element.clientWidth)
  assert.equal(documentWidth,1320)
  assert.equal(await chat.isVisible(),false)
  assert.equal(await page.locator('#sidebar').isVisible(),false)
  assert.equal(await button('Attach image').isVisible(),false)
  assert.equal(await prompt.getAttribute('placeholder'),'Message…')
  await capture('folio-document-wide')

  await button('Show sessions').click()
  await page.getByRole('dialog',{name:'Agent sessions'}).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await button('Show sessions').evaluate(element=>element===document.activeElement),true)

  await prompt.fill('Explain fallback routing')
  const wideComposer=await composer.boundingBox()
  await button('Show chat').click()
  await chat.waitFor()
  assert.deepEqual(await composer.boundingBox(),wideComposer)
  await button('Close chat').click()
  assert.equal(await prompt.inputValue(),'Explain fallback routing')

  await page.setViewportSize({width:390,height:740})
  await button('Email events').click()
  await page.locator('#selection-add').click()
  await documentPane.waitFor()
  assert.match(await prompt.inputValue(),/Explain fallback routing.*\[@1\]/)
  assert.equal(await page.locator('#chat-references .reference-token').innerText(),'[@1]')
  await button('Composer tools').click()
  await button('Attach image').waitFor()
  await button('Composer tools').click()
  assert.equal(await button('Attach image').isVisible(),false)
  assert.equal(await page.evaluate(()=>document.body.scrollWidth),390)
  await capture('folio-reference-compact')

  await button('Send message').click()
  await state.accept(0,{state:'awaiting_input',requests:[{id:'confirm',kind:'approval',title:'Allow fixture action',allow:true}]})
  await page.getByText('Allow fixture action',{exact:true}).waitFor()
  await documentPane.waitFor()
  await button('Allow once').click()
  await page.getByText('Allow fixture action',{exact:true}).waitFor({state:'hidden'})
  assert.equal(state.answers[0]?.requestId,'confirm')
  state.complete(0,[{id:'response',kind:'assistant',text:'Email handles the fallback route.'}])
  await button('View response').click()
  await chat.getByText('Email handles the fallback route.',{exact:true}).waitFor()
  await prompt.waitFor()
  await capture('folio-transcript-compact')
  await button('Close chat').press('Escape')
  await documentPane.waitFor()
  assert.equal(await chat.isVisible(),false)
  assert.equal(await button('Show chat').evaluate(element=>element===document.activeElement),true)
})

for (const theme of ['manuscript','editorial']) {
  test(`the split pane resizes and restores both panes in ${theme}`,async t=>{
    const {page,open,state}=await workspace(t,true,{viewport:{width:1320,height:860},reducedMotion:'reduce'})
    if (theme==='editorial') {
      await page.locator('#sidebar-toggle').click()
      await page.locator('#settings-trigger').click()
      await page.locator('[data-theme-option="editorial"]').click()
      await page.getByRole('button',{name:'Back to workspace'}).click()
    }
    const separator=page.getByRole('separator',{name:'Chat width'})
    const workspaceView=page.locator('.workspace-view')
    const chat=page.getByRole('region',{name:'Agent chat'})
    const doc=page.getByRole('complementary',{name:'Session document'})
    const graph=page.locator('#graph')
    const button=name=>page.getByRole('button',{name,exact:true})
    if (theme==='manuscript') await button('Show chat').click()
    await page.exposeFunction('lastSplitPreview',()=>state.previewWidths?.at(-1))
    const waitForWidth=(width,source)=>page.waitForFunction(async expected=>{
      const measured=await window.lastSplitPreview()
      return measured?.source===expected.source && measured.width===expected.width
    },{width,source})
    const center=async()=>{
      const {x,y,width,height}=await separator.boundingBox()
      return {x:x+width/2,y:y+height/2}
    }
    const frames=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    const expected=theme==='manuscript' ? -1 : 1
    await separator.waitFor()
    await page.waitForFunction(()=>document.querySelector('.pane-separator').hasAttribute('aria-valuenow'))
    assert.equal(await separator.getAttribute('aria-orientation'),'vertical')
    assert.equal(await separator.getAttribute('tabindex'),'0')
    assert.equal(Math.sign((await doc.boundingBox()).x-(await chat.boundingBox()).x),expected)
    await frames()
    const start=await center()
    const originalChatWidth=(await chat.boundingBox()).width
    const originalGraph=await graph.getAttribute('viewBox')
    state.previewWidths=[]

    await page.mouse.move(start.x,start.y)
    await page.mouse.down()
    assert.equal(await workspaceView.getAttribute('data-resizing'),'true')
    // The initial Folio reading column has a maximum width. Drag far enough to reflow it.
    const drag=theme==='manuscript' ? 240 : 80
    await page.mouse.move(start.x-drag,start.y+20,{steps:4})
    await frames()
    assert.ok(Math.abs((await center()).x-(start.x-drag))<1)
    assert.ok(Math.abs((await chat.boundingBox()).width-(originalChatWidth-drag*expected))<1)
    assert.equal(await graph.getAttribute('viewBox'),originalGraph)
    assert.deepEqual(state.previewWidths,[])
    await page.mouse.up()
    await frames()
    assert.equal(await workspaceView.getAttribute('data-resizing'),null)
    assert.notEqual(await graph.getAttribute('viewBox'),originalGraph)
    const openWidth=await doc.locator('#body').evaluate(node=>node.clientWidth)
    await waitForWidth(openWidth,'open_panel')
    assert.deepEqual(state.previewWidths,[{width:openWidth,source:'open_panel'}])

    const dragged=await center()
    await button('Close document').click()
    await separator.waitFor({state:'hidden'})
    await waitForWidth(openWidth,'expected_panel')
    await button('Document').click()
    await open()
    if (theme==='manuscript') await button('Show chat').click()
    assert.ok(Math.abs((await center()).x-dragged.x)<1)
    await separator.press('ArrowRight')
    assert.ok(Math.abs((await center()).x-dragged.x-24)<1)
    await separator.press('ArrowLeft')
    assert.ok(Math.abs((await center()).x-dragged.x)<1)

    await separator.press('Home')
    assert.equal((await chat.boundingBox()).width,260)
    assert.equal(await separator.getAttribute('aria-valuenow'),await separator.getAttribute('aria-valuemin'))
    await separator.press('End')
    assert.ok(Math.abs((await doc.boundingBox()).width-320)<1)
    assert.equal(await separator.getAttribute('aria-valuenow'),await separator.getAttribute('aria-valuemax'))
    const edge=await center()
    await page.mouse.move(edge.x,edge.y)
    await page.mouse.down()
    await page.mouse.move(expected===1 ? 1319 : 0,edge.y)
    await page.mouse.up()
    assert.ok(Math.abs((await doc.boundingBox()).width-320)<1)

    await separator.dblclick()
    assert.equal((await chat.boundingBox()).width,originalChatWidth)
    await separator.press('ArrowLeft')
    await separator.press('Enter')
    assert.equal((await chat.boundingBox()).width,originalChatWidth)

    await button(theme==='manuscript' ? 'Close chat' : 'Expand review').click()
    await separator.waitFor({state:'hidden'})
    await button('Show chat').click()
    await separator.waitFor()
    for (const width of [800,390]) {
      await page.setViewportSize({width,height:860})
      await separator.waitFor({state:'hidden'})
      await doc.waitFor({state:theme==='manuscript' ? 'hidden' : 'visible'})
    }
    await page.setViewportSize({width:900,height:860})
    await separator.waitFor()
    await separator.press('End')
    assert.ok(Math.abs((await doc.boundingBox()).width-320)<1)
    assert.ok((await chat.boundingBox()).width>=260)
  })
}

test('Settings applies appearance choices and returns to the active session', async t=>{
  const {page,state}=await workspace(t,false)
  const trigger=page.locator('#settings-trigger')
  const panel=page.getByRole('region',{name:'Settings',exact:true})
  const current=page.locator('#settings-trigger-theme')
  const gallery=panel.getByRole('radiogroup',{name:'Workspace theme'})
  const option=id=>gallery.locator('[data-theme-option="'+id+'"]')
  const html=page.locator('html')
  assert.equal(await html.getAttribute('data-theme'),'manuscript')
  assert.equal(await current.innerText(),'Manuscript')
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Keep this draft')

  await trigger.click()
  await panel.waitFor()
  assert.equal(await trigger.getAttribute('aria-expanded'),'true')
  assert.equal(await panel.evaluate(el=>el===document.activeElement),true)
  assert.equal(await page.locator('.topbar').isHidden(),true)
  assert.equal(await prompt.isHidden(),true)
  assert.deepEqual(await gallery.getByRole('radio').evaluateAll(radios=>radios.map(radio=>radio.dataset.themeOption)),
    ['manuscript','espresso','editorial','obsidian','swiss','nordic','botanical'])
  assert.equal(await gallery.locator('.theme-mini-col').count(),21)
  assert.equal(await option('manuscript').getAttribute('aria-checked'),'true')

  await option('editorial').click()
  await page.waitForFunction(()=>document.documentElement.dataset.theme==='editorial')
  assert.equal(await html.getAttribute('data-color-scheme'),'light')
  assert.equal(await option('editorial').getAttribute('aria-checked'),'true')
  assert.equal(await option('manuscript').getAttribute('aria-checked'),'false')
  assert.equal(await current.innerText(),'Editorial Paper')
  await option('editorial').press('ArrowDown')
  await page.waitForFunction(()=>document.documentElement.dataset.theme==='obsidian')
  assert.equal(await html.getAttribute('data-color-scheme'),'dark')
  assert.equal(await option('obsidian').getAttribute('aria-checked'),'true')
  assert.equal(await current.innerText(),'Obsidian Studio')

  const font=panel.getByRole('radiogroup',{name:'Document headings'})
  await font.getByRole('radio',{name:'Serif',exact:true}).click()
  await html.and(page.locator('[data-doc-font="serif"]')).waitFor()
  await font.getByRole('radio',{name:'Serif',exact:true}).press('ArrowRight')
  await html.and(page.locator('[data-doc-font="sans"]')).waitFor()
  const density=panel.getByRole('radiogroup',{name:'Interface density'})
  await density.getByRole('radio',{name:'Compact',exact:true}).click()
  await html.and(page.locator('[data-density="compact"]')).waitFor()
  await density.getByRole('radio',{name:'Compact',exact:true}).press('ArrowLeft')
  await html.and(page.locator('[data-density="comfortable"]')).waitFor()

  await panel.getByRole('button',{name:'Agents',exact:true}).click()
  const agents=panel.getByRole('region',{name:'Agents',exact:true})
  await agents.locator('#settings-agents-list').getByText('Codex',{exact:true}).waitFor()
  await agents.getByText('App Server',{exact:true}).waitFor()
  await agents.getByText('Available',{exact:true}).waitFor()
  await agents.getByText('Not installed',{exact:true}).waitFor()
  await agents.locator('#settings-agents-list').getByText('Claude Code',{exact:true}).waitFor()
  await panel.getByRole('button',{name:'Shortcuts',exact:true}).click()
  await panel.getByText('Toggle Settings',{exact:true}).waitFor()
  await panel.getByRole('button',{name:'Back to workspace'}).click()
  await panel.waitFor({state:'hidden'})
  assert.equal(await prompt.inputValue(),'Keep this draft')
  assert.equal(await trigger.getAttribute('aria-expanded'),'false')
  assert.equal(await trigger.evaluate(el=>el===document.activeElement),true)
  assert.equal(state.prefs.theme,'obsidian')
  assert.equal(state.prefs.docFont,'sans')
  assert.equal(state.prefs.uiDensity,'comfortable')

  await page.locator('.session-actions-trigger').click()
  const modal=page.locator('#session-actions')
  await modal.waitFor()
  await page.keyboard.press('Meta+,')
  assert.equal(await panel.isHidden(),true)
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})

  await page.keyboard.press('Meta+,')
  await panel.waitFor()
  await page.keyboard.press('Escape')
  await panel.waitFor({state:'hidden'})
  await page.keyboard.press('Control+,')
  await panel.waitFor()
  await page.locator('.session-row[aria-current="true"]').click()
  await panel.waitFor({state:'hidden'})
  await prompt.waitFor()
  await trigger.click()
  await page.locator('#new-session').click()
  await panel.waitFor({state:'hidden'})
  await prompt.waitFor()
  assert.equal(await prompt.inputValue(),'')
})

test('Agents settings default to queue, support arrow keys, and restore follow-up behavior after reload', async t=>{
  const {page,state}=await workspace(t,false)
  const group=page.getByRole('radiogroup',{name:'Enter while agent is working'})
  const queue=group.getByRole('radio',{name:'Queue message',exact:true})
  const steer=group.getByRole('radio',{name:'Steer turn',exact:true})
  async function openAgents() {
    await page.locator('#settings-trigger').click()
    await page.getByRole('button',{name:'Agents',exact:true}).click()
  }

  await openAgents()
  assert.equal(await queue.getAttribute('aria-checked'),'true')
  assert.equal(await queue.getAttribute('tabindex'),'0')
  await queue.press('ArrowRight')
  await steer.and(page.locator('[aria-checked="true"]:focus')).waitFor()
  assert.equal(await queue.getAttribute('tabindex'),'-1')
  assert.equal(await steer.getAttribute('tabindex'),'0')
  assert.equal(state.prefs.busySubmitBehavior,'steer')

  await page.reload()
  await openAgents()
  await steer.and(page.locator('[aria-checked="true"]')).waitFor()
  await steer.press('ArrowLeft')
  await queue.and(page.locator('[aria-checked="true"]:focus')).waitFor()
  assert.equal(state.prefs.busySubmitBehavior,'queue')
})

test('Workspace settings use the bound folder and preserve input when saving fails', async t=>{
  const {page,state}=await workspace(t,false)
  const trigger=page.locator('#settings-trigger')
  await trigger.click()
  await page.locator('[data-settings-section="workspace"]').click()
  assert.equal(await page.locator('#settings-workspace-scope').textContent(),state.folder)
  const mode=page.getByRole('radiogroup',{name:'Citation upkeep'})
  const automatic=mode.getByRole('radio',{name:'Automatic'})
  const manual=mode.getByRole('radio',{name:'Manual'})
  await automatic.and(page.locator('[aria-checked="true"]')).waitFor()
  await automatic.press('ArrowRight')
  await manual.and(page.locator('[aria-checked="true"]')).waitFor()
  assert.equal(state.citationModes.get(state.folder),'manual')

  const roots=page.getByRole('textbox',{name:'Preferred document folders'})
  assert.equal(await roots.inputValue(),'docs')
  await roots.fill(' handbook  \n\ndocs/notes')
  state.failRootsSave=true
  const save=page.getByRole('button',{name:'Save folders'})
  await save.click()
  const status=page.locator('#settings-workspace-status')
  await status.getByText(/Could not save workspace settings/).waitFor()
  assert.equal(await roots.inputValue(),' handbook  \n\ndocs/notes')
  state.failRootsSave=false
  await save.click()
  await status.getByText('Preferred folders saved.').waitFor()
  assert.deepEqual(state.documentRoots.get(state.folder),['handbook','docs/notes'])

  await page.keyboard.press('Escape')
  await trigger.click()
  await manual.and(page.locator('[aria-checked="true"]')).waitFor()
  assert.equal(await roots.inputValue(),'handbook\ndocs/notes')
  await page.locator('#new-session').click()
  await trigger.click()
  await page.getByText(/Select a workspace folder in the active session/).waitFor()
  assert.equal(await roots.isHidden(),true)
})

test('the desktop document action copies the committed delivery board and its portable image', async t=>{
  const {page,state,store}=await workspace(t)
  const received=[]
  state.copyReview=content=>{received.push(content)}
  const pending='Pending route outside the export'
  store('suggest',{base:2,op:'pending-route',edits:[{target:'email_path',value:pending}]})
  await openDocumentAction(page,'Export to Google Docs')
  const copy=page.getByRole('dialog',{name:'Copy for Google Docs'})
  await copy.getByText('Event delivery · Version 2',{exact:true}).waitFor()
  await copy.getByRole('button',{name:'Copy version',exact:true}).click()
  await copy.getByText('Version 2 copied.',{exact:true}).waitFor()
  assert.equal(received[0].kind,'document')
  assert.match(received[0].html,/data:image\/png;base64,iVBORw0KGgo/)
  assert.match(received[0].text,/Event router → Email worker \(Email events\)/)
  assert.ok(!received[0].text.includes(pending))
  await copy.getByText('Copy a diagram image separately',{exact:true}).click()
  await copy.getByRole('button',{name:'Copy image: Delivery routes'}).click()
  await copy.getByText('Image copied.',{exact:false}).waitFor()
  assert.equal(received[1].kind,'image')
  const png=Buffer.from(received[1].png,'base64')
  assert.equal(png.readUInt32BE(0),0x89504e47)
  assert.equal(png.readUInt32BE(16),1120)
  await page.keyboard.press('Escape')
  await copy.waitFor({state:'hidden'})
  assert.equal(await page.locator('#document-actions summary').evaluate(button=>button===document.activeElement),true)
})

test('a crowded document toolbar keeps all controls and review overlays reachable', async t=>{
  const {page,store,state}=await workspace(t,false,{hasTouch:true})
  const markdown='## Shared review anchor\n\nKeep the dispatch record.\n\n## Private review anchor\n\nRecord the fallback.'
  store('create_document',{title:'Delivery retry design',markdown,op:'toolbar-design'})
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()

  const addComment=async (heading,text)=>{
    await page.getByRole('heading',{name:heading,exact:true}).click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Comment',exact:true}).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill(text)
    await page.locator('.composer').getByRole('button',{name:'Save comment'}).click()
  }
  await addComment('Shared review anchor','Shared review note about dispatch.')
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const originalTitle='Review delivery retries and fallback ownership'
  await prompt.fill(originalTitle)
  await page.getByRole('button',{name:'Send message'}).click()
  const {prompt:sent}=await state.accept(0,{remote:'toolbar-thread'})
  const sharedId=sent.match(/Comment ID: ([a-f0-9-]{36})/)?.[1]
  assert.ok(sharedId)
  state.complete(0,[{id:'compact-chat-answer',kind:'assistant',
    text:'Delivery retries keep one dispatch record per delivery. Timeouts use the fallback queue.'}])
  await page.locator('#stop').waitFor({state:'hidden'})
  const next=store('suggest',{base:1,op:'toolbar-design-revised',author:'codex',
    edits:[{target:'body',value:markdown+'\n\nReview on Fridays.'}],
    comment_replies:[{comment_id:sharedId,reply:'The dispatch record is part of the delivery review.'}]})
  store('apply',{head:1,ids:[next.proposal_id]})
  await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  await addComment('Private review anchor','Private review note about fallback.')
  const pending=store('suggest',{base:2,op:'pending-toolbar-proposal',author:'codex',
    edits:[{target:'body',value:markdown.replace('the fallback','the fallback and its result')+'\n\nReview on Fridays.'}]})
  const button=(name)=>page.getByRole('button',{name,exact:true})
  const history=button('Version history'), actions=button('Document actions')
  const toolbar=page.locator('.doc-toolbar')
  await button('Changes').waitFor()
  await button('Comments').waitFor()
  await page.locator('#chat-review-queue').getByText('Unsent · 1 comment',{exact:true}).waitFor()

  const ids=['document-outline','document-changes','document-comments',
    'document-chat','document-history','actions','close-doc']
  const assertToolbarFits=async (width,expectedIds)=>{
    await page.setViewportSize({width,height:740})
    // Measure before any click or focus can scroll an offscreen target into view.
    const layout=await toolbar.evaluate(toolbar=>{
      const bounds=toolbar.getBoundingClientRect()
      const buttons=[...toolbar.querySelectorAll('button,summary')].filter(button=>
        button.offsetWidth && !button.closest('#history-menu,#document-action-list,#document-outline-panel,#document-find-panel'))
      const commentIcon=toolbar.querySelector('#document-comments svg').getBoundingClientRect()
      return {scroll:scrollX,ids:buttons.map(button=>button.id || 'actions'),commentIconWidth:commentIcon.width,
        fit:buttons.every(button=>{
          const box=button.getBoundingClientRect()
          const hit=ratio=>document.elementFromPoint(box.left+ratio*box.width,box.top+box.height/2)?.closest('button,summary')
          return box.left>=Math.max(0,bounds.left) && box.right<=Math.min(innerWidth,bounds.right)
            && box.top>=bounds.top && box.bottom<=bounds.bottom && box.width>=32 && box.height>=32
            && [.1,.5,.9].every(ratio=>hit(ratio)===button)
        })}
    })
    assert.equal(layout.scroll,0,'horizontal scroll at '+width)
    assert.deepEqual(layout.ids,expectedIds)
    assert.ok(layout.commentIconWidth>=12,'the Comments icon is visible at '+width)
    assert.ok(layout.fit,'all targets fit at viewport '+width)
  }
  for (const width of [1280,900,390,360,320]) await assertToolbarFits(width,ids)

  await page.setViewportSize({width:1280,height:740})
  await previewSuggestion(page,pending.proposal_id)
  const previewIds=[...ids.slice(0,3),'apply-preview',...ids.slice(3)]
  for (const width of [900,320]) await assertToolbarFits(width,previewIds)

  await page.setViewportSize({width:900,height:740})
  assert.equal(await button('Export to Google Docs').isVisible(),false)
  await actions.press('Enter')
  await page.keyboard.press('Tab')
  assert.equal(await button('Find').evaluate(button=>button===document.activeElement),true)
  await page.keyboard.press('Escape')
  assert.equal(await button('Find').isVisible(),false)
  await openDocumentAction(page,'Export to Google Docs')
  const copy=page.getByRole('dialog',{name:'Copy for Google Docs'})
  await copy.getByText('Delivery retry design · Version 2',{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await copy.waitFor({state:'hidden'})
  assert.equal(await actions.evaluate(button=>button===document.activeElement),true)
  await page.keyboard.press('Shift+Tab')
  assert.equal(await history.evaluate(button=>button===document.activeElement),true)
  await history.press('Enter')
  const older=button('Version 1')
  await older.waitFor()
  const historyBounds=await page.locator('#history-menu').boundingBox()
  const toolbarBounds=await toolbar.boundingBox()
  assert.ok(historyBounds.x>=toolbarBounds.x && historyBounds.x+historyBounds.width<=toolbarBounds.x+toolbarBounds.width)
  await older.click()
  await page.getByText('Viewing version 1',{exact:false}).waitFor()
  await button('Back to latest').click()
  await button('Show chat').click()
  await button('Close chat').click()

  await page.setViewportSize({width:390,height:740})
  const marker=button('Read addressed comment on Shared review anchor')
  await marker.tap()
  const peek=page.getByRole('dialog',{name:'Comment thread'})
  await peek.getByText('Shared review note about dispatch.',{exact:true}).waitFor()
  const peekBounds=await peek.boundingBox()
  const scrollBounds=await page.locator('.document .scroll').boundingBox()
  assert.ok(peekBounds.x>=scrollBounds.x && peekBounds.y>=scrollBounds.y)
  assert.ok(peekBounds.x+peekBounds.width<=390)
  await button('Close comment preview').tap()
  await prompt.tap()
  assert.equal(await page.locator('.document').isVisible(),true)
  const changes=page.getByRole('region',{name:'Review changes'})

  await page.setViewportSize({width:320,height:650})
  await button('Changes').tap()
  await changes.getByRole('button',{name:'View document'}).tap()
  await button('Comments').tap()
  const comments=page.getByRole('region',{name:'Comments'})
  await comments.getByText('Shared review note about dispatch.',{exact:true}).waitFor()
  await comments.getByRole('button',{name:'View document'}).tap()
  await button('Close document').tap()
  await page.locator('.document').waitFor({state:'hidden'})
  const documentToggle=button('Document')
  assert.equal(await documentToggle.evaluate(button=>button===document.activeElement),true)
  const assertCompactNavigation=async ()=>{
    const layout=await page.locator('.main').evaluate(main=>{
      const accessibleTarget=control=>{
        const {left,right,top,height}=control.getBoundingClientRect()
        return left>=0 && right<=innerWidth && [left+4,(left+right)/2,right-4]
          .every(x=>control.contains(document.elementFromPoint(x,top+height/2)))
      }
      const nav=[...main.querySelectorAll('.topbar button')].filter(button=>button.offsetWidth)
      const tools=[...main.querySelectorAll('.composer-tools button,.composer-tools select')]
        .filter(control=>control.offsetWidth)
      const toolRows=new Set(tools.map(control=>{
        const {top,height}=control.getBoundingClientRect()
        return Math.round(top+height/2)
      })).size
      return {scrollX,toolRows,nav:nav.map(control=>[control.id,accessibleTarget(control)]),
        tools:tools.map(control=>[control.id,accessibleTarget(control)]),
        prompt:main.querySelector('#prompt').clientWidth,reading:main.querySelector('#messages').clientWidth}
    })
    assert.equal(layout.scrollX,0)
    assert.ok(layout.nav.every(([,fits])=>fits),JSON.stringify(layout.nav))
    assert.deepEqual(layout.tools.map(([id])=>id),['open','agent-settings-trigger','open-existing-session','attach-image','start'])
    assert.ok(layout.tools.every(([,fits])=>fits),JSON.stringify(layout.tools))
    assert.ok(layout.prompt>=160 && layout.reading>=180 && layout.toolRows<=2,JSON.stringify(layout))
    assert.match(await documentToggle.innerText(),/Document\s*Changes/)
  }
  const sidebar=page.getByRole('dialog',{name:'Agent sessions'})
  const openDrawer=()=>button('Show sessions').tap()
  const savedCollapse=state.prefs.sidebarCollapsed
  await page.locator('#sidebar').waitFor({state:'hidden'})
  await assertCompactNavigation()
  const draft='Follow up on fallback ownership.'
  await prompt.fill(draft)
  await openDrawer()
  await sidebar.getByRole('button',{name:'New agent session'}).tap()
  await page.locator('#open').tap()
  const picker=page.getByRole('dialog',{name:'Recent workspaces'})
  await picker.waitFor()
  const pickerBounds=await picker.boundingBox()
  assert.ok(pickerBounds.x>=0 && pickerBounds.x+pickerBounds.width<=320)
  await page.keyboard.press('Escape')
  await picker.waitFor({state:'hidden'})
  const otherTitle='Inspect settlement alert routing and reviewer notifications'
  await prompt.fill(otherTitle)
  await openDrawer()
  const sessions=sidebar.getByRole('navigation',{name:'Sessions'})
  for (const title of [originalTitle,otherTitle]) {
    const label=sessions.getByRole('button',{name:title,exact:true}).getByText(title,{exact:true})
    assert.ok(await label.evaluate(label=>label.clientHeight>=30 && label.scrollHeight===label.clientHeight
      && label.scrollWidth===label.clientWidth))
  }
  await sessions.getByRole('button',{name:originalTitle,exact:true}).tap()
  assert.equal(await prompt.inputValue(),draft)
  await page.getByText('Delivery retries keep one dispatch record per delivery.',{exact:false}).waitFor()
  await assertCompactNavigation()
  await openDrawer()
  assert.equal(await page.locator('.main').evaluate(main=>main.inert),true)
  if (process.env.DOC01_SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.DOC01_SCREENSHOT_DIR,'compact-chat-with-sessions.png')})
  }
  await sidebar.getByRole('button',{name:'Close sessions'}).tap()
  await page.locator('#sidebar').waitFor({state:'hidden'})
  assert.equal(state.prefs.sidebarCollapsed,savedCollapse)
  await button('New agent session').waitFor()
  await assertCompactNavigation()
  await openDrawer()
  await sidebar.waitFor()
  await page.keyboard.press('Escape')
  await page.locator('#sidebar').waitFor({state:'hidden'})
  assert.equal(state.prefs.sidebarCollapsed,savedCollapse)
  assert.equal(await page.locator('#sidebar-toggle:focus').count(),1)
  await openDrawer()
  await sidebar.getByRole('button',{name:/^Settings/}).tap()
  await page.getByRole('region',{name:'Settings',exact:true}).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('#sidebar-toggle:focus').count(),1)
  assert.equal(await prompt.inputValue(),draft)

  await documentToggle.tap()
  await changes.getByRole('button',{name:'View document'}).tap()
  await button('Comments').waitFor()
  await page.locator('#chat-review-queue').getByText('Unsent · 1 comment',{exact:true}).waitFor()
  await actions.tap()
  await button('Export to Google Docs').tap()
  await copy.getByText('Delivery retry design · Version 2',{exact:true}).waitFor()
  if (process.env.DOC01_SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.DOC01_SCREENSHOT_DIR,'compact-reopened-export.png')})
  }
})

test('saved sessions preview without launching an agent and continue by their original provider ID', async t=>{
  const {page,state}=await workspace(t)
  const active={id:'11111111-1111-4111-8111-111111111111',title:'Running analysis',folder:state.folder,source:'cli',active:true}
  const saved={id:'22222222-2222-4222-8222-222222222222',title:'Saved delivery analysis',folder:state.folder,source:'appServer'}
  state.listExternal=({harness,cursor})=>{
    assert.equal(harness,'codex')
    return cursor ? {sessions:[saved],nextCursor:null} : {sessions:[active],nextCursor:'older-sessions'}
  }
  state.readExternal=({harness,upstreamId,cursor})=>{
    assert.equal(harness,'codex')
    if(upstreamId===active.id)return {session:active,messages:[],nextCursor:null}
    assert.equal(upstreamId,saved.id)
    return cursor
      ? {session:saved,messages:[{id:'a',kind:'user',text:'Earlier question from the CLI'}],nextCursor:null}
      : {session:saved,messages:[{id:'b',kind:'assistant',text:'The **webhook** falls back to email.'}],nextCursor:'older-turns'}
  }
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Keep this unsent draft')
  const open=page.getByRole('button',{name:'Open existing session',exact:true})
  const picker=page.getByRole('dialog',{name:'Open existing session'})
  const proceed=picker.getByRole('button',{name:'Continue session'})
  let releaseListing
  const firstListing=new Promise(resolve=>{releaseListing=resolve})
  const listExternal=state.listExternal
  state.listExternal=async args=>{await firstListing;return listExternal(args)}
  await showComposerTools(page)
  await open.click()
  await picker.locator('[aria-busy="true"] .skeleton-row').first().waitFor()
  const frame=()=>picker.evaluate(dialog=>{
    const size=element=>[element.offsetWidth,element.offsetHeight,element.offsetTop]
    return [dialog,...dialog.querySelectorAll('.existing-session-header,.existing-session-footer')].map(size)
  })
  const loadingFrame=await frame()
  releaseListing()
  await picker.getByRole('button',{name:/Running analysis/}).click()
  await picker.getByText(/This session is in use/).waitFor()
  assert.deepEqual(await frame(),loadingFrame)
  assert.equal(await proceed.isDisabled(),true)
  await picker.getByRole('button',{name:'Saved sessions'}).click()
  await picker.getByRole('button',{name:'More sessions'}).click()
  await picker.getByRole('button',{name:/Saved delivery analysis.*Local/}).click()
  await picker.getByText('webhook',{exact:true}).waitFor()
  await picker.getByRole('button',{name:'Load earlier messages'}).click()
  await picker.getByText('Earlier question from the CLI',{exact:true}).waitFor()
  assert.deepEqual(await picker.locator('.message-body').allTextContents(),[
    'Earlier question from the CLI','The webhook falls back to email.\n',
  ])
  assert.equal(state.submissions.length,0)
  await proceed.click()
  await page.locator('#messages').getByText('Earlier question from the CLI').waitFor()
  await page.locator('#prompt:not([readonly])').waitFor()
  assert.equal(state.submissions.length,0)
  const rows=page.getByRole('navigation',{name:'Sessions',exact:true})
  await showSessions(page)
  await rows.getByRole('button',{name:'Keep this unsent draft',exact:true}).click()
  assert.equal(await prompt.inputValue(),'Keep this unsent draft')
  await showComposerTools(page)
  await open.click()
  await picker.getByRole('button',{name:'More sessions'}).click()
  await picker.getByRole('button',{name:/Saved delivery analysis/}).click()
  await proceed.click()
  await page.locator('#prompt:not([readonly])').waitFor()
  await showSessions(page)
  assert.equal(await rows.getByRole('button',{name:'Saved delivery analysis',exact:true}).count(),1)
  await page.reload()
  const restoredMessage=page.locator('#messages').getByText('The webhook falls back to email.')
  await restoredMessage.waitFor({state:'attached'})
  await page.getByRole('button',{name:'Email events',exact:true}).waitFor()
  await showTranscript(page)
  await restoredMessage.waitFor()

  await prompt.fill('Follow up on delivery.')
  await page.getByRole('button',{name:'Email events',exact:true}).click()
  await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Add to chat',exact:true}).click()
  const draft=await prompt.inputValue()
  const references=page.getByRole('list',{name:'Document references'})
  await references.getByText('Email events',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Send message'}).click()
  const rejected=await state.waitForTurn(0)
  assert.equal(rejected.resume,saved.id)
  assert.equal(rejected.external,true)
  assert.equal(state.bindings.get(rejected.sessionId),state.folder)
  assert.equal(await prompt.inputValue(),draft)
  state.update(0,{state:'failed',error:'Session is already held by another app'})
  await page.getByText('Session is already held by another app',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Send message'}).waitFor()
  assert.equal(await prompt.inputValue(),draft)
  assert.equal(await references.getByText('Email events',{exact:true}).count(),1)
  assert.equal(await page.locator('#messages .user').count(),1)
  await page.getByRole('button',{name:'Send message'}).click()
  const turn=await state.accept(1)
  assert.equal(turn.resume,saved.id)
  assert.match(turn.prompt,/Follow up on delivery/)
  assert.match(turn.prompt,/Email events/)
  state.complete(1,[{id:'answer',kind:'assistant',text:'Continuing the saved analysis.'}])
  await page.getByText('Continuing the saved analysis.',{exact:true}).waitFor()
  assert.equal(await prompt.inputValue(),'')
  assert.equal(await references.isVisible(),false)
})

test('native picture preview closes independently and keeps the draft across session switches', async t=>{
  const {page,state}=await workspace(t,false,{viewport:{width:390,height:844}})
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQdSgAAAEzAMbZkzyyAAAAAElFTkSuQmCC'
  const sessions=['First','Second'].map((title,index)=>({id:'picture-session-'+index,title,folder:state.folder,source:'cli'}))
  state.listExternal=()=>({sessions,nextCursor:null})
  state.readExternal=({upstreamId})=>({
    session:sessions.find(session=>session.id===upstreamId),
    messages:[{id:'shared-item',kind:'assistant',parts:[{type:'image',slot:0,imageId:upstreamId,caption:'Native picture'}]}],
    nextCursor:null,
  })
  const reads=[]
  state.readExternalImage=({upstreamId,imageId,cursor})=>{
    assert.equal(upstreamId,imageId)
    assert.equal(cursor,null)
    reads.push(imageId)
    return {url:png}
  }
  state.readSavedImage=()=>({url:png})
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Keep the original draft')
  const opener=page.getByRole('button',{name:'Open existing session',exact:true})
  const picker=page.getByRole('dialog',{name:'Open existing session'})
  await opener.click()
  for (const [index,session] of sessions.entries()) {
    await picker.getByRole('button',{name:new RegExp(session.title)}).click()
    const picture=picker.getByRole('button',{name:'View Native picture',exact:true})
    await picture.waitFor()
    assert.equal(reads.length,index)
    await picture.click()
    const viewer=page.getByRole('dialog',{name:'Native picture',exact:true})
    await viewer.locator('img').waitFor()
    await page.keyboard.press('Escape')
    await viewer.waitFor({state:'hidden'})
    await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='View Native picture')
    if (!index) await picker.getByRole('button',{name:'Saved sessions',exact:true}).click()
  }
  assert.deepEqual(reads,sessions.map(s=>s.id))
  await page.keyboard.press('Escape')
  await picker.waitFor({state:'hidden'})
  await page.waitForFunction(()=>document.activeElement?.id==='open-existing-session')
  assert.equal(await prompt.inputValue(),'Keep the original draft')
  assert.equal([...state.chats.values()].filter(snapshot=>snapshot.chat.remote).length,0)
  await opener.click()
  await picker.getByRole('button',{name:/Second/}).click()
  await picker.getByRole('button',{name:'Continue session'}).click()
  await page.locator('#messages img[alt="Native picture"]').waitFor()
  await page.reload()
  await page.locator('#messages img[alt="Native picture"]').waitFor()
})

test('reopening a repository restores the paragraph draft and its original base', async t => {
  const {page,open,store}=await workspace(t)
  await page.locator('#value').fill('Unsaved wording')
  await open()
  assert.equal(await page.locator('#value').inputValue(),'Unsaved wording')
  await page.locator('#suggest').click()
  await page.getByText('Suggestion ready for review.').waitFor()
  assert.equal(store('snapshot').pending[0].base,2)
})

test('saving an edge preserves text typed into another field before the receipt arrives', async t=>{
  const {page,state}=await workspace(t)
  let resume, entered
  const started=new Promise(r=>{entered=r})
  state.beforeSuggest=()=>new Promise(r=>{resume=r;entered()})
  await page.getByRole('button',{name:'Email events',exact:true}).click()
  await page.locator('#value').fill('Queued email')
  await page.locator('#suggest').click()
  await started
  await page.getByRole('button',{name:'Webhook events',exact:true}).click()
  await page.locator('#value').fill('Keep my newer draft')
  resume()
  await page.getByText('Suggestion ready for review.').waitFor()
  assert.equal(await page.locator('#value').inputValue(),'Keep my newer draft')
})

test('drag a worker and rename an edge, preview both and commit a single version',async t=>{
  const {page,store}=await workspace(t)
  const node=page.getByRole('button',{name:'Webhook worker',exact:true})
  const box=await node.boundingBox()
  const x=box.x+box.width/2,y=box.y+box.height/2
  await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x-30,y-20,{steps:4});await page.mouse.up()
  await page.locator('#version').getByText('Version 2 · Preview',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Email events',exact:true}).click()
  await page.locator('#value').fill('Queued email')
  await page.locator('#suggest').click()
  await page.getByRole('button',{name:'Queued email',exact:true}).waitFor()
  assert.equal(store('snapshot').version,2)
  await acceptAllChanges(page)
  await page.getByText('Version 3 saved.',{exact:true}).waitFor()
  const result=store('snapshot')
  assert.equal(result.fields.email_path,'Queued email')
  assert.notDeepEqual(result.fields.webhook_pos,[440,208])
  assert.equal(result.pending.length,0)
})

test('a conflicting batch preserves both suggestions and the reviewer can discard one and apply the other',async t=>{
  const {page,store}=await workspace(t)
  for (const label of ['First proposal','Other proposal']) {
    store('suggest',{base:2,op:label,edits:[{target:'email_path',value:label}]})
  }
  const queue=await openChanges(page)
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  await queue.getByText('Choose one edit in each overlapping section. Other changes are accepted.',{exact:true}).waitFor()
  const original=store('snapshot')
  assert.equal(original.version,2)
  assert.equal(original.pending.length,2)
  const other=queue.locator('.change-group').filter({has:page.getByRole('heading',{name:new RegExp('Suggestion '+original.pending[1].id+'$')})})
  await other.getByRole('button',{name:'Discard suggestion '+original.pending[1].id,exact:true}).click()
  await other.waitFor({state:'detached'})
  await queue.getByRole('button',{name:'Accept',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 3 saved.',{exact:true}).waitFor()
  assert.equal(store('snapshot').fields.email_path,'First proposal')
})

test('the selected arrow stays identifiable with mouse and keyboard',async t=>{
  const {page}=await workspace(t)
  const email=page.getByRole('button',{name:'Email events',exact:true})
  const hook=page.getByRole('button',{name:'Webhook events',exact:true})
  await email.click()
  assert.equal(await email.getAttribute('aria-pressed'),'true')
  await hook.focus()
  await hook.press('Space')
  assert.equal(await hook.getAttribute('aria-pressed'),'true')
  assert.equal(await email.getAttribute('aria-pressed'),'false')
  assert.equal(await page.locator('#value').inputValue(),'Webhook events')
})

test('editing a preview starts from the visible wording and selects the revision', async t=>{
  const {page,store}=await workspace(t)
  await page.getByRole('button',{name:'Email events',exact:true}).click()
  await page.locator('#value').fill('Queued email')
  await page.locator('#suggest').click()
  await page.getByRole('button',{name:'Queued email',exact:true}).waitFor()
  assert.equal(await page.locator('#value').inputValue(),'Queued email')
  await page.locator('#value').fill('Email queued for retry')
  await page.locator('#suggest').click()
  await page.getByRole('button',{name:'Email queued for retry',exact:true}).waitFor()
  const queue=await openChanges(page)
  assert.equal(await queue.getByRole('checkbox',{checked:true}).count(),1)
  const revision=queue.getByRole('article').filter({hasText:'Email queued for retry'})
  await revision.getByRole('button',{name:'Accept',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 3 saved.',{exact:true}).waitFor()
  assert.equal(store('snapshot').fields.email_path,'Email queued for retry')
})

test('collapse the session list and create a new chat at the minimum window size',async t=>{
  const {page,state}=await workspace(t)
  await page.setViewportSize({width:900,height:580})
  await page.locator('#close-doc').click()
  await page.locator('#sidebar-toggle').click()
  assert.equal(await page.locator('#sidebar').isVisible(),false)
  await page.waitForFunction(()=>localStorage.getItem('workspace.sidebarCollapsed.cache')==='true')
  let releaseCatalog
  const pendingCatalog=new Promise(resolve=>{releaseCatalog=resolve})
  state.beforeCatalogRead=()=>pendingCatalog
  await page.reload()
  await page.locator('#sidebar-toggle[aria-expanded="false"]').waitFor()
  assert.equal(await page.locator('#sidebar').isHidden(),true)
  assert.equal(await page.evaluate(()=>document.body.classList.contains('sidebar-transition')),false)
  releaseCatalog()
  await page.locator('#compact-new').click()
  assert.equal(await page.locator('#repo').innerText(),'Select workspace')
  await page.locator('#sidebar-toggle').click()
  assert.equal(await page.locator('.session-row').count(),2)
  const row=page.locator('.session-row').first()
  await row.focus()
  const node=await row.elementHandle()
  Object.assign(state.sessions[0],{title:'Renamed during refresh',customTitle:true})
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
  await row.getByText('Renamed during refresh',{exact:true}).waitFor()
  assert.equal(await node.evaluate(element=>element.isConnected && element===document.activeElement),true)
  assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true)
})

test('two running chats route input to separate agents in different folders',async t=>{
  const {page,state}=await workspace(t)
  await page.locator('#close-doc').click()
  await page.locator('#prompt').fill('Review delivery retries')
  await page.locator('#prompt').press('Enter')
  await state.accept(0)
  await page.locator('.session-row').filter({hasText:'Review delivery retries'}).waitFor()
  await page.locator('#new-session').click()
  assert.equal(await page.locator('#repo').innerText(),'Select workspace')
  state.folder='/test/mobile-client'
  await page.locator('#open').click()
  await page.locator('#browse').click()
  await page.locator('#agent-settings-trigger:enabled').waitFor({state:'attached'})
  await showComposerTools(page)
  await setHarness(page,'claude')
  await page.locator('#prompt').fill('Explore mobile sync')
  await page.locator('#start').click()
  await state.accept(1,{items:[{id:'a1',kind:'assistant',text:'Mobile response'}]})
  const launches=state.submissions
  assert.deepEqual(launches.map(launch=>launch.harness),['codex','claude'])
  assert.notEqual(...launches.map(launch=>state.bindings.get(launch.sessionId)))
  await showTranscript(page)
  await page.getByText('Mobile response').waitFor()
  await showSessions(page)
  await page.locator('.session-row').filter({hasText:'Explore mobile sync'}).waitFor()
  await page.locator('.session-row').filter({hasText:'Review delivery retries'}).click()
  assert.equal(await page.getByText('Mobile response').count(),0)
  assert.equal(await page.locator('#repo').innerText(),state.bindings.get(launches[0].sessionId).split('/').pop())

})

test('drafts, recent folder picks and the active chat survive reopening',async t=>{
  const {page,state}=await workspace(t)
  await page.locator('#close-doc').click()
  await page.locator('#prompt').fill('First draft')
  await page.locator('#new-session').click()
  await page.locator('#open').click()
  await page.locator('#recent-folders button').first().click()
  assert.equal(state.bindings.size,2)
  await page.locator('#prompt').fill('Second draft')
  await page.reload()
  await page.locator('#prompt:not([readonly])').waitFor()
  assert.equal(await page.locator('#prompt').inputValue(),'Second draft')
  await showSessions(page)
  await page.locator('.session-row').last().click()
  assert.equal(await page.locator('#prompt').inputValue(),'First draft')
})

test('the desktop composer opens its native chooser on first use and preserves the draft on cancel',async t=>{
  const {page,state}=await workspace(t,false,undefined,false)
  const trigger=page.locator('#open')
  const prompt=page.getByRole('textbox',{name:'Message'})
  const draft='Read the retry worker.'
  await prompt.fill(draft)
  assert.equal(state.nativeSelections,0)
  const nativeOpened=new Promise(opened=>{
    state.nativeFolder=()=>new Promise(resolve=>opened(resolve))
  })
  await trigger.click()
  const finishNative=await nativeOpened
  await page.locator('#open:disabled').waitFor()
  assert.equal(state.nativeSelections,1)
  assert.equal(await page.getByRole('dialog',{name:'Recent workspaces'}).count(),0)
  finishNative(null)
  await page.locator('#open:focus:enabled').waitFor()
  assert.equal(await prompt.inputValue(),draft)
  assert.equal(await trigger.innerText(),'Select workspace')
  assert.equal(state.bindings.size,0)
  delete state.nativeFolder
  await trigger.press('Enter')
  await page.locator('#prompt:focus').waitFor()
  assert.equal(state.nativeSelections,2)
  assert.equal(state.bindings.size,1)
  assert.equal(await prompt.inputValue(),draft)
  await trigger.click()
  const recent=page.getByRole('dialog',{name:'Recent workspaces'})
  await recent.locator('button[aria-current="true"]').waitFor()
  await recent.getByRole('button',{name:'Open folder…',exact:true}).click()
  await page.locator('#prompt:focus').waitFor()
  assert.equal(state.nativeSelections,3)
  assert.equal(await prompt.inputValue(),draft)
})

test('structured replies restore and a follow-up resumes the same agent conversation',async t=>{
  const {page,state}=await workspace(t,false)
  await page.locator('#prompt').fill('Trace queue latency')
  await page.locator('#start').click()
  await state.accept(0,{remote:'remote-thread',items:[{id:'a',kind:'assistant',text:'**Hello**'}]})
  await page.locator('.assistant strong').getByText('Hello').waitFor()
  state.complete(0,[{id:'a',kind:'assistant',text:'**Hello** world'}])
  await page.locator('.assistant strong').getByText('Hello').waitFor()
  await page.locator('#stop').waitFor({state:'hidden'})
  await page.reload()
  await page.getByText('Hello', {exact:true}).waitFor()
  await page.locator('#prompt').fill('Continue')
  await page.locator('#start').click()
  const continuation=await state.accept(1)
  await page.getByLabel('Conversation history').getByText('Continue',{exact:true}).waitFor()
  assert.equal(continuation.resume,'remote-thread')
})

test('tool history reports a failed source search among 36 calls and follows transcript order after reload',async t=>{
  const {page,state}=await workspace(t,false)
  await page.locator('#prompt').fill('Check what changed')
  await page.locator('#start').click()
  const activity=(id,title,detail='',state='Working')=>({id,kind:'activity',title,detail,state})
  const reply=(id,text)=>({id,kind:'assistant',text})
  await state.accept(0,{remote:'tool-history',items:[
    reply('intro','I’ll check the repository.'),
    {...activity('a','Run command','rg -n obsoleteTheme src'),activityLabel:{verb:'Searching',target:'obsoleteTheme'}},
    activity('b','Run command','git status --short'),
  ]})

  const groups=page.locator('#messages > .tool-history')
  const first=groups.first()
  const heading=first.locator('.tool-history-heading')
  await first.getByLabel('Searching obsoleteTheme, 2 tool calls, 2 running',{exact:true}).waitFor()
  await heading.locator('.lucide-loader-circle').waitFor()
  assert.equal(await heading.locator('.tool-history-activity').innerText(),'+1 running')
  await heading.locator('.lucide-chevron-down').waitFor()
  if (process.env.HARNESS_SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'tool-history-running.png')})
  }
  assert.equal(await groups.count(),1)
  assert.equal(await first.locator('.tool-history-row').first().isVisible(),false)
  await first.locator('.tool-history-heading').press('Enter')
  const command=first.locator('.tool-history-row').first()
  await command.locator('summary').click()
  await command.getByText('rg -n obsoleteTheme src',{exact:true}).waitFor()

  const failed=activity('a','Run command','rg -n obsoleteTheme src\nProcess exited with code 1','Failed')
  state.update(0,{items:[failed]})
  await first.getByLabel('Running git status --short, 2 tool calls, 1 running, 1 failed',{exact:true}).waitFor()
  assert.equal(await heading.locator('.tool-history-outcomes').innerText(),'1 failed')
  await heading.locator('.lucide-loader-circle').waitFor()

  state.complete(0,[
    activity('b','Run command','git status --short\n M src/theme.js','Done'),
    ...Array.from({length:34},(_,i)=>activity('read-'+i,'Read source','src/theme-'+i+'.js','Done')),
    reply('middle','The theme changed. I’ll check the diff.'),
    activity('c','Run command','git diff --stat\n1 file changed','Done'),
    reply('end','One file changed.'),
  ])

  await first.getByLabel('36 tool calls, 1 failed',{exact:true}).waitFor()
  await heading.locator('.lucide-circle-alert').waitFor()
  assert.equal(await heading.locator('.tool-history-count').innerText(),'36 tool calls')
  assert.equal(await heading.locator('.tool-history-outcomes').innerText(),'1 failed')
  await command.getByText('Process exited with code 1',{exact:false}).waitFor()
  assert.equal(await first.locator('.tool-history-row').count(),36)
  assert.equal(await page.locator('.approval').count(),0)
  assert.equal(await groups.count(),2)
  const completed=groups.last().getByLabel('1 tool call, Done',{exact:true})
  await completed.locator('.lucide-check').waitFor()
  assert.equal(await completed.innerText(),'1 tool call')
  if (process.env.HARNESS_SCREENSHOT_DIR) {
    await completed.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'tool-history-done.png')})
  }
  assert.equal(await groups.last().locator('.tool-history-row').first().isVisible(),false)
  const order=await page.locator('#messages > *').evaluateAll(elements=>elements.map(el=>
    el.querySelector('.tool-history-heading')?.getAttribute('aria-label') || el.querySelector('.message-body').textContent.trim()))
  assert.deepEqual(order,['Check what changed','I’ll check the repository.','36 tool calls, 1 failed',
    'The theme changed. I’ll check the diff.','1 tool call, Done','One file changed.'])

  await page.locator('#stop').waitFor({state:'hidden'})
  await page.reload()
  await first.getByLabel('36 tool calls, 1 failed',{exact:true}).waitFor()
  assert.equal(await groups.count(),2)
  const failure=first.locator('.tool-history-row').first()
  assert.equal(await failure.isVisible(),false)
  await first.locator('.tool-history-heading').press('Enter')
  await failure.getByText('Failed',{exact:true}).waitFor()
  await failure.locator('summary').press('Enter')
  await failure.getByText('Process exited with code 1',{exact:false}).waitFor()
  if (process.env.HARNESS_SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'tool-history-failed-search.png')})
  }
})

test('the live tool label crossfades between calls and keeps the verb steady for consecutive reads',async t=>{
  const {page,state}=await workspace(t,false,{viewport:{width:390,height:740},reducedMotion:'no-preference'})
  const read=(id,path,state='Working')=>({id,kind:'activity',state,title:'Read',activityLabel:{verb:'Reading',target:path}})
  const command={id:'test',kind:'activity',title:'Run command',detail:'npm test',state:'Working'}
  await page.locator('#prompt').fill('Read both modules and run the tests')
  await page.locator('#prompt').press('Enter')
  await state.accept(0,{items:[read('a','src/chat.js'),read('b','src/motion.js'),command]})
  const heading=page.getByLabel('Reading src/chat.js, 3 tool calls, 3 running',{exact:true})
  await heading.focus()
  const header=page.locator('#messages .tool-history-heading')
  const background=()=>header.evaluate(el=>getComputedStyle(el).backgroundColor)
  assert.equal(await background(),'rgba(0, 0, 0, 0)')
  const before=await header.boundingBox()
  const countBefore=await header.locator('.tool-history-count').boundingBox()
  // Hold browser animations at reproducible points while tool events keep arriving.
  const hold=await page.addStyleTag({content:'.tool-history [data-arriving],.tool-history .tool-history-previous {animation-play-state:paused}'})
  state.update(0,{items:[read('a','src/chat.js','Done')]})
  await page.getByLabel('Reading src/motion.js, 3 tool calls, 2 running',{exact:true}).waitFor()
  const midpoint=await header.evaluate(el=>{
    const entry=el.querySelector('.tool-history-target').getAnimations()[0]
    const old=el.querySelector('.tool-history-previous[data-target-only]')
    const exit=old.getAnimations()[0]
    for (const effect of [entry,exit]) effect.currentTime=effect.effect.getTiming().duration/2
    return {
      incoming:Number(getComputedStyle(entry.effect.target).opacity),outgoing:Number(getComputedStyle(old).opacity),
      previous:old.dataset.target,verb:getComputedStyle(el.querySelector('.tool-history-verb')).animationName,
      focus:document.activeElement===el,
    }
  })
  assert.equal(midpoint.previous,'src/chat.js')
  assert.ok(midpoint.incoming>0 && midpoint.incoming<1 && midpoint.outgoing>0 && midpoint.outgoing<1)
  assert.ok(Math.abs(midpoint.incoming+midpoint.outgoing-1)<0.03)
  assert.equal(midpoint.verb,'tool-verb-highlight')
  assert.ok(midpoint.focus)
  // A third call takes over while the previous pair is still crossfading.
  state.update(0,{items:[read('b','src/motion.js','Done')]})
  await page.getByLabel('Running npm test, 3 tool calls, 1 running',{exact:true}).waitFor()
  assert.ok(await header.locator('.tool-history-headline').evaluate(el=>
    el.getAnimations().some(a=>a.animationName==='tool-label-enter')))
  assert.deepEqual(await header.boundingBox(),before)
  assert.deepEqual(await header.locator('.tool-history-count').boundingBox(),countBefore)
  await hold.evaluate(el=>el.remove())
  await header.locator('.tool-history-previous').first().waitFor({state:'detached'})
  assert.equal(await header.locator('[data-arriving]').count(),0)
  state.update(0,{items:[{...command,state:'Done'}]})
  await page.getByLabel('3 tool calls, Done',{exact:true}).waitFor()
  assert.equal(await background(),'rgba(0, 0, 0, 0)')
  state.update(0,{items:[read('c','README.md')]})
  await page.getByLabel('Reading README.md, 4 tool calls, 1 running',{exact:true}).waitFor()
  await header.locator('[data-arriving]').waitFor({state:'detached'})
  const repeat=await page.addStyleTag({content:'.tool-history .tool-history-previous {animation-play-state:paused}'})
  state.update(0,{items:[read('c','README.md','Done'),read('d','README.md')]})
  await page.getByLabel('Reading README.md, 5 tool calls, 1 running',{exact:true}).waitFor()
  assert.equal(await header.locator('[data-target-only]').getAttribute('data-target'),'README.md')
  await repeat.evaluate(el=>el.remove())
  await page.emulateMedia({reducedMotion:'reduce'})
  state.update(0,{items:[read('d','README.md','Done'),read('e','tests/web.test.mjs')]})
  await page.getByLabel('Reading tests/web.test.mjs, 6 tool calls, 1 running',{exact:true}).waitFor()
  assert.equal(await header.locator('.tool-history-previous,[data-arriving]').count(),0)
})

test('tool history keeps mixed terminal outcomes readable while calls are running at narrow widths',async t=>{
  const {page,state}=await workspace(t,false,{viewport:{width:1280,height:800}})
  await page.getByRole('textbox',{name:'Message'}).fill('Check the tools')
  await page.getByRole('button',{name:'Send message'}).click()
  const states=['Working','Queued','Failed','Declined','Interrupted','Stopped','Cancelled','Canceled','Unsupported','Error','ERROR','Done']
  const path='src/features/'+ 'nested/'.repeat(12)+'activity-entry.js'
  await state.accept(0,{items:states.map((state,i)=>({id:'tool-'+i,kind:'activity',
    title:i===0 ? 'Edit files' : 'Tool '+(i+1),detail:i===0 ? path+'\nsrc/another.js' : '',state}))})
  const group=page.locator('#messages > .tool-history')
  const heading=group.getByLabel('Editing '+path+', 12 tool calls, 1 running, 1 queued, 1 failed · 1 declined · 1 interrupted · 1 stopped · 2 cancelled · 1 unsupported · 2 errors',{exact:true})
  const verb=heading.locator('.tool-history-verb'),target=heading.locator('.tool-history-target')
  await verb.waitFor()
  assert.equal(await verb.evaluate(el=>getComputedStyle(el).animationName),'tool-verb-highlight')
  assert.equal(await target.evaluate(el=>getComputedStyle(el).animationName),'none')
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:true,configurable:true})
    document.dispatchEvent(new Event('visibilitychange'))
  })
  assert.equal(await verb.evaluate(el=>getComputedStyle(el).animationPlayState),'paused')
  await page.evaluate(()=>{
    Reflect.deleteProperty(document,'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  assert.equal(await verb.evaluate(el=>getComputedStyle(el).animationPlayState),'running')
  for (const width of [1280,900,390,320]) {
    await page.setViewportSize({width,height:740})
    const bounds=await heading.boundingBox()
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=width)
    await heading.locator('.lucide-chevron-down').waitFor()
    assert.equal(await heading.locator('.tool-history-count').innerText(),'12 tool calls')
    assert.ok(await target.evaluate(el=>el.clientWidth>0))
  }
  if (process.env.HARNESS_SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'tool-history-mixed-320.png')})
  }
  await page.reload()
  await heading.press('Enter')
  const statuses=group.locator('.tool-history-row-status')
  assert.deepEqual(await statuses.evaluateAll(nodes=>nodes.map(el=>el.title)),states)
  assert.deepEqual((await statuses.allTextContents()).map(text=>text.trim()),
    states.map(state=>['Working','Done'].includes(state) ? '' : state))
  await statuses.first().getByRole('img',{name:'Working',exact:true}).waitFor()
  await page.emulateMedia({reducedMotion:'reduce'})
  assert.equal(await verb.evaluate(el=>getComputedStyle(el).animationName),'none')
  if (process.env.HARNESS_SCREENSHOT_DIR) {
    await heading.press('Enter')
    await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'tool-history-reduced-motion.png')})
  }
  const collapsed=group.locator('.tool-history-heading')
  state.update(0,{items:[{id:'tool-0',kind:'activity',title:'Edit files',detail:path,state:'Done'}]})
  await page.locator('#messages > .tool-history[data-state=queued] > summary').waitFor()
  assert.equal(await collapsed.locator('.tool-history-verb').isVisible(),false)
  assert.equal(await collapsed.locator('.tool-history-activity').innerText(),'1 queued')
  state.update(0,{items:[{id:'tool-1',kind:'activity',title:'Bash',detail:'{"command":"npm test","private":"DO NOT SHOW"}',state:'Working'}]})
  await collapsed.getByText('npm test',{exact:true}).waitFor()
  await page.locator('#prompt').fill('Follow up after the check')
  await page.locator('#stop').click()
  await collapsed.getByText('2 interrupted',{exact:false}).waitFor()
  assert.equal(await collapsed.locator('.tool-history-verb').isVisible(),false)
  assert.equal(await page.locator('#prompt').inputValue(),'Follow up after the check')
  if (process.env.HARNESS_SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'tool-history-interrupted.png')})
  }
})

test('Claude tool results update the same collapsed activity group',async t=>{
  const {page,state}=await workspace(t,false)
  await setHarness(page,'claude')
  await page.locator('#prompt').fill('Read the files')
  await page.locator('#start').click()
  await state.accept(0,{items:[
    {id:'reply',kind:'assistant',text:'I’ll read the files.'},
    {id:'c1',kind:'activity',title:'Read',detail:'README.md',state:'Done'},
    {id:'c2',kind:'activity',title:'Read',detail:'package.json',state:'Done'},
  ]})
  const group=page.locator('.tool-history')
  await group.getByLabel('2 tool calls, Done',{exact:true}).locator('.lucide-check').waitFor()
  assert.equal(await group.locator('.tool-history-row').first().isVisible(),false)
  await group.locator('.tool-history-heading').click()
  assert.deepEqual(await group.locator('.tool-history-row-title').allTextContents(),['Read','Read'])
})

test('empty chats stay chat-only until a proposal exists, and discarding it restores chat-only mode',async t=>{
  const {page,store}=await workspace(t,false)
  const button=page.locator('.document-button'),pane=page.locator('.document')
  assert.equal(store('snapshot'),null)
  assert.equal(await button.isVisible(),false)
  assert.equal(await pane.isVisible(),false)
  await page.locator('#prompt').fill('Just a conversation')
  await page.locator('#start').click()
  await page.locator('.running-dot').waitFor()
  assert.equal(await button.isVisible(),false)
  const proposal=store('suggest',{author:'codex',base:0,op:'create',edits:[{target:'body',value:'Draft an event delivery plan.'}]})
  await pane.waitFor()
  assert.equal(await page.locator('#body').textContent(),'Draft an event delivery plan.')
  await page.getByRole('button',{name:'Discard suggestion '+proposal.proposal_id,exact:true}).click()
  await button.waitFor({state:'hidden'})
  assert.equal(await pane.isVisible(),false)
  assert.equal(await page.locator('#messages').isVisible(),true)
})

test('discard agent suggestions from the preview and Changes, preserving drafts and history across reload',async t=>{
  const {page,state,store}=await workspace(t,false)
  store('create_document',{title:'Routing notes',markdown:'The router dispatches delivery events.',op:'discard-base'})
  const body=page.locator('#body')
  await body.getByText('The router dispatches delivery events.',{exact:true}).waitFor()
  const storedDraft='My unsaved routing notes.'
  const editor=page.getByRole('textbox',{name:'Markdown source',exact:true})
  await openDocumentAction(page,'Edit Markdown')
  await editor.fill(storedDraft)
  await editor.press('Escape')
  await editor.waitFor({state:'hidden'})
  const stage=(op,value)=>store('suggest',{author:'codex',base:1,op,edits:[{target:'body',value}]}).proposal_id
  const previewId=stage('discard-preview','Dispatch the urgent delivery events first.')
  const remainingId=stage('discard-queue','Dispatch delivery events in batches.')
  const discard=id=>page.getByRole('button',{name:'Discard suggestion '+id,exact:true})
  const documentBefore=store('read_version',{version:1})
  await previewSuggestion(page,previewId)
  await body.getByText('Dispatch the urgent delivery events first.',{exact:true}).waitFor()
  const docId=store('snapshot').doc_id
  let failed=0
  state.beforeDiscard=({docId:requestedDoc,id})=>{
    assert.equal(requestedDoc,docId)
    assert.equal(id,failed<2 ? previewId : remainingId)
    if (failed++ % 2===0) throw new Error('Fixture storage failure')
  }
  await discard(previewId).click()
  await page.getByRole('status').filter({hasText:'Could not finish discarding suggestion '+previewId+'. Fixture storage failure'}).waitFor()
  assert.equal(await body.getByText('Dispatch the urgent delivery events first.',{exact:true}).isVisible(),true)
  const queue=await openChanges(page)
  const preview=id=>queue.getByRole('checkbox',{name:'Preview suggestion '+id,exact:true})
  await preview(remainingId).check()
  await preview(previewId).uncheck()
  await preview(previewId).check()
  await viewDocument(queue)
  await discard(remainingId).waitFor()
  await discard(previewId).click()
  await body.getByText('Dispatch delivery events in batches.',{exact:true}).waitFor()
  assert.equal(await discard(previewId).count(),0)
  await page.reload()
  await body.getByText('Dispatch delivery events in batches.',{exact:true}).waitFor()
  await openChanges(page)
  await discard(remainingId).waitFor()
  assert.equal(await discard(previewId).count(),0)
  await discard(remainingId).click()
  await queue.getByRole('status').filter({hasText:'Could not finish discarding suggestion '+remainingId+'. Fixture storage failure'}).waitFor()
  await discard(remainingId).click()
  await queue.waitFor({state:'hidden'})
  await body.getByText('The router dispatches delivery events.',{exact:true}).waitFor()
  await page.reload()
  await body.getByText('The router dispatches delivery events.',{exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'Changes',exact:true}).count(),0)
  await openDocumentAction(page,'Edit Markdown')
  assert.equal(await editor.inputValue(),storedDraft)
  assert.deepEqual(store('read_version',{version:1}),documentBefore)
  assert.deepEqual(store('snapshot').pending,[])
})

test('the first agent-authored document opens as committed version 1 during the turn',async t=>{
  const {page,state,store}=await workspace(t,false)
  await page.getByRole('textbox',{name:'Message',exact:true}).fill('Draft the delivery plan')
  await page.getByRole('button',{name:'Send message'}).click()
  await state.accept(0)
  const receipt=store('create_document',{title:'Delivery plan',markdown:'Record failed deliveries before retrying.',op:'first-agent-document'})
  await page.getByRole('heading',{name:'Delivery plan',exact:true}).waitFor()
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
  await page.locator('#body').getByText('Record failed deliveries before retrying.').waitFor()
  await page.getByText('Working…',{exact:true}).waitFor()
  state.complete(0)
  await page.getByText('Response complete',{exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'Changes',exact:true}).isVisible(),false)
  assert.equal(receipt.status,'committed')
  assert.equal(receipt.version,1)
  assert.equal(store('snapshot').initial_proposal_id,null)
  assert.deepEqual(store('snapshot').pending,[])
  assert.deepEqual(store('list_versions'),[1])
})

test('the document takes most of the shared workspace while chat stays usable',async t=>{
  const {page,store}=await workspace(t,false)
  store('create_document',{title:'Delivery design',markdown:'## Architecture\n\nValidate each event before delivery.',op:'document-width'})
  await page.getByRole('heading',{name:'Delivery design',exact:true}).waitFor()
  const chat=page.getByRole('region',{name:'Agent chat',exact:true})
  const doc=page.getByRole('complementary',{name:'Session document',exact:true})
  const layout=page.locator('.workspace-view')
  const composer=page.locator('.composer')
  await showTranscript(page)
  await showComposerTools(page)
  for (const viewport of [{width:1440,height:900},{width:900,height:580}]) {
    await page.setViewportSize(viewport)
    const [area,chatPane,docPane,spacing]=await Promise.all([
      layout.boundingBox(),chat.boundingBox(),doc.boundingBox(),
      layout.evaluate(el=>{
        const css=getComputedStyle(el)
        return {gap:parseFloat(css.columnGap) || 0,padX:(parseFloat(css.paddingLeft) || 0)+(parseFloat(css.paddingRight) || 0)}
      }),
    ])
    assert.ok(docPane.width>(area.width-spacing.padX-spacing.gap)/2)
    assert.ok(chatPane.width>=300)
    assert.ok(Math.abs(chatPane.x-(docPane.x+docPane.width)-spacing.gap)<1)
    assert.ok(await composer.evaluate(el=>el.scrollWidth<=el.clientWidth))
  }
  await doc.getByRole('button',{name:'Close document',exact:true}).click()
  const [area,chatPane,spacing]=await Promise.all([
    layout.boundingBox(),chat.boundingBox(),
    layout.evaluate(el=>{
      const css=getComputedStyle(el)
      return {padX:(parseFloat(css.paddingLeft) || 0)+(parseFloat(css.paddingRight) || 0)}
    }),
  ])
  assert.equal(await doc.isVisible(),false)
  assert.ok(Math.abs(chatPane.width-(area.width-spacing.padX))<1)
})

test('a Claude permission request requires a click and keeps the multiline draft intact',async t=>{
  const {page,state}=await workspace(t,false)
  await setHarness(page,'claude')
  await page.locator('#prompt').fill('Review the route')
  await page.locator('#start').click()
  const turn=await state.waitForTurn(0)
  await page.locator('#prompt').fill('First')
  await page.locator('#prompt').press('Shift+Enter')
  await page.keyboard.insertText('Second')
  await state.accept(0,{state:'awaiting_input',requests:[
    {id:'review',kind:'approval',title:'Allow Read',detail:'README.md',allow:true},
  ]})
  await page.getByText('Allow Read').waitFor()
  await page.getByText('Waiting for your input',{exact:true}).waitFor()
  assert.equal(state.answers.length,0)
  await page.reload()
  await page.getByText('Allow Read').waitFor()
  await page.getByText('Waiting for your input',{exact:true}).waitFor()
  assert.equal(state.submissions.length,1)
  assert.equal(state.answers.length,0)
  await page.getByRole('button',{name:'Allow once'}).click()
  await page.getByText('Working…',{exact:true}).waitFor()
  assert.deepEqual(state.answers,[{sessionId:turn.sessionId,runId:turn.runId,requestId:'review',answer:true}])
  assert.equal(await page.locator('#prompt').inputValue(),'First\nSecond')
  await page.getByRole('button',{name:'Stop response'}).click()
  await page.getByText('Turn stopped.').waitFor()
  assert.equal(await page.locator('.xterm').count(),0)
})

test('the composer shows confirmed settings and reloads pending approval with the original message',async t=>{
  const {page,state,store}=await workspace(t)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const send=page.getByRole('button',{name:'Send message'})
  const labels={
    untrusted:'Ask for untrusted actions',
    'on-request':'Ask when requested',
  }
  const options=Object.entries(labels).map(([value,label])=>({value,label}))
  const trigger=page.getByRole('button',{name:/Agent settings/})
  const panel=page.getByRole('dialog',{name:'Agent settings'})
  const permission=page.getByRole('combobox',{name:'Permission mode for next turn'})
  state.discoverSettings=()=>({permissionOptions:options,modelOptions:[{value:'fixture-next',label:'Next model'}]})
  assert.equal(await permission.isVisible(),false)
  await page.reload()
  await page.locator('#prompt:not([readonly])').waitFor()
  await showComposerTools(page)
  await modelPill(page).getByText('Codex default',{exact:true}).waitFor()
  assert.equal(await page.getByText(/awaits confirmation/i).count(),0)
  await prompt.fill('Review the route')
  await send.click()
  assert.equal((await state.waitForTurn(0)).settings,undefined)
  await state.accept(0,{settings:{model:'fixture-codex',permissionMode:'untrusted',permissionOptions:options}})
  state.complete(0)
  await page.getByText('Response complete',{exact:true}).waitFor()
  assert.equal(await trigger.innerText(),'Codex default')
  await trigger.press('Enter')
  await panel.getByText('Current turn · fixture-codex',{exact:true}).waitFor()
  await permission.selectOption('on-request')
  await panel.getByText('Current turn · Ask for untrusted actions',{exact:true}).waitFor()
  await modelRow(page,'fixture-next').click()
  assert.equal(await trigger.evaluate(button=>button===document.activeElement),true)

  await page.getByRole('button',{name:'Email events',exact:true}).click()
  await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Add to chat'}).click()
  await prompt.press('End')
  await page.keyboard.insertText('Confirm the email fallback.')
  const draft=await prompt.inputValue()
  await page.locator('.composer').evaluate(form=>{form.requestSubmit();form.requestSubmit()})
  const second=await state.waitForTurn(1)
  assert.equal(state.submitAttempts,2)
  assert.deepEqual(second.settings,{model:'fixture-next',permissionMode:'on-request'})
  assert.match(second.prompt,/Email events/)
  assert.equal(await prompt.inputValue(),draft)
  await page.getByText('Starting…',{exact:true}).waitFor()
  await page.reload()
  await page.getByText('Starting…',{exact:true}).waitFor()
  assert.equal(await prompt.inputValue(),draft)
  assert.equal(await page.locator('#chat-references li').count(),1)

  await state.accept(1,{
    state:'awaiting_input',settings:{model:'fixture-rerouted',permissionMode:'on-request',permissionOptions:options},
    requests:[{id:'confirm',kind:'approval',title:'Allow file changes',detail:'docs/delivery.md',allow:true}],
  })
  await page.getByText('Waiting for your input',{exact:true}).waitFor()
  await showComposerTools(page)
  await trigger.click()
  await panel.getByText('Current turn · Ask when requested',{exact:true}).waitFor()
  await panel.getByText('Current turn · fixture-rerouted',{exact:true}).waitFor()
  assert.equal(await modelRow(page,'fixture-next').getAttribute('aria-selected'),'true')
  assert.equal(await modelPill(page).innerText(),'Next model')
  await page.keyboard.press('Escape')
  assert.equal(await prompt.inputValue(),'')
  assert.equal(await page.locator('#chat-references').isVisible(),false)
  await page.reload()
  await page.getByRole('button',{name:'Decline',exact:true}).waitFor()
  assert.equal(state.answers.length,0)
  if (process.env.HARNESS_SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'harness-restored-approval.png')})
  }
  await page.getByRole('button',{name:'Decline',exact:true}).click()
  await page.getByText('Working…',{exact:true}).waitFor()
  assert.deepEqual(state.answers,[{sessionId:second.sessionId,runId:second.runId,requestId:'confirm',answer:false}])
  store('suggest',{base:2,op:'agent-reviewed',author:'codex',edits:[{target:'email_path',value:'Email fallback'}]})
  state.complete(1)
  await page.getByText('Ready for document review',{exact:true}).waitFor()
  if (process.env.HARNESS_SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'harness-review-ready.png')})
  }
})

test('pending questions retain live input and reload without saved secret text',async t=>{
  const {page,state}=await workspace(t,false)
  await page.getByRole('textbox',{name:'Message',exact:true}).fill('Confirm the review inputs')
  await page.getByRole('button',{name:'Send message'}).click()
  const turn=await state.accept(0,{
    state:'awaiting_input',
    requests:[{id:'question',kind:'question',title:'Review inputs',questions:[
      {id:'secret',question:'Verification phrase',isSecret:true},
      {id:'targets',question:'Which sections?',multiSelect:true,isOther:true,
        options:[{label:'Intake'},{label:'Delivery'}]},
    ]}],
  })
  const secret=page.getByLabel('Verification phrase',{exact:true})
  await secret.fill('fixture secret')
  assert.equal(await secret.getAttribute('type'),'password')
  state.update(0,{items:[{id:'progress',kind:'assistant',text:'Waiting for verification.'}]})
  await page.getByText('Waiting for verification.',{exact:true}).waitFor()
  assert.equal(await secret.inputValue(),'fixture secret')
  assert.equal(await page.evaluate(()=>[localStorage,sessionStorage].some(storage=>
    Object.values(storage).some(value=>value.includes('fixture secret')))),false)

  await page.reload()
  await secret.waitFor()
  assert.equal(await secret.inputValue(),'')
  await secret.fill('fixture secret')
  await page.getByRole('checkbox',{name:'Delivery'}).check()
  await page.getByRole('checkbox',{name:'Write my own answer'}).check()
  await page.getByLabel('Your answer to Which sections?').fill('Review notes')
  await page.getByRole('button',{name:'Send answer'}).click()
  await page.getByText('Working…',{exact:true}).waitFor()
  assert.deepEqual(state.answers,[{sessionId:turn.sessionId,runId:turn.runId,requestId:'question',
    answer:{secret:'fixture secret',targets:['Delivery','Review notes']}}])
  assert.ok(state.events.every(event=>!JSON.stringify(event).includes('fixture secret')))
})

test('failed draft and submission writes keep the typed message available to retry',async t=>{
  const {page,state}=await workspace(t,false)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const send=page.getByRole('button',{name:'Send message'})
  await prompt.fill('Earlier draft')
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='Earlier draft')
  state.failWrite='save_session_draft'
  await prompt.fill('Keep this newer edit')
  await page.getByText(/Draft could not be saved/).waitFor()
  await send.click()
  assert.equal(await prompt.inputValue(),'Keep this newer edit')
  state.failWrite='save_pending_submission'
  await send.click()
  await page.getByText(/Could not prepare your message/).waitFor()
  assert.equal(state.submissions.length,0)
  assert.equal(await page.locator('#messages [data-pending]').count(),0)
  assert.equal(await prompt.inputValue(),'Keep this newer edit')
  state.failWrite=null
  await send.click()
  const turn=await state.waitForTurn(0)
  assert.equal(turn.userItem.text,'Keep this newer edit')
})

test('two windows cannot claim the same draft and acceptance preserves newer text',async t=>{
  const {page,state}=await workspace(t,false)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Original draft')
  const other=await page.context().newPage()
  other.setDefaultTimeout(3500)
  await other.goto('https://workspace.test')
  const send=other.getByRole('button',{name:'Send message'})
  await send.waitFor()
  const newer=other.getByRole('textbox',{name:'Message',exact:true})
  assert.equal(await newer.inputValue(),'Original draft')

  let release
  const blocked=new Promise(resolve=>{release=resolve})
  state.beforeSnapshot=async ({since})=>{if (since!==undefined) await blocked}
  try {
    await page.getByRole('button',{name:'Send message'}).click()
    await state.waitForTurn(0)
    await send.click()
    await other.getByText('The chat changed. Refresh it before sending.',{exact:true}).waitFor()
    await newer.fill('A newer edit from the other window')
    await page.waitForFunction(()=>document.querySelector('#prompt').value==='A newer edit from the other window')
    await state.accept(0)
    state.complete(0,[{id:'review',kind:'assistant',text:'The original draft was reviewed.'}])
  } finally {release()}

  for (const window of [page,other]) {
    await window.getByText('The original draft was reviewed.',{exact:true}).waitFor()
    assert.equal(await window.locator('#messages .user').count(),1)
    assert.equal(await window.locator('#prompt').inputValue(),'A newer edit from the other window')
  }
  await other.reload()
  await other.getByText('The original draft was reviewed.',{exact:true}).waitFor()
  assert.equal(await newer.inputValue(),'A newer edit from the other window')
  assert.equal(state.submissions.length,1)
  assert.equal(state.submitAttempts,2)
})

test('a lost submit receipt reattaches without retransmitting the message',async t=>{
  const {page,state}=await workspace(t,false)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  state.afterSubmit=()=>{
    state.beforeSnapshot=()=>{throw new Error('Connection closed')}
    throw new Error('Connection closed')
  }
  await prompt.fill('Retain the message during reconnect')
  await page.getByRole('button',{name:'Send message'}).click()
  await page.getByText('Delivery could not be confirmed. Your draft is saved while chat reconnects.',{exact:true}).waitFor()
  const pending=page.locator('#messages [data-pending]')
  await pending.getByText('Delivery unconfirmed').waitFor()
  await pending.evaluate(card=>{window.uncertainCard=card})
  assert.equal(await prompt.inputValue(),'Retain the message during reconnect')
  assert.equal(await page.getByRole('button',{name:'Send message'}).isVisible(),false)
  state.beforeSnapshot=null
  await state.accept(0)
  state.complete(0,[{id:'receipt',kind:'assistant',text:'Received once.'}])
  await page.getByText('Received once.',{exact:true}).waitFor()
  assert.equal(await prompt.inputValue(),'')
  assert.equal(await page.locator('#messages .user').count(),1)
  assert.ok(await page.locator('#messages .user').evaluate(card=>card===window.uncertainCard))
  assert.equal(state.submitAttempts,1)
})

test('Claude project commands appear before launching a chat',async t=>{
  const {page,state}=await workspace(t,false)
  const folders=[]
  state.discoverCommands=(folder,harness)=>{
    assert.equal(harness,'claude')
    folders.push(folder)
    return [{name:'review-route'},{name:'review-retries'}]
  }
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await setHarness(page,'claude')
  await prompt.fill('/review-')
  const command=page.getByRole('button',{name:'/review-route',exact:true})
  await command.waitFor()
  const [composer,menu]=await Promise.all([page.locator('.composer').boundingBox(),page.locator('#commands').boundingBox()])
  assert.ok(menu.y>=composer.y+composer.height)
  await prompt.press('Escape')
  await command.waitFor({state:'hidden'})
  await prompt.fill('/review-rou')
  await prompt.press('ArrowDown')
  await command.press('Enter')
  assert.equal(await prompt.inputValue(),'/review-route ')
  assert.deepEqual(folders,[state.folder])
  assert.equal(state.submissions.length,0)
})

test('skill navigation uses the current caret even before selectionchange fires',async t=>{
  const {page,state}=await workspace(t,false)
  state.harnesses.find(harness=>harness.id==='codex').canDiscoverCommands=true
  state.discoverCommands=()=>['release-notes','release-check','release-plan'].map(name=>({
    name,path:state.folder+'/'+name+'/SKILL.md',
  }))
  await page.reload()
  await setHarness(page,'codex')
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const draft='Use $release-ch tomorrow.'
  const chooseBeforeSelectionChange=(caret,key)=>prompt.evaluate((el,{caret,key})=>{
    el.setSelectionRange(caret,caret)
    // Navigate in the same task, before Chrome delivers selectionchange.
    el.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}))
  },{caret,key})

  for (const key of ['ArrowDown','ArrowUp']) {
    await prompt.fill(draft)
    const broad='Use $release'.length
    await prompt.evaluate((el,caret)=>el.setSelectionRange(caret,caret),broad)
    await page.getByRole('button',{name:'$release-notes',exact:true}).waitFor()
    const end='Use $release-ch'.length
    await chooseBeforeSelectionChange(end,key)
    assert.equal(await page.locator('#commands button:focus').textContent(),'$release-check')
    await page.keyboard.press('Enter')
    assert.equal(await prompt.inputValue(),'Use $release-check tomorrow.')
  }
})

test('a registered provider works without UI changes and unavailable sessions keep their provider',async t=>{
  const {page,state}=await workspace(t,false)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const picker=page.locator('#agent-harnesses [aria-pressed=true]')
  const settings=page.getByRole('button',{name:/Agent settings/})
  state.harnesses.unshift({id:'fixture-agent',label:'Fixture Agent',canDiscoverCommands:true,canListSessions:false})
  let unavailable=true
  state.getHarnesses=()=>{
    if (unavailable) throw new Error('Workspace host unavailable')
    return state.harnesses
  }
  await page.reload()
  const retry=page.getByRole('button',{name:'Retry connection'})
  await retry.waitFor()
  unavailable=false
  await retry.click()
  await setHarness(page,'fixture-agent')
  assert.equal(await page.getByRole('button',{name:'Open existing session'}).isVisible(),false)
  state.discoverCommands=(folder,harness)=>{
    assert.equal(harness,'fixture-agent')
    assert.equal(folder,state.folder)
    return [{name:'lookup'}]
  }
  await prompt.fill('/look')
  await page.getByRole('button',{name:'/lookup',exact:true}).click()
  await page.getByRole('button',{name:'Send message'}).click()
  const received=await state.accept(0)
  assert.equal(received.harness,'fixture-agent')
  assert.deepEqual(received.commands,[{name:'lookup'}])
  state.complete(0,[{id:'reply',kind:'assistant',text:'Lookup complete.'}])
  await page.getByText('Lookup complete.',{exact:true}).waitFor()
  await page.locator('.assistant .byline').getByText('Fixture Agent',{exact:true}).waitFor()

  state.harnesses=state.harnesses.filter(agent=>agent.id!=='fixture-agent')
  await page.reload()
  await page.getByText('Lookup complete.',{exact:true}).waitFor()
  await settings.click()
  assert.equal(await picker.getAttribute('data-harness'),'fixture-agent')
  assert.equal(await page.getByRole('button',{name:'Send message'}).isDisabled(),true)
  await page.getByText('fixture-agent is unavailable in this workspace.',{exact:true}).waitFor()

  state.harnesses.unshift({id:'fixture-agent',label:'Fixture Agent',canDiscoverCommands:true,canListSessions:false})
  await page.reload()
  await page.getByRole('button',{name:'New agent session'}).click()
  await settings.click()
  assert.equal(await picker.getAttribute('data-harness'),'fixture-agent')
})

test('a signed-out Claude Code turn gives one sign-in message and retries the original draft',async t=>{
  const {page,state}=await workspace(t,false)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const send=page.getByRole('button',{name:'Send message',exact:true})
  const draft='Review the route.\nCheck delivery retries too.'
  await setHarness(page,'claude')
  await prompt.fill(draft)
  await send.click()
  await state.waitForTurn(0)
  state.update(0,{state:'failed',error:'Run claude auth login in a terminal to sign in to Claude Code, then send your message again.'})
  const login=page.getByText(/Run claude auth login in a terminal/)
  await login.waitFor()
  await send.waitFor()
  assert.equal(await login.count(),1)
  assert.equal(await page.locator('#messages .chat-item').count(),0)
  assert.equal(await prompt.inputValue(),draft)
  await send.click()
  const retry=await state.accept(1,{remote:'authorized'})
  assert.equal(retry.resume,null)
  state.complete(1,[{id:'reply',kind:'assistant',text:'Review complete.'}])
  await page.getByText('Review complete.',{exact:true}).waitFor()
  await login.waitFor({state:'hidden'})
  assert.equal(await page.locator('.user .message-body').textContent(),draft)
  assert.equal(await prompt.inputValue(),'')
})

test('old screen snapshots reopen as archived text with a native composer',async t=>{
  const {page,state}=await workspace(t,false)
  const archiveChunk=/\/archived-terminal-[^/]+\.js$/
  assert.equal(await page.evaluate(pattern=>performance.getEntriesByType('resource')
    .some(entry=>new RegExp(pattern).test(entry.name)),archiveChunk.source),false)
  const id=state.sessions[0].id
  state.sessions[0].started=true
  state.sessions[0].title='Archived design'
  state.sessions[0].nativeChat=false
  state.screens.set(id,'\x1b[32mEarlier response\x1b[0m')
  await Promise.all([page.waitForRequest(request=>archiveChunk.test(request.url())),page.reload()])
  await page.locator('.archive .message-body').getByText('Earlier response').waitFor()
  assert.equal(await page.locator('.xterm').count(),0)
  assert.equal(await page.locator('#prompt').isVisible(),true)
})

test('reload restores background activity and idle background chats stop polling',{timeout:30_000},async t=>{
  const {page,state}=await workspace(t,false)
  await page.locator('#prompt').fill('Awaiting a decision')
  await page.locator('#start').click()
  const {sessionId}=await state.accept(0)
  state.update(0,{state:'awaiting_input',requests:[{id:'approval',kind:'approval',title:'Approve fixture action'}]})
  const row=id=>page.locator('[data-session="'+id+'"]')
  await row(sessionId).locator('.needs-input').waitFor()
  await page.locator('#new-session').click()
  await page.reload()
  await row(sessionId).locator('.needs-input').waitFor()
  await row(sessionId).click()
  state.complete(0,[{id:'reply',kind:'assistant',text:'Decision received.'}])
  await page.getByText('Decision received.',{exact:true}).waitFor()
  await row(sessionId).locator('.running-dot').waitFor({state:'detached'})
  await page.locator('#new-session').click()
  const foregroundId=await page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
  assert.notEqual(foregroundId,sessionId)
  const observed=Promise.withResolvers()
  let foregroundPolls=0
  state.beforeSnapshot=({sessionId:requestedId,since})=>{
    if (requestedId===sessionId) observed.reject(new Error('The idle background chat requested a snapshot'))
    // Ignore the initial full snapshot and wait for two periodic reads.
    if (requestedId!==foregroundId || since===undefined) return
    foregroundPolls++
    if (foregroundPolls===2) observed.resolve()
  }
  await observed.promise
})

test('Find follows focus and deleting a view releases its global listeners and observers',async t=>{
  const {page,store}=await workspace(t,false)
  store('create_document',{title:'Delivery contract',markdown:'## Retries\n\nRetry once.',op:'focus-fixture'})
  await page.getByRole('heading',{name:'Delivery contract'}).waitFor()
  const find=page.getByRole('searchbox',{name:'Find in document'})
  for (const target of ['#prompt','#messages','#body']) {
    const handled=await page.locator(target).evaluate((element)=>{
      element.focus()
      return !element.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true,cancelable:true}))
    })
    assert.equal(handled,target==='#body')
  }
  await find.fill('Retry')
  await page.getByText('1 of 1',{exact:true}).waitFor()
  await find.press('Escape')
  await page.locator('#body').press('Meta+f')
  await find.waitFor()
  await find.press('Escape')

  // Track resources allocated by one new view. Aborted listeners are removed natively.
  await page.evaluate(()=>{
    const tracked={listeners:[],observers:[]}
    Object.defineProperty(window,'viewResources',{value:tracked})
    for (const target of [document,window]) {
      const added=target.addEventListener.bind(target)
      const removed=target.removeEventListener.bind(target)
      target.addEventListener=(type,callback,options)=>{
        tracked.listeners.push({target,type,callback,signal:options?.signal,removed:false})
        return added(type,callback,options)
      }
      target.removeEventListener=(type,callback,options)=>{
        for (const item of tracked.listeners) {
          if (item.target===target && item.type===type && item.callback===callback) item.removed=true
        }
        return removed(type,callback,options)
      }
    }
    for (const name of ['ResizeObserver','IntersectionObserver']) {
      window[name]=class extends window[name] {
        constructor(callback) {super(callback);tracked.observers.push(this)}
        disconnect() {this.disconnected=true;super.disconnect()}
      }
    }
  })
  await showSessions(page)
  await page.locator('#new-session').click()
  const id=await page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
  await page.locator('[data-actions="'+id+'"]').click()
  const dialog=page.locator('#session-actions')
  await dialog.getByRole('button',{name:'Delete…',exact:true}).click()
  await dialog.getByRole('button',{name:'Delete session',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  const remaining=await page.evaluate(()=>{
    const {listeners,observers}=window.viewResources
    return {listeners:listeners.filter(item=>!item.removed && !item.signal?.aborted).map(item=>item.type),
      observers:observers.map(observer=>observer.disconnected===true)}
  })
  assert.deepEqual(remaining.listeners,[])
  assert.ok(remaining.observers.length>0 && remaining.observers.every(Boolean))
})

test('a background chat retains a streamed response and exposes a harness command in its composer',async t=>{
  const {page,state}=await workspace(t,false)
  await setHarness(page,'claude')
  await page.locator('#prompt').fill('Check each event')
  await page.locator('#start').click()
  await state.waitForTurn(0)
  await page.locator('#new-session').click()
  await state.accept(0,{remote:'test',commands:[{name:'review-route'}],items:[
    {id:'answer',kind:'assistant',text:'0 → 完了\n'},
  ]})
  state.complete(0,[{id:'answer',kind:'assistant',text:Array.from({length:1200},(_,index)=>index+' → 完了\n').join('')}])
  const first=page.getByRole('button',{name:'Check each event',exact:true})
  await page.waitForFunction(()=>!document.querySelector('.running-dot'))
  assert.equal(await page.locator('.assistant').count(),0)
  await first.click()
  assert.equal((await page.locator('.assistant .message-body').textContent()).match(/→ 完了/g).length,1200)
  await page.locator('#prompt').fill('/rev')
  await page.getByRole('button',{name:'/review-route'}).click()
  assert.equal(await page.locator('#prompt').inputValue(),'/review-route ')
})

test('a generic design document opens once, renders Markdown and keeps a manual close',async t=>{
  const {page,store,state}=await workspace(t,false)
  store('create_document',{title:'Invoice scanner',markdown:'## Architecture\n\nQueue invoices before extraction.',op:'invoice'})
  await page.locator('.document #body h2').getByText('Architecture').waitFor()
  assert.equal(await page.locator('#artifact-title').textContent(),'Invoice scanner')
  assert.equal(await page.locator('#graph').isVisible(),false)
  assert.equal(await page.locator('#editor').isVisible(),false)
  await page.locator('#close-doc').click()
  await page.reload()
  await page.locator('.document-button').waitFor()
  assert.equal(await page.locator('.document').isVisible(),false)
  await page.locator('.document-button').click()
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
  assert.equal(await page.locator('#editor').isVisible(),false)
  assert.equal(store('snapshot').fields.title,'Invoice scanner')
  const panels=state.events.filter(e=>e.event==='ui.artifact_panel').map(e=>e.detail)
  assert.deepEqual(panels,[{open:true,reason:'artifact_available'},{open:false,reason:'user'},{open:true,reason:'user'}])
})

test('the document ends at its content and reviews pending changes separately',async t=>{
  const {page,store}=await workspace(t,false,{viewport:{width:1280,height:800}})
  const screenshotDir=process.env.SUGGESTIONS_FOOTER_SCREENSHOT_DIR
  const screenshot=async name=>{
    if (screenshotDir) await page.screenshot({path:join(screenshotDir,name+'.png')})
  }
  const button=name=>page.getByRole('button',{name,exact:true})
  const footer=page.getByRole('region',{name:'Suggestions',exact:true})
  const title='Delivery retry plan'
  const original='## Rollout\n\nKeep the dispatch log for seven days.\n\nReview the alert after launch.'
  store('create_document',{title,markdown:original,op:'footer-review-create'})
  await page.locator('#body').getByText('Review the alert after launch.',{exact:true}).waitFor()
  const assertReadingEnd=async()=>{
    assert.equal(await footer.count(),0)
    assert.equal(await page.locator('.scroll').evaluate(scroll=>
      [...scroll.children].filter(child=>child.offsetHeight && child.tagName!=='ARTICLE'
        && getComputedStyle(child).position!=='absolute').length),0)
  }
  await assertReadingEnd()
  assert.equal(await button('Changes').isVisible(),false)
  await button('Show chat').click()
  await assertReadingEnd()
  await screenshot('01-normal-empty')
  await button('Close chat').click()
  await assertReadingEnd()
  await screenshot('02-expanded-empty')

  store('suggest',{base:1,op:'footer-review-body',edits:[{target:'body',value:original.replace('seven days','fourteen days')}]})
  store('suggest',{base:1,op:'footer-review-title',edits:[{target:'title',value:'Delivery retries'}]})
  await button('Changes').waitFor()
  await assertReadingEnd()
  await screenshot('03-expanded-pending')
  const queue=await openChanges(page)
  const bodyChange=queue.getByRole('article').filter({has:page.getByRole('heading',{name:/Document body/})})
  await bodyChange.getByRole('button',{name:'Accept',exact:true}).click()
  await screenshot('04-expanded-individual')
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  await page.locator('#body').getByText('Keep the dispatch log for fourteen days.',{exact:true}).waitFor()
  assert.equal(store('snapshot').fields.title,title)
  assert.equal(store('snapshot').pending.length,1)

  await page.setViewportSize({width:390,height:780})
  await button('Version history').click()
  await button('Version 1').click()
  await page.getByText('Viewing version 1 · Read-only',{exact:true}).waitFor()
  await assertReadingEnd()
  assert.equal(await button('Changes').isVisible(),false)
  await screenshot('05-compact-history')
  await button('Back to latest').click()
  await openChanges(page)
  await screenshot('06-compact-pending')
  await acceptAllChanges(page)
  await page.getByText('Version 3 saved.',{exact:true}).waitFor()
  await page.getByRole('heading',{name:'Delivery retries',exact:true}).waitFor()
  assert.equal(await button('Changes').isVisible(),false)
  await assertReadingEnd()
  await screenshot('07-compact-committed')
})

test('Folio keeps the passage clickable while the page is fading in',async t=>{
  const {page,store}=await workspace(t,false,{reducedMotion:'no-preference'})
  // Hold the opening transition across both clicks, regardless of test machine speed.
  await page.addStyleTag({content:'.document { --dur-enter: 30000ms }'})
  store('create_document',{title:'Retry policy',markdown:'Retry each delivery.',op:'opening-selection'})
  const passage=page.locator('#body p').getByText('Retry each delivery.',{exact:true})
  await passage.click({position:{x:17,y:10}})
  const actions=page.getByRole('group',{name:'Document review actions'})
  await actions.waitFor()
  const toolbar=await actions.boundingBox()
  assert.ok(toolbar.y+toolbar.height<=(await passage.boundingBox()).y)
  await passage.dblclick({position:{x:17,y:10}})
  assert.equal(await page.evaluate(()=>getSelection().toString()),'Retry')
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  assert.equal(await page.locator('#document-feedback-target').textContent(),'Retry')
})

test('text selection offers comments, chat references and a reviewable Backspace deletion',{timeout:15000},async t=>{
  const {page,store,state}=await workspace(t,false)
  const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII='
  const body='Queue invoices before extraction.\n\n**Important** items need review.\n\n![Invoice pipeline](data:image/png;base64,'+image+')'
  const longBody=body+'\n\n'+Array.from({length:40},(_,i)=>'## Check '+(i+1)+'\n\nReview evidence before accepting each invoice.').join('\n\n')
  store('create_document',{title:'Invoice scanner',markdown:longBody,op:'invoice-review'})
  const actions=page.getByRole('group',{name:'Document review actions'})
  const paragraph=page.getByText('Queue invoices before extraction.',{exact:true})
  const references=page.getByRole('list',{name:'Document references'})
  const prompt=page.locator('#prompt')
  const selectQueue=async()=>{
    await paragraph.dblclick({position:{x:17,y:12}})
    await actions.waitFor()
    assert.equal(await page.evaluate(()=>getSelection().toString()),'Queue')
  }

  await prompt.fill('In this section can you clarify the design?')
  await prompt.press('Home')
  await prompt.evaluate(el=>el.setSelectionRange(16,16))
  await selectQueue()
  await actions.getByRole('button',{name:'Add to chat'}).click()
  await references.getByText('Queue',{exact:true}).waitFor()
  assert.match(await prompt.inputValue(),/^In this section \[@1\] can you clarify the design\?/)
  assert.equal(await prompt.evaluate(el=>el===document.activeElement),true)

  await selectQueue()
  const scroll=page.locator('.document .scroll')
  const beforeComment=await scroll.evaluate(el=>el.scrollTop)
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  assert.equal(await scroll.evaluate(el=>el.scrollTop),beforeComment)
  const feedback=page.locator('.composer')
  const note=feedback.getByRole('textbox',{name:'Comment for the agent'})
  await note.waitFor()
  assert.equal(await page.locator('#selection-review').isVisible(),false)
  assert.equal(await prompt.isVisible(),false)
  assert.equal(await feedback.locator('textarea:visible').count(),1)
  assert.equal(await feedback.locator('#document-feedback-target').innerText(),'Queue')
  assert.equal(await note.evaluate(element=>element===document.activeElement),true)
  await note.fill('Explain how the queue is monitored.')
  await page.locator('.composer').getByRole('button',{name:'Save comment'}).click()
  await references.getByText('Explain how the queue is monitored.').waitFor()
  await formattedComment()
  async function formattedComment(){
    await page.locator('#body strong').getByText('Important').click()
    await actions.getByRole('button',{name:'Comment',exact:true}).click()
    const followUp=page.getByRole('textbox',{name:'Comment for the agent'})
    await followUp.fill('Related to ')
    await page.getByRole('combobox',{name:'Insert reference into comment'}).selectOption({label:'[@2] Explain how the queue is monitored.'})
    await page.keyboard.type('please explain this too.')
    assert.equal(await followUp.inputValue(),'Related to [@2] please explain this too.')
    assert.equal(await page.locator('.composer-message:visible mark').innerText(),'[@2]')
    await page.locator('.composer').getByRole('button',{name:'Save comment'}).click()
    await references.getByText('Related to [@2] please explain this too.').waitFor()
  }

  await page.getByRole('img',{name:'Invoice pipeline'}).click()
  await actions.getByRole('button',{name:'Add to chat'}).click()
  await references.getByText('Invoice pipeline').waitFor()
  await page.reload()
  await references.getByText('Invoice pipeline').waitFor()
  assert.match(await prompt.inputValue(),/\[@1\].*\[@4\]/)
  await references.getByRole('button',{name:'Remove reference to Invoice pipeline'}).click()
  assert.equal(await references.getByText('Invoice pipeline').count(),0)
  assert.doesNotMatch(await prompt.inputValue(),/\[@4\]/)
  assert.equal(await references.getByRole('button',{name:'Remove reference to Explain how the queue is monitored.'}).isDisabled(),true)

  await selectQueue()
  const beforeSuggestion=await scroll.evaluate(el=>el.scrollTop)
  await actions.getByRole('button',{name:'Suggest edit'}).click()
  assert.equal(await page.getByRole('textbox',{name:'Replacement text'}).inputValue(),'Queue')
  assert.equal(await prompt.isVisible(),true)
  assert.equal(await scroll.evaluate(el=>el.scrollTop),beforeSuggestion)
  assert.ok(Math.abs((await page.locator('#selection-review').boundingBox()).y-(await paragraph.boundingBox()).y)<130)
  await page.locator('#selection-review').getByRole('button',{name:'Cancel'}).click()

  const formatted=page.locator('#body strong').getByText('Important')
  await formatted.dblclick()
  const beforeMarkdown=await scroll.evaluate(el=>el.scrollTop)
  await actions.getByRole('button',{name:'Suggest edit'}).click()
  assert.match(await page.getByRole('textbox',{name:'Edit Markdown'}).inputValue(),/\*\*Important\*\*/)
  assert.equal(await scroll.evaluate(el=>el.scrollTop),beforeMarkdown)
  await page.locator('#selection-review').getByRole('button',{name:'Cancel'}).click()

  await selectQueue()
  const beforeDeletion=await scroll.evaluate(el=>el.scrollTop)
  await page.keyboard.press('Backspace')
  assert.equal(await page.getByRole('textbox',{name:'Replacement text'}).inputValue(),'')
  assert.equal(await scroll.evaluate(el=>el.scrollTop),beforeDeletion)
  assert.ok((await page.locator('#body').innerText()).startsWith('Queue invoices'))
  await page.locator('#selection-review').getByRole('button',{name:'Save suggestion'}).click()
  await page.getByText('Suggestion ready for review.',{exact:true}).waitFor()
  assert.equal(await scroll.evaluate(el=>el.scrollTop),beforeDeletion)
  assert.ok((await page.locator('#body').innerText()).startsWith('invoices'))
  await page.waitForFunction(()=>document.querySelectorAll('#chat-references button[aria-label^="Edit unsent "]').length===3)
  await acceptAllChanges(page)
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  assert.equal(store('snapshot').fields.title,'Invoice scanner')
  assert.match(store('snapshot').fields.body,/^ invoices/)
  await references.getByText('Related to [@2] please explain this too.').waitFor()
  await page.getByRole('button',{name:'Send message'}).click()
  const {prompt:sent}=await state.accept(0,{remote:'thread'})
  assert.match(sent,/In this section \[@1\] can you clarify/)
  assert.match(sent,/\[@2\] Comment on Document/)
  assert.match(sent,/\[@3\] Comment on Document[\s\S]*Related to \[@2\] please explain/)
  assert.doesNotMatch(sent,/\[@4\] Suggestion for Document/)
  await showTranscript(page)
  await page.locator('.sent-draft mark').getByText('[@1]',{exact:true}).waitFor()
  state.complete(0)
  await page.locator('#stop').waitFor({state:'hidden'})
  await page.reload()
  await page.locator('#body strong').getByText('Important').click()
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  await page.getByRole('textbox',{name:'Comment for the agent'}).fill('A follow-up to ')
  await page.getByRole('combobox',{name:'Insert reference into comment'}).selectOption({label:'Earlier · Related to [@2] please explain this too.'})
  await page.locator('.composer').getByRole('button',{name:'Save comment'}).click()
  await page.getByRole('button',{name:'Send message'}).click()
  const {prompt:followUp}=await state.accept(1)
  await page.getByText('Review the queued items below.',{exact:true}).waitFor({state:'attached'})
  assert.match(followUp,/A follow-up to \[@1\]/)
  assert.match(followUp,/\[@1\] Comment on Document[\s\S]*Related to \[@2\]/)
  assert.match(followUp,/\[@2\] Comment on Document/)
})

test('saved feedback can be edited in place, survives a reload, and sends with the message',async t=>{
  const {page,store,state}=await workspace(t,false)
  store('create_document',{title:'Delivery',markdown:'## Intake\n\nValidate each image.\n\nKeep the source file.',op:'editable-feedback'})
  await page.getByRole('heading',{name:'Intake',exact:true}).waitFor()
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()

  const heading=page.getByRole('heading',{name:'Intake',exact:true})
  const actions=page.getByRole('group',{name:'Document review actions'})
  const composer=page.getByRole('list',{name:'Document references'})
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const send=page.getByRole('button',{name:'Send message',exact:true})
  const saveBeforeSend=page.getByText('Save changes or cancel the feedback edit before sending.',{exact:true})
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII=','base64')
  await page.locator('#image-file').setInputFiles({name:'example.png',mimeType:'image/png',buffer:png})
  const thumbnail=page.getByRole('img',{name:'example.png'})
  await thumbnail.waitFor()
  await prompt.fill('Review this along with my notes.')
  await prompt.evaluate(element=>element.setSelectionRange(7,14,'backward'))
  await heading.click()
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  const note=page.locator('.composer').getByRole('textbox',{name:'Comment for the agent'})
  assert.equal(await thumbnail.isVisible(),false)
  await note.fill('Discard this wording.')
  await note.press('Escape')
  assert.equal(await note.isVisible(),false)
  assert.equal(await thumbnail.isVisible(),true)
  assert.deepEqual(await prompt.evaluate(element=>[element===document.activeElement,element.selectionStart,
    element.selectionEnd,element.selectionDirection]),[true,7,14,'backward'])
  await heading.click()
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  assert.equal(await note.inputValue(),'')
  await note.fill('Explain image limits.')
  await note.press('Enter')
  const originalComment=composer.getByRole('button',{name:'Edit unsent comment: Explain image limits.',exact:true})
  await originalComment.waitFor()
  const activeId=state.prefs.activeSession
  const commentId=state.drafts.get(activeId).references[0].id

  const anchor=page.locator('.document-reference-highlight').first()
  await anchor.waitFor()
  const point=await heading.evaluate(element=>{
    const selection=document.createRange()
    selection.selectNodeContents(element)
    const rect=selection.getBoundingClientRect()
    return {x:rect.left+rect.width/2,y:rect.top+rect.height/2}
  })
  await page.mouse.click(point.x,point.y)
  const commentEditor=page.getByRole('textbox',{name:'Edit unsent comment',exact:true})
  assert.equal(await commentEditor.inputValue(),'Explain image limits.')
  assert.equal(await send.isVisible(),false)
  await commentEditor.fill('Explain both image dimensions and byte limits.')
  assert.equal(await send.isVisible(),false)
  assert.equal(await page.locator('.user').count(),0)
  assert.equal(await commentEditor.evaluate(element=>element===document.activeElement),true)
  await page.getByRole('button',{name:'Save changes',exact:true}).click()
  await originalComment.waitFor({state:'detached'})
  await saveBeforeSend.waitFor({state:'hidden'})
  assert.equal(await send.isEnabled(),true)
  assert.equal(await prompt.inputValue(),'Review this along with my notes.')

  const prose=page.locator('#body p').first()
  await prose.dblclick({position:{x:17,y:10}})
  await actions.getByRole('button',{name:'Suggest edit',exact:true}).click()
  await page.getByRole('textbox',{name:'Replacement text',exact:true}).fill('Verify')
  await page.locator('#selection-review').getByRole('button',{name:'Save suggestion',exact:true}).click()
  await page.locator('#body p').getByText('Verify each image.',{exact:true}).waitFor()
  const originalSuggestion=store('snapshot').pending.at(-1)
  const refs=()=>Promise.resolve(state.drafts.get(activeId).references)
  const suggestionId=(await refs())[1].id
  const queuedSuggestion=composer.getByRole('button',{name:/Edit unsent suggestion:/})
  const replacement=page.getByRole('textbox',{name:'Replacement text',exact:true})
  let finishBinding
  const bindingGate=new Promise(resolve=>{finishBinding=resolve})
  state.beforeUseFolder=()=>bindingGate
  try {
    await page.reload()
    await queuedSuggestion.click()
    await page.getByText('Opening the document…',{exact:true}).waitFor()
    assert.equal(await replacement.isVisible(),false)
  } finally {
    finishBinding()
  }
  await replacement.waitFor()
  await page.locator('#body p').getByText('Verify each image.',{exact:true}).waitFor()
  assert.equal(await prompt.inputValue(),'Review this along with my notes.')
  assert.equal(await replacement.inputValue(),'Verify')
  await replacement.fill('Check')
  await saveBeforeSend.waitFor()
  assert.equal(await send.isDisabled(),true)
  await page.getByRole('button',{name:'Cancel',exact:true}).click()
  await saveBeforeSend.waitFor({state:'hidden'})
  assert.equal(await send.isEnabled(),true)
  await queuedSuggestion.click()
  assert.equal(await replacement.inputValue(),'Verify')
  await replacement.fill('Decode')
  await page.getByRole('button',{name:'Save changes',exact:true}).click()
  await page.locator('#body p').getByText('Decode each image.',{exact:true}).waitFor()
  assert.deepEqual((await refs()).map(reference=>reference.id),[commentId,suggestionId])
  assert.equal(store('snapshot').pending.length,1)
  assert.notEqual(store('snapshot').pending[0].id,originalSuggestion.id)
  await send.click()
  const {prompt:sent}=await state.accept(0,{remote:'thread'})
  await page.locator('.user').waitFor({state:'attached'})
  const outgoing=sent
  assert.match(outgoing,/Review this along with my notes\./)
  assert.match(outgoing,/Explain both image dimensions and byte limits\./)
  assert.match(outgoing,/Replace the quoted text with "Decode"/)
  assert.doesNotMatch(outgoing,/Explain image limits\.|"Verify"/)
  await page.locator('#chat-review-queue').waitFor({state:'hidden'})
})

test('the composer reopens an unsent whole-document suggestion without a text anchor',async t=>{
  const {page,store}=await workspace(t,false)
  store('create_document',{title:'Delivery',markdown:'First draft.',op:'whole-document'})
  await page.getByRole('heading',{name:'Delivery',exact:true}).waitFor()
  await page.locator('#body').getByText('First draft.',{exact:true}).click()
  await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Suggest edit'}).click()
  const editor=page.getByRole('textbox',{name:'Edit Markdown',exact:true})
  await editor.fill('Updated first draft.')
  await page.locator('#selection-review').getByRole('button',{name:'Save suggestion'}).click()
  const draft=page.getByRole('button',{name:/^Edit unsent suggestion: Suggestion \d+ · Document body$/})
  await draft.click()
  assert.equal(await editor.inputValue(),'Updated first draft.')
  await editor.fill('Second update.')
  await page.getByRole('button',{name:'Save changes',exact:true}).click()
  await page.locator('#body').getByText('Second update.',{exact:true}).waitFor()
  assert.equal(await draft.count(),1)
})

test('the @ picker mentions unsent and shared comments at the cursor',async t=>{
  const {page,store,state}=await workspace(t,false)
  const body='## Intake limits\n\nValidate every upload.\n\n## Retry policy\n\nRetry transient failures.'
  store('create_document',{title:'Delivery',markdown:body,op:'mention-fixture'})
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const picker=page.getByRole('listbox',{name:'Document comments'})
  const send=page.getByRole('button',{name:'Send message'})
  const refs=page.getByRole('list',{name:'Document references'})
  const comment=async (heading,note)=>{
    await page.getByRole('heading',{name:heading,exact:true}).click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Comment',exact:true}).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill(note)
    await page.getByRole('button',{name:'Save comment',exact:true}).click()
  }
  const startTurn=async index=>(await state.accept(index,{remote:'comment-thread'})).prompt
  await comment('Intake limits','Clarify the maximum file size.')
  await send.click()
  const first=await startTurn(0)
  await page.locator('.user').first().waitFor({state:'attached'})
  const sharedId=first.match(/Comment ID: ([^\n]+)/)[1]
  state.complete(0)
  await page.locator('#stop').waitFor({state:'hidden'})

  await comment('Retry policy','Explain which failures we retry.')
  await prompt.fill('Send to ops@example.com')
  await picker.waitFor({state:'hidden'})
  await prompt.fill('Compare  against the default.')
  await prompt.evaluate(el=>el.setSelectionRange(8,8))
  await page.keyboard.insertText('@')
  await picker.getByRole('option',{name:/Clarify the maximum file size.*Shared/}).waitFor()
  const unsent=picker.getByRole('option',{name:/Explain which failures we retry.*Unsent/})
  await unsent.waitFor()
  await prompt.press('ArrowDown')
  assert.equal(await unsent.getAttribute('aria-selected'),'true')
  await prompt.press('Enter')
  await picker.waitFor({state:'hidden'})
  assert.equal(await prompt.inputValue(),'Compare [@1] against the default.')
  assert.equal(await page.locator('.user').count(),1)

  await prompt.press('End')
  await page.keyboard.insertText(' Then compare , too.')
  await prompt.evaluate(el=>{
    const cursor=el.value.indexOf(', too.')
    el.setSelectionRange(cursor,cursor)
  })
  await page.keyboard.insertText('@intake lim')
  const shared=picker.getByRole('option',{name:/Clarify the maximum file size.*Shared/})
  await shared.waitFor()
  assert.equal(await picker.getByRole('option').count(),1)
  await shared.click()
  assert.equal(await prompt.inputValue(),'Compare [@1] against the default. Then compare [@2], too.')
  assert.equal(await prompt.evaluate(el=>el.selectionStart===el.value.indexOf(', too.')),true)
  assert.equal(await refs.getByRole('listitem').count(),2)
  assert.deepEqual(await page.locator('.composer-message mark').allTextContents(),['[@1]','[@2]'])

  await prompt.press('End')
  await page.keyboard.insertText(' Also see @maximum')
  await shared.waitFor()
  await prompt.press('Enter')
  assert.ok((await prompt.inputValue()).endsWith(' Also see [@2] '))
  assert.equal(await refs.getByRole('listitem').count(),2)

  await prompt.press('End')
  await page.keyboard.insertText(' @')
  await picker.getByRole('option').first().waitFor()
  await prompt.press('Escape')
  await picker.waitFor({state:'hidden'})
  assert.ok((await prompt.inputValue()).endsWith(' @'))
  await prompt.press('Backspace')
  await send.click()
  const outgoing=await startTurn(1)
  await page.locator('.user').nth(1).waitFor({state:'attached'})
  assert.match(outgoing,/^Compare \[@1\] against the default\. Then compare \[@2\], too\./)
  assert.match(outgoing,/\[@1\] Comment on Document[^\n]*\n> Retry policy\n\nExplain which failures we retry\./)
  assert.match(outgoing,new RegExp('\\[@2\\] Comment on Document[^\\n]*Comment ID: '+sharedId))
  assert.equal((outgoing.match(/Comment ID:/g) || []).length,2)
})

test('a diagram edge can be added to the chat composer from its toolbar',{timeout:10000},async t=>{
  const {page,state}=await workspace(t)
  await page.setViewportSize({width:760,height:800})
  await page.getByRole('button',{name:'Email events',exact:true}).click()
  await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Suggest edit'}).click()
  assert.equal(await page.getByRole('textbox',{name:'Edit label'}).inputValue(),'Email events')
  await page.getByRole('textbox',{name:'Edit label'}).fill('Email queued')
  await page.locator('#selection-review').getByRole('button',{name:'Save suggestion'}).click()
  await page.getByText('Suggestion ready for review.',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Email queued',exact:true}).click()
  await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Add to chat'}).click()
  const references=page.getByRole('list',{name:'Document references'})
  await references.getByText('Email queued',{exact:true}).waitFor()
  await page.getByText('Unsent · 1 suggestion',{exact:true}).waitFor()
  assert.equal(await page.locator('.document').isVisible(),true)
  assert.equal(await page.locator('#prompt:focus').count(),1)
  await page.keyboard.type('Rename this edge.')
  await page.getByRole('button',{name:'Send message'}).click()
  const {prompt:sent}=await state.accept(0,{remote:'thread'})
  await references.waitFor({state:'hidden'})
  assert.match(sent,
    /\[@2\] Rename this edge\.[\s\S]*\[@1\] Suggestion for Event delivery diagram \(suggestion \d+, base version 2\)[\s\S]*email_path → Email queued[\s\S]*\[@2\] Reference to Event delivery diagram \(email_path, version 2,[^\n]+\)\n> Email queued/)
})

test('removing the first reference renumbers the draft and the matching document highlights', async t=>{
  const {page,store}=await workspace(t,false)
  store('create_document',{title:'Delivery',markdown:'## Intake\n\nValidate invoices.\n\n## Extraction\n\nRead invoice text.',op:'delivery'})
  const actions=page.getByRole('group',{name:'Document review actions'})
  const marks=page.locator('.document-reference-badge')
  for (const heading of ['Intake','Extraction']) {
    await page.getByRole('heading',{name:heading,exact:true}).click()
    await actions.getByRole('button',{name:'Add to chat',exact:true}).click()
  }
  await marks.filter({hasText:/^2$/}).waitFor()
  assert.deepEqual(await marks.allTextContents(),['1','2'])
  await page.getByRole('button',{name:'Remove reference to Intake'}).click()
  await page.waitForFunction(()=>document.querySelector('.document-reference-badge')?.textContent==='1' &&
    document.querySelectorAll('.document-reference-badge').length===1)
  assert.equal((await page.locator('#prompt').inputValue()).trim(),'[@1]')
  await page.getByRole('button',{name:'Find [@1] in document',exact:true}).click()
  await page.reload()
  await page.waitForFunction(()=>{
    const badges=document.querySelectorAll('.document-reference-badge')
    const heading=[...document.querySelectorAll('#body h2')].find(item=>item.textContent==='Extraction')
    const title=heading?.getBoundingClientRect()
    const highlight=document.querySelector('.document-reference-highlight')?.getBoundingClientRect()
    return badges.length===1 && badges[0].textContent==='1' &&
      title?.width>0 && highlight?.width>0 && highlight.height>0 &&
      Math.abs(highlight.y-title.y)<14 &&
      highlight.right>title.left && highlight.left<title.right
  })
})

test('one changes queue collects agent edits and commits only accepted hunks',async t=>{
  const {page,store}=await workspace(t,false)
  const before='## Intake\n\nValidate invoices.\n\n## Extraction\n\nRead invoice text.'
  store('create_document',{title:'Delivery',markdown:before,op:'delivery'})
  const tab=page.getByRole('button',{name:'Document',exact:true})
  await page.getByRole('heading',{name:'Extraction',exact:true}).waitFor()
  await page.getByRole('button',{name:'Close document',exact:true}).click()
  store('suggest',{base:1,op:'body-changes',author:'codex',edits:[
    {target:'body',value:before.replace('Validate invoices.','Validate each image.').replace('Read invoice text.','Run OCR.')}
  ]})
  await tab.getByText('Changes',{exact:true}).waitFor()
  await page.reload()
  await tab.getByText('Changes',{exact:true}).waitFor()
  await tab.click()
  const queue=page.getByRole('region',{name:'Review changes'})
  const cards=queue.locator('.change-card')
  await cards.filter({hasText:'Validate each image.'}).getByRole('button',{name:'Accept',exact:true}).click()
  const positions=await cards.evaluateAll(elements=>elements.map(element=>element.getBoundingClientRect().toJSON()))
  assert.ok(positions[0].bottom<=positions[1].top)
  assert.equal(store('snapshot').version,1)
  store('suggest',{base:1,op:'title-change',author:'claude',edits:[{target:'title',value:'Invoice delivery'}]})
  await cards.filter({hasText:'Invoice delivery'}).waitFor()
  assert.equal(await tab.getByText('Changes',{exact:true}).count(),1)
  assert.equal(await queue.getByRole('button',{name:'Accepted',exact:true}).count(),1)
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.locator('#document-update-status').getByText('Version 2 saved.',{exact:true}).waitFor()
  await queue.waitFor({state:'hidden'})
  await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  assert.equal(await page.locator('#doc-title').evaluate(el=>el===document.activeElement),true)
  await page.locator('#body').getByText('Validate each image.',{exact:true}).waitFor()
  assert.equal(await page.locator('#body').getByText('Run OCR.',{exact:true}).count(),0)
  await page.getByRole('button',{name:'Changes',exact:true}).click()
  await cards.filter({hasText:'Run OCR.'}).waitFor()
  assert.equal(await cards.filter({hasText:'Validate each image.'}).count(),0)
  assert.equal(store('snapshot').fields.body,before.replace('Validate invoices.','Validate each image.'))
  assert.equal(store('snapshot').fields.title,'Delivery')
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  assert.equal(await queue.getByRole('button',{name:'Accepted',exact:true}).count(),2)
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.locator('#document-update-status').getByText('Version 3 saved.',{exact:true}).waitFor()
  await queue.waitFor({state:'hidden'})
  await page.locator('#version').getByText('Version 3',{exact:true}).waitFor()
  await page.locator('#body').getByText('Run OCR.',{exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'Changes',exact:true}).count(),0)
  assert.deepEqual(store('list_versions'),[3,2,1])
})

test('changes render Markdown with table and code context and let reviewers inspect the source',async t=>{
  const {page,store}=await workspace(t,false)
  const before=[
    '## Delivery contract', '', '| Parameter | Required |', '| --- | --- |',
    '| Retry key | No |', '', '- Record **failures**.', '', '### Example', '',
    '```json', '{', '  "attempts": 1', '}', '```', '',
  ].join('\n')
  store('create_document',{title:'Delivery',markdown:before,op:'markdown-diff'})
  const after=before.replace('| No |','| Yes |').replace('**failures**','**each attempt**').replace(': 1',': 3')
  store('suggest',{base:1,author:'codex',op:'markdown-change',edits:[{target:'body',value:after}]})
  await page.getByRole('button',{name:'Changes',exact:true}).click()
  const queue=page.getByRole('region',{name:'Review changes'})
  const table=queue.locator('.added table')
  await table.getByRole('columnheader',{name:'Parameter',exact:true}).waitFor()
  await table.locator('.change-markdown-row').getByRole('cell',{name:'Yes',exact:true}).waitFor()
  await queue.locator('.added li strong').getByText('each attempt',{exact:true}).waitFor()
  const code=queue.locator('.added pre code.language-json')
  await code.waitFor()
  assert.match(await code.textContent(),/\{\s*"attempts": 3\s*\}/)
  const source=queue.getByRole('button',{name:'Markdown source',exact:true})
  await source.click()
  await queue.getByText('| Retry key | Yes |',{exact:true}).waitFor()
  await queue.getByText('- Record **each attempt**.',{exact:true}).waitFor()
  assert.equal(await table.count(),0)
  await source.click()
  await table.waitFor()
  const tableChange=queue.getByRole('article').filter({has:page.locator('.added table')})
  await tableChange.getByRole('button',{name:'Accept',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  assert.equal(store('snapshot').fields.body,before.replace('| No |','| Yes |'))
})

test('reviewing stale edits distinguishes existing text from an explicit replacement',async t=>{
  const {page,store}=await workspace(t,false)
  const body='Old intro\n\nOld delivery\n\nOld footer\n\nEnd\n'
  store('create_document',{title:'Delivery',markdown:body,op:'create'})
  const older=store('suggest',{author:'codex',base:1,op:'older',edits:[
    {target:'body',value:'New intro\n\nProposed delivery\n\nOld footer\n\nEnd\n'}
  ]})
  store('suggest',{author:'claude',base:1,op:'footer',edits:[
    {target:'body',value:body.replace('Old footer','New footer')}
  ]})
  const newer=store('suggest',{base:1,op:'newer',edits:[
    {target:'body',value:'New intro\n\nCurrent delivery\n\nOld footer\n\nEnd\n'}
  ]})
  store('apply',{head:1,ids:[newer.proposal_id]})

  const tab=page.getByRole('button',{name:'Document',exact:true})
  await tab.getByText('Changes',{exact:true}).waitFor()
  await tab.click()
  const queue=page.getByRole('region',{name:'Review changes'})
  const replacement=queue.getByRole('article').filter({hasText:'Proposed delivery'})
  const accept=()=>replacement.getByRole('button',{name:'Use proposed change',exact:true})
  await queue.getByText('Already in document',{exact:true}).waitFor()
  await replacement.getByText('Current version',{exact:true}).waitFor()
  await replacement.getByText('Current delivery',{exact:false}).waitFor()
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  assert.equal(await queue.getByRole('button',{name:'Accepted',exact:true}).count(),1)
  await accept().click()
  await replacement.getByRole('button',{name:'Accepted',exact:true}).waitFor()
  assert.equal(store('snapshot').version,2)
  await queue.getByRole('button',{name:'Clear clean edits',exact:true}).click()
  assert.equal(await queue.getByRole('button',{name:'Accepted',exact:true}).count(),1)
  await page.reload()
  const changes=tab.getByText('Changes',{exact:true})
  await changes.waitFor()
  if (await queue.isHidden()) await tab.click()
  await replacement.getByRole('button',{name:'Accepted',exact:true}).waitFor()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.locator('#document-update-status').getByText('Version 3 saved.',{exact:true}).waitFor()
  await queue.waitFor({state:'hidden'})
  await page.locator('#body').getByText(/Proposed delivery/).waitFor()
  assert.equal(store('snapshot').fields.body,'New intro\n\nProposed delivery\n\nOld footer\n\nEnd\n')
  assert.equal(store('snapshot').pending.some(item=>item.id===older.proposal_id),false)
  await page.getByRole('button',{name:'Changes',exact:true}).click()
  await queue.getByRole('article').filter({hasText:'New footer'}).getByRole('button',{name:'Accept',exact:true}).waitFor()
})

test('shared comment follow-ups queue in chat, survive reload and publish on Send',{timeout:60000},async t=>{
  const {page,state,store}=await workspace(t,false,{viewport:{width:1440,height:900}})
  const docSection='## Delivery contract\n\nSend a retry key with each request.'
  const filler=Array.from({length:18},(_,index)=>
    '## Delivery stage '+(index+1)+'\n\nRecord the delivery result, keep its identifier, and hand it to the next stage.')
  const body=[...filler.slice(0,4),docSection,'## Retention\n\nStore the delivery outcome.',...filler.slice(4)].join('\n\n')
  store('create_document',{title:'Delivery guide',markdown:body,op:'follow-up-document'})
  const rootComment='Which header carries the retry key?', siblingComment='How long are delivery outcomes kept?'
  const button=name=>page.getByRole('button',{name,exact:true})
  const addComment=async(heading,comment)=>{
    await page.getByRole('heading',{name:heading,exact:true}).click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Comment',exact:true}).click()
    await page.locator('.composer').getByRole('textbox',{name:'Comment for the agent'}).fill(comment)
    await button('Save comment').click()
  }
  await addComment('Delivery contract',rootComment)
  await addComment('Retention',siblingComment)
  await button('Send message').click()
  const {sessionId,userItem}=await state.accept(0)
  state.complete(0)
  await page.locator('#stop').waitFor({state:'hidden'})

  const recordAccepted=item=>{
    for (const reference of item.references) store('record_comment',{sessionId,turnId:item.id,reference})
  }
  recordAccepted(userItem)
  const id=userItem.references.find(reference=>reference.comment===rootComment).id
  const docId=store('snapshot').doc_id
  const oldReply='Use the Retry-Key header.'
  store('post_comment_reply',{docId,commentId:id,operationId:'legacy-reply',reply:oldReply})
  const humanReplies=()=>store('snapshot').addressed_comments.filter(entry=>entry.author_kind==='human')
  state.postCommentReply=()=>{assert.fail('Save reply must only update the chat draft')}
  await state.emitArtifact()

  const card=(surface,comment)=>surface.locator('.comment-card').filter({hasText:comment})
  const feedback=page.locator('.composer')
  const input=feedback.getByRole('textbox',{name:'Reply to comment',exact:true})
  const saveReply=feedback.getByRole('button',{name:'Save reply',exact:true})
  const action=(thread,name)=>thread.getByRole('button',{name,exact:true})
  const peek=page.getByRole('dialog',{name:'Comment thread'})
  const sidebar=page.getByRole('region',{name:'Comments'})
  const inline=card(peek,rootComment), root=card(sidebar,rootComment), sibling=card(sidebar,siblingComment)
  const editReply=text=>button('Edit unsent reply: '+text)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const marker=()=>button('Read comment on Delivery contract')
  const screenshots=process.env.COMMENT_FOLLOW_UP_SCREENSHOT_DIR
  if (screenshots) await mkdir(screenshots,{recursive:true})
  const capture=async name=>{if (screenshots) await page.screenshot({path:join(screenshots,name+'.png'),animations:'disabled'})}

  const instruction='Fold this feedback into the guide.'
  const note='Clarify when to purge the stored result.'
  await prompt.fill(instruction)
  await addComment('Retention',note)
  await page.getByRole('heading',{name:'Delivery contract',exact:true}).scrollIntoViewIfNeeded()
  await marker().click()
  await action(inline,'Reply').press('Enter')
  assert.equal(await input.evaluate(el=>el===document.activeElement),true)
  assert.equal(await inline.getByRole('textbox').count(),0)
  assert.equal(await prompt.isVisible(),false)
  assert.equal(await saveReply.isDisabled(),true)
  await input.fill('    ')
  assert.equal(await saveReply.isDisabled(),true)
  const tooLong='é'.repeat(2001)
  await input.fill(tooLong)
  await saveReply.click()
  await feedback.getByRole('status').getByText(/Shorten it and try again/).waitFor()
  assert.equal(await input.inputValue(),tooLong)
  assert.equal(state.submissions.length,1)
  assert.equal(humanReplies().length,1)

  const first='Does the key need to be unique for a day?'
  await input.fill(first)
  await input.evaluate(el=>el.setSelectionRange(9,16))
  await capture('00-active-reply-desktop')
  const scroll=page.locator('.document .scroll')
  const before=await scroll.evaluate(el=>el.scrollTop)
  await button('All comments').click()
  const caret=()=>input.evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd])
  assert.deepEqual(await caret(),[true,9,16])
  // Return to the same visible passage and save with the same composer.
  await button('View document').click()
  assert.equal(await scroll.evaluate(el=>el.scrollTop),before)
  await marker().click()
  assert.equal(await input.inputValue(),first)
  await input.press('Enter')
  await input.waitFor({state:'hidden'})
  await editReply(first).waitFor()
  assert.equal(await prompt.evaluate(el=>el===document.activeElement),true)
  assert.equal(await prompt.inputValue(),instruction)
  assert.equal(await marker().count(),1)
  assert.equal(await page.locator('.document-feedback-badge').count(),1)
  assert.equal(await inline.locator('.comment-reply').count(),1)
  assert.equal(await page.getByText('Reply posted.',{exact:true}).count(),0)
  await capture('01-inline-saved-desktop')

  // Preserve the current caret and reply editor when an agent reply arrives on another thread.
  await button('Comments').click()
  await action(sibling,'Reply').click()
  await input.fill('Can the retention policy be made explicit?')
  await input.evaluate(el=>el.setSelectionRange(4,11))
  const inputNode=await input.elementHandle()
  const revision=store('suggest',{base:1,op:'follow-up-proposal',author:'codex',
    edits:[{target:'body',value:body+'\n\nKeep the key for at least 24 hours.'}],
    comment_replies:[{comment_id:id,reply:'The uniqueness window is 24 hours.'}]})
  store('apply',{head:1,ids:[revision.proposal_id]})
  await root.getByText('The uniqueness window is 24 hours.',{exact:true}).waitFor()
  assert.equal(await input.evaluate((el,previous)=>el===previous,inputNode),true)
  assert.deepEqual(await caret(),[true,4,11])

  const second='What happens after the uniqueness window expires?'
  const discard='Remove this draft.'
  for (const text of [second,discard]) {
    await action(root,'Reply').click()
    await input.fill(text)
    await saveReply.click()
    await editReply(text).waitFor()
  }
  const edited='Does the key need to be unique for 24 hours?'
  const firstId=state.drafts.get(sessionId).references.find(item=>item.comment===first).id
  await editReply(first).click()
  const editor=page.getByRole('textbox',{name:'Edit unsent reply',exact:true})
  await editor.fill(edited)
  await button('Save changes').click()
  await editReply(edited).waitFor()
  await action(sibling,'Reply').click()
  assert.equal(await input.inputValue(),'Can the retention policy be made explicit?')
  assert.deepEqual(await caret(),[true,4,11])
  await input.press('Escape')
  await button('Remove reference to '+discard).click()
  await editReply(discard).waitFor({state:'hidden'})
  assert.equal(state.drafts.get(sessionId).references.find(item=>item.comment===edited).id,firstId)
  assert.equal(state.submissions.length,1)
  assert.equal(humanReplies().length,1)

  await button('Version history').click()
  await page.locator('#history-versions').getByRole('button',{name:/Version 1/}).click()
  await button('Comments').click()
  await root.getByText(oldReply,{exact:true}).waitFor()
  assert.equal(await root.locator('.comment-reply').count(),1)
  assert.equal(await action(root,'Reply').count(),0)
  await page.locator('#history-banner').getByRole('button',{name:'Back to latest',exact:true}).click()

  const removed=store('suggest',{base:2,op:'follow-up-removed',author:'codex',
    edits:[{target:'body',value:body.replace(docSection+'\n\n','')}]})
  store('apply',{head:2,ids:[removed.proposal_id]})
  await page.locator('#version').getByText('Version 3',{exact:true}).waitFor()
  await page.setViewportSize({width:390,height:844})
  await page.reload()
  await page.locator('.document-button').waitFor({state:'attached'})
  if (!await prompt.isVisible() && await page.locator('#document-chat').isVisible()) await page.locator('#document-chat').click()
  await editReply(edited).waitFor()
  await editReply(second).waitFor()
  await button('Edit unsent comment: '+note).waitFor()
  assert.equal(await prompt.inputValue(),instruction)
  await editReply(edited).locator('..').getByRole('button',{name:/Find .* in document/}).click()
  await root.getByText('Original text changed',{exact:true}).waitFor()
  assert.equal(await action(root,'Show in document').count(),0)
  assert.equal(await root.locator('.comment-reply').count(),2)
  const detached='Please keep this discussion attached to the delivery guide.'
  await action(root,'Reply').click()
  await input.fill(detached)
  await capture('02-detached-editor-narrow')

  state.failWrite='save_session_draft'
  await saveReply.click()
  await input.waitFor({state:'hidden'})
  await editReply(detached).waitFor()
  assert.equal(await editReply(detached).evaluate(chip=>{
    const list=chip.closest('#chat-references').getBoundingClientRect()
    const bounds=chip.getBoundingClientRect()
    return bounds.top>=list.top && bounds.bottom<=list.bottom
  }),true)
  await page.getByText(/Draft could not be saved. Edit or send again to retry/).waitFor()
  assert.equal(state.submissions.length,1)
  assert.equal(humanReplies().length,1)
  state.failWrite=null
  await editReply(detached).click()
  await editor.waitFor()
  assert.equal(await editor.inputValue(),detached)
  await button('Save changes').click()
  await page.getByText(/Draft could not be saved/).waitFor({state:'hidden'})
  assert.equal(state.submissions.length,1)
  await capture('03-detached-saved-narrow')
  await button('Send message').click()
  const sent=await state.accept(1)
  recordAccepted(sent.userItem)
  await state.emitArtifact()
  state.complete(1,[{id:'response',kind:'assistant',text:'I reviewed the additional feedback.'}])
  await showTranscript(page)
  await page.getByText('I reviewed the additional feedback.',{exact:true}).waitFor()
  const replies=sent.userItem.references.filter(item=>item.replyToCommentId)
  assert.equal(sent.userItem.displayText,instruction)
  assert.deepEqual(replies.map(item=>[item.docId,item.replyToCommentId,item.comment]),[
    [docId,id,edited],[docId,id,second],[docId,id,detached],
  ])
  assert.equal(new Set([id,...replies.map(item=>item.id)]).size,4)
  assert.deepEqual([...sent.prompt.matchAll(/Follow-up on .* · Comment ID: ([\w-]+)/g)].map(match=>match[1]),[id,id,id])
  for (const text of [note,edited,second,detached]) assert.ok(sent.prompt.includes(text))
  assert.ok(!sent.prompt.includes(discard))

  // Reuse the sent follow-up as context. The draft chip inserts its token and retains the thread ID.
  const sentRefs=page.locator('[data-chat-item="'+sent.userItem.id+'"] .sent-references')
  if (!await sentRefs.evaluate(node=>node.open)) await sentRefs.locator('summary').click()
  await sentRefs.getByRole('button',{name:'Insert [@'+replies[0].number+'] into your draft',exact:true}).click()
  await button('Send message').click()
  const reused=await state.accept(2)
  assert.deepEqual(reused.userItem.references.map(item=>[item.id,item.replyToCommentId,item.reused]),[[firstId,id,true]])
  recordAccepted(reused.userItem)
  assert.match(reused.prompt,new RegExp('Comment ID: '+id))
  state.complete(2)
  await page.locator('#stop').waitFor({state:'hidden'})

  const closeChat=page.locator('#close-folio-chat')
  if (await closeChat.isVisible()) await closeChat.click()
  if (!await page.locator('.document').isVisible()) await page.locator('.document-button').click()
  if (!await sidebar.isVisible()) await button('Comments').click()
  for (const text of [oldReply,edited,second,detached]) {
    const row=root.locator('.comment-reply-human').getByText(text,{exact:true})
    await row.waitFor()
    assert.equal(await row.count(),1)
  }
  assert.equal(await sidebar.locator('.comment-card').count(),3)
  await action(root,'Resolve').click()
  const archive=sidebar.locator('details')
  await archive.locator('summary').waitFor()
  if (!await archive.evaluate(el=>el.open)) await archive.locator('summary').click()
  const resolved=card(archive,rootComment)
  await resolved.getByText('Resolved in Version 3',{exact:true}).waitFor()
  assert.equal(await action(resolved,'Reply').count(),0)
  assert.equal(store('snapshot').version,3)
  const later=store('suggest',{base:3,op:'follow-up-reopen-version',author:'codex',
    edits:[{target:'body',value:body.replace(docSection+'\n\n','')+'\n\nReview this guide quarterly.'}]})
  store('apply',{head:3,ids:[later.proposal_id]})
  await page.locator('#version').getByText('Version 4',{exact:true}).waitFor({state:'attached'})
  await action(resolved,'Reopen').click()
  await sidebar.getByText('Comment reopened.',{exact:true}).waitFor()
  await action(card(sidebar.locator('section.comment-group'),rootComment),'Reply').waitFor()
  assert.ok(humanReplies().every(entry=>entry.comment_id===id))
  assert.equal(humanReplies().length,4)

  await button('View document').click()
  await button('Version history').click()
  await page.locator('#history-versions').getByRole('button',{name:/Version 3/}).click()
  await button('Comments').click()
  if (!await archive.evaluate(el=>el.open)) await archive.locator('summary').click()
  await resolved.getByText('Resolved in Version 3',{exact:true}).waitFor()
  assert.equal(await action(resolved,'Reply').count(),0)
})

test('comments leave the document on resolution and remain in the collapsed archive',async t=>{
  const {page,store,state}=await workspace(t,false)
  const body='## Delivery contract\n\nSend a retry key.\n\n## Older policy\n\nRecord delivery outcomes.\n\n## Logs\n\nKeep delivery history.'
  store('create_document',{title:'Delivery',markdown:body,op:'comment-fixture'})
  const comments=[['Delivery contract','Specify the retry header.'],['Older policy','Clarify the retry policy.'],['Logs','Confirm log retention.']]
  for (const [heading,comment] of comments) {
    await page.getByRole('heading',{name:heading,exact:true}).click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Comment',exact:true}).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill(comment)
    await page.locator('.composer').getByRole('button',{name:'Save comment'}).click()
  }
  await page.getByRole('button',{name:'Send message'}).click()
  const {prompt:sent}=await state.accept(0,{remote:'thread'})
  await page.locator('.user').waitFor({state:'attached'})
  const ids=[...(sent).matchAll(/Comment ID: ([a-f0-9-]{36})/g)].map(match=>match[1])
  assert.equal(ids.length,3)
  state.complete(0)
  await page.locator('#stop').waitFor({state:'hidden'})
  const panel=page.getByRole('region',{name:'Comments'})
  const toolbar=page.getByRole('button',{name:'Comments',exact:true})
  const resolved=panel.locator('details')
  const summary=resolved.locator('summary')
  async function updateWithConcurrentPush(button) {
    const started=Promise.withResolvers()
    const released=Promise.withResolvers()
    state.beforeArtifactSnapshot=()=>{
      state.beforeArtifactSnapshot=null
      started.resolve()
      return released.promise
    }
    try {
      await button.press('Enter')
      await started.promise
      await state.emitArtifact()
    } finally {
      released.resolve()
    }
  }
  await toolbar.click()
  await updateWithConcurrentPush(panel.locator('.comment-card').filter({hasText:'Confirm log retention.'}).getByRole('button',{name:'Resolve',exact:true}))
  await panel.getByText('Comment resolved.',{exact:true}).waitFor()
  assert.equal(await resolved.getAttribute('open'),null)
  assert.equal(await resolved.getByText('Confirm log retention.',{exact:true}).isVisible(),false)
  assert.equal(await summary.evaluate(el=>el===document.activeElement),true)
  assert.equal(store('snapshot').version,1)
  await summary.press('Enter')
  await resolved.getByText('Confirm log retention.',{exact:true}).waitFor()
  await panel.getByRole('button',{name:'View document',exact:true}).click()
  await page.waitForFunction(()=>[...document.querySelectorAll('.document-reference-badge')].map(el=>el.textContent).join(',')==='1,2')
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
  const after=body.replace('Send a retry key.','Send an Idempotency-Key header.').replace('Older policy','Retry policy')
  const args={base:1,op:'comment-replies',author:'codex',edits:[{target:'body',value:after}],comment_replies:[
    {comment_id:ids[0],reply:'Named the required request header.'},
    {comment_id:ids[1],reply:'Renamed the heading to Retry policy.'},
  ]}
  assert.deepEqual(store('suggest',args),store('suggest',args))
  const changes=page.getByRole('button',{name:'Changes',exact:true})
  await changes.click()
  const queue=page.getByRole('region',{name:'Review changes'})
  await queue.getByRole('article').filter({hasText:'Idempotency-Key'}).getByRole('button',{name:'Accept',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  assert.deepEqual(store('snapshot').addressed_comments.map(({comment_id})=>comment_id),[ids[2]])
  await page.waitForFunction(()=>document.querySelectorAll('.document-reference-badge').length===2)
  await changes.click()
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 3 saved.',{exact:true}).waitFor()
  const marker=page.getByRole('button',{name:'Read addressed comment on Delivery contract',exact:true})
  await marker.waitFor()
  assert.equal(await page.locator('.document-reference-badge').count(),0)
  const peek=page.getByRole('dialog',{name:'Comment thread',exact:true})
  const scroll=page.locator('.document .scroll')
  await marker.scrollIntoViewIfNeeded()
  const beforePeek=await scroll.evaluate(el=>el.scrollTop)
  await marker.press('Enter')
  await peek.getByText('Specify the retry header.',{exact:true}).waitFor()
  await peek.getByText('Named the required request header.',{exact:true}).waitFor()
  assert.equal(await panel.isVisible(),false)
  assert.equal(await peek.getByText('Renamed the heading to Retry policy.',{exact:true}).count(),0)
  assert.equal(await page.locator('#body').getByRole('heading',{name:'Delivery contract'}).isVisible(),true)
  assert.equal(await scroll.evaluate(el=>el.scrollTop),beforePeek)
  await page.keyboard.press('Escape')
  await peek.waitFor({state:'hidden'})
  assert.equal(await marker.evaluate(el=>el===document.activeElement),true)

  const viewport=page.viewportSize()
  await page.setViewportSize({width:420,height:800})
  await marker.click()
  await peek.waitFor()
  const bounds=await peek.boundingBox()
  assert.ok(bounds.x>=0 && bounds.x+bounds.width<=420)
  await peek.getByRole('button',{name:'Close comment preview',exact:true}).click()
  await peek.waitFor({state:'hidden'})
  await page.setViewportSize(viewport)
  await marker.click()
  await peek.getByRole('button',{name:'All comments',exact:true}).click()
  await panel.getByText('Named the required request header.',{exact:true}).waitFor()
  await panel.getByText('Renamed the heading to Retry policy.',{exact:true}).waitFor()
  await panel.getByText('Original text changed',{exact:true}).waitFor()
  assert.equal(await panel.getByRole('button',{name:'Show in document',exact:true}).count(),2)
  await panel.locator('.comment-card').filter({hasText:'Specify the retry header.'}).getByRole('button',{name:'Resolve',exact:true}).click()
  await panel.getByText('Resolved in Version 3',{exact:true}).waitFor()
  await panel.getByRole('button',{name:'View document',exact:true}).click()
  await marker.waitFor({state:'detached'})
  assert.equal(store('snapshot').version,3)
  assert.equal(store('snapshot').fields.body,after)
  await page.reload()
  await toolbar.click()
  await summary.waitFor()
  assert.match(await summary.textContent(),/^Resolved/)
  assert.equal(await resolved.getAttribute('open'),null)
  await summary.click()
  assert.equal(await resolved.getByText('Codex · Version 3',{exact:true}).count(),1)
  const open=panel.locator('section.comment-group')
  assert.equal(await open.getByText('Codex · Version 3',{exact:true}).count(),1)
  assert.equal(await open.getByRole('button',{name:'Resolve',exact:true}).count(),1)
  assert.equal(await resolved.getByRole('button',{name:'Resolve',exact:true}).count(),0)

  const originalLogComment=resolved.locator('.comment-card').filter({hasText:'Confirm log retention.'})
  await updateWithConcurrentPush(originalLogComment.getByRole('button',{name:'Reopen',exact:true}))
  const openLogComment=open.locator('.comment-card').filter({hasText:'Confirm log retention.'})
  await openLogComment.getByText('Confirm log retention.',{exact:true}).waitFor()
  assert.equal(await openLogComment.evaluate(el=>el===document.activeElement),true)
  await openLogComment.getByRole('button',{name:'Show in document',exact:true}).click()
  await page.locator('#document-update-status').getByText('Comment reopened.',{exact:true}).waitFor()
  const logMarker=page.getByRole('button',{name:'Read comment on Logs',exact:true})
  await logMarker.click()
  await peek.getByText('Confirm log retention.',{exact:true}).waitFor()
  await peek.getByRole('button',{name:'All comments',exact:true}).click()

  const movedComment=open.locator('.comment-card').filter({hasText:'Clarify the retry policy.'})
  await movedComment.getByRole('button',{name:'Resolve',exact:true}).click()
  await resolved.locator('.comment-card').filter({hasText:'Clarify the retry policy.'})
    .getByRole('button',{name:'Reopen',exact:true}).click()
  await movedComment.getByText('Original text changed',{exact:true}).waitFor()
  assert.equal(await movedComment.getByRole('button',{name:'Show in document',exact:true}).count(),0)
  assert.equal(store('snapshot').version,3)
})

test('resolving a comment in an inline group leaves the other comment open',async t=>{
  const {page,store,state}=await workspace(t,false)
  const body='## Delivery contract\n\nSend a retry key with every delivery.'
  store('create_document',{title:'Webhook delivery',markdown:body,op:'shared-comment-anchor'})
  const heading=page.getByRole('heading',{name:'Delivery contract',exact:true})
  const actions=page.getByRole('group',{name:'Document review actions'})
  const editor=page.locator('#document-feedback')
  const ids=[]
  for (const comment of ['Which header carries the retry key?','How long does the server keep the key?']) {
    await heading.click()
    await actions.getByRole('button',{name:'Comment',exact:true}).click()
    await editor.getByRole('textbox').fill(comment)
    await editor.getByRole('button',{name:'Save comment',exact:true}).click()
    await page.getByRole('button',{name:'Send message',exact:true}).click()
    const index=ids.length
    const {prompt}=await state.accept(index,{remote:'thread'})
    ids.push(prompt.match(/Comment ID: ([a-f0-9-]{36})/)[1])
    state.complete(index)
    await page.locator('#stop').waitFor({state:'hidden'})
  }
  const replies=['Use the Idempotency-Key request header.','Keep the key for 24 hours after the first delivery attempt.']
  const revision=store('suggest',{base:1,op:'same-anchor-replies',author:'codex',
    edits:[{target:'body',value:body+'\n\nTreat retries as the same delivery.'}],
    comment_replies:ids.map((id,index)=>({comment_id:id,reply:replies[index]}))})
  store('apply',{head:1,ids:[revision.proposal_id]})
  const marker=page.getByRole('button',{name:'Read 2 addressed comments on Delivery contract',exact:true})
  const peek=page.getByRole('dialog',{name:'Comment thread',exact:true})
  const comments=page.getByRole('region',{name:'Comments'})
  await marker.click()
  for (const reply of replies) await peek.getByText(reply,{exact:true}).waitFor()
  await page.getByRole('heading',{name:'Webhook delivery',exact:true}).click()
  await peek.waitFor({state:'hidden'})

  await marker.click()
  const resolve=peek.locator('.comment-card').filter({hasText:'Which header carries the retry key?'})
    .getByRole('button',{name:'Resolve',exact:true})
  state.beforeResolve=()=>{throw new Error('Could not resolve the comment. Try again.')}
  await resolve.click()
  await peek.getByText('Could not resolve the comment. Try again.',{exact:true}).waitFor()
  assert.equal(await peek.getByRole('button',{name:'Resolve',exact:true}).count(),2)
  assert.equal(await resolve.evaluate(el=>el===document.activeElement),true)
  state.beforeResolve=undefined
  await resolve.press('Enter')
  await peek.getByText('Comment resolved.',{exact:true}).waitFor()
  await peek.getByText(replies[0],{exact:true}).waitFor({state:'detached'})
  await peek.getByText(replies[1],{exact:true}).waitFor()
  const lastMarker=page.getByRole('button',{name:'Read addressed comment on Delivery contract',exact:true})
  await lastMarker.waitFor()
  assert.equal(await lastMarker.getAttribute('aria-expanded'),'true')
  assert.equal(await heading.isVisible(),true)
  assert.equal(await comments.isVisible(),false)

  await peek.getByRole('button',{name:'Resolve',exact:true}).click()
  await peek.waitFor({state:'hidden'})
  await lastMarker.waitFor({state:'detached'})
  await page.locator('#document-update-status').getByText('Comment resolved.',{exact:true}).waitFor()
  const commentsButton=page.getByRole('button',{name:'Comments',exact:true})
  assert.equal(await commentsButton.evaluate(el=>el===document.activeElement),true)
  assert.equal(store('snapshot').version,2)
  assert.equal(store('snapshot').fields.body,body+'\n\nTreat retries as the same delivery.')
  await page.reload()
  await commentsButton.click()
  const archive=comments.locator('details')
  const summary=archive.locator('summary')
  assert.equal(await archive.getAttribute('open'),null)
  await summary.click()
  for (const reply of replies) await archive.getByText(reply,{exact:true}).waitFor()
  await archive.locator('.comment-card').filter({hasText:'Which header carries the retry key?'})
    .getByRole('button',{name:'Reopen',exact:true}).press('Enter')
  await comments.getByText('Comment reopened.',{exact:true}).waitFor()
  const reopened=comments.locator('section.comment-group .comment-card')
  await reopened.getByText(replies[0],{exact:true}).waitFor()
  assert.equal(await archive.locator('.comment-card').count(),1)
  await archive.getByText(replies[1],{exact:true}).waitFor()
  await page.reload()
  await lastMarker.click()
  await peek.getByText(replies[0],{exact:true}).waitFor()
  assert.equal(await peek.getByText(replies[1],{exact:true}).count(),0)
  await peek.getByRole('button',{name:'Resolve',exact:true}).click()
  await lastMarker.waitFor({state:'detached'})
  assert.equal(store('snapshot').version,2)
})

test('Document sources preview captured lines, check committed versions on demand, and preserve review',async t=>{
  const {page,store,state}=await workspace(t,false,{viewport:{width:1440,height:900},permissions:['clipboard-read','clipboard-write']})
  const screenshots=process.env.CITATION_CHECK_SCREENSHOT_DIR
  const button=name=>page.getByRole('button',{name,exact:true})
  const check=button('6 sources')
  const dialog=page.getByRole('dialog',{name:/Sources · Version/})
  const evidence=page.getByRole('dialog',{name:'Code evidence',exact:true})
  const status=dialog.getByRole('status')
  const original={startLine:14,endLine:15,text:'activeCount++;\nconst result = (async () => function_(...arguments_))();'}
  const citations=[
    {status:'changed',path:'index.js',original,current:{...original,text:original.text.replace('++',' += weight')},
      reason:'The code at the captured location differs.'},
    {status:'moved',path:'queue.js',original,current:{...original,startLine:30,endLine:31}},
    {status:'current',path:'index.d.ts',original,current:original},
    {status:'ambiguous',path:'benchmark.js',original,reason:'Multiple passages match the captured text.'},
    {status:'missing',path:'test/concurrency.js',original,reason:'The source file is missing from the working tree.'},
    {status:'unavailable',path:null,original:null,reason:'The captured code could not be verified.'},
  ].map((citation,index)=>({href:'repo-evidence:'+String(index+1).repeat(64),current:null,reason:null,
    label:'Verified current behavior · '+(citation.path || 'vendor/queue.js')+':14–15 (123456abcdef)',...citation}))
  const link=({label,href})=>'['+label+']('+href+')'
  const sections=Array.from({length:18},(_,i)=>
    '## Scheduling case '+(i+1)+'\n\nRun each queued operation in registration order. Verify the active count after the operation settles and start the next task once capacity is available.')
  const markdown='## Admission and completion\n\n'+
    'The scheduler counts a task as active before invoking it. '+link(citations[0])+' The caller receives the original promise.\n\n'+
    'Queued functions run when capacity becomes available. '+link(citations[1])+' The same completion path decrements the active count. '+link(citations[0])+'\n\n'+
    'See [the original implementation]('+citations[0].href+') and [the API reference](https://example.test/limiter).\n\n'+
    citations.slice(2).map((citation,i)=>['The concurrency option is an integer.','The benchmark exercises a saturated queue.',
      'The tests distinguish pending tasks from running tasks.','The imported adapter shares the same queue.'][i]+' '+link(citation)).join('\n\n')+
    '\n\n'+sections.join('\n\n')
  const requests=[]
  let responseReady=Promise.withResolvers()
  state.checkCitations=data=>{
    if (data.sourceLabel) {
      assert.equal(data.sourceLabel,citations[0].label)
      return {docId:data.docId,version:data.version,citations:[citations[0]]}
    }
    requests.push(data)
    return new Promise((resolve,reject)=>responseReady.resolve({data,resolve,reject}))
  }
  async function request() {
    const reply=await responseReady.promise
    responseReady=Promise.withResolvers()
    return reply
  }
  store('create_document',{title:'Concurrency limiter design review',markdown,op:'citation-create'})
  await page.locator('#body').getByText('Admission and completion',{exact:true}).waitFor()
  assert.equal(await check.isVisible(),true)
  const committed=store('snapshot')
  const next=store('suggest',{base:1,op:'citation-new-version',edits:[{target:'body',value:markdown+'\n\n## Follow-up\n\nConfirm how a cancelled queue is drained.'}]})
  store('apply',{head:1,ids:[next.proposal_id]})
  await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  const sources=page.getByRole('button',{name:'Source 1, index.js:14–15',exact:true})
  assert.equal(await sources.count(),2)
  assert.equal(await sources.first().getAttribute('title'),'index.js:14–15')
  assert.equal(await page.getByRole('link',{name:'the original implementation'}).isVisible(),true)
  assert.equal(await page.getByRole('link',{name:'the API reference'}).isVisible(),true)
  assert.equal(await page.locator('.document-tool-actions').getByText('6 sources').count(),0)
  assert.equal(await dialog.isVisible(),false)
  assert.deepEqual(requests,[])
  const paragraph=sources.first().locator('xpath=ancestor::p[1]')
  const prompt=await paragraph.evaluate(element=>{
    const range=document.createRange()
    range.selectNodeContents(element)
    const selection=document.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    return selection.toString()
  })
  assert.match(prompt,/Verified current behavior · index\.js:14–15/)
  await page.keyboard.press(process.platform==='darwin'?'Meta+c':'Control+c')
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),prompt)
  const copiedLink=await page.evaluate(async()=>{
    const [item]=await navigator.clipboard.read()
    const html=await (await item.getType('text/html')).text()
    const link=new DOMParser().parseFromString(html,'text/html').querySelector('a')
    return {href:link.getAttribute('href'),label:link.textContent,styled:link.hasAttribute('style') || Boolean(link.children.length)}
  })
  assert.deepEqual(copiedLink,{href:citations[0].href,label:citations[0].label,styled:false})
  await page.evaluate(()=>document.getSelection().removeAllRanges())

  const capturedLines=Array(12).fill('// queue setup').concat('// Admit the next task',original.text,'await result;')
  state.openCodeEvidence=({id})=>{
    assert.equal(id,'1'.repeat(64))
    return {sourceAvailable:true,evidence:{startLine:14,endLine:15,source:{path:'index.js',text:capturedLines.join('\n'),revision:{committed:true,commit:'a'.repeat(40)}}}}
  }
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-reading-desktop.png')})
  const preview=page.locator('#citation-preview')
  const openEvidence=()=>preview.getByRole('button',{name:'Open code evidence',exact:true}).click()
  await sources.first().press('Space')
  await preview.getByText('Admit the next task',{exact:false}).waitFor()
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-preview-desktop.png')})
  await openEvidence()
  await evidence.getByText('Admit the next task',{exact:false}).waitFor()
  await evidence.getByRole('button',{name:'Check source',exact:true}).click()
  await evidence.getByText('The code at this location has changed.',{exact:true}).waitFor()
  assert.equal(await evidence.locator('#code-evidence-preview').isVisible(),true)
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-evidence-desktop.png')})
  await page.keyboard.press('Escape')
  await evidence.waitFor({state:'hidden'})
  await page.waitForFunction(element=>element===document.activeElement,await sources.first().elementHandle())
  await sources.first().click()
  await openEvidence()
  await evidence.waitFor()
  await evidence.getByRole('button',{name:'Close code evidence',exact:true}).click()
  await evidence.waitFor({state:'hidden'})
  await page.getByRole('link',{name:'the original implementation'}).click()
  await evidence.getByText('Git commit '+ 'a'.repeat(40),{exact:false}).waitFor()
  await page.keyboard.press('Escape')
  await sources.first().press('Enter')
  await preview.locator('pre').waitFor()
  await page.keyboard.press('Escape')
  await preview.waitFor({state:'hidden'})
  assert.equal(await sources.first().evaluate(element=>element===document.activeElement),true)
  assert.deepEqual(requests,[])
  await openDocumentAction(page,'Find')
  await page.getByRole('searchbox',{name:'Find in document'}).fill('index.js')
  const findMark=page.locator('.document-find-match.active')
  await findMark.waitFor()
  await page.waitForFunction(()=>{
    const mark=document.querySelector('.document-find-match.active')
    const source=document.querySelector('#body [data-source-number="1"]')
    return mark && source && Math.abs(mark.getBoundingClientRect().width-source.getBoundingClientRect().width)<1
  })
  await page.getByRole('button',{name:'Close find'}).click()

  const reviewed=page.locator('#body').getByRole('heading',{name:'Scheduling case 11',exact:true})
  const actions=page.getByRole('group',{name:'Document review actions'})
  await reviewed.click()
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  const draft=page.getByRole('textbox',{name:'Comment for the agent'})
  await draft.fill('Keep the pending note about cancellation.')
  const scroll=page.locator('.document .scroll')
  assert.ok(await scroll.evaluate(element=>element.scrollTop)>500)
  await check.scrollIntoViewIfNeeded()
  const readingPosition=await scroll.evaluate(element=>element.scrollTop)
  await check.click()
  await status.getByText('Checking sources…',{exact:true}).waitFor()
  const failed=await request()
  failed.reject(new Error('Fixture transport unavailable.'))
  await status.getByText('Could not check sources. Fixture transport unavailable.',{exact:true}).waitFor()
  await dialog.getByRole('button',{name:'Retry',exact:true}).press('Enter')
  await status.getByText('Checking sources…',{exact:true}).waitFor()
  await dialog.getByRole('button',{name:'Retry',exact:true,disabled:true}).waitFor()
  const retried=await request()
  assert.equal(requests.length,2)
  assert.deepEqual(requests[1],{docId:committed.doc_id,version:2})
  retried.resolve({...retried.data,citations:[...citations,citations[0]]})
  await status.getByText('4 need review · 2 matching (1 moved)',{exact:true}).waitFor()
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-check-summary-desktop.png')})
  assert.equal(await dialog.getByText('Changed',{exact:true}).isVisible(),false)
  await dialog.locator('summary').getByText('View 6 results').click()
  assert.deepEqual(await dialog.locator('.citation-check-state').allTextContents(),
    ['Changed','Ambiguous','Missing','Unavailable','Moved','Current'])
  const entry=(path)=>dialog.locator('.citation-check-row').filter({hasText:path})
  const details=(path)=>entry(path).locator('..')
  await entry('1 · index.js').press('Space')
  await details('1 · index.js').getByText('Current code at captured location',{exact:false}).waitFor()
  assert.deepEqual(await details('1 · index.js').locator('.citation-location').allTextContents(),['Lines 14–15','Lines 14–15'])
  assert.deepEqual(await details('1 · index.js').locator('pre').allTextContents(),[original.text,citations[0].current.text])
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-check-desktop.png')})
  await entry('queue.js').filter({hasText:'Moved'}).click()
  assert.deepEqual(await details('2 · queue.js').locator('.citation-location').allTextContents(),['Lines 14–15','Lines 30–31'])
  await entry('benchmark.js').click()
  await details('benchmark.js').getByText('Multiple passages match the captured text.').waitFor()
  assert.equal(await details('benchmark.js').locator('pre').count(),1)
  await entry('test/concurrency.js').click()
  await details('test/concurrency.js').getByText('The source file is missing from the working tree.').waitFor()
  await entry('vendor/queue.js').click()
  await details('vendor/queue.js').getByText('No excerpts available.').waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await scroll.evaluate(element=>element.scrollTop),readingPosition)
  assert.equal(await draft.inputValue(),'Keep the pending note about cancellation.')
  assert.equal(await check.evaluate(element=>element===document.activeElement),true)
  await page.getByRole('button',{name:'Cancel comment',exact:true}).click()

  await paragraph.evaluate(element=>{
    const range=document.createRange()
    range.selectNodeContents(element)
    const selection=document.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  })
  assert.equal(await page.evaluate(()=>document.getSelection().toString()),prompt)
  await check.click()
  await status.getByText('Checking sources…',{exact:true}).waitFor()
  const lateLatest=await request()
  await dialog.getByRole('button',{name:'Close citation check'}).click()
  assert.equal(await page.evaluate(()=>document.getSelection().toString()),prompt)
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  await draft.fill('Clarify when callers receive the promise.')
  await page.locator('.composer').getByRole('button',{name:'Save comment'}).click()
  await page.locator('#chat-references').getByText('Clarify when callers receive the promise.').waitFor()
  const marker=page.getByRole('button',{name:/Edit unsent comment \[1\] on The scheduler counts/})
  await marker.click()
  assert.equal(await page.getByRole('textbox',{name:'Edit unsent comment'}).inputValue(),'Clarify when callers receive the promise.')
  await page.getByRole('button',{name:'Cancel comment',exact:true}).click()
  await page.setViewportSize({width:390,height:740})
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  const textBounds=await paragraph.boundingBox()
  const highlightRight=await page.locator('.document-reference-highlight').evaluateAll(elements=>
    Math.max(...elements.map(element=>element.getBoundingClientRect().right)))
  assert.ok(highlightRight<=textBounds.x+textBounds.width+1,'Highlight ends at '+highlightRight+' for prose ending at '+(textBounds.x+textBounds.width))
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-reading-latest-390.png')})
  await button('Version history').click()
  await button('Version 1').click()
  await page.getByText('Viewing version 1 · Read-only',{exact:true}).waitFor()
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-reading-390.png')})
  await sources.first().click()
  await preview.locator('pre').waitFor()
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-preview-390.png')})
  await page.keyboard.press('Escape')
  await check.press('Enter')
  await status.getByText('Checking sources…',{exact:true}).waitFor()
  const historyRequest=await request()
  assert.deepEqual(historyRequest.data,{docId:committed.doc_id,version:1})
  historyRequest.resolve({...historyRequest.data,citations:citations.map((citation,index)=>
    index===1 ? citation : {...citation,status:'current',reason:null,original,current:original})})
  await status.getByText('All 6 sources match (1 moved).',{exact:true}).waitFor()
  lateLatest.resolve({docId:committed.doc_id,version:2,citations:[]})
  await dialog.locator('summary').getByText('View 6 results').click()
  await entry('1 · index.js').click()
  assert.equal(await dialog.locator('h2').textContent(),'Sources · Version 1')
  const layout=await dialog.evaluate(element=>({
    width:element.getBoundingClientRect().width,viewport:innerWidth,
    scrollWidth:element.scrollWidth,clientWidth:element.clientWidth,
  }))
  assert.ok(layout.width<layout.viewport)
  assert.equal(layout.scrollWidth,layout.clientWidth)
  if (screenshots) await page.screenshot({path:join(screenshots,'citation-check-390.png')})
  await dialog.getByRole('button',{name:'Check again'}).click()
  await status.getByText('Checking sources…',{exact:true}).waitFor()
  const lateHistory=await request()
  state.artifactSnapshot=()=>({...committed,doc_id:'another-document',fields:{...committed.fields,title:'New document',
    body:'See [old source](src/index.js#L1) for details.'}})
  await state.emitArtifact()
  await dialog.waitFor({state:'hidden'})
  await page.locator('#artifact-title').getByText('New document',{exact:true}).waitFor()
  await button('Check sources').click()
  await status.getByText('Checking sources…',{exact:true}).waitFor()
  const newDocumentRequest=await request()
  assert.deepEqual(newDocumentRequest.data,{docId:'another-document',version:1})
  lateHistory.resolve({docId:committed.doc_id,version:1,citations})
  newDocumentRequest.resolve({...newDocumentRequest.data,citations:[]})
  await status.getByText('No code citations in this version.',{exact:true}).waitFor()
  assert.equal(await dialog.locator('details:visible').count(),0)
  await page.keyboard.press('Escape')
  state.artifactSnapshot=()=>({...committed,doc_id:'uncited-document',fields:{...committed.fields,title:'No sources',body:'A plain document.'}})
  await state.emitArtifact()
  await page.getByRole('heading',{name:'No sources'}).waitFor()
  assert.equal(await button('Check sources').isVisible(),false)
  assert.equal(store('snapshot').version,2)
  assert.equal(store('snapshot').fields.body,markdown+'\n\n## Follow-up\n\nConfirm how a cancelled queue is drained.')
})

test('Co-anchored citations collapse compactly and flow open with distinguishing labels',async t=>{
  const {page,state,store}=await workspace(t,false,{viewport:{width:1280,height:860},permissions:['clipboard-read','clipboard-write']})
  const screenshots=process.env.CITATION_CLUSTER_SCREENSHOT_DIR
  const refs=[
    {id:'a'.repeat(64),summary:'Session binding',path:'src-tauri/src/workspace.rs',lines:'42–60',symbol:'submit_turn',
      label:'Verified current behavior · Session binding · src-tauri/src/workspace.rs:42–60 (submit_turn) (aaaaaaaaaaaa)'},
    {id:'b'.repeat(64),summary:'',path:'src-tauri/src/session_runtime.rs',lines:'18–35',symbol:'spawn_turn',
      label:'Verified current behavior · src-tauri/src/session_runtime.rs:18–35 (spawn_turn) (bbbbbbbbbbbb)'},
    {id:'c'.repeat(64),summary:'',path:'src-tauri/src/server/snapshot.rs',lines:'94–110',symbol:'',
      label:'Verified current behavior · src-tauri/src/server/snapshot.rs:94–110 (cccccccccccc)'},
    {id:'d'.repeat(64),summary:'',path:'src-tauri/src/client/snapshot.rs',lines:'12–28',symbol:'',
      label:'Working copy · src-tauri/src/client/snapshot.rs:12–28 (dddddddddddd)'},
    {id:'e'.repeat(64),summary:'Single source note',path:'src/main.js',lines:'10–14',symbol:'',
      label:'Verified current behavior · Single source note · src/main.js:10–14 (eeeeeeeeeeee)'},
  ]
  const mdLink=ref=>'['+ref.label+'](repo-evidence:'+ref.id+')'
  const markdown='**Workspace and session runtime.** `src-tauri/src/workspace.rs` associates each live chat with its selected folder, folder identity, database path, and running turn. '+
    'The UI reads a versioned snapshot, so refreshing a browser tab can reattach to a running turn. '+
    refs.slice(0,4).map(mdLink).join(' ')+'\n\n'+
    'A single inline claim also stays light at rest. '+mdLink(refs[4])+'\n'
  store('create_document',{title:'Workspace architecture',markdown,op:'citation-cluster-create'})
  await page.locator('#body').getByText('Workspace and session runtime.',{exact:true}).waitFor()

  state.openCodeEvidence=({id})=>{
    const ref=refs.find(item=>item.id===id)
    assert.ok(ref,'Unexpected evidence id '+id)
    return {
      sourceAvailable:true,
      evidence:{
        startLine:1,endLine:3,symbol:ref.symbol || null,summary:ref.summary || null,
        source:{path:ref.path,text:'// '+ref.path+'\nline two\nline three\n',revision:{committed:true,commit:'1'.repeat(40),digest:'2'.repeat(64)}},
      },
    }
  }

  const multiCluster=page.locator('#body .citation-cluster[data-citation-count="4"]')
  const anchor=multiCluster.locator('.citation-anchor')
  await anchor.waitFor()
  const restBox=await anchor.boundingBox()
  assert.ok(restBox.width<52,'Collapsed 4-citation cluster should be compact, got '+restBox.width)
  const paragraph=multiCluster.locator('xpath=ancestor::p[1]')
  const beforeParaHeight=(await paragraph.boundingBox()).height

  // Verify distinguishing chip labels (summary -> symbol -> disambiguated paths).
  const chipData=await multiCluster.locator('a[data-source-number]').evaluateAll(links=>links.map(link=>({
    title:link.dataset.sourceTitle,
    meta:link.dataset.sourceMeta,
  })))
  assert.deepEqual(chipData,[
    {title:'Session binding',meta:'workspace.rs:42–60'},
    {title:'spawn_turn',meta:'session_runtime.rs:18–35'},
    {title:'server/snapshot.rs',meta:'L94–110'},
    {title:'client/snapshot.rs',meta:'L12–28'},
  ])

  // Hovering the compact anchor expands the flowing tray with zero prose reflow.
  if (screenshots) await page.locator('.document article').screenshot({path:join(screenshots,'cluster-manuscript-collapsed.png')})
  await page.mouse.move(restBox.x+restBox.width/2,restBox.y+restBox.height/2)
  await page.locator('#body .citation-cluster[data-citation-count="4"].is-expanded').waitFor()
  if (screenshots) {
    await page.waitForTimeout(380)
    await page.locator('.document article').screenshot({path:join(screenshots,'cluster-manuscript-expanded.png')})
  }
  const expandedParaHeight=(await paragraph.boundingBox()).height
  assert.equal(expandedParaHeight,beforeParaHeight,'Expanding citation cluster should not reflow prose')
  const rowBoxes=await multiCluster.locator('a[data-source-number]').evaluateAll(links=>
    links.map(link=>{const r=link.getBoundingClientRect();return {top:r.top,bottom:r.bottom}}))
  for (let i=1;i<rowBoxes.length;i++) {
    assert.ok(rowBoxes[i].top>=rowBoxes[i-1].bottom-1,'Expected one citation per vertical row')
  }

  // A tray row previews the source before opening code evidence with sibling controls.
  const evidence=page.getByRole('dialog',{name:'Code evidence',exact:true})
  await multiCluster.locator('a[data-source-title="Session binding"]').click()
  const preview=page.locator('#citation-preview')
  await preview.getByText('Session binding',{exact:true}).waitFor()
  await preview.getByRole('button',{name:'Open code evidence',exact:true}).click()
  await evidence.waitFor()
  if (screenshots) {
    await page.waitForTimeout(150)
    await page.screenshot({path:join(screenshots,'cluster-manuscript-dialog.png')})
  }
  assert.equal(await multiCluster.evaluate(el=>el.classList.contains('is-expanded')),false)
  assert.equal(await evidence.locator('#code-evidence-summary').textContent(),'Session binding')
  assert.equal(await evidence.locator('.code-evidence-sibling').count(),4)
  assert.equal(await evidence.locator('.code-evidence-sibling[aria-current="true"] .code-evidence-sibling-title').textContent(),'Session binding')
  assert.equal(await evidence.getByRole('button',{name:'Check source',exact:true}).isVisible(),true)
  assert.equal(await evidence.getByRole('button',{name:'Open code evidence',exact:true}).count(),0)
  await evidence.locator('.code-evidence-sibling').filter({hasText:'spawn_turn'}).click()
  await evidence.getByText('src-tauri/src/session_runtime.rs:1–3',{exact:false}).waitFor()
  assert.equal(await evidence.locator('.code-evidence-sibling[aria-current="true"] .code-evidence-sibling-title').textContent(),'spawn_turn')
  assert.equal(await evidence.locator('#code-evidence-summary').isVisible(),false)
  await page.keyboard.press('Escape')
  await evidence.waitFor({state:'hidden'})
  await page.locator('#artifact-title').click()
  await page.waitForFunction(()=>!document.querySelector('.citation-cluster.is-expanded'))
  if (screenshots) {
    await page.evaluate(()=>document.documentElement.setAttribute('data-theme','studio'))
    await page.waitForTimeout(100)
    await page.locator('.document article').screenshot({path:join(screenshots,'cluster-studio-collapsed.png')})
    const darkBox=await anchor.boundingBox()
    await page.mouse.move(darkBox.x+darkBox.width/2,darkBox.y+darkBox.height/2)
    await page.locator('#body .citation-cluster[data-citation-count="4"].is-expanded').waitFor()
    await page.waitForTimeout(380)
    await page.locator('.document article').screenshot({path:join(screenshots,'cluster-studio-expanded.png')})
    await page.evaluate(()=>document.documentElement.setAttribute('data-theme','manuscript'))
    await page.locator('#artifact-title').hover()
    await page.waitForFunction(()=>!document.querySelector('.citation-cluster.is-expanded'))
  }

  // Copy preserves original Markdown links without cluster chrome.
  const copiedText=await paragraph.evaluate(element=>{
    const range=document.createRange()
    range.selectNodeContents(element)
    const selection=document.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    return selection.toString()
  })
  assert.match(copiedText,/Session binding · src-tauri\/src\/workspace\.rs:42–60/)
  await page.keyboard.press(process.platform==='darwin'?'Meta+c':'Control+c')
  const copiedHtml=await page.evaluate(async()=>{
    const [item]=await navigator.clipboard.read()
    return await (await item.getType('text/html')).text()
  })
  const parsedLinks=await page.evaluate(html=>{
    const doc=new DOMParser().parseFromString(html,'text/html')
    return {
      anchors:doc.querySelectorAll('.citation-anchor,.citation-cluster,.citation-tray').length,
      links:[...doc.querySelectorAll('a')].map(a=>a.getAttribute('href')),
    }
  },copiedHtml)
  assert.equal(parsedLinks.anchors,0)
  assert.equal(parsedLinks.links.length,4)
  await page.evaluate(()=>document.getSelection().removeAllRanges())

  // Single citation also expands smoothly on hover without reflow.
  const singleCluster=page.locator('#body .citation-cluster.citation-single')
  const singleBox=await singleCluster.locator('a[data-source-number]').boundingBox()
  await page.mouse.move(singleBox.x+singleBox.width/2,singleBox.y+singleBox.height/2)
  await page.locator('#body .citation-cluster.citation-single.is-expanded').waitFor()
  assert.equal(await singleCluster.locator('a[data-source-number]').getAttribute('data-source-title'),'Single source note')
  await page.locator('#artifact-title').hover()
  await page.waitForFunction(()=>!document.querySelector('.citation-cluster.is-expanded'))

  // Narrow viewport clamps the flowing tray inside the reading pane.
  await page.setViewportSize({width:390,height:740})
  await anchor.click()
  await page.locator('#body .citation-cluster[data-citation-count="4"].is-expanded').waitFor()
  const trayBounds=await multiCluster.locator('.citation-tray').evaluate(el=>{
    const rect=el.getBoundingClientRect()
    return {left:rect.left,right:rect.right,viewport:innerWidth}
  })
  assert.ok(trayBounds.left>=0 && trayBounds.right<=trayBounds.viewport+1,'Tray should clamp within 390px viewport')
  await page.keyboard.press('Escape')
  await page.waitForFunction(()=>!document.querySelector('.citation-cluster.is-expanded'))

  // Moving a capture and updating its summary keeps the cluster and selection in place.
  const previousMarker=multiCluster.locator('a[data-source-title="Session binding"]')
  const previousAnchor=await anchor.elementHandle()
  const markerHandle=await previousMarker.elementHandle()
  const offsets=await previousMarker.evaluate(marker=>{
    const label=marker.firstElementChild.firstChild
    document.getSelection().setBaseAndExtent(label,1,label,8)
    return document.getSelection().toString()
  })
  const renewed={...refs[0],id:'f'.repeat(64),
    label:'Verified current behavior · Active session binding · src-tauri/src/workspace.rs:44–62 (submit_turn) (ffffffffffff)'}
  const repair=store('suggest',{base:1,op:'citation-cluster-renewed',edits:[{
    target:'body',value:'## Architecture\n\n'+markdown.replace(mdLink(refs[0]),mdLink(renewed)),
  }]})
  store('apply',{head:1,ids:[repair.proposal_id]})
  const updatedMarker=multiCluster.locator('a[data-source-title="Active session binding"]')
  await updatedMarker.waitFor({state:'attached'})
  assert.equal(await anchor.evaluate((node,previous)=>node===previous,previousAnchor),true)
  assert.match(await anchor.getAttribute('title'),/^Active session binding · spawn_turn/)
  assert.equal(await updatedMarker.getAttribute('href'),'repo-evidence:'+renewed.id)
  assert.deepEqual(await updatedMarker.evaluate((node,previous)=>{
    const selection=document.getSelection()
    return [node===previous,selection.anchorNode===node.firstElementChild.firstChild,selection.toString()]
  },markerHandle),[true,true,offsets])
})

test('Citation upkeep stays quiet and keeps workspace settings and evidence version-scoped',async t=>{
  const {page,state,store}=await workspace(t,false,{viewport:{width:1440,height:900}})
  const other=await page.context().newPage()
  other.setDefaultTimeout(3500)
  const screenshots=process.env.CITATION_UPKEEP_SCREENSHOT_DIR
  if (screenshots) await mkdir(screenshots,{recursive:true})
  const capture=async (tab,name)=>{if (screenshots) await tab.screenshot({path:join(screenshots,name+'.png')})}
  const button=(tab,name)=>tab.getByRole('button',{name,exact:true})

  async function settings(tab,expected) {
    await button(tab,'Repository documents').click()
    const picker=tab.getByRole('dialog',{name:'Repository documents'})
    await picker.getByText('Citation upkeep',{exact:true}).click()
    const mode=picker.getByLabel('Source updates in this workspace')
    await mode.locator('option:checked').filter({hasText:expected}).waitFor({state:'attached'})
    return mode
  }

  await other.goto('https://workspace.test')
  await other.locator('#repo').getByText(state.folder.split('/').pop(),{exact:true}).waitFor()
  const originalMode=await settings(page,'Automatic')
  await capture(page,'01-automatic-default-desktop')
  state.failUpkeepSave=true
  await originalMode.selectOption('manual')
  await page.getByText('Could not save citation upkeep. Fixture storage failure').waitFor()
  state.failUpkeepSave=false
  await button(page,'Reload setting').click()
  await originalMode.selectOption('manual')
  await page.getByText('Saved for this workspace.').waitFor()
  await button(page,'Close repository documents').click()

  await other.setViewportSize({width:390,height:740})
  await settings(other,'Manual')
  await capture(other,'02-manual-second-window-390')
  await other.reload()
  await settings(other,'Manual')
  await button(other,'Close repository documents').click()
  await button(page,'New agent session').click()
  const originalFolder=state.folder
  state.folder=join(originalFolder,'independent-checkout')
  await page.locator('#open').click()
  await button(page,'Open folder…').click()
  await page.locator('#repo').getByText('independent-checkout').waitFor()
  await settings(page,'Automatic')
  await button(page,'Close repository documents').click()
  await page.locator('#open').click()
  await page.locator('#recent-folders button').getByText(originalFolder.split('/').pop(),{exact:true}).click()
  const sameWorkspaceMode=await settings(page,'Manual')
  await sameWorkspaceMode.selectOption('automatic')
  await page.getByText('Saved for this workspace.').waitFor()
  await button(page,'Close repository documents').click()

  const old={href:'repo-evidence:'+'1'.repeat(64),label:'Verified current behavior · src/transport.js:24–25 (111111111111)',start:24}
  const repaired={href:'repo-evidence:'+'2'.repeat(64),label:'Verified current behavior · src/transport.js:117–118 (222222222222)',start:117}
  const unresolved={href:'repo-evidence:'+'3'.repeat(64),label:'Verified current behavior · src/transport.js:41–42 (333333333333)',start:41}
  const link=({href,label})=>'['+label+']('+href+')'
  const checkNotes=[]
  const sections=[
    ['Connection setup','The browser obtains a local credential before opening the socket. The server must reject invalid credentials during the handshake.'],
    ['Concurrent commands','Commands share the connection attempt. Each request has its own identifier, so a reply resolves only its matching promise.'],
    ['Successful replies','A response removes the request from the pending map before resolving the promise. This keeps pending state bounded.'],
    ['Errors from the host','A server error rejects the promise for that command. Other requests on the same connection can still complete.'],
    ['Document notifications','Document revision events invalidate the visible snapshot. Keep receipt handling separate from command replies so an update cannot resolve a request.'],
    ['Lost connection','Closing the socket clears the cached connection, rejects outstanding promises, and releases the pending map. Record the close reason when available.'],
    ['Reconnect after closure','The next command opens a new connection. Confirm the client requests another credential after a failed handshake.'],
    ['Desktop dispatch','Desktop requests call the workspace bridge. Native folder and link operations have their own entry points.'],
    ['Verification','Open two sessions against one folder. Send commands from both, trigger a shared document update, then close and reopen one connection.'],
  ].map(([heading,body])=>'## '+heading+'\n\n'+body)
  const markdown=source=>[
    '## Request delivery',
    'Each command carries its session ID. '+link(source)+' Browser and desktop transports use the same request shape.',
    'Pending requests reject after a disconnect. '+link(unresolved)+' Read the error before trying again.',
    ...sections,
  ].join('\n\n')
  const note='Citation upkeep refreshed 1 source. Document wording is unchanged.'
  store('create_document',{title:'Workspace transport review',markdown:markdown(old),op:'upkeep-note'})
  const {doc_id:docId}=store('snapshot')
  function publishRepair(head,value) {
    const repair=store('suggest',{base:head,op:'upkeep-renew-link-'+head,author:'citation-upkeep',edits:[{target:'body',value}]})
    const picks=store('list_changes').changes.filter(item=>item.proposal===repair.proposal_id)
      .map(item=>({proposal:item.proposal,index:item.index}))
    store('commit_changes',{head,operation:'upkeep-publish-'+head,picks,revisionNote:note})
  }
  const when=Date.UTC(2026,10,30,20)
  const sourceText='return desktopInvoke(\'workspace_request\', {sessionId, request:{command, args}})'
  state.openCodeEvidence=({id})=>{
    const source=[old,repaired,unresolved].find(item=>item.href.endsWith(id))
    const lines=source===unresolved ? ['for (const request of pending.values()) request.reject(error)','pending.clear()'] : [sourceText,'}']
    return {sourceAvailable:true,evidence:{startLine:source.start,endLine:source.start+1,
      source:{path:'src/transport.js',text:Array(source.start-1).fill('// Connection setup').concat(lines).join('\n'),
        revision:{committed:true,commit:id.slice(0,40)}}}}
  }
  state.checkCitations=data=>{
    assert.equal(data.docId,docId)
    checkNotes.push(data)
    const source=data.version===1 ? old : repaired
    return {...data,citations:[source,unresolved].filter(item=>!data.sourceLabel || item.label===data.sourceLabel)
      .map(item=>({...item,path:'src/transport.js',status:'current'}))}
  }
  state.citationActivity=({docId:requested,version})=>{
    assert.equal(requested,docId)
    return {entries:version===2 ? [
      {...repaired,status:'repaired',checkedAt:when,previousHref:old.href,reason:'The same request passage moved to a new line range.'},
      {...unresolved,status:'unresolved',checkedAt:when,reason:'Two passages match the original capture.'},
    ] : []}
  }
  for (const tab of [page,other]) await tab.getByRole('heading',{name:'Workspace transport review'}).waitFor()
  await capture(page,'03-reading-before-repair-desktop')
  const caseHeading=page.getByRole('heading',{name:'Reconnect after closure',exact:true})
  await caseHeading.click()
  await button(page,'Comment').click()
  const draft=page.getByRole('textbox',{name:'Comment for the agent'})
  await draft.fill('Check whether reconnecting retries the pending operation.')
  const scroll=page.locator('.document .scroll')
  const readingPosition=await scroll.evaluate(element=>element.scrollTop)
  assert.ok(readingPosition>0)
  const selected=await other.getByText(/Each command carries its session ID/).evaluate(paragraph=>{
    const range=document.createRange()
    range.selectNodeContents(paragraph.firstChild)
    const selection=document.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    window.citationSelectionNode=range.startContainer
    return selection.toString()
  })
  publishRepair(1,markdown(repaired))
  await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  await other.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  assert.deepEqual(await other.evaluate(()=>[document.getSelection().toString(),
    document.getSelection().anchorNode===window.citationSelectionNode]),[selected,true])
  await other.evaluate(()=>document.getSelection().removeAllRanges())
  assert.equal(await scroll.evaluate(element=>element.scrollTop),readingPosition)
  assert.equal(await draft.inputValue(),'Check whether reconnecting retries the pending operation.')
  assert.ok(await draft.evaluate(element=>document.activeElement===element))
  assert.equal(await button(page,'Changes').isVisible(),false)
  assert.equal(state.submissions.length,0)
  await capture(page,'04-open-comment-after-repair-desktop')
  await page.getByRole('button',{name:'Cancel comment',exact:true}).click()

  const sourceOne=tab=>tab.getByRole('button',{name:/^Source 1, src\/transport\.js:/})
  const evidenceDialog=tab=>tab.getByRole('dialog',{name:'Code evidence',exact:true})
  await sourceOne(page).click()
  await button(page,'Open code evidence').click()
  await evidenceDialog(page).getByText(sourceText,{exact:false}).waitFor()
  assert.deepEqual(checkNotes,[])
  await evidenceDialog(page).getByRole('button',{name:'Check source',exact:true}).click()
  await evidenceDialog(page).getByText('Matches the working tree.').waitFor()
  assert.deepEqual(checkNotes[0],{docId,version:2,sourceLabel:repaired.label})
  await evidenceDialog(page).getByText('Source activity',{exact:true}).click()
  await evidenceDialog(page).getByText('Source updated automatically',{exact:true}).waitFor()
  await capture(page,'05-repaired-source-activity-desktop')
  await button(page,'Close code evidence').click()

  await (await settings(page,'Automatic')).selectOption('manual')
  await page.getByText('Saved for this workspace.').waitFor()
  await button(page,'Close repository documents').click()

  await other.reload()
  await other.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  assert.equal(await sourceOne(other).getAttribute('href'),repaired.href)
  await other.getByRole('button',{name:/^Source 2,/}).click()
  await button(other,'Open code evidence').click()
  await evidenceDialog(other).getByText('Source activity',{exact:true}).click()
  await evidenceDialog(other).getByText('Two passages match the original capture.').waitFor()
  await capture(other,'06-unresolved-source-390')
  await button(other,'Close code evidence').click()
  await button(other,'2 sources').click()
  await other.locator('#citation-check-status').getByText('All 2 sources match.').waitFor()
  assert.deepEqual(checkNotes[1],{docId,version:2})
  await capture(other,'07-whole-document-check-390')
  await button(other,'Close citation check').click()

  await button(other,'Version history').click()
  await other.locator('#history-menu').getByText(note,{exact:true}).waitFor()
  await capture(other,'08-repair-in-history-390')
  await button(other,'Version 1').click()
  await sourceOne(other).click()
  await button(other,'Open code evidence').click()
  await evidenceDialog(other).locator('#code-evidence-location').getByText('src/transport.js:24–25',{exact:false}).waitFor()
  await evidenceDialog(other).getByText('Source activity',{exact:true}).click()
  await evidenceDialog(other).getByText('No automatic updates recorded for this source in version 1.').waitFor()
  await capture(other,'09-pinned-original-source-390')
  await button(other,'Close code evidence').click()

  const proposedSource={href:'repo-evidence:'+'5'.repeat(64),label:'Verified current behavior · src/transport.js:79–83 (555555555555)'}
  const proposal=store('suggest',{base:2,op:'meaning-change',author:'citation-upkeep',
    edits:[{target:'body',value:markdown(proposedSource).replace('the same request shape','different request shapes')}]})
  await page.getByRole('button',{name:'Document'}).getByText('Changes').waitFor()
  assert.equal(await other.locator('#version').textContent(),'Version 1')
  assert.equal(await sourceOne(other).getAttribute('href'),old.href)
  const changes=await openChanges(page)
  await changes.getByText(/different request shapes/).waitFor()
  await changes.getByRole('heading',{name:/^Citation upkeep · Suggestion/}).waitFor()
  await capture(page,'10-meaning-change-staged-desktop')
  await viewDocument(changes)
  store('dismiss',{id:proposal.proposal_id})
  const automatic=await settings(page,'Manual')
  await automatic.selectOption('automatic')
  await page.getByText('Saved for this workspace.').waitFor()
  await button(page,'Close repository documents').click()
  const relocated={href:'repo-evidence:'+'4'.repeat(64),label:'Verified current behavior · src/transport.js:63–64 (444444444444)'}
  publishRepair(2,markdown(repaired).replace(link(unresolved),link(relocated)))
  await page.locator('#version').getByText('Version 3',{exact:true}).waitFor()
  await button(other,'Version history').click()
  await button(other,'Version 3 Latest').waitFor()
  assert.equal(await other.locator('#version').textContent(),'Version 1')
  assert.equal(await sourceOne(other).getAttribute('href'),old.href)
  await button(other,'Version history').click()
  await button(other,'Restore as suggestion').click()
  await other.getByRole('region',{name:'Review changes'}).waitFor()
  await capture(other,'11-restore-in-changes-390')
  await acceptAllChanges(other)
  await other.locator('#version').getByText('Version 4',{exact:true}).waitFor()
  assert.equal(await sourceOne(other).getAttribute('href'),old.href)
  assert.equal(store('snapshot').fields.body,markdown(old))
  await capture(other,'12-original-restored-390')
})

test('version history keeps drafts and pending previews separate from committed document views',async t=>{
  const {page,store}=await workspace(t,false)
  store('create_document',{title:'Incident review',markdown:'## Initial findings\n\nThe queue recovered automatically.',op:'history-initial'})
  const revision=store('suggest',{base:1,op:'history-revision',edits:[{target:'body',value:'## Verified findings\n\nThe queue required a restart.'}]})
  store('apply',{head:1,ids:[revision.proposal_id]})
  const pending=store('suggest',{base:2,op:'history-pending',edits:[{target:'body',value:'## Working findings\n\nAdd the restart timeline.'}]})
  const preview=page.getByRole('checkbox',{name:'Preview suggestion '+pending.proposal_id})
  await previewSuggestion(page,pending.proposal_id)
  const working=page.locator('#body').getByRole('heading',{name:'Working findings'})
  const editor=page.getByRole('textbox',{name:'Edit Markdown',exact:true})
  const openEditor=async()=>{
    await working.click()
    await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Suggest edit'}).click()
  }
  const cancelEditor=()=>page.locator('#selection-review').getByRole('button',{name:'Cancel'}).click()
  await openEditor()
  await editor.fill('Keep this unsaved draft')
  await cancelEditor()

  const toggle=page.getByRole('button',{name:'Version history',exact:true})
  const menu=page.locator('#history-menu')
  const previous=menu.getByRole('button',{name:'Version 1',exact:true})
  await toggle.click()
  await menu.getByRole('button',{name:'Version 2 Latest',exact:true}).waitFor()
  assert.equal(await menu.locator('.history-version').count(),2)
  await previous.click()
  await page.getByText('Viewing version 1 · Read-only',{exact:true}).waitFor()
  await page.locator('#body').getByRole('heading',{name:'Initial findings'}).waitFor()
  assert.equal(await page.locator('#editor').isVisible(),false)
  assert.equal(await page.getByRole('region',{name:'Suggestions',exact:true}).count(),0)
  assert.equal(await page.getByRole('button',{name:'Review update',exact:true}).isVisible(),false)
  assert.equal(await page.getByRole('button',{name:'Changes',exact:true}).isVisible(),false)
  await page.locator('#body').getByRole('heading',{name:'Initial findings'}).click()
  assert.equal(await page.getByRole('group',{name:'Document review actions'}).isVisible(),false)
  assert.equal(store('snapshot').version,2)

  await toggle.click()
  await menu.getByRole('button',{name:'Version 2 Latest',exact:true}).click()
  await openEditor()
  assert.equal(await editor.inputValue(),'Keep this unsaved draft')
  await cancelEditor()
  await openChanges(page)
  assert.equal(await preview.isChecked(),true)
  await viewDocument(page.getByRole('region',{name:'Review changes'}))

  await toggle.click()
  await previous.click()
  await page.getByText('Viewing version 1 · Read-only',{exact:true}).waitFor()
  const agentUpdate=store('suggest',{base:2,op:'history-agent',author:'codex',edits:[{target:'body',value:'## Agent findings\n\nCheck the retry policy.'}]})
  const tab=page.getByRole('button',{name:'Document',exact:true})
  await tab.getByText('Changes',{exact:true}).waitFor()
  await page.locator('#body').getByRole('heading',{name:'Initial findings'}).waitFor()
  await tab.click()
  const queue=page.getByRole('region',{name:'Review changes'})
  await queue.getByText(/Agent findings/).waitFor()
  await queue.getByRole('button',{name:'View document',exact:true}).click()
  await openEditor()
  assert.equal(await editor.inputValue(),'Keep this unsaved draft')
  await cancelEditor()
  await openChanges(page)
  assert.equal(await preview.isChecked(),true)
  assert.equal(await page.getByRole('checkbox',{name:'Preview suggestion '+agentUpdate.proposal_id}).isChecked(),false)
  assert.equal(store('snapshot').version,2)
  assert.equal(store('snapshot').fields.body,'## Verified findings\n\nThe queue required a restart.')
})

test('version history renders old diagram labels without interactive editing controls',async t=>{
  const {page,store}=await workspace(t)
  const edit=store('suggest',{base:2,op:'history-diagram',edits:[{target:'email_path',value:'Queued email'}]})
  store('apply',{head:2,ids:[edit.proposal_id]})
  await page.getByRole('button',{name:'Queued email',exact:true}).waitFor()
  const toggle=page.getByRole('button',{name:'Version history',exact:true})
  await toggle.click()
  await page.locator('#history-menu').getByRole('button',{name:'Version 2',exact:true}).click()
  await page.getByRole('img',{name:'Email events',exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'Email events',exact:true}).count(),0)
  assert.equal(await page.getByText('Drag to arrange',{exact:true}).isVisible(),false)
  await page.setViewportSize({width:1600,height:800})
  await page.getByRole('img',{name:'Email events',exact:true}).waitFor()
  await page.getByRole('button',{name:'Back to latest',exact:true}).click()
  await page.getByRole('button',{name:'Queued email',exact:true}).waitFor()
  assert.equal(store('snapshot').version,3)
})

const diagramFence=graph=>['```workspace-diagram',JSON.stringify(graph),'```'].join('\n')

test('flowchart shapes and styles survive canvas edits and document export',async t=>{
  const {page,store,state}=await workspace(t,false,{viewport:{width:1440,height:900}})
  store('create_document',{title:'Flow extensions',markdown:diagramFence(flowExtensions),op:'flow-extensions'})
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
  const figure=page.locator('#body [data-diagram-id="flow-extensions"]')
  const part=(scope,id)=>scope.locator('[data-diagram-element="'+id+'"]')
  const anchor=(scope,id)=>part(scope,id).locator('[data-diagram-anchor]')
  const wire=(scope,id)=>part(scope,id).locator('.workspace-diagram-wire')
  assert.equal(await figure.getAttribute('data-diagram-type'),'flow')
  assert.equal(await figure.getAttribute('data-diagram-editable'),'true')
  assert.equal(await anchor(figure,'check').evaluate(shape=>shape.tagName),'polygon')
  assert.equal(await anchor(figure,'start').getAttribute('rx'),'28')
  assert.equal(await wire(figure,'accepted').evaluate(el=>getComputedStyle(el).strokeDasharray),'5px, 4px')
  assert.equal(await wire(figure,'sync').getAttribute('marker-start'),await wire(figure,'sync').getAttribute('marker-end'))

  await figure.getByRole('button',{name:'Edit diagram Request validation'}).click()
  const editor=page.getByRole('dialog',{name:'Edit diagram · Request validation'})
  const nodeKind=editor.getByLabel('Node kind')
  const edgeStyle=editor.getByLabel('Edge style')
  await anchor(editor,'start').click()
  assert.equal(await nodeKind.inputValue(),'terminal')
  const diamond=anchor(editor,'check')
  const before=await diamond.getAttribute('points')
  const box=await diamond.boundingBox()
  const x=box.x+box.width/2,y=box.y+box.height/2
  await page.mouse.move(x,y)
  await page.mouse.down()
  await page.mouse.move(x+28,y+10,{steps:5})
  assert.notEqual(await diamond.getAttribute('points'),before)
  await page.mouse.up()
  await diamond.click()
  assert.equal(await nodeKind.inputValue(),'decision')
  await nodeKind.selectOption('service')
  assert.equal(await anchor(editor,'check').evaluate(shape=>shape.tagName),'rect')
  await nodeKind.selectOption('decision')
  await anchor(editor,'accepted').click()
  assert.equal(await edgeStyle.inputValue(),'dashed')
  await edgeStyle.selectOption('solid')
  assert.equal(await wire(editor,'accepted').evaluate(el=>getComputedStyle(el).strokeDasharray),'none')
  await edgeStyle.selectOption('bidirectional')
  assert.ok(await wire(editor,'accepted').getAttribute('marker-start'))
  await editor.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  const saved=JSON.parse(store('snapshot').fields.body.split('\n')[1])
  assert.equal(saved.nodes[1].kind,'decision')
  assert.notDeepEqual(saved.nodes[1].position,flowExtensions.nodes[1].position)
  assert.equal(saved.edges[1].style,'bidirectional')
  assert.ok(!Object.hasOwn(saved,'type'))

  let exported
  state.copyReview=content=>{exported=content}
  await openDocumentAction(page,'Export to Google Docs')
  const copy=page.getByRole('dialog',{name:'Copy for Google Docs'})
  await copy.getByRole('button',{name:'Copy version',exact:true}).click()
  await copy.getByText('Version 2 copied.',{exact:true}).waitFor()
  assert.match(exported.text,/Valid request\? ↔ Process request \(Accepted\)/)
  assert.match(exported.html,/data:image\/png;base64,iVBORw0KGgo/)
})

for (const [diagram,edgeId,groupIds] of [
  [deliverySequence,'submit',['client','api']],
  [deliveryState,'retry',['validated','recorded']],
]) {
  test(diagram.type+' diagrams support chat references, comments, marquee and Google Docs export',async t=>{
    const {page,store,state}=await workspace(t,false,{viewport:{width:1700,height:1100}})
    await setHarness(page,'codex')
    store('create_document',{title:'Diagram for review',markdown:diagramFence(diagram),op:diagram.id})
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    const figure=page.locator('#body [data-diagram-id="'+diagram.id+'"]')
    await figure.waitFor()
    assert.equal(await figure.getAttribute('data-diagram-editable'),'false')
    assert.equal(await figure.locator('[data-diagram-edit]').count(),0)
    const part=id=>figure.locator('[data-diagram-element="'+id+'"]')
    const anchor=id=>part(id).locator('[data-diagram-anchor]')
    const actions=page.getByRole('group',{name:'Document review actions'})
    const references=page.getByRole('list',{name:'Document references'})
    const editor=page.locator('#document-feedback')
    const edgeLabel=await part(edgeId).getAttribute('data-diagram-label')

    await anchor(edgeId).dblclick()
    await part(edgeId).press('F2')
    assert.equal(await page.getByRole('dialog',{name:/^Edit diagram/}).count(),0)
    assert.equal(await actions.getByRole('button',{name:'Suggest edit'}).isVisible(),false)
    assert.equal(await actions.getByRole('button',{name:'Move'}).isVisible(),false)
    await actions.getByRole('button',{name:'Add to chat',exact:true}).click()
    await references.getByText(edgeLabel,{exact:false}).waitFor()

    await part(edgeId).press('Enter')
    await actions.getByRole('button',{name:'Comment',exact:true}).click()
    const comment='Check the conditions for '+edgeLabel
    await editor.getByRole('textbox',{name:'Comment for the agent'}).fill(comment)
    await editor.getByRole('button',{name:'Save comment',exact:true}).click()
    await references.getByText(comment,{exact:true}).waitFor()

    await anchor(groupIds[0]).scrollIntoViewIfNeeded()
    const [first,last]=await Promise.all(groupIds.map(id=>anchor(id).boundingBox()))
    await page.mouse.move(first.x-6,first.y-6)
    await page.mouse.down()
    await page.mouse.move(last.x+last.width+6,last.y+last.height+6,{steps:9})
    await page.mouse.up()
    await actions.getByText(/components selected/).waitFor()
    for (const id of groupIds) assert.equal(await part(id).getAttribute('aria-pressed'),'true')
    await actions.getByRole('button',{name:'Comment',exact:true}).click()
    const groupComment='Review these components together.'
    await editor.getByRole('textbox',{name:'Comment for the agent'}).fill(groupComment)
    await editor.getByRole('button',{name:'Save comment',exact:true}).click()
    await references.getByText(groupComment,{exact:true}).waitFor()
    await page.reload()
    await references.getByText(groupComment,{exact:true}).waitFor()
    await references.getByText(comment,{exact:true}).waitFor()

    let exported
    state.copyReview=content=>{exported=content}
    await openDocumentAction(page,'Export to Google Docs')
    const copy=page.getByRole('dialog',{name:'Copy for Google Docs'})
    await copy.getByRole('button',{name:'Copy version',exact:true}).click()
    await copy.getByText('Version 1 copied.',{exact:true}).waitFor()
    assert.ok(exported.text.includes(edgeLabel))
    assert.match(exported.html,/data:image\/png;base64,iVBORw0KGgo/)
    await copy.getByRole('button',{name:'Close copy dialog'}).click()
    await page.getByRole('button',{name:'Send message',exact:true}).click()
    const submission=await state.accept(0)
    const single=submission.userItem.references.find(reference=>reference.anchor?.elementId===edgeId)
    const edge=(diagram.messages || diagram.transitions).find(item=>item.id===edgeId)
    assert.equal(single.anchor.diagramId,diagram.id)
    assert.equal(single.anchor.elementKind,diagram.type==='sequence'?'message':'transition')
    assert.ok(submission.prompt.includes(edge.from+' → '+edge.to))
    const group=submission.userItem.references.find(reference=>reference.anchor?.members)
    assert.equal(group.anchor.diagramId,diagram.id)
    assert.ok(groupIds.every(id=>group.anchor.members.some(member=>member.id===id)))
    state.complete(0)
    await page.locator('#stop').waitFor({state:'hidden'})
  })
}

for (const [kind,graph] of Object.entries(recordDiagrams)) {
  test(kind+' diagram references, comments, and Google Docs export use the document workflow',{timeout:30000},async t=>{
    const {page,store,state}=await workspace(t,false,{viewport:{width:1600,height:980}})
    store('create_document',{title:graph.title,markdown:diagramFence(graph),op:kind+'-review'})
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    const figure=page.locator('#body [data-diagram-id="'+graph.id+'"]')
    const actions=page.getByRole('group',{name:'Document review actions'})
    const editor=page.locator('#document-feedback')
    const references=page.getByRole('list',{name:'Document references'})
    const ids=kind==='er'?['account','account.id','bills']:['service','service.store','depends']
    const expectedKinds=kind==='er'?['entity','field','relation']:['class','member','relation']
    const part=id=>figure.locator('[data-diagram-element="'+id+'"]')
    const shape=id=>part(id).locator('[data-diagram-anchor]')
    assert.equal(await figure.getAttribute('data-diagram-editable'),'false')
    assert.equal(await figure.locator('[data-diagram-edit]').count(),0)

    for (const [index,id] of ids.entries()) {
      await shape(id).click()
      await actions.getByRole('button',{name:'Add to chat',exact:true}).waitFor()
      assert.equal(await part(id).getAttribute('data-diagram-kind'),expectedKinds[index])
      assert.equal(await part(id).getAttribute('aria-keyshortcuts'),null)
      assert.equal(await actions.getByRole('button',{name:'Suggest edit'}).isVisible(),false)
      assert.equal(await actions.getByRole('button',{name:'Move'}).isVisible(),false)
      await actions.getByRole('button',{name:'Add to chat',exact:true}).click()
    }
    await shape(ids[1]).dblclick()
    await part(ids[1]).press('F2')
    assert.equal(await page.getByRole('dialog',{name:/^Edit diagram/}).count(),0)
    await part(ids[1]).press('Enter')
    assert.equal(await part(ids[1]).getAttribute('aria-pressed'),'true')
    await actions.getByRole('button',{name:'Comment',exact:true}).click()
    const single='Clarify the purpose of this entry.'
    await editor.getByRole('textbox',{name:'Comment for the agent'}).fill(single)
    await editor.getByRole('button',{name:'Save comment',exact:true}).click()
    await references.getByText(single,{exact:true}).waitFor()

    const first=await shape(ids[0]).boundingBox()
    const second=await shape(ids[2]).boundingBox()
    await page.mouse.move(first.x-8,first.y-8)
    await page.mouse.down()
    await page.mouse.move(second.x+second.width+5,
      Math.max(second.y+second.height,first.y+first.height+36),{steps:10})
    await page.mouse.up()
    await actions.getByText(/components selected/).waitFor()
    for (const id of ids) assert.equal(await part(id).getAttribute('aria-pressed'),'true')
    assert.equal(await actions.getByRole('button',{name:'Suggest edit'}).isVisible(),false)
    await actions.getByRole('button',{name:'Comment',exact:true}).click()
    const group='Review the connection and the entries it refers to.'
    await editor.getByRole('textbox',{name:'Comment for the agent'}).fill(group)
    await editor.getByRole('button',{name:'Save comment',exact:true}).click()
    await references.getByText(group,{exact:true}).waitFor()

    let exported
    state.copyReview=content=>{exported=content}
    await openDocumentAction(page,'Export to Google Docs')
    const copy=page.getByRole('dialog',{name:'Copy for Google Docs'})
    await copy.getByRole('button',{name:'Copy version',exact:true}).click()
    await copy.getByText('Version 1 copied.',{exact:true}).waitFor()
    assert.match(exported.text,kind==='er'?/Customer account.*Receives/s:/BillingService.*implements InvoiceStore/s)
    assert.match(exported.html,/data:image\/png;base64,iVBORw0KGgo/)
    await page.keyboard.press('Escape')
    await page.getByRole('button',{name:'Send message',exact:true}).click()
    const submission=await state.accept(0)
    const sent=submission.userItem.references
    for (const [index,id] of ids.entries()) {
      assert.ok(sent.some(ref=>ref.anchor.elementId===id && ref.anchor.elementKind===expectedKinds[index]))
    }
    assert.ok(sent.some(ref=>ref.comment===single && ref.anchor.elementId===ids[1]))
    const members=sent.find(ref=>ref.anchor.members)?.anchor.members
    for (const id of ids) assert.ok(members.some(item=>item.id===id))
    const {from,to}=graph.relations.find(relation=>relation.id===ids[2])
    assert.deepEqual(members.find(item=>item.id===ids[2]),{kind:'relation',id:ids[2],
      label:graph.relations.find(relation=>relation.id===ids[2]).label,from,to})
    state.complete(0)
  })
}

for (const compact of [false,true]) {
  test('box-selects and reviews one diagram group in '+(compact?'compact':'desktop')+' Chrome',{timeout:20000},async t=>{
    const width=compact ? 420 : 1420
    const {page,store,state,seedLegacyDocument}=await workspace(t,false,{viewport:{width,height:900}})
    const harness=compact ? 'claude' : 'codex'
    await setHarness(page,harness)
    const graph={id:'delivery',title:'Delivery routing',nodes:[
      {id:'router',label:'Worker',kind:'terminal'},{id:'processor',label:'Worker',kind:'decision'},
      {id:'audit',label:'Audit log'},{id:'quarantine',label:'Quarantine'},{id:'ledger',label:'Ledger'},
    ],edges:[{id:'router',from:'router',to:'processor',label:'Dispatch'}],layout:{main_path:['router']}}
    const sibling={...graph,id:'retry',title:'Retry routing'}
    const markdown=diagramFence(graph)+'\n\nReview delivery and retries separately.\n\n'+diagramFence(sibling)
    const initial=seedLegacyDocument({title:'Delivery design',markdown,op:'diagram-group'}).proposal_id
    if (!compact) store('apply',{head:1,ids:[initial]})
    const version=compact ? 1 : 2
    await page.locator('#version').getByText(new RegExp('^Version '+version+'\\b')).waitFor()
    const figure=page.locator('#body [data-diagram-id="delivery"]')
    const stage=figure.locator('.workspace-diagram-stage')
    const member=(kind,id)=>figure.locator('[data-diagram-kind="'+kind+'"][data-diagram-element="'+id+'"]')
    const shape=(kind,id)=>member(kind,id).locator('[data-diagram-anchor]')
    const selected=()=>figure.locator('[aria-pressed="true"]').evaluateAll(parts=>
      parts.map(part=>part.dataset.diagramKind+':'+part.dataset.diagramElement))
    const expected=['edge:router','node:router','node:processor']
    const frame=figure.locator('.workspace-diagram-marquee')
    const actions=page.getByRole('group',{name:'Document review actions'})
    const editor=page.locator('#document-feedback')
    const references=page.getByRole('list',{name:'Document references'})
    const before=store('snapshot')

    if (compact) {
      await figure.getByText('Scroll sideways to see the full diagram').waitFor()
      await stage.hover()
      await page.mouse.wheel(210,0)
      await page.waitForFunction(()=>document.querySelector('#body .workspace-diagram-stage').scrollLeft>0)
      assert.equal(await frame.count(),0)
      await stage.evaluate(element=>{element.scrollLeft=0})
    }
    const first=await shape('node','router').boundingBox()
    const last=await shape('node','processor').boundingBox()
    const start={x:first.x-8,y:first.y-8}
    const end={x:last.x+last.width+8,y:last.y+last.height+8}
    const drag=async (from,to)=>{
      await page.mouse.move(from.x,from.y)
      await page.mouse.down()
      await page.mouse.move(to.x,to.y,{steps:8})
    }

    await drag(start,{x:start.x+8,y:start.y-7})
    assert.equal(await frame.count(),1)
    assert.deepEqual(await selected(),[])
    await page.mouse.up()
    await actions.waitFor({state:'hidden'})
    await drag(start,end)
    await frame.waitFor()
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await frame.waitFor({state:'detached'})
    assert.deepEqual(await selected(),[])
    assert.equal(await actions.isVisible(),false)
    assert.deepEqual(store('snapshot'),before)

    const shaft=await member('edge','router').locator('.workspace-diagram-wire').evaluate(wire=>{
      const {x,y}=wire.getPointAtLength(18).matrixTransform(wire.getScreenCTM())
      return {x,y}
    })
    await drag({x:shaft.x-20,y:shaft.y-4},{x:shaft.x+20,y:shaft.y+4})
    assert.deepEqual(await selected(),['edge:router'])
    await page.mouse.up()
    await actions.getByRole('button',{name:'Suggest edit',exact:true}).waitFor()
    await page.keyboard.press('Escape')

    await drag({x:first.x+15,y:first.y+15},end)
    assert.equal(await frame.count(),0)
    await figure.locator('.moving-node-target').waitFor()
    await page.keyboard.press('Escape')
    await page.mouse.up()
    assert.deepEqual(store('snapshot'),before)
    await shape('node','router').click()
    await actions.getByRole('button',{name:'Suggest edit',exact:true}).waitFor()
    assert.deepEqual(await selected(),['node:router'])
    await member('node','router').press('F2')
    const canvas=page.getByRole('dialog',{name:/^Edit diagram/})
    await canvas.getByRole('textbox',{name:'Node label',exact:true}).locator(':scope:focus').waitFor()
    await canvas.getByRole('button',{name:'Cancel',exact:true}).click()

    await drag(...(compact ? [end,start] : [start,end]))
    await frame.waitFor()
    assert.deepEqual(await selected(),expected)
    if (process.env.DOC12_SCREENSHOT_DIR) {
      await page.screenshot({path:join(process.env.DOC12_SCREENSHOT_DIR,'diagram-group-'+width+'-drag.png')})
    }
    await page.mouse.up()
    await frame.waitFor({state:'detached'})
    await actions.getByText('3 components selected',{exact:true}).waitFor()
    assert.deepEqual(await selected(),expected)
    assert.equal(await actions.getByRole('button',{name:'Suggest edit',exact:true}).count(),0)
    await actions.getByRole('button',{name:'Comment',exact:true}).click()
    await editor.getByRole('textbox',{name:'Comment for the agent'}).fill('Explain how these components share delivery ownership.')
    assert.deepEqual(await selected(),expected)
    if (process.env.DOC12_SCREENSHOT_DIR) {
      await page.screenshot({path:join(process.env.DOC12_SCREENSHOT_DIR,'diagram-group-'+width+'-editor.png')})
    }
    await editor.getByRole('button',{name:'Save comment',exact:true}).click()
    const showUnsent=page.getByRole('button',{name:'Show 1 unsent feedback item in chat',exact:true})
    if (compact && await showUnsent.isVisible()) await showUnsent.click()
    await page.getByText(/^Unsent · 1 comment/).waitFor()
    await page.reload()
    const edit=editor.getByRole('textbox',{name:'Edit unsent comment'})
    if (compact && await showUnsent.isVisible()) await showUnsent.click()
    await references.getByText('Explain how these components share delivery ownership.',{exact:true}).waitFor()
    if (compact) await references.getByRole('button',{name:'Find [@1] in document',exact:true}).click()
    await page.locator('.document-feedback-badge').waitFor()
    assert.equal(await page.locator('.document-reference-highlight').count(),3)
    assert.equal(await page.locator('.document-feedback-badge').count(),1)
    await shape('node','processor').click()
    await edit.waitFor()
    assert.deepEqual(await selected(),expected)
    const note='Describe who owns retries across this delivery group.'
    await edit.fill(note)
    await editor.getByRole('button',{name:'Save changes',exact:true}).click()
    if (compact && await showUnsent.isVisible()) await showUnsent.click()
    await references.getByText(note,{exact:true}).waitFor()
    await page.getByRole('button',{name:'Send message',exact:true}).click()
    const submission=await state.accept(0,{remote:'review-group'})
    assert.equal(submission.harness,harness)
    const [reference]=submission.userItem.references
    assert.equal(submission.userItem.references.length,1)
    assert.equal(reference.version,version)
    assert.equal(reference.baseProposalId,compact?initial:undefined)
    assert.equal(reference.anchor.diagramId,'delivery')
    assert.deepEqual(reference.anchor.members,[
      {kind:'edge',id:'router',label:'Dispatch',from:'router',to:'processor'},
      {kind:'node',id:'router',label:'Worker'},
      {kind:'node',id:'processor',label:'Worker'},
    ])
    assert.match(submission.prompt,new RegExp('Comment on Document \\(diagram delivery, group of 3 components, version '+version+'\\b'))
    assert.ok(submission.prompt.includes('Comment ID: '+reference.id))
    assert.equal(submission.prompt.includes('base_proposal_id: '+initial),compact)
    assert.ok(submission.prompt.includes('Selected diagram group members:\n- edge router "Dispatch" (from router to processor)\n- node router "Worker"\n- node processor "Worker"'))
    assert.ok(submission.prompt.endsWith(note))
    state.complete(0,[{kind:'assistant',id:'reply',text:'I have proposed the ownership clarification.'}])
    await page.locator('#stop').waitFor({state:'hidden'})

    if (compact) store('apply',{head:1,ids:[initial]})
    const renamed={...graph,nodes:graph.nodes.map(node=>node.id==='router'?{...node,label:'Delivery coordinator'}:node)}
    const reply='The coordinator owns delivery retries.'
    const updated=store('suggest',{base:2,op:'group-reply',author:harness,edits:[
      {target:'body',value:markdown.replace(diagramFence(graph),diagramFence(renamed))},
    ],comment_replies:[{comment_id:reference.id,reply}]}).proposal_id
    store('apply',{head:2,ids:[updated]})
    await page.reload()
    if (compact) {
      await page.locator('.document:visible,.document-button:visible').first().waitFor()
      if (!await page.locator('.document').isVisible()) await page.locator('.document-button').click()
    }
    const marker=page.getByRole('button',{name:/Read addressed comment on 3 diagram components/})
    const peek=page.getByRole('dialog',{name:'Comment thread',exact:true})
    await marker.click()
    await peek.getByText(reply,{exact:true}).waitFor()
    await peek.getByText(note,{exact:true}).waitFor()
    assert.deepEqual(await selected(),expected)
    assert.equal(await member('node','router').getAttribute('data-diagram-label'),'Delivery coordinator')
    assert.equal(await page.locator('#body [data-diagram-id="retry"] [aria-pressed="true"]').count(),0)
    if (process.env.DOC12_SCREENSHOT_DIR) {
      await page.screenshot({path:join(process.env.DOC12_SCREENSHOT_DIR,'diagram-group-'+width+'-reply.png')})
    }
    if (!compact) {
      const removed={...renamed,nodes:renamed.nodes.filter(node=>node.id!=='processor'),edges:[],layout:{}}
      const removal=store('suggest',{base:3,op:'group-removal',author:harness,edits:[
        {target:'body',value:markdown.replace(diagramFence(graph),diagramFence(removed))},
      ]}).proposal_id
      store('apply',{head:3,ids:[removal]})
      await page.locator('#version').getByText('Version 4',{exact:true}).waitFor()
      await marker.waitFor({state:'hidden'})
      await page.getByRole('button',{name:'Comments',exact:true}).click()
      const comments=page.getByRole('region',{name:'Comments'})
      await comments.getByText('Diagram group members removed',{exact:true}).waitFor()
      await comments.getByText(reply,{exact:true}).waitFor()
      assert.equal(await comments.getByRole('button',{name:'Show in document',exact:true}).count(),0)
    }
  })
}

test('invoice diagram benchmark preserves the review loop and remains selectable at both widths',async t=>{
  const {page,store}=await workspace(t,false)
  const bypass={...invoiceDiagram,edges:[...invoiceDiagram.edges,
    {id:'bypass',from:'clerk',to:'publish',label:'Publish corrected fields'}]}
  const failures=graph=>Object.entries(scoreInvoiceDiagram(graph)).filter(([,passed])=>!passed).map(([fact])=>fact)
  assert.deepEqual(failures(invoiceDiagram),[])
  assert.deepEqual(failures(bypass),['Validation gates every route to publication from upload or review'])

  await page.setViewportSize({width:1320,height:920})
  store('create_document',{title:'Invoice benchmark',markdown:diagramFence(invoiceDiagram),op:'invoice-benchmark'})
  const figure=page.locator('#body [data-diagram-id="invoice-workflow"]')
  const edge=figure.getByRole('button',{name:'Corrected fields',exact:true})
  const stage=figure.locator('.workspace-diagram-stage')
  const actions=page.getByRole('group',{name:'Document review actions'})
  const overlaps=await figure.evaluate(element=>{
    const shapes=[...element.querySelectorAll('.workspace-diagram-node-box,.workspace-diagram-edge-badge')]
      .map(shape=>({bounds:shape.getBBox(),label:shape.parentElement.dataset.diagramLabel}))
    return shapes.flatMap(({bounds:a,label},index)=>shapes.slice(index+1)
      .filter(({bounds:b})=>a.x<b.x+b.width && b.x<a.x+a.width && a.y<b.y+b.height && b.y<a.y+a.height)
      .map(other=>label+' / '+other.label))
  })
  assert.deepEqual(overlaps,[],'Diagram boxes and edge labels have distinct space')
  await edge.scrollIntoViewIfNeeded()
  const shaft=await edge.locator('.workspace-diagram-edge-hit').evaluate(path=>{
    const matrix=path.getScreenCTM(), length=path.getTotalLength()
    for (let distance=12;distance<length-12;distance+=4) {
      const point=path.getPointAtLength(distance).matrixTransform(matrix)
      if (document.elementFromPoint(point.x,point.y)===path) return {x:point.x,y:point.y}
    }
    return null
  })
  assert.ok(shaft,'An exposed portion of the return edge is clickable')
  await page.mouse.click(shaft.x,shaft.y)
  await actions.getByRole('button',{name:'Comment',exact:true}).waitFor()
  assert.equal(await edge.getAttribute('aria-pressed'),'true')

  await page.keyboard.press('Escape')
  await page.setViewportSize({width:360,height:850})
  assert.ok(await stage.evaluate(element=>element.scrollWidth>element.clientWidth))
  await figure.getByText('Scroll sideways to see the full diagram',{exact:true}).waitFor()
  await figure.getByRole('button',{name:'Scroll diagram right',exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('#body .workspace-diagram-stage').scrollLeft>0)
  await edge.press('Enter')
  await actions.getByRole('button',{name:'Comment',exact:true}).waitFor()
  assert.equal(await edge.getAttribute('aria-pressed'),'true')
})

test('diagram layout hints align the main path and keep declared returns selectable', async t=>{
  const {page,store}=await workspace(t,false)
  const nodes=[['upload','Upload'],['extract','Extract'],['validate','Validate'],['review','Clerk review'],['publish','Publish']]
    .map(([id,label])=>({id,label}))
  const edges=[['prepare','upload','extract','Stored invoice'],['check','extract','validate','Extracted record'],
    ['flagged','validate','review','No'],['approved','validate','publish','Yes'],['recheck','review','validate','Corrected fields']]
    .map(([id,from,to,label])=>({id,from,to,label}))
  const main_path=['prepare','check','approved']
  const baseline={id:'baseline',title:'Default layout',nodes,edges}
  const empty={...baseline,id:'empty',title:'Empty hints',layout:{main_path:[],return_edges:[]}}
  const hinted={...baseline,id:'hinted',title:'Invoice approval',layout:{main_path,return_edges:['recheck','audit']},
    edges:[...edges,{id:'audit',from:'publish',to:'review',label:'Audit review'}]}
  const cyclic={...baseline,id:'cyclic',nodes:[...nodes].reverse(),layout:{main_path},
    edges:edges.map(edge=>edge.id==='recheck'?{...edge,to:'extract'}:edge)}
  store('create_document',{title:'Invoice layouts',markdown:[hinted,baseline,empty,cyclic].map(diagramFence).join('\n\n'),op:'layout-hints'})
  const figure=id=>page.locator('#body [data-diagram-id="'+id+'"]')
  const geometry=id=>figure(id).evaluate(el=>{
    const boxes=[...el.querySelectorAll('.workspace-diagram-node-box')].map(box=>({id:box.parentNode.dataset.diagramElement,
      x:box.x.baseVal.value,top:box.y.baseVal.value,right:box.x.baseVal.value+box.width.baseVal.value}))
    const paths=[...el.querySelectorAll('.workspace-diagram-wire')].map(path=>{
      const bounds=path.getBBox(), start=path.getPointAtLength(0), end=path.getPointAtLength(path.getTotalLength())
      return {id:path.parentNode.dataset.diagramElement,d:path.getAttribute('d'),right:bounds.x+bounds.width,start:start.y,end:end.y}
    })
    return {boxes,paths}
  })
  const defaults=await geometry('baseline')
  assert.deepEqual(await geometry('empty'),defaults)
  const main=['upload','extract','validate','publish']
  assert.ok(new Set(defaults.boxes.filter(box=>main.includes(box.id)).map(box=>box.x)).size>1)
  const guided=await geometry('hinted')
  assert.equal(new Set(guided.boxes.filter(box=>main.includes(box.id)).map(box=>box.x)).size,1)
  const loop=await geometry('cyclic')
  const flow=main.map(id=>loop.boxes.find(box=>box.id===id).top)
  assert.ok(flow.every((top,index)=>index===0 || top>flow[index-1]))
  const returns=guided.paths.find(path=>path.id==='recheck')
  assert.ok(returns.start>returns.end,'Return points from review back to validation')
  assert.ok(returns.right>Math.max(...guided.boxes.map(box=>box.right)),'Return runs outside the box columns')
  const audit=guided.paths.find(path=>path.id==='audit')
  assert.equal(audit.start,audit.end,'A declared return between peers still renders')
  const edge=figure('hinted').getByRole('button',{name:'Corrected fields',exact:true})
  await edge.locator('[data-diagram-anchor]').click()
  await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Comment',exact:true}).waitFor()
  assert.equal(await edge.getAttribute('aria-pressed'),'true')
})

test('inline diagram references retain their exact node and edge across review, reload and history',{timeout:20000},async t=>{
  const {page,store,state}=await workspace(t,false)
  await page.setViewportSize({width:1320,height:900})
  const delivery={id:'delivery',title:'Event delivery',nodes:[
    {id:'router',label:'Router'},{id:'email',label:'Email worker'},{id:'webhook',label:'Webhook worker'},
  ],edges:[
    {id:'route',from:'router',to:'email',label:'Deliver'},{id:'webhook-route',from:'router',to:'webhook'},
  ]}
  const recovery={...delivery,id:'recovery',title:'Event recovery'}
  const example='~~~markdown\n'+diagramFence({...delivery,id:'example'})+'\n~~~'
  const before=['## Delivery routing','Router',diagramFence(delivery),'## Failure recovery',diagramFence(recovery),example].join('\n\n')
  store('create_document',{title:'Delivery strategy',markdown:before,op:'structured-diagram'})
  const body=page.locator('#body')
  const figure=id=>body.locator('.workspace-diagram[data-diagram-id="'+id+'"]')
  const node=id=>figure(id).locator('[data-diagram-kind="node"][data-diagram-element="router"]')
  const edge=id=>figure(id).locator('[data-diagram-kind="edge"][data-diagram-element="route"]')
  const clickPart=element=>element.locator('[data-diagram-anchor]').click()
  const actions=page.getByRole('group',{name:'Document review actions'})
  const references=page.getByRole('list',{name:'Document references'})
  const editor=page.locator('#selection-review')
  const feedback=page.locator('#document-feedback')

  await figure('delivery').waitFor()
  assert.equal(await body.getAttribute('role'),'group')
  assert.equal(await figure('example').count(),0)
  await node('delivery').press('Space')
  assert.equal(await node('delivery').getAttribute('aria-pressed'),'true')
  assert.equal(await actions.getByRole('button',{name:'Comment',exact:true}).evaluate(el=>el===document.activeElement),true)
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  await feedback.getByRole('textbox',{name:'Comment for the agent'}).fill('Explain why the router owns fan-out.')
  assert.equal(await node('delivery').getAttribute('aria-pressed'),'true')
  await feedback.getByRole('button',{name:'Save comment',exact:true}).click()
  assert.equal(await node('delivery').getAttribute('aria-pressed'),'false')
  await references.getByText('Explain why the router owns fan-out.',{exact:true}).waitFor()
  await clickPart(node('delivery'))
  await feedback.getByRole('textbox',{name:'Edit unsent comment'}).waitFor()
  assert.equal(await node('delivery').getAttribute('aria-pressed'),'true')
  await feedback.getByRole('button',{name:'Cancel comment',exact:true}).click()
  assert.equal(await node('delivery').getAttribute('aria-pressed'),'false')

  await body.locator('p').getByText('Router',{exact:true}).click()
  await actions.getByRole('button',{name:'Add to chat',exact:true}).click()
  await references.getByRole('button',{name:'Find [@2] in document',exact:true}).click()
  assert.equal(await body.evaluate(el=>el===document.activeElement),true)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Compare both paths using the notes.')
  await prompt.evaluate(el=>el.setSelectionRange(8,8))
  await clickPart(edge('recovery'))
  await actions.getByRole('button',{name:'Add to chat',exact:true}).click()
  assert.equal(await prompt.inputValue(),'Compare [@3] both paths using the notes.')
  await clickPart(edge('delivery'))
  await actions.getByRole('button',{name:'Suggest edit',exact:true}).click()
  const label=editor.getByRole('textbox',{name:'Edit edge label',exact:true})
  assert.equal(await label.inputValue(),'Deliver')
  await label.fill('Dispatch email')
  assert.equal(await edge('delivery').getAttribute('aria-pressed'),'true')
  await editor.getByRole('button',{name:'Save suggestion',exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('[data-diagram-id="delivery"] [data-diagram-element="route"]')?.dataset.diagramLabel==='Dispatch email')

  await page.reload()
  const queued=references.getByRole('button',{name:/Edit unsent suggestion: Suggestion \d+ · Edge label/})
  await queued.click()
  assert.equal(await label.inputValue(),'Dispatch email')
  assert.equal(await edge('delivery').getAttribute('aria-pressed'),'true')
  await label.fill('Queue email')
  await editor.getByRole('button',{name:'Save changes',exact:true}).click()
  await edge('delivery').getByText('Queue email',{exact:true}).waitFor()
  assert.equal(await edge('recovery').getAttribute('data-diagram-label'),'Deliver')
  const staged=store('snapshot').pending.find(item=>item.author==='You')
  const updated={...delivery,edges:[{...delivery.edges[0],label:'Queue email'},delivery.edges[1]]}
  assert.equal(staged.edits[0].value,before.replace(diagramFence(delivery),diagramFence(updated)))

  await page.getByRole('button',{name:'Send message',exact:true}).click()
  const {prompt:sent}=await state.accept(0,{remote:'thread'})
  const outgoing=sent
  assert.match(outgoing,/Comment on Document \(diagram delivery, node router, version 1\) · Comment ID:/)
  assert.match(outgoing,/Reference to Document \(diagram recovery, edge route \(router → email\), version 1\)\n> Deliver/)
  assert.match(outgoing,/Suggestion for Document \(diagram delivery, edge route, suggestion \d+, base version 1\)[\s\S]*Change the edge label to "Queue email"\./)
  state.complete(0)
  await page.locator('#stop').waitFor({state:'hidden'})

  const changes=page.getByRole('button',{name:'Changes',exact:true})
  await changes.click()
  const queue=page.getByRole('region',{name:'Review changes'})
  await queue.locator('.added').getByRole('img',{name:'Event delivery'}).waitFor()
  assert.equal(await queue.locator('.workspace-diagram [role=button]').count(),0)
  const source=queue.getByRole('button',{name:'Markdown source',exact:true})
  await source.click()
  await queue.getByText(/"label":"Queue email"/).waitFor()
  assert.equal(await queue.locator('.workspace-diagram').count(),0)
  await source.click()
  await queue.getByRole('button',{name:'Accept',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  assert.equal(store('snapshot').fields.body,staged.edits[0].value)

  const versionHistory=page.getByRole('button',{name:'Version history',exact:true})
  await versionHistory.click()
  await page.getByRole('button',{name:'Version 1',exact:true}).click()
  await body.getByRole('img',{name:'Event delivery'}).waitFor()
  assert.equal(await node('delivery').getAttribute('role'),null)
  assert.equal(await edge('delivery').getAttribute('data-diagram-label'),'Deliver')
  await clickPart(edge('delivery'))
  assert.equal(await actions.isVisible(),false)
  await page.locator('#history-latest').click()
  await node('delivery').waitFor()

  const after={...updated,nodes:[{...updated.nodes[0],label:'Dispatch router'},...updated.nodes.slice(1)]}
  const commentId=outgoing.match(/Comment ID: ([a-f0-9-]{36})/)[1]
  store('suggest',{base:2,op:'rename-graph-node',author:'codex',edits:[
    {target:'body',value:staged.edits[0].value.replace(diagramFence(updated),diagramFence(after))}
  ],comment_replies:[{comment_id:commentId,reply:'Clarified dispatch ownership.'}]})
  await changes.click()
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 3 saved.',{exact:true}).waitFor()
  await page.reload()
  const marker=page.getByRole('button',{name:'Read addressed comment on Router',exact:true})
  const peek=page.getByRole('dialog',{name:'Comment thread',exact:true})
  await marker.click()
  await peek.getByText('Clarified dispatch ownership.',{exact:true}).waitFor()
  assert.equal(await node('delivery').getAttribute('aria-pressed'),'true')
  await peek.getByRole('button',{name:'All comments',exact:true}).click()
  const comments=page.getByRole('region',{name:'Comments'})
  await comments.getByText('Clarified dispatch ownership.',{exact:true}).waitFor()
  await comments.getByRole('button',{name:'Show in document',exact:true}).click()
  assert.equal(await node('delivery').getAttribute('data-diagram-label'),'Dispatch router')
  assert.equal(await node('delivery').evaluate(el=>el===document.activeElement),true)
  assert.equal(await node('recovery').getAttribute('data-diagram-label'),'Router')

  const titleChange=store('suggest',{base:3,op:'update-title-after-reply',author:'codex',edits:[
    {target:'title',value:'Delivery strategy and recovery'}
  ]})
  store('apply',{head:3,ids:[titleChange.proposal_id]})
  await page.locator('#version').getByText('Version 4',{exact:true}).waitFor()
  await marker.click()
  await peek.getByText('Codex · Version 3',{exact:true}).waitFor()
  await peek.getByRole('button',{name:'Close comment preview',exact:true}).click()
  await versionHistory.click()
  await page.getByRole('button',{name:'Version 3',exact:true}).click()
  await marker.click()
  await peek.getByText('Clarified dispatch ownership.',{exact:true}).waitFor()
  assert.equal(await node('delivery').getAttribute('aria-pressed'),null)
  assert.equal(await peek.getByRole('button',{name:'Resolve',exact:true}).count(),0)
  await page.locator('#history-latest').click()
  await peek.waitFor({state:'hidden'})

  const removed={...after,nodes:after.nodes.slice(1),edges:[]}
  store('suggest',{base:4,op:'remove-graph-node',author:'codex',edits:[
    {target:'body',value:store('snapshot').fields.body.replace(diagramFence(after),diagramFence(removed))}
  ]})
  await changes.click()
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 5 saved.',{exact:true}).waitFor()
  assert.equal(await marker.isVisible(),false)
  await page.getByRole('button',{name:'Comments',exact:true}).click()
  await comments.getByText('Diagram element removed',{exact:true}).waitFor()
  assert.equal(await comments.getByRole('button',{name:'Show in document',exact:true}).count(),0)
})

test('an unnamed edge can be labeled in the first document preview',{timeout:10000},async t=>{
  const {page,store,seedLegacyDocument}=await workspace(t,false)
  const graph={id:'initial',nodes:[{id:'start',label:'Start'},{id:'end',label:'End'}],
    edges:[{id:'next',from:'start',to:'end'}]}
  seedLegacyDocument({title:'Untitled edge',markdown:diagramFence(graph).replaceAll('\n',' \t\r\n')+' \t',op:'initial-structured-diagram'})
  const edge=page.locator('#body [data-diagram-kind="edge"][data-diagram-element="next"]')
  await edge.press('Enter')
  await page.getByRole('group',{name:'Document review actions'}).getByRole('button',{name:'Suggest edit',exact:true}).click()
  const editor=page.locator('#selection-review')
  const label=editor.getByRole('textbox',{name:'Edit edge label',exact:true})
  assert.equal(await label.inputValue(),'')
  await label.fill('Continue')
  await editor.getByRole('button',{name:'Save suggestion',exact:true}).click()
  await edge.getByText('Continue',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Changes',exact:true}).click()
  const queue=page.getByRole('region',{name:'Review changes'})
  const edited=queue.getByRole('article').filter({has:page.getByText('Continue',{exact:true})})
  await edited.getByRole('button',{name:'Accept',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  const expected=diagramFence({...graph,edges:[{...graph.edges[0],label:'Continue'}]})
    .replace('\n',' \t\r\n').replace('\n```','\r\n``` \t')
  assert.equal(store('snapshot').fields.body,expected)
  assert.deepEqual(store('snapshot').pending,[])
  assert.equal(await page.getByText(/Unsent.*suggestion/).count(),0)
  assert.equal(await page.getByRole('button',{name:/Edit unsent suggestion/}).count(),0)
})

test('a committed suggestion linked in chat becomes a reference and leaves other feedback intact',async t=>{
  const {page,store}=await workspace(t,false)
  const markdown='## Delivery guardrails\n\nThe worker sends webhooks every minute.'
  store('create_document',{title:'Delivery',markdown,op:'retire-create'})
  await page.locator('#artifact-title').getByText('Delivery',{exact:true}).waitFor()
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
  const actions=page.getByRole('group',{name:'Document review actions'})
  const editor=page.locator('#selection-review')
  const heading=page.getByRole('heading',{name:'Delivery guardrails',exact:true})
  await heading.click()
  await actions.getByRole('button',{name:'Suggest edit',exact:true}).click()
  await editor.getByRole('textbox').fill('Webhook guardrails')
  await editor.getByRole('button',{name:'Save suggestion',exact:true}).click()
  await page.getByRole('button',{name:/Edit unsent suggestion:/}).waitFor()
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Keep [@1] as context for the next question.')
  await page.locator('#body p').click()
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  const feedback=page.locator('#document-feedback')
  await feedback.getByRole('textbox').fill('Check the frequency after applying [@1].')
  await feedback.getByRole('button',{name:'Save comment',exact:true}).click()
  const queue=page.getByRole('region',{name:'Review changes'})
  await page.getByRole('button',{name:'Changes',exact:true}).click()
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  const references=page.getByRole('list',{name:'Document references'})
  await references.getByRole('button',{name:/Insert \[@1\] for/}).waitFor()
  assert.equal(await page.getByRole('button',{name:/Edit unsent suggestion/}).count(),0)
  assert.equal(await prompt.inputValue(),'Keep [@1] as context for the next question.')
  assert.match(await page.locator('#chat-review-queue').textContent(),/Unsent · 1 comment/)
  await page.reload()
  await references.getByRole('button',{name:/Edit unsent comment: Check the frequency/}).click()
  assert.equal(await feedback.getByRole('textbox').inputValue(),'Check the frequency after applying [@1].')
})

for (const touch of [false,true]) {
  test('first diagram box stays at its '+(touch?'touch':'pointer')+' placement in the editor',async t=>{
    const {page,store}=await workspace(t,false,{
      viewport:{width:touch?390:1360,height:900},
      hasTouch:touch,
    })
    const graph={id:'delivery',title:'Delivery path',nodes:[{id:'api',label:'Delivery API',kind:'service'}],edges:[]}
    const slightOverflow={...graph,id:'minor-overflow',title:'Minor overflow',nodes:[{...graph.nodes[0],position:[295,58]}]}
    const markdown=touch ? diagramFence(graph)+'\n\n'+diagramFence(slightOverflow) : diagramFence(graph)
    store('create_document',{title:'Delivery flow',markdown,op:'first-box-placement'})
    const figure=page.locator('#body [data-diagram-id="delivery"]')
    const editor=page.getByRole('dialog',{name:'Edit diagram · Delivery path'})
    const button=(label,scope=editor)=>scope.getByRole('button',{name:label,exact:true})
    const stage=editor.locator('.workspace-diagram-stage')
    const label=editor.getByRole('textbox',{name:'Node label'})
    const shots=process.env.DIAGRAM_PLACEMENT_SCREENSHOTS
    const capture=async name=>{
      if (shots) await page.screenshot({path:join(shots,(touch?'touch-':'desktop-')+name+'.png')})
    }
    const near=(actual,expected)=>
      assert.ok(Math.abs(actual.x-expected.x)<=1 && Math.abs(actual.y-expected.y)<=1,
        JSON.stringify({actual,expected}))
    const center=async locator=>{
      const {x,y,width,height}=await locator.boundingBox()
      return {x:x+width/2,y:y+height/2}
    }

    for (const gesture of touch ? ['tap'] : ['click','drag','edge','collision']) {
      await button('Edit diagram Delivery path',figure).click()
      if (touch) {
        await button('Connect').tap()
        await button('Delivery API').tap()
        await editor.getByText('Choose a destination box, or use Select to cancel.',{exact:true}).waitFor()
        await capture('cancel-connection')
        await button('Select').tap()
        assert.equal(await editor.locator('[data-diagram-kind="edge"]').count(),0)
        await button('Add box').tap()
        await editor.getByText('Tap or drag on empty canvas to place a box.',{exact:true}).waitFor()
      } else await button('Add box').click()
      const bounds=await stage.evaluate(el=>{
        const {left,top}=el.getBoundingClientRect()
        return {left,top,right:left+el.clientWidth,bottom:top+el.clientHeight}
      })
      const point={x:bounds.right-240,y:bounds.top+168}
      if (touch || gesture==='collision') point.x=(bounds.left+bounds.right)/2
      if (gesture==='collision') point.y=bounds.top+90
      if (gesture==='edge') {
        point.x=bounds.left+5
        point.y=bounds.bottom-5
      }
      let placed=point
      if (touch) {
        await page.touchscreen.tap(point.x,point.y)
      } else {
        const drag=gesture==='drag'
        await page.mouse.move(point.x-(drag?22:0),point.y-(drag?15:0))
        await page.mouse.down()
        if (drag) await page.mouse.move(point.x+22,point.y+15,{steps:5})
        const outline=editor.locator('.diagram-draw-box')
        placed=await center(outline)
        if (gesture==='collision') assert.ok(placed.y>point.y)
        else if (gesture!=='edge') near(placed,point)
        const fullOutline=await outline.boundingBox()
        assert.ok(fullOutline.x>=bounds.left && fullOutline.x+fullOutline.width<=bounds.right)
        assert.ok(await outline.evaluate(el=>{
          const {left,right,top,bottom}=el.getBoundingClientRect()
          return [left+2,right-2].every(x=>[top+8,bottom-8].every(y=>document.elementFromPoint(x,y)===el.ownerSVGElement))
        }))
        await capture(gesture+'-preview')
        await page.mouse.up()
      }
      await label.waitFor()
      const newBox=editor.locator('[data-diagram-kind="node"][aria-pressed="true"] [data-diagram-anchor]')
      near(await center(newBox),placed)
      near(await center(label),placed)
      if (touch) assert.equal(await button('Scroll diagram right').isVisible(),false)
      await capture(gesture+'-label')
      await label.fill('Delivery queue')
      await label.press('Enter')
      near(await center(newBox),placed)
      if (touch) {
        await editor.getByText('Drag to move the box. Use Rename to edit its label.',{exact:true}).waitFor()
        await capture('rename')
        await button('Rename').tap()
        await label.waitFor()
        assert.equal(await label.inputValue(),'Delivery queue')
        await button('Cancel').tap()
      } else await button('Cancel').click()
      await editor.waitFor({state:'hidden'})
    }
    if (touch) {
      await button('Edit diagram Minor overflow',page).tap()
      const narrow=page.getByRole('dialog',{name:'Edit diagram · Minor overflow'})
      const excess=await narrow.locator('.workspace-diagram-stage').evaluate(el=>el.scrollWidth-el.clientWidth)
      assert.equal(excess,2,'The fixture must overflow by exactly two CSS pixels')
      assert.equal(await narrow.getByText('Scroll sideways to see the full diagram').isVisible(),false)
      await capture('minor-overflow')
    }
  })
}

test('a webhook diagram exposes overflow, clear ports and full selected labels',async t=>{
  const {page,store}=await workspace(t,false)
  await page.setViewportSize({width:1310,height:900})
  const long='Permanent error or retry budget exhausted before successful delivery'
  const diagram={id:'webhooks',title:'Outbound webhook delivery',nodes:[
    {id:'api',label:'Events API'},{id:'outbox',label:'Transactional outbox'},
    {id:'worker',label:'Delivery worker'},{id:'retry',label:'Exponential retry scheduler'},
    {id:'sink',label:'Customer endpoint'},{id:'dlq',label:'Dead-letter queue'},
  ],edges:[
    {id:'record',from:'api',to:'outbox',label:'Save event'},
    {id:'publish',from:'outbox',to:'worker',label:'Publish ready delivery'},
    {id:'send',from:'worker',to:'sink',label:'Signed HTTP POST'},
    {id:'success',from:'sink',to:'worker',label:'Acknowledge delivery'},
    {id:'schedule',from:'worker',to:'retry',label:'Transient error'},
    {id:'retry',from:'retry',to:'worker',label:'Next attempt'},
    {id:'exhaust',from:'worker',to:'dlq',label:long},
    {id:'replay',from:'dlq',to:'outbox',label:'Replay after operator repair'},
  ]}
  store('create_document',{title:'Reliable webhooks',markdown:diagramFence(diagram),op:'qa-webhook-diagram'})
  const figure=page.locator('#body .workspace-diagram')
  await figure.getByText('Outbound webhook delivery',{exact:true}).waitFor()
  const stage=figure.locator('.workspace-diagram-stage')
  assert.ok(await stage.evaluate(el=>el.clientWidth>0))
  const outgoingPorts=await figure.locator('[data-diagram-element="send"],[data-diagram-element="exhaust"]').evaluateAll(elements=>
    elements.map(el=>el.querySelector('.workspace-diagram-wire').getAttribute('d').match(/^M [^ ]+ [^ ]+/)[0]))
  assert.equal(new Set(outgoingPorts).size,2)
  const sharpestTurn=await figure.locator('[data-diagram-element="replay"] .workspace-diagram-wire').evaluate(wire=>{
    let largest=0
    const length=wire.getTotalLength()
    for (let distance=2;distance<length-2;distance+=2) {
      const before=wire.getPointAtLength(distance-2)
      const at=wire.getPointAtLength(distance)
      const after=wire.getPointAtLength(distance+2)
      const incoming=Math.atan2(at.y-before.y,at.x-before.x)
      const outgoing=Math.atan2(after.y-at.y,after.x-at.x)
      const difference=outgoing-incoming
      largest=Math.max(largest,Math.abs(Math.atan2(Math.sin(difference),Math.cos(difference))))
    }
    return largest
  })
  assert.ok(sharpestTurn<Math.PI/6,'The replay edge turns gradually into and out of the outside lane')
  const crossing=await figure.evaluate(element=>{
    const visible=element.querySelector('.workspace-diagram-stage').getBoundingClientRect()
    const edges=[...element.querySelectorAll('[data-diagram-kind="edge"]')]
    for (const [index,edge] of edges.entries()) {
      const badge=edge.querySelector('[data-diagram-anchor]').getBoundingClientRect()
      for (const other of edges.slice(index+1)) {
        const wire=other.querySelector('.workspace-diagram-wire')
        const transform=wire.getScreenCTM()
        const length=wire.getTotalLength()
        for (let distance=0;distance<length;distance+=2) {
          const {x,y}=wire.getPointAtLength(distance).matrixTransform(transform)
          if (x>Math.max(badge.left+6,visible.left) && x<Math.min(badge.right-6,visible.right)
            && y>Math.max(badge.top+5,visible.top) && y<Math.min(badge.bottom-5,visible.bottom,innerHeight)) {
            return {x,y,id:edge.dataset.diagramElement}
          }
        }
      }
    }
    return null
  })
  assert.ok(crossing,'The fixture must cross a previously drawn edge badge')
  await page.mouse.click(crossing.x,crossing.y)
  const crossedBadge=figure.locator('[data-diagram-element="'+crossing.id+'"]')
  assert.equal(await crossedBadge.getAttribute('aria-pressed'),'true')
  const exhausted=figure.getByRole('button',{name:long,exact:true})
  assert.equal(await exhausted.getAttribute('data-diagram-truncated'),'')
  await exhausted.press('Enter')
  await page.getByRole('group',{name:'Document review actions'}).getByText(long,{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await page.setViewportSize({width:420,height:800})
  const hint=figure.getByText('Scroll sideways to see the full diagram',{exact:true})
  await hint.waitFor()
  assert.equal(await stage.getAttribute('tabindex'),'0')
  const above=await hint.evaluate(el=>el.getBoundingClientRect().bottom<=el.parentElement.nextElementSibling.getBoundingClientRect().top)
  assert.ok(above)
  const left=figure.getByRole('button',{name:'Scroll diagram left',exact:true})
  const right=figure.getByRole('button',{name:'Scroll diagram right',exact:true})
  assert.equal(await left.isDisabled(),true)
  assert.equal(await right.isEnabled(),true)
  await right.click()
  await page.waitForFunction(()=>document.querySelector('#body .workspace-diagram-stage').scrollLeft>0)
  await left.locator(':scope:enabled').waitFor()
  await stage.evaluate(el=>{el.scrollLeft=el.scrollWidth})
  await right.locator(':scope:disabled').waitFor()
  assert.equal(await left.isEnabled(),true)
  await stage.evaluate(el=>{el.scrollLeft=0})
  await left.locator(':scope:disabled').waitFor()
  assert.equal(await right.isEnabled(),true)
  await stage.focus()
  await page.keyboard.press('ArrowRight')
  await page.waitForFunction(()=>document.querySelector('#body .workspace-diagram-stage').scrollLeft>0)
})

test('reviewing the revised first draft saves the target edit and agent reply together',async t=>{
  const {page,store,state,seedLegacyDocument}=await workspace(t,false)
  const graph={id:'preview',title:'Delivery flow',nodes:[{id:'start',label:'Intake'},{id:'end',label:'Worker'}],
    edges:[{id:'send',from:'start',to:'end',label:'Queue'}]}
  const text=diagramFence(graph)+'\n\nKeep delivery logs.'
  const original=seedLegacyDocument({title:'Delivery spec',markdown:text,op:'draft-reply-create'})
  const edge=page.locator('#body [data-diagram-element="send"]')
  await edge.getByText('Queue',{exact:true}).waitFor()
  const shaft=await edge.locator('.workspace-diagram-edge-hit').evaluate(path=>{
    const point=path.getPointAtLength(path.getTotalLength()*.19)
    const screen=point.matrixTransform(path.getScreenCTM())
    return {x:screen.x,y:screen.y}
  })
  await page.mouse.click(shaft.x,shaft.y)
  const toolbar=page.getByRole('group',{name:'Document review actions'})
  await toolbar.getByRole('button',{name:'Comment',exact:true}).click()
  const editor=page.locator('#document-feedback')
  await editor.getByRole('textbox').fill('Name what is being queued.')
  await editor.getByRole('button',{name:'Save comment',exact:true}).click()
  await page.getByRole('button',{name:'Send message',exact:true}).click()
  const {prompt:outgoing}=await state.accept(0,{remote:'thread'})
  const prompt=outgoing
  assert.match(prompt,new RegExp('base_proposal_id: '+original.proposal_id))
  const id=prompt.match(/Comment ID: ([a-f0-9-]{36})/)[1]
  const reply='Named the queued delivery job.'
  store('suggest',{base:1,draft:original.proposal_id,op:'draft-reply',author:'codex',
    edits:[{target:'body',value:text.replace('"label":"Queue"','"label":"Queue delivery job"')}],
    comment_replies:[{comment_id:id,reply}]})
  state.complete(0)
  await page.locator('#stop').waitFor({state:'hidden'})
  await page.getByRole('button',{name:'Changes',exact:true}).click()
  const queue=page.getByRole('region',{name:'Review changes'})
  const revised=queue.locator('.change-group').filter({hasText:'Revised draft'})
  await revised.locator('.removed').getByRole('img',{name:'Delivery flow'}).waitFor()
  await revised.locator('.added').getByRole('img',{name:'Delivery flow'}).waitFor()
  assert.equal(await revised.getByText('Keep delivery logs.',{exact:true}).count(),0)
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  assert.equal(await revised.getByRole('button',{name:'Accepted',exact:true}).count(),2)
  await queue.getByRole('button',{name:'Commit version',exact:true}).click()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  await edge.getByText('Queue delivery job',{exact:true}).waitFor()
  assert.deepEqual(store('snapshot').pending,[])
  assert.deepEqual(store('list_versions'),[2])
  const marker=page.getByRole('button',{name:'Read addressed comment on Queue',exact:true})
  const peek=page.getByRole('dialog',{name:'Comment thread',exact:true})
  await marker.click()
  await peek.getByText(reply,{exact:true}).waitFor()
  assert.equal(await page.getByRole('region',{name:'Comments'}).isVisible(),false)
  await peek.getByRole('button',{name:'Resolve',exact:true}).click()
  await peek.waitFor({state:'hidden'})
  await marker.waitFor({state:'detached'})
  await edge.getByText('Queue delivery job',{exact:true}).waitFor()
})

test('diagram label review disambiguates duplicates and isolates empty and long labels',async t=>{
  const {page,store}=await workspace(t,false,{viewport:{width:1366,height:840}})
  const graph={id:'routes',nodes:[{id:'first',label:'API'},{id:'second',label:'API'}],
    edges:[{id:'second',from:'first',to:'second',style:'bidirectional'}]}
  const body=diagramFence(graph)
  store('create_document',{title:'Routing',markdown:body,op:'base'})
  const longLabel='Confirm <commit> '+'x'.repeat(140)
  const proposed=structuredClone(graph)
  proposed.nodes[1].label='Backup API'
  proposed.edges[0].label=longLabel
  const proposal=store('suggest',{author:'codex',base:1,op:'labels',
    edits:[{target:'body',value:diagramFence(proposed)}]}).proposal_id
  const queue=await openChanges(page)
  const node=queue.getByRole('article').filter({hasText:'Node label · second'})
  const edge=queue.getByRole('article').filter({hasText:'Edge label · second'})
  await edge.getByRole('heading',{name:'Edge label · second · API (first) ↔ API (second)'}).waitFor()
  const rows=card=>card.locator('.change-label-comparison .change-text')
  assert.deepEqual(await rows(node).allTextContents(),['API','Backup API'])
  assert.deepEqual(await rows(edge).allTextContents(),['(No label)',longLabel])
  for (const [card,kind] of [[node,'node'],[edge,'edge']]) {
    assert.deepEqual(await card.locator('.change-diagram-part').evaluateAll(parts=>parts.map(part=>
      [part.dataset.diagramKind,part.dataset.diagramElement])),[[kind,'second'],[kind,'second']])
  }
  assert.equal(await edge.locator('.added [data-diagram-kind="node"][data-diagram-element="second"]').getAttribute('data-diagram-label'),'API')
  await page.setViewportSize({width:390,height:844})
  assert.ok(await rows(edge).last().evaluate(row=>row.offsetHeight>40 && row.scrollWidth===row.clientWidth))
  await page.setViewportSize({width:1366,height:840})
  await queue.getByRole('button',{name:'Reference suggestion '+proposal+' in chat'}).click()
  await page.getByRole('list',{name:'Document references'}).getByText('Suggestion '+proposal+' · Document body').waitFor()
  await openChanges(page)
  await edge.getByRole('button',{name:'Accept',exact:true}).click()
  await queue.getByRole('button',{name:'Commit version'}).click()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  const committed=store('snapshot')
  assert.deepEqual(JSON.parse(committed.fields.body.split('\n')[1]),{...graph,edges:proposed.edges})
  const [remaining]=committed.pending
  await openChanges(page)
  await node.waitFor()
  assert.equal(await edge.count(),0)
  await queue.getByRole('button',{name:'Discard suggestion '+remaining.id,exact:true}).click()
  await queue.waitFor({state:'hidden'})
  assert.deepEqual(store('snapshot').pending,[])
  assert.equal(store('snapshot').fields.body,committed.fields.body)
})

test('inline prose and explicit diagram suggestions stay reviewable alongside overlapping agent drafts',{timeout:30000},async t=>{
  const {page,store,state}=await workspace(t,false,{viewport:{width:1260,height:920}})
  const graph={id:'receipts',title:'Receipt delivery',nodes:[
    {id:'inbox',label:'Inbox'},{id:'worker',label:'Worker'}
  ],edges:[{id:'send',from:'inbox',to:'worker',label:'Send receipt'}]}
  const first='Keep receipts for **seven** days as [required](https://example.com/retention). Keep the format.'
  const second='Read the guide and the [guide](https://example.com/receipts) again.'
  const before=[first,second,diagramFence(graph),'Evidence expires monthly.'].join('\n\n')
  // A separate committed version exercises regular editing rather than the first-draft flow.
  store('create_document',{title:'Receipt policy',markdown:before,op:'inline-fixture'})
  const body=page.locator('#body')
  await body.getByText('seven',{exact:true}).waitFor()
  const selection=async(selector,start,end)=>{
    await body.focus()
    await body.locator(selector).evaluate((element,{start,end})=>{
      const range=document.createRange()
      const walker=document.createTreeWalker(element,NodeFilter.SHOW_TEXT)
      let offset=0, started=false
      for (let node=walker.nextNode();node;node=walker.nextNode()) {
        const next=offset+node.length
        if (!started && start<next) {
          range.setStart(node,start-offset)
          started=true
        }
        if (started && end<=next) {
          range.setEnd(node,end-offset)
          getSelection().removeAllRanges()
          getSelection().addRange(range)
          break
        }
        offset=next
      }
    },{start,end})
  }
  const editor=page.locator('#selection-review')
  const prose=editor.getByRole('textbox',{name:'Replacement text',exact:true})
  const save=()=>editor.getByRole('button',{name:'Save suggestion',exact:true}).click()

  const originalSentence='Keep receipts for seven days as required.'
  await selection('p:first-of-type',0,originalSentence.length)
  await page.keyboard.press('X')
  assert.equal(await prose.inputValue(),'X')
  await prose.press(process.platform==='darwin'?'Meta+z':'Control+z')
  assert.equal(await prose.inputValue(),originalSentence)
  await prose.fill('Retain evidence for two weeks.')
  await save()
  await body.getByText('Retain evidence for two weeks. Keep the format.').waitFor()
  assert.equal(store('snapshot').fields.body,before)

  await selection('a[href="https://example.com/receipts"]',0,5)
  await page.keyboard.type('handbook')
  await save()
  await body.getByRole('link',{name:'handbook'}).waitFor()
  assert.equal(await body.getByRole('link',{name:'handbook'}).getAttribute('href'),'https://example.com/receipts')
  const changes=page.getByRole('button',{name:'Changes',exact:true})
  const queue=page.getByRole('region',{name:'Review changes'})
  const commit=()=>queue.getByRole('button',{name:'Commit version',exact:true}).click()
  const competingSentence=store('suggest',{author:'claude',base:1,op:'agent-prose',edits:[
    {target:'body',value:before.replace(first,'Keep receipts indefinitely. Keep the format.')}
  ]})
  await changes.click()
  const humanProse=queue.locator('.change-group').filter({hasText:/You · Suggestion/})
    .getByRole('article').filter({hasText:'Retain evidence for two weeks.'})
  const alternate=queue.locator('.change-group').filter({hasText:'Claude Code · Suggestion '+competingSentence.proposal_id})
  await alternate.getByText('Overlaps another suggestion. Choose which edit to commit.').waitFor()
  await queue.getByRole('button',{name:'Accept all',exact:true}).click()
  await humanProse.getByRole('button',{name:'Accept',exact:true}).click()
  await commit()
  await page.getByText('Version 2 saved.',{exact:true}).waitFor()
  assert.equal(store('snapshot').pending[0].id,competingSentence.proposal_id)
  await changes.click()
  await alternate.getByRole('button',{name:'Discard suggestion '+competingSentence.proposal_id,exact:true}).click()
  await queue.waitFor({state:'hidden'})
  const combined=before.replace(first,'Retain evidence for two weeks. Keep the format.')
    .replace('[guide]','[handbook]')
  assert.equal(store('snapshot').fields.body,combined)

  const part=id=>body.locator('[data-diagram-element="'+id+'"]')
  const suggestLabel=async id=>{
    await part(id).locator('[data-diagram-anchor]').click()
    await page.getByRole('button',{name:'Suggest edit',exact:true}).click()
  }
  await suggestLabel('inbox')
  const nodeLabel=editor.getByRole('textbox',{name:'Edit node label',exact:true})
  await nodeLabel.fill('Abandon this rename')
  await editor.getByRole('button',{name:'Cancel',exact:true}).click()
  await editor.waitFor({state:'hidden'})
  assert.deepEqual(store('snapshot').pending,[])
  assert.equal(await part('inbox').getAttribute('data-diagram-label'),'Inbox')
  await suggestLabel('inbox')
  await nodeLabel.fill('Receipt intake')
  await save()
  await body.getByRole('button',{name:'Receipt intake',exact:true}).waitFor()
  await openChanges(page)
  const nodeSummary=queue.getByRole('article').filter({hasText:'Node label · inbox'})
  await nodeSummary.locator('.removed [data-diagram-element="inbox"][data-diagram-label="Inbox"]').waitFor()
  await nodeSummary.locator('.added [data-diagram-element="inbox"][data-diagram-label="Receipt intake"]').waitFor()
  assert.doesNotMatch(await nodeSummary.innerText(),/"nodes":/)
  await queue.getByRole('button',{name:'View document',exact:true}).click()

  await suggestLabel('send')
  const edgeLabel=editor.getByRole('textbox',{name:'Edit edge label',exact:true})
  await edgeLabel.fill('Queue receipt')
  await save()
  await body.getByRole('button',{name:'Queue receipt',exact:true}).waitFor()

  const agent=store('suggest',{author:'codex',base:2,op:'agent-edge-and-prose',edits:[
    {target:'body',value:combined.replace('Send receipt','Send immediately').replace('Evidence expires monthly.','Evidence expires quarterly.')}
  ]})
  const unrelated=store('suggest',{author:'claude',base:2,op:'unrelated-title',edits:[{target:'title',value:'Archival policy'}]})
  const unrelatedGroup=queue.locator('.change-group').filter({hasText:'Claude Code · Suggestion '+unrelated.proposal_id})
  const viewDocument=()=>queue.getByRole('button',{name:'View document',exact:true}).click()
  await changes.click()
  await unrelatedGroup.getByRole('button',{name:'Accept',exact:true}).click()
  await viewDocument()

  const preview=id=>page.getByRole('checkbox',{name:'Preview suggestion '+id,exact:true})
  await openChanges(page)
  for (const proposal of store('snapshot').pending.filter(item=>item.id!==unrelated.proposal_id)) {
    await preview(proposal.id).check()
  }
  await viewDocument()
  const reviewSelected=page.getByRole('button',{name:'Review selected',exact:true})
  await page.locator('#version').getByText('Version 2 · Review selected changes',{exact:true}).waitFor()
  assert.equal(await part('inbox').getAttribute('data-diagram-label'),'Inbox')
  assert.equal(await part('send').getAttribute('data-diagram-label'),'Send receipt')
  await reviewSelected.click()
  const humanEdge=queue.locator('.change-group').filter({hasText:/You · Suggestion/})
    .getByRole('article').filter({hasText:'Edge label · send'})
  const agentGroup=queue.locator('.change-group').filter({hasText:'Codex · Suggestion '+agent.proposal_id})
  const agentEdge=agentGroup.getByRole('article').filter({hasText:'Edge label · send'})
  await agentEdge.getByText('Overlaps another suggestion. Choose which edit to commit.').waitFor()
  assert.equal(await queue.getByRole('button',{name:'Accepted',exact:true}).count(),2)
  await unrelatedGroup.getByRole('button',{name:'Accept',exact:true}).waitFor()
  await viewDocument()
  await changes.click()
  await unrelatedGroup.getByRole('button',{name:'Accepted',exact:true}).waitFor()
  await viewDocument()
  await reviewSelected.click()
  await agentEdge.getByRole('button',{name:'Accept',exact:true}).click()
  for (const [key,rev] of state.docReviews) {
    state.docReviews.set(key,{...rev,reviewFormat:1,reviewHead:2,reviewAccepted:[agent.proposal_id+':0']})
  }
  await page.reload()
  await changes.click()
  await agentEdge.getByText('Overlaps another suggestion. Choose which edit to commit.').waitFor()
  assert.equal(await queue.getByRole('button',{name:'Accepted',exact:true}).count(),0)
  assert.equal(await queue.getByRole('button',{name:'Commit version',exact:true}).isDisabled(),true)
  await queue.getByRole('button',{name:'View document',exact:true}).click()
  await reviewSelected.click()
  await agentEdge.getByText('Overlaps another suggestion. Choose which edit to commit.').waitFor()
  assert.equal(await queue.getByRole('button',{name:'Accepted',exact:true}).count(),2)
  await agentEdge.getByRole('button',{name:'Accept',exact:true}).click()
  await humanEdge.getByRole('button',{name:'Accept',exact:true}).click()
  assert.equal(await agentEdge.getByRole('button',{name:'Accepted',exact:true}).count(),0)
  await commit()
  await page.getByText('Version 3 saved.',{exact:true}).waitFor()
  assert.equal(store('snapshot').fields.body,combined.replace('Inbox','Receipt intake').replace('Send receipt','Queue receipt')
    .replace('Evidence expires monthly.','Evidence expires quarterly.'))
  const snapshot=store('snapshot')
  assert.equal(snapshot.fields.title,'Receipt policy')
  assert.equal(snapshot.pending.length,2)
  const staleEdge=snapshot.pending.find(item=>item.author==='codex')
  assert.ok(snapshot.pending.some(item=>item.id===unrelated.proposal_id))
  await previewSuggestion(page,staleEdge.id)
  assert.equal(await part('send').getAttribute('data-diagram-label'),'Queue receipt')
  await page.getByRole('button',{name:'Review update',exact:true}).click()
  const replacement=queue.getByRole('button',{name:'Use proposed change',exact:true})
  await replacement.waitFor()
  const stale=queue.getByRole('article').filter({hasText:'Edge label · send'})
  assert.deepEqual(await stale.locator('.change-label-comparison .change-text').allTextContents(),['Queue receipt','Send immediately'])
  assert.equal(await queue.getByRole('button',{name:'Commit version',exact:true}).isDisabled(),true)
  await replacement.click()
  await commit()
  await page.getByText('Version 4 saved.',{exact:true}).waitFor()
  assert.equal(await part('inbox').getAttribute('data-diagram-label'),'Receipt intake')
  assert.equal(await part('send').getAttribute('data-diagram-label'),'Send immediately')
  assert.match(store('snapshot').fields.body,/Evidence expires quarterly\.$/)
  store('suggest',{author:'codex',base:4,op:'agent-structure',edits:[
    {target:'body',value:store('snapshot').fields.body.replace('Receipt delivery','Receipt workflow').replace('Send immediately','Send later')}
  ]})
  await openChanges(page)
  await queue.locator('.added').getByRole('img',{name:'Receipt workflow',exact:true}).waitFor()
  assert.equal(await queue.locator('.change-label-comparison').count(),0)
  await queue.getByRole('button',{name:'View document',exact:true}).click()

  await page.getByRole('button',{name:'Version history',exact:true}).click()
  await page.getByRole('button',{name:'Version 2',exact:true}).click()
  await part('send').locator('tspan').getByText('Send receipt',{exact:true}).waitFor()
  await part('send').locator('[data-diagram-anchor]').dblclick()
  assert.equal(await editor.isVisible(),false)
  assert.equal(await page.getByRole('dialog',{name:/^Edit diagram/}).count(),0)
})

test('uncertain delivery shows the pinned transcript and explicitly enables a later send',async t=>{
  const {page,state}=await workspace(t,false)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const send=page.getByRole('button',{name:'Send message',exact:true})
  const review=page.getByRole('button',{name:'Review delivery',exact:true})
  const pinned='original-native-thread'
  const requested=[]
  state.readExternal=args=>{
    requested.push(args)
    return {session:{id:pinned,title:'Delivery design',folder:state.folder},
      messages:[{id:'recent-user',kind:'user',text:'Review the delivery timeout.'},
        {id:'recent-assistant',kind:'assistant',text:'The timeout is documented as two seconds.'}]}
  }
  await prompt.fill('Check the delivery plan.')
  await send.click()
  await state.waitForTurn(0)
  state.update(0,{state:'uncertain',remote:pinned,error:'The workspace closed before the agent finished.'})
  await review.waitFor()
  assert.equal(await send.isDisabled(),true)
  await prompt.press('Enter')
  assert.equal(state.submissions.length,1)
  assert.equal(await prompt.inputValue(),'Check the delivery plan.')

  await review.click()
  const dialog=page.getByRole('dialog',{name:'Review uncertain delivery'})
  await dialog.getByText('The timeout is documented as two seconds.',{exact:true}).waitFor()
  assert.equal(await dialog.getByRole('button',{name:'Continue session',exact:true}).count(),0)
  assert.deepEqual(requested,[{harness:'codex',upstreamId:pinned,cursor:null,binding:state.submissions[0].binding}])
  if (process.env.HARNESS_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'delivery-transcript-review.png')})
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await send.isDisabled(),true)

  await prompt.fill('Check the fallback instead.')
  await review.click()
  await dialog.getByText('The timeout is documented as two seconds.',{exact:true}).waitFor()
  await dialog.getByRole('button',{name:'Acknowledge and enable sending',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(state.submissions.length,1)
  await page.reload()
  await page.getByText('Ready to continue',{exact:true}).waitFor()
  assert.equal(await prompt.inputValue(),'Check the fallback instead.')
  assert.equal(await send.isEnabled(),true)
  await prompt.press('Enter')
  const next=await state.waitForTurn(1)
  assert.equal(next.resume,pinned)
  assert.equal(next.prompt,'Check the fallback instead.')
})

test('unavailable uncertain history still permits an explicit acknowledgement after discarding the draft',async t=>{
  const {page,state}=await workspace(t,false,{viewport:{width:390,height:740}})
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const send=page.getByRole('button',{name:'Send message',exact:true})
  state.readExternal=()=>{throw new Error('The original conversation could not be opened.')}
  await prompt.fill('Check the delivery plan.')
  await send.click()
  await state.waitForTurn(0)
  state.update(0,{state:'uncertain',remote:'original-native-thread',error:'The agent disconnected.'})
  const review=page.getByRole('button',{name:'Review delivery',exact:true})
  await review.waitFor()
  await prompt.fill('')
  await review.click()
  const dialog=page.getByRole('dialog',{name:'Review uncertain delivery'})
  await dialog.getByText('Native transcript unavailable. The original conversation could not be opened.',{exact:true}).waitFor()
  if (process.env.HARNESS_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.HARNESS_SCREENSHOT_DIR,'delivery-transcript-unavailable.png')})
  await dialog.getByRole('button',{name:'Acknowledge and enable sending',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  await page.getByText('Ready to continue',{exact:true}).waitFor()
  assert.equal(await prompt.inputValue(),'')
  await prompt.press('Enter')
  assert.equal(state.submissions.length,1)
})

test('legacy localStorage sessions, drafts, references and review selections migrate into SQLite and clear localStorage',async t=>{
  const {page,state}=await workspace(t,false)
  const legacyId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  state.bindings.set(legacyId,state.folder)
  state.sessions.length=0
  state.drafts.clear()
  state.docReviews.clear()
  delete state.prefs.activeSession
  delete state.prefs.sidebarCollapsed
  await page.evaluate(({legacyId,folder})=>{
    sessionStorage.clear()
    localStorage.setItem('workspace.sessions.v1',JSON.stringify([
      {id:legacyId,title:'Migrated session',folder,harness:'claude',started:false,draft:'Legacy draft'},
    ]))
    localStorage.setItem('workspace.activeSession',legacyId)
    localStorage.setItem('workspace.collapsed','true')
    localStorage.setItem('workspace.draft.'+legacyId,JSON.stringify({
      text:'Review [@1] soon',
      textId:'legacy-text-id',
      version:'legacy-v1',
      references:[{id:'ref-1',number:1,label:'Document (body, version 1)',excerpt:'Legacy excerpt',comment:'Check migration.'}],
    }))
    localStorage.setItem('workspace.change-review.'+legacyId,JSON.stringify({
      format:2,head:2,accepted:['4:0'],
    }))
  },{legacyId,folder:state.folder})

  await page.reload()
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='Review [@1] soon')
  assert.equal(await prompt.inputValue(),'Review [@1] soon')
  await page.getByRole('button',{name:'Edit unsent comment: Check migration.',exact:true}).waitFor()
  assert.equal(await page.locator('#sidebar').isHidden(),true)
  assert.deepEqual(await page.evaluate(()=>Object.fromEntries(Object.entries(localStorage))),
    {'workspace.theme':'manuscript','workspace.docFont':'theme','workspace.uiDensity':'comfortable','workspace.sidebarCollapsed.cache':'true'})
  assert.equal(state.sessions.some(s=>s.id===legacyId && s.harness==='claude'),true)
  assert.deepEqual(state.docReviews.get(legacyId+':default').reviewAccepted,['4:0'])
  assert.equal(state.prefs.sidebarCollapsed,'true')

  // Reloading with an empty cache still restores the migrated state from SQLite.
  await page.evaluate(()=>localStorage.clear())
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='Review [@1] soon')
  await page.getByRole('button',{name:'Edit unsent comment: Check migration.',exact:true}).waitFor()
  assert.equal(await page.locator('#sidebar').isHidden(),true)
})

test('the desktop bridge renames, archives, and restores the selected chat and its draft by keyboard', async t=>{
  const {page,state}=await workspace(t,false)
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const sidebar=page.getByRole('navigation',{name:'Sessions'})
  const dialog=page.locator('#session-actions')
  const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true})
  await prompt.fill('Draft for tomorrow')
  const actions=button('Actions for Draft for tomorrow',sidebar)
  await actions.press('Enter')
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await actions.evaluate(element=>element===document.activeElement),true)
  await page.keyboard.press('Enter')
  await button('Rename',dialog).press('Enter')
  await dialog.getByRole('textbox',{name:'Session name'}).fill('Tomorrow’s discussion')
  await button('Save name',dialog).press('Enter')
  await dialog.waitFor({state:'hidden'})
  await button('Tomorrow’s discussion',sidebar).waitFor()
  await button('Actions for Tomorrow’s discussion',sidebar).press('Enter')
  await button('Archive…',dialog).press('Enter')
  // Move focus as soon as the modal stops blocking the page. Its close event
  // is dispatched later and must not take focus back from the next control.
  await dialog.evaluate(modal=>{
    const observer=new MutationObserver(()=>{
      if (modal.open) return
      observer.disconnect()
      document.querySelector('#session-archives').focus()
    })
    observer.observe(modal,{attributes:true,attributeFilter:['open']})
    modal.addEventListener('close',()=>{modal.dataset.closed='true'},{once:true})
  })
  await button('Archive session',dialog).press('Enter')
  await page.locator('#session-actions[data-closed="true"]').waitFor({state:'attached'})
  assert.equal(state.sessions.find(session=>session.title==='Tomorrow’s discussion').archivedAt>0,true)
  assert.equal(await page.evaluate(()=>document.activeElement.id),'session-archives')
  await page.keyboard.press('Enter')
  await button('Tomorrow’s discussion',sidebar).press('Enter')
  await button('Restore session').waitFor()
  assert.equal(await prompt.isVisible(),false)
  assert.equal(await page.evaluate(()=>document.activeElement.id),'restore-session')
  await page.keyboard.press('Enter')
  await prompt.waitFor()
  assert.equal(await prompt.evaluate(element=>element===document.activeElement),true)
  assert.equal(await prompt.inputValue(),'Draft for tomorrow')
})

test('timeline and chart components stay reviewable through chat, comments and Google Docs export',async t=>{
  const {page,store,state}=await workspace(t,false,{viewport:{width:1500,height:950}})
  const markdown=[ganttFixture,barFixture,lineFixture].map(diagramFence).join('\n\n')
  store('create_document',{title:'Search rollout review',markdown,op:'timeline-charts'})
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
  const figure=id=>page.locator(`#body [data-diagram-id="${id}"]`)
  const part=(diagram,kind,id)=>figure(diagram).locator(`[data-diagram-kind="${kind}"][data-diagram-element="${id}"]`)
  const actions=page.getByRole('group',{name:'Document review actions'})
  const references=page.getByRole('list',{name:'Document references'})
  const add=actions.getByRole('button',{name:'Add to chat',exact:true})
  assert.equal(await page.locator('#body [data-diagram-edit]').count(),0)
  for (const [diagram,kind,id,label] of [
    ['rollout','section','prepare','Prepare'],
    ['rollout','task','instrument','Instrument search p99'],
    ['rollout','milestone','launch','General availability'],
    ['latency','series','legacy','Legacy index'],
    ['latency','point','new.2','New index · Traffic at 25%: 135 ms'],
    ['latency-trend','point','new.0','New index · Baseline: 116 ms'],
    ['latency','threshold','sla','Latency SLA'],
  ]) {
    const target=part(diagram,kind,id)
    await target.locator('[data-diagram-anchor]').click()
    await add.waitFor()
    assert.equal(await actions.getByRole('button',{name:'Suggest edit'}).isVisible(),false)
    assert.equal(await actions.getByRole('button',{name:'Move'}).isVisible(),false)
    await add.click()
    await references.getByText(label,{exact:true}).waitFor()
  }

  const anchor=part('rollout','task','instrument').locator('[data-diagram-anchor]')
  await anchor.dblclick()
  await part('rollout','task','instrument').press('F2')
  assert.equal(await page.getByRole('dialog',{name:/^Edit diagram/}).count(),0)
  await page.keyboard.press('Escape')
  await anchor.scrollIntoViewIfNeeded()
  await figure('rollout').locator('.workspace-diagram-stage').evaluate(stage=>{stage.scrollLeft=0})
  const box=await anchor.boundingBox()
  const y=box.y-6
  await page.mouse.move(box.x-4,y)
  await page.mouse.down()
  await page.mouse.move(box.x+box.width-6,y+47,{steps:8})
  await page.mouse.up()
  await actions.getByText('2 components selected',{exact:true}).waitFor()
  await actions.getByRole('button',{name:'Comment',exact:true}).click()
  const editor=page.locator('#document-feedback')
  const note='How do instrumentation and mirrored traffic validate the canary?'
  await editor.getByRole('textbox',{name:'Comment for the agent'}).fill(note)
  await editor.getByRole('button',{name:'Save comment',exact:true}).click()
  await references.getByText(note,{exact:true}).waitFor()
  await page.getByRole('button',{name:'Send message',exact:true}).click()
  const submission=await state.accept(0,{remote:'rollout-review'})
  const group=submission.userItem.references.find(reference=>reference.anchor.members)
  assert.deepEqual(group.anchor.members.map(({kind,id})=>[kind,id]),[['task','instrument'],['task','mirror']])
  assert.ok(submission.prompt.includes('diagram latency, point new.2'))
  state.complete(0,[{kind:'assistant',id:'reply',text:'I will check the canary criteria.'}])

  let exported
  state.copyReview=content=>{exported=content}
  await openDocumentAction(page,'Export to Google Docs')
  const copy=page.getByRole('dialog',{name:'Copy for Google Docs'})
  await copy.getByRole('button',{name:'Copy version',exact:true}).click()
  await copy.getByText('Version 1 copied.',{exact:true}).waitFor()
  assert.match(exported.text,/General availability.*milestone/)
  assert.match(exported.text,/Traffic at 25%: 135 ms/)
  assert.match(exported.text,/Latency SLA: 180 ms/)
  assert.equal([...exported.html.matchAll(/data:image\/png;base64,iVBORw0KGgo/g)].length,3)
})

test('resizing during the first message keeps the composer controls on screen',async t=>{
  const {page,state}=await workspace(t,false,{viewport:{width:1280,height:820},reducedMotion:'no-preference'})
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Check the release notes')
  // Hold the desktop animation in progress until the compact viewport is applied.
  const animations=await page.context().newCDPSession(page)
  await animations.send('Animation.setPlaybackRate',{playbackRate:0})
  await prompt.press('Enter')
  await state.accept(0)
  const stop=page.getByRole('button',{name:'Stop response'})
  await stop.waitFor()
  await page.setViewportSize({width:390,height:820})
  await page.evaluate(()=>new Promise(requestAnimationFrame))
  for (const button of [page.locator('#start'),stop]) {
    await button.waitFor()
    const bounds=await button.boundingBox()
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=390 && bounds.y>=0 && bounds.y+bounds.height<=820,
      'Compact composer control is outside the viewport: '+JSON.stringify(bounds))
  }
})

test('chat push promotes the pending card and preserves selected Markdown and open tools during deltas',async t=>{
  const {page,state}=await workspace(t,false,{viewport:{width:1080,height:740}})
  state.pushEnabled=true
  await page.reload()
  const prompt=page.locator('#prompt')
  const pending=page.locator('#messages [data-pending]')
  let release
  state.beforePendingSubmission=()=>new Promise(resolve=>{release=resolve})
  t.after(()=>release?.())
  await prompt.fill('Stream while reading')
  await prompt.press('Enter')
  await pending.getByText('Preparing…').waitFor()
  await pending.evaluate(card=>{window.originalPending=card})
  release()
  let releaseReceipt
  state.afterSubmit=()=>new Promise(resolve=>{releaseReceipt=resolve})
  t.after(()=>releaseReceipt?.())
  const {sessionId,runId,userItem}=await state.waitForTurn(0)
  const activity=index=>({id:runId+':tool'+index,kind:'activity',title:'Read file '+index,state:'Working',detail:'Read fixture text'})
  const checkpoint=(seq,baseRevision,durableRevision,turn,ops=[])=>state.push({
    sessionId,runId,kind:'checkpoint',seq,throughSeq:seq,baseRevision,durableRevision,turn,ops,
  })
  const turn={runId,state:'starting',accepted:false,userItem,requests:[]}
  await checkpoint(1,0,1,turn)
  await pending.getByText('Sending…').waitFor()
  releaseReceipt()
  await checkpoint(2,1,2,turn,[{type:'upsertItem',item:activity(0)}])
  const tool=page.locator('#messages > .tool-history')
  await tool.locator('summary').first().click()
  await tool.locator('.tool-history-row summary').click()
  const heading=tool.locator('.tool-history-heading')
  await heading.locator('.lucide-loader-circle').evaluate(mark=>{window.originalToolIcon=mark})
  await tool.evaluate(node=>{window.originalTool=node})
  const reply={id:runId+':reply',kind:'assistant',text:'Select these words.\n\n```text\n'+ 'long-column '.repeat(120)}
  await checkpoint(3,2,3,{...turn,state:'running',accepted:true},[
    {type:'upsertItem',item:userItem,beforeId:activity(0).id},
    {type:'upsertItem',item:reply},
  ])
  const message=page.locator('#messages .assistant .message-body')
  await message.locator('pre').waitFor()
  const position=await message.evaluate(body=>{
    const paragraph=body.querySelector('p')
    const range=document.createRange()
    range.selectNodeContents(paragraph)
    const selection=document.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    const pre=body.querySelector('pre')
    pre.scrollLeft=150
    window.chatBlock={paragraph,pre}
    return pre.scrollLeft
  })
  assert.equal(position,150)
  const ops=[{type:'appendText',itemId:reply.id,text:'\nnew streamed code\n```\n\nA later block.'}]
  for (let index=1;index<=4;index++) ops.push({type:'upsertItem',item:activity(index),beforeId:reply.id})
  await state.push({sessionId,runId,kind:'delta',seq:4,durableRevision:3,ops})
  await state.push({sessionId,runId,kind:'delta',seq:4,durableRevision:3,ops})
  await message.getByText('A later block.',{exact:true}).waitFor()
  assert.deepEqual(await message.evaluate(body=>({
    selection:document.getSelection().toString(),
    identity:body.querySelector('p')===window.chatBlock.paragraph && body.querySelector('pre')===window.chatBlock.pre,
    scrollLeft:body.querySelector('pre').scrollLeft,
  })),{selection:'Select these words.',identity:true,scrollLeft:150})
  assert.equal(await message.getByText('A later block.',{exact:true}).count(),1)
  assert.ok(await page.locator('#messages .user').evaluate(card=>card===window.originalPending))
  assert.ok(await tool.evaluate(node=>node===window.originalTool && node.open && node.querySelector('details').open))
  assert.equal(await heading.getAttribute('aria-label'),'Working, 5 tool calls, 5 running')
  assert.equal(await heading.locator('.tool-history-count').innerText(),'5 tool calls')
  assert.ok(await heading.locator('.lucide-loader-circle').evaluate(mark=>mark===window.originalToolIcon))
  await checkpoint(5,3,4,{...turn,state:'completed',accepted:true})
  await page.getByText('Response complete',{exact:true}).waitFor()
  assert.equal(await message.getAttribute('data-chat-streaming'),null)
})

test('draft image add and remove retains sibling thumbnail elements and reads',async t=>{
  const {page,state}=await workspace(t,false)
  const file=page.locator('#image-file')
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII=','base64')
  const attach=name=>file.setInputFiles({name,mimeType:'image/png',buffer:png})
  await attach('first.png')
  const first=page.getByRole('img',{name:'first.png'})
  await first.waitFor()
  await first.evaluate(image=>{window.firstThumbnail=image})
  await attach('second.png')
  await page.getByRole('img',{name:'second.png'}).waitFor()
  await page.getByRole('button',{name:'Remove second.png',exact:true}).click()
  await page.getByRole('img',{name:'second.png'}).waitFor({state:'detached'})
  assert.ok(await first.evaluate(image=>image===window.firstThumbnail && image.complete))
  assert.equal(state.imageReads.length,2)
  assert.equal(new Set(state.imageReads).size,2)
})

test('switching sessions restores the visible transcript anchor and jump-to-latest repins',async t=>{
  const {page,state}=await workspace(t,false,{viewport:{width:1100,height:700}})
  await page.locator('#prompt').fill('A long transcript')
  await page.locator('#prompt').press('Enter')
  const paragraph='Inspect this sample entry while reading through the chat history. '.repeat(12)
  await state.accept(0)
  state.complete(0,Array.from({length:32},(_,index)=>({id:'message'+index,kind:'assistant',text:index+' '+paragraph})))
  const list=page.locator('#messages'), jump=page.getByRole('button',{name:'Jump to latest'})
  await list.locator('.assistant').last().waitFor()
  await list.evaluate(node=>{node.dispatchEvent(new WheelEvent('wheel'));node.scrollTop=540})
  await jump.waitFor()
  const anchor=()=>list.evaluate(node=>{
    const top=node.getBoundingClientRect().top
    const item=[...node.children].find(item=>item.getBoundingClientRect().bottom>top)
    return [item.dataset.chatItem,item.getBoundingClientRect().top-top]
  })
  const before=await anchor()
  await page.locator('#new-session').click()
  await page.locator('#messages').waitFor({state:'hidden'})
  await page.getByRole('button',{name:'A long transcript',exact:true}).click()
  await jump.waitFor()
  assert.deepEqual(await anchor(),before)
  await jump.click()
  await page.waitForFunction(()=>{
    const list=document.querySelector('#messages')
    return list.scrollHeight-list.scrollTop-list.clientHeight<3
  })
  assert.equal(await jump.isVisible(),false)
})

test('a shared selection follows its occurrence and detaches when an identical passage takes its offset',async t=>{
  const {page,store,state}=await workspace(t,false,{viewport:{width:1280,height:840}})
  const quote='Retry'
  const ending=' each delivery after the receipt has expired and record the attempt in the delivery log.'
  const first='## North\n\n'+quote+ending
  const second='## South\n\n'+quote+ending
  const shiftedIntro='## Delivery notes\n\n'+('This background is outside the selected passage. '.repeat(6)).trim()
  const closing='Confirm the final approval.'
  const inlineCopies='Echo / Echo after the check.'
  const survivingInlineCopy='Echo after the check.'
  const layout=diagramFence(invoiceDiagram)
  const combine=(...sections)=>sections.join('\n\n')
  store('create_document',{title:quote,markdown:combine(layout,first,second,closing,inlineCopies),op:'repeated-passage'})
  const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
  const paragraphs=page.locator('#body p').filter({hasText:quote+ending})
  const actions=page.getByRole('group',{name:'Document review actions'})
  const editor=page.locator('#document-feedback')
  const comments=page.getByRole('region',{name:'Comments',exact:true})
  const comment='When should the north delivery retry?'
  await paragraphs.first().dblclick({position:{x:17,y:10}})
  assert.equal(await page.evaluate(()=>getSelection().toString()),quote)
  const originalOffset=await page.evaluate(()=>{
    const selection=getSelection().getRangeAt(0)
    const prefix=document.createRange()
    prefix.selectNodeContents(document.querySelector('#body'))
    prefix.setEnd(selection.startContainer,selection.startOffset)
    return prefix.toString().length
  })
  await button(actions,'Comment').click()
  await editor.getByRole('textbox').fill(comment)
  await button(editor,'Save comment').click()
  await page.locator('#artifact-title').click()
  await button(actions,'Comment').click()
  await editor.getByRole('textbox').fill('Does the title need a qualifier?')
  await button(editor,'Save comment').click()
  await page.locator('#body p').getByText(inlineCopies,{exact:true}).dblclick({position:{x:17,y:10}})
  assert.equal(await page.evaluate(()=>getSelection().toString()),'Echo')
  await button(actions,'Comment').click()
  await editor.getByRole('textbox').fill('Explain the first step.')
  await button(editor,'Save comment').click()
  await button(page,'Send message').click()
  const {sessionId,runId,userItem}=await state.accept(0)
  const [reference,titleReference,inlineReference]=userItem.references
  assert.equal(reference.excerpt,quote)
  assert.equal(reference.anchor.start,originalOffset)
  const {review,...offsetAnchor}=reference.anchor
  const {before,after,multiple}=review
  const legacyDuplicate={...reference,comment:'Older offset-only duplicate',id:crypto.randomUUID(),anchor:offsetAnchor}
  const legacyOffset=await page.locator('#body').evaluate(body=>body.textContent.indexOf('Confirm the final approval.'))
  const legacyUnique={...legacyDuplicate,comment:'Older offset-only unique quote',id:crypto.randomUUID(),excerpt:closing,
    anchor:{...offsetAnchor,text:closing,start:legacyOffset}}
  const diagramControlSize=await page.locator('#body [data-diagram-edit]').evaluate(button=>button.textContent.length)
  const legacyImport={...legacyDuplicate,comment:'Previously imported duplicate',id:crypto.randomUUID(),
    anchor:{...offsetAnchor,start:originalOffset-diagramControlSize,review:{version:reference.version,before,after,multiple}}}
  const unknownOrigin={...legacyDuplicate,comment:'Older selection without a source version',id:crypto.randomUUID(),
    version:undefined,label:'Document selection'}
  state.complete(0)
  await page.locator('#stop').waitFor({state:'hidden'})
  state.artifactSnapshot=args=>({...store('snapshot',args),
    comments:[reference,titleReference,inlineReference,legacyDuplicate,legacyUnique,legacyImport,unknownOrigin]
      .map(reference=>({reference,session_id:sessionId,turn_id:runId}))})
  await page.evaluate(()=>{
    const invoke=window.__TAURI_INTERNALS__.invoke
    window.anchorOriginReads=[]
    window.__TAURI_INTERNALS__.invoke=(command,args)=>{
      if (args?.request?.command==='read_version') window.anchorOriginReads.push(args.request.args.version)
      return invoke(command,args)
    }
  })

  const advance=async(version,body)=>{
    const proposal=store('suggest',{base:version-1,op:'repeated-passage-'+version,author:'codex',edits:[{target:'body',value:body}],
      comment_replies:version===2 ? [{comment_id:reference.id,reply:'The retry applies to the north delivery.'}] : []})
    await acceptAllChanges(page)
    await page.locator('#version').getByText('Version '+version,{exact:true}).waitFor()
    assert.equal(store('snapshot').pending.some(item=>item.id===proposal.proposal_id),false)
  }
  const cardFor=ref=>comments.locator('[data-comment-id="'+ref.id+'"]')
  const card=cardFor(reference)
  const jump=button(card,'Show in document')
  const marker=page.locator('.document-comment-marker[data-reference-id="'+reference.id+'"]')

  const preview=store('suggest',{base:1,op:'preview-repeated-passage',edits:[{target:'body',value:combine(layout,second,closing,inlineCopies)}]})
  await previewSuggestion(page,preview.proposal_id)
  await page.locator('#body').getByRole('heading',{name:'North',exact:true}).waitFor({state:'detached'})
  await button(page,'Comments').click()
  await card.getByText('Original text changed',{exact:true}).waitFor()
  await button(cardFor(titleReference),'Show in document').waitFor()
  assert.equal(await jump.count(),0)
  await button(comments,'View document').click()
  store('dismiss',{id:preview.proposal_id})
  await page.locator('#body').getByRole('heading',{name:'North',exact:true}).waitFor()

  await advance(2,combine(shiftedIntro,layout,first,second,closing,inlineCopies))
  await button(page,'Comments').click()
  for (const ref of [legacyDuplicate,legacyUnique,legacyImport,titleReference,inlineReference]) {
    await button(cardFor(ref),'Show in document').waitFor()
  }
  assert.equal(await button(cardFor(unknownOrigin),'Show in document').count(),0)
  assert.deepEqual(await page.evaluate(()=>window.anchorOriginReads),[1])
  await jump.click()
  await marker.waitFor()
  const [badge,north,south]=await page.evaluate(id=>{
    const marker=document.querySelector('.document-comment-marker[data-reference-id="'+id+'"]')
    const paragraphs=[...document.querySelectorAll('#body p')].filter(element=>element.textContent.startsWith('Retry'))
    return [marker,...paragraphs].map(element=>element.getBoundingClientRect().top)
  },reference.id)
  assert.ok(Math.abs(badge-north)<Math.abs(badge-south),'The jump should land on the selected occurrence')
  if (process.env.ANCHOR_REVIEW_SCREENSHOTS) {
    await page.screenshot({path:join(process.env.ANCHOR_REVIEW_SCREENSHOTS,'anchor-desktop-shifted.png')})
  }

  await advance(3,combine(layout,second,closing,survivingInlineCopy))
  assert.equal(await paragraphs.first().evaluate(paragraph=>{
    const prefix=document.createRange()
    prefix.selectNodeContents(paragraph.closest('#body'))
    prefix.setEnd(paragraph.firstChild,0)
    return prefix.toString().length
  }),originalOffset,'The surviving copy must occupy the saved offset')
  await page.reload()
  await page.setViewportSize({width:420,height:800})
  await button(page,'Comments').click()
  await button(cardFor(legacyUnique),'Show in document').waitFor()
  for (const ref of [reference,legacyDuplicate,legacyImport,inlineReference]) {
    await cardFor(ref).getByText('Original text changed',{exact:true}).waitFor()
    assert.equal(await button(cardFor(ref),'Show in document').count(),0)
  }
  assert.equal(await card.getByRole('blockquote').textContent(),quote)
  assert.equal(await card.locator('..').getByRole('heading',{name:'Open',exact:true}).count(),1)
  await button(comments,'View document').click()
  assert.equal(await marker.count(),0)
  await button(page,'Comments').click()
  if (process.env.ANCHOR_REVIEW_SCREENSHOTS) {
    await card.scrollIntoViewIfNeeded()
    await page.screenshot({path:join(process.env.ANCHOR_REVIEW_SCREENSHOTS,'anchor-compact-detached.png')})
  }

  await page.setViewportSize({width:1280,height:840})
  await button(comments,'View document').click()
  await page.locator('#document-history').click()
  await page.locator('.history-version').filter({hasText:'Version 1'}).click()
  await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
  await button(page,'Comments').click()
  for (const ref of [reference,legacyDuplicate,legacyUnique,legacyImport,titleReference,inlineReference]) {
    await button(cardFor(ref),'Show in document').waitFor()
  }
  assert.equal(await card.getByText('The retry applies to the north delivery.',{exact:true}).count(),0)
})

test('unified picker rejects stale reads, preloads searchable options, and retries a closed-picker write', async t=>{
  const {page,state}=await workspace(t,false,undefined,false)
  await page.locator('#agent-settings-trigger:enabled').waitFor()
  const initialId=await page.evaluate(()=>sessionStorage.getItem('workspace.activeSession'))
  const staleRead=Promise.withResolvers(), reading=Promise.withResolvers()
  let hold=true
  state.beforeSettingsRead=async data=>{
    if (hold && data.harness==='codex') {
      hold=false
      reading.resolve()
      await staleRead.promise
    }
  }
  state.discoverSettings=harness=>harness==='codex' ? {
    defaultModelLabel:'Fixture native model',
    defaultModel:'old',
    modelOptions:[
      {value:'old',label:'Old Model'},
      {value:'preferred',label:'Preferred Model',description:'Deep reasoning',supportedEffortLevels:['low','high'],defaultEffort:'low'},
      ...Array.from({length:6},(_,index)=>({value:'extra-'+index,label:'Extra Model '+index})),
    ],
    permissionOptions:[{value:'untrusted',label:'Ask for untrusted'}],
  } : {modelOptions:[{value:'haiku',label:'Haiku'}],permissionOptions:[{value:'plan',label:'Plan'}]}
  const label=modelPill(page), trigger=agentTrigger(page)
  const picker=page.locator('#agent-settings'), effort=page.locator('#effort-picker-trigger')
  const checkModel=text=>label.getByText(text,{exact:true}).waitFor()
  await page.reload()
  await reading.promise
  await trigger.click()
  const search=picker.getByRole('searchbox',{name:'Search models'})
  await search.fill('deep reasoning')
  assert.equal(await picker.getByRole('listbox').getByRole('option').count(),1)
  await search.press('ArrowDown')
  assert.equal(await modelRow(page,'preferred').evaluate(row=>row===document.activeElement),true)
  await page.keyboard.press('Space')
  await checkModel('Preferred Model')
  await effort.click()
  await effortRow(page,'high').click()
  assert.equal(await effort.innerText(),'High')
  staleRead.resolve()
  await page.waitForFunction(()=>document.querySelector('#open').disabled===false)

  await trigger.click()
  await picker.locator('[data-harness="claude"]').click()
  await modelRow(page,'haiku').waitFor()
  await modelRow(page,'haiku').click()
  await effort.waitFor({state:'hidden'})
  state.chats.set(initialId,{revision:1,chat:{harness:'codex',title:'Unstarted chat snapshot',items:[],commands:[],remote:null},turn:null})
  await page.locator('#session-title').getByText('Unstarted chat snapshot',{exact:true}).waitFor()
  await checkModel('Haiku')
  await setHarness(page,'codex')
  await checkModel('Preferred Model')
  assert.equal(await effort.innerText(),'High')

  await page.locator('#open').click()
  await page.locator('#repo').getByText(state.folder.split('/').pop(),{exact:true}).waitFor()
  await page.reload()
  await checkModel('Preferred Model')
  assert.equal(await effort.innerText(),'High')

  let attempts=0
  state.beforeSettingsWrite=({field})=>{
    if (field==='effort' && ++attempts===1) throw new Error('Transient write failure')
  }
  await effort.click()
  await effortRow(page,'low').click()
  assert.equal(await effort.innerText(),'Low')
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Use the saved preferences')
  await prompt.press('Enter')
  const first=await state.accept(0,{settings:{harness:'codex',model:'old',effort:'low'}})
  assert.deepEqual(first.settings,{model:'preferred',effort:'low'})
  assert.equal(attempts,2)
  await trigger.click()
  await picker.getByText('Current turn · Old Model',{exact:true}).waitFor()
  assert.equal(await picker.locator('[data-harness="claude"]').isDisabled(),true)
  assert.equal(await modelRow(page,'preferred').getAttribute('aria-selected'),'true')
  await page.keyboard.press('Escape')
  await checkModel('Preferred Model')
  state.complete(0)
})

test('Agents settings configure defaults for new sessions and preserve an explicit model clear', async t=>{
  const {page,state}=await workspace(t,false,undefined,false)
  state.discoverSettings=harness=>harness==='claude' ? {
    modelOptions:[
      {value:'sonnet',label:'Sonnet',supportedEffortLevels:['low','high'],defaultEffort:'high'},
      {value:'haiku',label:'Haiku'},
    ],
  } : {modelOptions:[{value:'gpt',label:'GPT'}]}
  const settings=page.locator('#settings-page')
  const agents=settings.getByRole('region',{name:'Agents',exact:true})
  const open=async()=>{
    await page.locator('#settings-trigger').click()
    await settings.getByRole('button',{name:'Agents',exact:true}).click()
  }
  await open()
  await agents.getByText('Available',{exact:true}).waitFor()
  await agents.getByText('Not installed',{exact:true}).waitFor()
  await agents.getByLabel('Default coding agent').selectOption('claude')
  await agents.getByLabel('Claude Code default model',{exact:true}).selectOption('sonnet')
  await agents.getByLabel('Claude Code default effort',{exact:true}).selectOption('low')
  await agents.getByLabel('Automatic thread titles').uncheck()
  await settings.getByRole('button',{name:'Back to workspace'}).click()
  await page.getByRole('button',{name:'New agent session',exact:true}).click()
  await modelPill(page).getByText('Sonnet',{exact:true}).waitFor()
  assert.equal(await page.locator('#effort-picker-label').innerText(),'Low')
  assert.equal(state.prefs.defaultHarness,'claude')
  assert.equal(state.prefs.autoThreadTitles,'false')
  await agentTrigger(page).click()
  await modelRow(page,'').click()
  await setHarness(page,'codex')
  await open()
  await agents.getByLabel('Claude Code default model',{exact:true}).selectOption('haiku')
  await settings.getByRole('button',{name:'Back to workspace'}).click()
  await page.reload()
  await setHarness(page,'claude')
  await modelPill(page).getByText('Default',{exact:true}).waitFor()
  await agentTrigger(page).click()
  assert.equal(await modelRow(page,'').getAttribute('aria-selected'),'true')
  assert.equal(await modelRow(page,'haiku').getAttribute('aria-selected'),'false')
})
