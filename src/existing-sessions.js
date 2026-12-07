import { animateIn, skeletonRows } from './motion.js'
import { mountChatOutput } from './chat-output.js'

function element(tag,cls,text='') {
  return Object.assign(document.createElement(tag),{className:cls,textContent:text})
}

const sessionDate=new Intl.DateTimeFormat(undefined,{dateStyle:'medium'})
const sources={cli:'CLI',vscode:'VS Code',appServer:'Local'}

export function mountExistingSessions(root,{call,attach,scope,deliveryReview}) {
  const el=id=>root.querySelector('#'+id)
  const trigger=el('open-existing-session')
  const reviewTrigger=el('review-uncertain-delivery')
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
  const back=el('back-external-sessions')
  let scopeAtOpen,selection,listCursor,olderCursor,session,output,pages=[]
  const history=new Set(), imagePages=new Map(), childNames=new Map()
  let opener,review
  let sequence=0,busy=false,attaching=false,retryAction=null
  const seen=new Set()

  function controls() {
    listView.setAttribute('aria-busy',String(busy && !listView.hidden))
    preview.setAttribute('aria-busy',String(busy && !preview.hidden))
    more.hidden=!listCursor
    older.hidden=!olderCursor
    more.disabled=older.disabled=busy
    retry.hidden=!retryAction
    continueSession.hidden=preview.hidden || !(review || session)
    continueSession.disabled=busy || (!review && Boolean(session?.active))
    close.disabled=back.disabled=attaching
  }

  async function load(action,apply,message,again,initialResults) {
    const current=++sequence
    busy=true
    retryAction=null
    status.textContent=message
    const placeholders=initialResults ? skeletonRows(4) : []
    initialResults?.append(...placeholders)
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
      for (const row of placeholders) row.remove()
      if (current===sequence && dialog.open) {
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
    },cursor?'Loading more sessions…':'Finding saved sessions…',()=>listSessions(cursor),cursor ? null : list)
  }

  function clearPreview() {
    output?.dispose()
    output=null
    history.clear()
    imagePages.clear()
    childNames.clear()
    pages=[]
    messages.replaceChildren()
  }

  function openPreview(item,button,{read=true}={}) {
    selection={id:item.id,button}
    session=null
    clearPreview()
    olderCursor=null
    title.textContent=item.title || 'Untitled session'
    const {harness,binding}=scopeAtOpen
    output=mountChatOutput(dialog,imageId=>{
      if (!imagePages.has(imageId)) throw new Error('This image is unavailable.')
      return call('read_external_session_image',{harness,binding,upstreamId:item.id,cursor:imagePages.get(imageId),imageId})
    },{autoLoad:false})
    listView.hidden=true
    preview.hidden=false
    animateIn(listView,null)
    animateIn(preview)
    preview.scrollTop=0
    title.focus({preventScroll:true})
    if (read) readHistory(null)
    else controls()
  }

  function readHistory(cursor) {
    const id=selection.id
    const {harness,folder,agent,binding}=scopeAtOpen
    const readOnlyReview=Boolean(review)
    void load(async()=>{
      try {
        const result=await call('read_external_session',{harness,upstreamId:id,cursor,binding})
        if (readOnlyReview && (result.session?.id!==id || result.session?.folder!==folder)) {
          throw new Error('The provider did not return the original conversation in this folder.')
        }
        return result
      } catch(error) {
        if (!readOnlyReview) throw error
        throw new Error('Native transcript unavailable. '+(error.message || String(error)))
      }
    }, result=>{
      messages.querySelectorAll('.skeleton-row').forEach(row=>row.remove())
      session=result.session
      olderCursor=result.nextCursor
      title.textContent=session.title || 'Untitled session'
      pages.push({cursor,pageId:result.pageId})
      const incoming=document.createDocumentFragment()
      for (const item of result.messages) {
        if (item.kind==='subagent') childNames.set(item.id,item.name || 'Subagent')
      }
      for(const item of result.messages) {
        if (history.has(item.id)) continue
        history.add(item.id)
        for (const part of [...(item.parts || []),...(item.markdownImages || [])]) {
          if (part.imageId) imagePages.set(part.imageId,cursor)
        }
        const row=element('div','existing-session-message '+item.kind)
        const body=element('div','message-body')
        if (item.childId) row.classList.add('child')
        const speaker=childNames.get(item.childId) || (item.childId ? 'Subagent' : agent)
        if (item.kind==='assistant' || (item.kind==='user' && item.parts?.length)) output.renderMessage(body,item)
        else if (item.kind==='activity') output.renderParts(body,item.id,item.parts || [])
        else body.textContent=item.kind==='subagent' ? item.task || '' : item.text
        const label=item.kind==='subagent' ? childNames.get(item.id) :
          item.kind==='activity' ? (item.childId ? speaker+' · ' : '')+item.title :
          item.kind==='user' ? (item.childId ? speaker+' · Assigned task' : 'You') : speaker
        row.append(element('strong','',label),body)
        incoming.append(row)
      }
      const anchor=messages.firstElementChild
      const before=anchor?.getBoundingClientRect().top
      messages.prepend(incoming)
      older.hidden=!olderCursor
      if (cursor && anchor) preview.scrollTop+=anchor.getBoundingClientRect().top-before
      else preview.scrollTop=preview.scrollHeight
      if (session.active) status.textContent=readOnlyReview ? 'This conversation is currently in use in '+agent+'.' :
        'This session is in use. Close it in '+agent+' before continuing here.'
      else if (!history.size && !olderCursor) status.textContent='This session has no messages to preview.'
    },cursor?'Loading earlier messages…':'Loading transcript…',()=>readHistory(cursor),cursor ? null : messages)
  }

  function openDialog(next,control) {
    if (!next || dialog.open) return false
    sequence++
    busy=attaching=false
    scopeAtOpen=next
    opener=control
    review=next.acknowledge
    dialog.toggleAttribute('data-recovery',Boolean(review))
    if (review) dialog.setAttribute('aria-describedby','external-session-recovery-note')
    else dialog.removeAttribute('aria-describedby')
    heading.textContent=review ? 'Review uncertain delivery' : 'Open existing session'
    el('external-session-recovery-note').hidden=!review
    el('existing-session-scope').textContent=[next.agent,next.folder].filter(Boolean).join(' · ')
    back.hidden=Boolean(review)
    continueSession.textContent=review ? 'Acknowledge and enable sending' : 'Continue session'
    listCursor=olderCursor=null
    session=selection=null
    retryAction=null
    clearPreview()
    seen.clear()
    list.replaceChildren()
    preview.hidden=true
    listView.hidden=false
    status.textContent=''
    listView.scrollTop=0
    controls()
    dialog.showModal()
    heading.focus({preventScroll:true})
    return true
  }
  trigger.onclick=()=>{
    if (openDialog(scope(),trigger)) listSessions(null)
  }
  reviewTrigger.onclick=()=>{
    const next=deliveryReview()
    if (!openDialog(next,reviewTrigger)) return
    const read=Boolean(next.upstreamId && next.canRead)
    openPreview({id:next.upstreamId,title:'Recent native transcript'},null,{read})
    if (!read) status.textContent=next.upstreamId ? 'This provider cannot open a saved transcript here.' :
      'The provider did not confirm a conversation ID. A transcript is unavailable.'
  }
  close.onclick=()=>dialog.close()
  dialog.addEventListener('cancel',event=>{if(attaching)event.preventDefault()})
  dialog.addEventListener('close',()=>{
    if (dialog.open) return
    sequence++
    busy=attaching=false
    session=selection=null
    review=null
    clearPreview()
    list.replaceChildren()
    if (opener?.isConnected) {
      const focus=opener.closest('[hidden]') ? el('prompt') : opener
      focus.focus({preventScroll:true})
    }
  })
  back.onclick=()=>{
    sequence++
    busy=false
    retryAction=null
    status.textContent=''
    preview.hidden=true
    listView.hidden=false
    animateIn(preview,null)
    animateIn(listView)
    clearPreview()
    selection?.button.focus({preventScroll:true})
    controls()
  }
  messages.addEventListener('click',event=>{
    if (event.target.closest('a')) event.preventDefault()
  })
  more.onclick=()=>listSessions(listCursor)
  older.onclick=()=>readHistory(olderCursor)
  retry.onclick=()=>retryAction?.()
  continueSession.onclick=async()=>{
    if (busy || (!review && (!session || session.active))) return
    const request=++sequence
    busy=attaching=true
    controls()
    status.textContent=review ? 'Saving acknowledgement…' : 'Opening session…'
    try {
      if (review) {
        await review()
        if (request===sequence && dialog.open) dialog.close()
      } else {
        const open=await attach(scopeAtOpen,session,pages)
        if (request!==sequence || !dialog.open) return
        dialog.close()
        open()
      }
    } catch(error) {
      if (request===sequence && dialog.open) status.textContent=error.message || String(error)
    } finally {
      if (request===sequence) {
        busy=attaching=false
        controls()
      }
    }
  }
  return {close:()=>{if (dialog.open) dialog.close()}}
}
