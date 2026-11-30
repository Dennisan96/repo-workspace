import { textNodes } from './dom.js'
import { indexReviewText, resolveReviewPassage } from './review-passages.js'
import { citationRangeRects } from './document-citations.js'

export function highlightKey(anchor) {
  if (!anchor?.diagramId) return JSON.stringify(anchor)
  const {diagramId,members,elementKind,elementId}=anchor
  return JSON.stringify(members ? [diagramId,members.map(({kind,id})=>kind+':'+id).sort()]
    : [diagramId,elementKind,elementId])
}
const diagramFocusRect=element=>element.matches('[data-diagram-element]')
  ? element.querySelector('[data-diagram-anchor]') || element : element
export const diagramStage=target=>(Array.isArray(target)?target[0]:target)?.closest('.workspace-diagram-stage')

export function targetRect(target) {
  const boxes=Array.isArray(target) ? targetRects(target) : target instanceof Range ? citationRangeRects(target) : null
  if (boxes) {
    if (!boxes.length) return null
    const left=Math.min(...boxes.map(box=>box.left)), top=Math.min(...boxes.map(box=>box.top))
    return new DOMRect(left,top,Math.max(...boxes.map(box=>box.right))-left,Math.max(...boxes.map(box=>box.bottom))-top)
  }
  return target && (target instanceof Range ? target : diagramFocusRect(target)).getBoundingClientRect()
}
/** @param {{element?:Element,range?:Range,parts?:Element[],area?:()=>DOMRect}} anchor */
export function anchorRect({element,range,parts,area}) {
  return area?.() || targetRect(parts || range || element)
}
export function placeAnchoredCard(card,rect,panel) {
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

export function targetRects(target) {
  if (!target) return []
  if (Array.isArray(target)) {
    const stage=diagramStage(target).getBoundingClientRect()
    return target.map(element=>{
      const box=targetRect(element)
      const left=Math.max(box.left,stage.left), right=Math.min(box.right,stage.right)
      return new DOMRect(left,box.top,Math.max(0,right-left),box.height)
    }).filter(box=>box.width>0 && box.height>0)
  }
  return target instanceof Range ? citationRangeRects(target) || [...target.getClientRects()] : [targetRect(target)]
}

export function scrollDiagramTargetIntoView(target) {
  if (Array.isArray(target) && targetRect(target)) return
  const stage=diagramStage(target)
  const left=stage.getBoundingClientRect().left
  const right=left+stage.clientWidth
  const label=targetRect(Array.isArray(target)?target[0]:target)
  if (label.left<left-1 || label.right>right+1) {
    stage.scrollLeft+=label.left-(left+right-label.width)/2
  }
}

export function readProseSelection(body,title) {
  const selection=window.getSelection()
  if (selection.isCollapsed || !selection.rangeCount) return null
  const range=selection.getRangeAt(0)
  if ([...body.querySelectorAll('.workspace-diagram')].some(diagram=>range.intersectsNode(diagram))) return null
  for (const key of ['body','title']) {
    const element=key==='body' ? body : title
    if (element.contains(range.startContainer) && element.contains(range.endContainer)) {
      const quote=selection.toString()
      if (quote.trim()) return {element,key,range:range.cloneRange(),quote}
    }
  }
  return null
}

export function mountArtifactTargetLookup({body,title,getDocument,findLegacyTarget,isExactVersion}) {
  let reviewPassageIndex
  function find(anchor) {
    if (!anchor || anchor.artifact!==getDocument()?.artifact_id) return null
    if (anchor.diagramId) {
      const figures=body.querySelectorAll('.workspace-diagram[data-diagram-id]')
      const figure=[...figures].find(figure=>figure.dataset.diagramId===anchor.diagramId)
      if (!figure) return null
      const parts=[...figure.querySelectorAll('[data-diagram-element]')]
      const find=(kind,id)=>parts.find(element=>element.dataset.diagramKind===kind && element.dataset.diagramElement===id)
      if (!anchor.members) return find(anchor.elementKind,anchor.elementId)
      const members=anchor.members.map(({kind,id})=>find(kind,id))
      return members.length && members.every(Boolean) ? members : null
    }
    if (anchor.image) {
      const img=body.querySelectorAll('img')[anchor.image-1]
      return img?.alt===anchor.text ? img : null
    }
    if (anchor.artifact!=='document' && anchor.key!=='body') {
      const node=findLegacyTarget(anchor.key)
      return node && (!anchor.text || node.getAttribute('aria-label')===anchor.text) ? node : null
    }
    const source=anchor.key==='title' ? title : body
    if (!anchor.text) return source
    if (anchor.review) {
      const sameVersion=isExactVersion(anchor.review.version)
      reviewPassageIndex ||= indexReviewText(source)
      const match=resolveReviewPassage(reviewPassageIndex,anchor,sameVersion)
      if (!match) return null
      anchor={...anchor,start:match.start,text:match.text}
    }
    // Preserve saved offsets while excluding labels and accessibility text from prose matches.
    let text=source.textContent
    if (source.querySelector('.workspace-diagram')) {
      const fragments=[]
      for (const node of textNodes(source)) {
        fragments.push(node.parentElement.closest('.workspace-diagram')?'\0'.repeat(node.length):node.data)
      }
      text=fragments.join('')
    }
    let start=anchor.start ?? 0
    if (text.slice(start,start+anchor.text.length)!==anchor.text) {
      start=text.indexOf(anchor.text)
      if (start<0 || text.indexOf(anchor.text,start+1)!==-1) return null
    }
    const end=start+anchor.text.length
    const range=document.createRange()
    let offset=0, found=false
    for (const node of textNodes(source)) {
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
  return {find,reset(){reviewPassageIndex=null}}
}
