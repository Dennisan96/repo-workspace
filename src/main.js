import { invoke, browserMode } from './transport.js'
import { chatDraftKey, mountChat } from './chat.js'
import { findHarness, harnesses, labelForHarness, loadHarnessCatalog } from './harness-catalog.js'
import './style.css'
import { paintIcons, graphIcon } from './icons.js'
import { mountArtifact } from './artifact.js'
import { mountExistingSessions } from './existing-sessions.js'
import { mountCodeEvidence } from './code-evidence.js'
import { mountRepoMarkdown } from './repo-markdown.js'

const $ = id => document.getElementById(id)
const catalogKey = 'workspace.sessions.v1'
const activeSessionKey='workspace.activeSession'
const storedRecords=()=>JSON.parse(localStorage.getItem(catalogKey) || '[]')
const records=storedRecords().map(record=>{
  const draft=JSON.parse(localStorage.getItem(chatDraftKey(record.id)) || 'null')
  return {...record,draft:draft?.text ?? record.draft}
})
const views = new Map()
let current
paintIcons(document)

function save(record,fields=record) {
  const catalog=storedRecords()
  const previous=catalog.find(entry=>entry.id===record.id)
  if (previous) Object.assign(previous,fields)
  else catalog.unshift(record)
  localStorage.setItem(catalogKey,JSON.stringify(catalog))
}
function basename(path) { return path?.split(/[\\/]/).filter(Boolean).pop() || path }
function documentPreviewSize(root) {
  const width=root.querySelector('#body').clientWidth
  if (width) return {width,source:'open_panel'}
  // Reuse the document layout when a draft is still chat-only or the session
  // is in the background. Measuring a hidden panel would give zero.
  const area=$('workspace')
  const probe=document.createElement('div')
  probe.className='workspace-view has-document'
  probe.classList.toggle('review-focus',root.classList.contains('review-focus'))
  probe.inert=true
  probe.setAttribute('aria-hidden','true')
  Object.assign(probe.style,{position:'fixed',visibility:'hidden',pointerEvents:'none',
    left:'0',top:'0',width:area.clientWidth+'px',height:area.clientHeight+'px'})
  const chatPane=document.createElement('section')
  chatPane.className='conversation'
  const panel=document.createElement('aside')
  panel.className='document'
  const scroll=document.createElement('div')
  scroll.className='scroll'
  const article=document.createElement('article')
  const content=document.createElement('div')
  article.append(content)
  scroll.append(article)
  panel.append(scroll)
  probe.append(chatPane,panel)
  document.body.append(probe)
  try {return {width:content.clientWidth,source:'expected_panel'}}
  finally {probe.remove()}
}
function drawSidebar() {
  $('sessions').replaceChildren(...records.map(record=>{
    const row=document.createElement('button')
    row.className='session-row'
    row.setAttribute('aria-current',String(record===current))
    row.append(graphIcon('chat'))
    const label=document.createElement('span')
    label.textContent=(record.started || record.repoDocument) ? record.title : record.draft.trim().split('\n')[0] || 'New session'
    row.append(label)
    row.title=[label.textContent,record.folder].filter(Boolean).join(' · ')
    if (views.get(record.id)?.running) {
      const dot=document.createElement('i')
      const attention=views.get(record.id).attention
      dot.className=attention?'running-dot needs-input':'running-dot'; dot.title=attention?'Needs your input':'Working';dot.setAttribute('aria-label',dot.title)
      row.append(dot)
    }
    row.onclick=()=>activate(record)
    return row
  }))
  $('session-title').textContent=current?.title || ''
}
function activate(record) {
  current=record
  sessionStorage.setItem(activeSessionKey,record.id)
  localStorage.setItem(activeSessionKey,record.id)
  let view=views.get(record.id)
  if (!view) {view=makeView(record);views.set(record.id,view)}
  $('workspace').replaceChildren(view.root)
  $('header-actions').replaceChildren(view.repositoryButton,view.artifactButton)
  view.show()
  drawSidebar()
}
function create() {
  const defaultAgent=harnesses()[0]
  if (!defaultAgent) return
  const record={id:crypto.randomUUID(),title:'New session',folder:null,harness:defaultAgent.id,draft:'',started:false}
  records.unshift(record);save(record);activate(record)
}
async function attachExistingSession(scope,session,messages) {
  if (session.folder!==scope.folder) throw new Error('The session belongs to a different folder. Select its original folder to continue.')
  const candidates=records.filter(record=>record.started && record.harness===scope.harness && record.folder===scope.folder)
  let known=candidates.find(record=>record.upstreamId===session.id)
  // Older app chats kept the provider ID only in their saved transcript.
  if (!known) {
    const unindexed=candidates.filter(record=>!record.upstreamId)
    await Promise.all(unindexed.map(async record=>{
      const snapshot=await invoke('turn_snapshot',{sessionId:record.id})
      record.upstreamId=snapshot.chat.remote || undefined
    }))
    known=candidates.find(record=>record.upstreamId===session.id)
  }
  if (known) return ()=>{ known.external=true;save(known,{external:true});activate(known) }
  const id=crypto.randomUUID()
  const {folder,identity}=await invoke('use_folder',{sessionId:id,sourceId:scope.sessionId,expectedFolder:scope.folder})
  if (folder!==session.folder || identity!==scope.binding.identity) {
    throw new Error('The selected folder changed. Reopen the session picker to continue.')
  }
  const items=messages.map(({id,kind,text})=>({id:'external:'+id,kind,text}))
  const record={id,title:session.title || 'Untitled session',folder,harness:scope.harness,draft:'',
    started:true,nativeChat:true,external:true,upstreamId:session.id}
  await invoke('save_chat',{sessionId:id,expectedRevision:0,data:JSON.stringify({remote:session.id,commands:[],items,
    title:record.title,harness:record.harness,external:true})})
  return ()=>{ records.unshift(record);save(record);activate(record) }
}
function collapse(value) {
  if(current)views.get(current.id)?.trace('ui.session_sidebar',{open:!value})
  document.body.classList.toggle('collapsed',value)
  $('sidebar').hidden=value
  $('compact-new').hidden=!value
  const toggle=$('sidebar-toggle')
  toggle.setAttribute('aria-expanded',String(!value))
  toggle.title=value?'Show sessions':'Hide sessions'
  toggle.setAttribute('aria-label',toggle.title)
  localStorage.setItem('workspace.collapsed',String(value))
}
$('sidebar-toggle').onclick=()=>collapse(!$('sidebar').hidden)
$('new-session').onclick=create
$('compact-new').onclick=create
collapse(localStorage.getItem('workspace.collapsed')==='true')

