import {animateIn,prefersReducedMotion} from './motion.js'
import {animateReviewExit,reconcileChildren} from './artifact-render.js'
import { labelForHarness } from './harness-catalog.js'
import { markdown } from './markdown.js'
import { graphIcon } from './icons.js'
import { part } from './dom.js'
import { referenceAnchor } from './references.js'
import { diagramStage, highlightKey, placeAnchoredCard, targetRect } from './artifact-selection.js'

export function isAddressedCommentReply({reply,author_kind,source}) {
  return Boolean(reply && author_kind!=='human' && source!=='chat')
}

export function mountArtifactComments(root,{
  getDocument,getHistorical,getChatThreads,isBusy,isEditing,beginEdit,endEdit,controls,
  beforeOpen,showPanel,showPeek,restoreReview,referenceTarget,locateAnchor,showChatTurn,
  openLink,callDocument,refresh,trace,scheduleReferenceHighlights,setDocumentStatus,
}) {
  const $=id=>root.querySelector('#'+id)
  const commentsButton=$('document-comments'), commentPanel=$('comment-panel')
  const commentFeedback=$('comment-status')
  const commentPeek=$('comment-peek'), peekThreads=$('comment-peek-threads'), peekStatus=$('comment-peek-status')
  const scroll=root.querySelector('.scroll'), referenceLayer=root.querySelector('.document-reference-layer')
  const list=$('comment-threads')
  const openGroup=part('section','comment-group','')
  const openHeading=part('h3','','Open')
  const empty=part('p','comment-empty','')
  const archive=part('details','comment-group','')
  const summary=part('summary','comment-resolved','Resolved')
  const resolvedCount=part('span','comment-resolved-count','')
  summary.append(resolvedCount)
  archive.append(summary)
  const panelCards=new Map(), peekCards=new Map(), drafts=new Map(), receipts=new Map()
  const encoder=new TextEncoder()
  let peekAnchor, peekReplyId, peekTarget, peekPlacement, peekExit

  function threadKey(docId,id) {
    return JSON.stringify([docId,id])
  }

  function insertReceipt(entries,receipt) {
    const index=entries.findIndex(entry=>entry.version>receipt.version || (entry.version===receipt.version &&
      entry.source==='direct' && entry.reply_id>receipt.reply_id))
    entries.splice(index<0 ? entries.length : index,0,receipt)
  }

  function sync(canImport) {
    commentsButton.hidden=!getDocument() || (!canImport && !commentThreads().length)
    const disabled=isEditing() || isBusy()
    if (commentsButton.disabled!==disabled) {
      commentsButton.disabled=disabled
      for (const button of root.querySelectorAll('.comment-status-action')) button.disabled=disabled
    }
    commentsButton.setAttribute('aria-expanded',String(!commentPanel.hidden))
    return disabled
  }

  function mergedCommentThreads(doc) {
    const byId=new Map()
    for (const thread of doc?.comments || []) {
      if (thread?.reference?.id) byId.set(thread.reference.id,{...thread,shared:true})
    }
    for (const thread of getChatThreads()) {
      const ref=thread.reference
      if (ref.docId && doc?.doc_id && ref.docId!==doc.doc_id) continue
      const existing=byId.get(ref.id)
      if (!existing) byId.set(ref.id,thread)
      else if (!existing.reply && thread.reply) byId.set(ref.id,{...existing,reply:thread.reply})
    }
    return [...byId.values()]
  }
  function commentThreads() {
    const doc=getDocument(), historical=getHistorical()
    const version=historical?.version ?? doc?.version
    const replies=new Map(), canonicalAgentReplies=new Set(), transitions=new Map()
    for (const item of doc?.addressed_comments || []) {
      if (item.reply && item.author_kind!=='human') canonicalAgentReplies.add(item.comment_id)
      if (receipts.size && item.reply_id!=null && item.source==='direct') receipts.delete(threadKey(doc.doc_id,item.reply_id))
      if (item.version>version) continue
      const entries=replies.get(item.comment_id) || []
      entries.push(item)
      replies.set(item.comment_id,entries)
    }
    for (const item of receipts.values()) {
      if (item.doc_id!==doc?.doc_id || (historical && item.version>version)) continue
      const entries=replies.get(item.comment_id) || []
      insertReceipt(entries,item)
      replies.set(item.comment_id,entries)
    }
    if (historical) {
      for (const item of doc?.comment_state_changes || []) {
        if (item.version<=version) transitions.set(item.comment_id,item)
      }
    }
    return mergedCommentThreads(doc).filter(({reference})=>{
      const base=reference.version ?? Number(/, version (\d+)/.exec(reference.label)?.[1])
      return !base || base<=version
    }).map(thread=>{
      const addresses=replies.get(thread.reference.id) || []
      const reopenedVersion=doc?.reopened_comments?.[thread.reference.id]
      const transition=transitions.get(thread.reference.id)
      const resolution=transition ? (transition.state==='resolved' ? transition : null)
        : addresses.find(item=>!item.author && !item.reply)
      const fallback=historical || canonicalAgentReplies.has(thread.reference.id) ? null : thread.reply
      return {...thread,addresses,resolution,fallback,
        answered:addresses.some(isAddressedCommentReply),
        reopened:reopenedVersion!=null && reopenedVersion<=version}
    })
  }
  function openComments(id) {
    const doc=getDocument()
    if (!doc || isBusy()) return
    beforeOpen()
    closeCommentPeek()
    showPanel()
    commentFeedback.textContent=''
    root.classList.add('reviewing-comments')
    commentPanel.hidden=false
    animateIn(commentPanel)
    renderComments(id ? true : undefined)
    scheduleReferenceHighlights()
    controls()
    const entry=panelCards.get(threadKey(doc.doc_id,id))
    if (entry?.composer && !entry.composer.form.hidden) focusComposer(entry.composer)
    else (entry?.card || $('comment-heading')).focus()
    trace('artifact.comments_opened',{version:getHistorical()?.version ?? getDocument().version})
  }
  function closeComments(focus=true) {
    if (commentPanel.hidden) return
    commentPanel.hidden=true
    root.classList.remove('reviewing-comments')
    restoreReview()
    controls()
    if (focus) commentsButton.focus({preventScroll:true})
    scheduleReferenceHighlights()
  }
  commentsButton.onclick=()=>commentPanel.hidden ? openComments() : closeComments()
  $('close-comments').onclick=()=>closeComments()
  for (const [panel,status] of [[commentPanel,commentFeedback],[commentPeek,peekStatus]]) {
    panel.addEventListener('click',event=>{
      const link=event.target.closest('a')
      if (!link) return
      event.preventDefault()
      if (/^https?:\/\//i.test(link.getAttribute('href'))) {
        openLink(link.href).catch(error=>{status.textContent=String(error)})
      }
    })
  }

  function commentContext(reference,attached) {
    const context=part('div','comment-context','')
    if (reference.excerpt) context.append(part('blockquote','',reference.excerpt))
    if (!attached) {
      const anchor=referenceAnchor(reference)
      context.append(part('span','',anchor?.members?'Diagram group members removed'
        :anchor?.diagramId?'Diagram element removed':anchor?'Original text changed':'Document comment'))
    }
    return context
  }

  function patchConversation(entry,{addresses,resolution,fallback}) {
    const signature=JSON.stringify([addresses,resolution,fallback])
    if (signature===entry.conversationSignature) return
    entry.conversationSignature=signature
    const responses=[]
    if (fallback) responses.push(['Agent reply in chat',fallback,false])
    for (const {reply,author,author_kind,version,source} of addresses) {
      if (!reply) continue
      const human=author_kind==='human'
      const authorLabel=human ? 'You' : labelForHarness(author)
      const label=source==='chat' ? 'Agent reply in chat' : authorLabel+' · Version '+version
      responses.push([label,reply,human])
    }
    entry.responses=responses.map(([label,text,human],index)=>{
      const previous=entry.responses[index]
      if (previous?.label===label && previous.text===text && previous.human===human) return previous
      const response=part('div','comment-reply'+(human?' comment-reply-human':''),'')
      const content=part('div','comment-reply-text','')
      content.innerHTML=markdown.render(text)
      response.append(part('strong','',label),content)
      return {label,text,human,node:response}
    })
    reconcileChildren(entry.conversation,entry.responses.map(item=>item.node))
    entry.resolution.hidden=!resolution
    const message=resolution ? 'Resolved in Version '+resolution.version : ''
    if (entry.resolution.textContent!==message) entry.resolution.textContent=message
  }

  function commentStatusButton({reference,resolution},previous) {
    const label=resolution?'Reopen':'Resolve'
    const button=previous || part('button','quiet comment-status-action','')
    button.type='button'
    button.disabled=isEditing() || isBusy()
    if (button.textContent!==label) {
      const icon=graphIcon(resolution?'reopen':'check')
      icon.setAttribute('aria-hidden','true')
      button.replaceChildren(icon,label)
    }
    button.onclick=()=>updateCommentStatus(reference.id,button,resolution)
    return button
  }

  function inlineCommentThreads() {
    return commentThreads().filter(thread=>!thread.resolution && (thread.shared || thread.answered || thread.reopened || thread.fallback))
  }

  function commentMarker(key) {
    return [...referenceLayer.querySelectorAll('.document-comment-marker')].find(marker=>marker.dataset.commentAnchor===key)
  }

  function closeCommentPeek(restoreFocus=false,fade=false) {
    if (!peekAnchor) return
    const marker=restoreFocus && commentMarker(highlightKey(peekAnchor))
    peekAnchor=null
    peekReplyId=peekTarget=peekPlacement=null
    peekCards.clear()
    const hide=()=>{
      commentPeek.hidden=true
      commentPeek.inert=false
      peekThreads.replaceChildren()
    }
    if (fade && !prefersReducedMotion()) {
      const exit=animateReviewExit(commentPeek)
      peekExit=exit
      commentPeek.inert=true
      const finish=()=>{
        if (peekExit!==exit) return
        hide()
        peekExit=null
        exit.cancel()
      }
      void exit.finished.then(finish,finish)
    } else hide()
    restoreReview({peek:true})
    if (marker) marker.focus({preventScroll:true})
    scheduleReferenceHighlights()
  }

  function openCommentPeek(source) {
    if (peekAnchor && highlightKey(peekAnchor)===highlightKey(source)) {
      closeCommentPeek(true)
      return
    }
    const exit=peekExit
    peekExit=null
    exit?.cancel()
    commentPeek.inert=false
    peekAnchor=source
    peekPlacement=null
    peekStatus.textContent=''
    peekThreads.scrollTop=0
    showPeek()
    commentPeek.hidden=false
    renderCommentPeek()
    positionCommentPeek()
    if (!commentPeek.hidden) animateIn(commentPeek)
    if (!commentPeek.hidden) $('comment-peek-title').focus({preventScroll:true})
    scheduleReferenceHighlights()
    trace('artifact.comment_peek_opened',{version:getHistorical()?.version ?? getDocument().version})
  }

  function renderCommentPeek() {
    if (!peekAnchor) return
    const key=highlightKey(peekAnchor)
    const threads=inlineCommentThreads().filter(({reference})=>highlightKey(referenceAnchor(reference))===key)
    if (!threads.length) {
      dismissUnavailablePeek()
      return
    }
    peekTarget=referenceTarget(peekAnchor)
    const visible=threads.map(thread=>patchCard(peekCards,thread,true,true))
    reconcileChildren(peekThreads,visible.map(entry=>entry.card))
    forgetMissing(peekCards,visible)
    $('peek-all-comments').onclick=()=>openComments(
      threads.some(thread=>thread.reference.id===peekReplyId) ? peekReplyId : threads.at(-1).reference.id)
  }
  $('close-comment-peek').onclick=()=>closeCommentPeek(true)

  function dismissUnavailablePeek() {
    const hadFocus=commentPeek.contains(document.activeElement)
    closeCommentPeek()
    if (hadFocus) commentsButton.focus({preventScroll:true})
  }

  function forgetMissing(cards,visible) {
    const keep=new Set(visible.map(entry=>entry.key))
    for (const key of cards.keys()) if (!keep.has(key)) cards.delete(key)
  }

  function patchCard(cards,thread,attached,peek=false) {
    const {reference,turnId}=thread
    const docId=getDocument().doc_id
    const key=threadKey(docId,reference.id)
    let entry=cards.get(key)
    if (!entry) {
      const card=part('div','comment-card','')
      card.dataset.commentId=reference.id
      card.tabIndex=-1
      const context=part('div','','')
      const original=part('p','comment-text','')
      original.id='comment-text-'+crypto.randomUUID()
      const conversation=part('div','','')
      const resolution=part('p','comment-resolution','')
      const actions=part('div','comment-actions','')
      card.append(context,original,conversation,resolution,actions)
      entry={key,docId,card,context,original,conversation,resolution,actions,responses:[]}
      cards.set(key,entry)
    }
    entry.thread=thread
    patchConversation(entry,thread)
    const historical=Boolean(getHistorical())
    const controlsSignature=JSON.stringify([reference,attached,thread.shared,thread.sessionId,turnId,
      thread.resolution?.version,historical])
    if (entry.controlsSignature===controlsSignature) return entry
    entry.controlsSignature=controlsSignature
    const anchor=referenceAnchor(reference)
    entry.context.replaceChildren(commentContext(reference,attached))
    if (entry.original.textContent!==reference.comment) entry.original.textContent=reference.comment
    entry.canReply=Boolean(thread.shared && docId && !thread.resolution && !historical)
    const actions=[]
    if (entry.canReply) {
      if (!entry.replyButton) {
        entry.replyButton=part('button','quiet','Reply')
        entry.replyButton.type='button'
        entry.replyButton.setAttribute('aria-describedby',entry.original.id)
        entry.replyButton.onclick=()=>toggleReply(entry,peek)
      }
      actions.push(entry.replyButton)
    }
    if (!peek) {
      if (attached) {
        entry.reveal ||= part('button','quiet','Show in document')
        entry.reveal.onclick=()=>{closeComments(false);locateAnchor(anchor)}
        actions.push(entry.reveal)
      }
      entry.origin ||= part('button','quiet','View in chat')
      entry.origin.onclick=()=>{closeComments(false);showChatTurn(turnId,thread.sessionId)}
      actions.push(entry.origin)
    }
    if (!historical) {
      entry.statusButton=commentStatusButton(thread,entry.statusButton)
      actions.push(entry.statusButton)
    }
    reconcileChildren(entry.actions,actions)
    if (entry.actions.hidden===Boolean(actions.length)) entry.actions.hidden=!actions.length
    syncComposer(entry)
    return entry
  }

  function renderComments(expandResolved=undefined) {
    if (commentPanel.hidden) return
    const threads=commentThreads()
    const open=[],resolved=[],visible=[]
    for (const thread of [...threads].reverse()) {
      const attached=Boolean(referenceTarget(referenceAnchor(thread.reference)))
      const entry=patchCard(panelCards,thread,attached)
      visible.push(entry)
      const group=thread.resolution ? resolved : open
      group.push(entry.card)
    }
    forgetMissing(panelCards,visible)
    if (expandResolved!=null) archive.open=expandResolved
    const emptyMessage=threads.length?'No open comments.':'No comments on this version.'
    if (!open.length && empty.textContent!==emptyMessage) empty.textContent=emptyMessage
    if (resolvedCount.textContent!==String(resolved.length)) resolvedCount.textContent=String(resolved.length)
    // Move cards to the destination before reconciling the source group.
    for (const [group,cards] of [[openGroup,open],[archive,resolved]]) {
      for (const card of cards) if (card.parentNode!==group) group.append(card)
    }
    reconcileChildren(openGroup,[openHeading,...open])
    reconcileChildren(archive,[summary,...resolved])
    archive.hidden=!resolved.length
    reconcileChildren(list,[open.length ? openGroup : empty,archive])
  }

  function syncComposer(entry) {
    const draft=drafts.get(entry.key)
    const expanded=Boolean(entry.canReply && draft?.expanded)
    const expandedValue=String(expanded)
    if (entry.replyButton && entry.replyButton.getAttribute('aria-expanded')!==expandedValue) {
      entry.replyButton.setAttribute('aria-expanded',expandedValue)
    }
    if (!entry.composer && expanded) createComposer(entry)
    if (!entry.composer) return
    const {form,input,submit,feedback}=entry.composer
    if (form.hidden===expanded) form.hidden=!expanded
    if (!expanded) return
    if (input.value!==draft.text) {
      input.value=draft.text
      input.setSelectionRange(...draft.selection)
    }
    if (input.readOnly!==draft.posting) input.readOnly=draft.posting
    const label=draft.posting ? 'Posting…' : draft.retry?.reply===draft.text.trim() ? 'Retry reply' : 'Post reply'
    if (submit.textContent!==label) submit.textContent=label
    const disabled=draft.posting || !draft.text.trim()
    if (submit.disabled!==disabled) submit.disabled=disabled
    if (feedback.textContent!==draft.message) feedback.textContent=draft.message
  }

  function syncDraft(key) {
    for (const cards of [panelCards,peekCards]) {
      const entry=cards.get(key)
      if (entry) syncComposer(entry)
    }
  }

  function toggleReply(entry,peek) {
    let draft=drafts.get(entry.key)
    if (!draft) {
      draft={expanded:false,text:'',selection:[0,0,'none'],message:'',posting:false,retry:null}
      drafts.set(entry.key,draft)
    }
    draft.expanded=!draft.expanded
    if (peek && draft.expanded) peekReplyId=entry.thread.reference.id
    syncDraft(entry.key)
    if (draft.expanded) focusComposer(entry.composer)
  }

  function focusComposer({form,input}) {
    input.focus({preventScroll:true})
    form.scrollIntoView({block:'nearest'})
  }

  function createComposer(entry) {
    const draft=drafts.get(entry.key)
    const form=part('form','comment-reply-form','')
    const id='comment-reply-'+crypto.randomUUID()
    form.id=id
    entry.replyButton.setAttribute('aria-controls',id)
    const label=part('label','','Reply to comment')
    label.htmlFor=id+'-text'
    const input=part('textarea','','')
    input.id=label.htmlFor
    input.rows=2
    input.setAttribute('aria-describedby',entry.original.id)
    const submit=part('button','secondary','Post reply')
    submit.type='submit'
    const feedback=part('p','comment-reply-feedback','')
    feedback.setAttribute('role','status')
    const footer=part('div','comment-reply-footer','')
    footer.append(feedback,submit)
    form.append(label,input,footer)
    entry.composer={form,input,submit,feedback}
    entry.card.append(form)
    const rememberSelection=()=>{
      if (document.activeElement===input) {
        draft.selection=[input.selectionStart,input.selectionEnd,input.selectionDirection]
      }
    }
    input.onselect=rememberSelection
    input.onblur=()=>{draft.selection=[input.selectionStart,input.selectionEnd,input.selectionDirection]}
    input.onfocus=()=>{
      if (commentPeek.contains(input)) peekReplyId=entry.thread.reference.id
      input.setSelectionRange(...draft.selection)
    }
    input.oninput=()=>{
      draft.text=input.value
      draft.message=''
      rememberSelection()
      syncDraft(entry.key)
    }
    form.onsubmit=event=>{
      event.preventDefault()
      void postReply(entry,draft)
    }
  }

  async function postReply(entry,draft) {
    const {key,docId}=entry
    const {input,submit}=entry.composer
    const commentId=entry.thread.reference.id
    const reply=draft.text.trim()
    if (!entry.canReply || draft.posting || !reply) return
    if (encoder.encode(reply).length>4000) {
      draft.message='Reply is too long. Shorten it and try again.'
      syncDraft(key)
      return
    }
    if (document.activeElement===submit) input.focus({preventScroll:true})
    const operationId=draft.retry?.reply===reply ? draft.retry.operationId : crypto.randomUUID()
    draft.retry={reply,operationId}
    draft.posting=true
    draft.message=''
    syncDraft(key)
    try {
      const receipt=await callDocument('post_comment_reply',{docId,commentId,operationId,reply})
      if (receipt?.status!=='posted') throw new Error('Could not confirm the reply. Try again.')
      receipts.set(threadKey(docId,receipt.reply_id),receipt)
      // Show the receipt immediately, keeping the composer and surrounding cards in place.
      for (const cards of [panelCards,peekCards]) {
        const current=cards.get(key)
        if (!current || getHistorical() || getDocument()?.doc_id!==docId) continue
        const addresses=[...current.thread.addresses]
        if (!addresses.some(item=>item.source==='direct' && item.reply_id===receipt.reply_id)) {
          insertReceipt(addresses,receipt)
          current.thread={...current.thread,addresses}
          patchConversation(current,current.thread)
        }
      }
      draft.text=''
      draft.selection=[0,0,'none']
      draft.retry=null
      draft.message='Reply posted.'
      void refresh().catch(()=>{})
    } catch (error) {
      draft.message=error.message || String(error)
    } finally {
      draft.posting=false
      syncDraft(key)
    }
  }
  async function updateCommentStatus(id,button,resolution) {
    if (isEditing() || getHistorical() || isBusy()) return
    const source=commentPeek.contains(button) ? peekAnchor : null
    const status=source ? peekStatus : commentFeedback
    let saved=false
    let restorePeekFocus=false
    let message, exit
    status.textContent=''
    beginEdit()
    controls()
    try {
      if (resolution) await callDocument('reopen_comment',{commentId:id,resolvedVersion:resolution.version})
      else await callDocument('resolve_comment',{commentId:id,version:getDocument().version})
      const focused=document.activeElement
      restorePeekFocus=source && peekAnchor===source && (focused===document.body || commentPeek.contains(focused))
      const card=button.closest('.comment-card')
      if (card.getClientRects().length) {
        const destination=source ? $('comment-peek-title') : $('comment-heading')
        if (restorePeekFocus || card.contains(focused) || focused===document.body) {
          destination.focus({preventScroll:true})
        }
        if (!prefersReducedMotion()) {
          exit=animateReviewExit(card)
          await exit.finished.catch(()=>{})
        }
      }
      await refresh()
      saved=true
      message=resolution ? 'Comment reopened.' : 'Comment resolved.'
      if (resolution) setDocumentStatus(message)
      trace(resolution?'artifact.comment_reopened':'artifact.comment_resolved',{version:getDocument().version})
    } catch (error) {
      message=error.message || String(error)
    } finally {
      exit?.cancel()
      endEdit()
      if (source && peekAnchor!==source) setDocumentStatus(message)
      else status.textContent=message
      controls()
      if (source) {
        if (peekAnchor===source) (saved || !button.isConnected ? $('comment-peek-title') : button).focus({preventScroll:true})
        else if (saved && !peekAnchor && restorePeekFocus) commentsButton.focus({preventScroll:true})
      } else if (!commentPanel.hidden) {
        const card=[...commentPanel.querySelectorAll('[data-comment-id]')].find(item=>item.dataset.commentId===id)
        const collapsed=card?.closest('details:not([open])')
        const focus=!saved && button.isConnected ? button : collapsed ? collapsed.querySelector('summary') : card
        focus?.focus({preventScroll:true})
      }
    }
  }

  function positionCommentPeek() {
    if (!peekAnchor) return
    const target=peekTarget
    const rect=targetRect(target)
    const panel=scroll.getBoundingClientRect()
    const stage=peekAnchor.diagramId && diagramStage(target)?.getBoundingClientRect()
    if (root.hidden || !root.isConnected || !rect?.width) {
      dismissUnavailablePeek()
      return
    }
    if (rect.bottom<panel.top-24 || rect.top>panel.bottom+24 ||
      (stage && (rect.right<stage.left-24 || rect.left>stage.right+24))) {
      if (commentPeek.contains(document.activeElement)) commentsButton.focus({preventScroll:true})
      closeCommentPeek(false,true)
      return
    }
    const marker=commentMarker(highlightKey(peekAnchor))?.getBoundingClientRect()
    peekPlacement=placeAnchoredCard(commentPeek,{left:rect.left,right:Math.max(rect.right,marker?.right ?? rect.right),
      top:rect.top,bottom:rect.bottom},panel,peekPlacement)
  }

  return {
    sync,close:closeComments,render:renderComments,threads:inlineCommentThreads,
    openThreads:()=>commentThreads().filter(thread=>!thread.resolution),
    openPeek:openCommentPeek,closePeek:closeCommentPeek,renderPeek:renderCommentPeek,positionPeek:positionCommentPeek,
    get anchor() { return peekAnchor },
    panel:commentPanel,peek:commentPeek,
  }
}
