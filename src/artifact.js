import './document-review.css'
import {animateIn,prefersReducedMotion} from './motion.js'
import {mountDocumentSource} from './document-source.js'
import {mountDocumentNavigation} from './document-navigation.js'
import {mountDocumentHistory} from './document-history.js'
import { diagramEditSummary, documentDiagram, markdown, replaceDiagramStructure } from './markdown.js'
import { diagramElementInfo, fitDocumentDiagrams, isDiagramEditable, isFlowDiagram, mountDiagramMarquee, mountDiagramNodeMove } from './diagram.js'
import { openDiagramCanvasEditor } from './diagram-editor.js'
import { graphIcon } from './icons.js'
import { labelForHarness } from './harness-catalog.js'
import { mountChangeQueue } from './change-queue.js'
import { mountDocumentCopy } from './document-copy.js'
import { mountCitationCheck } from './citation-check.js'
import { preserveCitationCopy } from './document-citations.js'
import { referenceAnchor, referenceNumbers, referenceVersion, tokenFor } from './references.js'
import { part } from './dom.js'
import { mountArtifactFeedback } from './artifact-feedback.js'
import { isAddressedCommentReply, mountArtifactComments } from './artifact-comments.js'
import { materializeSelectionEdit, mountSelectionEditor, prepareInlineEdit, selectionEditOffset } from './artifact-inline-edit.js'
import { mountArtifactRenderer } from './artifact-render.js'
import { legacyArtifactKind, mountLegacyDiagram } from './legacy-artifact.js'
import { anchorRect, diagramStage, highlightKey, mountArtifactTargetLookup, readProseSelection, targetRect, targetRects } from './artifact-selection.js'

