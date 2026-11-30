import {labelForHarness} from './harness-catalog.js'
import { diagramEditSummary, diagramElement, documentDiagram, hydrateDocumentDiagrams, inlineMarkdownText, markdown, markdownTextSelection, renderDocumentMarkdown, replaceDiagramLabel, replaceDiagramPosition, replaceDiagramStructure } from './markdown.js'
import { fitDocumentDiagrams, mountDiagramMarquee, mountDiagramNodeMove } from './diagram.js'
import { openDiagramStructureEditor } from './diagram-editor.js'
import { graphIcon } from './icons.js'
import { mountChangeQueue } from './change-queue.js'
import { mountDocumentCopy } from './document-copy.js'
import { mountReferenceHighlights, referenceAnchor, referenceLabel, referenceNumbers, renumberReferences, tokenFor } from './references.js'

export function mountArtifact(root,invoke,sessionId,attachReference,chat,changed,trace,showChatTurn,{onNewChatForDocument,onSwitchChat}={}) {
  const callDocument=(name,args={})=>invoke(name,{docId:doc?.doc_id || undefined,...args})
  const $ = id => root.querySelector('#'+id)
  const svg=$('graph')
  let repo, doc, target='body', selected=new Set(), base, refreshSequence=0
  let loaded=false
  let reviewState={previewedProposal:null,feedbackPreviews:[],fieldDrafts:{},panelState:null}
  let reviewStateDocId=null
  let historical=null, historyRequest=0, liveScrollTop=0
  const historyButton=$('document-history'), historyMenu=$('history-menu')
  let editingRequests=0, feedbackRequests=0, savingText=false, applying=false
  const toolbar=$('selection-actions'), review=$('selection-review'), reviewText=$('selection-review-text')
  const referencePicker=$('selection-reference')
  const highlightReferences=mountReferenceHighlights(reviewText,chat.draftReferences)
  const scroll=root.querySelector('.scroll')
  const referenceLayer=root.querySelector('.document-reference-layer')
  const changesButton=$('document-changes')
  const commentsButton=$('document-comments'), commentPanel=$('comment-panel')
  const commentFeedback=$('comment-status')
  const commentPeek=$('comment-peek'), peekThreads=$('comment-peek-threads'), peekStatus=$('comment-peek-status')
  let peekAnchor, peekContents
  const changeQueue=mountChangeQueue($('change-queue'),{
    invoke:callDocument,refresh,getDocument:()=>doc,onClose:()=>closeChanges(),onCommit:showCommittedVersion,changed:controls,
  })
  let referenceFrame
  let selectedDiagramParts=new Set()
  let marqueeParts=[], keyboardMove
  let anchor, reviewDraft, renderedMarkdown, renderedInteractive, renderedEnvironment, savingReview=false
  const documentCopy=mountDocumentCopy(root,callDocument,{
    getVersion:()=>historical?.version ?? doc?.version,
    drawLegacy(fields) {
      const graph=element('svg',{style:'font-family:Geist,sans-serif'})
      draw(fields,{graph,interactive:false})
      return graph
    },
  })
  const report=e=>{ $('feedback').textContent=String(e);trace('artifact.error',{error:String(e)}) }
  function saveReviewState(patch) {
    reviewState={...reviewState,...patch}
    const docId=doc?.doc_id || reviewStateDocId
    invoke('save_doc_review_state',{...(docId ? {docId} : {}),patch}).catch(()=>{})
  }
  async function loadReviewState(docId) {
    const stored=await invoke('read_doc_review_state',docId ? {docId} : {}).catch(()=>null)
    reviewStateDocId=docId || stored?.docId || null
    reviewState={
      previewedProposal:stored?.previewedProposal ?? null,
      feedbackPreviews:Array.isArray(stored?.feedbackPreviews) ? stored.feedbackPreviews : [],
      fieldDrafts:stored?.fieldDrafts && typeof stored.fieldDrafts==='object' ? {...stored.fieldDrafts} : {},
      panelState:stored?.panelState ?? null,
    }
  }
  function getFieldDraft(key=target) { return reviewState.fieldDrafts?.[key] || null }
  function setFieldDraft(key,value) {
    const fieldDrafts={...(reviewState.fieldDrafts || {}),[key]:value}
    saveReviewState({fieldDrafts})
  }
  function clearFieldDraft(key) {
    if (!reviewState.fieldDrafts || !(key in reviewState.fieldDrafts)) return
    const fieldDrafts={...reviewState.fieldDrafts}
    delete fieldDrafts[key]
    saveReviewState({fieldDrafts})
  }
  function controls() {
    $('suggest').disabled=savingText || !!historical
    $('apply').disabled=applying || editingRequests>0 || !selected.size || !!historical
    historyButton.disabled=editingRequests>0 || changeQueue.busy
    documentCopy.button.hidden=!(historical || doc?.version>1 || doc?.fields.repo_markdown)
    documentCopy.button.disabled=changeQueue.busy
    changesButton.hidden=!!historical || (!doc?.pending.length && !changeQueue.open)
    changesButton.disabled=editingRequests>0 || changeQueue.busy
    changesButton.setAttribute('aria-expanded',String(changeQueue.open))
    commentsButton.hidden=!doc || !commentThreads().length
    commentsButton.disabled=editingRequests>0 || changeQueue.busy
    commentsButton.setAttribute('aria-expanded',String(!commentPanel.hidden))
    for (const button of root.querySelectorAll('.comment-status-action')) button.disabled=commentsButton.disabled
    const previewed=Number(reviewState.previewedProposal || 0)
    $('apply-preview').hidden=!!historical || changeQueue.open || selected.size!==1 || !selected.has(previewed)
    $('apply-preview').disabled=$('apply').disabled
    const inChanges=reviewPreviewsInChanges()
    const move=activeMovePreview()
    const reviewMove=move && doc.pending.length>1
    $('apply').lastChild.textContent=inChanges?'Review selected':'Apply selected'
    $('apply-preview').textContent=reviewMove?'Review move':inChanges?'Review update':'Apply update'
    $('apply-preview').title=reviewMove?'Review the move and other suggestions'
      : inChanges?'Review the selected update':doc?'Apply as version '+(doc.version+1):''
    const moving=keyboardMove || move
    $('diagram-move-preview').hidden=!moving || !!historical || changeQueue.open || !commentPanel.hidden
    const status=keyboardMove ? 'Use arrow keys to move '+keyboardMove.label+'. Enter previews the move. Escape cancels.'
      : move ? 'Previewing move for '+move.label+'.' : ''
    if ($('diagram-move-status').textContent!==status) $('diagram-move-status').textContent=status
    $('diagram-move-undo').hidden=!move || !!keyboardMove
    $('diagram-move-undo').disabled=editingRequests>0
    changed()
  }
  const movePreviews=new WeakMap()
  function activeMovePreview() {
    const id=reviewState.previewedProposal
    const proposal=doc?.pending.find(item=>item.id===id && item.author==='You')
    if (!proposal || !displayedPreviews().has(id)) return null
    if (!movePreviews.has(proposal)) {
      const body=item=>item?.edits.find(edit=>edit.target==='body')?.value
      const parent=doc.pending.find(item=>item.id===proposal.draft_parent)
      const before=proposal.draft_parent ? body(parent) : doc.fields.body
      const after=body(proposal)
      const change=before && after && diagramEditSummary(before,after,bodyChange(before,after),proposal.base===doc.version)
      movePreviews.set(proposal,change?.position ? {...change,id,parent:parent?.id,proposal} : null)
    }
    return movePreviews.get(proposal)
  }
  function rememberFeedbackPreviews() {
    const feedbackPreviews=[...selected].filter(id=>
      chat.pendingFeedback().some(item=>item.suggestion?.id===id))
    saveReviewState({feedbackPreviews})
  }
  function hasAgentChanges() {
    return doc?.pending.some(item=>item.id!==doc.initial_proposal_id &&
      (item.author && item.author!=='You')) || false
  }
  function bodyChange(before,after) {
    const previous=before.split('\n'), next=after.split('\n')
    let start=0
    while (start<next.length && previous[start]===next[start]) start++
    let oldEnd=previous.length, newEnd=next.length
    while (oldEnd>start && newEnd>start && previous[oldEnd-1]===next[newEnd-1]) {oldEnd--;newEnd--}
    return {start,before:previous.slice(start,oldEnd).join('\n'),after:next.slice(start,newEnd).join('\n')}
  }
  function openChanges({proposals}={}) {
    if (editingRequests || drag || !doc) return
    cancelMarquee()
    nodeMove.cancel()
    closeCommentPeek()
    closeComments(false)
    closeHistoryMenu()
    if (historical) showVersion(null)
    hideToolbar()
    review.hidden=true
    root.classList.add('reviewing-changes')
    changeQueue.show(proposals)
    controls()
    trace('artifact.changes_opened',{version:doc.version})
  }
  function closeChanges(focusTarget) {
    changeQueue.hide()
    root.classList.remove('reviewing-changes')
    review.hidden=!!historical || !reviewDraft
    controls()
    const focus=focusTarget || (changesButton.hidden ? historyButton : changesButton)
    focus.focus({preventScroll:true})
    scheduleReferenceHighlights()
  }
  async function showCommittedVersion(version) {
    const hadPreview=selected.size>0
    selected.clear()
    saveReviewState({previewedProposal:null,feedbackPreviews:[]})
    await refresh()
    if (hadPreview) render()
    $('document-update-status').textContent='Version '+version+(doc?.fields.repo_markdown ? ' committed locally.' : ' saved.')
    if (changeQueue.open) closeChanges($('doc-title'))
    trace('artifact.changes_commit_view',{version})
  }
  changesButton.onclick=()=>changeQueue.open ? closeChanges() : openChanges()
  function mergedCommentThreads() {
    const byId=new Map()
    for (const thread of doc?.comments || []) {
      if (thread?.reference?.id) byId.set(thread.reference.id,thread)
    }
    for (const thread of chat.commentThreads()) {
      const ref=thread.reference
      if (ref.docId && doc?.doc_id && ref.docId!==doc.doc_id) continue
      const existing=byId.get(ref.id)
      if (!existing) byId.set(ref.id,thread)
      else if (!existing.reply && thread.reply) byId.set(ref.id,{...existing,reply:thread.reply})
    }
    return [...byId.values()]
  }
  function commentThreads() {
    const version=historical?.version ?? doc?.version
    const replies=new Map()
    for (const item of doc?.addressed_comments || []) {
      if (item.version>version) continue
      const entries=replies.get(item.comment_id) || []
      entries.push(item)
      replies.set(item.comment_id,entries)
    }
    return mergedCommentThreads().filter(({reference})=>{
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
    if (!doc || changeQueue.busy) return
    cancelMarquee()
    nodeMove.cancel()
    closeCommentPeek()
    if (changeQueue.open) closeChanges()
    closeHistoryMenu()
    hideToolbar()
    review.hidden=true
    commentFeedback.textContent=''
    root.classList.add('reviewing-comments')
    commentPanel.hidden=false
    renderComments(Boolean(id))
    controls()
    const card=[...commentPanel.querySelectorAll('[data-comment-id]')].find(item=>item.dataset.commentId===id)
    const focus=card || $('comment-heading')
    focus.focus()
    trace('artifact.comments_opened',{version:historical?.version ?? doc.version})
  }
  function closeComments(focus=true) {
    if (commentPanel.hidden) return
    commentPanel.hidden=true
    root.classList.remove('reviewing-comments')
    review.hidden=!!historical || !reviewDraft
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
        invoke('open_link',{url:link.href}).catch(error=>{status.textContent=String(error)})
      }
    })
  }

  function commentCard({reference,addresses,resolution,reopened,reply},attached) {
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
    if ((resolution || reopened) && reply && !responses.length) responses.push(['Agent reply in chat',reply])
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
    button.disabled=editingRequests>0 || changeQueue.busy
    const icon=graphIcon(resolution?'reopen':'check')
    icon.setAttribute('aria-hidden','true')
    button.prepend(icon)
    button.onclick=()=>updateCommentStatus(reference.id,button,resolution)
    return button
  }

  function inlineCommentThreads() {
    return commentThreads().filter(thread=>!thread.resolution && (thread.answered || thread.reopened))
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
    review.hidden=!!historical || !reviewDraft || !commentPanel.hidden || changeQueue.open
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
    hideToolbar()
    review.hidden=true
    commentPeek.hidden=false
    renderCommentPeek()
    if (!commentPeek.hidden) $('comment-peek-title').focus({preventScroll:true})
    scheduleReferenceHighlights()
    trace('artifact.comment_peek_opened',{version:historical?.version ?? doc.version})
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
        if (!historical) {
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

  function renderComments(expandResolved) {
    if (commentPanel.hidden) return
    const threads=commentThreads()
    const list=$('comment-threads')
    const previousSummary=list.querySelector('summary')
    const restoreSummaryFocus=previousSummary && document.activeElement===previousSummary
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
        if (!historical) actions.append(commentStatusButton(thread))
        card.append(actions)
        section.append(card)
      }
      list.append(section)
    }
    if (restoreSummaryFocus) list.querySelector('summary')?.focus({preventScroll:true})
  }
  async function updateCommentStatus(id,button,resolution) {
    if (editingRequests || historical || changeQueue.busy) return
    const source=commentPeek.contains(button) ? peekAnchor : null
    const status=source ? peekStatus : commentFeedback
    let saved=false
    let restorePeekFocus=false
    let message
    status.textContent=''
    editingRequests++
    controls()
    try {
      if (resolution) await callDocument('reopen_comment',{commentId:id,resolvedVersion:resolution.version})
      else await callDocument('resolve_comment',{commentId:id,version:doc.version})
      const focused=document.activeElement
      restorePeekFocus=source && peekAnchor===source && (focused===document.body || commentPeek.contains(focused))
      await refresh()
      saved=true
      message=resolution ? 'Comment reopened.' : 'Comment resolved.'
      if (resolution) $('document-update-status').textContent=message
      trace(resolution?'artifact.comment_reopened':'artifact.comment_resolved',{version:doc.version})
    } catch (error) {
      message=error.message || String(error)
    } finally {
      editingRequests--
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
  function closeHistoryMenu() {
    historyRequest++
    historyMenu.hidden=true
    historyButton.setAttribute('aria-expanded','false')
  }
  async function openHistoryMenu() {
    if (!doc || historyButton.disabled) return
    closeCommentPeek()
    const request=++historyRequest
    historyMenu.hidden=false
    historyButton.setAttribute('aria-expanded','true')
    $('history-versions').replaceChildren()
    $('history-feedback').textContent='Loading versions…'
    try {
      const versions=await callDocument('list_versions')
      if (request!==historyRequest) return
      $('history-feedback').textContent=versions.length ? '' : 'Applied versions appear here.'
      for (const [index,version] of versions.entries()) {
        const item=document.createElement('li')
        const button=part('button','history-version','')
        button.type='button'
        const current=version===(historical?.version ?? doc.version)
        if (current) button.setAttribute('aria-current','true')
        button.append(part('span','', 'Version '+version))
        const status=index===0 ? 'Latest' : current ? 'Viewing' : ''
        if (status) button.append(part('span','history-version-status',status))
        button.onclick=index===0 ? returnToLatest : ()=>readPastVersion(version)
        item.append(button)
        $('history-versions').append(item)
      }
      if (document.activeElement===historyButton || document.activeElement===document.body) {
        $('history-versions').querySelector('[aria-current]')?.focus()
      }
      trace('artifact.history_opened',{versions:versions.length})
    } catch(e) {
      if (request===historyRequest) $('history-feedback').textContent='Could not load version history. '+(e.message || String(e))
    }
  }
  async function readPastVersion(version) {
    if (editingRequests || drag) return
    const request=++historyRequest
    $('history-feedback').textContent='Loading version '+version+'…'
    try {
      const snapshot=await callDocument('read_version',{version})
      if (request!==historyRequest) return
      if (editingRequests || drag) {
        $('history-feedback').textContent='Finish editing before opening a version.'
        return
      }
      closeHistoryMenu()
      showVersion(snapshot)
      $('artifact-title').focus({preventScroll:true})
      trace('artifact.history_version',{version})
    } catch(e) {
      if (request===historyRequest) $('history-feedback').textContent='Could not open version '+version+'. '+(e.message || String(e))
    }
  }
  function showVersion(snapshot) {
    if (changeQueue.open) closeChanges()
    closeCommentPeek()
    closeComments(false)
    if (!historical && snapshot) liveScrollTop=scroll.scrollTop
    historical=snapshot
    root.classList.toggle('viewing-history',!!historical)
    $('history-banner').hidden=!historical
    $('history-status').textContent=historical ? 'Viewing version '+historical.version+' · Read-only' : ''
    $('review').hidden=$('document-update-status').hidden=!!historical
    review.hidden=!!historical || !reviewDraft
    hideToolbar()
    if (doc) render()
    scroll.scrollTop=historical ? 0 : liveScrollTop
  }
  historyButton.onclick=()=>historyMenu.hidden ? openHistoryMenu() : closeHistoryMenu()
  function returnToLatest() {
    closeHistoryMenu()
    if (changeQueue.open) closeChanges()
    if (historical) showVersion(null)
    historyButton.focus({preventScroll:true})
    trace('artifact.history_latest',{version:doc?.version})
  }
  $('history-latest').onclick=returnToLatest
  root.addEventListener('pointerdown',event=>{
    if (!historyMenu.hidden && !event.target.closest('.history-control')) closeHistoryMenu()
  })
  function reviewPreviewsInChanges() {
    return doc?.artifact_id==='document' && (selected.size>1 ||
      doc.pending.some(proposal=>selected.has(proposal.id) && proposal.base!==doc.version))
  }
  function displayedPreviews() {
    if (!reviewPreviewsInChanges()) return selected
    const initial=draftProposalId()
    return new Set(initial?[initial]:[])
  }
  function previewValue(key) {
    let value = doc.fields[key]
    const previews=displayedPreviews()
    for (const proposal of doc.pending) {
      if (!previews.has(proposal.id)) continue
      for (const edit of proposal.edits) {
        if (edit.target === key) value = edit.value
      }
    }
    return value
  }
  function selectField(key) {
    if(target!==key)trace('artifact.selection',{target:key,version:doc.version})
    target = key
    const general=doc.artifact_id==='document'
    const draft = getFieldDraft(key)
    base = draft?.base ?? doc.version
    $('selection-kind').textContent = general ? 'Document' : key === 'body' ? 'Paragraph' : key.endsWith('_path') ? 'Edge label' : 'Node label'
    $('label').textContent = general ? (key==='title'?'Title':'Body') : key === 'body' ? 'Overview' : doc.fields[key]
    $('value').rows = key === 'body' ? (general?4:2) : 1
    $('value').value = draft?.text ?? previewValue(key)
    for (const button of svg.querySelectorAll('[data-target]')) {
      button.setAttribute('aria-pressed',String(button.dataset.target === key))
    }
  }
  $('value').oninput = () => setFieldDraft(target,{base,text:$('value').value})
  async function refresh(forceSwitch=false) {
    const seq = ++refreshSequence
    if (!loaded && reviewStateDocId===null) await loadReviewState(null)
    if (seq !== refreshSequence) return
    const hasLocalDraft=Object.keys(reviewState.fieldDrafts || {}).length > 0
    const result = await invoke('snapshot',{hasLocalDraft})
    if (seq !== refreshSequence) return
    const switchedDoc=Boolean(result?.doc_id && doc?.doc_id && result.doc_id!==doc.doc_id)
    if (result?.doc_id && (switchedDoc || forceSwitch || reviewStateDocId!==result.doc_id)) {
      await loadReviewState(result.doc_id)
      if (seq !== refreshSequence) return
    }
    const unchanged=!forceSwitch && !switchedDoc && loaded && JSON.stringify(result)===JSON.stringify(doc)
    const firstSnapshot=!doc || switchedDoc || forceSwitch
    if (!unchanged) doc=result
    chat.reconcileSuggestions(new Set(doc?.pending.map(item=>item.id)),reviewDraft?.mode==='comment'?reviewText.value:'',doc?.doc_id || null)
    if (unchanged) return
    loaded=true
    if (switchedDoc) {
      nodeMove.cancel()
      documentCopy.close()
      selected.clear()
      target='body'
      renderedMarkdown=undefined
      changeQueue.reset()
      closeComments(false)
      closeCommentPeek()
      root.classList.remove('reviewing-changes')
      closeHistoryMenu()
      liveScrollTop=0
      showVersion(null)
      closeReview()
      hideToolbar()
      $('feedback').textContent=''
      $('document-update-status').textContent=''
    }
    trace('artifact.snapshot',{artifact:result?.artifact_id || null,docId:result?.doc_id || null,version:result?.version,pending:result?.pending.map(p=>p.id)})
    if (!doc) { selected.clear(); closeHistoryMenu(); hideToolbar(); closeReview(); changed(); return }
    selected = new Set([...selected].filter(id => doc.pending.some(p => p.id === id)))
    if (firstSnapshot) {
      const previewed=Number(reviewState.previewedProposal || 0)
      if (doc.pending.some(item=>item.id===previewed)) selected.add(previewed)
      else if (doc.initial_proposal_id) selected.add(doc.initial_proposal_id)
      for (const id of reviewState.feedbackPreviews || []) {
        if (doc.pending.some(item=>item.id===id && item.author==='You')) selected.add(id)
      }
    }
    if (!selected.size && doc.initial_proposal_id) selected.add(doc.initial_proposal_id)
    if (firstSnapshot || !getFieldDraft(target)) selectField(target)
    render()
    changeQueue.sync()
  }
  function draftProposalId() {
    if (doc.artifact_id!=='document' || !doc.initial_proposal_id) return null
    return doc.pending.findLast(item=>selected.has(item.id) && item.edits.some(edit=>edit.target==='body')
      && item.edits.some(edit=>edit.target==='title'))?.id || doc.initial_proposal_id
  }
  async function stage(key, value, version, options={}) {
    if (!repo) throw new Error('Finish opening the repository before saving.')
    if (historical) throw new Error('Return to the latest version before editing.')
    const {initial, previous, feedbackId, makeReference, previewEdit, operation=crypto.randomUUID()}=options
    editingRequests++
    if (!previewEdit) feedbackRequests++
    controls()
    try {
      const edits=previous ? previous.edits.map(edit=>edit.target===key ? {target:key,value} : edit)
        : [{target:key,value}]
      const result = await callDocument('suggest', {base:version,op:operation,edits,...(previous?{replaces:previous.id}:initial?{draft:initial}:{})})
      if (previous) selected.delete(previous.id)
      else for (const pending of doc.pending) {
        if (initial || (pending.edits.length === 1 && pending.edits[0].target === key)) selected.delete(pending.id)
      }
      selected.add(result.proposal_id)
      const proposal={id:result.proposal_id,base:version,edits}
      if (previewEdit) saveReviewState({previewedProposal:proposal.id})
      else chat.saveFeedback(makeReference ? makeReference(proposal) : suggestionReference(proposal),feedbackId)
      rememberFeedbackPreviews()
      try { await refresh() } catch(error) { report(error);return }
      $('feedback').textContent = 'Suggestion ready for review.'
    } finally {
      editingRequests--
      if (!previewEdit) feedbackRequests--
      controls()
    }
  }
  async function saveField(key,value,version,options={}) {
    const submittedDraft=JSON.stringify(getFieldDraft(key))
    const context=reference({key})
    const makeReference=options.makeReference || (proposal=>suggestionReference(proposal,'',undefined,context.anchor,{key,mode:'field'}))
    await stage(key,value,version,{...options,makeReference})
    if (JSON.stringify(getFieldDraft(key))===submittedDraft) {
      clearFieldDraft(key)
      if (target===key) selectField(key)
    }
  }
  $('suggest').onclick = async () => {
    if (savingText) return
    savingText = true
    try {
      await saveField(target,$('value').value,base,{initial:draftProposalId()})
    } catch(e) { report(e) }
    finally { savingText = false; controls() }
  }
  function reference({key,quote,visual,range,element,diagram}) {
    let location=visual ? 'image '+visual.index : key
    let anchor={key,artifact:doc.artifact_id}
    if (diagram) {
      const {diagramId,elementKind,elementId,label,members}=diagram
      location=diagramLocation(diagram)
      anchor={...anchor,diagramId,...(members?{members}:{elementKind,elementId,text:label})}
    } else if (visual) {
      anchor={...anchor,image:visual.index,text:visual.alt}
    } else if (quote && element) {
      const source=key==='body' ? $('body') : $('artifact-title')
      const prefix=document.createRange()
      prefix.selectNodeContents(source)
      if (range) prefix.setEnd(range.startContainer,range.startOffset)
      else if (element!==source) prefix.setEndBefore(element)
      else prefix.collapse(true)
      const start=prefix.toString().length
      if (key==='body') location+=' at rendered text offset '+start
      anchor={...anchor,start,text:range?.toString() || element.textContent}
    } else if (doc.artifact_id!=='document' || key==='title') {
      anchor.text=previewValue(key)
    } else {
      anchor=null
    }
    const kind=doc.artifact_id==='document' ? 'Document' : 'Event delivery diagram'
    const draft=draftProposalId()
    const previews=displayedPreviews()
    const preview=draft ? ', preview proposal '+draft : previews.size ? ', previewing suggestions '+[...previews].join(', ') : ''
    const excerpt=diagram?.label || (visual ? visual.alt : quote || (key==='body' ? '' : previewValue(key)))
    return {label:kind+' ('+location+', version '+doc.version+preview+')',excerpt,anchor,version:doc.version,
      ...(doc.doc_id ? {docId:doc.doc_id} : {}),
      ...(doc.file_path ? {docPath:doc.file_path} : {}),
      ...(doc.fields?.title ? {docTitle:doc.fields.title} : {}),
      ...(draft?{baseProposalId:draft}:{})}
  }
  function suggestionReference(proposal,excerpt='',replacement,sourceAnchor,editable) {
    const kind=doc?.artifact_id==='document' ? 'Document' : 'Event delivery diagram'
    const names={body:kind==='Document'?'Document body':'Overview',title:'Title',
      router:'Router',email:'Email worker',webhook:'Webhook worker',email_path:'Email path',webhook_path:'Webhook path'}
    const diagram=sourceAnchor?.diagramId ? sourceAnchor : null
    const detail=diagram && replacement!==undefined
      ? 'Change the '+diagram.elementKind+' label to '+JSON.stringify(replacement)+'.'
      : replacement!==undefined
      ? (replacement ? 'Replace the quoted text with '+JSON.stringify(replacement) : 'Delete the quoted text.')
      : proposal.edits.map(({target,value})=>{
        const text=typeof value==='string' ? value : JSON.stringify(value)
        return text.length<=600 ? target+' → '+text : target+' → '+text.slice(0,600)+'… (read the pending suggestion for the full edit)'
      }).join('\n')
    const key=proposal.edits.find(edit=>edit.target!=='title')?.target.replace(/_pos$/,'') || 'title'
    const anchor=sourceAnchor || (key==='body' ? null : {key,artifact:doc?.artifact_id})
    const fields=proposal.edits.map(({target})=>{
      const field=target.replace(/_pos$/,'')
      return (names[field] || field)+(target.endsWith('_pos')?' position':'')
    })
    return {
      label:kind+' ('+(diagram ? diagramLocation(diagram)+', ' : '')+'suggestion '+proposal.id+', base version '+proposal.base+')',
      excerpt,
      anchor,
      ...(doc?.doc_id ? {docId:doc.doc_id} : {}),
      ...(doc?.file_path ? {docPath:doc.file_path} : {}),
      ...(doc?.fields?.title ? {docTitle:doc.fields.title} : {}),
      suggestion:{id:proposal.id,label:'Suggestion '+proposal.id+' · '+(diagram
        ? (diagram.elementKind==='node'?'Node':'Edge')+' label' : fields.join(', ')),detail,
        ...(editable?{editable}:{})},
    }
  }
  function diagramLocation({diagramId,elementKind,elementId,endpoints,members}) {
    return 'diagram '+diagramId+', '+(members ? 'group of '+members.length+' components'
      : elementKind+' '+elementId+(endpoints ? ' ('+endpoints+')' : ''))
  }
  function diagramMember(element,diagram) {
    const {diagramKind:kind,diagramElement:id}=element.dataset
    const definition=diagramElement(diagram,kind,id)
    return {kind,id,label:definition?.label || element.dataset.diagramLabel,
      ...(kind==='edge' && definition?{from:definition.from,to:definition.to}:{})}
  }
  function diagramSelection(target) {
    const element=target?.closest('[data-diagram-element]')
    const figure=element?.closest('.workspace-diagram[data-diagram-id]')
    if (!figure) return null
    const diagramId=figure.dataset.diagramId
    const diagram=documentDiagram(previewValue('body'),diagramId)?.diagram
    const {kind:elementKind,id:elementId,label:value,from,to}=diagramMember(element,diagram)
    const endpoints=from && to ? from+' → '+to : undefined
    const label=value || endpoints || element.dataset.diagramLabel
    return {element,key:'body',quote:label,diagram:{diagramId,elementKind,elementId,label,value,endpoints}}
  }
  function canMoveNode() {
    return !historical && !root.hidden && !editingRequests && review.hidden &&
      !changeQueue.open && commentPanel.hidden
  }
  const nodeMove=mountDiagramNodeMove($('body'),{
    prepare(node) {
      if (!canMoveNode()) return null
      const {diagram}=diagramSelection(node)
      const initial=draftProposalId()
      const currentMove=activeMovePreview()
      const sameNode=currentMove?.diagramId===diagram.diagramId && currentMove.elementId===diagram.elementId
      const previous=!initial && sameNode ? currentMove.proposal : null
      const source=initial ? previewValue('body') : previous?.edits.find(edit=>edit.target==='body')?.value ?? doc.fields.body
      if (!diagramElement(documentDiagram(source,diagram.diagramId)?.diagram,'node',diagram.elementId)) return null
      return {diagram,initial,previous,source,version:doc.version}
    },
    started({diagram},keyboard,node) {
      cancelMarquee()
      closeCommentPeek()
      hideToolbar()
      if (keyboard) {
        keyboardMove=diagram
        controls()
        scrollDiagramTargetIntoView(node)
      }
    },
    preview(node,keyboard) {
      if (keyboard) scrollDiagramTargetIntoView(node)
      scheduleReferenceHighlights()
    },
    ended() {
      if (keyboardMove) {
        keyboardMove=null
        controls()
      }
      scheduleReferenceHighlights()
    },
    async commit({diagram,initial,previous,source,version},position) {
      $('document-update-status').textContent=''
      const previousStage=diagramStage(referenceTarget({artifact:'document',key:'body',...diagram}))
      const scrollLeft=previousStage?.scrollLeft || 0, scrollTop=scroll.scrollTop
      try {
        const value=replaceDiagramPosition(source,diagram,position)
        if (value===source) return
        await stage('body',value,version,{initial,previous,previewEdit:true})
        const node=referenceTarget({artifact:'document',key:'body',...diagram})
        if (node) {
          diagramStage(node).scrollLeft=scrollLeft
          scroll.scrollTop=scrollTop
          node.focus({preventScroll:true})
          scrollDiagramTargetIntoView(node)
        }
      } catch(error) {
        $('document-update-status').textContent=error.message || String(error)
      }
    },
  })
  $('diagram-move-undo').onclick=async()=>{
    const move=activeMovePreview()
    if (!move || editingRequests) return
    editingRequests++
    controls()
    try {
      await callDocument('dismiss',{id:move.id})
      selected.delete(move.id)
      if (move.parent) selected.add(move.parent)
      saveReviewState({previewedProposal:move.parent ?? null})
      await refresh()
      $('document-update-status').textContent='Move undone.'
      referenceTarget({artifact:'document',key:'body',...move})?.focus({preventScroll:true})
    } catch(error) {
      $('document-update-status').textContent=error.message || String(error)
    } finally {
      editingRequests--
      controls()
    }
  }
  $('selection-move').onclick=()=>{
    if (anchor) nodeMove.start(anchor.element)
  }
  const cancelMarquee=mountDiagramMarquee($('body'),{
    allowed:()=>!nodeMove.active && !historical && !root.hidden && review.hidden && !changeQueue.open && commentPanel.hidden,
    preview(parts) {
      if (parts && anchor) hideToolbar()
      marqueeParts=parts || []
      syncDiagramSelection()
    },
    commit(parts,area) {
      selectField('body')
      if (parts.length===1) {
        openToolbar(diagramSelection(parts[0]))
      } else {
        const element=parts[0].closest('.workspace-diagram')
        const diagramId=element.dataset.diagramId
        const diagram=documentDiagram(previewValue('body'),diagramId)?.diagram
        const members=parts.map(part=>{
          const member=diagramMember(part,diagram)
          return {...member,label:member.label.trim()?member.label:member.id}
        })
        const labels=members.slice(0,3).map(member=>member.label).join(', ')
        const quote=members.length+' diagram components · '+labels+(members.length>3?' and '+(members.length-3)+' more':'')
        const item={element,parts,area,key:'body',quote,diagram:{diagramId,members,label:quote}}
        openToolbar({...item,context:reference(item)})
      }
      if (!toolbar.hidden) $('selection-comment').focus({preventScroll:true})
    },
  })
  function highlightKey(anchor) {
    if (!anchor?.diagramId) return JSON.stringify(anchor)
    const {diagramId,members,elementKind,elementId}=anchor
    return JSON.stringify(members ? [diagramId,members.map(({kind,id})=>kind+':'+id).sort()]
      : [diagramId,elementKind,elementId])
  }
  const diagramFocusRect=element=>element.matches('[data-diagram-element]')
    ? element.querySelector('[data-diagram-anchor]') || element : element
  const diagramStage=target=>(Array.isArray(target)?target[0]:target)?.closest('.workspace-diagram-stage')
  function syncDiagramSelection() {
    const parts=new Set(marqueeParts)
    function add(target) {
      if (Array.isArray(target)) for (const part of target) parts.add(part)
      else if (target) parts.add(target)
    }
    if (anchor?.diagram && anchor.element.isConnected) add(anchor.parts || anchor.element)
    const draftAnchor=reviewDraft?.context.anchor
    if (!review.hidden && !changeQueue.open && commentPanel.hidden && draftAnchor?.diagramId) {
      add(referenceTarget(draftAnchor))
    }
    if (!historical && peekAnchor?.diagramId) add(referenceTarget(peekAnchor))
    for (const part of selectedDiagramParts) {
      if (!parts.has(part)) part.setAttribute('aria-pressed','false')
    }
    for (const part of parts) {
      if (!selectedDiagramParts.has(part)) part.setAttribute('aria-pressed','true')
    }
    selectedDiagramParts=parts
  }
  $('point').onclick = () => attachReference(reference({key:target}))
  function hideToolbar() {
    anchor=null
    toolbar.hidden=true
    syncDiagramSelection()
  }
  function positionToolbar() {
    if (historical || !anchor || root.hidden) return
    if (!anchor.element.isConnected) {hideToolbar();return}
    const rect=anchorRect(anchor)
    const panel=root.getBoundingClientRect(), visible=scroll.getBoundingClientRect()
    toolbar.hidden=!rect || rect.bottom<visible.top || rect.top>visible.bottom
    if (toolbar.hidden) return
    const left=Math.max(panel.left+8,Math.min(rect.left,panel.right-toolbar.offsetWidth-8))
    const above=rect.top-toolbar.offsetHeight-6
    toolbar.style.left=left+'px'
    toolbar.style.top=(above>=visible.top ? above : Math.min(rect.bottom+6,visible.bottom-toolbar.offsetHeight))+'px'
  }
  function targetRect(target) {
    if (Array.isArray(target)) {
      const boxes=targetRects(target)
      if (!boxes.length) return null
      const left=Math.min(...boxes.map(box=>box.left)), top=Math.min(...boxes.map(box=>box.top))
      return new DOMRect(left,top,Math.max(...boxes.map(box=>box.right))-left,Math.max(...boxes.map(box=>box.bottom))-top)
    }
    return target && (target instanceof Range ? target : diagramFocusRect(target)).getBoundingClientRect()
  }
  function anchorRect({element,range,parts,area}) {
    return area?.() || targetRect(parts || range || element)
  }
  function placeAnchoredCard(card,rect,panel) {
    const gap=10
    const right=rect.right+gap, left=rect.left-card.offsetWidth-gap
    const besideRight=right+card.offsetWidth<=panel.right-gap
    const besideLeft=left>=panel.left+gap
    const x=besideRight ? right : besideLeft ? left : panel.right-card.offsetWidth-gap
    const above=rect.top-card.offsetHeight-gap
    const y=besideRight || besideLeft ? rect.top
      : rect.bottom+gap+card.offsetHeight<=panel.bottom ? rect.bottom+gap : above
    card.style.left=Math.max(panel.left+gap,x)+'px'
    card.style.top=Math.max(panel.top+gap,Math.min(y,panel.bottom-card.offsetHeight-gap))+'px'
  }
  function positionEditor() {
    syncDiagramSelection()
    if (historical || review.hidden || root.hidden || !reviewDraft) return
    const panel=scroll.getBoundingClientRect()
    const {element,range,area}=reviewDraft.anchor
    const source=reviewDraft.context.anchor
    const saved=reviewDraft.anchorOffset
    const validAnchor=element.isConnected && (!range || !range.collapsed)
    const rect=(source?.members ? area?.() || targetRect(referenceTarget(source))
      : validAnchor && anchorRect(reviewDraft.anchor)) ||
      new DOMRect(panel.left+saved.x,panel.top+saved.y-scroll.scrollTop,saved.width,saved.height)
    if (reviewDraft.inline) {
      const preferred=Math.max(reviewDraft.mode==='diagram'?208:238,rect.width+12)
      review.style.setProperty('--inline-editor-width',Math.max(0,Math.min(panel.width-16,preferred))+'px')
      const x=Math.max(panel.left+8,Math.min(rect.left-6,panel.right-review.offsetWidth-8))
      const y=Math.max(panel.top+8,Math.min(rect.top-6,panel.bottom-review.offsetHeight-8))
      review.style.left=x+'px'
      review.style.top=y+'px'
    } else placeAnchoredCard(review,rect,panel)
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
  function proseSelection() {
    const selection=window.getSelection()
    if (selection.isCollapsed || !selection.rangeCount) return null
    const range=selection.getRangeAt(0)
    if ([...$('body').querySelectorAll('.workspace-diagram')].some(diagram=>range.intersectsNode(diagram))) return null
    for (const key of ['body','title']) {
      const element=$(key==='body'?'body':'artifact-title')
      if (element.contains(range.startContainer) && element.contains(range.endContainer)) {
        const quote=selection.toString()
        if (quote.trim()) return {element,key,range:range.cloneRange(),quote}
      }
    }
    return null
  }
  function openToolbar(item) {
    closeCommentPeek()
    anchor=item
    syncDiagramSelection()
    const context=$('selection-context')
    const members=item.diagram?.members
    context.hidden=!members && (!item.diagram || !item.element.hasAttribute('data-diagram-truncated'))
    context.textContent=members?members.length+' components selected':context.hidden?'':item.diagram.label
    $('selection-suggest').hidden=$('selection-add').hidden=!!members
    $('selection-move').hidden=item.diagram?.elementKind!=='node' || !canMoveNode()
    $('selection-add').lastChild.textContent=reviewDraft?.mode==='comment'?'Add to comment':'Add to chat'
    positionToolbar()
  }
  function openProseToolbar(key,clicked) {
    const element=$(key==='body'?'body':'artifact-title')
    const image=clicked?.closest('img')
    if (image) {
      const index=[...element.querySelectorAll('img')].indexOf(image)+1
      openToolbar({key,element:image,visual:{type:'image',index,alt:image.alt}})
      return
    }
    const block=clicked?.closest('p,h1,h2,h3,h4,h5,h6,li,pre,td,th') || element
    const quote=block!==$('body') ? block.innerText?.trim() : undefined
    openToolbar(proseSelection() || {key,element:block,quote})
  }
  $('selection-add').onclick=()=>{
    if (!anchor) return
    const context=reference(anchor)
    hideToolbar()
    if (reviewDraft?.mode==='comment') {
      attachReference(context,reviewText)
      showReferencePicker()
    } else attachReference(context)
  }
  document.addEventListener('selectionchange',()=>{
    if (historical || root.hidden || !root.isConnected || reviewDraft?.inline || doc?.artifact_id!=='document') return
    const selection=proseSelection()
    if (selection) openToolbar(selection)
    else if (anchor?.range) hideToolbar()
  })
  root.addEventListener('pointerdown',event=>{
    if (keyboardMove) nodeMove.cancel()
    if (!toolbar.contains(event.target) && !event.target.closest('#body,#artifact-title')) hideToolbar()
  })
  document.addEventListener('pointerdown',event=>{
    if (peekAnchor && !commentPeek.contains(event.target) && !event.target.closest('.document-comment-marker')) closeCommentPeek()
  })
  function positionReviewControls() {
    positionToolbar()
    positionEditor()
    positionCommentPeek()
    scheduleReferenceHighlights()
  }
  function referenceTarget(anchor) {
    if (!doc || !anchor || anchor.artifact!==doc.artifact_id) return null
    if (anchor.diagramId) {
      const figures=$('body').querySelectorAll('.workspace-diagram[data-diagram-id]')
      const figure=[...figures].find(figure=>figure.dataset.diagramId===anchor.diagramId)
      if (!figure) return null
      const parts=[...figure.querySelectorAll('[data-diagram-element]')]
      const find=(kind,id)=>parts.find(element=>element.dataset.diagramKind===kind && element.dataset.diagramElement===id)
      if (!anchor.members) return find(anchor.elementKind,anchor.elementId)
      const members=anchor.members.map(({kind,id})=>find(kind,id))
      return members.length && members.every(Boolean) ? members : null
    }
    if (anchor.image) {
      const img=$('body').querySelectorAll('img')[anchor.image-1]
      return img?.alt===anchor.text ? img : null
    }
    if (doc.artifact_id!=='document' && anchor.key!=='body') {
      const node=svg.querySelector('[data-target="'+anchor.key+'"]')
      return node && (!anchor.text || node.getAttribute('aria-label')===anchor.text) ? node : null
    }
    const source=anchor.key==='title' ? $('artifact-title') : $('body')
    if (!anchor.text) return source
    const nodes=document.createTreeWalker(source,NodeFilter.SHOW_TEXT)
    // Preserve saved offsets while excluding labels and accessibility text from prose matches.
    let text=source.textContent
    if (source.querySelector('.workspace-diagram')) {
      const fragments=[]
      for (let node=nodes.nextNode();node;node=nodes.nextNode()) {
        fragments.push(node.parentElement.closest('.workspace-diagram')?'\0'.repeat(node.length):node.data)
      }
      text=fragments.join('')
      nodes.currentNode=source
    }
    let start=anchor.start ?? 0
    if (text.slice(start,start+anchor.text.length)!==anchor.text) {
      start=text.indexOf(anchor.text)
      if (start<0 || text.indexOf(anchor.text,start+1)!==-1) return null
    }
    const end=start+anchor.text.length
    const range=document.createRange()
    let offset=0, found=false
    for (let node=nodes.nextNode();node;node=nodes.nextNode()) {
      const next=offset+node.length
      if (!found && start<next) {
        range.setStart(node,start-offset)
        found=true
      }
      if (found && end<=next) {
        range.setEnd(node,end-offset)
        return range
      }
      offset=next
    }
    return null
  }
  function feedbackTarget(reference) {
    const anchor=referenceAnchor(reference)
    const edit=reference.suggestion?.editable
    if (anchor && edit?.mode==='suggest' && displayedPreviews().has(reference.suggestion.id)) {
      return edit.replacement ? referenceTarget({...anchor,text:edit.replacement}) : null
    }
    const original=referenceTarget(anchor)
    if (original || !edit) return original
    if (anchor && edit.mode==='suggest' && edit.replacement) {
      return referenceTarget({...anchor,text:edit.replacement})
    }
    if (doc.artifact_id!=='document') return svg.querySelector('[data-target="'+edit.key+'"]')
    return null
  }
  function targetRects(target) {
    if (!target) return []
    if (Array.isArray(target)) {
      const stage=diagramStage(target).getBoundingClientRect()
      return target.map(element=>{
        const box=targetRect(element)
        const left=Math.max(box.left,stage.left), right=Math.min(box.right,stage.right)
        return new DOMRect(left,box.top,Math.max(0,right-left),box.height)
      }).filter(box=>box.width>0 && box.height>0)
    }
    return target instanceof Range ? [...target.getClientRects()] : [targetRect(target)]
  }
  function editFeedbackAt(event) {
    if (event.detail!==1 || !window.getSelection().isCollapsed) return false
    const target=event.target.closest('[data-diagram-element]')
    let group
    const hit=chat.pendingFeedback().find(reference=>{
      if (!reference.comment && !reference.suggestion?.editable) return false
      const resolved=feedbackTarget(reference)
      if (Array.isArray(resolved)) {
        if (!group && resolved.includes(target)) group=reference
        return false
      }
      if (referenceAnchor(reference)?.diagramId) return target && target===resolved
      return !target && targetRects(resolved).some(rect=>
        event.clientX>=rect.left && event.clientX<=rect.right && event.clientY>=rect.top && event.clientY<=rect.bottom)
    }) || group
    if (!hit) return false
    editFeedback(hit)
    return true
  }
  function highlightReferencesOnDocument() {
    referenceFrame=null
    syncDiagramSelection()
    const focusedComment=referenceLayer.contains(document.activeElement) ? document.activeElement.dataset.referenceId : null
    if (!root.isConnected || root.hidden || !doc || !commentPanel.hidden || changeQueue.open) {
      referenceLayer.replaceChildren()
      return
    }
    // Keep addressed markers in place while repositioning an open thread or redrawing highlights.
    const previousMarkers=new Map()
    for (const child of [...referenceLayer.children]) {
      if (child.dataset.commentAnchor) previousMarkers.set(child.dataset.commentAnchor,child)
      else child.remove()
    }
    const panel=scroll.getBoundingClientRect()
    const anchors=new Map()
    const peekKey=peekAnchor && highlightKey(peekAnchor)
    const markedComments=new Set([
      ...(doc.addressed_comments || []).map(item=>item.comment_id),
      ...Object.keys(doc.reopened_comments || {}),
    ])
    const pending=new Set(chat.pendingFeedback().map(reference=>reference.id))
    for (const reference of historical ? [] : chat.visibleReferences()) {
      if (reference.docId && doc.doc_id && reference.docId!==doc.doc_id) continue
      if (reference.comment && markedComments.has(reference.id)) continue
      const anchor=referenceAnchor(reference)
      if (!anchor) continue
      const draft=pending.has(reference.id) && (reference.comment || reference.suggestion?.editable)
      const key=highlightKey(anchor)
      if (!anchors.has(key)) anchors.set(key,{target:draft?feedbackTarget(reference):referenceTarget(anchor),references:[]})
      const group=anchors.get(key)
      if (!group.target && draft) group.target=feedbackTarget(reference)
      group.references.push({reference,draft})
    }
    if (peekKey && (!peekAnchor.diagramId || historical) && !anchors.has(peekKey)) {
      anchors.set(peekKey,{target:referenceTarget(peekAnchor),references:[]})
    }
    for (const {target,references} of anchors.values()) {
      const boxes=targetRects(target).filter(rect=>rect.width>0 && rect.height>0)
      if (!boxes.length) continue
      for (const box of boxes) {
        const mark=part('span','document-reference-highlight','')
        mark.setAttribute('aria-hidden','true')
        mark.style.left=box.left-panel.left+scroll.scrollLeft+'px'
        mark.style.top=box.top-panel.top+scroll.scrollTop+'px'
        mark.style.width=box.width+'px'
        mark.style.height=box.height+'px'
        referenceLayer.append(mark)
      }
      const box=boxes[0]
      let right=box.right-panel.left+scroll.scrollLeft-5
      for (const {reference,draft} of references) {
        const badge=part(draft?'button':'span','document-reference-badge'+(draft?' document-feedback-badge':''),String(reference.number))
        if (draft) {
          badge.type='button'
          badge.dataset.referenceId=reference.id
          badge.title=reference.comment?'Edit unsent comment':'Edit unsent suggestion'
          badge.setAttribute('aria-label',badge.title+' ['+reference.number+']'+(reference.excerpt?' on '+reference.excerpt:''))
          badge.onclick=()=>editFeedback(reference)
        } else badge.setAttribute('aria-hidden','true')
        referenceLayer.append(badge)
        badge.style.left=Math.max(2,Math.min(right,scroll.clientWidth-badge.offsetWidth-4))+'px'
        badge.style.top=box.top-panel.top+scroll.scrollTop-9+'px'
        right+=badge.offsetWidth+2
        if (focusedComment===reference.id && draft) badge.focus({preventScroll:true})
      }
    }
    const markers=new Map()
    for (const {reference,answered} of inlineCommentThreads()) {
      const anchor=referenceAnchor(reference)
      if (!anchor) continue
      const key=highlightKey(anchor)
      const group=markers.get(key)
      markers.set(key,{anchor,reference,count:(group?.count || 0)+1,answered:answered && (group?.answered ?? true)})
    }
    for (const [key,{anchor,reference,count,answered}] of markers) {
      const rect=targetRect(referenceTarget(anchor))
      if (!rect?.width || !rect.height) continue
      const marker=previousMarkers.get(key) || part('button','document-comment-marker','')
      previousMarkers.delete(key)
      marker.dataset.referenceId=reference.id
      const label=answered?'addressed comment':'comment'
      marker.title=count===1?'Read '+label:'Read '+count+' '+label+'s'
      marker.setAttribute('aria-label',marker.title+' on '+(reference.excerpt || 'document'))
      marker.setAttribute('aria-expanded',String(peekKey===key))
      marker.onclick=()=>openCommentPeek(anchor)
      if (!marker.isConnected) {
        marker.type='button'
        marker.dataset.commentAnchor=key
        marker.setAttribute('aria-haspopup','dialog')
        marker.setAttribute('aria-controls','comment-peek')
        referenceLayer.append(marker)
      }
      if (marker.dataset.count!==String(count)) {
        marker.dataset.count=String(count)
        marker.replaceChildren(graphIcon('chat'))
        if (count>1) marker.append(String(count))
      }
      marker.style.left=Math.max(2,Math.min(rect.right-panel.left+scroll.scrollLeft+6,scroll.clientWidth-marker.offsetWidth-4))+'px'
      marker.style.top=rect.top-panel.top+scroll.scrollTop-4+'px'
    }
    for (const marker of previousMarkers.values()) marker.remove()
    positionCommentPeek()
  }
  function scheduleReferenceHighlights() {
    if (referenceFrame==null) referenceFrame=requestAnimationFrame(highlightReferencesOnDocument)
  }
  const resizeReview=new ResizeObserver(()=>{
    positionReviewControls()
    fitDocumentDiagrams($('body'))
  })
  resizeReview.observe(root)
  resizeReview.observe(scroll)
  resizeReview.observe(review)
  resizeReview.observe(commentPeek)
  resizeReview.observe(root.querySelector('article'))
  // A wide diagram can scroll independently within the document panel.
  scroll.addEventListener('scroll',positionReviewControls,true)
  toolbar.addEventListener('mousedown',event=>event.preventDefault())
  function feedbackEditDirty() {
    if (!reviewDraft?.feedbackId) return false
    const pending=chat.pendingFeedback().find(item=>item.id===reviewDraft.feedbackId)
    if (!pending) return false
    return reviewDraft.mode==='comment' ? reviewText.value.trim()!==pending.comment
      : reviewText.value!==reviewDraft.originalValue
  }
  function focusFeedbackEdit() {
    if (!reviewDraft?.feedbackId) return
    closeCommentPeek()
    if (changeQueue.open) closeChanges()
    closeComments(false)
    if (historical) showVersion(null)
    review.hidden=false
    positionEditor()
    reviewText.focus({preventScroll:true})
  }
  function closeReview() {
    const editingFeedback=Boolean(reviewDraft?.feedbackId)
    reviewDraft=null
    review.hidden=true
    syncDiagramSelection()
    $('selection-add').lastChild.textContent='Add to chat'
    if (editingFeedback) changed()
  }
  function showReferencePicker() {
    const items=chat.pickerReferences().filter(item=>item.id!==reviewDraft?.feedbackId)
    const numbers=new Map(chat.draftReferences().map(item=>[item.id,item.number]))
    referencePicker.replaceChildren(new Option('Insert reference…',''),...items.map(item=>
      new Option((numbers.has(item.id) ? tokenFor(numbers.get(item.id)) : 'Earlier ·')+' '+referenceLabel(item).replace(/\s+/g,' ').slice(0,86),item.id)
    ))
    referencePicker.hidden=reviewDraft?.mode!=='comment' || !items.length
  }
  referencePicker.onchange=()=>{
    if (referencePicker.value) chat.useReference(referencePicker.value,reviewText)
    referencePicker.value=''
  }
  function openInline(item,{keyPressed,text,inline=true,reportFailure=true}={}) {
    if (historical || savingReview || changeQueue.open || !commentPanel.hidden) return false
    if (reviewDraft && !review.hidden &&
      (feedbackEditDirty() || (reviewDraft.inline && reviewText.value!==reviewDraft.originalValue))) {
      reviewText.focus({preventScroll:true})
      return true
    }
    const {key,quote,range,diagram}=item
    const context=reference(item)
    const initial=draftProposalId()
    const displayed=previewValue(key)
    const source=initial ? displayed : doc.fields[key]
    let draft={key,quote,source,version:doc.version,initial,context,anchor:item,inline}
    let value=quote
    if (diagram) {
      if (!diagramElement(documentDiagram(source,diagram.diagramId)?.diagram,diagram.elementKind,diagram.elementId)) {
        $('document-update-status').textContent='This diagram element can be edited after its draft is committed.'
        return false
      }
      draft.mode='diagram'
      value=diagram.value
    } else {
      const prefix=range.cloneRange()
      prefix.selectNodeContents(item.element)
      prefix.setEnd(range.startContainer,range.startOffset)
      const match=key==='title'
        ? {start:prefix.toString().length,length:quote.length,section:displayed,sectionStart:0}
        : markdownTextSelection(displayed,range,quote,renderedEnvironment?.references)
      if (!match) {
        if (reportFailure) $('document-update-status').textContent='Use Suggest edit to change this selection in Markdown.'
        return false
      }
      let start=match.start
      if (source!==displayed) {
        const sameLocation=source.slice(0,match.sectionStart+match.section.length)===displayed.slice(0,match.sectionStart+match.section.length)
        const moved=source.indexOf(match.section)
        if (!sameLocation && (moved<0 || source.indexOf(match.section,moved+1)!==-1)) {
          if (reportFailure) $('document-update-status').textContent='Review this preview in Changes before editing the same passage.'
          return false
        }
        if (!sameLocation) start+=moved-match.sectionStart
      }
      draft={...draft,mode:'suggest',start,replaceLength:match.length,inlineText:key==='body'}
    }
    $('document-update-status').textContent=''
    showReview(draft,value)
    reviewText.select()
    if (keyPressed==='Backspace' || keyPressed==='Delete') document.execCommand('delete')
    else if (text || keyPressed) document.execCommand('insertText',false,text || keyPressed)
    return true
  }
  function openReview(mode) {
    if (!anchor || savingReview) return
    if (feedbackEditDirty()) {focusFeedbackEdit();return}
    const reviewAnchor=anchor
    const {key,quote,range,diagram}=anchor
    const context=anchor.context || reference(anchor)
    const source=previewValue(key)
    const initial=draftProposalId()
    if (diagram && mode==='suggest') {
      openInline(reviewAnchor,{inline:false})
      return
    }
    const start=quote ? source.indexOf(quote) : -1
    const markup=range?.commonAncestorContainer.parentElement?.closest('strong,em,s,code,a')
    const unique=start>=0 && source.indexOf(quote,start+1)===-1
    const replaceable=range && unique && !markup
    if (mode==='suggest' && replaceable && openInline(reviewAnchor,{reportFailure:false})) return
    if (mode==='suggest') mode='field'
    const field=mode==='field'
    const markdown=key==='body' && doc.artifact_id==='document'
    if (field) selectField(key)
    const value=field ? (!initial && !getFieldDraft(key) ? doc.fields[key] : $('value').value) : ''
    showReview({mode,key,quote,source,start,version:field?base:doc.version,initial,context,anchor:reviewAnchor},value)
    if (field && markdown && unique && reviewText.value===source) reviewText.setSelectionRange(start,start+quote.length)
    else if (field && !markdown) reviewText.select()
  }
  function showReview(draft,value) {
    const {mode,key,quote,feedbackId}=draft
    const field=mode==='field'
    const markdown=key==='body' && doc.artifact_id==='document'
    const rect=anchorRect(draft.anchor) || targetRect(draft.anchor.element)
    const panel=scroll.getBoundingClientRect()
    draft.anchorOffset={x:rect.left-panel.left,y:rect.top-panel.top+scroll.scrollTop,width:rect.width,height:rect.height}
    hideToolbar()
    reviewDraft={...draft,originalValue:value}
    review.classList.toggle('inline-selection-review',!!draft.inline)
    $('selection-review-label').textContent=mode==='comment'?(feedbackId?'Edit unsent comment':'Comment for the agent')
      : mode==='diagram' ? 'Edit '+draft.context.anchor.elementKind+' label'
      : field ? (markdown?'Edit Markdown':key==='title'?'Edit title':key==='body'?'Edit overview':'Edit label') : 'Replacement text'
    $('selection-save').textContent=feedbackId?'Save changes':mode==='comment'?'Save comment':'Save suggestion'
    $('selection-cancel').textContent='Cancel'
    $('selection-quote').textContent=quote || ''
    $('selection-quote').hidden=!quote || !!draft.inline
    $('selection-feedback').textContent=''
    reviewText.rows=draft.inline?1:field && markdown?5:2
    reviewText.value=value
    $('selection-review-input').hidden=false
    $('selection-save').disabled=draft.inline || mode==='diagram' || (mode==='comment' && !value.trim())
    review.hidden=false
    showReferencePicker()
    highlightReferences()
    positionEditor()
    reviewText.focus({preventScroll:true})
  }
  function editFeedback(reference) {
    if (!doc || savingReview || !chat.canEditFeedback(reference.id)) return
    if (feedbackEditDirty()) {focusFeedbackEdit();return}
    closeCommentPeek()
    if (changeQueue.open) closeChanges()
    closeComments(false)
    if (historical) showVersion(null)
    if (reviewDraft?.feedbackId===reference.id && !review.hidden) {
      reviewText.focus({preventScroll:true})
      return
    }
    const resolved=feedbackTarget(reference)
    const range=resolved instanceof Range ? resolved : null
    const parts=Array.isArray(resolved) ? resolved : undefined
    if (parts) scrollDiagramTargetIntoView(parts)
    const element=range ? range.startContainer.parentElement : parts?.[0] || resolved || $('doc-title')
    const key=referenceAnchor(reference)?.key || 'body'
    if (resolved) {
      const rect=anchorRect({element,range,parts}) || targetRect(element)
      const panel=scroll.getBoundingClientRect()
      if (rect.bottom>panel.bottom || rect.top<panel.top) scroll.scrollTop+=rect.top-panel.top-panel.height/3
    }
    const common={feedbackId:reference.id,quote:reference.excerpt,anchor:{element,range,parts},context:reference}
    if (reference.comment) {
      showReview({...common,mode:'comment',key},reference.comment)
      return
    }
    const {suggestion}=reference
    const previous=doc.pending.find(proposal=>proposal.id===suggestion?.id && proposal.author==='You')
    const edit=suggestion?.editable
    if (!previous || !edit) {
      $('document-update-status').textContent='This suggestion is no longer available to edit.'
      return
    }
    const source=previous.edits.find(entry=>entry.target===edit.key)?.value
    if (typeof source!=='string') return
    const {mode,start,replacement,inlineText,sourceLength}=edit
    showReview({...common,mode,key:edit.key,start,source,previous,version:previous.base,inlineText,
      replaceLength:sourceLength ?? replacement?.length},mode==='suggest' || mode==='diagram'?replacement:source)
  }
  $('selection-comment').onclick=()=>openReview('comment')
  $('selection-suggest').onclick=()=>openReview('suggest')
  reviewText.oninput=()=>{
    if (!reviewDraft) return
    const {mode,key,version,feedbackId}=reviewDraft
    if (reviewDraft.inline || mode==='diagram') {
      $('selection-save').disabled=(mode==='diagram'?reviewText.value.trim():reviewText.value)===reviewDraft.originalValue
      $('selection-feedback').textContent=''
    }
    if (mode==='comment') {
      $('selection-save').disabled=!reviewText.value.trim()
      $('selection-feedback').textContent=''
    }
    if (mode==='field' && !feedbackId) {
      setFieldDraft(key,{base:version,text:reviewText.value})
      if (target===key) $('value').value=reviewText.value
    }
    if (feedbackId) changed()
  }
  $('selection-cancel').onclick=()=>{
    if (!reviewDraft) return
    const {element}=reviewDraft.anchor
    closeReview()
    element.closest('[tabindex]')?.focus({preventScroll:true})
  }
  review.addEventListener('keydown',event=>{
    if (!reviewDraft?.inline || savingReview) return
    if (event.key==='Escape') {
      event.preventDefault()
      event.stopPropagation()
      $('selection-cancel').click()
    } else if (event.key==='Enter' && (reviewDraft.mode==='diagram' || event.metaKey || event.ctrlKey) && !event.isComposing) {
      event.preventDefault()
      $('selection-save').click()
    }
  })
  $('selection-save').onclick=async()=>{
    if (!reviewDraft || savingReview) return
    const draft=reviewDraft
    const {mode,key,quote,source,start,version,initial,context,feedbackId,previous}=draft
    const value=mode==='diagram' ? reviewText.value.trim() : reviewText.value
    if (mode==='comment') {
      if (!value.trim()) {reviewText.focus();return}
      const missing=referenceNumbers(value).find(number=>!chat.draftReferences().some(item=>item.number===number))
      if (missing!==undefined) {
        $('selection-feedback').textContent='Reference '+tokenFor(missing)+' is unavailable. Remove it or choose a reference to insert.'
        return
      }
      try {
        chat.saveFeedback({...context,comment:value.trim()},feedbackId)
        closeReview()
        window.getSelection().removeAllRanges()
        draft.anchor.element.closest('[tabindex]')?.focus({preventScroll:true})
      } catch(error) { $('selection-feedback').textContent=error.message || String(error) }
      return
    }
    savingReview=true
    reviewText.disabled=$('selection-save').disabled=$('selection-cancel').disabled=true
    const scrollTop=scroll.scrollTop
    try {
      if (draft.request?.value!==value) draft.request={value,op:crypto.randomUUID()}
      const text=draft.inlineText ? inlineMarkdownText(value,source.slice(0,start)) : value
      const editable=mode==='field' ? {key,mode} : {key,mode,start,replacement:value,
        ...(draft.inlineText?{inlineText:true,sourceLength:text.length}:{})}
      const options={initial,previous,feedbackId,operation:draft.request.op,
        makeReference:proposal=>suggestionReference(proposal,quote,mode==='suggest' || mode==='diagram'?value:undefined,context.anchor,editable)}
      if (mode==='field' && !previous) await saveField(key,value,version,options)
      else {
        const replacement=mode==='diagram' ? replaceDiagramLabel(source,context.anchor,value)
          : mode==='suggest' ? source.slice(0,start)+text+source.slice(start+(draft.replaceLength ?? quote.length)) : value
        await stage(key,replacement,version,options)
      }
      trace('artifact.selection_suggestion',{target:key,version,deleted:value===''})
      if (reviewDraft===draft) {
        closeReview()
        window.getSelection().removeAllRanges()
        scroll.scrollTop=scrollTop
        const focus=mode==='diagram' ? referenceTarget(context.anchor)
          : key==='body'?$('body'):key==='title'?$('artifact-title'):svg.querySelector('[data-target="'+key+'"]')
        focus?.focus({preventScroll:true})
      }
    } catch(error) {
      $('selection-feedback').textContent=error.message || String(error)
    } finally {
      savingReview=false
      reviewText.disabled=$('selection-save').disabled=$('selection-cancel').disabled=false
      controls()
    }
  }
  async function applySelected(fromHeader) {
    if (historical || applying || editingRequests) return
    if (fromHeader && activeMovePreview() && doc.pending.length>1) {
      openChanges()
      return
    }
    if (reviewPreviewsInChanges()) {
      openChanges({proposals:[...selected]})
      return
    }
    applying = true
    editingRequests++
    $('document-update-status').textContent=''
    controls()
    try {
      const v = await callDocument('apply',{head:doc.version,ids:[...selected]})
      saveReviewState({previewedProposal:null,feedbackPreviews:[]})
      await refresh()
      $('feedback').textContent = 'Applied as version ' + v + '.'
      if (fromHeader) $('document-update-status').textContent='Version '+v+(doc?.fields.repo_markdown ? ' committed locally.' : ' saved.')
    } catch(e) {
      report(e)
      if (fromHeader) $('document-update-status').textContent=e.message || String(e)
      await refresh()
    }
    finally { applying = false; editingRequests--; controls() }
  }
  $('apply').onclick=()=>applySelected(false)
  $('apply-preview').onclick=()=>applySelected(true)
  $('artifact-title').onclick=e=>{
    if (!historical && doc?.artifact_id==='document' && !editFeedbackAt(e)) {
      selectField('title')
      openProseToolbar('title')
    }
  }
  $('artifact-title').onkeydown=e=>{
    if(!historical && e.key==='Enter'){$('artifact-title').click();$('selection-comment').focus()}
  }
  function editDiagramStructure(button) {
    if (!canMoveNode()) return
    const diagramId=button.closest('[data-diagram-id]').dataset.diagramId
    const initial=draftProposalId()
    const source=initial ? previewValue('body') : doc.fields.body
    const {diagram}=documentDiagram(source,diagramId) || {}
    if (!diagram) {
      $('document-update-status').textContent='Commit this diagram before editing its structure.'
      return
    }
    const version=doc.version
    const documentId=doc.doc_id
    hideToolbar()
    closeCommentPeek()
    openDiagramStructureEditor(root,diagram,{
      async save(draft) {
        if (doc.doc_id!==documentId || doc.version!==version) {
          throw new Error('The document changed. Reopen the diagram editor to continue.')
        }
        const value=replaceDiagramStructure(source,draft)
        await stage('body',value,version,{initial,previewEdit:true})
      },
      review:openChanges,
    })
  }
  $('body').onclick = e => {
    const structure=e.target.closest('[data-diagram-edit]')
    if (structure && !historical) {editDiagramStructure(structure);return}
    if (!historical && editFeedbackAt(e)) {e.preventDefault();return}
    const link=e.target.closest('a')
    if (link) {
      e.preventDefault()
      if (!proseSelection() && /^https?:\/\//i.test(link.getAttribute('href'))) invoke('open_link',{url:link.href}).catch(report)
      return
    }
    if (historical) return
    selectField('body')
    if (doc?.artifact_id==='document') {
      const diagram=diagramSelection(e.target)
      if (diagram) openToolbar(diagram)
      else if (!e.target.closest('.workspace-diagram')) openProseToolbar('body',e.target)
    }
  }
  $('body').onkeydown = e => {
    if (!historical && e.key==='F2') {
      const diagram=diagramSelection(e.target)
      if (diagram && openInline(diagram)) e.preventDefault()
      return
    }
    if (historical || (e.key!=='Enter' && e.key!==' ') || e.target.closest('a,button')) return
    const diagram=diagramSelection(e.target)
    if (diagram) {
      e.preventDefault()
      openToolbar(diagram)
      $('selection-comment').focus()
      return
    }
    if (e.key!=='Enter' || e.target.closest('.workspace-diagram')) return
    selectField('body')
    if (doc?.artifact_id==='document') {
      openProseToolbar('body',e.target)
      $('selection-comment').focus()
    }
  }
  $('body').ondblclick=e=>{
    const diagram=diagramSelection(e.target)
    if (diagram && openInline(diagram)) e.preventDefault()
  }
  root.addEventListener('keydown',e=>{
    if (e.key==='Escape') {
      if (peekAnchor) {closeCommentPeek(true);return}
      hideToolbar()
      if (!historyMenu.hidden) {closeHistoryMenu();historyButton.focus()}
      if (!commentPanel.hidden) closeComments()
    }
  })
  function canTypeOverSelection(event) {
    return !historical && !root.hidden && root.getClientRects().length>0 && doc?.artifact_id==='document' &&
      !event.defaultPrevented && event.target instanceof Element && !event.target.closest('button,input,textarea,select,a,[contenteditable]')
  }
  document.addEventListener('keydown',e=>{
    if (!canTypeOverSelection(e) || e.isComposing || e.metaKey || e.ctrlKey ||
      (e.altKey && !e.getModifierState('AltGraph'))) return
    if (e.key!=='Backspace' && e.key!=='Delete' && [...e.key].length!==1) return
    const selection=proseSelection()
    if (!selection) return
    if (openInline(selection,{keyPressed:e.key})) e.preventDefault()
  })
  document.addEventListener('paste',event=>{
    if (!canTypeOverSelection(event)) return
    const selection=proseSelection(), text=event.clipboardData?.getData('text/plain')
    if (selection && text && openInline(selection,{text})) event.preventDefault()
  })

  function part(tag, className, text) {
    const node=document.createElement(tag)
    node.className=className
    node.textContent=text
    return node
  }
  function reviewChange(edit,baseVersion) {
    const field=edit.target.replace(/_pos$/, '')
    const edge=field.endsWith('_path')
    const destination=edge ? field.slice(0,-5) : field
    const location=doc.artifact_id==='document' ? (field==='title'?'Title':'Document body') : field==='body' ? 'Overview' : edge ? doc.fields.router+' → '+doc.fields[destination] : doc.fields[field]
    const anchor=part('button','review-anchor',location)
    anchor.title='Go to '+location
    anchor.onclick=()=>{
      selectField(field)
      const source=field==='body' ? $('body') : field==='title' ? $('artifact-title') : svg.querySelector('[data-target="'+field+'"]')
      source?.focus()
    }
    const change=part('div','change','')
    const format=value=>Array.isArray(value) ? '('+value.join(', ')+')' : value
    let before=format(doc.fields[edit.target]), after=format(edit.value)
    if (doc.artifact_id==='document' && edit.target==='body') {
      const delta=bodyChange(before,after)
      const diagram=diagramEditSummary(before,after,delta,baseVersion===doc.version)
      if (diagram?.elementId) {
        const label=diagram.position?'Node position':(diagram.elementKind==='node'?'Node':'Edge')+' label'
        const target=part('button','review-anchor',label)
        target.title='Go to '+diagramLocation(diagram)
        target.onclick=()=>locateAnchor({artifact:doc.artifact_id,key:'body',...diagram})
        const values=part('div','diagram-label-summary','')
        const arrow=part('span','','→')
        arrow.setAttribute('aria-hidden','true')
        const format=value=>diagram.position ? (value?'('+value.join(', ')+')':'Automatic') : value || 'Unlabeled'
        values.append(part('del','before',format(diagram.before)),arrow,part('ins','after',format(diagram.after)))
        change.append(target,values)
        return change
      }
      if (diagram) {
        const review=part('button','review-anchor','Review diagram changes')
        review.onclick=openChanges
        change.append(review)
        return change
      }
      const summarize=text=>shortLabel(text.replace(/!\[([^\]]*)\]\(data:image\/[^)]*\)/g,
        (_,alt)=>alt ? '[Image] '+alt : '[Image]'),800)
      before=summarize(delta.before)
      after=summarize(delta.after)
    }
    if (before) change.append(anchor,part('del','before',before))
    else change.append(anchor)
    if (after) change.append(part('ins','after',after))
    return change
  }
  function render() {
    const fields = {...doc.fields}
    const previews=displayedPreviews()
    $('pending').replaceChildren()
    $('suggestion-count').textContent=String(doc.pending.length)
    for (const [index,p] of doc.pending.entries()) {
      const row = document.createElement('label'), check = document.createElement('input')
      check.type = 'checkbox'; check.checked = selected.has(p.id)
      check.onchange = () => {
        trace('artifact.preview',{proposal:p.id,selected:check.checked})
        if(check.checked) {
          selected.add(p.id)
          if (p.author && p.author!=='You') saveReviewState({previewedProposal:p.id})
        }
        else {
          selected.delete(p.id)
          if (Number(reviewState.previewedProposal)===p.id) saveReviewState({previewedProposal:null})
        }
        if (p.author==='You') rememberFeedbackPreviews()
        render()
      }
      const author=labelForHarness(p.author)
      row.append(part('span','annotation-number',String(index+1)),part('strong','author',author),part('small','base-version','v'+p.base),check)
      check.setAttribute('aria-label','Preview suggestion '+p.id)
      const discard = document.createElement('button')
      discard.textContent = 'Dismiss'
      discard.setAttribute('aria-label', 'Dismiss suggestion ' + p.id)
      discard.onclick = async () => {
        if (!repo) return
        discard.disabled = true
        editingRequests++
        controls()
        try {
          await callDocument('dismiss', {id:p.id})
          await refresh()
          $('feedback').textContent = 'Suggestion dismissed.'
        } catch(e) { report(e); discard.disabled = false }
        finally { editingRequests--; controls() }
      }
      const item = document.createElement('div')
      item.className = 'suggestion'
      item.append(row)
      if(doc.artifact_id==='document' && p.id===doc.initial_proposal_id)item.append(part('div','change','Create document'))
      else item.append(...p.edits.map(edit=>reviewChange(edit,p.base)))
      const actions=part('div','suggestion-actions','')
      const queue=part('button','quiet','')
      queue.type='button'
      queue.dataset.feedbackProposal=p.id
      queue.onclick=()=>{
        const queued=chat.pendingFeedback().find(reference=>reference.suggestion?.id===p.id)
        if (queued) editFeedback(queued)
        else attachReference(suggestionReference(p))
      }
      actions.append(discard,queue)
      item.append(actions)
      $('pending').append(item)
      if (previews.has(p.id)) for (const e of p.edits) fields[e.target] = e.value
    }
    if (!doc.pending.length) $('pending').textContent = 'No pending changes.'
    if (!getFieldDraft(target)) $('value').value = fields[target]
    controls()
    renderDocument(historical || doc,historical?.fields || fields)
    renderComments()
    renderCommentPeek()
    updateSuggestionActions()
  }
  function updateSuggestionActions() {
    const queued=new Map(chat.pendingFeedback().filter(reference=>reference.suggestion)
      .map(reference=>[String(reference.suggestion.id),reference.suggestion]))
    for (const button of $('pending').querySelectorAll('[data-feedback-proposal]')) {
      const id=button.dataset.feedbackProposal
      const suggestion=queued.get(id)
      button.hidden=Boolean(suggestion && !suggestion.editable)
      button.textContent=suggestion?'Edit unsent suggestion':'Reference in chat'
      button.setAttribute('aria-label',suggestion?'Edit unsent suggestion '+id:'Reference suggestion '+id+' in chat')
    }
  }
  function renderDocument(snapshot,fields) {
    const general=snapshot.artifact_id==='document'
    root.classList.toggle('markdown-document',general)
    const title=general ? fields.title || 'Untitled document' : 'Event delivery'
    if ($('artifact-title').textContent!==title) {
      if (anchor?.key==='title') hideToolbar()
      $('artifact-title').textContent=title
    }
    $('artifact-title').tabIndex=general && !historical?0:-1
    $('body').tabIndex=historical?-1:0
    if (historical) {
      $('body').removeAttribute('role')
      $('body').removeAttribute('title')
    } else {
      $('body').setAttribute('role','button')
      $('body').setAttribute('title','Suggest an edit')
    }
    $('architecture').hidden=general
    $('editor').hidden=general || !!historical
    root.querySelector('.board-hint').hidden=!!historical
    $('overview').querySelector('h2').hidden=general
    $('body').classList.toggle('message-body',general)
    if(general){
      const interactive=!historical
      if (renderedMarkdown!==fields.body || renderedInteractive!==interactive) {
        cancelMarquee()
        nodeMove.cancel()
        if (anchor?.key==='body') hideToolbar()
        renderedMarkdown=fields.body
        renderedInteractive=interactive
        renderedEnvironment={}
        $('body').innerHTML=renderDocumentMarkdown(fields.body,renderedEnvironment)
        hydrateDocumentDiagrams($('body'),{interactive:renderedInteractive})
        fitDocumentDiagrams($('body'))
      }
      if (!historical && $('body').querySelector('.workspace-diagram')) $('body').setAttribute('role','group')
      for (const img of $('body').querySelectorAll('img')) img.tabIndex=historical?-1:0
    } else {
      cancelMarquee()
      nodeMove.cancel()
      renderedMarkdown=undefined
      $('body').textContent=fields.body
    }
    const annotation=historical || !selected.size ? '' : reviewPreviewsInChanges() ? ' · Review selected changes' : ' · Preview'
    $('version').textContent='Version '+snapshot.version+annotation
    const docPath=$('document-path')
    if (docPath) {
      const path=doc?.file_path || ''
      docPath.hidden=!path
      docPath.textContent=path
      docPath.title=path
    }
    const docContext=$('document-context')
    const docChats=$('document-chats')
    const newChatBtn=$('new-chat-on-document')
    if (docContext && docChats && newChatBtn) {
      const attached=doc?.attached_sessions || []
      const showContext=!historical && general && Boolean(doc?.doc_id) && Boolean(onNewChatForDocument) && (attached.length>0 || Boolean(doc?.file_path))
      docContext.hidden=!showContext
      if (showContext) {
        docChats.replaceChildren(...attached.map(entry=>{
          const chip=part('button','document-chat-chip','')
          chip.type='button'
          chip.setAttribute('aria-current',String(entry.id===sessionId))
          chip.title=[entry.title,labelForHarness(entry.harness)].filter(Boolean).join(' · ')
          chip.append(part('span','',entry.title || 'New session'),part('small','',labelForHarness(entry.harness)))
          chip.onclick=()=>{ if (entry.id!==sessionId) onSwitchChat?.(entry.id) }
          return chip
        }))
        newChatBtn.onclick=()=>onNewChatForDocument(doc.doc_id)
      }
    }
    if(!general)draw(fields)
    scheduleReferenceHighlights()
  }
  function element(name,attrs,text='') {
    const el = document.createElementNS('http://www.w3.org/2000/svg',name)
    for (const [k,v] of Object.entries(attrs)) el.setAttribute(k,v)
    el.textContent = text
    return el
  }
  function diagramButton(key, label, interactive) {
    if (!interactive) return element('g',{role:'img','aria-label':label,'data-target':key})
    const button = element('g', {
      role:'button', tabindex:0, 'data-target':key, 'aria-label':label,
      'aria-pressed':String(target === key)
    })
    button.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        selectField(key)
        openToolbar({key,element:button})
        $('selection-comment').focus()
      }
    }
    return button
  }
  function shortLabel(value,limit) {
    const chars=Array.from(value)
    return chars.length <= limit ? value : chars.slice(0,limit-1).join('')+'…'
  }
  let drag = null
  // Map the stored positions onto the usable canvas while keeping labels at reading size.
  function layout() {
    const width = Math.max(380, svg.clientWidth)
    const height = Math.max(150, svg.clientHeight)
    return {width,height,marginX:76,marginY:28}
  }
  function canvasPosition(position, frame) {
    return [
      frame.marginX + (position[0]-75)/410 * (frame.width-2*frame.marginX),
      frame.marginY + (position[1]-25)/220 * (frame.height-2*frame.marginY)
    ]
  }
  function draw(fields,{graph=svg,interactive=!historical}={}) {
    const frame = graph===svg ? layout() : {width:560,height:190,marginX:76,marginY:28}
    graph.setAttribute('viewBox', '0 0 '+frame.width+' '+frame.height)
    graph.replaceChildren()
    const defs = element('defs',{})
    graph.append(defs)
    const colors = {email:'#7357b3', webhook:'#44796a', router:'#586781'}
    for (const name of ['email','webhook']) {
      const color = colors[name]
      const markerId=(graph===svg?'arrow-':'copied-arrow-')+name
      const marker = element('marker',{id:markerId,orient:'auto',markerUnits:'userSpaceOnUse',viewBox:'0 0 7 7',markerWidth:10,markerHeight:10,refX:6,refY:3.5})
      marker.append(element('path',{d:'M1 1 L5.8 3.5 L1 6',fill:'none',stroke:color,'stroke-width':1.3}))
      defs.append(marker)
      const [x,y] = canvasPosition(fields.router_pos,frame)
      const [u,v] = canvasPosition(fields[name+'_pos'],frame)
      const side = u >= x ? 1 : -1, x1=x+side*71,x2=u-side*73
      const group = diagramButton(name+'_path',fields[name+'_path'],interactive)
      group.style.setProperty('--wire',color)
      const d='M '+x1+' '+y+' C '+(x1+x2)/2+' '+y+' '+(x1+x2)/2+' '+v+' '+x2+' '+v
      const label=fields[name+'_path']
      const labelText=shortLabel(label,20)
      const labelWidth=labelText.length*6.7+16
      const labelX=(x1+x2)/2, labelY=(y+v)/2
      group.append(
        element('title',{},label),
        element('path',{d,fill:'none',stroke:'transparent','stroke-width':22}),
        element('path',{d,class:'wire','marker-end':'url(#'+markerId+')'}),
        element('rect',{x:labelX-labelWidth/2,y:labelY-10,width:labelWidth,height:20,rx:5,class:'wire-tag'}),
        element('text',{x:labelX,y:labelY+4,class:'wire-label'},labelText)
      )
      const note=!interactive ? -1 : doc.pending.findIndex(p=>p.edits.some(e=>e.target===name+'_path'))
      if (note!==-1) {
        const badgeX=labelX+labelWidth/2+3, badgeY=labelY-12
        group.append(element('circle',{cx:badgeX,cy:badgeY,r:9,class:'annotation-pin'}),
          element('text',{x:badgeX,y:badgeY+3.5,class:'pin-label'},String(note+1)))
      }
      if (interactive) group.onclick = () => {
        selectField(name+'_path')
        openToolbar({key:name+'_path',element:group})
      }
      graph.append(group)
    }
    for (const key of ['router','email','webhook']) {
      const [x,y] = canvasPosition(fields[key+'_pos'],frame)
      const g = diagramButton(key,fields[key],interactive)
      g.classList.add('node')
      g.style.setProperty('--wire',colors[key])
      g.setAttribute('transform','translate('+x+' '+y+')')
      const icon = graphIcon(key)
      for (const [attr,val] of Object.entries({x:-62,y:-10,width:20,height:20,color:colors[key]})) icon.setAttribute(attr,val)
      g.append(
        element('title',{},fields[key]),
        element('rect',{x:-71,y:-24,width:142,height:48,rx:8,class:'node-box'}),
        element('rect',{x:-66,y:-14,width:28,height:28,rx:5,fill:colors[key],'fill-opacity':0.1}),
        icon,element('text',{x:-31,y:-1,class:'node-title'},shortLabel(fields[key],14)),
        element('text',{x:-31,y:13,class:'node-key'},key)
      )
      if (interactive) g.onpointerdown = e => {
        if (e.button!==0) return
        const p=point(e)
        const [storedX,storedY]=fields[key+'_pos']
        drag={key,version:doc.version,x:storedX,y:storedY,dx:p.x-storedX,dy:p.y-storedY,fields}
        svg.setPointerCapture(e.pointerId)
      }
      graph.append(g)
    }
    if (graph===svg) scheduleReferenceHighlights()
  }
  function point(e) {
    const p=new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse())
    const {width,height,marginX,marginY}=layout()
    return {x:75+(p.x-marginX)*410/(width-2*marginX), y:25+(p.y-marginY)*220/(height-2*marginY)}
  }
  function fitGraph() {
    if (!doc || (historical || doc).artifact_id==='document' || drag || !svg.clientWidth) return
    const frame=layout()
    if (svg.getAttribute('viewBox')==='0 0 '+frame.width+' '+frame.height) return
    const fields=historical?.fields || Object.fromEntries(Object.keys(doc.fields).map(key=>[key,previewValue(key)]))
    draw(fields)
  }
  new ResizeObserver(fitGraph).observe(svg)
  svg.onpointermove = e => {
    if(!drag) return
    const p=point(e)
    drag.pos=[Math.max(75,Math.min(485,Math.round(p.x-drag.dx))),Math.max(25,Math.min(245,Math.round(p.y-drag.dy)))]
    draw({...drag.fields,[drag.key+'_pos']:drag.pos})
  }
  svg.onpointerup = async () => {
    if(historical || !drag) return
    const {key,x,y,pos,version}=drag;drag=null
    selectField(key)
    if(pos && Math.hypot(pos[0]-x,pos[1]-y)>3) {
      try {await stage(key+'_pos',pos,version)} catch(e) {report(e)}
      render()
    } else {
      const element=svg.querySelector('[data-target="'+key+'"]')
      openToolbar({key,element})
    }
  }
  svg.onpointercancel = () => {if(drag){drag=null;render()}}
  function scrollDiagramTargetIntoView(target) {
    if (Array.isArray(target) && targetRect(target)) return
    const stage=diagramStage(target)
    const left=stage.getBoundingClientRect().left
    const right=left+stage.clientWidth
    const label=targetRect(Array.isArray(target)?target[0]:target)
    if (label.left<left-1 || label.right>right+1) {
      stage.scrollLeft+=label.left-(left+right-label.width)/2
    }
  }
  function locateAnchor(anchor) {
    const target=referenceTarget(anchor)
    if (!target) return false
    const focus=target instanceof Range ? (anchor.key==='title' ? $('artifact-title') : $('body'))
      : Array.isArray(target) ? target[0] : target
    focus.focus?.({preventScroll:true})
    if (anchor.diagramId) scrollDiagramTargetIntoView(target)
    const rect=targetRect(target)
    const panel=scroll.getBoundingClientRect()
    scroll.scrollTop+=rect.top-panel.top-panel.height/3
    if (anchor.members && inlineCommentThreads().some(({reference})=>
      highlightKey(referenceAnchor(reference))===highlightKey(anchor))) openCommentPeek(anchor)
    scheduleReferenceHighlights()
    return true
  }
  return {
    fitGraph,
    get updates(){return hasAgentChanges()},
    get agentReviewReady(){return doc?.pending.some(proposal=>proposal.author && proposal.author!=='You') || false},
    get reviewingChanges(){return changeQueue.open},
    openChanges,
    updateReferences(numbers) {
      const edited=reviewDraft?.feedbackId
      if (edited && !chat.pendingFeedback().some(item=>item.id===edited)) closeReview()
      if (reviewDraft?.mode==='comment') {
        if (numbers) reviewText.value=renumberReferences(reviewText.value,numbers)
        reviewText.oninput()
        showReferencePicker()
        highlightReferences()
      }
      if (doc) {
        renderComments()
        renderCommentPeek()
        updateSuggestionActions()
        controls()
      }
      scheduleReferenceHighlights()
    },
    locateReference(reference) {
      if (changeQueue.open) closeChanges()
      closeCommentPeek()
      closeComments(false)
      if (historical) showVersion(null)
      return locateAnchor(referenceAnchor(reference))
    },
    get loaded(){return loaded},
    get exists() {return Boolean(doc)},
    get docId() {return doc?.doc_id || null},
    get panelState() {return reviewState.panelState},
    setPanelState(panelState) {saveReviewState({panelState})},
    get documentComments() {return doc?.comments || []},
    get importedTitle() {return doc?.fields.repo_markdown && doc.fields.title},
    get markdownTitle() {
      return !historical && doc?.artifact_id==='document' && (doc.version>1 || doc.fields.repo_markdown)
        ? doc.fields.title : null
    },
    refresh,
    get busy() {return editingRequests>0 || changeQueue.busy},
    get savingFeedback(){return feedbackRequests>0 || savingReview || savingText},
    get feedbackEditDirty(){return feedbackEditDirty()},
    focusFeedbackEdit,
    editFeedback,
    async bind(path) {
      nodeMove.cancel()
      documentCopy.close()
      repo=path; loaded=false; doc=null; target='body'; selected.clear(); refreshSequence++
      reviewState={previewedProposal:null,feedbackPreviews:[],fieldDrafts:{},panelState:null}
      reviewStateDocId=null
      renderedMarkdown=undefined
      changeQueue.reset()
      closeComments(false)
      root.classList.remove('reviewing-changes')
      closeHistoryMenu()
      liveScrollTop=0
      showVersion(null)
      closeReview()
      hideToolbar()
      changed()
      $('feedback').textContent=''
      $('document-update-status').textContent=''
      await refresh()
    },
    poll() {if (repo && !drag && !nodeMove.active && !changeQueue.busy && root.isConnected) refresh().catch(report)}
  }
}
