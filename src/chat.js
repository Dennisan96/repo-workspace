import './chat-fluency.css'
import { mountChatOutput } from './chat-output.js'
import { mountChatVisuals } from './chat-visuals.js'
import { mountChatScroll } from './chat-scroll.js'
import { mountChatStream } from './chat-stream.js'
import { mountChatComposer } from './chat-composer.js'
import { reconcileChildren } from './chat-dom.js'
import { mountAgentSettings } from './agent-settings.js'
import { findHarness, labelForHarness } from './harness-catalog.js'
import { mountCommentMentions } from './comment-mentions.js'
import { mountCommandPicker, remapDraftSkills } from './command-picker.js'
import { graphIcon } from './icons.js'
import { readImageFile, renderDraftImages } from './chat-images.js'
import { mountSubagents } from './subagents.js'
import { mountToolHistory, settleToolActivity } from './tool-history.js'
import { compactDraft, editableSuggestion, insertReference, isReviewItem, mountReferenceHighlights, referenceAnchor, referenceFragments, referenceLabel, referenceNumbers, referenceSource, renumberReferences, tokenFor } from './references.js'

const node=(tag,cls,value='')=>Object.assign(document.createElement(tag),{className:cls,textContent:value})
const activeTurn=turn=>['starting','running','awaiting_input'].includes(turn?.state)
const requiresDeliveryReview=turn=>turn?.state==='uncertain' && !turn.uncertainAcknowledged
const sameValue=(a,b)=>a===b || JSON.stringify(a)===JSON.stringify(b)
const messageFor=error=>String(error?.message || error)
// Preserve the request across reloads and edits while each text revision keeps
// its own identity for draft consumption and cross-window synchronization.
const designId=textId=>textId.startsWith('design:') ? textId.split(':')[1] : null
const nextTextId=requestId=>(requestId ? 'design:'+requestId+':' : '')+crypto.randomUUID()
const attachedContext=reference=>reference.codeEvidenceId || reference.answerId
const reviewSource=(reference,others)=>isReviewItem(reference) ? referenceSource(reference,others) : ''
const previewReference=(reference,source)=>[source,formatReference(reference)].filter(Boolean).join('\n')

export const chatDraftKey=sessionId=>'workspace.draft.'+sessionId

function formatReference({id,number,label,excerpt,comment,suggestion,anchor,baseProposalId,codeEvidenceId,docId,docPath,docTitle,replyToCommentId}, includeId=false, includeDoc=false) {
  const quote=excerpt ? '\n'+excerpt.split('\n').map(line=>'> '+line).join('\n') : ''
  const kind=codeEvidenceId ? 'Code evidence for ' : replyToCommentId ? 'Follow-up on ' :
    comment ? 'Comment on ' : suggestion ? 'Suggestion for ' : 'Reference to '
  const detail=comment || suggestion?.detail
  const docContext=includeId && !codeEvidenceId && (includeDoc || comment || suggestion)
    ? (docId?' · doc_id: '+docId:'')+(docTitle?' · Document: '+docTitle:'')+(docPath?' · Path: '+docPath:'') : ''
  const ids=includeId?(comment?' · Comment ID: '+(replyToCommentId || id):'')+(baseProposalId?' · base_proposal_id: '+baseProposalId:'')+
    (codeEvidenceId?' · Code evidence ID: '+codeEvidenceId:'')+
    docContext:''
  const group=includeId && anchor?.members ? '\n\nSelected diagram group members:\n'+anchor.members.map(member=>
    '- '+member.kind+' '+member.id+' '+JSON.stringify(member.label)+
    (member.from && member.to?' (from '+member.from+' to '+member.to+')':'')
  ).join('\n') : ''
  return tokenFor(number)+' '+kind+label+ids+quote+group+(detail ? '\n\n'+detail : '')
}

