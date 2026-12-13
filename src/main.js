import { animateIn } from './motion.js'
import { invoke, browserMode, subscribeArtifactUpdates, subscribeChatUpdates } from './transport.js'
import { chatDraftKey, mountChat } from './chat.js'
import { findHarness, harnesses, labelForHarness, loadHarnessCatalog } from './harness-catalog.js'
import { paintIcons, graphIcon } from './icons.js'
import { mountArtifact } from './artifact.js'
import { mountExistingSessions } from './existing-sessions.js'
import { mountNativeHandoff } from './native-handoff.js'
import { mountCodeEvidence } from './code-evidence.js'
import { mountRepoMarkdown } from './repo-markdown.js'
import { mountWorkspacePicker, workspaceName } from './workspace-picker.js'
import { mountSettingsPage } from './settings.js'
import { reconcileChildren } from './chat-dom.js'
import { mountSidebarDesigns } from './sidebar-designs.js'
import { mountSessionLocator } from './session-locator.js'
import {
  applyDocFont, applyTheme, applyUiDensity, readCachedDocFont, readCachedTheme, readCachedUiDensity,
  resolveDocFont, resolveTheme, resolveUiDensity,
} from './themes.js'

let savedAppearance = {
  theme: applyTheme(readCachedTheme().id).id,
  docFont: applyDocFont(readCachedDocFont()),
  uiDensity: applyUiDensity(readCachedUiDensity()),
  busySubmitBehavior: 'queue',
}
let appearance = savedAppearance

const chatSplitKey='workspace.chatSplit'
function applyChatSplit(ratio) {
  const html=document.documentElement
  html.toggleAttribute('data-chat-split',ratio!==null)
  if (ratio===null) html.style.removeProperty('--chat-split')
  else html.style.setProperty('--chat-split',String(ratio))
}
try {
  const ratio=Number(sessionStorage.getItem(chatSplitKey))
  if (ratio>0 && ratio<1) applyChatSplit(ratio)
} catch {}

const $ = id => document.getElementById(id)
const legacySettingsPrefix = 'workspace.agent-settings.'
const liveTurn = state => ['starting','running','awaiting_input'].includes(state)
const catalogKey = 'workspace.sessions.v1'
const activeSessionKey = 'workspace.activeSession'
const legacyDraftFields = new Set(['body','title','router','email','webhook','email_path','webhook_path'])
const syncChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('repo-workspace-sync') : null
const startupId = crypto.randomUUID()
const records = []
let designs=[]
const views = new Map()
const saveChains = new Map()
const serverRecords = new Set()
let catalogRequest=0
let current, dataDirectory
paintIcons(document)
const showSessionLocator = mountSessionLocator(document.querySelector('.topbar'))

let appearanceWrites = Promise.resolve()
let pendingAppearanceWrites = 0
let appearanceRevision = 0
let settingsAgents, settingsAgentsRead
let agentDefaults={harness:null,models:{},efforts:{},autoThreadTitles:true}
let agentPreferenceRevision=0
let pendingAgentPreferences=0
let agentPreferenceWrites=Promise.resolve()

function applyAgentPreference(key,value) {
  const [field,harness]=key.split(':')
  if (field==='defaultHarness') agentDefaults={...agentDefaults,harness:value}
  else if (field==='autoThreadTitles') agentDefaults={...agentDefaults,autoThreadTitles:value}
  else {
    const group=field==='lastModel' ? 'models' : 'efforts'
    agentDefaults={...agentDefaults,[group]:{...agentDefaults[group],[harness]:value || null}}
  }
  settingsPage.refreshAgents()
}
function trackAgentPreference(key,value) {
  agentPreferenceRevision++
  pendingAgentPreferences++
  applyAgentPreference(key,value)
  return saved=>{
    pendingAgentPreferences--
    agentPreferenceRevision++
    if (saved) syncChannel?.postMessage({type:'agent-defaults'})
    if (!pendingAgentPreferences) void refreshCatalog()
  }
}
function saveAgentPreference(key,value) {
  const finish=trackAgentPreference(key,value)
  const result=agentPreferenceWrites.then(()=>invoke('set_workspace_pref',{
    sessionId:current?.id || startupId,key,value:String(value ?? ''),
  }))
  agentPreferenceWrites=result.catch(()=>{})
  return result.then(()=>finish(true),error=>{finish(false);throw error})
}
function restoreAgentDefaults(stored,revision) {
  if (stored?.agentDefaults && !pendingAgentPreferences && revision===agentPreferenceRevision) {
    agentDefaults=stored.agentDefaults
    settingsPage.refreshAgents()
  }
}
const settingsPage = mountSettingsPage(document, {
  onThemeSelect: value => saveAppearance('theme', value),
  onDocFontSelect: value => saveAppearance('docFont', value),
  onDensitySelect: value => saveAppearance('uiDensity', value),
  onBusySubmitSelect: value => saveAppearance('busySubmitBehavior', value),
  getWorkspaceScope: () => views.get(current?.id)?.settingsScope ?? null,
  getHarnesses: () => settingsAgents ?? harnesses(),
  getAgentDefaults: () => agentDefaults,
  onAgentPreference: saveAgentPreference,
  callAgentSettings: (command,args) => invoke(command,{sessionId:current?.id || startupId,...args}),
  onOpenChange(open) {
    if (open) {
      setDrawerOpen(false, false)
      void refreshSettingsAgents()
    }
  },
})
settingsPage.syncAppearance(appearance)

function showAppearance(next) {
  const themeChanged=appearance.theme!==next.theme
  if (themeChanged) applyTheme(next.theme)
  if (appearance.docFont !== next.docFont) applyDocFont(next.docFont)
  if (appearance.uiDensity !== next.uiDensity) applyUiDensity(next.uiDensity)
  const busyActionChanged=appearance.busySubmitBehavior!==next.busySubmitBehavior
  appearance = next
  settingsPage.syncAppearance(appearance)
  if (busyActionChanged || themeChanged) for (const view of views.values()) view.updateControls()
}

function saveAppearance(key, value) {
  const sessionId = current?.id || startupId
  showAppearance({...appearance, [key]: value})
  appearanceRevision++
  pendingAppearanceWrites++
  appearanceWrites = appearanceWrites.then(async () => {
    try {
      await invoke('set_workspace_pref', {sessionId, key, value})
      savedAppearance = {...savedAppearance, [key]: value}
      syncChannel?.postMessage({type: 'appearance'})
    } catch (error) {
      console.warn('Could not save workspace preference', key, error)
    } finally {
      appearanceRevision++
      pendingAppearanceWrites--
      if (!pendingAppearanceWrites) {
        showAppearance(savedAppearance)
        void refreshCatalog()
      }
    }
  })
}

function readSavedAppearance(stored, revision) {
  // A catalog response can arrive after a selection or a peer update.
  if (pendingAppearanceWrites || revision !== appearanceRevision) return
  savedAppearance = {
    theme: resolveTheme(stored?.theme).id,
    docFont: resolveDocFont(stored?.docFont),
    uiDensity: resolveUiDensity(stored?.uiDensity),
    busySubmitBehavior: stored?.busySubmitBehavior === 'steer' ? 'steer' : 'queue',
  }
  showAppearance(savedAppearance)
}

async function refreshSettingsAgents() {
  if (settingsAgentsRead) return
  try {
    settingsAgentsRead = invoke('list_harnesses', {sessionId: current?.id || startupId})
    settingsAgents = await settingsAgentsRead
    settingsPage.refreshAgents()
  } catch {} finally {
    settingsAgentsRead = undefined
  }
}

