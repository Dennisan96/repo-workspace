import { animateIn } from './motion.js'
import { inlineMarkdownText, markdownTextSelection } from './markdown.js'
import { anchorRect, placeAnchoredCard, targetRect } from './artifact-selection.js'

export function prepareInlineEdit(item,{source,displayed,references,context,initial,version,matchingSourceLine}) {
  const {key,quote,range}=item
  const draft={key,quote,source,version,initial,context,anchor:item,inline:true}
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
  const {mode,key,quote,source,start}=draft
  const text=draft.inlineText ? inlineMarkdownText(value,source.slice(0,start)) : value
  const editable=mode==='field' ? {key,mode} : {key,mode,start,replacement:value,
    ...(draft.inlineText?{inlineText:true,sourceLength:text.length}:{})}
  const replacement=mode==='suggest' ? source.slice(0,start)+text+source.slice(start+(draft.replaceLength ?? quote.length)) : value
  return {editable,replacement}
}

export function selectionEditOffset(anchor,scroll) {
  const rect=anchorRect(anchor) || targetRect(anchor.element)
  const panel=scroll.getBoundingClientRect()
  return {x:rect.left-panel.left,y:rect.top-panel.top+scroll.scrollTop,width:rect.width,height:rect.height}
}

export function mountSelectionEditor(root,{review,reviewText,scroll}) {
  const $=id=>root.querySelector('#'+id)

  let placement
  function show(draft,value,markdown) {
    placement=undefined
    const wasHidden=review.hidden
    const {mode,key,quote,feedbackId}=draft
    const field=mode==='field'
    review.classList.toggle('inline-selection-review',!!draft.inline)
    $('selection-review-label').textContent=field ? (markdown?'Edit Markdown':key==='title'?'Edit title':key==='body'?'Edit overview':'Edit label') : 'Replacement text'
    $('selection-save').textContent=feedbackId?'Save changes':'Save suggestion'
    $('selection-cancel').textContent='Cancel'
    $('selection-quote').textContent=quote || ''
    $('selection-quote').hidden=!quote || !!draft.inline
    $('selection-feedback').textContent=''
    reviewText.rows=draft.inline?1:field && markdown?5:2
    reviewText.value=value
    $('selection-review-input').hidden=false
    $('selection-save').disabled=Boolean(draft.inline)
    review.hidden=false
    if (wasHidden) animateIn(review)
  }

  function position(reviewDraft) {
    const panel=scroll.getBoundingClientRect()
    const {element,range}=reviewDraft.anchor
    const saved=reviewDraft.anchorOffset
    const validAnchor=element.isConnected && (!range || !range.collapsed)
    const rect=(validAnchor && anchorRect(reviewDraft.anchor)) ||
      new DOMRect(panel.left+saved.x,panel.top+saved.y-scroll.scrollTop,saved.width,saved.height)
    if (reviewDraft.inline) {
      const preferred=Math.max(238,rect.width+12)
      review.style.setProperty('--inline-editor-width',Math.max(0,Math.min(panel.width-16,preferred))+'px')
      const x=Math.max(panel.left+8,Math.min(rect.left-6,panel.right-review.offsetWidth-8))
      const y=Math.max(panel.top+8,Math.min(rect.top-6,panel.bottom-review.offsetHeight-8))
      review.style.left=x+'px'
      review.style.top=y+'px'
    } else placement=placeAnchoredCard(review,rect,panel,placement)
  }

  return {show,position}
}
