import { labelForHarness } from './harness-catalog.js'
import { markdown } from './markdown.js'
import { graphIcon } from './icons.js'
import { part } from './dom.js'
import { referenceAnchor } from './references.js'
import { diagramStage, highlightKey, placeAnchoredCard, targetRect } from './artifact-selection.js'

export function mountArtifactComments(root,{
  getDocument,getHistorical,getChatThreads,isBusy,isEditing,beginEdit,endEdit,controls,
  beforeOpen,showPanel,showPeek,restoreReview,referenceTarget,locateAnchor,showChatTurn,
  openLink,callDocument,refresh,trace,scheduleReferenceHighlights,
}) {
  const $=id=>root.querySelector('#'+id)
  const commentsButton=$('document-comments'), commentPanel=$('comment-panel')
  const commentFeedback=$('comment-status')
  const commentPeek=$('comment-peek'), peekThreads=$('comment-peek-threads'), peekStatus=$('comment-peek-status')
  const scroll=root.querySelector('.scroll'), referenceLayer=root.querySelector('.document-reference-layer')
  let peekAnchor, peekContents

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
    renderComments(Boolean(id))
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

  function commentStatusButton({reference,resolution}) {
    const button=part('button','quiet comment-status-action',resolution?'Reopen':'Resolve')
    button.type='button'
    button.disabled=isEditing() || isBusy()
    const icon=graphIcon(resolution?'reopen':'check')
    icon.setAttribute('aria-hidden','true')
    button.prepend(icon)
    button.onclick=()=>updateCommentStatus(reference.id,button,resolution)
    return button
  }

  function inlineCommentThreads() {
    return commentThreads().filter(thread=>!thread.resolution && (thread.answered || thread.reopened || thread.reply))
  }

  function commentMarker(key) {
    return [...referenceLayer.querySelectorAll('.document-comment-marker')].find(marker=>marker.dataset.commentAnchor===key)
  }

  function closeCommentPeek(restoreFocus=false) {
    if (!peekAnchor) return
    const marker=restoreFocus && commentMarker(highlightKey(peekAnchor))
    peekAnchor=null
    peekContents=null
    commentPeek.hidden=true
    restoreReview({peek:true})
    if (marker) marker.focus({preventScroll:true})
    scheduleReferenceHighlights()
  }

  function openCommentPeek(source) {
    if (peekAnchor && highlightKey(peekAnchor)===highlightKey(source)) {
      closeCommentPeek(true)
      return
    }
    peekAnchor=source
    peekStatus.textContent=''
    peekThreads.scrollTop=0
    showPeek()
    commentPeek.hidden=false
    renderCommentPeek()
    if (!commentPeek.hidden) $('comment-peek-title').focus({preventScroll:true})
    scheduleReferenceHighlights()
    trace('artifact.comment_peek_opened',{version:getHistorical()?.version ?? getDocument().version})
  }

  function renderCommentPeek() {
    if (!peekAnchor) return
    const key=highlightKey(peekAnchor)
    const threads=inlineCommentThreads().filter(({reference})=>highlightKey(referenceAnchor(reference))===key)
    if (!threads.length) {closeCommentPeek();return}
    const contents=JSON.stringify(threads)
    if (contents!==peekContents) {
      const offset=peekThreads.scrollTop
      peekContents=contents
      peekThreads.replaceChildren(...threads.map(thread=>{
        const card=commentCard(thread,true)
        if (!getHistorical()) {
          const actions=part('div','comment-actions','')
          actions.append(commentStatusButton(thread))
          card.append(actions)
        }
        return card
      }))
      peekThreads.scrollTop=offset
      $('peek-all-comments').onclick=()=>openComments(threads.at(-1).reference.id)
    }
    positionCommentPeek()
  }
  $('close-comment-peek').onclick=()=>closeCommentPeek(true)

  function renderComments(expandResolved=undefined) {
    if (commentPanel.hidden) return
    const threads=commentThreads()
    const list=$('comment-threads')
    const previousSummary=list.querySelector('summary')
    const focused=document.activeElement
    const focusedCard=list.contains(focused) ? focused.closest('[data-comment-id]') : null
    const restoreSummaryFocus=previousSummary && focused===previousSummary
    const focusedAction=focused?.classList.contains('comment-status-action')
    const resolvedOpen=expandResolved ?? previousSummary?.parentElement.open ?? false
    list.replaceChildren()
    for (const resolved of [false,true]) {
      const group=threads.filter(thread=>Boolean(thread.resolution)===resolved)
      if (!group.length) {
        if (!resolved) list.append(part('p','comment-empty',threads.length?'No open comments.':'No comments on this version.'))
        continue
      }
      const section=part(resolved?'details':'section','comment-group','')
      if (resolved) {
        section.open=resolvedOpen
        const summary=part('summary','comment-resolved','Resolved')
        summary.append(part('span','comment-resolved-count',String(group.length)))
        section.append(summary)
      } else section.append(part('h3','','Open'))
      for (const thread of group.reverse()) {
        const {reference,turnId}=thread
        const anchor=referenceAnchor(reference)
        const attached=Boolean(referenceTarget(anchor))
        const card=commentCard(thread,attached)
        const actions=part('div','comment-actions','')
        if (attached) {
          const reveal=part('button','quiet','Show in document')
          reveal.onclick=()=>{closeComments(false);locateAnchor(anchor)}
          actions.append(reveal)
        }
        const origin=part('button','quiet','View in chat')
        origin.onclick=()=>{closeComments(false);showChatTurn(turnId,thread.sessionId)}
        actions.append(origin)
        if (!getHistorical()) actions.append(commentStatusButton(thread))
        card.append(actions)
        section.append(card)
      }
      list.append(section)
    }
    if (restoreSummaryFocus) list.querySelector('summary')?.focus({preventScroll:true})
    if (focusedCard) {
      const card=[...list.querySelectorAll('[data-comment-id]')].find(item=>item.dataset.commentId===focusedCard.getAttribute('data-comment-id'))
      const target=card?.closest('details:not([open])')?.querySelector('summary')
        || (focusedAction ? card?.querySelector('.comment-status-action') : card) || commentsButton
      target.focus({preventScroll:true})
    }
  }
  async function updateCommentStatus(id,button,resolution) {
    if (isEditing() || getHistorical() || isBusy()) return
    const source=commentPeek.contains(button) ? peekAnchor : null
    const status=source ? peekStatus : commentFeedback
    let saved=false
    let restorePeekFocus=false
    let message
    status.textContent=''
    beginEdit()
    controls()
    try {
      if (resolution) await callDocument('reopen_comment',{commentId:id,resolvedVersion:resolution.version})
      else await callDocument('resolve_comment',{commentId:id,version:getDocument().version})
      const focused=document.activeElement
      restorePeekFocus=source && peekAnchor===source && (focused===document.body || commentPeek.contains(focused))
      await refresh()
      saved=true
      message=resolution ? 'Comment reopened.' : 'Comment resolved.'
      if (resolution) $('document-update-status').textContent=message
      trace(resolution?'artifact.comment_reopened':'artifact.comment_resolved',{version:getDocument().version})
    } catch (error) {
      message=error.message || String(error)
    } finally {
      endEdit()
      const feedback=source && peekAnchor!==source ? $('document-update-status') : status
      feedback.textContent=message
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
    const target=referenceTarget(peekAnchor)
    const rect=targetRect(target)
    const panel=scroll.getBoundingClientRect()
    const stage=peekAnchor.diagramId && diagramStage(target)?.getBoundingClientRect()
    if (root.hidden || !root.isConnected || !rect?.width || rect.bottom<=panel.top || rect.top>=panel.bottom ||
      (stage && (rect.right<=stage.left || rect.left>=stage.right))) {
      closeCommentPeek()
      return
    }
    const marker=commentMarker(highlightKey(peekAnchor))?.getBoundingClientRect()
    placeAnchoredCard(commentPeek,{left:rect.left,right:Math.max(rect.right,marker?.right ?? rect.right),
      top:rect.top,bottom:rect.bottom},panel)
  }

  return {
    sync,close:closeComments,render:renderComments,threads:inlineCommentThreads,
    openThreads:()=>commentThreads().filter(thread=>!thread.resolution),
    openPeek:openCommentPeek,closePeek:closeCommentPeek,renderPeek:renderCommentPeek,positionPeek:positionCommentPeek,
    get anchor() { return peekAnchor },
    panel:commentPanel,peek:commentPeek,
  }
}
