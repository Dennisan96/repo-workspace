import {appendDiff} from './change-queue.js'
import {fitDocumentDiagrams} from './diagram.js'
import {documentMarkdown} from './markdown.js'

const fieldNames={title:'Title',body:'Document body',router:'Router label',email:'Email worker label',
  webhook:'Webhook worker label',email_path:'Email delivery arrow',webhook_path:'Webhook delivery arrow',
  router_pos:'Router position',email_pos:'Email worker position',webhook_pos:'Webhook worker position',
}

function element(tag,text,className) {
  const node=document.createElement(tag)
  if (text) node.textContent=text
  if (className) node.className=className
  return node
}

export function mountDocumentHistory(root,{invoke,getCurrent,getViewed,busy,view,restore,beforeOpen,trace}) {
  const $=id=>root.querySelector('#'+id)
  const button=$('document-history'), menu=$('history-menu'), list=$('history-versions')
  const menuStatus=$('history-feedback'), compareButton=$('history-compare')
  const comparison=$('version-compare'), comparisonChanges=$('version-compare-changes')
  const from=$('version-compare-from'), to=$('version-compare-to'), source=$('version-compare-source')
  const compareStatus=$('version-compare-status'), restoreButton=$('history-restore')
  const note=$('history-revision-note')
  let menuRequest=0, compareRequest=0, result, showSource=false, restoring=false
  const activeDoc=()=>getCurrent()?.doc_id
  const errorText=error=>error.message || String(error)

  function closeMenu() {
    menuRequest++
    menu.hidden=true
    button.setAttribute('aria-expanded','false')
  }

  function latest() {
    closeMenu()
    if (getViewed()) view(null)
    button.focus({preventScroll:true})
    trace('artifact.history_latest',{version:getCurrent()?.version})
  }

  async function read({version,note}) {
    if (busy()) return
    const request=++menuRequest, docId=activeDoc()
    menuStatus.textContent='Loading version '+version+'…'
    try {
      const snapshot=await invoke('read_version',{version})
      if (request!==menuRequest || docId!==activeDoc()) return
      if (busy()) {
        menuStatus.textContent='Finish editing before opening a version.'
        return
      }
      closeMenu()
      view({...snapshot,note})
      $('artifact-title').focus({preventScroll:true})
      trace('artifact.history_version',{version})
    } catch(error) {
      if (request===menuRequest) menuStatus.textContent='Could not open version '+version+'. '+errorText(error)
    }
  }

  async function openMenu() {
    if (!getCurrent() || button.disabled) return
    beforeOpen()
    const request=++menuRequest, docId=activeDoc()
    menu.hidden=false
    button.setAttribute('aria-expanded','true')
    list.replaceChildren()
    compareButton.disabled=true
    menuStatus.textContent='Loading versions…'
    try {
      const versions=await invoke('list_version_history')
      if (request!==menuRequest || docId!==activeDoc()) return
      menuStatus.textContent=versions.length?'':'Applied versions appear here.'
      compareButton.disabled=versions.length<2
      for (const [index,revision] of versions.entries()) {
        const {version,note}=revision
        const item=element('li')
        const itemButton=element('button',null,'history-version')
        itemButton.type='button'
        const current=version===(getViewed()?.version ?? getCurrent().version)
        if (current) itemButton.setAttribute('aria-current','true')
        itemButton.append(element('span','Version '+version))
        const status=index===0?'Latest':current?'Viewing':''
        if (status) itemButton.append(element('span',status,'history-version-status'))
        itemButton.onclick=index===0?latest:()=>read(revision)
        item.append(itemButton)
        if (note) item.append(element('p',note,'history-revision-note'))
        list.append(item)
      }
      if (document.activeElement===button || document.activeElement===document.body) {
        list.querySelector('[aria-current]')?.focus()
      }
      trace('artifact.history_opened',{versions:versions.length})
    } catch(error) {
      if (request===menuRequest) menuStatus.textContent='Could not load version history. '+errorText(error)
    }
  }

  function renderComparison() {
    comparisonChanges.replaceChildren()
    if (!result) return
    if (!result.changes.length) {
      compareStatus.textContent='These versions contain the same content.'
      return
    }
    compareStatus.textContent=result.changes.length+(result.changes.length===1?' change':' changes')
    for (const change of result.changes) {
      const section=element('section',null,'change-card')
      const title=(fieldNames[change.target] || change.target)+(change.target==='body'?' · Line '+change.line:'')
      section.append(element('h3',title))
      const changes=element('div',null,'change-diff-lines')
      const markdown=change.target==='body' && getCurrent()?.artifact_id==='document' && !showSource
      if (change.before!=='') appendDiff(changes,change.before,'removed',null,markdown && documentMarkdown.render(change.before))
      if (change.after!=='') appendDiff(changes,change.after,'added',null,markdown && documentMarkdown.render(change.after))
      section.append(changes)
      comparisonChanges.append(section)
    }
    fitDocumentDiagrams(comparisonChanges)
  }

  async function loadComparison() {
    const request=++compareRequest, docId=activeDoc()
    result=null
    comparisonChanges.replaceChildren()
    if (from.value===to.value) {
      compareStatus.textContent='Choose two different versions.'
      return
    }
    compareStatus.textContent='Comparing versions…'
    try {
      const value=await invoke('compare_versions',{from:Number(from.value),to:Number(to.value)})
      if (request!==compareRequest || docId!==activeDoc() || !comparison.open) return
      result=value
      renderComparison()
    } catch(error) {
      if (request===compareRequest) compareStatus.textContent=errorText(error)
    }
  }

  async function compare() {
    const selected=getViewed()?.version
    closeMenu()
    const request=++compareRequest, docId=activeDoc()
    result=null
    comparisonChanges.replaceChildren()
    from.replaceChildren()
    to.replaceChildren()
    from.disabled=to.disabled=true
    showSource=false
    source.setAttribute('aria-pressed','false')
    compareStatus.textContent='Loading versions…'
    comparison.showModal()
    try {
      const versions=await invoke('list_version_history')
      if (request!==compareRequest || docId!==activeDoc() || !comparison.open) return
      if (versions.length<2) {
        compareStatus.textContent='Save at least two versions to compare them.'
        return
      }
      for (const select of [from,to]) {
        select.replaceChildren(...versions.map(({version})=>new Option('Version '+version,version)))
        select.disabled=false
      }
      from.value=selected ?? versions[1].version
      to.value=versions[0].version
      from.focus()
      await loadComparison()
    } catch(error) {
      if (request===compareRequest) compareStatus.textContent=errorText(error)
    }
  }

  button.onclick=()=>menu.hidden?openMenu():closeMenu()
  $('history-latest').onclick=latest
  compareButton.onclick=compare
  $('history-compare-latest').onclick=compare
  $('version-compare-close').onclick=()=>comparison.close()
  comparison.addEventListener('close',()=>{compareRequest++})
  from.onchange=to.onchange=loadComparison
  source.onclick=()=>{
    showSource=!showSource
    source.setAttribute('aria-pressed',String(showSource))
    renderComparison()
  }
  new ResizeObserver(()=>fitDocumentDiagrams(comparisonChanges)).observe(comparisonChanges)
  root.addEventListener('pointerdown',event=>{
    if (!menu.hidden && !event.target.closest('.history-control')) closeMenu()
  })
  restoreButton.onclick=async()=>{
    const snapshot=getViewed()
    if (!snapshot || restoring || busy()) return
    restoring=true
    restoreButton.disabled=true
    try { await restore(snapshot) }
    catch (error) { $('history-status').textContent=errorText(error) }
    finally {
      restoring=false
      restoreButton.disabled=false
    }
  }
  return {
    closeMenu,
    render(snapshot) {
      $('history-banner').hidden=!snapshot
      $('history-status').textContent=snapshot?'Viewing version '+snapshot.version+' · Read-only':''
      note.hidden=!snapshot?.note
      note.textContent=snapshot?.note || ''
    },
  }
}