function makeView(record) {
  const root=$('session-template').content.firstElementChild.cloneNode(true)
  paintIcons(root)
  const el=id=>root.querySelector('#'+id)
  let binding, folderStale=false
  const providerReads=['list_harness_commands','list_external_sessions','read_external_session']
  const call=async(name,args={})=>{
    const saving=['apply','commit_changes','dismiss','suggest'].includes(name)
    const scoped=providerReads.includes(name) || name==='open_repo_document'
    const requestedBinding=args.binding || (scoped ? binding : undefined)
    try {
      const result=await invoke(name,{...args,...(requestedBinding ? {binding:requestedBinding} : {}),sessionId:record.id})
      if(saving)trace('artifact.'+name,{op:args.op,base:args.base,head:args.head,ids:args.ids || [args.id],targets:args.edits?.map(e=>e.target),result})
      return result
    } catch(error) {
      if (saving) trace('artifact.'+name,{error:String(error)})
      if (String(error).includes('The session folder changed in another window.')) {
        const message=error.message || String(error)
        if (requestedBinding===binding) {
          folderStale=true
          setMenu(false)
          if (!docPane.hidden) panel(false,'folder_changed')
          status.textContent=message
          controls()
        }
        throw Object.assign(new Error(message),{staleFolder:true})
      }
      throw error
    }
  }
  const docPane=root.querySelector('.document')
  const prompt=el('prompt'), menu=el('folder-menu'), status=el('status')
  const artifactButton=document.createElement('button')
  const artifactUpdates=document.createElement('span')
  artifactUpdates.className='document-updates'
  artifactUpdates.setAttribute('aria-hidden','true')
  artifactButton.className='document-button'
  artifactButton.setAttribute('aria-label','Document')
  artifactButton.append(graphIcon('file'),document.createTextNode('Document'),artifactUpdates)
  let choosing=false, bound=false, archived=false, initializing=true, pendingFeedbackId
  const openingFeedback='Opening the document…'
  const trace=(event,detail={},runId=null)=>{call('trace_ui',{event,detail,runId}).catch(e=>console.error('Session trace',e))}
  let hadArtifact=false
  const panelKey=()=>JSON.stringify(['artifact-panel',record.id,record.folder])
  function panel(open,reason){
    docPane.hidden=!open
    if(reason==='user')localStorage.setItem(panelKey(),open?'open':'closed')
    trace('ui.artifact_panel',{open,reason})
  }
  function editFeedback(reference) {
    if (folderStale) return
    if (initializing) {
      pendingFeedbackId=reference.id
      status.textContent=openingFeedback
      return
    }
    if (!artifact.exists) {
      status.textContent='The document for this feedback is unavailable.'
      return
    }
    if (docPane.hidden) {panel(true,'edit_feedback');controls()}
    artifact.editFeedback(reference)
  }
  function openPendingFeedback() {
    if (initializing || !pendingFeedbackId || !root.isConnected) return
    const reference=chat.pendingFeedback().find(item=>item.id===pendingFeedbackId)
    pendingFeedbackId=null
    if (status.textContent===openingFeedback) status.textContent=''
    if (reference && (artifact.exists || !status.textContent)) editFeedback(reference)
  }
  let hadAttention=false
  function exposeRequest() {
    root.classList.remove('review-focus')
    if (!docPane.hidden && matchMedia('(max-width: 800px)').matches) panel(false,'agent_input')
  }
  const chat=mountChat({record,root,call,trace,saveRecord:fields=>save(record,fields),changed(){
    if (chat.attention && !hadAttention && root.isConnected) exposeRequest()
    hadAttention=chat.attention
    controls()
    drawSidebar()
  },
    referencesChanged(numbers){artifact.updateReferences(numbers)},
    locateReference(reference){
      if (folderStale) return
      if (reference.codeEvidenceId) {
        void codeEvidence.open(reference.codeEvidenceId,reference.label)
        return
      }
      if (docPane.hidden && artifact.exists) {panel(true,'locate_reference');controls()}
      if (!artifact.locateReference(reference)) status.textContent='This reference points to content that has changed.'
    },
    editFeedback,
  })
  const codeEvidence=mountCodeEvidence(root,{call,attach:attachReference,folder:()=>record.folder})
  let renderingPreview=false
  async function pollDiagramPreview() {
    const runId=chat.runId
    if (!bound || folderStale || !runId || renderingPreview) return
    renderingPreview=true
    try {
      const request=await call('take_diagram_preview',{runId})
      if (!request || chat.runId!==runId) return
      let result
      try {
        const {renderDiagramPreview}=await import('./diagram-preview.js')
        if (chat.runId!==runId) return
        const {width:panelWidth,source}=documentPreviewSize(root)
        const {diagram,scrollX,scrollY}=request
        const preview=await renderDiagramPreview(diagram,{panelWidth,scrollX,scrollY})
        preview.report.widthSource=source
        result={preview}
      } catch(error) {
        result={error:String(error.message || error).slice(0,400)}
      }
      if (chat.runId===runId) await call('finish_diagram_preview',{runId,id:request.id,...result})
    } catch(error) {
      if (chat.runId===runId) console.warn('Diagram preview request failed',error)
    } finally {renderingPreview=false}
  }
  const artifact=mountArtifact(docPane,call,record.id,attachReference,chat,controls,trace,turnId=>{
    root.classList.remove('review-focus')
    if (matchMedia('(max-width: 800px)').matches) panel(false,'comment_chat')
    controls()
    chat.locateTurn(turnId)
  })
  const repository=mountRepoMarkdown(root,{
    call,folder:()=>record.folder,harness:()=>record.harness,getTitle:()=>artifact.markdownTitle,
    async opened(result) {
      if (!record.started) {
        record.repoDocument=true
        record.title=result.title
        save(record,{repoDocument:true,title:record.title})
        drawSidebar()
      }
      await chat.poll(true)
      panel(true,'user')
      await artifact.refresh()
      controls()
      artifactButton.focus({preventScroll:true})
    },
    reconciled:()=>artifact.refresh(),
  })
  function controls() {
    const agent=findHarness(record.harness)
    const locked=record.started || chat.hasConversationIdentity || chat.busy || choosing || initializing
    el('open').disabled=locked || record.repoDocument || artifact.busy
    el('folder-recovery').hidden=!folderStale
    el('refresh-folder').disabled=choosing || initializing
    el('harness').disabled=locked || folderStale
    el('open-existing-session').hidden=!bound || archived || folderStale || !agent?.canListSessions
    el('open-existing-session').disabled=chat.busy || choosing || initializing
    codeEvidence.setAvailability(bound && !archived && !folderStale,chat.busy || choosing || initializing)
    const feedbackEditDirty=artifact.feedbackEditDirty
    el('start').disabled=archived || folderStale || chat.busy || !agent || !chat.canSubmit || choosing || initializing || artifact.savingFeedback || feedbackEditDirty
    el('feedback-edit-status').hidden=!feedbackEditDirty
    el('start').hidden=chat.busy
    el('stop').hidden=!chat.busy
    el('stop').disabled=!chat.canStop
    syncHarnessPicker()
    chat.renderState(artifact.agentReviewReady,bound && !archived && !folderStale && !choosing && !initializing && Boolean(agent))
    el('repo').textContent=basename(record.folder) || 'Select folder'
    const unsent=chat.pendingFeedback().length
    el('document-unsent').hidden=!unsent
    el('document-unsent').textContent=unsent+' unsent'
    el('document-unsent').setAttribute('aria-label','Show '+unsent+' unsent feedback '+(unsent===1?'item':'items')+' in chat')
    el('open').title=record.folder || 'Select folder'
    repository.setAvailability({
      open:bound && !archived && !folderStale && artifact.loaded && !artifact.exists,
      save:bound && !archived && !folderStale && !!artifact.markdownTitle,
      disabled:initializing || choosing || artifact.busy,
      openingDisabled:chat.busy,
    })
    artifactButton.hidden=!bound || folderStale || !artifact.exists
    artifactUpdates.hidden=!artifact.updates
    artifactUpdates.textContent='Changes'
    const description=artifact.updates ? 'Review incoming document changes' : ''
    artifactButton.setAttribute('aria-description',description)
    artifactButton.title=description
    if (!artifact.exists) {
      if(!docPane.hidden)panel(false,'artifact_unavailable')
      if(artifact.loaded)localStorage.removeItem(panelKey())
    } else if(!folderStale && !hadArtifact && localStorage.getItem(panelKey())!=='closed') {
      panel(true,'artifact_available')
    }
    hadArtifact=artifact.exists
    if (docPane.hidden) root.classList.remove('review-focus')
    const expanded=root.classList.contains('review-focus')
    const expand=el('expand-doc')
    expand.setAttribute('aria-pressed',String(expanded))
    const expandLabel=expanded ? 'Show chat' : 'Expand review'
    expand.title=expandLabel
    expand.lastElementChild.textContent=expandLabel
    artifactButton.setAttribute('aria-expanded',String(!docPane.hidden))
    root.classList.toggle('has-history',record.started || chat.busy)
    root.classList.toggle('has-document',!docPane.hidden)
  }
  let browseRequest=0
  function setMenu(open) {
    if(menu.hidden===open)trace('ui.folder_menu',{open})
    menu.hidden=!open
    el('open').setAttribute('aria-expanded',String(open))
    browseRequest++
    if (!open) return
    const seen=new Set()
    el('recent-folders').replaceChildren()
    for (const other of records) {
      if (!other.folder || seen.has(other.folder)) continue
      seen.add(other.folder)
      const button=document.createElement('button')
      button.type='button';button.title=other.folder
      button.append(graphIcon('folder'),document.createTextNode(basename(other.folder)))
      if (record.folder===other.folder) button.append(graphIcon('check'))
      button.onclick=()=>choose(other.id,undefined,other.folder)
      el('recent-folders').append(button)
    }
    const firstChoice=(el('recent-folders').firstChild || (browserMode ? el('folder-path') : el('browse')))
    firstChoice.focus()
  }
  async function showBinding(current) {
    archived=current.available===false
    binding=archived ? undefined : {folder:current.folder,identity:current.identity}
    folderStale=false
    bound=true
    if (record.folder!==current.folder) {
      record.folder=current.folder
      save(record,{folder:current.folder})
    }
    await artifact.bind(current.folder)
    drawSidebar()
  }

  el('refresh-folder').onclick=async()=>{
    if (!folderStale || choosing) return
    choosing=true
    controls()
    try {
      await showBinding(await call('use_folder',{sourceId:record.id}))
      if (!record.started) chat.commandScopeChanged()
      status.textContent=archived
        ? 'The session folder is unavailable or has changed. The saved conversation and document are available.'
        : 'Folder refreshed. Review your draft before sending.'
    } catch (error) {
      status.textContent=error.message || String(error)
    } finally {
      choosing=false
      controls()
      if (record===current) prompt.focus()
    }
  }

  async function choose(sourceId, typedPath, expectedFolder) {
    if (record.started || chat.hasConversationIdentity || record.repoDocument || choosing || chat.busy || artifact.busy) return
    if(!typedPath)setMenu(false)
    choosing=true;controls()
    el('folder-feedback').textContent=''
    try {
      const next=sourceId ? await call('use_folder',{sourceId,expectedFolder}) : browserMode
        ? await call('bind_folder',{path:typedPath}) : await call('choose_repo')
      if (next) {
        setMenu(false)
        trace('ui.folder_selected',{source:sourceId?'recent':'picker'})
        await showBinding(next)
        chat.commandScopeChanged()
        status.textContent=''
      }
    } catch(error) {
      const feedback=typedPath && !menu.hidden ? el('folder-feedback') : status
      feedback.textContent=error.message || String(error)
    } finally {
      choosing=false;controls()
      if(current===record)(menu.hidden ? prompt : el('folder-path')).focus()
    }
  }
  el('open').onclick=()=>setMenu(menu.hidden)
  el('browse').hidden=browserMode
  el('web-folder').hidden=!browserMode
  el('browse').onclick=()=>choose()
  const folderPath=el('folder-path')
  const folderEntries=el('folder-entries'), folderAction=el('bind-path'), folderFeedback=el('folder-feedback')
  function updateFolderAction(){
    folderAction.textContent=folderPath.value.trim()?'Open folder':'Browse folders…'
  }
  folderPath.oninput=()=>{
    browseRequest++
    folderEntries.replaceChildren()
    folderFeedback.textContent=''
    updateFolderAction()
  }
  async function browse(path){
    const request=++browseRequest
    folderFeedback.textContent='Loading folders…'
    try {
      const listing=await call('list_folders',{path})
      if(request!==browseRequest)return
      folderPath.value=listing.path
      updateFolderAction()
      folderEntries.replaceChildren()
      function addFolder(label,nextPath,icon){
        const button=document.createElement('button')
        button.type='button'
        button.append(graphIcon(icon),document.createTextNode(label))
        button.onclick=()=>browse(nextPath)
        folderEntries.append(button)
      }
      if(listing.parent)addFolder('Parent folder',listing.parent,'folder')
      for(const name of listing.folders)addFolder(name,listing.path.replace(/\/$/,'')+'/'+name,'folder')
      folderFeedback.textContent=listing.folders.length?'':'No subfolders'
      folderAction.focus()
    } catch(error) {
      if(request===browseRequest)folderFeedback.textContent=error.message || String(error)
    }
  }
  function openOrBrowse(){
    const path=folderPath.value.trim()
    if(path)void choose(null,path)
    else void browse(record.folder || '.')
  }
  folderAction.onclick=openOrBrowse
  folderPath.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();openOrBrowse()}}
  root.addEventListener('focusout',e=>{
    // WebKit can blur a menu button to no target between pointerdown and click.
    if (!menu.hidden && e.relatedTarget && !root.querySelector('.folder-wrap').contains(e.relatedTarget)) setMenu(false)
  })
  root.addEventListener('keydown',e=>{
    if (e.key==='Escape' && !menu.hidden) {setMenu(false);el('open').focus()}
  })
  root.addEventListener('pointerdown',e=>{
    if (!menu.hidden && !e.target.closest('.folder-wrap')) setMenu(false)
  })
  artifactButton.onclick=()=>{
    if (artifact.updates && !artifact.reviewingChanges) {
      if (docPane.hidden) panel(true,'user')
      artifact.openChanges()
    } else panel(docPane.hidden,'user')
    controls()
    artifact.fitGraph()
    artifact.poll()
  }
  el('expand-doc').onclick=()=>{const expanded=root.classList.toggle('review-focus');trace('ui.artifact_focus',{expanded});controls();artifact.fitGraph()}
  el('close-doc').onclick=()=>{panel(false,'user');controls();artifactButton.focus()}
  el('document-unsent').onclick=()=>{
    root.classList.remove('review-focus')
    if (matchMedia('(max-width: 800px)').matches) panel(false,'feedback_ready')
    controls()
    prompt.focus()
  }
  const harnessPicker=el('harness')
  harnessPicker.append(...harnesses().map(agent=>new Option(agent.label,agent.id)))
  function syncHarnessPicker() {
    const value=record.harness || ''
    const unavailable=harnessPicker.querySelector('[data-unavailable]')
    if (!findHarness(value) && unavailable?.value!==value) {
      unavailable?.remove()
      const option=new Option(labelForHarness(value)+' (unavailable)',value)
      option.dataset.unavailable=''
      option.disabled=true
      harnessPicker.prepend(option)
    }
    harnessPicker.value=value
  }
  harnessPicker.onchange=async e=>{
    const next=e.target.value
    if (!findHarness(next)) return
    if (record.repoDocument) {
      choosing=true
      controls()
      try { await chat.setDocumentHarness(next,binding) }
      catch (error) { status.textContent=String(error); return }
      finally { choosing=false; controls() }
    }
    record.harness=next
    harnessPicker.querySelector('[data-unavailable]')?.remove()
    save(record,{harness:record.harness})
    status.textContent=''
    chat.commandScopeChanged()
    controls()
  }
  mountExistingSessions(root,{
    call,attach:attachExistingSession,deliveryReview:chat.deliveryReview,
    scope:()=>bound && !archived && !folderStale && !initializing && !choosing && !chat.busy && findHarness(record.harness)?.canListSessions ? {
      sessionId:record.id,folder:record.folder,binding,harness:record.harness,agent:labelForHarness(record.harness),
    } : null,
  })
  chat.renderHighlights()
  prompt.onkeydown=e=>{
    if(e.key==='Enter' && !e.shiftKey && !e.isComposing && !e.defaultPrevented) {
      e.preventDefault(); root.querySelector('form').requestSubmit()
    }
  }
  function attachReference(reference,editor) {
    if (editor) return chat.addReference(reference,editor)
    root.classList.remove('review-focus')
    if (matchMedia('(max-width: 800px)').matches && !docPane.hidden) panel(false,'chat_reference')
    controls()
    return chat.addReference(reference)
  }
  el('stop').onclick=()=>chat.stop()
  root.querySelector('form').onsubmit=e=>{
    e.preventDefault()
    if(initializing || choosing || archived || folderStale || !findHarness(record.harness) || chat.busy || !chat.canSubmit || artifact.savingFeedback)return
    if(artifact.feedbackEditDirty){
      if(docPane.hidden) {panel(true,'finish_feedback_edit');controls()}
      artifact.focusFeedbackEdit()
      return
    }
    if(!bound){setMenu(true);return}
    void chat.submit(binding)
  }
  async function restore() {
    let chatError
    try {await chat.restore()} catch (error) {chatError=error}
    if (record.folder) {
      const current=await call('use_folder',{sourceId:record.id})
      await showBinding(current)
      if (!record.started && !record.repoDocument && artifact.importedTitle) {
        record.repoDocument=true
        record.title=artifact.importedTitle
        save(record,{repoDocument:true,title:record.title})
        drawSidebar()
      }
      if (archived) status.textContent='The session folder is unavailable or has changed. The saved conversation and document are available.'
      else chat.refreshCommands()
    }
    if (chatError) throw chatError
  }
  restore().catch(error=>{status.textContent=String(error)}).finally(()=>{
    initializing=false
    controls()
    openPendingFeedback()
  })
  controls()
  return {root,artifactButton,repositoryButton:repository.button,trace,pollDiagramPreview,pollChat(){if(!initializing)void chat.poll()},get running(){return chat.busy},get attention(){return chat.attention},poll(){if(!initializing && !folderStale)artifact.poll()},show(){
    trace('ui.session_selected')
    if (chat.attention) exposeRequest()
    setMenu(false);controls()
    prompt.focus()
    openPendingFeedback()
  }}
}
const activeId=sessionStorage.getItem(activeSessionKey) || localStorage.getItem(activeSessionKey)
const active=records.find(record=>record.id===activeId) || records[0]

