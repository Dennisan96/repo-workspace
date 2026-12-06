import {animateIn,prefersReducedMotion} from './motion.js'
import {animateReviewExit,reconcileChildren} from './artifact-render.js'
import { labelForHarness } from './harness-catalog.js'
import { markdown } from './markdown.js'
import { graphIcon } from './icons.js'
import { part } from './dom.js'
import { referenceAnchor } from './references.js'
import { diagramStage, highlightKey, placeAnchoredCard, targetRect } from './artifact-selection.js'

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
  const panelCards=new Map(), peekCards=new Map()
  let peekAnchor, peekTarget, peekPlacement, peekExit

  function sync(canImport) {
    commentsButton.hidden=!getDocument() || (!canImport && !commentThreads().length)
    commentsButton.disabled=isEditing() || isBusy()
    commentsButton.setAttribute('aria-expanded',String(!commentPanel.hidden))
    for (const button of root.querySelectorAll('.comment-status-action')) button.disabled=commentsButton.disabled
    return commentsButton.disabled
  }

  function mergedCommentThreads(doc) {
    const byId=new Map()
    for (const thread of doc?.comments || []) {
      if (thread?.reference?.id) byId.set(thread.reference.id,thread)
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
    const replies=new Map()
    for (const item of doc?.addressed_comments || []) {
      if (item.version>version) continue
      const entries=replies.get(item.comment_id) || []
      entries.push(item)
      replies.set(item.comment_id,entries)
    }
    return mergedCommentThreads(doc).filter(({reference})=>{
      const base=reference.version ?? Number(reference.label.match(/, version (\d+)/)?.[1])
      return !base || base<=version
    }).map(thread=>{
      const addresses=replies.get(thread.reference.id) || []
      const reopenedVersion=doc?.reopened_comments?.[thread.reference.id]
      return {...thread,addresses,resolution:addresses.find(item=>!item.author),
        answered:addresses.some(item=>item.reply),reopened:reopenedVersion!=null && reopenedVersion<=version}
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
    const card=[...commentPanel.querySelectorAll('[data-comment-id]')].find(item=>item.dataset.commentId===id)
    const focus=card || $('comment-heading')
    focus.focus()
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

  function commentCard({reference,addresses,resolution,reply},attached) {
    const card=part('div','comment-card','')
    card.dataset.commentId=reference.id
    card.tabIndex=-1
    const context=part('div','comment-context','')
    if (reference.excerpt) context.append(part('blockquote','',reference.excerpt))
    if (!attached) {
      const anchor=referenceAnchor(reference)
      context.append(part('span','',anchor?.members?'Diagram group members removed'
        :anchor?.diagramId?'Diagram element removed':anchor?'Original text changed':'Document comment'))
    }
    card.append(context,part('p','comment-text',reference.comment))
    const responses=addresses.filter(entry=>entry.reply)
      .map(entry=>[(labelForHarness(entry.author))+' · Version '+entry.version,entry.reply])
    if (reply && !responses.length) responses.push(['Agent reply in chat',reply])
    for (const [label,text] of responses) {
      const response=part('div','comment-reply','')
      const content=part('div','comment-reply-text','')
      content.innerHTML=markdown.render(text)
      response.append(part('strong','',label),content)
      card.append(response)
    }
    if (resolution) card.append(part('p','comment-resolution','Resolved in Version '+resolution.version))
    return card
  }

  function commentStatusButton({reference,resolution},previous) {
    const button=previous || part('button','quiet comment-status-action',resolution?'Reopen':'Resolve')
    button.type='button'
    button.disabled=isEditing() || isBusy()
    const state=resolution?'Reopen':'Resolve'
    if (!previous || button.textContent!==state) {
      const icon=graphIcon(resolution?'reopen':'check')
      icon.setAttribute('aria-hidden','true')
      button.replaceChildren(icon,state)
    }
    button.onclick=()=>updateCommentStatus(reference.id,button,resolution)
    return button
  }

  function inlineCommentThreads() {
    return commentThreads().filter(thread=>!thread.resolution && (thread.answered || thread.reopened || thread.reply))
  }

  function commentMarker(key) {
    return [...referenceLayer.querySelectorAll('.document-comment-marker')].find(marker=>marker.dataset.commentAnchor===key)
  }

  function closeCommentPeek(restoreFocus=false,fade=false) {
    if (!peekAnchor) return
    const marker=restoreFocus && commentMarker(highlightKey(peekAnchor))
    peekAnchor=null
    peekTarget=peekPlacement=null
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
    if (!commentPeek.hidden) animateIn(commentPeek)
    if (!commentPeek.hidden) $('comment-peek-title').focus({preventScroll:true})
    scheduleReferenceHighlights()
    trace('artifact.comment_peek_opened',{version:getHistorical()?.version ?? getDocument().version})
  }

  function renderCommentPeek() {
    if (!peekAnchor) return
    const key=highlightKey(peekAnchor)
    const threads=inlineCommentThreads().filter(({reference})=>highlightKey(referenceAnchor(reference))===key)
    if (!threads.length) {closeCommentPeek();return}
    peekTarget=referenceTarget(peekAnchor)
    reconcileChildren(peekThreads,threads.map(thread=>patchCard(peekCards,thread,true,true)))
    forgetMissing(peekCards,threads)
    $('peek-all-comments').onclick=()=>openComments(threads.at(-1).reference.id)
    positionCommentPeek()
  }
  $('close-comment-peek').onclick=()=>closeCommentPeek(true)

  function forgetMissing(cards,threads) {
    const ids=new Set(threads.map(thread=>thread.reference.id))
    for (const id of cards.keys()) if (!ids.has(id)) cards.delete(id)
  }

  function patchCard(cards,thread,attached,peek=false) {
    const {reference,turnId}=thread
    const signature=JSON.stringify([attached,reference.excerpt,reference.comment,thread.addresses,thread.reply])
    let entry=cards.get(reference.id)
    if (!entry) {
      const card=part('div','comment-card','')
      card.dataset.commentId=reference.id
      card.tabIndex=-1
      entry={card,signature:null,actions:part('div','comment-actions',''),button:null,reveal:null,origin:null}
      cards.set(reference.id,entry)
    }
    const {card,actions}=entry
    if (entry.signature!==signature) {
      const content=commentCard(thread,attached)
      reconcileChildren(card,[...content.childNodes,actions])
      entry.signature=signature
    }
    const buttons=[]
    if (!peek) {
      if (attached) {
        entry.reveal ||= part('button','quiet','Show in document')
        entry.reveal.onclick=()=>{closeComments(false);locateAnchor(referenceAnchor(reference))}
        buttons.push(entry.reveal)
      }
      entry.origin ||= part('button','quiet','View in chat')
      entry.origin.onclick=()=>{closeComments(false);showChatTurn(turnId,thread.sessionId)}
      buttons.push(entry.origin)
    }
    if (!getHistorical()) {
      entry.button=commentStatusButton(thread,entry.button)
      buttons.push(entry.button)
    }
    reconcileChildren(actions,buttons)
    actions.hidden=!buttons.length
    return card
  }

  function renderComments(expandResolved=undefined) {
    if (commentPanel.hidden) return
    const threads=commentThreads()
    const open=[],resolved=[]
    for (const thread of [...threads].reverse()) {
      const attached=Boolean(referenceTarget(referenceAnchor(thread.reference)))
      const card=patchCard(panelCards,thread,attached)
      const group=thread.resolution ? resolved : open
      group.push(card)
    }
    forgetMissing(panelCards,threads)
    if (expandResolved!=null) archive.open=expandResolved
    if (!open.length) empty.textContent=threads.length?'No open comments.':'No comments on this version.'
    if (resolvedCount.textContent!==String(resolved.length)) resolvedCount.textContent=String(resolved.length)
    // Insert into the destination before removing old children from the other list.
    for (const [group,cards] of [[openGroup,open],[archive,resolved]]) {
      for (const card of cards) if (card.parentNode!==group) group.append(card)
    }
    reconcileChildren(openGroup,[openHeading,...open])
    reconcileChildren(archive,[summary,...resolved])
    archive.hidden=!resolved.length
    reconcileChildren(list,[open.length ? openGroup : empty,archive])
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
      closeCommentPeek()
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