function safeJson(raw, fallback=null) {
  if (raw == null) return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

function collectLegacyLocalStorage() {
  const keys = []
  const payload = { sessions: [], drafts: {}, pendingSubmissions: [], docReviewStates: [], agentSettings: [], prefs: {} }
  const reviewBySession = new Map()
  const ensureReview = sessionId => {
    let entry = reviewBySession.get(sessionId)
    if (!entry) {
      entry = { sessionId, fieldDrafts: {} }
      reviewBySession.set(sessionId, entry)
    }
    return entry
  }

  const rawCatalog = localStorage.getItem(catalogKey)
  if (rawCatalog !== null) {
    keys.push(catalogKey)
    const parsed = safeJson(rawCatalog, [])
    if (Array.isArray(parsed)) payload.sessions = parsed
  }
  const rawActive = localStorage.getItem(activeSessionKey)
  if (rawActive !== null) {
    keys.push(activeSessionKey)
    if (rawActive) payload.prefs.activeSession = rawActive
  }
  const rawCollapsed = localStorage.getItem('workspace.collapsed')
  if (rawCollapsed !== null) {
    keys.push('workspace.collapsed')
    payload.prefs.sidebarCollapsed = rawCollapsed
  }

  const legacyRepoDrafts = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (!key) continue
    if (key.startsWith(legacySettingsPrefix)) {
      keys.push(key)
      const suffix=key.slice(legacySettingsPrefix.length)
      const dot=suffix.indexOf('.')
      if (dot<0) continue
      const sessionId=suffix.slice(0,dot)
      const scope=safeJson(suffix.slice(dot+1))
      const settings=safeJson(localStorage.getItem(key))
      if (Array.isArray(scope) && scope.length===3 && scope.every(value=>typeof value==='string') && settings) {
        const [folder,identity,harness]=scope
        payload.agentSettings.push({sessionId,folder,identity,harness,settings})
      }
      continue
    }
    if (key.startsWith('workspace.draft.')) {
      keys.push(key)
      const sessionId = key.slice('workspace.draft.'.length)
      const parsed = safeJson(localStorage.getItem(key))
      if (sessionId && parsed && typeof parsed === 'object') payload.drafts[sessionId] = parsed
      continue
    }
    if (key.startsWith('workspace.submission.')) {
      keys.push(key)
      const rest = key.slice('workspace.submission.'.length)
      const dot = rest.indexOf('.')
      if (dot > 0) {
        const sessionId = rest.slice(0, dot)
        const runId = rest.slice(dot + 1)
        const parsed = safeJson(localStorage.getItem(key))
        if (parsed && typeof parsed === 'object') {
          payload.pendingSubmissions.push({ sessionId, runId, ...parsed })
        }
      }
      continue
    }
    if (key.startsWith('workspace.change-review.')) {
      keys.push(key)
      const sessionId = key.slice('workspace.change-review.'.length)
      const parsed = safeJson(localStorage.getItem(key))
      if (sessionId && parsed && typeof parsed === 'object') {
        const entry = ensureReview(sessionId)
        if (parsed.format === 2) {
          entry.reviewFormat = 2
          entry.reviewHead = parsed.head ?? null
          entry.reviewAccepted = Array.isArray(parsed.accepted) ? parsed.accepted : []
        }
      }
      continue
    }
    if (key.startsWith('[')) {
      const tuple = safeJson(key)
      if (!Array.isArray(tuple)) continue
      if (tuple.length === 3 && tuple[0] === 'artifact-panel' && typeof tuple[1] === 'string') {
        keys.push(key)
        const val = localStorage.getItem(key)
        if (val === 'open' || val === 'closed') ensureReview(tuple[1]).panelState = val
      } else if (tuple.length === 3 && tuple[0] === 'previewed-document-update' && typeof tuple[1] === 'string') {
        keys.push(key)
        const num = Number(localStorage.getItem(key))
        if (Number.isInteger(num) && num > 0) ensureReview(tuple[1]).previewedProposal = num
      } else if (tuple.length === 3 && tuple[0] === 'previewed-feedback' && typeof tuple[1] === 'string') {
        keys.push(key)
        const list = safeJson(localStorage.getItem(key), [])
        if (Array.isArray(list)) ensureReview(tuple[1]).feedbackPreviews = list
      } else if (tuple.length === 3 && typeof tuple[0] === 'string' && legacyDraftFields.has(tuple[2])) {
        keys.push(key)
        const parsed = safeJson(localStorage.getItem(key))
        if (parsed && typeof parsed === 'object') ensureReview(tuple[0]).fieldDrafts[tuple[2]] = parsed
      } else if (tuple.length === 2 && typeof tuple[0] === 'string' && legacyDraftFields.has(tuple[1])) {
        keys.push(key)
        const parsed = safeJson(localStorage.getItem(key))
        if (parsed && typeof parsed === 'object') legacyRepoDrafts.push({ folder: tuple[0], field: tuple[1], value: parsed })
      }
    }
  }

  for (const item of legacyRepoDrafts) {
    const match = payload.sessions.find(s => s.folder === item.folder)
    if (match?.id) {
      const entry = ensureReview(match.id)
      if (!(item.field in entry.fieldDrafts)) entry.fieldDrafts[item.field] = item.value
    }
  }
  payload.docReviewStates = [...reviewBySession.values()]
  return keys.length ? { payload, keys } : null
}

function save(record, fields=record) {
  const payload = {}
  for (const key of ['title','folder','harness','upstreamId','external','started','nativeChat','repoDocument']) {
    if (key in fields) payload[key] = fields[key]
  }
  const previous = saveChains.get(record.id) || Promise.resolve()
  const next = previous
    .then(() => invoke('upsert_session', { sessionId: record.id, session: payload }))
    .then(() => { serverRecords.add(record.id);syncChannel?.postMessage({ type: 'sessions' }) })
    .catch(err => console.warn('Could not save session record', err))
  saveChains.set(record.id, next)
  void next.then(()=>{if (saveChains.get(record.id)===next) saveChains.delete(record.id)})
  return next
}