const startupStatus=$('startup-status'), retryStartup=$('retry-startup')
const newSession=$('new-session'), compactNew=$('compact-new')
newSession.disabled=compactNew.disabled=true
async function openWorkspace() {
  retryStartup.hidden=true
  startupStatus.textContent='Connecting to the workspace…'
  try {
    const catalog=await loadHarnessCatalog(active?.id || crypto.randomUUID())
    if (!catalog.length) throw new Error('No coding agents are registered with the workspace.')
  } catch (error) {
    startupStatus.textContent=error.message || String(error)
    retryStartup.hidden=false
    return
  }
  newSession.disabled=compactNew.disabled=false
  if (active) activate(active)
  if (browserMode) {
    try {
      const saved=await invoke('list_saved_chats',{sessionId:active?.id || crypto.randomUUID()})
      const known=new Set(records.map(record=>record.id))
      const recovered=saved.filter(record=>!known.has(record.id))
      records.push(...recovered)
      for (const record of recovered) save(record)
    } catch (error) {console.warn('Could not recover saved chats',error)}
  }
  if (current) drawSidebar()
  else if (records.length) activate(records[0])
  else create()
}
retryStartup.onclick=openWorkspace
void openWorkspace()
setInterval(()=>views.get(current?.id)?.poll(),900)
setInterval(()=>{
  for (const view of views.values()) {
    view.pollChat()
    void view.pollDiagramPreview()
  }
},300)
