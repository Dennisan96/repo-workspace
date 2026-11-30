import { labelForHarness } from './harness-catalog.js'

export function mountNativeHandoff(root,{call,chat,record,getDocumentId,saveDocument}) {
  const $=id=>root.querySelector('#'+id)
  const trigger=$('open-native-handoff'), dialog=$('native-handoff'), close=$('close-native-handoff')
  const heading=$('native-handoff-heading'), action=$('native-handoff-action'), end=$('native-end-handoff')
  const status=$('native-handoff-status'), shell=$('native-handoff-shell'), documentPath=$('native-handoff-path')
  const copyCommand=$('native-copy-command'), copyPath=$('native-copy-path'), save=$('native-save-document')
  let availability={}, current, busy=false, reading=false, generation=0, canEnd=false

  function draw() {
    const started=Boolean(current?.command)
    heading.textContent=started ? 'Terminal handoff' : 'Continue in terminal'
    $('native-handoff-identity').hidden=!current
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
    if (dialog.open) draw()
  }

  async function loadDocument(request) {
    const docId=getDocumentId()
    if (!docId) return
    const section=$('native-handoff-document'), note=$('native-handoff-document-note')
    section.hidden=false
    note.textContent='Checking the repository file…'
    try {
      const result=await call('repo_document_status',{docId})
      if (request!==generation) return
      const saved=Boolean(result.saved && result.path && !result.conflict)
      note.textContent=saved ? 'Give the agent this path from the selected folder.'
        : 'Save the committed document so the terminal agent can read it.'
      documentPath.textContent=saved ? result.path : ''
      documentPath.hidden=!saved
      copyPath.hidden=!saved
      save.hidden=saved
    } catch(error) {
      if (request!==generation) return
      note.textContent=error.message || String(error)
      save.hidden=false
    }
  }

  trigger.onclick=async()=>{
    const request=++generation
    reading=true
    canEnd=false
    current=null
    dialog.returnValue=''
    $('native-handoff-scope').textContent=labelForHarness(record.harness)+' · '+record.folder
    $('native-handoff-document').hidden=true
    documentPath.hidden=copyPath.hidden=save.hidden=true
    status.textContent='Checking the saved conversation…'
    draw()
    dialog.showModal()
    void loadDocument(request)
    try {
      const result=await call('native_handoff',{action:'inspect'})
      if (request!==generation) return
      current=result
      status.textContent=''
    } catch(error) {
      if (request===generation) status.textContent=error.message || String(error)
    } finally {
      if (request===generation) {
        reading=false
        draw()
      }
    }
  }

  async function perform(next) {
    if (busy || reading) return
    busy=true
    status.textContent=next==='prepare' ? 'Checking the provider session…' : 'Checking the terminal and conversation…'
    draw()
    try {
      const result=await call('native_handoff',{action:next,handoffId:current?.handoffId})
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
      const message=error.message || String(error)
      canEnd=next==='return' && !/in use|close its terminal|close the terminal|newer terminal handoff/i.test(message)
      status.textContent=message
    } finally {
      busy=false
      draw()
      if (dialog.open) (next==='prepare' && current?.command ? copyCommand : action).focus()
    }
  }

  async function copy(text,success) {
    try {
      await navigator.clipboard.writeText(text)
      status.textContent=success
    } catch {
      status.textContent='Select and copy the text above.'
    }
  }

  action.onclick=()=>void perform(current?.command ? 'return' : 'prepare')
  end.onclick=()=>void perform('end')
  copyCommand.onclick=()=>void copy(shell.textContent,'Command copied.')
  copyPath.onclick=()=>void copy(documentPath.textContent,'Path copied.')
  save.onclick=()=>{
    dialog.close('save')
    saveDocument()
  }
  close.onclick=()=>dialog.close('close')
  dialog.addEventListener('cancel',event=>{if (busy) event.preventDefault()})
  dialog.addEventListener('close',()=>{
    generation++
    if (dialog.returnValue==='save') return
    if (dialog.returnValue==='returned') $('prompt').focus({preventScroll:true})
    else trigger.focus({preventScroll:true})
  })
  return {setAvailability}
}
