import { animateIn, scrollIntoViewSmooth, showButtonFeedback, skeletonRows } from './motion.js'
import {graphIcon} from './icons.js'
import {mountRepoGit} from './repo-git.js'
import {mountCitationUpkeepSettings} from './citation-upkeep-settings.js'
import './repo-markdown.css'

export function documentMatches({title,path},words) {
  return words.every(word=>title.toLocaleLowerCase().includes(word) ||
    (path || 'workspace draft').toLocaleLowerCase().includes(word))
}

export function mountRepoMarkdown(root,{call,folder,harness,getTitle,getDocumentId,opened,reconciled}) {
  const $=id=>root.querySelector('#'+id)
  const button=document.createElement('button')
  button.type='button'
  button.className='repository-open-button'
  button.hidden=true
  button.setAttribute('aria-haspopup','dialog')
  button.setAttribute('aria-label','Repository documents')
  button.title='Repository documents'
  const buttonLabel=document.createElement('span')
  buttonLabel.textContent='Repository documents'
  button.append(graphIcon('book'),buttonLabel)
  const picker=$('repository-documents'), search=$('repository-search')
  mountCitationUpkeepSettings(picker,call)
  const pickerBody=picker.querySelector('.repository-dialog-content')
  const closePicker=picker.querySelector('[data-close-repository-dialog]')
  const results=$('repository-document-results'), pickerStatus=$('repository-documents-status')
  const saveButton=$('save-repository-document'), saveDialog=$('repository-save')
  const saveBody=saveDialog.querySelector('.repository-dialog-content')
  const closeSave=saveDialog.querySelector('[data-close-repository-dialog]')
  const write=$('repository-write'), pathInput=$('repository-save-path')
  const saveStatus=$('repository-save-status'), merge=$('repository-merge-form')
  const rootsField=$('repository-roots'), rootsForm=$('repository-roots-form'), loadMore=$('repository-load-more')
  const pageSize=60
  let entries=[], roots=[], visible=pageSize, pickerBusy=false, pickerRequest=0, saveBusy=false, saveRequest=0, state=null, availability={}
  const git=mountRepoGit(root,{call,folder,getSaveState:()=>({
    state,path:state?.path || pathInput.value.trim(),
  })})

  function close() {
    pickerRequest++
    saveRequest++
    git.resetDiff()
    if (picker.open) picker.close()
    if (saveDialog.open) saveDialog.close()
  }
  function setAvailability(next) {
    availability=next
    button.hidden=!next.open
    button.disabled=!!(next.disabled || next.openingDisabled)
    saveButton.hidden=!next.save
    saveButton.disabled=!!next.disabled
    git.setContext(next.context)
    if (!next.context && (picker.open || saveDialog.open)) close()
  }
  function showLocation(id,path,short=false) {
    const label=$(id)
    label.textContent=short ? path?.split('/').pop() || path : path
    label.title=path || ''
  }
  function errorText(error) {return error.message || String(error)}

  closePicker.onclick=()=>picker.close()
  picker.addEventListener('cancel',event=>{if (pickerBusy) event.preventDefault()})
  picker.addEventListener('close',()=>{
    if (!picker.open && document.activeElement===document.body) button.focus({preventScroll:true})
  })
  function drawResults() {
    const query=search.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
    const matching=entries.filter(entry=>documentMatches(entry,query))
    results.replaceChildren(...matching.slice(0,visible).map(entry=>{
      const item=document.createElement('li')
      const row=document.createElement('button')
      const name=document.createElement('strong')
      const path=document.createElement('span')
      row.type='button'
      if (entry.active) row.setAttribute('aria-current','true')
      name.textContent=entry.title
      path.className='repository-doc-path'
      path.textContent=entry.path || 'Workspace draft'
      row.append(graphIcon('file'),name,path)
      const metaParts=[]
      if (entry.active) metaParts.push('Open')
      else if (entry.version) metaParts.push('v'+entry.version)
      if (entry.chatCount>1) metaParts.push(entry.chatCount+' chats')
      if (metaParts.length) {
        const meta=document.createElement('span')
        meta.className='repository-doc-meta'
        meta.textContent=metaParts.join(' · ')
        row.append(meta)
      }
      row.onclick=()=>void openEntry(entry)
      item.append(row)
      return item
    }))
    loadMore.hidden=matching.length<=visible
    pickerStatus.textContent=matching.length ? '' : entries.length ?
      'No titles or paths match your search.' : 'No Markdown files found in this workspace.'
  }
  function prioritize() {
    const rank=path=>{
      if (!path) return roots.length
      const index=roots.findIndex(root=>root==='.' ? !path.includes('/') : path.startsWith(root+'/'))
      return index===-1 ? roots.length : index
    }
    entries.sort((a,b)=>rank(a.path)-rank(b.path) || (a.path || a.title).localeCompare(b.path || b.title))
    visible=pageSize
    drawResults()
  }
  loadMore.onclick=()=>{visible+=pageSize;drawResults()}
  rootsForm.onsubmit=async event=>{
    event.preventDefault()
    const status=$('repository-roots-status'), submit=rootsForm.querySelector('button')
    const request=pickerRequest
    submit.disabled=true
    try {
      const updated=await call('set_repo_document_roots',{
        roots:rootsField.value.split('\n').map(value=>value.trim()).filter(Boolean),
      })
      if (request!==pickerRequest || !picker.open) return
      roots=updated
      rootsField.value=roots.join('\n')
      prioritize()
      status.textContent='Preferred folders saved.'
      showButtonFeedback(submit,'Saved')
    } catch(error) {
      if (request===pickerRequest && picker.open) status.textContent=errorText(error)
    } finally {
      if (request===pickerRequest && picker.open) submit.disabled=false
    }
  }
  async function openEntry(entry) {
    if (pickerBusy || availability.disabled || availability.openingDisabled) return
    const request=pickerRequest
    const scope=folder()
    pickerBusy=true
    pickerStatus.textContent='Opening '+(entry.path || entry.title)+'…'
    results.inert=true
    search.disabled=true
    closePicker.disabled=true
    try {
      const result=entry.path
        ? await call('open_repo_document',{path:entry.path,harness:harness()})
        : await call('open_document',{docId:entry.docId,harness:harness()})
      if (request!==pickerRequest || !picker.open || scope!==folder() || !root.isConnected) return
      picker.close()
      await opened(result)
    } catch(error) {
      if (request!==pickerRequest || scope!==folder() || !root.isConnected || !availability.context) return
      pickerStatus.textContent=errorText(error)
      if (!picker.open) picker.showModal()
    } finally {
      if (request===pickerRequest) {
        pickerBusy=false
        results.inert=false
        search.disabled=false
        closePicker.disabled=false
      }
    }
  }
  button.onclick=async()=>{
    if (picker.open) return
    pickerBusy=false
    results.inert=false
    closePicker.disabled=false
    const request=++pickerRequest
    const scope=folder()
    showLocation('repository-documents-folder',scope,true)
    search.value=''
    results.replaceChildren(...skeletonRows(5,'li'))
    results.setAttribute('aria-busy','true')
    pickerBody.scrollTop=0
    entries=[]
    visible=pageSize
    loadMore.hidden=true
    $('repository-preferences').open=false
    $('repository-preferences').hidden=true
    $('repository-roots-status').textContent=''
    search.disabled=true
    pickerStatus.textContent='Finding Markdown files…'
    picker.showModal()
    try {
      const [listing,workspace]=await Promise.all([
        call('list_repo_documents'),
        call('list_workspace_documents').catch(()=>({documents:[]})),
      ])
      if (request!==pickerRequest || !picker.open || scope!==folder()) return
      const trackedByPath=new Map()
      const drafts=[]
      for (const doc of workspace?.documents || []) {
        const record={
          docId:doc.id,
          path:doc.filePath || null,
          title:doc.title || 'Untitled document',
          version:doc.version,
          active:Boolean(doc.active),
          attached:Boolean(doc.attached),
          chatCount:doc.sessions?.length || 0,
        }
        if (doc.filePath) trackedByPath.set(doc.filePath,record)
        else drafts.push(record)
      }
      const seenPaths=new Set()
      const merged=[]
      for (const file of listing.entries) {
        seenPaths.add(file.path)
        const tracked=trackedByPath.get(file.path)
        merged.push(tracked ? {...tracked,title:tracked.title || file.title} : {
          docId:null,path:file.path,title:file.title,version:null,active:false,attached:false,chatCount:0,
        })
      }
      for (const [path,tracked] of trackedByPath) {
        if (!seenPaths.has(path)) merged.push(tracked)
      }
      merged.push(...drafts)
      entries=merged
      roots=listing.roots
      rootsField.value=roots.join('\n')
      rootsForm.querySelector('button').disabled=false
      $('repository-preferences').hidden=false
      search.disabled=false
      prioritize()
      animateIn(results)
    } catch(error) {
      if (request===pickerRequest && picker.open) pickerStatus.textContent=errorText(error)
    } finally {
      if (request===pickerRequest && picker.open) {
        results.querySelectorAll('.skeleton-row').forEach(row=>row.remove())
        results.setAttribute('aria-busy','false')
      }
    }
  }
  search.oninput=()=>{visible=pageSize;drawResults()}

  function setSaveBusy(busy, cancellable=false) {
    saveBusy=busy
    for(const control of saveDialog.querySelectorAll('button,input,textarea')) control.disabled=busy
    closeSave.disabled=busy && !cancellable
    if (!busy) {
      write.disabled=state?.saved===true
      $('repository-use-disk').disabled=state?.conflict?.repository===null
    }
    saveDialog.setAttribute('aria-busy',String(busy))
  }
  function display(next) {
    const changed=state?.conflict?.observed!==next.conflict?.observed || state?.version!==next.version
    const conflict=next.conflict
    state=next
    git.resetDiff()
    git.draw()
    $('repository-save-heading').textContent=conflict ? 'Reconcile repository edits' : 'Save to repository'
    showLocation('repository-save-location',next.path || folder(),!next.path)
    $('repository-save-ready').hidden=Boolean(conflict)
    $('repository-conflict').hidden=!conflict
    const actions=$(conflict ? 'repository-conflict-actions' : 'repository-save-actions')
    const review=$('repository-review')
    if (review.parentElement!==actions) actions.prepend(review)
    $('repository-path-field').hidden=Boolean(next.path)
    pathInput.required=!next.path
    write.disabled=next.saved===true
    $('repository-save-description').textContent=next.saved
      ? 'Version '+next.version+' matches the repository file.'
      : 'Write committed version '+next.version+' to the repository. Pending suggestions stay in the workspace.'
    if (conflict) {
      const missing=conflict.repository===null
      $('repository-conflict-description').textContent=missing
        ? 'The file disappeared since it was last synced. Keep your version to recreate it, or merge a new version.'
        : 'The file changed since it was last synced. Compare both Markdown sources and choose what to keep.'
      $('repository-side').hidden=missing
      $('repository-missing').hidden=!missing
      $('repository-side').textContent=conflict.repository
      $('workspace-side').textContent=conflict.workspace
      $('repository-use-disk').hidden=missing
      // Keep typed merge text when a new outside edit arrives. The author
      // can compare against the freshly loaded source before trying again.
      if (merge.hidden && changed) $('repository-merge').value=conflict.workspace
    } else merge.hidden=true
  }
  closeSave.onclick=()=>saveDialog.close()
  saveDialog.addEventListener('cancel',event=>{if (closeSave.disabled) event.preventDefault()})
  saveDialog.addEventListener('close',()=>{
    if (saveDialog.open) return
    saveRequest++
    git.resetDiff()
    if (document.activeElement===document.body) saveButton.focus({preventScroll:true})
  })
  pathInput.oninput=git.resetDiff

  const saveIsCurrent=(request,scope,docId)=>request===saveRequest && saveDialog.open &&
    root.isConnected && scope===folder() && docId===getDocumentId()

  saveButton.onclick=async()=>{
    if (saveDialog.open) return
    const request=++saveRequest, scope=folder(), docId=getDocumentId()
    state=null
    merge.hidden=true
    $('repository-save-heading').textContent='Save to repository'
    showLocation('repository-save-location',folder(),true)
    $('repository-save-ready').hidden=true
    $('repository-conflict').hidden=true
    saveStatus.textContent='Checking the repository file…'
    const slug=getTitle()?.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-')
      .replace(/^-+|-+$/g,'').slice(0,72)
    $('repository-handoff').open=false
    $('repository-handoff-status').textContent=''
    git.resetDiff()
    git.draw()
    setSaveBusy(true,true)
    const placeholders=skeletonRows(3)
    saveBody.prepend(...placeholders)
    saveDialog.showModal()
    saveBody.scrollTop=0
    void git.refresh()
    try {
      const result=await call('repo_document_status',{docId})
      if (!saveIsCurrent(request,scope,docId)) return
      const preferred=result.roots?.[0]
      pathInput.value=(preferred && preferred!=='.' ? preferred+'/' : '')+(slug || 'design')+'.md'
      display(result)
      saveStatus.textContent=''
    } catch(error) {
      if (saveIsCurrent(request,scope,docId)) saveStatus.textContent=errorText(error)
    } finally {
      for (const row of placeholders) row.remove()
      if (request===saveRequest && saveDialog.open) {
        setSaveBusy(false)
        const displayed=/** @type {{path?:string,conflict?:object}|null} */ (state)
        if (displayed && !displayed.path && document.activeElement===closeSave) pathInput.focus({preventScroll:true})
        if (displayed) animateIn($(displayed.conflict ? 'repository-conflict' : 'repository-save-ready'))
      }
    }
  }
  $('repository-save-form').onsubmit=async event=>{
    event.preventDefault()
    if (saveBusy || !state || state.conflict || state.saved) return
    const request=++saveRequest, scope=folder()
    const {version,docId}=state
    const path=state.path || pathInput.value.trim()
    setSaveBusy(true)
    saveStatus.textContent='Saving Markdown…'
    try {
      const result=await call('save_repo_document',{version,path,docId})
      if (!saveIsCurrent(request,scope,docId)) return
      display(result)
      if (result.saved) await reconciled()
      if (!saveIsCurrent(request,scope,docId)) return
      saveStatus.textContent=result.changed ? 'The file changed while you were saving. Review the latest state.'
        : 'Saved version '+version+' to '+path+'.'
      if (result.saved) {
        showButtonFeedback(write,'Saved')
        void git.refresh()
      }
    } catch(error) {
      if (saveIsCurrent(request,scope,docId)) saveStatus.textContent=errorText(error)
    } finally {
      if (request===saveRequest && saveDialog.open) {
        setSaveBusy(false)
        if (state?.conflict) scrollIntoViewSmooth(saveBody,$('repository-conflict-description'))
        closeSave.focus({preventScroll:true})
      }
    }
  }
  async function resolve(choice) {
    if (saveBusy || !state?.conflict) return
    const request=++saveRequest, scope=folder()
    const {version,conflict,docId}=state
    setSaveBusy(true)
    saveStatus.textContent='Checking both versions…'
    try {
      const result=await call('reconcile_repo_document',{version,observed:conflict.observed,choice,docId})
      if (!saveIsCurrent(request,scope,docId)) return
      display(result)
      if (result.reconciled) await reconciled()
      if (!saveIsCurrent(request,scope,docId)) return
      saveStatus.textContent=result.changed ? 'A version changed while this dialog was open. Review the latest comparison.'
        : result.saved ? 'Repository version loaded as version '+result.version+'.'
        : 'Reconciliation recorded. Select Save Markdown to write the workspace version.'
    } catch(error) {
      if (saveIsCurrent(request,scope,docId)) saveStatus.textContent=errorText(error)
    } finally {
      if (request===saveRequest && saveDialog.open) {
        setSaveBusy(false)
        closeSave.focus({preventScroll:true})
      }
    }
  }
  $('repository-use-disk').onclick=()=>resolve({kind:'repository'})
  $('repository-keep-workspace').onclick=()=>resolve({kind:'workspace'})
  $('repository-edit-merge').onclick=()=>{
    if (merge.hidden) {
      $('repository-merge').value=state.conflict.workspace
      merge.hidden=false
    }
    $('repository-merge').focus()
  }
  merge.onsubmit=event=>{
    event.preventDefault()
    void resolve({kind:'merge',markdown:$('repository-merge').value})
  }
  return {button,setAvailability,close,pollGit:git.poll,dispose(){close();git.dispose()}}
}
