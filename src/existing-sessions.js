import { markdown } from './markdown.js'

function element(tag,cls,text='') {
  return Object.assign(document.createElement(tag),{className:cls,textContent:text})
}

const sessionDate=new Intl.DateTimeFormat(undefined,{dateStyle:'medium'})
const sources={cli:'CLI',vscode:'VS Code',appServer:'Local'}

export function mountExistingSessions(root,{call,attach,scope}) {
  const el=id=>root.querySelector('#'+id)
  const trigger=el('open-existing-session')
  const dialog=el('existing-session-dialog')
  const heading=el('existing-session-heading')
  const listView=el('external-session-list-view')
  const list=el('external-session-list')
  const preview=el('external-session-preview')
  const messages=el('external-session-messages')
  const title=el('external-session-title')
  const status=el('external-session-status')
  const more=el('more-external-sessions')
  const older=el('older-external-messages')
  const retry=el('retry-external-session')
  const continueSession=el('continue-external-session')
  const close=el('close-existing-session')
  let scopeAtOpen,selection,listCursor,olderCursor,session,history=[]
  let sequence=0,busy=false,attaching=false,retryAction=null
  const seen=new Set()

  function controls() {
    more.hidden=!listCursor
    older.hidden=!olderCursor
    more.disabled=older.disabled=busy
    retry.hidden=!retryAction
    continueSession.hidden=preview.hidden || !session
    continueSession.disabled=busy || Boolean(session?.active)
    close.disabled=el('back-external-sessions').disabled=attaching
  }

  async function load(action,apply,message,again) {
    const current=++sequence
    busy=true
    retryAction=null
    status.textContent=message
    controls()
    try {
      const result=await action()
      if (current!==sequence || !dialog.open) return
      status.textContent=''
      apply(result)
    } catch(error) {
      if (current!==sequence || !dialog.open) return
      status.textContent=error.message || String(error)
      retryAction=again
    } finally {
      if (current===sequence) {
        busy=false
        controls()
      }
    }
  }

  function listSessions(cursor) {
    void load(()=>call('list_external_sessions',{harness:scopeAtOpen.harness,cursor}), result=>{
      listCursor=result.nextCursor
      for (const item of result.sessions) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        const button=element('button','existing-session-row')
        button.type='button'
        const content=element('span','existing-session-row-content')
        content.append(element('strong','',item.title || 'Untitled session'))
        const meta=[]
        if (Object.hasOwn(sources,item.source)) meta.push(sources[item.source])
        if (Number.isFinite(item.updatedAt) && item.updatedAt>0 && item.updatedAt<8.64e12) {
          meta.push(sessionDate.format(new Date(item.updatedAt*1000)))
        }
        if (item.active) meta.push('In use')
        if (meta.length) content.append(element('small','',meta.join(' · ')))
        if (item.preview) content.append(element('span','existing-session-snippet',item.preview))
        button.append(content)
        button.onclick=()=>openPreview(item,button)
        list.append(button)
      }
      if (!seen.size && !listCursor) status.textContent='No saved sessions for this folder.'
    },cursor?'Loading more sessions…':'Finding saved sessions…',()=>listSessions(cursor))
  }

  function openPreview(item,button) {
    selection={id:item.id,button}
    session=null
    history=[]
    olderCursor=null
    title.textContent=item.title || 'Untitled session'
    messages.replaceChildren()
    listView.hidden=true
    preview.hidden=false
    preview.scrollTop=0
    title.focus({preventScroll:true})
    readHistory(null)
  }

  function readHistory(cursor) {
    const id=selection.id
    void load(()=>call('read_external_session',{harness:scopeAtOpen.harness,upstreamId:id,cursor}), result=>{
      session=result.session
      olderCursor=result.nextCursor
      title.textContent=session.title || 'Untitled session'
      const known=new Set(history.map(item=>item.id))
      const incoming=document.createDocumentFragment()
      const page=[]
      for(const item of result.messages) {
        if (known.has(item.id)) continue
        known.add(item.id)
        page.push(item)
        const row=element('div','existing-session-message '+item.kind)
        const body=element('div','message-body')
        if (item.kind==='assistant') body.innerHTML=markdown.render(item.text)
        else body.textContent=item.text
        row.append(element('strong','',item.kind==='user'?'You':scopeAtOpen.agent),body)
        incoming.append(row)
      }
      history=[...page,...history]
      const before=preview.scrollHeight
      messages.prepend(incoming)
      if(cursor) preview.scrollTop+=preview.scrollHeight-before
      else preview.scrollTop=preview.scrollHeight
      if (session.active) status.textContent='This session is in use. Close it in '+scopeAtOpen.agent+' before continuing here.'
      else if (!history.length && !olderCursor) status.textContent='This session has no messages to preview.'
    },cursor?'Loading earlier messages…':'Loading transcript…',()=>readHistory(cursor))
  }

  trigger.onclick=()=>{
    scopeAtOpen=scope()
    if (!scopeAtOpen || dialog.open) return
    el('existing-session-scope').textContent=scopeAtOpen.agent+' · '+scopeAtOpen.folder
    listCursor=olderCursor=null
    session=selection=null
    history=[]
    seen.clear()
    list.replaceChildren()
    messages.replaceChildren()
    preview.hidden=true
    listView.hidden=false
    listView.scrollTop=0
    dialog.showModal()
    heading.focus({preventScroll:true})
    listSessions(null)
  }
  close.onclick=()=>dialog.close()
  dialog.addEventListener('cancel',event=>{if(attaching)event.preventDefault()})
  dialog.addEventListener('close',()=>{
    sequence++
    busy=attaching=false
    session=selection=null
    history=[]
    list.replaceChildren()
    messages.replaceChildren()
    if (trigger.isConnected) trigger.focus({preventScroll:true})
  })
  el('back-external-sessions').onclick=()=>{
    sequence++
    busy=false
    retryAction=null
    status.textContent=''
    preview.hidden=true
    listView.hidden=false
    selection?.button.focus()
    controls()
  }
  messages.addEventListener('click',event=>{
    if (event.target.closest('a')) event.preventDefault()
  })
  more.onclick=()=>listSessions(listCursor)
  older.onclick=()=>readHistory(olderCursor)
  retry.onclick=()=>retryAction?.()
  continueSession.onclick=async()=>{
    if (busy || !session || session.active) return
    busy=attaching=true
    controls()
    status.textContent='Opening session…'
    try {
      const open=await attach(scopeAtOpen,session,history)
      dialog.close()
      open()
    } catch(error) {
      status.textContent=error.message || String(error)
    } finally {
      busy=attaching=false
      controls()
    }
  }
}