/** @param {{onNewChatForDocument?:(docId:string)=>unknown,onSwitchChat?:(sessionId:string)=>unknown,showUnsentFeedback?:(feedbackId?:string)=>void,showFeedbackComposer?:()=>void,showCodeEvidence?:{openDocumentSource?:Function,syncDocument?:Function}}} callbacks */
export function mountArtifact(root,invoke,sessionId,attachReference,chat,changed,trace,showChatTurn,callbacks={}) {
  const {onNewChatForDocument,onSwitchChat}=callbacks
  const callDocument=(name,args={})=>invoke(name,{docId:doc?.doc_id || undefined,...args})
  const $ = id => root.querySelector('#'+id)
  const listeners=new AbortController()
  const {signal}=listeners
  let repo, doc, target='body', selected=new Set(), base, scopeGeneration=0
  let refreshQueue=Promise.resolve(), refreshPending=false, pushingRefresh=false
  let loaded=false
  let reviewState={previewedProposal:null,feedbackPreviews:[],fieldDrafts:{},panelState:null,position:null}
  let reviewStateDocId=null
  let historical=null, liveReading, closedReading, readingUpdate=false
  let diagramEditor
  const historyButton=$('document-history')
  let editingRequests=0, feedbackRequests=0, savingText=false
  const encoder=new TextEncoder()
  const toolbar=$('selection-actions'), review=$('selection-review'), reviewText=$('selection-review-text')
  const scroll=root.querySelector('.scroll')
  preserveCitationCopy(scroll,signal)
  const proseSelection=()=>readProseSelection($('body'),$('artifact-title'))
  const referenceLayer=root.querySelector('.document-reference-layer')
  const changesButton=$('document-changes')
  const agentPreview=$('agent-suggestion-preview')
  const changeQueue=mountChangeQueue($('change-queue'),{
    invoke:callDocument,discardProposal,getDocument:()=>doc,onCommit:showCommittedVersion,
    onClose:showResult=>closeChanges(showResult && doc ? $('doc-title') : undefined),
    changed:controls,proposalActions,
  })
  let referenceFrame, anchorOriginFrame, highlightChangedBlocks=false
  const changedBlocks=new Set()
  let selectedDiagramParts=new Set()
  let marqueeParts=[], keyboardMove
  let anchor, reviewDraft, savingReview=false, readingPointer
  const anchorTargets=mountArtifactTargetLookup({
    body:$('body'),title:$('artifact-title'),getDocument:()=>doc,
    findLegacyTarget:key=>legacy.findTarget(key),
    isExactVersion:(version,key,preview)=>version===(historical?.version ?? doc.version) &&
      preview===passagePreview(key),
    isHistorical:()=>Boolean(historical),
    readVersion:version=>callDocument('read_version',{version}),
    onOriginLoaded() {
      if (signal.aborted || anchorOriginFrame!=null) return
      anchorOriginFrame=requestAnimationFrame(()=>{
        anchorOriginFrame=null
        comments.render()
        comments.renderPeek()
        scheduleReferenceHighlights()
      })
    },
  })
  const referenceTarget=anchorTargets.find
  const selectionEditor=mountSelectionEditor(root,{review,reviewText,scroll,referenceTarget})
  const composer=root.closest('.workspace-view').querySelector('.composer')
  const feedback=mountArtifactFeedback(composer,{
    chat,keepReading,showComposer:callbacks.showFeedbackComposer,save:saveCommentFeedback,
    onSave(saved) {
      window.getSelection().removeAllRanges()
      if (saved.replyToCommentId) callbacks.showUnsentFeedback?.(saved.id)
    },
    changed() {
      if (feedback.active) review.hidden=true
      else if (reviewDraft && !historical && !changeQueue.open && comments.panel.hidden && !comments.anchor) {
        review.hidden=false
        positionEditor()
      }
      syncDiagramSelection()
      controls()
    },
  })
  const legacy=mountLegacyDiagram($('graph'),{
    getDocument:()=>doc,getHistorical:()=>historical,getSelectedField:()=>target,
    getLiveFields:()=>Object.fromEntries(Object.keys(doc.fields).map(key=>[key,previewValue(key)])),
    onDraw:scheduleReferenceHighlights,
    onSelect(key,element,keyboard) {
      selectField(key)
      openToolbar({key,element})
      if (keyboard) $('selection-comment').focus()
    },
    onMove(key,position,version) {
      selectField(key)
      return stage(key+'_pos',position,version)
    },
    onError:error=>report(error),render,onDragEnd:flushRefresh,
  })
  const comments=mountArtifactComments(root,{
    getDocument:()=>doc,getHistorical:()=>historical,getChatThreads:()=>chat.commentThreads(),
    isBusy:()=>changeQueue.busy,isEditing:()=>editingRequests>0,
    beginEdit:()=>{editingRequests++},endEdit:()=>{editingRequests--},controls,
    beforeOpen() {
      closedReading ??= captureReading()
      cancelMarquee()
      nodeMove.cancel()
    },
    showPanel() {
      if (changeQueue.open) closeChanges()
      closedReading ??= captureReading()
      closeHistoryMenu()
      hideToolbar()
      review.hidden=true
    },
    showPeek() {
      hideToolbar()
      review.hidden=true
    },
    restoreReview({peek=false}={}) {
      if (!peek && !changeQueue.open) {
        fitDocumentDiagrams($('body'))
        restoreReading(closedReading,{rematch:true})
        closedReading=undefined
        animateIn(scroll)
      }
      review.hidden=!!historical || !reviewDraft || Boolean(feedback.active) ||
        (peek && (!comments.panel.hidden || changeQueue.open))
    },
    referenceTarget,locateAnchor,showChatTurn,openLink:url=>invoke('open_link',{url}),
    callDocument,refresh,trace,scheduleReferenceHighlights,setDocumentStatus,
    enqueue:chat.addFeedbackBatch,
    onQueued(count) {
      if (historical) showVersion(null)
      else comments.close(false)
      setDocumentStatus(count===1?'Comment queued in chat.':count+' comments queued in chat.')
      const unsent=$('document-unsent')
      if (unsent.getClientRects().length) unsent.focus({preventScroll:true})
      else callbacks.showUnsentFeedback?.()
    },
    reply(reference,docId) {
      if (suggestionEditDirty()) {focusFeedbackEdit();return}
      const {id,label,comment,excerpt,anchor,version,docPath,docTitle}=reference
      feedback.open('reply:'+id,{label:label || comment,excerpt,anchor,version,docId,docPath,docTitle,replyToCommentId:id},
        {targetLabel:comment})
    },
    focusReply:id=>{
      if (feedback.active?.context.replyToCommentId!==id) return false
      feedback.focus()
      return true
    },
    composingFeedback:()=>Boolean(feedback.active),
  })
  const documentRenderer=mountArtifactRenderer(root,{
    sessionId,onNewChatForDocument,onSwitchChat,hideToolbar,
    beforeBodyRender() {
      cancelMarquee()
      nodeMove.cancel()
    },
    drawLegacy:legacy.draw,scheduleReferenceHighlights,
  })
  const documentCopy=mountDocumentCopy(root,callDocument,{
    getVersion:()=>historical?.version ?? doc?.version,
    drawLegacy:legacy.drawCopy,
  })
  const citationCheck=mountCitationCheck(root,invoke,callbacks.showCodeEvidence,signal)
  const status=$('document-update-status')
  const report=e=>{ setDocumentStatus(String(e));trace('artifact.error',{error:String(e)}) }
  function saveReviewState(patch) {
    reviewState={...reviewState,...patch}
    const docId=doc?.doc_id || reviewStateDocId
    invoke('save_doc_review_state',{...(docId ? {docId} : {}),patch}).catch(()=>{})
  }
  async function loadReviewState(docId,canApply) {
    const stored=await invoke('read_doc_review_state',docId ? {docId} : {}).catch(()=>null)
    if (!canApply()) return
    reviewStateDocId=docId || stored?.docId || null
    reviewState={
      previewedProposal:stored?.previewedProposal ?? null,
      feedbackPreviews:Array.isArray(stored?.feedbackPreviews) ? stored.feedbackPreviews : [],
      fieldDrafts:stored?.fieldDrafts && typeof stored.fieldDrafts==='object' ? {...stored.fieldDrafts} : {},
      panelState:stored?.panelState ?? null,
      position:stored?.position ?? null,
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
  function captureReading() {
    const panel=scroll.getBoundingClientRect()
    if (!panel.height) return
    const top=scroll.scrollTop
    const blocks=[]
    if (top>0) {
      for (const {node,key} of documentRenderer.blocks) {
        const rect=node.getBoundingClientRect()
        if (rect.bottom>panel.top && rect.top<panel.bottom) blocks.push({node,key,top:rect.top})
      }
    }
    const stages=new Map([...$('body').querySelectorAll('[data-diagram-id]')].map(figure=>
      [figure.dataset.diagramType+':'+figure.dataset.diagramId,figure.querySelector('.workspace-diagram-stage')?.scrollLeft]))
    return {top,blocks,stages}
  }
  function restoreReading(reading,{rematch=false}={}) {
    if (!reading || !scroll.clientHeight) return
    const {top,blocks,stages}=reading
    for (const figure of $('body').querySelectorAll('[data-diagram-id]')) {
      const offset=stages.get(figure.dataset.diagramType+':'+figure.dataset.diagramId)
      const stage=figure.querySelector('.workspace-diagram-stage')
      if (stage && offset!=null && stage.scrollLeft!==offset) stage.scrollLeft=offset
    }
    for (const block of blocks) {
      const candidates=rematch ? documentRenderer.blocks.filter(({key})=>key===block.key) : []
      const node=block.node?.isConnected ? block.node : candidates.length===1 ? candidates[0].node : null
      if (node) {
        scroll.scrollTop+=node.getBoundingClientRect().top-block.top
        return
      }
    }
    if (scroll.scrollTop!==top) scroll.scrollTop=top
  }
  // Persist a few visible blocks, not absolute pixels. Match only unique
  // passages so a repeated or deleted paragraph cannot send us elsewhere.
  function rememberReading() {
    if (!doc?.doc_id || historical || !scroll.clientHeight || changeQueue.open || !comments.panel.hidden) return
    const reading=captureReading()
    if (!reading) return
    const {top,height}=scroll.getBoundingClientRect()
    const blocks=reading.blocks.filter(block=>block.key.length<=2048 &&
      documentRenderer.blocks.filter(entry=>entry.key===block.key).length===1)
      .sort((a,b)=>Math.abs(a.top-top-height/3)-Math.abs(b.top-top-height/3))
      .slice(0,3).map(block=>({key:block.key,offset:block.top-top}))
    const position=blocks.length ? {blocks} : null
    if (JSON.stringify(position)!==JSON.stringify(reviewState.position)) saveReviewState({position})
  }
  function restorePosition() {
    const saved=reviewState.position?.blocks
    if (!Array.isArray(saved) || !scroll.clientHeight) return
    const {top,height}=scroll.getBoundingClientRect()
    const blocks=saved.filter(block=>Number.isFinite(block?.offset)).map(({key,offset})=>
      ({key,node:null,top:top+Math.min(offset,height*0.7)}))
    restoreReading({blocks,top:0,stages:new Map()},{rematch:true})
  }
  function resumeReading(review,focusTarget) {
    if (historical) showVersion(null)
    comments.closePeek()
    comments.close(false)
    if (changeQueue.open && (!review || !doc?.pending.length)) closeChanges(focusTarget)
    if (!changeQueue.open) restorePosition()
    if (review && doc?.pending.length) openChanges({focusTarget})
    else {
      if (review) setDocumentStatus('There are no pending changes on this design.')
      if (!focusTarget) $('body').focus({preventScroll:true})
    }
  }
  scroll.addEventListener('scrollend',rememberReading,{signal})
  window.addEventListener('pagehide',rememberReading,{signal})
  function keepReading(update) {
    if (readingUpdate) return update()
    const reading=captureReading()
    readingUpdate=true
    try { return update() }
    finally {
      readingUpdate=false
      restoreReading(reading)
    }
  }
  function showBlockUpdates() {
    if (!scroll.clientHeight) return
    const panel=scroll.getBoundingClientRect()
    for (const block of changedBlocks) {
      const rect=block.getBoundingClientRect()
      if (!prefersReducedMotion() && rect.bottom>panel.top && rect.top<panel.bottom) {
        block.classList.remove('doc-block-updated')
        block.getAnimations().filter(animation=>animation.animationName==='doc-block-wash').forEach(animation=>animation.cancel())
        block.classList.add('doc-block-updated')
        block.addEventListener('animationend',()=>block.classList.remove('doc-block-updated'),{once:true})
      }
    }
    changedBlocks.clear()
  }
  function setDocumentStatus(message) {
    if (status.textContent!==message) keepReading(()=>{status.textContent=message})
  }
  function controls() {
    keepReading(updateControls)
  }
  function updateControls() {
    $('suggest').disabled=savingText || !!historical
    historyButton.disabled=editingRequests>0 || changeQueue.busy
    documentCopy.button.hidden=!(historical || doc?.is_committed)
    documentCopy.button.disabled=changeQueue.busy
    changesButton.hidden=!!historical || (!doc?.pending.length && !changeQueue.open)
    changesButton.disabled=editingRequests>0 || changeQueue.busy
    changesButton.setAttribute('aria-expanded',String(changeQueue.open))
    comments.sync()
    const move=activeMovePreview()
    const previewAction=$('apply-preview')
    previewAction.hidden=!!historical || changeQueue.open || !selected.size
    previewAction.disabled=editingRequests>0 || changeQueue.busy
    previewAction.textContent=move?'Review move':selected.size>1?'Review selected':'Review update'
    syncAgentPreview()
    const moving=keyboardMove || move
    $('diagram-move-preview').hidden=!moving || !!historical || changeQueue.open || !comments.panel.hidden
    const moveStatus=keyboardMove ? 'Use arrow keys to move '+keyboardMove.label+'. Enter opens the draft. Escape cancels.'
      : move ? 'Previewing move for '+move.label+'.' : ''
    if ($('diagram-move-status').textContent!==moveStatus) $('diagram-move-status').textContent=moveStatus
    $('diagram-move-undo').hidden=!move || !!keyboardMove
    $('diagram-move-undo').disabled=editingRequests>0
    changed()
    flushRefresh()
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
      movePreviews.set(proposal,change && 'position' in change && change.position ? {...change,id,parent:parent?.id,proposal} : null)
    }
    return movePreviews.get(proposal)
  }
  function rememberFeedbackPreviews() {
    const feedbackPreviews=[...selected].filter(id=>
      chat.pendingFeedback(doc.doc_id).some(item=>item.suggestion?.id===id))
    saveReviewState({feedbackPreviews})
  }
  function hasAgentChanges() {
    return doc?.pending.some(item=>item.id!==doc.initial_proposal_id &&
      (item.author && item.author!=='You')) || false
  }
  function syncAgentPreview() {
    const proposals=doc?.pending.filter(item=>selected.has(item.id) && item.author && item.author!=='You') || []
    agentPreview.hidden=!!historical || changeQueue.open || !comments.panel.hidden || !proposals.length
    if (agentPreview.hidden) return
    const shown=displayedPreviews()
    const rows=proposals.map(({id,author})=>{
      const source=author==='citation-upkeep' ? 'Citation upkeep' : labelForHarness(author)
      const mode=shown.has(id) ? 'Previewing suggestion ' : 'Selected suggestion '
      return {id,label:source+' · '+mode+id,canEnd:id!==doc.initial_proposal_id}
    })
    const key=JSON.stringify(rows)
    if (agentPreview.dataset.rows!==key) {
      agentPreview.dataset.rows=key
      agentPreview.replaceChildren(...rows.map(({id,label,canEnd})=>{
        const row=part('div','agent-suggestion-preview-row','')
        const discard=part('button','quiet','Discard suggestion '+id)
        discard.type='button'
        discard.onclick=()=>discardAgentPreview(id,discard)
        const actions=part('div','agent-preview-actions','')
        if (canEnd) {
          const end=part('button','quiet','End preview')
          end.type='button'
          end.setAttribute('aria-label','End preview of suggestion '+id)
          end.onclick=()=>{
            setProposalPreview(doc.pending.find(item=>item.id===id),false)
            setDocumentStatus('Preview closed. Suggestion '+id+' is still in Changes.')
            changesButton.focus({preventScroll:true})
          }
          actions.append(end)
        }
        actions.append(discard)
        row.append(part('span','',label),actions)
        return row
      }))
    }
    for (const button of agentPreview.querySelectorAll('button')) button.disabled=editingRequests>0 || changeQueue.busy
  }
  async function discardProposal(id) {
    const generation=scopeGeneration, docId=doc?.doc_id
    try {
      await callDocument('dismiss',{id})
      await refresh()
    } catch(error) {
      throw new Error('Could not finish discarding suggestion '+id+'. '+(error.message || String(error)))
    }
    if (generation!==scopeGeneration || (doc && doc.doc_id!==docId)) return
    const patch={}
    if (Number(reviewState.previewedProposal)===id) {
      patch.previewedProposal=doc?.pending.findLast(item=>selected.has(item.id) && item.author && item.author!=='You')?.id ?? null
    }
    if (reviewState.feedbackPreviews.includes(id)) {
      patch.feedbackPreviews=reviewState.feedbackPreviews.filter(item=>item!==id)
    }
    if (Object.keys(patch).length) saveReviewState(patch)
    setDocumentStatus('Suggestion '+id+' discarded.')
  }
  async function discardAgentPreview(id,button) {
    if (editingRequests || changeQueue.busy) return
    const restoreFocus=document.activeElement===button
    editingRequests++
    setDocumentStatus('')
    controls()
    try {
      await discardProposal(id)
    } catch(error) {
      report(error.message)
    } finally {
      editingRequests--
      controls()
      if (restoreFocus && !root.hidden && document.activeElement===document.body) {
        const focus=button.isConnected && !agentPreview.hidden ? button : $('doc-title')
        focus.focus({preventScroll:true})
      }
    }
  }
  function bodyChange(before,after) {
    const previous=before.split('\n'), next=after.split('\n')
    let start=0
    while (start<next.length && previous[start]===next[start]) start++
    let oldEnd=previous.length, newEnd=next.length
    while (oldEnd>start && newEnd>start && previous[oldEnd-1]===next[newEnd-1]) {oldEnd--;newEnd--}
    return {start,before:previous.slice(start,oldEnd).join('\n'),after:next.slice(start,newEnd).join('\n')}
  }
  /** @param {{proposals?:number[],focusTarget?:HTMLElement}} options */
  function openChanges({proposals,focusTarget}={}) {
    if (editingRequests || legacy.dragging || !doc) return
    cancelMarquee()
    nodeMove.cancel()
    comments.closePeek()
    comments.close(false)
    closeHistoryMenu()
    if (historical) showVersion(null)
    hideToolbar()
    review.hidden=true
    rememberReading()
    closedReading ??= captureReading()
    root.classList.add('reviewing-changes')
    changeQueue.show(proposals,focusTarget)
    animateIn($('change-queue'))
    controls()
    trace('artifact.changes_opened',{version:doc.version})
  }
  function closeChanges(focusTarget) {
    changeQueue.hide()
    root.classList.remove('reviewing-changes')
    fitDocumentDiagrams($('body'))
    restoreReading(closedReading,{rematch:true})
    closedReading=undefined
    showBlockUpdates()
    animateIn(scroll)
    review.hidden=!!historical || !reviewDraft || Boolean(feedback.active)
    controls()
    const focus=focusTarget || (changesButton.hidden ? historyButton : changesButton)
    focus.focus({preventScroll:true})
    scheduleReferenceHighlights()
  }
  async function showCommittedVersion(version) {
    highlightChangedBlocks=true
    const hadPreview=selected.size>0
    selected.clear()
    saveReviewState({previewedProposal:null,feedbackPreviews:[]})
    await refresh()
    if (hadPreview) render()
    setDocumentStatus('Version '+version+(doc?.fields.repo_markdown ? ' committed locally.' : ' saved.'))
    if (changeQueue.open) closeChanges($('doc-title'))
    trace('artifact.changes_commit_view',{version})
  }
  changesButton.onclick=()=>changeQueue.open ? closeChanges() : openChanges()
  const documentHistory=mountDocumentHistory(root,{
    invoke:callDocument,getCurrent:()=>doc,getViewed:()=>historical,
    busy:()=>Boolean(editingRequests || legacy.dragging || nodeMove.active || changeQueue.busy),
    beforeOpen:comments.closePeek,view:showVersion,restore:restoreDocument,trace,
    returnToLatest() {
      if (changeQueue.open) closeChanges()
      if (historical) showVersion(null)
    },
  })
  const closeHistoryMenu=documentHistory.closeMenu
  const navigation=mountDocumentNavigation(root,signal)
  const documentSource=mountDocumentSource(root,{
    getDraft:()=>getFieldDraft('source'),
    writeDraft(docId,value) { if (doc?.doc_id===docId) setFieldDraft('source',value) },
    clearDraft(docId) { if (doc?.doc_id===docId) clearFieldDraft('source') },
    stage(context,fields,operation) {
      return stageDocumentRevision(fields,context,operation)
    },
    reviewProposal(id) { if (id) openChanges() },
  })
  $('document-edit-source').onclick=()=>{
    if (!doc || historical || editingRequests || changeQueue.open || nodeMove.active || !comments.panel.hidden) return
    hideToolbar()
    comments.closePeek()
    const initial=draftProposalId()
    const title=initial ? previewValue('title') : doc.fields.title
    const body=initial ? previewValue('body') : doc.fields.body
    documentSource.open({docId:doc.doc_id,currentVersion:doc.version,initial,title,body})
  }

  async function stageDocumentRevision(fields,{docId,base,initial=null},operation=crypto.randomUUID()) {
    if (!doc || doc.doc_id!==docId || !repo) throw new Error('Return to the document before saving changes.')
    if (!fields.length) throw new Error('The document already matches this version.')
    editingRequests++
    controls()
    try {
      const edits=fields.map(([target,value])=>({target,value}))
      const receipt=await callDocument('suggest',{base,op:operation,edits,...(initial?{draft:initial}:{})})
      if (doc.doc_id!==docId) return null
      selected.clear()
      selected.add(receipt.proposal_id)
      saveReviewState({previewedProposal:receipt.proposal_id,feedbackPreviews:[]})
      highlightChangedBlocks=true
      await refresh()
      return receipt.proposal_id
    } finally {
      editingRequests--
      controls()
    }
  }

  async function restoreDocument(snapshot) {
    const fields=Object.entries(snapshot.fields).filter(([key,value])=>
      key!=='repo_markdown' && JSON.stringify(doc.fields[key])!==JSON.stringify(value))
    const id=await stageDocumentRevision(fields,{docId:doc.doc_id,base:doc.version})
    if (id) {
      showVersion(null)
      openChanges()
    }
  }

  function showVersion(snapshot) {
    if (snapshot) feedback.close()
    if (changeQueue.open) closeChanges()
    citationCheck.close()
    comments.closePeek()
    comments.close(false)
    navigation.cancelReveal()
    if (!historical && snapshot) liveReading=captureReading()
    keepReading(()=>{
      historical=snapshot
      root.classList.toggle('viewing-history',!!historical)
      documentHistory.render(historical)
      status.hidden=!!historical
      review.hidden=!!historical || !reviewDraft
      hideToolbar()
      if (doc) render()
    })
    if (historical) scroll.scrollTop=0
    else if (liveReading) {
      restoreReading(liveReading,{rematch:true})
      liveReading=undefined
    }

  }
  function reviewPreviewsInChanges() {
    return doc?.artifact_id==='document' && (selected.size>1 ||
      doc.pending.some(proposal=>selected.has(proposal.id) && proposal.base!==doc.version))
  }
  function displayedPreviews() {
    if (!reviewPreviewsInChanges()) return selected
    const initial=draftProposalId()
    return new Set(initial?[initial]:[])
  }
  function passagePreview(key) {
    if (historical) return undefined
    const previews=displayedPreviews()
    if (!previews.size) return undefined
    return doc.pending.filter(proposal=>previews.has(proposal.id) && proposal.edits.some(edit=>edit.target===key))
      .map(proposal=>proposal.id).join(', ') || undefined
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
    legacy.selectField(key)
  }
  $('value').oninput = () => setFieldDraft(target,{base,text:$('value').value})
  function refresh(forceSwitch=false,background=false) {
    const generation=scopeGeneration
    const applied=refreshQueue.catch(()=>{}).then(()=>applySnapshot(forceSwitch,generation,background))
    refreshQueue=applied
    return applied
  }
  function invalidate() {
    refreshPending=true
    flushRefresh()
  }
  function backgroundRefreshBlocked() {
    return !repo || !root.isConnected || legacy.dragging || nodeMove.active || editingRequests || changeQueue.busy
  }
  function flushRefresh() {
    if (signal.aborted || !refreshPending || pushingRefresh || backgroundRefreshBlocked()) return
    refreshPending=false
    pushingRefresh=true
    refresh(false,true).catch(report).finally(()=>{
      pushingRefresh=false
      flushRefresh()
    })
  }
  async function applySnapshot(forceSwitch,generation,background) {
    const canApply=()=>{
      if (generation!==scopeGeneration || signal.aborted) return false
      if (background && backgroundRefreshBlocked()) {
        refreshPending=true
        return false
      }
      return true
    }
    if (!canApply()) return
    if (!loaded && reviewStateDocId===null) await loadReviewState(null,canApply)
    if (!canApply()) return
    const hasLocalDraft=Boolean(diagramEditor?.open) || Object.keys(reviewState.fieldDrafts || {}).length > 0
    const result = await invoke('snapshot',{hasLocalDraft})
    if (!canApply()) return
    const switchedDoc=Boolean(result?.doc_id && doc?.doc_id && result.doc_id!==doc.doc_id)
    if (result?.doc_id && (switchedDoc || forceSwitch || reviewStateDocId!==result.doc_id)) {
      if (switchedDoc) rememberReading()
      await loadReviewState(result.doc_id,canApply)
      if (!canApply()) return
    }
    const unchanged=!forceSwitch && !switchedDoc && loaded && JSON.stringify(result)===JSON.stringify(doc)
    const firstSnapshot=!doc || switchedDoc || forceSwitch
    if (!unchanged) doc=result
    chat.reconcileSuggestions(new Set(doc?.pending.map(item=>item.id)),feedback.text,doc?.doc_id || null)
    if (unchanged) return
    loaded=true
    if (switchedDoc) {
      feedback.close()
      diagramEditor?.close()
      nodeMove.cancel()
      documentSource.close()
      documentCopy.close()
      citationCheck.close()
      selected.clear()
      target='body'
      documentRenderer.reset()
      changeQueue.reset()
      comments.close(false)
      comments.closePeek()
      root.classList.remove('reviewing-changes')
      closeHistoryMenu()
      liveReading=closedReading=undefined
      scroll.scrollTop=0
      showVersion(null)
      closeReview()
      hideToolbar()
      setDocumentStatus('')
    }
    trace('artifact.snapshot',{artifact:result?.artifact_id || null,docId:result?.doc_id || null,version:result?.version,pending:result?.pending.map(p=>p.id)})
    if (!doc) { feedback.close(); citationCheck.sync(null); selected.clear(); closeHistoryMenu(); hideToolbar(); closeReview(); changed(); return }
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
    if (firstSnapshot) restorePosition()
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
    const {initial, previous, feedbackId, makeReference, operation=crypto.randomUUID()}=options
    editingRequests++
    feedbackRequests++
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
      chat.saveFeedback(makeReference ? makeReference(proposal) : suggestionReference(proposal),feedbackId)
      rememberFeedbackPreviews()
      highlightChangedBlocks=true
      try { await refresh() } catch(error) { report(error);return }
      setDocumentStatus('Suggestion ready for review.')
    } finally {
      editingRequests--
      feedbackRequests--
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
  /** @param {{key:string,quote?:string,visual?:{index:number,alt:string},range?:Range,element?:Element,diagram?:{diagramId:string,elementKind?:string,elementId?:string,label?:string,members?:object[],endpoints?:string}}} selection */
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
      const text=range?.toString() || element.textContent
      const review=anchorTargets.capture(key,start,text,doc.version,passagePreview(key))
      anchor={...anchor,start,text,...(review ? {review} : {})}
    } else if (doc.artifact_id!=='document' || key==='title') {
      anchor.text=previewValue(key)
    } else {
      anchor=null
    }
    const kind=doc.artifact_id==='document' ? 'Document' : legacyArtifactKind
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
    const kind=doc?.artifact_id==='document' ? 'Document' : legacyArtifactKind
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
      anchor,version:proposal.base,
      ...(doc?.doc_id ? {docId:doc.doc_id} : {}),
      ...(doc?.file_path ? {docPath:doc.file_path} : {}),
      ...(doc?.fields?.title ? {docTitle:doc.fields.title} : {}),
      suggestion:{id:proposal.id,label:'Suggestion '+proposal.id+' · '+(diagram
        ? (diagram.elementKind==='node'?'Node':'Edge')+' label' : fields.join(', ')),detail,
        ...(editable?{editable}:{})},
    }
  }
  /** @param {{diagramId:string,elementKind?:string,elementId?:string,endpoints?:string,members?:Array<object>}} diagram */
  function diagramLocation(diagram) {
    const {diagramId,elementKind,elementId,endpoints,members}=diagram
    return 'diagram '+diagramId+', '+(members ? 'group of '+members.length+' components'
      : elementKind+' '+elementId+(endpoints ? ' ('+endpoints+')' : ''))
  }
  function diagramMember(element,diagram) {
    const {diagramKind:kind,diagramElement:id}=element.dataset
    const definition=diagramElementInfo(diagram,kind,id)
    return {kind,id,label:definition?.label ?? element.dataset.diagramLabel ?? '',
      ...(definition?.from && definition.to?{from:definition.from,to:definition.to}:{})}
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
  function canEditDiagram() {
    return !historical && !root.hidden && !editingRequests && !diagramEditor?.open && review.hidden &&
      !changeQueue.open && comments.panel.hidden
  }
  const nodeMove=mountDiagramNodeMove($('body'),{
    signal,
    prepare(node) {
      if (!canEditDiagram()) return null
      return diagramSelection(node)
    },
    started({diagram},keyboard,node) {
      cancelMarquee()
      comments.closePeek()
      hideToolbar()
      if (keyboard) {
        keyboardMove=diagram
        controls()
        navigation.revealTarget(node,{horizontalOnly:true,immediate:true})
      }
    },
    preview(node,keyboard) {
      if (keyboard) navigation.revealTarget(node,{horizontalOnly:true,immediate:true})
      scheduleReferenceHighlights()
    },
    ended() {
      if (keyboardMove) {
        keyboardMove=null
        controls()
      }
      scheduleReferenceHighlights()
      queueMicrotask(flushRefresh)
    },
    commit({element,diagram},position) {
      editDiagramCanvas(element,{kind:'node',id:diagram.elementId,position})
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
      setDocumentStatus('Move undone.')
      referenceTarget({artifact:'document',key:'body',...move})?.focus({preventScroll:true})
    } catch(error) {
      setDocumentStatus(error.message || String(error))
    } finally {
      editingRequests--
      controls()
    }
  }
  $('selection-move').onclick=()=>{
    if (anchor) nodeMove.start(anchor.element)
  }
  const cancelMarquee=mountDiagramMarquee($('body'),{
    allowed:()=>!nodeMove.active && !historical && !root.hidden && review.hidden && !changeQueue.open && comments.panel.hidden,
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
  function syncDiagramSelection() {
    const parts=new Set(marqueeParts)
    function add(target) {
      if (Array.isArray(target)) for (const part of target) parts.add(part)
      else if (target) parts.add(target)
    }
    if (anchor?.diagram && anchor.element.isConnected) add(anchor.parts || anchor.element)
    const draftAnchor=feedback.active?.context.anchor || (!review.hidden && reviewDraft?.context.anchor)
    if (!changeQueue.open && comments.panel.hidden && draftAnchor?.diagramId) {
      add(referenceTarget(draftAnchor))
    }
    if (!historical && comments.anchor?.diagramId) add(referenceTarget(comments.anchor))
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
    if (historical || !anchor || root.hidden || readingPointer!==undefined) return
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
  function positionEditor() {
    if (historical || review.hidden || root.hidden || !reviewDraft) return
    selectionEditor.position(reviewDraft)
  }
  function openToolbar(item) {
    comments.closePeek()
    anchor=item
    syncDiagramSelection()
    const context=$('selection-context')
    const members=item.diagram?.members
    context.hidden=!members && (!item.diagram || !item.element.hasAttribute('data-diagram-truncated'))
    context.textContent=members?members.length+' components selected':context.hidden?'':item.diagram.label
    const reviewOnly=item.element.closest('.workspace-diagram[data-diagram-editable="false"]')!==null
    $('selection-add').hidden=!!members && !reviewOnly
    $('selection-suggest').hidden=!!members || reviewOnly
    $('selection-move').hidden=reviewOnly || item.diagram?.elementKind!=='node' || !canEditDiagram()
    $('selection-add').lastChild.textContent=feedback.active?'Add to comment':'Add to chat'
    const wasHidden=toolbar.hidden
    positionToolbar()
    if (wasHidden && !toolbar.hidden) animateIn(toolbar)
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
    if (feedback.active) attachReference(context,feedback.input)
    else attachReference(context)
  }
  document.addEventListener('selectionchange',()=>{
    if (readingPointer!==undefined || historical || root.hidden || !root.isConnected || reviewDraft?.inline || doc?.artifact_id!=='document') return
    const selection=proseSelection()
    if (selection) openToolbar(selection)
    else if (anchor?.range) hideToolbar()
  },{signal})
  root.addEventListener('pointerdown',event=>{
    if (keyboardMove) nodeMove.cancel()
    if (event.button===0 && event.target.closest('#body,#artifact-title') &&
      !event.target.closest('.workspace-diagram,button,a,img') && !historical) {
      readingPointer=event.pointerId
      hideToolbar()
    }
    if (!toolbar.contains(event.target) && !event.target.closest('#body,#artifact-title')) hideToolbar()
  })
  function finishReadingPointer(event) {
    if (event.pointerId!==readingPointer) return
    readingPointer=undefined
    const selection=event.type==='pointerup' && !reviewDraft?.inline && proseSelection()
    if (selection) openToolbar(selection)
  }
  document.addEventListener('pointerup',finishReadingPointer,{signal})
  document.addEventListener('pointercancel',finishReadingPointer,{signal})
  document.addEventListener('pointerdown',event=>{
    if (comments.anchor && event.target instanceof Element && !comments.peek.contains(event.target) &&
      !feedback.panel.contains(event.target) && !event.target.closest('.document-comment-marker')) comments.closePeek()
  },{signal})
  function positionReviewControls() {
    positionToolbar()
    positionEditor()
    comments.positionPeek()
  }
  function feedbackTarget(reference) {
    const anchor=referenceAnchor(reference)
    const edit=reference.suggestion?.editable
    const replacementTarget=()=>{
      const {review,offsetVersion,offsetPreview,...location}=anchor
      return referenceTarget({...location,text:edit.replacement})
    }
    if (anchor && edit?.mode==='suggest' && displayedPreviews().has(reference.suggestion.id)) {
      return edit.replacement ? replacementTarget() : null
    }
    const original=referenceTarget(anchor)
    if (original || !edit) return original
    if (anchor && edit.mode==='suggest' && edit.replacement) {
      return replacementTarget()
    }
    if (doc.artifact_id!=='document') return legacy.findTarget(edit.key)
    return null
  }
  function editFeedbackAt(event) {
    if (event.detail!==1 || !window.getSelection().isCollapsed) return false
    const target=event.target.closest('[data-diagram-element]')
    let group
    const hit=chat.pendingFeedback(doc.doc_id).find(reference=>{
      if (reference.replyToCommentId || (!reference.comment && !reference.suggestion?.editable)) return false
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
  let referenceTargets=[], referenceDirty=true
  const referenceWidths=new WeakMap()
  function resolveDocumentReferences() {
    referenceDirty=false
    referenceTargets=[]
    if (!root.isConnected || root.hidden || !doc || !comments.panel.hidden || changeQueue.open) return
    syncDiagramSelection()
    const anchors=new Map()
    const peekKey=comments.anchor && highlightKey(comments.anchor)
    const markedComments=new Set([
      ...(doc.addressed_comments || []).filter(item=>isAddressedCommentReply(item) || (!item.author && !item.reply))
        .map(item=>item.comment_id),
      ...Object.keys(doc.reopened_comments || {}),
    ])
    const openThreads=historical ? [] : comments.openThreads()
    const pending=new Set(chat.pendingFeedback().map(reference=>reference.id))
    for (const reference of historical ? [] : chat.visibleReferences()) {
      if (reference.replyToCommentId) continue
      if (reference.docId && doc.doc_id && reference.docId!==doc.doc_id) continue
      if (reference.comment && !pending.has(reference.id) && markedComments.has(reference.id)) continue
      const anchor=referenceAnchor(reference)
      if (!anchor) continue
      const draft=pending.has(reference.id) && (reference.comment || reference.suggestion?.editable)
      const key=highlightKey(anchor)
      if (!anchors.has(key)) anchors.set(key,{target:draft?feedbackTarget(reference):referenceTarget(anchor),references:[]})
      const group=anchors.get(key)
      if (!group.target && draft) group.target=feedbackTarget(reference)
      group.references.push({reference,draft})
    }
    for (const {reference} of openThreads) {
      const anchor=referenceAnchor(reference)
      if (!anchor) continue
      const key=highlightKey(anchor)
      if (!anchors.has(key)) anchors.set(key,{target:referenceTarget(anchor),references:[]})
    }
    if (peekKey && (!comments.anchor.diagramId || historical) && !anchors.has(peekKey)) {
      anchors.set(peekKey,{target:referenceTarget(comments.anchor),references:[]})
    }
    const markers=new Map()
    for (const {reference,answered} of comments.threads()) {
      const anchor=referenceAnchor(reference)
      if (!anchor) continue
      const key=highlightKey(anchor)
      const group=markers.get(key)
      markers.set(key,{anchor,reference,count:(group?.count || 0)+1,answered:answered && (group?.answered ?? true)})
    }
    const prior=new Map([...referenceLayer.children].map(node=>[node.dataset.overlayKey,node]))
    referenceTargets=[
      ...[...anchors].map(([key,{target,references}])=>({key,target,references})),
      ...[...markers].map(([key,marker])=>({key:'comment:'+key,target:referenceTarget(marker.anchor),marker})),
    ].filter(entry=>entry.target).map(entry=>({...entry,stage:entry.target instanceof Range ? null : diagramStage(entry.target),nodes:new Map(),prior}))
  }

  function measureDocumentReferences(stage=null) {
    if (referenceDirty && stage) return
    const full=referenceDirty
    if (full) resolveDocumentReferences()
    const panel=scroll.getBoundingClientRect()
    const left=scroll.scrollLeft-panel.left, top=scroll.scrollTop-panel.top
    const width=scroll.clientWidth
    const layouts=[]
    const nodeFor=(entry,key,tag,className)=>{
      let node=entry.nodes.get(key) || entry.prior?.get(key)
      if (!node || node.localName!==tag) {
        node=part(tag,className,'')
        node.dataset.overlayKey=key
      }
      return node
    }
    // Measure targets before touching the overlays, including targets outside the viewport.
    const measured=referenceTargets.filter(entry=>!stage || entry.stage===stage).map(entry=>({
      entry,boxes:targetRects(entry.target).filter(rect=>rect.width>0 && rect.height>0),
      rect:entry.marker ? targetRect(entry.target) : null,
    }))
    for (const {entry,boxes,rect} of measured) {
      const {key,marker,references}=entry
      const nodes=new Map()
      const put=(id,tag,cls)=>{
        const node=nodeFor(entry,id,tag,cls)
        nodes.set(id,node)
        return node
      }
      if (marker && rect?.width && rect.height) {
        const {anchor,reference,count,answered}=marker
        const node=put(key,'button','document-comment-marker')
        node.type='button'
        node.dataset.commentAnchor=highlightKey(anchor)
        node.dataset.referenceId=reference.id
        node.setAttribute('aria-haspopup','dialog')
        node.setAttribute('aria-controls','comment-peek')
        node.setAttribute('aria-expanded',String(node.dataset.commentAnchor===(comments.anchor && highlightKey(comments.anchor))))
        const label=answered?'addressed comment':'comment'
        node.title=count===1?'Read '+label:'Read '+count+' '+label+'s'
        node.setAttribute('aria-label',node.title+' on '+(reference.excerpt || 'document'))
        node.onclick=()=>comments.openPeek(anchor)
        if (node.dataset.count!==String(count)) {
          node.dataset.count=String(count)
          node.replaceChildren(graphIcon('chat'))
          if (count>1) node.append(String(count))
          referenceWidths.delete(node)
        }
        layouts.push({pins:[node],x:rect.right+left+6,y:rect.top+top-4})
      } else if (!marker && boxes.length) {
        for (const [index,box] of boxes.entries()) {
          const node=put('mark:'+key+':'+index,'span','document-reference-highlight')
          node.setAttribute('aria-hidden','true')
          Object.assign(node.style,{left:box.left+left+'px',top:box.top+top+'px',width:box.width+'px',height:box.height+'px'})
        }
        const pins=references.map(({reference,draft})=>{
          const node=put('badge:'+reference.id,draft?'button':'span','document-reference-badge'+(draft?' document-feedback-badge':''))
          const label=String(reference.number)
          if (node.textContent!==label) {
            node.textContent=label
            referenceWidths.delete(node)
          }
          if (draft) {
            node.type='button'
            node.dataset.referenceId=reference.id
            node.title=reference.comment?'Edit unsent comment':'Edit unsent suggestion'
            node.setAttribute('aria-label',node.title+' ['+label+']'+(reference.excerpt?' on '+reference.excerpt:''))
            node.onclick=()=>editFeedback(reference)
          } else node.setAttribute('aria-hidden','true')
          return node
        })
        layouts.push({pins,x:boxes[0].right+left-5,y:boxes[0].top+top-9})
      }
      if (!full) for (const [id,node] of entry.nodes) if (nodes.get(id)!==node) node.remove()
      for (const node of nodes.values()) if (node.parentNode!==referenceLayer) referenceLayer.append(node)
      entry.nodes=nodes
      entry.prior=null
    }
    if (full) {
      const keep=new Set(referenceTargets.flatMap(({nodes})=>[...nodes.values()]))
      for (const node of [...referenceLayer.children]) {
        if (!keep.has(node)) node.remove()
      }
    }
    for (const {pins} of layouts) {
      for (const pin of pins) if (!referenceWidths.has(pin)) referenceWidths.set(pin,pin.offsetWidth)
    }
    for (const {pins,x,y} of layouts) {
      let right=x
      for (const pin of pins) {
        const size=referenceWidths.get(pin)
        pin.style.left=Math.max(2,Math.min(right,width-size-4))+'px'
        pin.style.top=y+'px'
        right+=size+2
      }
    }
  }
  function scheduleReferenceGeometry() {
    if (!signal.aborted && referenceFrame==null) referenceFrame=requestAnimationFrame(()=>{
      referenceFrame=null
      measureDocumentReferences()
      positionReviewControls()
    })
  }
  function scheduleReferenceHighlights() {
    referenceDirty=true
    scheduleReferenceGeometry()
  }
  const resizeReview=new ResizeObserver(()=>{
    fitDocumentDiagrams($('body'))
    scheduleReferenceGeometry()
  })
  resizeReview.observe(scroll)
  resizeReview.observe(root.querySelector('article'))
  $('body').addEventListener('load',scheduleReferenceGeometry,{capture:true,signal})
  $('body').addEventListener('citation-layout',scheduleReferenceGeometry,{signal})
  document.fonts.addEventListener('loadingdone',()=>{
    for (const pin of referenceLayer.children) referenceWidths.delete(pin)
    scheduleReferenceGeometry()
  },{signal})
  const resizeControls=new ResizeObserver(positionReviewControls)
  resizeControls.observe(review)
  resizeControls.observe(comments.peek)
  scroll.addEventListener('scroll',event=>{
    if (event.target.matches('.workspace-diagram-stage')) measureDocumentReferences(event.target)
    positionReviewControls()
  },{capture:true,signal})
  toolbar.addEventListener('mousedown',event=>event.preventDefault())
  function suggestionEditDirty() {
    if (!reviewDraft?.feedbackId) return false
    const pending=chat.pendingFeedback().find(item=>item.id===reviewDraft.feedbackId)
    if (!pending) return false
    return reviewText.value!==reviewDraft.originalValue
  }
  function feedbackEditDirty() {
    return feedback.editingSaved || suggestionEditDirty()
  }
  function focusFeedbackEdit() {
    if (feedback.editingSaved) {
      keepReading(()=>callbacks.showFeedbackComposer?.())
      feedback.focus()
      return
    }
    if (!reviewDraft?.feedbackId) return
    comments.closePeek()
    if (changeQueue.open) closeChanges()
    comments.close(false)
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
    if (editingFeedback) changed()
  }
  /** @param {{keyPressed?:string,text?:string,inline?:boolean,reportFailure?:boolean}} options */
  function openInline(item,options={}) {
    const {keyPressed,text,inline=true,reportFailure=true}=options
    if (historical || savingReview || changeQueue.open || !comments.panel.hidden) return false
    if (reviewDraft && !review.hidden &&
      (feedbackEditDirty() || (reviewDraft.inline && reviewText.value!==reviewDraft.originalValue))) {
      reviewText.focus({preventScroll:true})
      return true
    }
    const {key,diagram}=item
    const context=reference(item)
    const initial=draftProposalId()
    const displayed=previewValue(key)
    const source=initial ? displayed : doc.fields[key]
    const {draft,value,error}=prepareInlineEdit(item,{source,displayed,references:documentRenderer.references,
      context,initial,version:doc.version,inline,matchingSourceLine:documentRenderer.matchingSourceLine})
    if (error) {
      if (reportFailure || diagram) setDocumentStatus(error)
      return false
    }
    setDocumentStatus('')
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
    feedback.close()
    draft.anchorOffset=selectionEditOffset(draft.anchor,scroll)
    hideToolbar()
    reviewDraft={...draft,originalValue:value}
    selectionEditor.show(reviewDraft,value,draft.key==='body' && doc.artifact_id==='document')
    syncDiagramSelection()
    positionEditor()
    reviewText.focus({preventScroll:true})
  }
  function editFeedback(reference) {
    if (!doc || (reference.docId && reference.docId!==doc.doc_id) || savingReview || !chat.canEditFeedback(reference.id)) return
    if (suggestionEditDirty()) {focusFeedbackEdit();return}
    if (reference.comment) {
      const thread=reference.replyToCommentId && comments.thread(reference.replyToCommentId)
      const version=referenceVersion(reference)
      const warning=referenceAnchor(reference) && !feedbackTarget(reference)
        ? 'The passage changed. This note keeps its original quote and version.'
        : version && version!==(historical?.version ?? doc.version) ? 'On Version '+version : ''
      feedback.open('feedback:'+reference.id,reference,{feedbackId:reference.id,text:reference.comment,
        targetLabel:thread?.reference.comment,warning})
      return
    }
    comments.closePeek()
    if (changeQueue.open) closeChanges()
    comments.close(false)
    if (historical) showVersion(null)
    if (reviewDraft?.feedbackId===reference.id && !review.hidden) {
      reviewText.focus({preventScroll:true})
      return
    }
    const resolved=feedbackTarget(reference)
    const range=resolved instanceof Range ? resolved : null
    const parts=Array.isArray(resolved) ? resolved : undefined
    if (parts) navigation.revealTarget(parts,{horizontalOnly:true,immediate:true})
    const element=range ? range.startContainer.parentElement : parts?.[0] || resolved || $('doc-title')
    const key=referenceAnchor(reference)?.key || 'body'
    if (resolved) {
      const rect=anchorRect({element,range,parts}) || targetRect(element)
      const panel=scroll.getBoundingClientRect()
      if (rect.bottom>panel.bottom || rect.top<panel.top) scroll.scrollTop+=rect.top-panel.top-panel.height/3
    }
    const common={feedbackId:reference.id,quote:reference.excerpt,anchor:{element,range,parts},context:reference}
    const {suggestion}=reference
    const previous=doc.pending.find(proposal=>proposal.id===suggestion?.id && proposal.author==='You')
    const edit=suggestion?.editable
    if (!previous || !edit) {
      setDocumentStatus('This suggestion is no longer available to edit.')
      return
    }
    const source=previous.edits.find(entry=>entry.target===edit.key)?.value
    if (typeof source!=='string') return
    const {mode,start,replacement,inlineText,sourceLength}=edit
    showReview({...common,mode,key:edit.key,start,source,previous,version:previous.base,inlineText,
      replaceLength:sourceLength ?? replacement?.length},mode==='suggest' || mode==='diagram'?replacement:source)
  }
  $('selection-comment').onclick=()=>{
    if (!anchor || savingReview) return
    if (suggestionEditDirty()) {focusFeedbackEdit();return}
    const context=anchor.context || reference(anchor)
    const key=JSON.stringify([context.docId,context.version,context.anchor])
    hideToolbar()
    feedback.open(key,context)
  }
  $('selection-suggest').onclick=()=>openReview('suggest')
  reviewText.oninput=()=>{
    if (!reviewDraft) return
    const {mode,key,version,feedbackId}=reviewDraft
    if (reviewDraft.inline || mode==='diagram') {
      $('selection-save').disabled=(mode==='diagram'?reviewText.value.trim():reviewText.value)===reviewDraft.originalValue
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
  function saveCommentFeedback(context,value,feedbackId=undefined) {
    const comment=value.trim()
    if (context.replyToCommentId && !feedbackId) {
      const thread=comments.thread(context.replyToCommentId)
      if (!thread?.shared || thread.resolution || historical) throw new Error('This comment is no longer open for replies.')
    }
    if (context.replyToCommentId && encoder.encode(comment).length>4000) {
      throw new Error('Reply is too long. Shorten it and try again.')
    }
    const missing=referenceNumbers(comment).find(number=>!chat.draftReferences().some(item=>item.number===number))
    if (missing!==undefined) {
      throw new Error('Reference '+tokenFor(missing)+' is unavailable. Remove it or choose a reference to insert.')
    }
    return chat.saveFeedback({...context,comment},feedbackId)
  }
  $('selection-save').onclick=async()=>{
    if (!reviewDraft || savingReview) return
    const draft=reviewDraft
    const {mode,key,quote,version,initial,context,feedbackId,previous}=draft
    const value=mode==='diagram' ? reviewText.value.trim() : reviewText.value
    savingReview=true
    reviewText.disabled=$('selection-save').disabled=$('selection-cancel').disabled=true
    const scrollTop=scroll.scrollTop
    try {
      if (draft.request?.value!==value) draft.request={value,op:crypto.randomUUID()}
      const {editable,replacement}=materializeSelectionEdit(draft,value)
      const options={initial,previous,feedbackId,operation:draft.request.op,
        makeReference:proposal=>suggestionReference(proposal,quote,mode==='suggest' || mode==='diagram'?value:undefined,context.anchor,editable)}
      if (mode==='field' && !previous) await saveField(key,value,version,options)
      else await stage(key,replacement,version,options)
      trace('artifact.selection_suggestion',{target:key,version,deleted:value===''})
      if (reviewDraft===draft) {
        closeReview()
        window.getSelection().removeAllRanges()
        scroll.scrollTop=scrollTop
        const focus=mode==='diagram' ? referenceTarget(context.anchor)
          : key==='body'?$('body'):key==='title'?$('artifact-title'):legacy.findTarget(key)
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
  $('apply-preview').onclick=()=>{
    const competingMove=activeMovePreview() && doc.pending.length>1
    openChanges(competingMove ? {} : {proposals:[...selected]})
  }
  $('artifact-title').onclick=e=>{
    if (!historical && doc?.artifact_id==='document' && !editFeedbackAt(e)) {
      selectField('title')
      openProseToolbar('title')
    }
  }
  $('artifact-title').onkeydown=e=>{
    if(!historical && e.key==='Enter'){$('artifact-title').click();$('selection-comment').focus()}
  }
  /** @param {import('./diagram-editor.js').DiagramEditorEntry} [entry] */
  function editDiagramCanvas(trigger,entry) {
    if (!canEditDiagram() || nodeMove.active) return false
    const figure=trigger.closest('.workspace-diagram[data-diagram-editable="true"]')
    if (!figure) return false
    const {diagramId}=figure.dataset
    const initial=draftProposalId()
    const source=initial ? doc.pending.find(item=>item.id===initial)?.edits.find(edit=>edit.target==='body')?.value
      : doc.fields.body
    const {diagram}=documentDiagram(source || '',diagramId) || {}
    if (!diagram) {
      setDocumentStatus('This diagram is available in a suggestion. Commit it before editing the canvas.')
      return false
    }
    if (!isDiagramEditable(diagram) || !isFlowDiagram(diagram)) return false
    const displayed=previewValue('body')
    if (source!==displayed && JSON.stringify(diagram)!==JSON.stringify(documentDiagram(displayed,diagramId)?.diagram)) {
      setDocumentStatus('Turn off the suggestion preview to edit the saved diagram.')
      return false
    }
    const version=doc.version
    const documentId=doc.doc_id
    const generation=scopeGeneration
    const isCurrent=()=>!signal.aborted && generation===scopeGeneration && doc?.doc_id===documentId
    const operations=new Map()
    const stage=figure.querySelector('.workspace-diagram-stage')
    const scrollLeft=stage.scrollLeft
    const scrollTop=scroll.scrollTop
    setDocumentStatus('')
    cancelMarquee()
    hideToolbar()
    comments.closePeek()
    const editor=openDiagramCanvasEditor(root,diagram,{
      entry,
      onClose() {
        if (diagramEditor!==editor) return
        diagramEditor=null
        if (!isCurrent()) return
        const current=$('body').querySelector('[data-diagram-id="'+diagramId+'"]')
        const currentStage=current?.querySelector('.workspace-diagram-stage')
        const target=entry && current?.querySelector(
          '[data-diagram-kind="'+entry.kind+'"][data-diagram-element="'+entry.id+'"]')
        scroll.scrollTop=scrollTop
        if (currentStage) currentStage.scrollLeft=scrollLeft
        const focus=target || current?.querySelector('[data-diagram-edit]') || historyButton
        focus.focus({preventScroll:true})
        if (target && entry.position) navigation.revealTarget(target,{horizontalOnly:true,immediate:true})
        if (initial && doc.version===version && !doc.pending.some(proposal=>proposal.id===initial)) invalidate()
      },
      async save(draft) {
        if (!isCurrent()) {
          throw Object.assign(new Error('The active document changed. Reopen the diagram editor.'),{stale:true})
        }
        const body=replaceDiagramStructure(source,draft)
        if (!operations.has(body)) operations.set(body,crypto.randomUUID())
        editingRequests++
        controls()
        try {
          const committed=await callDocument('commit_diagram_edit',{
            docId:documentId,base:version,operation:operations.get(body),body,draft:initial,
          })
          if (isCurrent() && editor.open) await showCommittedVersion(committed)
        } catch (error) {
          if (/Version changed|The draft changed/.test(String(error))) {
            await refresh().catch(report)
            throw Object.assign(new Error('The document changed. Close the editor and reopen the latest diagram.'),{stale:true})
          }
          throw error
        } finally {
          editingRequests--
          controls()
        }
      },
    })
    diagramEditor=editor
    return true
  }
  function renameDiagramPart(target) {
    const element=target.closest('[data-diagram-element]')
    if (!element) return false
    const {diagramKind:kind,diagramElement:id}=element.dataset
    return editDiagramCanvas(element,{kind,id,rename:true})
  }
  $('body').onclick = e => {
    const structure=e.target.closest('[data-diagram-edit]')
    if (structure && !historical) {editDiagramCanvas(structure);return}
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
      if (renameDiagramPart(e.target)) e.preventDefault()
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
    if (renameDiagramPart(e.target)) e.preventDefault()
  }
  root.addEventListener('keydown',e=>{
    if (e.key==='Escape') {
      if (comments.anchor) {comments.closePeek(true);return}
      hideToolbar()
      if (documentHistory.menuOpen) {closeHistoryMenu();historyButton.focus()}
      if (!comments.panel.hidden) comments.close()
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
  },{signal})
  document.addEventListener('paste',event=>{
    if (!canTypeOverSelection(event)) return
    const selection=proseSelection(), text=event.clipboardData?.getData('text/plain')
    if (selection && text && openInline(selection,{text})) event.preventDefault()
  },{signal})

  function setProposalPreview(proposal,enabled) {
    trace('artifact.preview',{proposal:proposal.id,selected:enabled})
    if (enabled) {
      selected.add(proposal.id)
      if (proposal.author && proposal.author!=='You') saveReviewState({previewedProposal:proposal.id})
    } else {
      selected.delete(proposal.id)
      if (Number(reviewState.previewedProposal)===proposal.id) saveReviewState({previewedProposal:null})
    }
    if (proposal.author==='You') rememberFeedbackPreviews()
    highlightChangedBlocks=true
    render()
  }
  function proposalActions(proposal,busy,existing=[]) {
    if (existing.length) {
      const [preview,reference]=existing
      const check=preview.firstElementChild
      check.checked=selected.has(proposal.id)
      check.disabled=reference.disabled=busy
      updateSuggestionAction(reference)
      return existing
    }
    const preview=part('label','change-preview','')
    const check=document.createElement('input')
    check.type='checkbox'
    check.checked=selected.has(proposal.id)
    check.disabled=busy
    check.setAttribute('aria-label','Preview suggestion '+proposal.id)
    check.onchange=()=>setProposalPreview(proposal,check.checked)
    preview.append(check,'Preview')
    const reference=part('button','quiet','')
    reference.type='button'
    reference.disabled=busy
    reference.dataset.feedbackProposal=proposal.id
    reference.onclick=()=>{
      const queued=chat.pendingFeedback(doc.doc_id).find(item=>item.suggestion?.id===proposal.id)
      if (queued) editFeedback(queued)
      else attachReference(suggestionReference(proposal))
    }
    updateSuggestionAction(reference)
    return [preview,reference]
  }
  function updateSuggestionAction(button) {
    const id=Number(button.dataset.feedbackProposal)
    const suggestion=chat.pendingFeedback(doc.doc_id).find(item=>item.suggestion?.id===id)?.suggestion
    button.hidden=Boolean(suggestion && !suggestion.editable)
    button.textContent=suggestion?'Edit unsent suggestion':'Reference in chat'
    button.setAttribute('aria-label',suggestion?'Edit unsent suggestion '+id:'Reference suggestion '+id+' in chat')
  }
  function render() {
    keepReading(drawDocument)
    showBlockUpdates()
    positionReviewControls()
  }
  function drawDocument() {
    const fields={...doc.fields}
    const previews=displayedPreviews()
    for (const proposal of doc.pending) {
      if (!previews.has(proposal.id)) continue
      for (const edit of proposal.edits) fields[edit.target]=edit.value
    }
    if (!getFieldDraft(target)) $('value').value=fields[target]
    controls()
    const annotation=historical || !selected.size ? '' : reviewPreviewsInChanges() ? ' · Review selected changes' : ' · Preview'
    const {general,contentChanged,inserted}=documentRenderer.draw(historical || doc,historical?.fields || fields,{
      doc,historical,annotation,anchorKey:anchor?.key,
    })
    if (contentChanged || !general) anchorTargets.reset()
    if (contentChanged) {
      selectionEditor.invalidateTarget()
      if (anchor?.range?.collapsed || (anchor && !anchor.element.isConnected)) hideToolbar()
      if (highlightChangedBlocks && !historical) for (const block of inserted) changedBlocks.add(block)
      highlightChangedBlocks=false
    }
    const snapshot=historical || doc
    const citations=documentRenderer.citations
    citationCheck.sync({docId:doc.doc_id,version:snapshot.version,citations,
      allowCheck:Boolean(doc.doc_id && citations?.canCheck && (historical || !previews.size) &&
        (historical || doc.is_committed))})
    navigation.render({visible:general,editable:general && !historical,contentChanged})
    comments.render()
    comments.renderPeek()
  }
  function locateAnchor(anchor) {
    const target=referenceTarget(anchor)
    if (!target) return false
    const focus=target instanceof Range ? (anchor.key==='title' ? $('artifact-title') : $('body'))
      : Array.isArray(target) ? target[0] : target
    focus.focus?.({preventScroll:true})
    // The compact chat switches to the reading pane in the same action.
    const compact=window.matchMedia('(max-width: 800px)').matches
    navigation.revealTarget(target,{align:'center',immediate:compact || Boolean(anchor.members)})
    if (anchor.members && comments.threads().some(({reference})=>
      highlightKey(referenceAnchor(reference))===highlightKey(anchor))) comments.openPeek(anchor)
    scheduleReferenceHighlights()
    return true
  }
  return {
    fitGraph:legacy.fit,
    closeCitationCheck:citationCheck.close,
    dispose() {
      diagramEditor?.close()
      listeners.abort()
      citationCheck.close()
      cancelMarquee()
      nodeMove.cancel()
      resizeReview.disconnect()
      resizeControls.disconnect()
      legacy.dispose()
      navigation.dispose()
      documentHistory.dispose()
      changeQueue.dispose()
      feedback.dispose()
      if (referenceFrame!=null) cancelAnimationFrame(referenceFrame)
      if (anchorOriginFrame!=null) cancelAnimationFrame(anchorOriginFrame)
    },
    get updates(){return hasAgentChanges()},
    get agentReviewReady(){return doc?.pending.some(proposal=>proposal.author &&
      proposal.author!=='You' && proposal.author!=='citation-upkeep') || false},
    get reviewingChanges(){return changeQueue.open},
    openChanges,rememberReading,resumeReading,
    updateReferences(numbers) {
      const edited=reviewDraft?.feedbackId
      if (edited && !chat.pendingFeedback().some(item=>item.id===edited)) closeReview()
      feedback.updateReferences(numbers)
      if (doc) {
        comments.render()
        comments.renderPeek()
        root.querySelectorAll('[data-feedback-proposal]').forEach(updateSuggestionAction)
        controls()
      }
      scheduleReferenceHighlights()
    },
    async locateReference(reference) {
      if (!doc || (reference.docId && reference.docId!==doc.doc_id)) return 'The original document is unavailable.'
      if (feedbackEditDirty()) {focusFeedbackEdit();return}
      if (changeQueue.open) closeChanges()
      comments.closePeek()
      comments.close(false)
      if (historical) showVersion(null)
      if (reference.replyToCommentId) {
        if (!comments.open(reference.replyToCommentId)) return 'The original comment is unavailable.'
        return
      }
      const version=referenceVersion(reference)
      if (reference.comment && version && version!==doc.version) {
        const source=doc
        const snapshot=await callDocument('read_version',{version}).catch(()=>null)
        if (source!==doc || signal.aborted || feedbackEditDirty()) return
        if (snapshot?.version!==version) return 'The reviewed version is unavailable.'
        showVersion(snapshot)
      }
      const anchor=referenceAnchor(reference)
      if (anchor) {
        if (!locateAnchor(anchor)) return 'The original passage changed or is unavailable.'
      } else {
        if (!historical) restorePosition()
        $('body').focus({preventScroll:true})
      }
    },
    get loaded(){return loaded},
    get refreshed(){return refreshQueue},
    get exists() {return Boolean(doc)},
    get docId() {return doc?.doc_id || null},
    get viewedCitation() {return citationCheck.target},
    get panelState() {return reviewState.panelState},
    setPanelState(panelState) {saveReviewState({panelState})},
    get documentComments() {return doc?.comments || []},
    get importedTitle() {return doc?.fields.repo_markdown && doc.fields.title},
    get markdownTitle() {
      return !historical && doc?.artifact_id==='document' && doc.is_committed
        ? doc.fields.title : null
    },
    refresh,
    invalidate,
    get busy() {return editingRequests>0 || changeQueue.busy},
    get savingFeedback(){return feedbackRequests>0 || savingReview || savingText},
    get feedbackEditDirty(){return feedbackEditDirty()},
    get feedbackDraftText(){return feedback.text},
    focusFeedbackEdit,
    editFeedback,
    async bind(path) {
      feedback.close()
      diagramEditor?.close()
      documentSource.close()
      nodeMove.cancel()
      documentCopy.close()
      citationCheck.close()
      repo=path; loaded=false; doc=null; target='body'; selected.clear(); scopeGeneration++
      citationCheck.sync(null)
      refreshQueue=Promise.resolve()
      reviewState={previewedProposal:null,feedbackPreviews:[],fieldDrafts:{},panelState:null,position:null}
      reviewStateDocId=null
      documentRenderer.reset()
      changeQueue.reset()
      comments.close(false)
      root.classList.remove('reviewing-changes')
      closeHistoryMenu()
      liveReading=closedReading=undefined
      scroll.scrollTop=0
      showVersion(null)
      closeReview()
      hideToolbar()
      changed()
      setDocumentStatus('')
      await refresh()
    },
  }
}