export function mountChat({record,root,call,changed,completionUpdated,saveRecord,trace,referencesChanged,locateReference,revealChatTurn,editFeedback,getDocumentComments,getFeedbackText=()=>'',syncChannel,agentOptions}) {
  const $=id=>root.querySelector('#'+id)
  const list=$('messages'), prompt=$('prompt'), status=$('status')
  const turnStatus=$('turn-state'), turnMessage=$('turn-message')
  const reviewRetry=$('review-model-retry'), retryDialog=$('model-retry')
  const retryChoice=$('model-retry-choice'), retrySend=$('model-retry-send')
  const agentSettings=mountAgentSettings(root,record,call,syncChannel,changed,agentOptions)
  const readImage=id=>call('read_session_image',{id})
  const output=mountChatOutput(root,readImage)
  const toolHistory=mountToolHistory(list,output)
  const scroll=mountChatScroll(list,$('jump-to-latest'),list,()=>!output.open)
  const visuals=mountChatVisuals(id=>call('read_session_visual',{id}),scroll)
  const layout=mountChatComposer(root,prompt,scroll.changed)
  const markdown=new Map(), referenceChips=new Map(), userContent=new WeakMap()
  const entries=new Map(), cards=new Map(), requests=new Map()
  const openLink=event=>{
    const link=event.target.closest('a')
    if (link) {
      event.preventDefault()
      if (/^https?:\/\//i.test(link.href)) call('open_link',{url:link.href}).catch(error=>{status.textContent=String(error)})
    }
  }
  const subagents=mountSubagents(root,openLink,output)
  const localSubmissions=new Map()
  let turn=null,remote=null,remoteHarness,settings={},revision,nativeHandoff=false
  let unreadCompletion, acknowledgedCompletion=0, acknowledgingCompletion=false
  /** @type {{id:string,references:{id:string}[],uncertain?:boolean} | null} */
  let submission=null
  let stopping,polling,forcePolling,connectionProblem='',operationError='',optimistic,scrollAnchor
  let draft={text:record.draft || '',textId:'initial',references:record.references || [],skills:[],version:''}
  let images=[], imagePending=false, queueMutation=false
  let queue=[], queuePausedReason=null, queueEpoch=0, queueBinding, queueEdit=null
  let saveDraftPromise=Promise.resolve(), savingDraftCount=0, draftSaveError='', preparingSubmit=false
  const dirty=new Set()
  let latestAssistant,paintFrame=0
  const referenceList=$('chat-references')
  const reviewQueue=$('chat-review-queue')
  let draftDocument, documentFirst=false
  const restoredDraft=compactDraft(draft.references,draft.text)
  record.references=restoredDraft.items
  record.draft=restoredDraft.value
  prompt.value=record.draft
  const draftReferences=()=>record.references
  const pendingFeedback=(docId=undefined)=>draftReferences().filter(item=>isReviewItem(item) && !item.reused &&
    (docId===undefined || item.docId===docId))
  const sending=id=>submission && (submission.id!==turn?.runId || !turn.accepted) &&
    submission.references.some(reference=>reference.id===id) ||
    activeTurn(turn) && !turn.accepted && turn.userItem?.references?.some(reference=>reference.id===id)

  const attachmentList=$('chat-images'), imageFile=$('image-file')
  function setImages(next) {
    if (sameValue(images,next)) return
    images=next
    renderDraftImages(attachmentList,images,readImage,id=>void changeImages(async update=>{
      await update(()=>call('remove_session_image',{id}))
      requestAnimationFrame(()=>$('attach-image').focus())
    }))
  }
  async function changeImages(operation) {
    if (prompt.readOnly || imagePending || queueMutation) return
    imagePending=true
    operationError=''
    changed()
    try {
      await saveDraftPromise
      await operation(async request=>{
        const version=draft.version
        await draftUpdate(await request(),version)
      })
    } catch (error) {
      operationError=messageFor(error)
    } finally {
      imagePending=false
      changed()
    }
  }
  async function draftUpdate(raw,version) {
    if (!raw) return
    const pending=savingDraftCount>0
    if (pending) await saveDraftPromise
    const next=pending || version!==draft.version ? await call('read_session_draft',{}) : raw
    setImages(next.images || [])
    if (savingDraftCount===0 && (!pending || next.version===draft.version)) applyDraft(next)
    syncChannel?.postMessage({type:'draft',sessionId:record.id,version:next.version})
  }
  function attachImages(files) {
    const supported=['image/png','image/jpeg','image/webp']
    if (!files.length) return
    void changeImages(async update=>{
      for (const file of files) {
        if (!supported.includes(file.type)) throw new Error('Choose a PNG, JPEG, or WebP image.')
        if (file.size>3*1024*1024) throw new Error('Each image must be 3 MB or smaller.')
        const name=file.name || 'Pasted image'
        const data=await readImageFile(file)
        await update(()=>call('add_session_image',{image:{name,mime:file.type,data}}))
      }
    })
  }
  $('attach-image').onclick=()=>imageFile.click()
  imageFile.onchange=()=>{
    attachImages(Array.from(imageFile.files || []))
    imageFile.value=''
  }
  prompt.addEventListener('paste',event=>{
    const pasted=Array.from(event.clipboardData?.files || []).filter(file=>file.type.startsWith('image/'))
    if (!pasted.length || prompt.readOnly) return
    event.preventDefault()
    attachImages(pasted)
  })
  const steerMode=()=>findHarness(remoteHarness || record.harness)?.steerMode
  const supportsSteer=()=>['native_in_turn','interrupt_and_resume'].includes(steerMode())
  const steerLabel=()=>'Steer'
  const steerHint=()=>steerMode()==='interrupt_and_resume'
    ? 'Interrupt current step and continue' : 'Inject into current turn'
  function steerBlock(text,preferences) {
    if (!supportsSteer()) return 'This agent does not support steering.'
    if (!activeTurn(turn) || !turn.accepted) return 'Wait for the agent to start before steering.'
    if (turn.state==='awaiting_input') return 'Answer the pending request before steering.'
    if (turn.pendingSteer || turn.steeredStop) return 'Wait for the current steer to finish.'
    if (stopping) return 'This turn is stopping.'
    if (steerMode()==='interrupt_and_resume' && text.trimStart().startsWith('/')) {
      return 'Send Claude slash commands in a new turn.'
    }
    if (['model','permissionMode'].some(field=>preferences?.[field] &&
      preferences[field] !== (turn.settings?.[field] ?? turn.requestedSettings?.[field]) &&
      (field!=='model' || preferences[field]!==turn.requestedSettings?.model))) {
      return 'Model and permission changes require a new turn.'
    }
    return ''
  }
  function promoteOldest() {
    const item=queue.find(item=>!item.sending && !steerBlock(item.text || '',item.settings))
    if (item) promote(item)
  }
  function promote(item) {
    if (connectionProblem || steerBlock(item.text || '',item.settings)) return
    return changeQueue('promote_followup_to_steer',{id:item.id,targetRunId:turn.runId})
  }
  const queueItems=$('queue-items')
  const draftHasContent=()=>Boolean(prompt.value.trim() || draftReferences().length || images.length)
  function queueButton(label,action,handler,symbol=label) {
    const button=document.createElement('button')
    button.type='button'
    button.className=symbol===label ? 'quiet' : 'quiet queue-icon'
    button.textContent=symbol
    button.setAttribute('aria-label',label)
    button.title=label
    button.dataset.queueAction=action
    button.onclick=handler
    return button
  }

  function applyQueue(next) {
    if (next && !Array.isArray(next.queue)) return
    next=next || {queue:[],queuePausedReason:null}
    if (sameValue(next.queue,queue) && next.queuePausedReason===queuePausedReason) return
    queue=next.queue
    queuePausedReason=next.queuePausedReason
    if (queueEdit && !queue.some(item=>item.id===queueEdit.id && !item.sending)) queueEdit=null
    renderQueue()
    changed()
  }

  function showQueueEdit(next,id) {
    queueEdit=next
    renderQueue()
    const row=[...queueItems.children].find(row=>row.dataset.id===id)
    row?.querySelector(next ? 'textarea' : '[data-queue-action="edit"]')?.focus({preventScroll:true})
    if (next) row?.querySelector('textarea')?.setSelectionRange(next.text.length,next.text.length)
    changed()
  }

  function renderQueue() {
    const focused=document.activeElement
    const focusId=focused?.closest('.queue-item')?.getAttribute('data-id')
    const focusAction=focused?.getAttribute('data-queue-action')
    const scrollTop=queueItems.scrollTop
    $('queued-followup').hidden=!queue.length
    $('queue-heading').textContent='Queued ('+queue.length+')'
    $('queue-paused').hidden=!queuePausedReason
    if ($('queue-paused-reason').textContent!==(queuePausedReason || '')) {
      $('queue-paused-reason').textContent=queuePausedReason || ''
    }
    queueItems.replaceChildren(...queue.map((item,index)=>{
      const row=document.createElement('li')
      row.className='queue-item'
      row.dataset.id=item.id
      const body=document.createElement('div')
      body.className='queue-item-body'
      const summary=document.createElement('div')
      summary.className='queue-summary'
      const marker=document.createElement('span')
      marker.className='queue-index'
      marker.textContent=String(index+1)
      marker.setAttribute('aria-hidden','true')
      const preview=document.createElement('span')
      preview.className='queue-preview'
      preview.textContent=item.displayText || item.text?.trim() || (item.referenceCount ? 'Attached references' : 'Image attachment')
      preview.title=preview.textContent
      const badges=document.createElement('span')
      badges.className='queue-badges'
      for (const [count,label,detail] of [
        [item.images.length,'image',item.images.map(image=>image.name).join(', ')],
        [item.commentCount,'comment',''],[item.referenceCount,'ref',''],[item.skillCount,'skill',''],
      ]) {
        if (!count) continue
        const badge=document.createElement('span')
        badge.className='queue-badge'
        badge.textContent=count+' '+label+(count===1 ? '' : 's')
        badge.title=detail || badge.textContent
        badges.append(badge)
      }
      if (queue.length>1) summary.append(marker)
      summary.append(preview,badges)
      body.append(summary)
      const actions=document.createElement('div')
      actions.className='queue-actions'
      if (item.sending || item.reason) {
        const status=document.createElement('span')
        status.className='queue-item-status'
        status.textContent=item.sending ? 'Sending…' : item.reason
        if (item.sending || item.reason!==queuePausedReason) row.append(status)
      }
      if (queueEdit?.id===item.id) {
        const editor=document.createElement('div')
        editor.className='queue-editor'
        const input=document.createElement('textarea')
        input.rows=1
        input.value=queueEdit.text
        input.setAttribute('aria-label','Edit queued message')
        input.dataset.queueAction='input'
        input.oninput=()=>{queueEdit.text=input.value}
        input.onkeydown=event=>{
          if (event.isComposing) return
          if (event.key==='Enter' && !event.shiftKey) {event.preventDefault();save.click()}
          if (event.key==='Escape') {event.preventDefault();event.stopPropagation();cancel.click()}
        }
        const save=queueButton('Save','save',()=>void changeQueue('edit_followup',{id:item.id,text:input.value}))
        const restore=queueButton(draftHasContent() ? 'Swap with draft' : 'Move to draft','restore',
          ()=>void changeQueue('restore_followup',{id:item.id}))
        const cancel=queueButton('Cancel','cancel',()=>showQueueEdit(null,item.id))
        actions.append(save,restore,cancel)
        editor.append(input,actions)
        summary.replaceChildren(...(queue.length>1 ? [marker] : []),editor,badges)
      } else if (!item.sending) {
        const steer=queueButton('Steer','steer',()=>void promote(item))
        actions.append(steer)
        actions.append(queueButton('Edit','edit',()=>showQueueEdit({id:item.id,text:item.text || ''},item.id)))
        if (index>0 && !queue[index-1].sending) actions.append(queueButton('Move up','up',()=>
          void changeQueue('reorder_followup',{id:item.id,beforeId:queue[index-1].id}),'↑'))
        if (index+1<queue.length) actions.append(queueButton('Move down','down',()=>
          void changeQueue('reorder_followup',{id:item.id,beforeId:queue[index+2]?.id ?? null}),'↓'))
        actions.append(queueButton('Remove','remove',()=>void changeQueue('remove_followup',{id:item.id}),'×'))
        body.append(actions)
      }
      row.prepend(body)
      return row
    }))
    queueItems.scrollTop=scrollTop
    if (focusId) {
      const row=[...queueItems.children].find(row=>row.dataset.id===focusId)
      const target=row?.querySelector('[data-queue-action="'+focusAction+'"]') || row?.querySelector('[data-queue-action="edit"]')
      const nextFocus=target || (queue.length ? $('queue-heading') : prompt)
      nextFocus.focus({preventScroll:true})
    }
  }

  async function changeQueue(command,args={}) {
    if (queueMutation || imagePending) return
    queueMutation=true
    queueEpoch++
    operationError=''
    changed()
    try {
      await saveDraftPromise
      const version=draft.version
      if (draftSaveError && ['restore_followup','remove_followup','clear_queue'].includes(command)) {
        throw new Error(draftSaveError)
      }
      if (command==='restore_followup' && draftHasContent()) {
        if (!queueBinding) throw new Error('Reconnect the workspace before swapping drafts.')
        const next=await agentSettings.read()
        if (next.error) {agentSettings.open();return}
        args={...args,swap:true,replacement:{draftVersion:version,submission:composeSubmission(queueBinding,next.settings)}}
      }
      const next=await call(command,args)
      if (next?.draft) await draftUpdate(next.draft,version)
      if (command==='edit_followup') showQueueEdit(null,args.id)
      if (command==='restore_followup') prompt.focus()
      await refreshQueue()
    } catch (error) {
      operationError=messageFor(error)
    } finally {
      queueMutation=false
      queueEpoch++
      void syncDraft(false)
      changed()
    }
  }
  async function refreshQueue() {
    try {
      const epoch=queueEpoch
      const latest=await call('turn_snapshot',{})
      if (disposed) return
      applySnapshot(latest)
      if (epoch===queueEpoch) applyQueue(latest)
    } catch {
      // The next chat poll refreshes the tray after a connection interruption.
    }
  }
  $('resume-queue').onclick=()=>void changeQueue('resume_queue')
  $('clear-queue').onclick=()=>void changeQueue('clear_queue')

  function saveDraft(selectedSkill=undefined,caret=undefined) {
    const retained=remapDraftSkills(draft.skills,draft.text,record.draft,caret)
    const skills=selectedSkill ? [...retained.filter(skill=>skill.start!==selectedSkill.start),selectedSkill] : retained
    draft={text:record.draft,references:record.references,skills,textId:draft.textId,version:crypto.randomUUID()}
    const payload={text:draft.text,textId:draft.textId,references:draft.references,skills,version:draft.version}
    const run=()=>call('save_session_draft',payload)
      .then(()=>{
        if (draft.version===payload.version && draftSaveError) {
          draftSaveError=''
          changed()
        }
        syncChannel?.postMessage({type:'draft',sessionId:record.id,version:payload.version})
      })
      .catch(error=>{
        if (draft.version!==payload.version) return
        draftSaveError='Draft could not be saved. Edit or send again to retry. '+messageFor(error)
        changed()
      })
    const idle=savingDraftCount===0
    savingDraftCount++
    saveDraftPromise=(idle ? run() : saveDraftPromise.then(run))
      .finally(()=>{ savingDraftCount-- })
  }

  function applyDraft(next) {
    if (!next || next.version===draft.version) return
    if (Array.isArray(next.images)) setImages(next.images)
    const compacted=compactDraft(next.references || [], next.text || '')
    const numbers=new Map(record.references.map(item=>[item.number,
      compacted.items.find(reference=>reference.id===item.id)?.number ?? null]))
    const selection=[prompt.selectionStart,prompt.selectionEnd,prompt.selectionDirection]
    draft={text:compacted.value,references:compacted.items,textId:next.textId || 'initial',version:next.version || '',
      skills:remapDraftSkills(next.skills || [],next.text || '',compacted.value)}
    record.draft=draft.text
    record.references=draft.references
    if (prompt.value!==draft.text) {
      prompt.value=draft.text
      prompt.setSelectionRange(...selection)
    }
    renderReferences()
    commandPicker.refresh()
    referencesChanged(numbers)
  }

  async function syncDraft(force=false) {
    if (disposed || imagePending || queueMutation || draftSaveError || savingDraftCount>0) return
    const version=draft.version
    const next=await call('read_session_draft',force ? {} : {sinceVersion:draft.version}).catch(()=>null)
    if (disposed || !next || imagePending || queueMutation || savingDraftCount>0 || draftSaveError || version!==draft.version) return
    if (next.version===draft.version) return
    applyDraft(next)
    changed()
  }

  const draftChangedElsewhere=event=>{
    if (event.data?.type==='draft' && event.data.sessionId===record.id && event.data.version!==draft.version) {
      void syncDraft(false)
    }
  }
  syncChannel?.addEventListener('message',draftChangedElsewhere)
  function visibilityChanged() {root.toggleAttribute('data-chat-hidden',document.hidden)}
  document.addEventListener('visibilitychange',visibilityChanged)
  visibilityChanged()

  function sentReferences() {
    return [...new Map(Array.from(entries.values()).flatMap(item=>item.references || [])
      .map(item=>[item.id,item])).values()]
  }
  function sharedDocumentCommentReferences() {
    return (getDocumentComments?.() || []).map(thread=>thread.reference).filter(Boolean)
  }
  function pickerReferences() {
    return [...new Map([...sharedDocumentCommentReferences(),...sentReferences(),...draftReferences()].map(item=>[item.id,item])).values()]
  }
  function commentReferences() {
    const unsent=new Set(pendingFeedback().map(item=>item.id))
    return pickerReferences().filter(reference=>reference.comment)
      .map(reference=>({reference,shared:!unsent.has(reference.id)}))
  }
  const mentions=mountCommentMentions(prompt,$('comment-mentions'),commentReferences,
    (id,range)=>useReference(id,prompt,range))
  function visibleReferences() {
    if (draftReferences().length) return draftReferences()
    return Array.from(entries.values()).findLast(item=>item.references?.length)?.references || []
  }
  function commentThreads() {
    const turns=items()
    const comments=new Map()
    const assistantReplies=new Map(turns.filter(item=>item.kind==='assistant')
      .map(item=>[item.id.split(':',1)[0],item.text]))
    for (const item of turns) {
      if (item.kind!=='user') continue
      const references=(item.references || []).filter(reference=>reference.comment)
      const reply=references.length===1 && !item.hasCommentIds
        ? assistantReplies.get(item.id)
        : null
      for (const reference of references) {
        if (reference.replyToCommentId) continue
        if (!comments.has(reference.id)) comments.set(reference.id,{reference,reply,turnId:item.id,sessionId:record.id})
      }
    }
    return [...comments.values()]
  }
  function locateTurn(id) {
    const card=cards.get(id)
    if (!card) return false
    scroll.locate(card)
    return true
  }
  const {render:renderHighlights,dispose:disposeHighlights}=mountReferenceHighlights(prompt,draftReferences)
  function removeReference(reference) {
    const remaining=draftReferences().filter(other=>other!==reference)
    const token=tokenFor(reference.number)
    for (let at=prompt.value.lastIndexOf(token);at>=0;) {
      const end=at+token.length
      const removeSpace=/[ \t]/.test(prompt.value[end] || '') &&
        (at===0 || /\s/.test(prompt.value[at-1]))
      prompt.setRangeText('',at,end+Number(removeSpace),'preserve')
      at=at>0 ? prompt.value.lastIndexOf(token,at-1) : -1
    }
    const compacted=compactDraft(remaining,prompt.value)
    record.references=compacted.items
    const caret=renumberReferences(prompt.value.slice(0,prompt.selectionStart),compacted.numbers).length
    prompt.value=compacted.value
    prompt.setSelectionRange(caret,caret)
    renderReferences()
    referencesChanged(new Map([...compacted.numbers,[reference.number,null]]))
    prompt.dispatchEvent(new Event('input',{bubbles:true}))
    prompt.focus()
  }
  function renderReferences() {
    referenceList.hidden=!record.references?.length
    referenceList.setAttribute('aria-label',record.references.some(attachedContext) ? 'Chat references' : 'Document references')
    const pending=pendingFeedback()
    const counts=[
      [pending.filter(item=>item.comment && !item.replyToCommentId).length,'comment','comments'],
      [pending.filter(item=>item.replyToCommentId).length,'reply','replies'],
      [pending.filter(item=>item.suggestion).length,'suggestion','suggestions'],
    ]
    const summary=new Intl.ListFormat('en').format(counts.filter(([count])=>count)
      .map(([count,one,many])=>count+' '+(count===1?one:many)))
    const documents=new Set(pending.map(item=>item.docId).filter(Boolean))
    const scope=documents.size>1?' across '+documents.size+' documents':''
    reviewQueue.hidden=!summary
    const queueText=summary ? 'Unsent · '+summary+scope : ''
    reviewQueue.textContent=queueText && !documentFirst ? queueText+' · Sends with your message' : queueText
    const chips=[]
    for (const reference of record.references || []) {
      const source=reviewSource(reference,record.references)
      const local=Boolean(documentFirst && draftDocument && draftDocument===reference.docId && documents.size===1)
      const fingerprint=JSON.stringify([reference,source,pending.includes(reference),Boolean(sending(reference.id)),
        local,record.references.some(other=>other!==reference && referenceNumbers(other.comment || '').includes(reference.number))])
      const previous=referenceChips.get(reference.id)
      if (previous?.fingerprint===fingerprint) {
        chips.push(previous.item)
        continue
      }
      const item=previous?.item || node('li','chat-reference')
      referenceChips.set(reference.id,{item,fingerprint})
      const label=reference.answerPreview || referenceLabel(reference)
      item.title=previewReference(reference,source)
      item.dataset.referenceId=reference.id
      const insert=node('button','reference-insert')
      insert.type='button'
      const draft=pending.includes(reference)
      const canEdit=draft && (reference.comment || editableSuggestion(reference))
      const kind=reference.replyToCommentId ? 'reply' : reference.comment ? 'comment' : 'suggestion'
      insert.setAttribute('aria-label',canEdit
        ? 'Edit unsent '+kind+': '+label
        : 'Insert '+tokenFor(reference.number)+' for '+label+' at the cursor')
      const icon=reference.codeEvidenceId ? 'code' : reference.answerId || reference.comment ? 'chat' : reference.suggestion ? 'cursor' : 'file'
      const badge=node('button','reference-token reference-locate',tokenFor(reference.number))
      badge.type='button'
      badge.setAttribute('aria-label',reference.answerId ? 'Find '+tokenFor(reference.number)+' in chat' :
        reference.codeEvidenceId ? 'Open code for '+tokenFor(reference.number) : 'Find '+tokenFor(reference.number)+' in document')
      badge.disabled=!(attachedContext(reference) || reference.docId || reference.replyToCommentId || referenceAnchor(reference))
      badge.onclick=()=>reference.answerId ? revealChatTurn(reference.answerId) : locateReference(reference)
      const text=node('span','reference-text')
      if (source) {
        if (!local) text.append(node('span','reference-source',source))
        for (const button of [badge,insert]) button.setAttribute('aria-description',source)
      }
      text.append(node('span','reference-label',label))
      insert.append(graphIcon(icon),text)
      insert.disabled=Boolean(canEdit && sending(reference.id))
      insert.onclick=()=>canEdit ? editFeedback(reference) : insertReference(prompt,reference.number)
      const remove=node('button','reference-remove')
      remove.type='button'
      remove.setAttribute('aria-label','Remove reference to '+label)
      if (source) remove.setAttribute('aria-description',source)
      remove.append(graphIcon('close'))
      const linked=record.references.some(other=>other!==reference && referenceNumbers(other.comment || '').includes(reference.number))
      remove.disabled=linked || Boolean(sending(reference.id))
      if (linked) remove.title='Referenced by another unsent comment'
      remove.onclick=()=>removeReference(draftReferences().find(other=>other.id===reference.id))
      item.replaceChildren(badge,insert,remove)
      chips.push(item)
    }
    reconcileChildren(referenceList,chips)
    const ids=new Set(record.references.map(reference=>reference.id))
    for (const id of referenceChips.keys()) if (!ids.has(id)) referenceChips.delete(id)
    renderHighlights()
    layout.size()
    mentions.refresh()
  }
  renderReferences()
  function updateFeedback(references) {
    record.references=references
    renderReferences()
    saveDraft()
    referencesChanged()
  }
  function addFeedbackBatch(references) {
    const previous=draftReferences()
    const appended=references.map((item,index)=>({...item,id:crypto.randomUUID(),number:previous.length+index+1}))
    updateFeedback([...previous,...appended])
    return appended
  }
  function saveFeedback(reference,previousId) {
    const pending=pendingFeedback()
    const previous=previousId
      ? pending.find(item=>item.id===previousId)
      : reference.suggestion && pending.find(item=>item.docId===reference.docId && item.suggestion?.id===reference.suggestion.id)
    if (previousId && (!previous || sending(previousId))) throw new Error('This feedback is no longer available to edit.')
    if (previous && !previousId) return previous
    if (!previous) return addFeedbackBatch([reference])[0]
    reference={...reference,id:previous.id,number:previous.number}
    updateFeedback(draftReferences().map(item=>item.id===previous.id ? reference : item))
    return reference
  }
  function reconcileSuggestions(pending, openComment, docId=null) {
    const current=draftReferences()
    const expired=current.filter(item=>item.suggestion && !item.reused &&
      (!docId || !item.docId || item.docId===docId) &&
      !sending(item.id) && !pending.has(item.suggestion.id))
    if (!expired.length) return
    const removed=new Set(expired)
    const used=new Set([
      ...referenceNumbers(prompt.value),...referenceNumbers(openComment),
      ...current.flatMap(item=>referenceNumbers(item.comment || '')),
    ])
    const remaining=current.flatMap(item=>{
      if (!removed.has(item)) return [item]
      if (!used.has(item.number)) return []
      const {suggestion,...reference}=item
      return [{...reference,label:reference.label.replace(/suggestion \d+, base version /,'version ')}]
    })
    const compacted=compactDraft(remaining,prompt.value)
    const numbers=new Map(current.map(item=>[item.number,compacted.numbers.get(item.number) ?? null]))
    const position=index=>renumberReferences(prompt.value.slice(0,index),numbers).length
    const selection=[position(prompt.selectionStart),position(prompt.selectionEnd),prompt.selectionDirection]
    prompt.value=record.draft=compacted.value
    prompt.setSelectionRange(...selection)
    record.references=compacted.items
    renderReferences()
    saveDraft()
    referencesChanged(numbers)
  }
  function importReference(id) {
    const existing=draftReferences().find(item=>item.id===id)
    if (existing) return existing
    const old=sentReferences().find(item=>item.id===id) || sharedDocumentCommentReferences().find(item=>item.id===id)
    if (!old) return null
    const item={...old,number:draftReferences().length+1,reused:true}
    record.references.push(item)
    const numbers=new Map()
    for (const [number,linkedId] of Object.entries(old.links || {})) {
      const linked=importReference(linkedId)
      if (linked) numbers.set(Number(number),linked.number)
    }
    if (item.comment) item.comment=renumberReferences(item.comment,numbers)
    return item
  }
  function useReference(id,editor=prompt,range) {
    const reference=importReference(id)
    if (!reference) return
    renderReferences()
    saveDraft()
    referencesChanged()
    insertReference(editor,reference.number,range)
  }
  function prepareDesign(text,requestId=crypto.randomUUID()) {
    if (!designId(draft.textId)) {
      prompt.value=text+'\n\n'+prompt.value
      draft.textId=nextTextId(requestId)
      renderReferences()
      referencesChanged()
      prompt.dispatchEvent(new Event('input',{bubbles:true}))
    }
    prompt.focus()
  }
  function startDesign() {
    prepareDesign('Draft a new design in the Document panel. Explain the proposed approach, alternatives and open questions.')
  }
  function answerText(item) {
    return item.text?.trim() || item.parts?.filter(part=>part.type==='text').map(part=>part.text).join('\n').trim()
  }
  function syncDecisionActions() {
    // Only offer the final answer to each ordinary request. Exclude progress
    // updates, answers already used, and confirmations of document creation.
    const candidates=new Map()
    const used=new Set()
    let request
    for (const item of entries.values()) {
      if (item.kind==='user') {
        request=item
        if (request.designRequestId) {
          for (const reference of request.references || []) if (reference.answerId) used.add(reference.answerId)
        }
      } else if (item.kind==='assistant' && !request?.designRequestId && answerText(item)) {
        candidates.set(request?.id,item.id)
      }
    }
    if (turn && turn.state!=='completed') candidates.delete(turn.runId)
    const answers=new Set([...candidates.values()].filter(id=>!used.has(id)))
    for (const [id,card] of cards) {
      if (entries.get(id)?.kind!=='assistant') continue
      const action=card.querySelector('.draft-decision')
      if (!answers.has(id)) action?.remove()
      else if (!action) {
        const button=node('button','quiet draft-decision','Draft a decision record')
        button.type='button'
        button.prepend(graphIcon('file'))
        button.onclick=()=>draftDecision(entries.get(id))
        card.append(button)
      }
    }
  }
  function draftDecision(answer) {
    if (designId(draft.textId)) {prompt.focus();return}
    const excerpt=answerText(answer)
    let source=record.references.find(reference=>reference.answerId===answer.id)
    if (!source) {
      const preview=cards.get(answer.id).querySelector('.message-body').innerText.trim().split('\n')[0]
      source={id:crypto.randomUUID(),answerId:answer.id,answerPreview:preview.slice(0,160) || 'Selected answer',
        label:'the selected chat answer',excerpt,number:record.references.length+1}
      record.references.push(source)
    }
    prepareDesign('Draft a short decision record from '+tokenFor(source.number)+' in a new document. Include the decision and rationale, a rejected alternative and one open question. Leave existing documents unchanged.')
  }
  const reviseDesign=$('revise-design')
  reviseDesign.onclick=()=>{
    if (designId(draft.textId)) {prompt.focus();return}
    const request=turn.userItem
    const numbers=new Map()
    for (const reference of request.references || []) {
      const imported=importReference(reference.id)
      if (imported) numbers.set(reference.number,imported.number)
    }
    prepareDesign(renumberReferences(request.displayText ?? request.text,numbers),request.designRequestId)
  }
  function captureResult(item) {
    const {calls,document:hasDocument,preview}=item.captureFailure
    const card=node('section','chat-item capture-result')
    card.dataset.chatItem=item.id
    card.dataset.run=item.turnRunId
    card.setAttribute('aria-label','Citation capture')
    const heading=node('strong','',calls.some(call=>call.later) ? 'Review source captures' : 'Citation unavailable')
    heading.prepend(graphIcon('alert'))
    card.append(heading)
    for (const {path,reason,later} of calls) {
      const line=node('div','capture-reason')
      const detail=reason?.trim().replace(/\s+/g,' ')
      line.append(node('code','',path || 'Source unknown'),' · ',
        !detail ? 'No reason provided.' : detail.length>240 ? detail.slice(0,240)+'…' : detail)
      if (later) line.append(' A later capture of this file succeeded. Check the cited lines.')
      card.append(line)
    }
    const result=hasDocument ? 'A saved draft was available in Document.' : 'No editable draft was saved.'
    card.append(node('div','',(preview ? 'Diagram preview generated. ' : '')+result+
      ' Treat claims without supporting evidence as unverified.'))
    const actions=node('div','capture-actions')
    const message=node('div','capture-next','Review your follow-up before sending.')
    message.setAttribute('role','status')
    const revise=node('button','secondary','Revise request')
    const skip=node('button','secondary','Continue without citation')
    const stop=node('button','quiet','Stop here')
    const continuation='Continue without the missing citation. Do not retry capture or use other sources. Preserve existing work and leave repository files unchanged. Omit unsupported claims or mark them as unverified.'
    function edit(text) {
      if (prompt.readOnly || item.turnRunId!==turn?.runId || activeTurn(turn)) return
      if (text && !prompt.value.includes(text)) {
        prompt.value+=(prompt.value ? '\n\n' : '')+text
        updatePrompt()
      }
      prompt.focus()
      message.textContent='Review your draft, then choose Send message.'
    }
    revise.onclick=()=>{
      const request=entries.get(item.turnRunId)
      // Never transplant attachment numbers into a different draft.
      const original=request?.references?.length ? 'Revise my previous request as follows. ' : request?.displayText ?? request?.text
      edit(prompt.value ? '' : original)
    }
    skip.onclick=()=>edit(continuation)
    stop.onclick=()=>{
      actions.hidden=true
      message.textContent='Stopped here. No follow-up sent.'
      prompt.focus()
    }
    actions.append(revise,skip,stop)
    card.append(actions,message)
    return card
  }

  const items=()=>Array.from(entries.values())
  function paint(frameTime=undefined) {
    if (paintFrame) cancelAnimationFrame(paintFrame)
    paintFrame=0
    const pending=optimistic || (activeTurn(turn) && !turn.accepted && turn.userItem
      ? {...turn.userItem,pending:'Sending…'} : null)
    const visible=pending && !entries.has(pending.id) ? [...entries.values(),pending] : items()
    const keep=new Set(visible.map(item=>item.id))
    const live=!restoring && !stopping && (turn?.state==='running' || turn?.state==='starting')
    const nextAssistant=live && visible.findLast(item=>item.kind==='assistant' && item.id.startsWith(turn.runId+':'))?.id
    if (latestAssistant) dirty.add(latestAssistant)
    if (nextAssistant) dirty.add(nextAssistant)
    if (pending) dirty.add(pending.id)
    latestAssistant=nextAssistant
    for (const [id,card] of cards) {
      if (keep.has(id)) continue
      output.clear(card)
      visuals.remove(id)
      markdown.get(id)?.dispose()
      markdown.delete(id)
      cards.delete(id)
    }
    toolHistory.reconcile(visible,item=>{
      const {id}=item
      let card=cards.get(id)
      if (item.captureFailure) {
        if (!card) {
          card=captureResult(item)
          cards.set(id,card)
        }
        return card
      }
      if (item.kind==='visual') {
        if (!card) {
          card=visuals.create(item)
          cards.set(id,card)
        }
        return card
      }
      if (!card) {
        card=node('div','chat-item '+item.kind)
        card.dataset.chatItem=id
        card.append(node('span','byline',item.kind==='user'?'You':item.kind==='assistant'?labelForHarness(record.harness):item.kind==='archive'?'Earlier conversation':'Session update'),node('div','message-body'))
        cards.set(id,card)
      } else if (!dirty.has(id) && !card.hasAttribute('data-pending')) return card
      const body=card.querySelector('.message-body')
      card.toggleAttribute('data-pending',Boolean(item.pending))
      let delivery=card.querySelector('.chat-delivery')
      if (item.pending) {
        if (!delivery) {
          delivery=node('div','chat-delivery')
          delivery.setAttribute('role','status')
          card.append(delivery)
        }
        if (delivery.textContent!==item.pending) delivery.textContent=item.pending
      } else delivery?.remove()
      if (item.kind==='assistant') {
        if (!markdown.has(id)) markdown.set(id,output.mountAssistant(body,scroll.changed))
        return card
      }
      if (item.kind==='user') {
        const content=JSON.stringify([item.displayText ?? item.text,item.pending ? null : item.references,item.images,item.parts])
        if (userContent.get(card)===content) return card
        userContent.set(card,content)
      }
      const existingImages=card.querySelector('.sent-images')
      if(item.kind==='user' && !item.pending && item.references?.length && item.displayText!==undefined) {
        const body=node('div','sent-draft')
        body.append(...referenceFragments(item.displayText,item.references))
        const details=node('details','sent-references')
        const count=item.references.length
        const hasAttachment=item.references.some(attachedContext)
        const wasOpen=card.querySelector('.sent-references')?.hasAttribute('open')
        details.open=wasOpen ?? (document.documentElement.dataset.theme==='manuscript' &&
          item.references.some(reference=>referenceAnchor(reference)))
        details.append(node('summary','',count+(hasAttachment?' attached ':' document ')+(count===1?'reference':'references')))
        for (const reference of item.references) {
          const row=node('div','sent-reference')
          const reuse=node('button','reference-token',tokenFor(reference.number))
          reuse.type='button'
          reuse.setAttribute('aria-label','Insert '+tokenFor(reference.number)+' into your draft')
          reuse.onclick=()=>useReference(reference.id)
          row.append(reuse)
          if (reference.answerId) {
            const source=node('button','sent-reference-source',reference.answerPreview || reference.excerpt)
            source.type='button'
            source.title='Find the selected answer in chat'
            source.onclick=()=>locateTurn(reference.answerId)
            row.append(source)
          } else if (reference.codeEvidenceId) {
            const source=node('button','code-evidence-chat-source',referenceLabel(reference))
            source.type='button'
            source.setAttribute('aria-label','Open code evidence '+referenceLabel(reference))
            source.onclick=()=>locateReference(reference)
            row.append(source)
          } else if (reference.docId || referenceAnchor(reference)) {
            const label=reference.replyToCommentId ? referenceLabel(reference) : reference.excerpt || referenceLabel(reference)
            const source=node('button','sent-reference-source',label)
            source.type='button'
            source.title=label
            source.setAttribute('aria-label','Find '+tokenFor(reference.number)+' in document: '+source.title)
            source.onclick=()=>locateReference(reference)
            row.append(source)
          } else row.append(node('span','',referenceLabel(reference)))
          details.append(row)
        }
        card.querySelector('.message-body').replaceChildren(body,details)
      }
      else if (item.kind==='user' && item.parts?.length) output.renderMessage(body,item)
      else body.textContent=item.displayText ?? item.text
      if (item.kind==='user' && item.images?.length) {
        const attachments=existingImages || node('ul','chat-images sent-images')
        attachments.setAttribute('aria-label','Sent images')
        output.renderSent(attachments,item)
        if (!existingImages) body.after(attachments)
      } else if (existingImages) {
        output.clear(existingImages)
        existingImages.remove()
      }
      return card
    })
    for (const id of dirty) {
      const item=entries.get(id)
      if (item?.kind==='assistant') markdown.get(id)?.render(item,id===latestAssistant,frameTime!==undefined)
    }
    dirty.clear()
    scroll.changed()
  }
  function schedulePaint() {
    if (!paintFrame) paintFrame=requestAnimationFrame(paint)
  }
  list.onclick=openLink

  function restoreItem(item) {
    if (!turn || (!activeTurn(turn) && item.id.startsWith(turn.runId+':'))) {
      item=settleToolActivity(item,turn?.state==='completed' ? 'Ended' : 'Interrupted')
    }
    if(item.references?.some(reference=>!reference.id)) {
      const ids=new Map(item.references.map(reference=>[reference.number,reference.id || item.id+'-'+reference.number]))
      for (const reference of item.references) {
        reference.id=ids.get(reference.number)
        reference.links=Object.fromEntries(referenceNumbers(reference.comment || '')
          .filter(number=>ids.has(number)).map(number=>[number,ids.get(number)]))
      }
    }
    return item
  }

  function syncRequests(next) {
    const expected=new Map((next?.requests || []).map(request=>[request.id,request]))
    for (const [id,view] of requests) {
      if (view.runId===next?.runId && sameValue(view.request,expected.get(id))) continue
      view.card.remove()
      requests.delete(id)
    }
    for (const request of expected.values()) if (!requests.has(request.id)) showRequest(next.runId,request)
  }

  const commandPicker=mountCommandPicker(prompt,$('commands'),record,call,updatePrompt)
  function questionInput(card,question) {
    const {question:title,options,isOther,isSecret,multiSelect}=question
    if (!options?.length || isSecret) {
      const label=node('label','',title)
      const input=document.createElement('input')
      input.type=isSecret?'password':'text'
      if (isSecret) input.autocomplete='off'
      label.append(input)
      card.append(label)
      return {read:()=>input.value,clear:()=>{if (isSecret) input.value=''}}
    }

    const group=node('fieldset','approval-options')
    group.append(node('legend','',title))
    const name=crypto.randomUUID()
    const choices=options.map(option=>{
      const choice=document.createElement('input')
      choice.type=multiSelect?'checkbox':'radio'
      choice.name=name
      const label=node('label','approval-option')
      const text=node('span','',option.label)
      if (option.description) text.append(node('small','',option.description))
      label.append(choice,text)
      group.append(label)
      return {choice,value:()=>option.label}
    })
    if (isOther) {
      const label=node('label','approval-option')
      const choice=document.createElement('input')
      choice.type=multiSelect?'checkbox':'radio'
      choice.name=name
      label.append(choice,node('span','','Write my own answer'))
      const custom=document.createElement('input')
      custom.setAttribute('aria-label','Your answer to '+title)
      custom.hidden=true
      group.addEventListener('change',()=>{custom.hidden=!choice.checked})
      group.append(label,custom)
      choices.push({choice,value:()=>custom.value.trim()})
    }
    card.append(group)
    return {
      read(){
        const values=choices.filter(option=>option.choice.checked).map(option=>option.value())
        return multiSelect ? values.filter(Boolean) : values[0] || ''
      }
    }
  }

  function showRequest(runId,request) {
    const {id,title,detail,allow,questions}=request
    trace('chat.input_requested',{request:id,title},runId)
    const card=node('section','approval')
    card.append(node('strong','',title))
    if(detail)card.append(node('pre','',detail))
    const inputs=new Map((questions || []).map(question=>[question.id,questionInput(card,question)]))
    const actions=node('div','approval-actions')
    /** @type {[string,boolean][]} */
    const choices=request.kind==='question' ? [['Send answer',true]] : [['Decline',false]]
    if (request.kind!=='question' && allow) choices.push(['Allow once',true])
    const view={card,request,runId,answering:false}
    for(const [label,decision] of choices) {
      const button=node('button','secondary',label)
      button.type='button'
      button.onclick=async()=>{
        if(view.answering || requests.get(id)!==view) return
        const answers=Object.fromEntries([...inputs].map(([key,input])=>[key,input.read()]))
        if (Object.values(answers).some(value=>Array.isArray(value) ? !value.length : !value.trim())) return
        view.answering=true
        for (const control of actions.children) control.disabled=true
        operationError=''
        subagents.setError(request.childId,'')
        changed()
        trace('chat.input_answered',{request:id,decision:questions?'answered':decision?'allow':'decline'},runId)
        try {
          applySnapshot(await call('turn_answer',{runId,requestId:id,answer:questions?answers:decision}))
        } catch (error) {
          const latest=await poll(true).catch(()=>null)
          const closed=latest && (latest.turn?.runId!==runId ||
            !latest.turn.requests.some(pending=>pending.id===id))
          const message=closed ? 'This request was already answered or closed.' :
            'Could not confirm the answer. '+messageFor(error)
          if (request.childId) subagents.setError(request.childId,message)
          else operationError=message
        } finally {
          for (const input of inputs.values()) input.clear?.()
          view.answering=false
          for (const control of actions.children) control.disabled=false
          changed()
        }
      }
      actions.append(button)
    }
    card.append(actions)
    if (!request.childId) $('requests').append(card)
    requests.set(id,view)
  }

  function applyConsumedSubmission(sent) {
    if (!sent) return
    const before=record.references
    const submitted=new Map((sent.references || []).map(reference=>[reference.id,reference]))
    const original=reference=>{
      const matching=submitted.get(reference.id)
      return matching && sameValue({ ...reference,number:matching.number },matching)
    }
    const clearText=draft.textId===sent.textId && record.draft===sent.text
    const text=clearText ? '' : record.draft
    const retained=new Set(before.filter(reference=>!original(reference)))
    const byNumber=new Map(before.map(reference=>[reference.number,reference]))
    const retainLinks=value=>{
      for (const number of referenceNumbers(value)) {
        const reference=byNumber.get(number)
        if (reference) retained.add(reference)
      }
    }
    retainLinks(text)
    retainLinks(getFeedbackText())
    for (const reference of retained) retainLinks(reference.comment || '')
    const compacted=compactDraft(before.filter(reference=>retained.has(reference)).map(reference=>
      original(reference) ? {...reference,reused:true} : reference),text)
    const next={text:compacted.value,references:compacted.items,
      skills:remapDraftSkills(draft.skills,draft.text,compacted.value),
      textId:clearText ? crypto.randomUUID() : draft.textId,version:crypto.randomUUID()}
    if (next.text!==draft.text || !sameValue(next.references,draft.references)) {
      applyDraft(next)
      saveDraft()
    }
  }

  function consumeSubmission(id) {
    const local=localSubmissions.get(id)
    if (local) {
      localSubmissions.delete(id)
      applyConsumedSubmission(local)
      call('delete_pending_submission',{runId:id}).catch(()=>{})
      return
    }
    void (async()=>{
      await saveDraftPromise
      const sent=await call('consume_pending_submission',{runId:id}).catch(()=>null)
      if (!sent) return
      await syncDraft(true)
      applyConsumedSubmission(sent)
      changed()
    })()
  }

  let documentOnly=false,disposed=false,restoring=true
  const stream=mountChatStream(record.id,{read:readSnapshot,publish:renderSnapshot,advance:next=>{revision=next},invalidate(frame){
    if (frame.scope==='draft') {
      if (frame.draftVersion!==draft.version) void saveDraftPromise.then(()=>syncDraft(false))
    } else if (frame.scope==='followup') {
      queueEpoch++
      applyQueue(frame)
    }
  }})
  const applySnapshot=stream.apply
  function renderSnapshot(snapshot) {
    if (disposed) return
    const {chat,turn:nextTurn}=snapshot
    const firstSnapshot=revision===undefined
    const beforeHandoff=nativeHandoff, beforeDocument=documentOnly, beforeRemote=remote
    const parentItems=chat.items.filter((item,index)=>{
      if (item.kind==='subagent' || item.childId) return false
      // The capture result explains this stop in place of the generic notice.
      return !(item.kind==='notice' && item.text==='Turn stopped.' &&
        chat.items[index+1]?.captureFailure && item.id===chat.items[index+1].turnRunId+':error')
    })
    revision=snapshot.revision
    nativeHandoff=snapshot.nativeHandoff===true
    const previous=turn
    const previousCompletion=unreadCompletion
    unreadCompletion=snapshot.unreadCompletion
    turn=nextTurn
    documentOnly=chat.documentOnly===true && !chat.remote && !turn?.accepted
    if (previous?.state!==turn?.state) syncChannel?.postMessage({type:'sessions'})
    if (stopping && (stopping!==turn?.runId || !activeTurn(turn))) stopping=null
    remote=chat.remote
    remoteHarness=remote ? chat.harness : undefined
    settings=turn?.settings?.harness ? turn.settings : chat.settings || {}
    const metadata={}
    const hasConversation=remote || turn?.accepted || parentItems.some(item=>item.kind==='user') || chat.external
    if (hasConversation && chat.harness && record.harness!==chat.harness) metadata.harness=chat.harness
    if (!record.customTitle && !record.generatedTitle && chat.title && record.title!==chat.title) metadata.title=chat.title
    if (remote && record.upstreamId!==remote) metadata.upstreamId=remote
    if (chat.external && !record.external) metadata.external=true
    if (hasConversation) {
      if (!record.started) metadata.started=true
      if (!record.nativeChat) metadata.nativeChat=true
    }
    if (Object.keys(metadata).length) {
      Object.assign(record,metadata)
      saveRecord(metadata)
    }
    commandPicker.setCommands(chat.commands || [])

    let transcriptChanged=parentItems.length!==entries.size
    const nextEntries=new Map()
    for (const item of parentItems) {
      if (item.kind==='user' && !entries.has(item.id)) {
        if (item.images?.length) {
          const used=new Set(item.images.map(image=>image.id))
          setImages(images.filter(image=>!used.has(image.id)))
        }
        consumeSubmission(item.id)
      }
      const previous=entries.get(item.id)
      const restored=restoreItem(item)
      if (!sameValue(previous,restored)) dirty.add(item.id)
      nextEntries.set(item.id,dirty.has(item.id) ? restored : previous)
      if (optimistic?.id===item.id && item.kind==='user') optimistic=null
    }
    transcriptChanged ||= dirty.size>0 || [...entries.keys()].some((id,index)=>id!==parentItems[index]?.id)
    entries.clear()
    for (const [id,item] of nextEntries) entries.set(id,item)
    if (optimistic && optimistic.id===turn?.runId) {
      if (!activeTurn(turn)) optimistic=null
      else if (!turn.accepted) optimistic.pending='Sending…'
    }
    if (turn && !activeTurn(turn) && !turn.accepted && (previous?.runId!==turn.runId || previous?.state!==turn.state)) {
      localSubmissions.delete(turn.runId)
      call('delete_pending_submission',{runId:turn.runId}).catch(()=>{})
    }
    const turnChanged=!sameValue(previous,turn)
    if (turnChanged) syncRequests(turn)
    subagents.render(chat.items,requests)
    const userChanged=transcriptChanged && parentItems.some(item=>item.kind==='user' && dirty.has(item.id))
    if (userChanged) {
      mentions.refresh()
      referencesChanged()
    }
    if (!activeTurn(turn) || previous?.accepted!==turn?.accepted || revision===0) paint()
    else if (transcriptChanged || previous?.state!==turn?.state || optimistic) schedulePaint()
    if (!activeTurn(turn) && (turnChanged || transcriptChanged)) syncDecisionActions()
    if (previous?.state!==turn?.state || previous?.runId!==turn?.runId || previous?.accepted!==turn?.accepted) {
      renderReferences()
      if (turn && !activeTurn(turn)) trace('chat.finish',{state:turn.state,accepted:turn.accepted},turn.runId)
    }
    if (firstSnapshot || turnChanged || userChanged || beforeHandoff!==nativeHandoff || beforeDocument!==documentOnly ||
      beforeRemote!==remote || Object.keys(metadata).length) changed()
    if (unreadCompletion && unreadCompletion.id!==previousCompletion?.id) {
      void acknowledgeVisibleCompletion().then(seen=>{if (!seen) completionUpdated()})
    }
  }

  async function acknowledgeVisibleCompletion() {
    const completion=unreadCompletion
    if (!completion || completion.id<=acknowledgedCompletion || acknowledgingCompletion ||
        !root.isConnected || root.closest('[inert]') || document.visibilityState!=='visible' || !document.hasFocus() ||
        document.querySelector('dialog:modal') || !list.getClientRects().length) return false
    const {runId}=completion
    let reply
    for (const [id,item] of entries) {
      if (item.kind==='assistant' && id.startsWith(runId+':')) reply=cards.get(id)?.querySelector('.message-body')
    }
    const completedStatus=turn?.runId===runId && turnStatus.dataset.state==='completed'
    const target=reply || (completedStatus ? turnStatus : cards.get(runId))
    if (!target?.getClientRects().length) return false
    const rect=target.getBoundingClientRect()
    const clip=(target===turnStatus ? turnStatus.parentElement : list).getBoundingClientRect()
    const top=Math.max(rect.top,clip.top,0), bottom=Math.min(rect.bottom,clip.bottom,window.innerHeight)
    const left=Math.max(rect.left,clip.left,0), right=Math.min(rect.right,clip.right,window.innerWidth)
    // At narrow widths the document pane can cover a chat that still has layout bounds.
    if (bottom<=top || right<=left ||
        !target.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2))) return false
    acknowledgingCompletion=true
    try {
      await call('acknowledge_completion',{id:completion.id})
      acknowledgedCompletion=completion.id
      completionUpdated()
      return true
    } catch {
      return false
    } finally {
      acknowledgingCompletion=false
    }
  }

  function readSnapshot(force=false) {
    if (disposed) return Promise.resolve()
    const pending=force ? forcePolling : forcePolling || polling
    if (pending) return pending
    const request=(async()=>{
      try {
        if (!restoring) void syncDraft(false)
        const uncertain=submission?.uncertain ? submission : null
        const epoch=queueEpoch
        const snapshot=await call('turn_snapshot',force || uncertain || revision===undefined ? {} : {since:revision})
        if (disposed) return
        const recovered=Boolean(connectionProblem)
        connectionProblem=''
        if (!queueMutation && epoch===queueEpoch) applyQueue(snapshot)
        if (uncertain && submission===uncertain) {
          submission=null
          if (snapshot?.turn?.runId!==uncertain.id && !snapshot?.chat?.items?.some(item=>item.id===uncertain.id)) {
            optimistic=null
            localSubmissions.delete(uncertain.id)
            call('delete_pending_submission',{runId:uncertain.id}).catch(()=>{})
            operationError='No turn was started. Your draft is ready to send.'
          } else operationError=''
          paint()
          renderReferences()
          changed()
        }
        if (recovered) changed()
        return snapshot
      } catch (error) {
        if (!connectionProblem) {
          connectionProblem='Chat connection lost. Reconnecting…'
          changed()
        }
        if (force) throw error
      } finally {
        if (force) forcePolling=null
        else polling=null
      }
    })()
    if (force) forcePolling=request
    else polling=request
    return request
  }

  async function poll(force=false) {
    if (!force && !submission?.uncertain) return stream.tick()
    const snapshot=await readSnapshot(force)
    applySnapshot(snapshot)
    return snapshot
  }

  reviewRetry.onclick=async()=>{
    if (reviewRetry.disabled || retryDialog.open) return
    const {runId,userItem,modelRetry,error,settings,requestedSettings}=turn
    const rejected=settings?.model || requestedSettings?.model
    retryDialog.dataset.run=runId
    $('model-retry-reason').textContent=error
    $('model-retry-note').hidden=!draftHasContent() || modelRetry.draft?.textId===draft.textId
    const references=userItem.references || []
    $('model-retry-preview').textContent=[userItem.displayText ?? userItem.text,
      ...references.map(reference=>previewReference(reference,reviewSource(reference,references)))].filter(Boolean).join('\n\n')
    const attachments=$('model-retry-images')
    attachments.hidden=!userItem.images?.length
    if (!attachments.hidden) output.renderSent(attachments,userItem)
    $('model-retry-skills').textContent=modelRetry.skills.map(skill=>'$'+skill.name).join(' · ')
    retryChoice.replaceChildren(new Option('Loading models…',''))
    retrySend.disabled=true
    retryDialog.showModal()
    const models=await agentSettings.models()
    if (!retryDialog.open || retryDialog.dataset.run!==runId) return
    const available=models.filter(model=>model.value!==rejected)
    retryChoice.replaceChildren(new Option(available.length ? 'Choose another model' : 'No other models available',''),
      ...available.map(model=>new Option(model.label,model.value)))
    const selected=agentSettings.preferences.model
    if (available.some(model=>model.value===selected)) retryChoice.value=selected
    retrySend.disabled=!retryChoice.value
  }
  retryChoice.onchange=()=>{retrySend.disabled=!retryChoice.value}
  $('model-retry-cancel').onclick=()=>retryDialog.close()
  retryDialog.onclose=()=>{
    const attachments=$('model-retry-images')
    output.clear(attachments)
    attachments.replaceChildren()
  }

  function renderState(reviewReady,{binding,enabled,settingsEnabled,canChooseAgent,restoring}) {
    const state=turn?.state
    const reviewDelivery=requiresDeliveryReview(turn)
    const interrupted=turn?.steeredStop ? 'Working…' : turn?.error==='Turn stopped.' ? 'Turn stopped.' : 'Turn interrupted'
    const sending=Boolean(submission && (!turn || submission.id!==turn.runId))
    const label=nativeHandoff ? 'Terminal handoff active' : stopping ? 'Stopping…' : sending ? 'Starting…' : ({
      starting:'Starting…',running:'Working…',awaiting_input:'Waiting for your input',
      completed:reviewReady ? 'Ready for document review' : 'Response complete',
      failed:turn?.modelRetry ? 'Codex model unavailable' : 'Turn failed',interrupted,uncertain:reviewDelivery ? 'Delivery uncertain' : 'Ready to continue',
    })[state]
    turnStatus.hidden=restoring || !label
    turnStatus.toggleAttribute('data-chat-live',!stopping && !nativeHandoff && !connectionProblem && (state==='starting' || state==='running'))
    root.toggleAttribute('data-chat-live',activeTurn(turn) && state!=='awaiting_input' && !connectionProblem && !stopping)
    root.toggleAttribute('data-tool-stopping',Boolean(stopping))
    turnStatus.dataset.state=nativeHandoff ? 'native_handoff' : sending ? 'starting' : state || ''
    const archivedError=entries.get(turn?.runId+':error')?.text
    const transcriptClosed=root.classList.contains('folio-stage') && !root.classList.contains('chat-open')
    $('view-folio-reply').hidden=restoring || !transcriptClosed || state!=='completed' || reviewReady || sending
    const headline=label===archivedError ? label?.replace(/\.$/,'') : label
    if (turnStatus.textContent!==(headline || '')) turnStatus.textContent=headline || ''
    const turnError=!sending && (!archivedError || transcriptClosed) && turn?.error!==label ? turn?.error || archivedError : ''
    const uncertain=!sending && reviewDelivery
      ? ' Review delivery before sending another message.' : ''
    const unavailable=!findHarness(record.harness) ?
      labelForHarness(record.harness)+' is unavailable in this workspace.' : ''
    const error=draftSaveError || operationError || connectionProblem || turn?.lastSteerError?.reason || unavailable || ((turnError || '')+uncertain).trim()
    if (turnMessage.textContent!==error) turnMessage.textContent=error
    turnMessage.hidden=!error
    const recovery=$('review-uncertain-delivery')
    recovery.parentElement.hidden=!reviewDelivery
    recovery.disabled=Boolean(connectionProblem || submission)
    const retry=state==='failed' && record.harness==='codex' && turn.modelRetry
    reviewRetry.parentElement.hidden=!retry || record.archivedAt || !binding ||
      retry.folder!==binding.folder || retry.identity!==binding.identity
    reviewRetry.disabled=Boolean(!enabled || nativeHandoff || connectionProblem || preparingSubmit || submission || queueMutation || imagePending)
    if (retryDialog.open && (reviewRetry.parentElement.hidden || retryDialog.dataset.run!==turn.runId || reviewRetry.disabled)) {
      retryDialog.close()
    }

    $('attach-image').disabled=prompt.readOnly || imagePending || !findHarness(record.harness)
    for (const remove of attachmentList.querySelectorAll('button')) remove.disabled=prompt.readOnly || imagePending
    queueBinding=binding
    const locked=queueMutation || imagePending || !enabled
    for (const button of list.querySelectorAll('.draft-decision')) {
      const otherRequest=designId(draft.textId) && !record.references.some(item=>item.answerId===button.parentElement.dataset.chatItem)
      button.disabled=locked || prompt.readOnly || activeTurn(turn) || reviewDelivery || Boolean(connectionProblem || submission || otherRequest)
    }
    reviseDesign.parentElement.hidden=!turn?.userItem?.designRequestId || !turn.accepted || retry ||
      !['failed','interrupted'].includes(state) || Boolean(record.archivedAt)
    reviseDesign.disabled=locked || prompt.readOnly || Boolean(connectionProblem || submission) ||
      Boolean(designId(draft.textId) && designId(draft.textId)!==turn?.userItem?.designRequestId)
    for (const result of list.querySelectorAll('.capture-result')) {
      const current=result.dataset.run===turn?.runId && !activeTurn(turn) && !reviewDelivery
      result.toggleAttribute('data-current',current)
      for (const button of result.querySelectorAll('button')) {
        button.disabled=locked || prompt.readOnly || Boolean(connectionProblem || submission)
      }
    }
    for (const control of queueItems.querySelectorAll('button,textarea')) control.disabled=locked
    for (const steer of queueItems.querySelectorAll('[data-queue-action="steer"]')) {
      const item=queue.find(item=>item.id===steer.closest('.queue-item').dataset.id)
      const reason=steerBlock(item?.text || '',item?.settings)
      steer.hidden=!activeTurn(turn) || !supportsSteer()
      steer.disabled=locked || Boolean(reason || connectionProblem)
      steer.title=reason || steerLabel()+' · '+steerHint()
    }
    const draftSteering=steeringDraft()
    for (const restore of queueItems.querySelectorAll('[data-queue-action="restore"]')) {
      const label=draftHasContent() ? 'Swap with draft' : 'Move to draft'
      if (restore.textContent!==label) restore.textContent=label
      restore.setAttribute('aria-label',label)
      restore.disabled=locked || draftSteering
      restore.title=draftSteering ? 'This draft is being steered.' : label
    }
    $('resume-queue').disabled=locked || nativeHandoff || reviewDelivery || Boolean(connectionProblem)
    $('clear-queue').disabled=locked || queue.every(item=>item.sending)
    const effective=(!settings.harness || settings.harness===record.harness) ? settings : {}
    agentSettings.render({effective,binding,canChooseAgent,harnessLocked:Boolean(record.started || remote),
      enabled:settingsEnabled && !connectionProblem})
  }

  function updatePrompt(selectedSkill=undefined) {
    if (record.draft!==prompt.value) draft.textId=nextTextId(prompt.value.trim() && designId(draft.textId))
    record.draft=prompt.value
    layout.size()
    saveDraft(selectedSkill,prompt.selectionStart)
    changed()
  }
  prompt.oninput=()=>updatePrompt()
  const queuedAtCapacity=()=>queue.length>=16
  const steeringDraft=()=>Boolean(turn?.pendingSteer?.draftVersion===draft.version)
  const composerQueueBlock=()=>steeringDraft() ? 'This draft is being steered.' :
    queuedAtCapacity() ? 'Queue is full (16 messages)' : ''
  const composerSteerBlock=()=>steerBlock(prompt.value,agentSettings.preferences) ||
    (steerMode()==='interrupt_and_resume' && queuedAtCapacity() ? 'Queue is full (16 messages)' : '')
  const draftReady=()=>!queueMutation && !imagePending && !preparingSubmit
    && Boolean(record.draft.trim() || images.length || draftReferences().length)
  function composeSubmission(binding,settings,id=crypto.randomUUID()) {
    const draftText=prompt.value.trim()
    const references=[...draftReferences()]
    const instruction=draftText || (references.some(isReviewItem) ? 'Review the queued items below.' : images.length ? 'Review the attached image content.' : '')
    const ids=new Map(references.map(item=>[item.number,item.id]))
    const contextItems=references.map(item=>({...item,links:Object.fromEntries(
      referenceNumbers(item.comment || '').filter(number=>ids.has(number)).map(number=>[number,ids.get(number)])
    )}))
    const distinctDocs=new Set(contextItems.map(item=>item.docId).filter(Boolean))
    const includeDoc=distinctDocs.size>1 || contextItems.some(item=>item.docPath)
    const contextTitle=contextItems.some(attachedContext) ? 'Attached context' : 'Document context'
    const context=contextItems.length ? contextTitle+' (reference numbers apply to this message)\n\n'+
      contextItems.map(item=>formatReference(item,true,includeDoc)).join('\n\n') : ''
    const value=[instruction,context].filter(Boolean).join('\n\n')
    const expectedRevision=revision
    const title=!record.started && !documentOnly ? draftText || references[0]?.label || images[0]?.name : undefined
    const designRequestId=designId(draft.textId)
    const userItem={id,kind:'user',text:value,...(title!==undefined ? {title} : {}),
      ...(designRequestId ? {designRequestId} : {}),
      ...(contextItems.length ? {displayText:instruction,references:contextItems,hasCommentIds:true} : {}),
      ...(images.length ? {images:[...images]} : {}),
      ...(images.length && !draftText && !contextItems.length ? {displayText:''} : {})}
    const skills=[]
    if (record.harness==='codex') {
      for (const {name,path,folder} of [...draft.skills].sort((a,b)=>a.start-b.start)) {
        if (folder===binding.folder && !skills.some(skill=>skill.name===name && skill.path===path)) skills.push({name,path})
      }
    }
    return {runId:id,harness:record.harness,resume:remote,
      external:record.external===true,prompt:value,userItem,binding,
      commands:commandPicker.commands,skills,expectedRevision,
      ...(Object.keys(settings).length ? {settings} : {})}
  }

  async function submit(binding,action,targetRunId,prepareContext=Promise.resolve()) {
    if (!binding || preparingSubmit || imagePending || queueMutation || submission || nativeHandoff || requiresDeliveryReview(turn) || revision===undefined) return
    const retry=action==='retry'
    if (retry) {
      if (!retryDialog.open || retryDialog.dataset.run!==turn?.runId || reviewRetry.disabled || !retryChoice.value) return
      retryDialog.close()
      action='send'
    } else if (commandPicker.openSkillShortcut(draft.skills)) return
    if (action!=='send' && (!activeTurn(turn) || turn.runId!==targetRunId)) {
      operationError='The current turn ended. Your draft is ready to send.'
      changed()
      return
    }
    if (action==='queue' && composerQueueBlock() || action==='steer' && composerSteerBlock() ||
      action==='send' && activeTurn(turn)) return
    if (!retry && !draftReady()) return
    const id=crypto.randomUUID()
    preparingSubmit=true
    if (action==='send') {
      layout.prepare()
      optimistic=retry ? {...turn.userItem,id,pending:'Preparing…'} :
        {id,kind:'user',text:prompt.value.trim(),images:[...images],pending:'Preparing…'}
      if (!optimistic.text && !images.length) optimistic.text='Review the queued items below.'
      operationError=''
      scroll.pin()
      paint()
      changed()
    }
    try {
      if (retry) await retryMessage(binding,id,prepareContext)
      else await submitDraft(binding,action,targetRunId,id,prepareContext)
    } catch (error) {
      operationError=error.staleFolder ? '' : 'Could not prepare your message. Send again to retry. '+messageFor(error)
      changed()
    } finally {
      preparingSubmit=false
      if (optimistic?.id===id && !submission?.uncertain && !(activeTurn(turn) && turn.runId===id)) {
        optimistic=null
        paint()
      }
      changed()
    }
  }
  async function retryMessage(binding,id,prepareContext) {
    // Use the failed turn's exact inputs and revision. A newer draft belongs to a separate message.
    const {runId,userItem,modelRetry}=turn
    const expectedRevision=revision, model=retryChoice.value
    agentSettings.selectModel(model)
    await prepareContext
    const {settings,error}=await agentSettings.read()
    if (error || settings.model!==model) {agentSettings.open();return}
    if (disposed || turn?.runId!==runId || revision!==expectedRevision || nativeHandoff) return
    await deliver({runId:id,harness:record.harness,resume:remote,external:record.external===true,
      prompt:userItem.text,userItem:{...userItem,id},binding,settings,expectedRevision,
      commands:commandPicker.commands,skills:modelRetry.skills},modelRetry.draft)
  }

  async function submitDraft(binding,action,targetRunId,id,prepareContext) {
    await saveDraftPromise
    if (draftSaveError || !draft.version) {
      saveDraft()
      await saveDraftPromise
      if (draftSaveError) return
    }
    const version=draft.version
    const latestDraft=await call('read_session_draft',{})
    if (draft.version!==version) return
    if (latestDraft && latestDraft.version && latestDraft.version!==draft.version) {
      applyDraft(latestDraft)
      operationError='The draft changed in another window. Review it before sending.'
      changed()
      return
    }
    const raw=prompt.value
    const draftText=raw.trim()
    const references=[...draftReferences()]
    if (nativeHandoff || (!draftText && !references.length && !images.length)) return
    await prepareContext
    const {settings,error}=await agentSettings.read()
    if (draft.version!==version) return
    if (error) {agentSettings.open();return}
    agentSettings.close()
    mentions.dismiss()
    const payload=composeSubmission(binding,settings,id)
    if (action!=='send') {
      queueMutation=true
      queueEpoch++
      operationError=''
      changed()
      try {
        if (action==='steer') {
          const reason=steerBlock(prompt.value,settings)
          if (reason) throw new Error(reason)
          applySnapshot(await call('turn_steer',{targetRunId,draftVersion:version,submission:payload}))
          await draftUpdate(await call('read_session_draft',{}),version)
        } else {
          const next=await call('queue_followup',{afterRun:targetRunId,draftVersion:version,submission:payload})
          await draftUpdate(next.draft,version)
        }
        prompt.focus({preventScroll:true})
        await refreshQueue()
      } finally {
        queueMutation=false
        queueEpoch++
        void syncDraft(false)
        changed()
      }
      return
    }
    await deliver(payload,{text:raw,textId:draft.textId,references})
  }

  async function deliver(payload,sent) {
    const id=payload.runId
    if (sent) {
      await call('save_pending_submission',{runId:id,...sent})
      localSubmissions.set(id,sent)
      commandPicker.submitted()
    }
    submission={id,references:sent?.references || []}
    if (optimistic) optimistic={...payload.userItem,pending:'Preparing…'}
    operationError=''
    renderReferences()
    trace('chat.submit',{harness:record.harness,characters:payload.prompt.length},id)
    changed()
    try {
      const snapshot=await call('turn_submit',payload)
      applySnapshot(snapshot)
    } catch (error) {
      trace('chat.start_failed',{},id)
      try {
        const latest=await poll(true)
        if (latest?.turn?.runId!==id && !latest?.chat?.items?.some(item=>item.id===id)) {
          localSubmissions.delete(id)
          call('delete_pending_submission',{runId:id}).catch(()=>{})
          operationError=error.staleFolder ? '' : messageFor(error)
        }
      } catch {
        submission.uncertain=true
        if (optimistic) optimistic.pending='Delivery unconfirmed'
        paint()
        operationError='Delivery could not be confirmed. Your draft is saved while chat reconnects.'
      }
    } finally {
      if (!submission?.uncertain) submission=null
      renderReferences()
      changed()
    }
  }

  async function stop() {
    if (!activeTurn(turn) || stopping) return
    const runId=turn.runId
    stopping=runId
    paint()
    operationError=''
    changed()
    try {
      applySnapshot(await call('turn_stop',{runId}))
    } catch (error) {
      await poll(true).catch(()=>{})
      if (turn?.runId===runId && activeTurn(turn)) operationError='Could not confirm the stop request. '+messageFor(error)
      stopping=null
    } finally {
      changed()
    }
  }

  function deliveryReview() {
    if (!requiresDeliveryReview(turn)) return null
    const runId=turn.runId
    const harness=remoteHarness || record.harness
    return {
      folder:record.folder,harness,agent:labelForHarness(harness),
      upstreamId:remote,canRead:Boolean(findHarness(harness)?.canListSessions),
      async acknowledge() {
        applySnapshot(await call('turn_acknowledge_uncertain',{runId}))
      },
    }
  }

  return {
    get busy(){return Boolean(optimistic || submission || activeTurn(turn))},
    get documentOnly(){return documentOnly},
    startDesign,
    get requestedDesign(){return Boolean(turn?.userItem?.designRequestId)},
    get hasConversationIdentity(){return Boolean(remote)},
    get nativeHandoff(){return nativeHandoff},
    get canStop(){return activeTurn(turn) && !stopping},
    get composerLocked(){return queueMutation},
    get queueBlock(){return composerQueueBlock()},
    get canQueue(){return activeTurn(turn) && !composerQueueBlock() && draftReady()},
    get canSteer(){return draftReady() && !composerSteerBlock()},
    get steerLabel(){return steerLabel()},
    get steerHint(){return steerHint()},
    get steerBlock(){return composerSteerBlock()},
    promoteOldest,
    get canSubmit(){return !queueMutation && !imagePending && revision!==undefined && !nativeHandoff && !connectionProblem && !requiresDeliveryReview(turn)},
    get sidebarState(){
      // The catalog and chat arrive independently, including for background threads.
      if (revision===undefined || revision<(record.turnRevision ?? 0)) return record.turnState
      if (activeTurn(turn) && (requests.size || subagents.attention)) return 'awaiting_input'
      if (submission && !activeTurn(turn)) return 'starting'
      return turn?.state
    },
    get parentAttention(){return [...requests.values()].some(view=>!view.request.childId)},
    subagentButton:subagents.button,
    get runId(){return activeTurn(turn) ? turn.runId : undefined},
    draftReferences,pickerReferences,visibleReferences,useReference,commentThreads,locateTurn,
    pendingFeedback,saveFeedback,addFeedbackBatch,reconcileSuggestions,commentReferences,
    revealFeedback(id){referenceChips.get(id)?.item.scrollIntoView({block:'nearest',inline:'nearest'})},
    clearReferenceProblem(reference) {
      referenceChips.get(reference.id)?.item.querySelector('.reference-problem')?.remove()
    },
    showReferenceProblem(reference,message) {
      const item=referenceChips.get(reference.id)?.item
      if (!item) return
      const problem=node('span','reference-problem',message+' Select '+tokenFor(reference.number)+' to retry or × to remove.')
      problem.setAttribute('role','status')
      if (reference.excerpt) problem.append(node('span','reference-quote','“'+reference.excerpt+'”'))
      item.querySelector('.reference-text').append(problem)
      item.scrollIntoView({block:'nearest'})
    },
    canEditFeedback(id){return !sending(id) && pendingFeedback().some(item=>item.id===id)},
    renderHighlights,
    addReference(reference,editor=prompt) {
      if (isReviewItem(reference)) {
        const feedback=saveFeedback(reference)
        prompt.focus()
        return feedback
      }
      const existing=record.references || []
      const match=existing.find(item=>!isReviewItem(item) && (reference.codeEvidenceId ? item.codeEvidenceId===reference.codeEvidenceId :
        !item.codeEvidenceId && item.docId===reference.docId && item.label===reference.label && item.excerpt===reference.excerpt))
      if (match) reference=match
      else {
        reference.number=existing.length+1
        reference.id=crypto.randomUUID()
        record.references=[...existing,reference]
      }
      renderReferences()
      referencesChanged()
      referenceList.scrollTop=referenceList.scrollHeight
      saveDraft()
      insertReference(editor,reference.number)
      return reference
    },
    setLayout:layout.setLayout,
    setDraftDocument(docId,staged) {
      if (draftDocument===docId && documentFirst===staged) return
      draftDocument=docId
      documentFirst=staged
      renderReferences()
    },
    hide(){retryDialog.close();visuals.close();scrollAnchor=scroll.capture();scroll.pause();layout.cancelGlide();subagents.close()},
    show(){restoring=false;layout.size();scroll.restore(scrollAnchor);schedulePaint()},
    submit,refreshCommands:commandPicker.refresh,stop,poll,renderState,deliveryReview,closeAgentSettings:agentSettings.close,
    flushAgentSettings:agentSettings.flush,
    acknowledgeVisibleCompletion,
    dispose() {
      disposed=true
      cancelAnimationFrame(paintFrame)
      stream.dispose()
      scroll.dispose()
      layout.dispose()
      subagents.dispose()
      for (const renderer of markdown.values()) renderer.dispose()
      agentSettings.dispose()
      commandPicker.dispose()
      disposeHighlights()
      output.dispose()
      visuals.dispose()
      syncChannel?.removeEventListener('message',draftChangedElsewhere)
      document.removeEventListener('visibilitychange',visibilityChanged)
    },
    async setDocumentHarness(harness,binding) {
      applySnapshot(await call('set_document_harness',{harness,binding,expectedRevision:revision}))
    },
    commandScopeChanged(){settings={};commandPicker.reset()},
    async restore() {
      const snapshot=await stream.start().catch(()=>null)
      await syncDraft(true)
      if (disposed || snapshot?.revision!==0 || !record.started || record.nativeChat) return
      const screen=await call('read_screen')
      const items=[]
      if (screen) {
        // Historical snapshots are terminal state. Decode them once to read-only text.
        const {decodeArchivedScreen}=await import('./archived-terminal.js')
        items.push({id:'legacy',kind:'archive',text:await decodeArchivedScreen(screen)})
      }
      items.push({id:'legacy-notice',kind:'notice',text:'This is an archived session. Your next message starts a new agent conversation.'})
      const data=JSON.stringify({remote:null,commands:[],items,harness:record.harness,title:record.title})
      applySnapshot(await call('save_chat',{data,expectedRevision:0}))
    }
  }
}