function documentPreviewSize(root) {
  const width=root.querySelector('#body').clientWidth
  if (width) return {width,source:'open_panel'}
  // A chat-only view still has a predictable document width at its current layout.
  const area=$('workspace')
  const probe=document.createElement('div')
  probe.className='workspace-view has-document'
  probe.classList.toggle('review-focus',root.classList.contains('review-focus'))
  probe.classList.toggle('folio-stage',document.documentElement.dataset.theme==='manuscript')
  probe.classList.toggle('chat-open',root.classList.contains('chat-open'))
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
const searchSessions=/** @type {HTMLInputElement} */ ($('session-search'))
const repositoryFilter=/** @type {HTMLSelectElement} */ ($('session-repository'))
const archiveFilter=$('session-archives')
const sessionDialog=/** @type {HTMLDialogElement} */ ($('session-actions'))
const renameInput=/** @type {HTMLInputElement} */ ($('session-name'))
const archiveAction=/** @type {HTMLButtonElement} */ (sessionDialog.querySelector('[data-session-operation="archive"]'))
const restoreAction=/** @type {HTMLButtonElement} */ (sessionDialog.querySelector('[data-session-operation="restore"]'))
let showArchived=false, managedSession, sessionOperation, managingSession=false, sessionActionAnchor

function sessionLabel(record) {
  return record.customTitle || record.started || record.repoDocument || record.activeDocId
    ? record.title : (record.draft || '').trim().split('\n')[0] || 'New session'
}

const sidebarHeadings=new Map()
const sidebarLines=new Map()
const unreadGroup=Symbol('Unread replies')
const sidebarEmpty=document.createElement('p')
sidebarEmpty.className='session-group'
const resetSearch=document.createElement('button')
resetSearch.className='session-reset'
resetSearch.textContent='Clear search and filters'
resetSearch.onclick=()=>{
  searchSessions.value=repositoryFilter.value=''
  drawSidebar()
  searchSessions.focus()
}
const drawDesigns=mountSidebarDesigns(sessionLabel,drawSidebar,(design,record,review)=>{
  activate(record)
  void views.get(record.id).openDesign(design,review)
})

function makeSessionLine(id) {
  const line=document.createElement('div')
  line.className='session-line'
  const row=document.createElement('button')
  row.className='session-row'
  row.dataset.session=id
  const label=document.createElement('span')
  const copy=document.createElement('span')
  copy.className='session-row-copy'
  const workspace=document.createElement('small')
  workspace.setAttribute('aria-hidden','true')
  copy.append(label,workspace)
  const dot=document.createElement('i')
  dot.className='running-dot'
  dot.setAttribute('aria-hidden','true')
  row.append(graphIcon('chat'),copy)
  const actions=document.createElement('button')
  actions.className='icon-button session-actions-trigger'
  actions.dataset.actions=id
  actions.setAttribute('aria-haspopup','dialog')
  actions.textContent='···'
  const findRecord=()=>records.find(record=>record.id===id)
  row.onclick=()=>{
    const record=findRecord()
    if (record) activate(record)
  }
  actions.onclick=()=>{
    const record=findRecord()
    if (record) openSessionActions(record,actions)
  }
  line.append(row,actions)
  return {line,row,label,workspace,dot,actions}
}

function drawSidebar() {
  const nav=$('sessions')
  const active=document.activeElement
  const focused=active instanceof HTMLElement && nav.contains(active) ? active : null
  const scrollTop=nav.scrollTop
  const previousFolder=repositoryFilter.value
  const available=records.filter(record=>Boolean(record.archivedAt)===showArchived)
  const folders=[...new Set(available.map(record=>record.folder).filter(Boolean))].sort()
  if (JSON.stringify(folders)!==JSON.stringify(Array.from(repositoryFilter.options).slice(1).map(option=>option.value))) {
    repositoryFilter.replaceChildren(new Option('All workspaces',''),...folders.map(folder=>{
      const name=workspaceName(folder)
      const label=folders.some(other=>other!==folder && workspaceName(other)===name) ? folder : name
      const option=new Option(label,folder)
      option.title=folder
      return option
    }))
    if (folders.includes(previousFolder)) repositoryFilter.value=previousFolder
  }
  const search=searchSessions.value.trim().toLocaleLowerCase()
  const groups=new Map()
  const unread=[]
  groups.set(unreadGroup,unread)
  const filtered=available.filter(record=>!repositoryFilter.value || record.folder===repositoryFilter.value)
  for (const record of filtered) {
    if (search && ![sessionLabel(record),record.folder].some(value=>value?.toLocaleLowerCase().includes(search))) continue
    if (record.unreadCompletion) {unread.push(record);continue}
    const folder=record.folder || ''
    if (!groups.has(folder)) groups.set(folder,[])
    groups.get(folder).push(record)
  }
  if (unread.length) unread.sort((a,b)=>b.unreadCompletion-a.unreadCompletion)
  else groups.delete(unreadGroup)
  const desired=[]
  const sessionIds=new Set()
  for (const [folder,sessions] of groups) {
    const promoted=folder===unreadGroup
    let heading=sidebarHeadings.get(folder)
    if (!heading) {
      heading=document.createElement('h3')
      heading.className='session-group'
      heading.textContent=promoted ? 'Unread replies' : workspaceName(folder) || 'No workspace'
      if (!promoted) heading.title=folder
      sidebarHeadings.set(folder,heading)
    }
    desired.push(heading)
    for (const record of sessions) {
      sessionIds.add(record.id)
      let item=sidebarLines.get(record.id)
      if (!item) {
        item=makeSessionLine(record.id)
        sidebarLines.set(record.id,item)
      }
      const {line,row,label,workspace,dot,actions}=item
      line.classList.toggle('session-unread',promoted)
      workspace.hidden=!promoted
      const descriptions=[]
      if (promoted) {
        const name=workspaceName(record.folder) || 'No workspace'
        const text=folders.some(other=>other!==record.folder && workspaceName(other)===name) ? record.folder : name
        if (workspace.textContent!==text) workspace.textContent=text
        descriptions.push('Unread reply',text)
      }
      const name=sessionLabel(record)
      if (label.textContent!==name) label.textContent=name
      row.title=[name,record.folder].filter(Boolean).join(' · ')
      row.setAttribute('aria-current',String(record===current))
      actions.setAttribute('aria-label','Actions for '+name)
      const view=views.get(record.id)
      const state=view ? view.sidebarState : record.turnState
      const working=liveTurn(state)
      const attention=state==='awaiting_input'
      if (working && !dot.parentElement) row.append(dot)
      else if (!working) dot.remove()
      dot.classList.toggle('needs-input',attention)
      dot.title=attention?'Needs your input':'Working'
      if (working) descriptions.push(dot.title)
      if (descriptions.length) row.setAttribute('aria-description',descriptions.join('. '))
      else row.removeAttribute('aria-description')
      desired.push(line)
    }
  }
  const designsSection=drawDesigns(designs,filtered,folders,search)
  if (designsSection) desired.splice(unread.length ? unread.length+1 : 0,0,designsSection)
  if (!desired.length && current) {
    const filtering=search || repositoryFilter.value
    sidebarEmpty.textContent=filtering ? 'No matching chats or designs' : 'No archived sessions'
    desired.push(sidebarEmpty)
    if (filtering) desired.push(resetSearch)
  }
  for (const [folder,heading] of sidebarHeadings) {
    if (groups.has(folder)) continue
    heading.remove()
    sidebarHeadings.delete(folder)
  }
  for (const [id,{line}] of sidebarLines) {
    if (sessionIds.has(id)) continue
    line.remove()
    sidebarLines.delete(id)
  }
  reconcileChildren(nav,desired)
  if (focused?.isConnected && focused!==document.activeElement) focused.focus({preventScroll:true})
  if (nav.scrollTop!==scrollTop) nav.scrollTop=scrollTop
  archiveFilter.setAttribute('aria-pressed',String(showArchived))
  $('session-workspace').textContent=workspaceName(current?.folder) || ''
  $('session-title').textContent=current?.title || ''
  showSessionLocator(current?.id, dataDirectory)
}
searchSessions.oninput=()=>{
  $('sessions').scrollTop=0
  drawSidebar()
}
searchSessions.onfocus=()=>void refreshCatalog()
repositoryFilter.onchange=drawSidebar
archiveFilter.onclick=()=>{showArchived=!showArchived;drawSidebar()}

function openSessionActions(record,anchor) {
  managedSession=record
  sessionActionAnchor=anchor
  renderSessionAction()
  sessionDialog.showModal()
}
function closeSessionActions() {
  sessionDialog.close()
  // Return focus before the user can move to another control.
  const currentTrigger=Array.from($('sessions').querySelectorAll('button.session-actions-trigger')).find(item=>item.getAttribute('data-actions')===managedSession?.id)
  const target=sidebar.hidden ? sidebarToggle
    : sessionActionAnchor?.isConnected ? sessionActionAnchor : currentTrigger || $('new-session')
  target.focus({preventScroll:true})
}
function renderSessionAction(kind) {
  sessionOperation=kind
  const confirm=$('session-action-confirm')
  $('session-actions-title').textContent=kind==='rename'?'Rename session':kind==='delete'?'Delete session':kind==='archive'?'Archive session':sessionLabel(managedSession)
  $('session-actions-menu').hidden=Boolean(kind)
  $('session-name-field').hidden=kind!=='rename'
  $('session-delete-description').hidden=kind!=='delete'
  $('session-archive-description').hidden=kind!=='archive'
  $('session-action-error').hidden=true
  $('session-action-cancel').textContent=kind?'Cancel':'Close'
  confirm.hidden=!kind
  confirm.textContent=kind==='rename'?'Save name':kind==='archive'?'Archive session':'Delete session'
  archiveAction.hidden=Boolean(managedSession.archivedAt)
  restoreAction.hidden=!managedSession.archivedAt
  if (kind==='rename') {renameInput.value=sessionLabel(managedSession);renameInput.focus();renameInput.select()}
  if (kind==='delete' || kind==='archive') $('session-action-cancel').focus()
}
async function changeSession(record,operation) {
  await saveChains.get(record.id)
  const result=await invoke('manage_session',{sessionId:record.id,operation})
  catalogRequest++
  if (result.deleted) forgetSession(record)
  else {
    Object.assign(record,result)
    views.get(record.id)?.updateControls()
    if (operation.kind==='archive' && current===record) activateAvailable()
    if (operation.kind==='restore' && current===record) showArchived=false
  }
  drawSidebar()
  syncChannel?.postMessage({type:'sessions'})
}
function forgetSession(record) {
  records.splice(records.indexOf(record),1)
  serverRecords.delete(record.id)
  views.get(record.id)?.dispose()
  views.delete(record.id)
  saveChains.delete(record.id)
  if (current===record) activateAvailable()
}
function activateAvailable() {
  const next=records.find(record=>!record.archivedAt)
  if (next) activate(next)
  else create()
}
async function submitSessionAction(kind) {
  if (managingSession || !kind) return
  managingSession=true
  try {
    const operation=kind==='rename' ? {kind,title:renameInput.value} : {kind}
    await changeSession(managedSession,operation)
    closeSessionActions()
  } catch (error) {
    const status=$('session-action-error')
    status.textContent=error.message || String(error)
    status.hidden=false
  } finally {managingSession=false}
}
$('session-actions-menu').onclick=event=>{
  const clicked=event.target instanceof HTMLElement ? event.target.closest('button') : null
  const kind=clicked?.dataset.sessionOperation
  if (['rename','archive','delete'].includes(kind)) renderSessionAction(kind)
  else void submitSessionAction(kind)
}
$('session-actions-form').onsubmit=event=>{event.preventDefault();void submitSessionAction(sessionOperation)}
$('session-action-cancel').onclick=()=>{if (!managingSession) closeSessionActions()}
sessionDialog.oncancel=event=>{
  event.preventDefault()
  if (!managingSession) closeSessionActions()
}
function activate(record) {
  setDrawerOpen(false, false)
  settingsPage.close(false)
  if (record!==current) views.get(current?.id)?.hide()
  current=record
  showArchived=Boolean(record.archivedAt)
  sessionStorage.setItem(activeSessionKey,record.id)
  invoke('set_workspace_pref',{sessionId:record.id,key:'activeSession',value:record.id}).catch(()=>{})
  let view=views.get(record.id)
  if (!view) {view=makeView(record);views.set(record.id,view)}
  if (view.root.parentElement!==$('workspace')) $('workspace').replaceChildren(view.root)
  $('header-actions').replaceChildren(view.subagentButton,view.repositoryButton,view.artifactButton)
  view.show()
  drawSidebar()
}
const defaultHarness=()=>findHarness(agentDefaults.harness) || harnesses()[0]
function create() {
  const defaultAgent=defaultHarness()
  if (!defaultAgent) return
  const record={id:crypto.randomUUID(),title:'New session',folder:null,harness:defaultAgent.id,draft:'',started:false,nativeChat:false,repoDocument:false,activeDocId:null}
  record.seedAgentDefaults=true
  records.unshift(record);void save(record);activate(record)
}
async function createChatForDocument(sourceRecord, docId) {
  const defaultAgent=defaultHarness()
  if (!defaultAgent || !sourceRecord.folder || !docId) return
  const id=crypto.randomUUID()
  const folder=await invoke('use_folder',{sessionId:id,sourceId:sourceRecord.id,expectedFolder:sourceRecord.folder})
  if (folder.available===false) throw new Error('The session folder is unavailable or has changed.')
  const opened=await invoke('open_document',{sessionId:id,docId,harness:defaultAgent.id})
  const record={
    id,
    title:opened.title || 'New session',
    folder:sourceRecord.folder,
    harness:defaultAgent.id,
    draft:'',
    started:false,
    nativeChat:true,
    repoDocument:Boolean(opened.path),
    activeDocId:opened.docId,
    seedAgentDefaults:true,
  }
  records.unshift(record)
  serverRecords.add(id)
  syncChannel?.postMessage({type:'sessions'})
  activate(record)
}
async function refreshCatalog() {
  try {
    const request=++catalogRequest
    const before=new Set(serverRecords)
    const requestedAppearanceRevision = appearanceRevision
    const requestedAgentRevision=agentPreferenceRevision
    const requestedSidebarRevision=pendingSidebarWrites ? -1 : sidebarRevision
    const data=await invoke('list_sessions',{sessionId:current?.id || startupId})
    if (request!==catalogRequest) return
    dataDirectory=data?.dataDirectory
    readSavedAppearance(data, requestedAppearanceRevision)
    restoreAgentDefaults(data,requestedAgentRevision)
    restoreSidebar(data, requestedSidebarRevision)
    designs=data?.designs || []
    const remoteRecords=data?.sessions || []
    const known=new Map(records.map(r=>[r.id,r]))
    const remoteIds=new Set(remoteRecords.map(record=>record.id))
    for (const record of [...records]) {
      if (before.has(record.id) && !remoteIds.has(record.id) && !saveChains.has(record.id)) forgetSession(record)
    }
    for (const remote of remoteRecords) {
      serverRecords.add(remote.id)
      const existing=known.get(remote.id)
      if (!existing) records.push(remote)
      else if (!views.has(remote.id)) Object.assign(existing,remote)
      else {
        const wasArchived=Boolean(existing.archivedAt)
        Object.assign(existing,{
          title:remote.title,customTitle:remote.customTitle,generatedTitle:remote.generatedTitle,archivedAt:remote.archivedAt,
          activeDocId:remote.activeDocId,turnState:remote.turnState,turnRevision:remote.turnRevision,
          unreadCompletion:remote.unreadCompletion,
        })
        views.get(existing.id).updateControls()
        if (existing===current && !wasArchived && remote.archivedAt) activateAvailable()
      }
    }
    drawSidebar()
    void settingsPage.refreshWorkspace()
    if (settingsPage.isOpen()) void refreshSettingsAgents()
  } catch {}
}
async function switchToSession(sessionId, turnId=null) {
  let target=records.find(r=>r.id===sessionId)
  if (!target) {
    await refreshCatalog()
    target=records.find(r=>r.id===sessionId)
  }
  if (!target) return
  activate(target)
  if (turnId) views.get(target.id)?.locateTurn(turnId)
}
syncChannel?.addEventListener('message',event=>{
  if (['sessions','agent-defaults'].includes(event.data?.type)) void refreshCatalog()
  if (event.data?.type==='appearance') {
    appearanceRevision++
    if (!pendingAppearanceWrites) void refreshCatalog()
  }
})

async function attachExistingSession(scope,session,pages) {
  if (session.folder!==scope.folder) throw new Error('The session belongs to a different folder. Select its original folder to continue.')
  const saved=await invoke('attach_external_session',{sessionId:scope.sessionId,binding:scope.binding,
    harness:scope.harness,upstreamId:session.id,pages})
  return ()=>{
    let record=records.find(record=>record.id===saved.id)
    if (!record) {
      record=saved
      records.unshift(record)
      serverRecords.add(record.id)
      syncChannel?.postMessage({type:'sessions'})
    }
    activate(record)
    views.get(record.id)?.showTranscript()
  }
}
const narrowSidebar=matchMedia('(max-width: 460px)')
const sidebar=$('sidebar'), sidebarToggle=$('sidebar-toggle')
const sidebarClose=$('close-sidebar'), sidebarScrim=$('sidebar-scrim')
const main=/** @type {HTMLElement} */ (document.querySelector('.main'))
const sidebarCacheKey='workspace.sidebarCollapsed.cache'
let desktopCollapsed=document.documentElement.hasAttribute('data-sidebar-collapsed')
let sidebarTransitionTimer, drawerOpen=false, sidebarRevision=0, sidebarWrites=Promise.resolve(), pendingSidebarWrites=0
const drawerSidebar=()=>narrowSidebar.matches || Boolean($('workspace').querySelector(':scope > .folio-stage'))

function syncSidebar() {
  const drawer=drawerSidebar()
  const open=drawer ? drawerOpen : !desktopCollapsed
  sidebar.hidden=!open
  document.body.toggleAttribute('data-sidebar-ready',true)
  document.body.toggleAttribute('data-drawer-open',drawer && open)
  sidebarClose.hidden=!drawer
  sidebarScrim.hidden=!(drawer && open)
  main.inert=drawer && open
  $('compact-new').hidden=open
  sidebarToggle.setAttribute('aria-expanded',String(open))
  sidebarToggle.title=open?'Hide sessions':'Show sessions'
  sidebarToggle.setAttribute('aria-label',sidebarToggle.title)
  if (drawer && open) {
    sidebar.setAttribute('role','dialog')
    sidebar.setAttribute('aria-modal','true')
  } else {
    sidebar.removeAttribute('role')
    sidebar.removeAttribute('aria-modal')
  }
}

function setDrawerOpen(open, restoreFocus=true) {
  if (drawerOpen===open) return
  drawerOpen=open
  syncSidebar()
  animateIn(sidebar,open?'drawer':null)
  animateIn(sidebarScrim,open?'fade':null)
  if (open) sidebarClose.focus({preventScroll:true})
  else if (restoreFocus) sidebarToggle.focus({preventScroll:true})
}

function collapse(value, persist=false) {
  if (persist) {
    if(current)views.get(current.id)?.trace('ui.session_sidebar',{open:!value})
    document.body.classList.add('sidebar-transition')
    clearTimeout(sidebarTransitionTimer)
    sidebarTransitionTimer=setTimeout(()=>document.body.classList.remove('sidebar-transition'),
      parseFloat(getComputedStyle(document.body).getPropertyValue('--dur-layout'))+32)
    const sessionId=current?.id || startupId
    sidebarRevision++
    pendingSidebarWrites++
    sidebarWrites=sidebarWrites.then(()=>invoke('set_workspace_pref',{sessionId,key:'sidebarCollapsed',value:String(value)}))
      .catch(()=>{}).finally(()=>{pendingSidebarWrites--})
  } else if (desktopCollapsed!==value) {
    document.body.classList.remove('sidebar-transition')
  }
  desktopCollapsed=value
  document.documentElement.toggleAttribute('data-sidebar-collapsed',value)
  try {localStorage.setItem(sidebarCacheKey,String(value))} catch {}
  syncSidebar()
}

function restoreSidebar(stored, revision) {
  if (!pendingSidebarWrites && revision===sidebarRevision) collapse(Boolean(stored?.sidebarCollapsed))
}

sidebarToggle.onclick=()=>{
  if (drawerSidebar()) setDrawerOpen(!drawerOpen)
  else {
    const wasCollapsed=desktopCollapsed
    // Flush the initial track width as well as any interrupted transition.
    void document.body.offsetWidth
    collapse(!wasCollapsed,true)
    animateIn(sidebar,wasCollapsed?'fade':null)
  }
}
sidebarClose.onclick=sidebarScrim.onclick=()=>setDrawerOpen(false)
narrowSidebar.addEventListener('change',()=>{
  const restore=sidebar.contains(document.activeElement) && drawerSidebar()
  document.body.classList.remove('sidebar-transition')
  setDrawerOpen(false,false)
  syncSidebar()
  if (restore) sidebarToggle.focus({preventScroll:true})
})
document.addEventListener('keydown',event=>{
  if (!drawerOpen || event.defaultPrevented || document.querySelector('dialog:modal')) return
  if (event.key==='Escape') {
    event.preventDefault()
    setDrawerOpen(false)
  }
  if (event.key==='Tab') {
    const stops=Array.from(sidebar.querySelectorAll('button:not(:disabled),input,select'))
      .filter(element=>element instanceof HTMLElement && element.offsetWidth)
    const end=event.shiftKey ? stops[0] : stops.at(-1)
    if (document.activeElement!==end) return
    event.preventDefault()
    const target=event.shiftKey ? stops.at(-1) : stops[0]
    if (target instanceof HTMLElement) target.focus()
  }
})
$('new-session').onclick=create
$('compact-new').onclick=create
syncSidebar()

/** @typedef {{prompt:HTMLTextAreaElement} & Record<'open'|'start'|'stop'|'refresh-folder'|'open-existing-session'|'save-repository-document',HTMLButtonElement>} SessionControls */

function makeView(record) {
  const template=/** @type {HTMLTemplateElement} */ ($('session-template'))
  const root=/** @type {HTMLElement} */ (template.content.firstElementChild.cloneNode(true))
  paintIcons(root)
  /**
   * @template {string} Id
   * @param {Id} id
   * @returns {Id extends keyof SessionControls ? SessionControls[Id] : HTMLElement}
   */
  const el=id=>/** @type {Id extends keyof SessionControls ? SessionControls[Id] : HTMLElement} */ (root.querySelector('#'+id))
  let binding, settingsScope, folderStale=false
  const scopedCommands=new Set([
    'list_harness_commands','list_harness_settings','list_external_sessions','read_external_session','read_external_session_image','open_repo_document',
    'list_repo_documents','repo_git_status','compare_repo_document','set_repo_document_roots',
    'repo_document_status','save_repo_document','reconcile_repo_document',
    'record_diagram_preview_width','native_handoff','read_citation_upkeep','set_citation_upkeep',
  ])
  const call=async(name,args={})=>{
    const saving=['apply','commit_changes','commit_diagram_edit','dismiss','suggest'].includes(name)
    const scoped=scopedCommands.has(name)
    const requestedBinding=Object.hasOwn(args,'binding') ? args.binding : scoped ? binding : undefined
    try {
      const result=await invoke(name,{...args,...(requestedBinding ? {binding:requestedBinding} : {}),sessionId:record.id})
      if(saving)trace('artifact.'+name,{op:args.op,base:args.base,head:args.head,ids:args.ids || [args.id],targets:args.edits?.map(e=>e.target),result})
      return result
    } catch(error) {
      if (saving) trace('artifact.'+name,{error:String(error)})
      if (String(error).includes('The session folder changed in another window.')) {
        const message=error.message || String(error)
        // Periodic Git reads should retire the badge without dismissing an
        // open picker or taking over the existing folder recovery flow.
        if (!['repo_git_status','record_diagram_preview_width'].includes(name) && requestedBinding===binding) {
          folderStale=true
          if (current===record) void settingsPage.refreshWorkspace()
          folderPicker.close()
          if (!docPane.hidden) panel(false,'folder_changed')
          status.textContent=message
          controls()
        }
        throw Object.assign(new Error(message),{staleFolder:true})
      }
      throw error
    }
  }
  const docPane=/** @type {HTMLElement} */ (root.querySelector('aside.document'))
  const prompt=el('prompt'), status=el('status')
  const composer=/** @type {HTMLFormElement} */ (root.querySelector('.composer'))
  const toolsToggle=el('folio-tools-toggle')
  const designStarts=root.querySelector('.design-starts')
  const promptPlaceholder=prompt.placeholder
  const compactDocument=matchMedia('(max-width: 800px)')
  const manuscript=()=>document.documentElement.dataset.theme==='manuscript'
  const artifactButton=document.createElement('button')
  const artifactUpdates=document.createElement('span')
  artifactUpdates.className='document-updates'
  artifactUpdates.setAttribute('aria-hidden','true')
  artifactButton.className='document-button'
  artifactButton.setAttribute('aria-label','Document')
  artifactButton.append(graphIcon('file'),document.createTextNode('Document'),artifactUpdates)
  let choosing=false, bound=false, archived=false, initializing=true, disposed=false, pendingFeedbackId, pendingChatTurn
  const openingFeedback='Opening the document…'
  const trace=(event,detail={},runId=null)=>{call('trace_ui',{event,detail,runId}).catch(e=>console.error('Session trace',e))}
  let previousDocId=null
  const conversation=el('conversation-pane')
  const transcript=el('folio-transcript')
  const showChatButton=el('document-chat'), closeChatButton=el('close-folio-chat')
  const folio=()=>manuscript() && !docPane.hidden
  function setComposerTools(open) {
    composer.toggleAttribute('data-tools-open',open)
    toolsToggle.setAttribute('aria-expanded',String(open))
    if (!open) {
      folderPicker.close()
      chat.closeAgentSettings()
    }
  }
  toolsToggle.onclick=()=>setComposerTools(!composer.hasAttribute('data-tools-open'))
  function setTranscript(open,focus=true) {
    if (root.classList.contains('chat-open')===open) return
    root.classList.toggle('chat-open',open)
    if (!open) endSplitDrag()
    showChatButton.setAttribute('aria-expanded',String(open))
    trace('ui.artifact_chat',{open})
    schedulePreviewWidth()
    controls()
    if (focus) (open ? closeChatButton : showChatButton).focus({preventScroll:true})
  }
  showChatButton.setAttribute('aria-controls','folio-transcript')
  showChatButton.setAttribute('aria-expanded','false')
  closeChatButton.onclick=()=>setTranscript(false)
  el('view-folio-reply').onclick=()=>setTranscript(true)
  transcript.onkeydown=event=>{
    if (event.key!=='Escape' || event.defaultPrevented || !folio() || !root.classList.contains('chat-open') ||
      document.querySelector('dialog:modal')) return
    event.preventDefault()
    setTranscript(false)
  }
  function syncFolioStage() {
    const staged=folio()
    const changed=root.classList.contains('folio-stage')!==staged
    root.classList.toggle('folio-stage',staged)
    if (staged) {
      root.classList.remove('review-focus')
      conversation.removeAttribute('aria-label')
      transcript.setAttribute('aria-label','Agent chat')
    } else {
      conversation.setAttribute('aria-label','Agent chat')
      transcript.removeAttribute('aria-label')
    }
    separator.setAttribute('aria-controls',staged ? 'folio-transcript' : 'conversation-pane')
    chat.setDraftDocument(staged ? artifact.docId : null,staged)
    if (root.isConnected && changed) {
      if (!drawerSidebar()) setDrawerOpen(false,false)
      syncSidebar()
    }
  }
  function panel(open,reason){
    if (!open) {artifact.rememberReading();endSplitDrag()}
    const changed=docPane.hidden===open
    docPane.hidden=!open
    root.classList.toggle('has-document',open)
    syncFolioStage()
    if (changed) {
      if (open) {
        animateIn(conversation,null)
        animateIn(docPane,reason==='user' && !folio() && !document.getSelection()?.toString() ? 'pane' : 'fade')
      } else {
        animateIn(docPane,null)
        if (manuscript() && compactDocument.matches) animateIn(conversation,'fade')
      }
      schedulePreviewWidth()
    }
    if (!open) artifact.closeCitationCheck()
    if(reason==='user') artifact.setPanelState(open?'open':'closed')
    trace('ui.artifact_panel',{open,reason})
  }
  async function editFeedback(reference) {
    if (folderStale) return
    if (initializing) {
      pendingFeedbackId=reference.id
      status.textContent=openingFeedback
      return
    }
    if (!(await showReferenceDocument(reference))) return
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
    if (reference && (artifact.exists || !status.textContent)) void editFeedback(reference)
  }
  let hadAttention=false
  function exposeRequest() {
    root.classList.remove('review-focus')
    if (!folio() && !docPane.hidden && compactDocument.matches) panel(false,'agent_input')
  }
  function referenceProblem(reference,message) {
    if (!chat.draftReferences().some(item=>item.id===reference.id)) {
      status.textContent=message
      return
    }
    if (!folio() && compactDocument.matches) panel(false,'reference_unavailable')
    chat.showReferenceProblem(reference,message)
  }
  async function showReferenceDocument(reference) {
    const {docId}=reference
    chat.clearReferenceProblem(reference)
    if (!docId || docId===artifact.docId) return true
    if (chat.busy) {
      status.textContent='Wait for the agent turn to finish before switching documents.'
      return false
    }
    if (artifact.feedbackEditDirty) {
      if (docPane.hidden) {panel(true,'finish_feedback_edit');controls()}
      artifact.focusFeedbackEdit()
      return false
    }
    try {
      await call('open_document',{docId})
      record.activeDocId=docId
      await artifact.refresh(true)
      status.textContent=''
      if (artifact.docId===docId) return true
      referenceProblem(reference,'The original document is unavailable.')
    } catch (error) {
      referenceProblem(reference,error.message || String(error))
    }
    return false
  }
  let artifact
  const chat=mountChat({record,root,call,trace,syncChannel,saveRecord:fields=>{void save(record,fields)},
    agentOptions:{getDefaults:()=>agentDefaults,trackPreference:trackAgentPreference,
      chooseHarness,seedDefaults:record.seedAgentDefaults},

    completionUpdated(){
      void refreshCatalog()
      syncChannel?.postMessage({type:'sessions'})
    },
    getDocumentComments:()=>artifact?.documentComments || [],
    getFeedbackText:()=>artifact?.feedbackDraftText || '',
    revealChatTurn:locateChatTurn,
    changed(){
      if (disposed) return
      if (chat.parentAttention && !hadAttention && root.isConnected) exposeRequest()
      hadAttention=chat.parentAttention
      controls()
      drawSidebar()
    },
    referencesChanged(numbers){artifact?.updateReferences(numbers)},
    async locateReference(reference){
      if (folderStale) return
      if (reference.codeEvidenceId) {
        void codeEvidence.open(reference.codeEvidenceId,reference.label)
        return
      }
      if (!(await showReferenceDocument(reference))) return
      if (docPane.hidden && artifact.exists) {panel(true,'locate_reference');controls()}
      if (folio() && compactDocument.matches) setTranscript(false,false)
      const problem=await artifact.locateReference(reference)
      if (problem) referenceProblem(reference,problem)
    },
    editFeedback,
  })
  const codeEvidence=mountCodeEvidence(root,{call,
    documentId:()=>artifact?.docId,viewedCitation:()=>artifact?.viewedCitation})
  const separator=/** @type {HTMLElement} */ (root.querySelector('.pane-separator'))
  const splitGraph=el('graph')
  let splitDrag, splitSettleTimer
  function splitGeometry() {
    const chatWidth=(folio() ? transcript : conversation).getBoundingClientRect().width
    const width=chatWidth+docPane.getBoundingClientRect().width
    const styles=getComputedStyle(root)
    const minChat=Number(styles.getPropertyValue('--split-min-chat'))
    const minDoc=Number(styles.getPropertyValue('--split-min-doc'))
    const scale=Math.min(1,width/(minChat+minDoc))
    return {width,chatWidth,min:minChat*scale,max:width-minDoc*scale}
  }
  function updateSplitAria({width,min,max},chatWidth) {
    const percent=value=>String(Math.round(100*value/width))
    separator.setAttribute('aria-valuemin',percent(min))
    separator.setAttribute('aria-valuemax',percent(max))
    separator.setAttribute('aria-valuenow',percent(chatWidth))
  }
  function resizeSplit(geometry,width) {
    const chatWidth=Math.max(geometry.min,Math.min(geometry.max,width))
    const ratio=chatWidth/geometry.width
    if (splitDrag?.ratio===undefined && !splitSettleTimer) holdSplitGraph()
    applyChatSplit(ratio)
    updateSplitAria(geometry,chatWidth)
    return ratio
  }
  function persistChatSplit(ratio) {
    try {
      if (ratio===null) sessionStorage.removeItem(chatSplitKey)
      else sessionStorage.setItem(chatSplitKey,String(ratio))
    } catch {}
  }
  function holdSplitGraph() {
    // Keep the legacy SVG's own resize observer from redrawing during the gesture.
    const width=splitGraph.clientWidth
    if (width) root.style.setProperty('--split-graph-width',width+'px')
  }
  function settleSplit() {
    if (splitDrag) return
    clearTimeout(splitSettleTimer)
    splitSettleTimer=null
    root.style.removeProperty('--split-graph-width')
    if (!root.isConnected) return
    artifact.fitGraph()
    schedulePreviewWidth()
  }
  function queueSplitSettle() {
    clearTimeout(splitSettleTimer)
    splitSettleTimer=setTimeout(settleSplit,120)
  }
  separator.onpointerdown=event=>{
    if (splitDrag || event.button!==0 || !event.isPrimary) return
    event.preventDefault()
    separator.focus({preventScroll:true})
    separator.setPointerCapture(event.pointerId)
    splitDrag={id:event.pointerId,startX:event.clientX,direction:manuscript() ? -1 : 1,
      geometry:splitGeometry(),ratio:undefined}
    root.dataset.resizing='true'
  }
  function moveSplit(event) {
    if (event.pointerId!==splitDrag?.id) return
    const {startX,direction,geometry,ratio}=splitDrag
    const delta=(event.clientX-startX)*direction
    if (delta || ratio!==undefined) splitDrag.ratio=resizeSplit(geometry,geometry.chatWidth+delta)
  }
  function endSplitDrag() {
    if (!splitDrag) return
    const {id,ratio}=splitDrag
    splitDrag=null
    delete root.dataset.resizing
    if (separator.hasPointerCapture(id)) separator.releasePointerCapture(id)
    if (ratio!==undefined) persistChatSplit(ratio)
    if (ratio!==undefined || splitSettleTimer) settleSplit()
    else schedulePreviewWidth()
  }
  separator.onpointermove=moveSplit
  separator.onpointerup=event=>{
    if (event.pointerId!==splitDrag?.id) return
    moveSplit(event)
    endSplitDrag()
  }
  separator.onpointercancel=separator.onlostpointercapture=event=>{
    if (event.pointerId===splitDrag?.id) endSplitDrag()
  }
  function resetSplit() {
    if (!document.documentElement.hasAttribute('data-chat-split')) return
    if (!splitSettleTimer) holdSplitGraph()
    applyChatSplit(null)
    persistChatSplit(null)
    const geometry=splitGeometry()
    updateSplitAria(geometry,geometry.chatWidth)
    queueSplitSettle()
  }
  separator.ondblclick=resetSplit
  separator.onkeydown=event=>{
    if (splitDrag || event.altKey || event.ctrlKey || event.metaKey) return
    const {key}=event
    if (!['ArrowLeft','ArrowRight','Home','End','Enter'].includes(key)) return
    event.preventDefault()
    if (key==='Enter') {resetSplit();return}
    const geometry=splitGeometry()
    const step=(manuscript() ? -24 : 24)*(key==='ArrowLeft' ? -1 : 1)
    const width=key==='Home' ? geometry.min : key==='End' ? geometry.max : geometry.chatWidth+step
    persistChatSplit(resizeSplit(geometry,width))
    queueSplitSettle()
  }

  let previewWidthKey,previewWidthFrame,previewWidthDoc
  let previewWidthWrite=Promise.resolve()
  function recordPreviewWidth(force=false) {
    if ((!force && (splitDrag || splitSettleTimer)) || !binding || folderStale || !root.isConnected || document.hidden) return Promise.resolve()
    const docId=artifact?.docId
    const {width,source}=documentPreviewSize(root)
    if (width<3 || width>10_000) return Promise.resolve()
    const key=JSON.stringify([binding.identity,docId,width,source])
    if (!force && key===previewWidthKey) return previewWidthWrite
    previewWidthKey=key
    previewWidthWrite=call('record_diagram_preview_width',{docId,width,source}).catch(()=>{
      if (key===previewWidthKey) previewWidthKey=null
    })
    return previewWidthWrite
  }
  function schedulePreviewWidth() {
    if (previewWidthFrame || splitDrag || splitSettleTimer) return
    previewWidthFrame=requestAnimationFrame(()=>{
      previewWidthFrame=null
      if (separator.offsetWidth && !splitDrag) {
        const geometry=splitGeometry()
        updateSplitAria(geometry,geometry.chatWidth)
      }
      void recordPreviewWidth()
    })
  }
  const previewObserver=new ResizeObserver(schedulePreviewWidth)
  previewObserver.observe(root)
  previewObserver.observe(el('body'))
  previewObserver.observe(conversation)
  previewObserver.observe(transcript)
  function locateChatTurn(turnId) {
    if (initializing) {pendingChatTurn=turnId;return}
    if (!root.isConnected) return
    root.classList.remove('review-focus')
    if (folio()) setTranscript(true)
    else if (!docPane.hidden && compactDocument.matches) panel(false,'comment_chat')
    controls()
    if (!chat.locateTurn(turnId)) {
      void chat.poll(true).then(()=>{
        if (root.isConnected) chat.locateTurn(turnId)
      }).catch(()=>{})
    }
  }

  artifact=mountArtifact(docPane,call,record.id,attachReference,chat,controls,trace,(turnId,originSessionId)=>{
    if (originSessionId && originSessionId!==record.id) {
      void switchToSession(originSessionId,turnId)
      return
    }
    locateChatTurn(turnId)
  },{
    onNewChatForDocument:docId=>{
      if (bound && !archived && !folderStale && !chat.busy) {
        void createChatForDocument(record,docId).catch(error=>{status.textContent=error.message || String(error)})
      }
    },
    onSwitchChat:sessionId=>{ void switchToSession(sessionId) },
    showUnsentFeedback,
    showFeedbackComposer,
    showCodeEvidence:codeEvidence,
  })
  const repository=mountRepoMarkdown(root,{
    call,folder:()=>record.folder,harness:()=>record.harness,getTitle:()=>artifact.markdownTitle,getDocumentId:()=>artifact.docId,
    async opened(result) {
      const updates={}
      if (!record.started) {
        record.repoDocument=Boolean(result.path)
        record.title=result.title
        updates.repoDocument=record.repoDocument
        updates.title=record.title
      }
      record.activeDocId=result.docId
      await save(record,updates)
      drawSidebar()
      await chat.poll(true)
      panel(true,'user')
      await artifact.refresh(true)
      controls()
      // Loading can finish after the reader has tabbed into the sidebar or composer.
      if (document.activeElement===repository.button || document.activeElement===document.body) {
        const target=folio() ? showChatButton : artifactButton
        target.focus({preventScroll:true})
      }
    },
    reconciled:()=>artifact.refresh(),
  })
  const handoff=mountNativeHandoff(root,{
    call,chat,record,getDocumentId:()=>artifact.markdownTitle ? artifact.docId : null,
    saveDocument:()=>{
      if (docPane.hidden) {panel(true,'user');controls()}
      const save=el('save-repository-document')
      if (save.disabled || save.hidden) return
      el('repository-save').addEventListener('close',()=>el('open-native-handoff').click(),{once:true})
      save.click()
    },
  })
  const macKeyboard=/Mac|iPhone|iPad/.test(navigator.platform)
  const primaryBusyAction=()=>appearance.busySubmitBehavior
  const secondaryBusyAction=()=>primaryBusyAction()==='queue' ? 'steer' : 'queue'
  function syncCompactDocumentChat() {
    root.toggleAttribute('data-compact-document-chat',compactDocument.matches && artifact.exists && !folderStale)
  }
  function controls() {
    syncCompactDocumentChat()
    syncFolioStage()
    const agent=findHarness(record.harness)
    const sessionArchived=Boolean(record.archivedAt)
    el('archived-session').hidden=!sessionArchived
    prompt.closest('form').hidden=sessionArchived
    prompt.readOnly=initializing || sessionArchived || chat.composerLocked
    prompt.setAttribute('aria-busy',String(initializing))
    const folderTrigger=el('open')
    const locked=record.started || chat.hasConversationIdentity || chat.busy || choosing || initializing
    folderTrigger.disabled=locked || chat.documentOnly || record.repoDocument || artifact.busy
    designStarts.toggleAttribute('hidden',sessionArchived || artifact.exists)
    for (const button of designStarts.querySelectorAll('button')) {
      button.disabled=locked || archived || folderStale || artifact.busy || (bound && !artifact.loaded)
    }
    el('folder-recovery').hidden=!folderStale
    el('refresh-folder').disabled=choosing || initializing
    el('open-existing-session').hidden=sessionArchived || !bound || archived || folderStale || !agent?.canListSessions
    el('open-existing-session').disabled=chat.busy || choosing || initializing
    handoff.setAvailability({
      visible:!sessionArchived && chat.hasConversationIdentity && Boolean(agent?.canResumeInTerminal),
      commandReady:bound && !archived && !folderStale && !initializing && !choosing,
      documentReady:!artifact.busy,
    })
    if (folderStale) existingSessions?.close()
    const feedbackEditDirty=artifact.feedbackEditDirty
    el('feedback-edit-status').hidden=!feedbackEditDirty
    const blocked=archived || folderStale || !agent || !chat.canSubmit || choosing || initializing || artifact.savingFeedback || feedbackEditDirty
    const start=/** @type {HTMLButtonElement} */ (el('start'))
    if (chat.busy) {
      const steer=primaryBusyAction()==='steer'
      const label=steer ? 'Steer turn' : 'Queue message'
      const hint=steer ? chat.steerHint : 'Queue message'
      const reason=steer ? chat.steerBlock : chat.queueBlock
      start.setAttribute('aria-label',label)
      start.title=reason || hint+' (Enter)'
      start.disabled=blocked || (steer ? !chat.canSteer : !chat.canQueue)
    } else {
      start.setAttribute('aria-label','Send message')
      start.title='Send message'
      start.disabled=blocked
    }
    el('stop').hidden=!chat.busy
    el('stop').disabled=!chat.canStop
    chat.renderState(artifact.agentReviewReady,{
      binding,restoring:initializing,canChooseAgent:!locked && !folderStale,
      settingsEnabled:!sessionArchived && !archived && !folderStale && !choosing && !initializing && Boolean(agent),
      enabled:bound && !archived && !folderStale && !choosing && !initializing && Boolean(agent),
    })
    const folderName=workspaceName(record.folder)
    el('repo').textContent=folderName || 'Select workspace'
    folderTrigger.toggleAttribute('data-unbound',!folderName)
    if (folderName) folderTrigger.removeAttribute('aria-label')
    else folderTrigger.setAttribute('aria-label','Select workspace')
    const unsent=chat.pendingFeedback(artifact.docId).length
    el('document-unsent').setAttribute('aria-description','For this document')
    el('document-unsent').hidden=!unsent
    el('document-unsent').textContent=unsent+' unsent here'
    el('document-unsent').setAttribute('aria-label','Show '+unsent+' unsent feedback '+(unsent===1?'item':'items')+' in chat')
    folderTrigger.title=record.folder || 'Select workspace'
    repository.setAvailability({
      context:!sessionArchived && bound && !archived && !folderStale && !choosing && !initializing,
      open:bound && !archived && !folderStale && artifact.loaded,
      save:bound && !archived && !folderStale && !!artifact.markdownTitle,
      disabled:initializing || choosing || artifact.busy,
      openingDisabled:chat.busy || feedbackEditDirty,
    })
    artifactButton.hidden=!bound || folderStale || !artifact.exists
    artifactUpdates.hidden=!artifact.updates
    artifactUpdates.textContent='Changes'
    const description=artifact.updates ? 'Review incoming document changes' : ''
    artifactButton.setAttribute('aria-description',description)
    artifactButton.title=description
    if (!artifact.exists) {
      if(!docPane.hidden)panel(false,'artifact_unavailable')
      if(artifact.loaded && artifact.panelState) artifact.setPanelState(null)
    } else if(!folderStale && previousDocId!==artifact.docId && artifact.panelState!=='closed' &&
      (chat.requestedDesign || !previousDocId)) {
      panel(true,'artifact_available')
    }
    previousDocId=artifact.docId
    docPane.toggleAttribute('data-matches-session',!!record.title && el('artifact-title').textContent===record.title)
    if (docPane.hidden) root.classList.remove('review-focus')
    const expanded=root.classList.contains('review-focus')
    const expand=el('expand-doc')
    expand.setAttribute('aria-pressed',String(expanded))
    const expandLabel=expanded ? 'Show chat' : 'Expand review'
    expand.title=expandLabel
    expand.lastElementChild.textContent=expandLabel
    artifactButton.setAttribute('aria-expanded',String(!docPane.hidden))
    chat.setLayout(record.started || chat.busy,!docPane.hidden,initializing)
    prompt.placeholder=initializing ? 'Restoring draft…' : docPane.hidden ? promptPlaceholder : folio() ? 'Message…' : 'Reply in chat…'
    if (previewWidthDoc!==artifact.docId) {
      previewWidthDoc=artifact.docId
      schedulePreviewWidth()
    }
  }
  async function showBinding(next) {
    if (disposed) return
    archived=next.available===false
    binding=archived ? undefined : {folder:next.folder,identity:next.identity}
    folderStale=false
    const workspaceBinding = binding
    settingsScope = workspaceBinding && {
      sessionId: record.id,
      folder: workspaceBinding.folder,
      call: (name, args) => call(name, {...args, binding:workspaceBinding}),
    }
    if (record===current) void settingsPage.refreshWorkspace()
    bound=true
    if (record.folder!==next.folder) {
      record.folder=next.folder
      await save(record,{folder:next.folder})
    }
    await artifact.bind(next.folder)
    schedulePreviewWidth()
    drawSidebar()
  }

  el('refresh-folder').onclick=async()=>{
    if (!folderStale || choosing) return
    choosing=true
    controls()
    try {
      await showBinding(await call('use_folder',{sourceId:record.id}))
      chat.commandScopeChanged()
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

  async function chooseWorkspace({sourceId,path,expectedFolder}) {
    if (el('open').disabled) return false
    choosing=true
    controls()
    try {
      await chat.flushAgentSettings()
      const next=sourceId ? await call('use_folder',{sourceId,expectedFolder}) : path
        ? await call('bind_folder',{path}) : await call('choose_repo')
      if (!next) return false
      if (next.available===false) throw new Error('The session folder is unavailable or has changed.')
      if (expectedFolder && next.folder!==expectedFolder) throw new Error('The selected folder changed. Choose the folder again.')
      trace('ui.folder_selected',{source:sourceId?'recent':'picker'})
      await showBinding(next)
      chat.commandScopeChanged()
      status.textContent=''
      return true
    } finally {
      choosing=false
      controls()
    }
  }
  const folderPicker=mountWorkspacePicker(root,{
    call,choose:chooseWorkspace,currentFolder:()=>record.folder,records:()=>[record,...records],trace,
    focusComposer:()=>{if (current===record) prompt.focus()},
  })
  function startDesignTask(task) {
    if (bound) task()
    else folderPicker.open(task)
  }
  el('new-design').onclick=()=>startDesignTask(chat.startDesign)
  el('review-markdown').onclick=()=>startDesignTask(()=>repository.button.click())
  artifactButton.onclick=()=>{
    if (artifact.updates && !artifact.reviewingChanges) {
      if (docPane.hidden) panel(true,'user')
      artifact.openChanges()
    } else panel(docPane.hidden,'user')
    controls()
    artifact.fitGraph()
    artifact.invalidate()
  }
  el('expand-doc').onclick=()=>{const expanded=root.classList.toggle('review-focus');trace('ui.artifact_focus',{expanded});controls();artifact.fitGraph()}
  el('close-doc').onclick=()=>{panel(false,'user');controls();artifactButton.focus()}
  showChatButton.onclick=()=>{
    if (folio()) setTranscript(!root.classList.contains('chat-open'))
    else {panel(false,'show_chat');controls();prompt.focus()}
  }
  function showFeedbackComposer(reason='feedback_ready') {
    root.classList.remove('review-focus')
    if (folio()) {
      if (compactDocument.matches) setTranscript(false,false)
    } else if (compactDocument.matches && !docPane.hidden) panel(false,reason)
    controls()
  }
  function showUnsentFeedback(feedbackId=undefined) {
    showFeedbackComposer()
    prompt.focus()
    if (feedbackId) chat.revealFeedback(feedbackId)
  }
  el('document-unsent').onclick=()=>showUnsentFeedback(chat.pendingFeedback(artifact.docId)[0]?.id)
  async function chooseHarness(next) {
    if (!findHarness(next) || record.started || chat.hasConversationIdentity || chat.busy || choosing) return
    const previous=record.harness
    record.harness=next
    status.textContent=''
    chat.commandScopeChanged()
    if (chat.documentOnly) {
      choosing=true
      controls()
      try { await chat.setDocumentHarness(next,binding) }
      catch (error) { record.harness=previous;status.textContent=String(error);return }
      finally { choosing=false;controls() }
    } else controls()
    void save(record,{harness:next})
    void saveAgentPreference('defaultHarness',next).catch(error=>{status.textContent=String(error)})
  }
  const existingSessions=mountExistingSessions(root,{
    call,attach:attachExistingSession,deliveryReview:()=>{
      const review=chat.deliveryReview()
      return review && {...review,binding}
    },
    scope:()=>bound && !archived && !folderStale && !initializing && !choosing && !chat.busy && findHarness(record.harness)?.canListSessions ? {
      sessionId:record.id,folder:record.folder,binding,harness:record.harness,agent:labelForHarness(record.harness),
    } : null,
  })
  chat.renderHighlights()
  prompt.onkeydown=e=>{
    if (e.key!=='Enter' || e.isComposing || e.defaultPrevented) return
    if (chat.busy && e.altKey) return
    const modified=macKeyboard ? e.metaKey : e.ctrlKey
    if (chat.busy && modified) {
      e.preventDefault()
      if (e.shiftKey) chat.promoteOldest()
      else submitComposer(secondaryBusyAction())
    } else if (!e.shiftKey && (!chat.busy || (!e.metaKey && !e.ctrlKey))) {
      e.preventDefault()
      composer.requestSubmit()
    }
  }
  function attachReference(reference,editor) {
    if (editor) return chat.addReference(reference,editor)
    showFeedbackComposer('chat_reference')
    return chat.addReference(reference)
  }
  el('stop').onclick=()=>chat.stop()
  el('restore-session').onclick=()=>changeSession(record,{kind:'restore'}).then(()=>prompt.focus()).catch(error=>{status.textContent=String(error)})
  function submitComposer(action) {
    if(initializing || record.archivedAt || choosing || archived || folderStale || !findHarness(record.harness) ||
      !chat.canSubmit || (action==='queue' && !chat.canQueue) || (action==='steer' && !chat.canSteer) || artifact.savingFeedback)return
    if(action!=='retry' && artifact.feedbackEditDirty){
      if(docPane.hidden) {panel(true,'finish_feedback_edit');controls()}
      artifact.focusFeedbackEdit()
      return
    }
    if(!bound){folderPicker.open();return}
    const expected=binding
    const targetRunId=chat.runId
    void chat.submit(expected,action,targetRunId,Promise.all([recordPreviewWidth(true),saveChains.get(record.id)]).then(()=>{}))
  }
  el('model-retry-send').onclick=()=>submitComposer('retry')
  composer.onsubmit=e=>{
    e.preventDefault()
    submitComposer(chat.busy ? primaryBusyAction() : 'send')
  }
  async function restore() {
    let chatError
    try {await chat.restore()} catch (error) {chatError=error}
    if (!disposed && record.folder) {
      const current=await call('use_folder',{sourceId:record.id})
      await showBinding(current)
      if (!record.started && !record.repoDocument && artifact.importedTitle) {
        record.repoDocument=true
        record.title=artifact.importedTitle
        void save(record,{repoDocument:true,title:record.title})
        drawSidebar()
      }
      if (archived) status.textContent='The session folder is unavailable or has changed. The saved conversation and document are available.'
      else chat.refreshCommands()
    }
    if (chatError) throw chatError
  }
  if (record.activeDocId || record.repoDocument) root.setAttribute('data-restoring-chat','')
  const restored=restore().catch(error=>{status.textContent=String(error)}).finally(()=>{
    initializing=false
    if (!disposed) {
      controls()
      root.removeAttribute('data-restoring-chat')
      if (root.isConnected) chat.show()
      openPendingFeedback()
      if (pendingChatTurn) {
        const turnId=pendingChatTurn
        pendingChatTurn=null
        locateChatTurn(turnId)
      }
    }
  })
  compactDocument.addEventListener('change',syncCompactDocumentChat)
  controls()
  return {
    root,
    artifactButton,
    subagentButton:chat.subagentButton,
    repositoryButton:repository.button,
    trace,
    updateControls:controls,
    get settingsScope() {return folderStale ? null : settingsScope},
    async openDesign(design,review) {
      const initialFocus=document.activeElement
      await restored
      // A mounted chat may have changed documents in another window. Wait for
      // show() to finish refreshing it before deciding whether to switch.
      try {await artifact.refreshed}
      catch (error) {status.textContent=error.message || String(error);return}
      if (!root.isConnected || disposed || folderStale) return
      if (design.folder!==record.folder) {
        status.textContent='This workspace changed. Search again to open the design.'
        void refreshCatalog()
        return
      }
      if (artifact.busy || choosing) {
        status.textContent='Finish the current edit before opening a design.'
        return
      }
      if (!(await showReferenceDocument({docId:design.id})) || !root.isConnected) return
      panel(true,'user')
      controls()
      // Keep Restore session or a control the user reached while loading.
      const focused=document.activeElement
      const preserveFocus=focused instanceof HTMLElement && focused!==document.body &&
        (record.archivedAt || focused!==initialFocus)
      artifact.resumeReading(review,preserveFocus ? focused : null)
      void refreshCatalog()
    },
    hide() {
      artifact.rememberReading()
      endSplitDrag()
      chat.hide()
      setComposerTools(false)
      repository.close()
      existingSessions.close()
      handoff.close()
      artifact.closeCitationCheck()
    },
    dispose() {
      existingSessions.close()
      disposed=true
      endSplitDrag()
      clearTimeout(splitSettleTimer)
      previewObserver.disconnect()
      compactDocument.removeEventListener('change',syncCompactDocumentChat)
      if (previewWidthFrame) cancelAnimationFrame(previewWidthFrame)
      artifact.dispose()
      repository.dispose()
      chat.dispose()
    },
    locateTurn:locateChatTurn,
    showTranscript() {if (manuscript()) setTranscript(true,false)},
    pollChat() {
      if (!initializing && !disposed) void chat.poll().then(()=>chat.acknowledgeVisibleCompletion()).catch(()=>{})
    },
    get sidebarState() {return chat.sidebarState},
    get needsPoll() {return chat.busy || liveTurn(chat.sidebarState)},
    pollGit() {
      if (initializing || folderStale) return
      repository.pollGit()
    },
    artifactUpdated() {
      if (!initializing && bound && !folderStale) artifact.invalidate()
    },
    show() {
      if (!initializing) {chat.show();this.pollChat()}
      trace('ui.session_selected')
      if (chat.parentAttention) exposeRequest()
      folderPicker.close()
      chat.closeAgentSettings()
      controls()
      syncSidebar()
      if (!initializing && bound && !folderStale) artifact.invalidate()
      schedulePreviewWidth()
      if (record.archivedAt) el('restore-session').focus()
      else prompt.focus()
      openPendingFeedback()
    },
  }
}

const startupStatus=$('startup-status'), retryStartup=$('retry-startup')
const newSession=/** @type {HTMLButtonElement} */ ($('new-session'))
const compactNew=/** @type {HTMLButtonElement} */ ($('compact-new'))
newSession.disabled=compactNew.disabled=true
async function openWorkspace() {
  retryStartup.hidden=true
  startupStatus.textContent='Connecting to the workspace…'
  try {
    const catalog=await loadHarnessCatalog(startupId)
    settingsPage.refreshAgents()
    if (!catalog.length) throw new Error('No coding agents are registered with the workspace.')
    const legacy=collectLegacyLocalStorage()
    if (legacy) {
      await invoke('migrate_client_state',{sessionId:startupId,payload:legacy.payload})
      for (const key of legacy.keys) localStorage.removeItem(key)
    }
    const requestedAppearanceRevision = appearanceRevision
    const requestedAgentRevision=agentPreferenceRevision
    const requestedSidebarRevision=pendingSidebarWrites ? -1 : sidebarRevision
    const stored=await invoke('list_sessions',{sessionId:startupId})
    dataDirectory=stored?.dataDirectory
    readSavedAppearance(stored, requestedAppearanceRevision)
    restoreAgentDefaults(stored,requestedAgentRevision)
    designs=stored?.designs || []
    records.length=0
    serverRecords.clear()
    for (const item of stored?.sessions || []) {records.push(item);serverRecords.add(item.id)}
    restoreSidebar(stored, requestedSidebarRevision)
    newSession.disabled=compactNew.disabled=searchSessions.disabled=false
    const preferredId=sessionStorage.getItem(activeSessionKey) || stored?.activeSession
    const active=records.find(record=>record.id===preferredId) || records.find(record=>!record.archivedAt)
    if (active) activate(active)
    else create()
  } catch (error) {
    startupStatus.textContent=error.message || String(error)
    retryStartup.hidden=false
    return
  }
}
retryStartup.onclick=openWorkspace
const artifactUpdated=()=>{
  views.get(current?.id)?.artifactUpdated()
  if (current) void refreshCatalog()
}
void subscribeArtifactUpdates(artifactUpdated).catch(error=>console.warn('Could not subscribe to workspace documents',error))
window.addEventListener('focus',()=>{
  artifactUpdated()
  views.get(current?.id)?.pollChat()
})
document.addEventListener('visibilitychange',()=>{
  if (document.visibilityState==='visible') views.get(current?.id)?.pollChat()
})
let catalogPush
void subscribeChatUpdates(frame=>{
  if (frame.kind!=='invalidate' || frame.scope!=='catalog' || !current || catalogPush) return
  catalogPush=setTimeout(()=>{catalogPush=null;void refreshCatalog()},60)
}).catch(()=>{})
void openWorkspace()
setInterval(()=>views.get(current?.id)?.pollGit(),900)
setInterval(()=>{
  for (const view of views.values()) {
    if (view.needsPoll) view.pollChat()
  }
},300)
setInterval(()=>views.get(current?.id)?.pollChat(),1200)
setInterval(()=>{if (current) void refreshCatalog()},4000)
