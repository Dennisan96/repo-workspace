import { showButtonFeedback } from './motion.js'
import { labelForHarness } from './harness-catalog.js'

export function mountNativeHandoff(root,{call,chat,record,getDocumentId,saveDocument}) {
  const $=id=>root.querySelector('#'+id)
  const trigger=$('open-native-handoff'), dialog=$('native-handoff'), close=$('close-native-handoff')
  const heading=$('native-handoff-heading'), action=$('native-handoff-action'), end=$('native-end-handoff')
  const status=$('native-handoff-status'), shell=$('native-handoff-shell'), documentPath=$('native-handoff-path')
  const copyCommand=$('native-copy-command'), copyPath=$('native-copy-path'), save=$('native-save-document')
  let availability={}, current, busy=false, reading=false, generation=0, canEnd=false
  const currentRequest=request=>request===generation && dialog.open && root.isConnected

  function draw() {
    const started=Boolean(current?.command)
    heading.textContent=started ? 'Terminal handoff' : 'Continue in terminal'
    $('native-handoff-identity').hidden=!current
    $('native-handoff-identity-placeholder').hidden=!reading
    $('native-handoff-id').textContent=current?.upstreamId || ''
    $('native-handoff-intro').hidden=started
    $('native-handoff-command').hidden=!started
    if (shell.textContent!==(current?.command || '')) shell.textContent=current?.command || ''
    action.textContent=started ? 'Return to chat' : 'Prepare command'
    action.disabled=busy || reading || !current || !availability.commandReady
    end.hidden=!started || !canEnd
    end.disabled=busy || !availability.commandReady
    close.disabled=busy
    copyCommand.disabled=busy
    save.disabled=busy || !availability.documentReady
    dialog.setAttribute('aria-busy',String(busy || reading))
  }

  function setAvailability(next) {
    availability=next
    trigger.hidden=!next.visible
    trigger.disabled=!next.commandReady
    const label=chat.nativeHandoff ? 'Return to chat' : 'Continue in terminal'
    trigger.setAttribute('aria-label',label)
    trigger.title=label
    trigger.toggleAttribute('data-active',chat.nativeHandoff)
    $('native-handoff-return').hidden=!chat.nativeHandoff
    if (dialog.open && !next.commandReady) dialog.close()
    else if (dialog.open) draw()
  }

  async function loadDocument(request) {
    const docId=getDocumentId()
    if (!docId) return
    const section=$('native-handoff-document'), note=$('native-handoff-document-note')
    section.setAttribute('aria-busy','true')
    note.textContent='Checking the repository file…'
    try {
      const result=await call('repo_document_status',{docId})
      if (!currentRequest(request) || getDocumentId()!==docId) return
      const saved=Boolean(result.saved && result.path && !result.conflict)
      note.textContent=saved ? 'Give the agent this path from the selected folder.'
        : 'Save the committed document so the terminal agent can read it.'
      documentPath.textContent=saved ? result.path : ''
      documentPath.hidden=!saved
      copyPath.hidden=!saved
      save.hidden=saved
    } catch(error) {
      if (!currentRequest(request) || getDocumentId()!==docId) return
      note.textContent=error.message || String(error)
      save.hidden=false
    } finally {
      if (currentRequest(request)) section.setAttribute('aria-busy','false')
    }
  }

  trigger.onclick=async()=>{
    if (dialog.open) return
    const request=++generation
    busy=false
    reading=true
    canEnd=false
    current=null
    dialog.returnValue=''
    $('native-handoff-scope').textContent=labelForHarness(record.harness)+' · '+record.folder
    $('native-handoff-document').hidden=!getDocumentId()
    $('native-handoff-document-note').textContent='Checking the repository file…'
    documentPath.hidden=copyPath.hidden=save.hidden=true
    status.textContent='Checking the saved conversation…'
    draw()
    dialog.showModal()
    void loadDocument(request)
    try {
      const result=await call('native_handoff',{action:'inspect'})
      if (!currentRequest(request)) return
      current=result
      status.textContent=''
    } catch(error) {
      if (currentRequest(request)) status.textContent=error.message || String(error)
    } finally {
      if (currentRequest(request)) {
        reading=false
        draw()
      }
    }
  }

  async function perform(next) {
    if (busy || reading) return
    const request=generation
    busy=true
    status.textContent=next==='prepare' ? 'Checking the provider session…' : 'Checking the terminal and conversation…'
    draw()
    try {
      const result=await call('native_handoff',{action:next,handoffId:current?.handoffId})
      if (!currentRequest(request)) return
      if (next==='prepare') {
        current=result
        status.textContent=''
      } else {
        $('status').textContent=next==='end' ? 'Terminal handoff ended. The saved conversation ID is unchanged.'
          : result.added ? 'Back in the same conversation. Added '+result.added+' terminal messages.'
          : 'Back in the same conversation.'
        dialog.close('returned')
      }
      await chat.poll(true).catch(()=>{})
    } catch(error) {
      if (!currentRequest(request)) return
      const message=error.message || String(error)
      canEnd=next==='return' && !/in use|close its terminal|close the terminal|newer terminal handoff/i.test(message)
      status.textContent=message
    } finally {
      if (currentRequest(request)) {
        busy=false
        draw()
        if (!dialog.contains(document.activeElement) || document.activeElement===action) {
          (next==='prepare' && current?.command ? copyCommand : action).focus()
        }
      }
    }
  }

  async function copy(button,text,success) {
    const request=generation
    try {
      await navigator.clipboard.writeText(text)
      if (!currentRequest(request)) return
      status.textContent=success
      showButtonFeedback(button,'Copied')
    } catch {
      if (currentRequest(request)) status.textContent='Select and copy the text above.'
    }
  }

  action.onclick=()=>void perform(current?.command ? 'return' : 'prepare')
  end.onclick=()=>void perform('end')
  copyCommand.onclick=()=>void copy(copyCommand,shell.textContent,'Command copied.')
  copyPath.onclick=()=>void copy(copyPath,documentPath.textContent,'Path copied.')
  save.onclick=()=>{
    dialog.close('save')
    saveDocument()
  }
  close.onclick=()=>dialog.close('close')
  dialog.addEventListener('cancel',event=>{if (busy) event.preventDefault()})
  dialog.addEventListener('close',()=>{
    if (dialog.open) return
    generation++
    if (dialog.returnValue==='save') return
    if (dialog.returnValue==='returned') $('prompt').focus({preventScroll:true})
    else trigger.focus({preventScroll:true})
  })
  return {setAvailability,close:()=>{if (dialog.open) dialog.close()}}
}
