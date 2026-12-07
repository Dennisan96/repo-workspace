import { animateIn } from './motion.js'
import { isDiagramEditable } from './diagram.js'
import { diagramElement, documentDiagram, inlineMarkdownText, markdownTextSelection, replaceDiagramLabel } from './markdown.js'
import { anchorRect, placeAnchoredCard, targetRect } from './artifact-selection.js'
import { mountReferenceHighlights, referenceLabel, tokenFor } from './references.js'

export function prepareInlineEdit(item,{source,displayed,references,context,initial,version,inline,matchingSourceLine}) {
  const {key,quote,range,diagram}=item
  const draft={key,quote,source,version,initial,context,anchor:item,inline}
  if (diagram) {
    const definition=documentDiagram(source,diagram.diagramId)?.diagram
    if (item.element?.closest('.workspace-diagram[data-diagram-editable="false"]') ||
      (definition && !isDiagramEditable(definition))) return {error:'This diagram is available for review.'}
    if (!diagramElement(definition,diagram.elementKind,diagram.elementId)) {
      return {error:'This diagram element can be edited after its draft is committed.'}
    }
    return {draft:{...draft,mode:'diagram'},value:diagram.value}
  }

  const prefix=range.cloneRange()
  prefix.selectNodeContents(item.element)
  prefix.setEnd(range.startContainer,range.startOffset)
  const match=key==='title'
    ? {start:prefix.toString().length,length:quote.length,section:displayed,sectionStart:0}
    : markdownTextSelection(displayed,range,quote,references)
  if (!match) return {error:'Use Suggest edit to change this selection in Markdown.'}

  let start=match.start
  if (source!==displayed) {
    const sectionEnd=match.sectionStart+match.section.length
    const sameLocation=source.slice(0,sectionEnd)===displayed.slice(0,sectionEnd)
    if (!sameLocation) {
      let moved=source.indexOf(match.section)
      if (moved>=0 && source.indexOf(match.section,moved+1)!==-1) {
        const node=range.commonAncestorContainer
        const scope=(node instanceof Element ? node : node.parentElement).closest('[data-source-line][data-source-end]')
        const line=matchingSourceLine(source,scope)
        moved=line===null ? -1 : (source.match(/[^\n]*\n|[^\n]+$/g) || []).slice(0,Number(line)).join('').length
      }
      if (moved<0 || source.slice(moved,moved+match.section.length)!==match.section) {
        return {error:'Review this preview in Changes before editing the same passage.'}
      }
      start+=moved-match.sectionStart
    }
  }
  return {draft:{...draft,mode:'suggest',start,replaceLength:match.length,inlineText:key==='body'},value:quote}
}

export function materializeSelectionEdit(draft,value) {
  const {mode,key,quote,source,start,context}=draft
  const text=draft.inlineText ? inlineMarkdownText(value,source.slice(0,start)) : value
  const editable=mode==='field' ? {key,mode} : {key,mode,start,replacement:value,
    ...(draft.inlineText?{inlineText:true,sourceLength:text.length}:{})}
  const replacement=mode==='diagram' ? replaceDiagramLabel(source,context.anchor,value)
    : mode==='suggest' ? source.slice(0,start)+text+source.slice(start+(draft.replaceLength ?? quote.length)) : value
  return {editable,replacement}
}

export function selectionEditOffset(anchor,scroll) {
  const rect=anchorRect(anchor) || targetRect(anchor.element)
  const panel=scroll.getBoundingClientRect()
  return {x:rect.left-panel.left,y:rect.top-panel.top+scroll.scrollTop,width:rect.width,height:rect.height}
}

export function mountSelectionEditor(root,{review,reviewText,scroll,chat,referenceTarget}) {
  const $=id=>root.querySelector('#'+id)
  const referencePicker=$('selection-reference')
  const {render:highlightReferences,dispose}=mountReferenceHighlights(reviewText,chat.draftReferences)

  let placement, groupTarget
  function show(draft,value,markdown) {
    placement=groupTarget=undefined
    const wasHidden=review.hidden
    const {mode,key,quote,feedbackId}=draft
    const field=mode==='field'
    const commentLabel=draft.context?.replyToCommentId ? 'Edit unsent reply' : 'Edit unsent comment'
    review.classList.toggle('inline-selection-review',!!draft.inline)
    $('selection-review-label').textContent=mode==='comment'?(feedbackId?commentLabel:'Comment for the agent')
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
    if (wasHidden) animateIn(review)
    showReferencePicker(draft)
    highlightReferences()
  }

  function position(reviewDraft) {
    const panel=scroll.getBoundingClientRect()
    const {element,range,area}=reviewDraft.anchor
    const source=reviewDraft.context.anchor
    const saved=reviewDraft.anchorOffset
    const validAnchor=element.isConnected && (!range || !range.collapsed)
    const rect=(source?.members ? area?.() || targetRect((groupTarget ??= referenceTarget(source) || false) || null)
      : validAnchor && anchorRect(reviewDraft.anchor)) ||
      new DOMRect(panel.left+saved.x,panel.top+saved.y-scroll.scrollTop,saved.width,saved.height)
    if (reviewDraft.inline) {
      const preferred=Math.max(reviewDraft.mode==='diagram'?208:238,rect.width+12)
      review.style.setProperty('--inline-editor-width',Math.max(0,Math.min(panel.width-16,preferred))+'px')
      const x=Math.max(panel.left+8,Math.min(rect.left-6,panel.right-review.offsetWidth-8))
      const y=Math.max(panel.top+8,Math.min(rect.top-6,panel.bottom-review.offsetHeight-8))
      review.style.left=x+'px'
      review.style.top=y+'px'
    } else placement=placeAnchoredCard(review,rect,panel,placement)
  }

  function showReferencePicker(reviewDraft) {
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

  return {show,position,showReferencePicker,highlightReferences,dispose,invalidateTarget(){groupTarget=undefined}}
}
