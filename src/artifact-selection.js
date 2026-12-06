import { captureReviewPassage, indexReviewField, indexReviewText, matchReviewPassages, resolveReviewPassage, reviewPassageRange } from './review-passages.js'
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

export function mountArtifactTargetLookup({body,title,getDocument,findLegacyTarget,isExactVersion,isHistorical,readVersion,onOriginLoaded}) {
  const indexes=new Map()
  let originDoc, origins=new Map()
  const indexFor=key=>{
    if (!indexes.has(key)) indexes.set(key,indexReviewText(key==='title' ? title : body))
    return indexes.get(key)
  }

  function syncOriginScope() {
    const identity=getDocument()?.doc_id
    if (originDoc!==identity) {
      originDoc=identity
      origins=new Map()
    }
    return identity
  }

  function originIndex(version,key,interactive) {
    const identity=syncOriginScope()
    if (!origins.has(version)) {
      // Many old comments can share an origin. Read and index each revision once.
      const cache=origins
      const origin={fields:null,indexes:new Map()}
      cache.set(version,origin)
      readVersion(version).then(snapshot=>{
        if (cache!==origins || identity!==getDocument()?.doc_id) return
        origin.fields=snapshot.fields
        onOriginLoaded()
      }).catch(()=>{})
    }
    const origin=origins.get(version)
    if (typeof origin.fields?.[key]!=='string') return null
    const layout=key==='title' ? key : interactive ? 'interactive body' : 'read-only body'
    if (!origin.indexes.has(layout)) {
      const value=key==='title' ? origin.fields.title || 'Untitled document' : origin.fields.body
      origin.indexes.set(layout,indexReviewField(value,key==='body' && getDocument().artifact_id==='document',interactive))
    }
    return origin.indexes.get(layout)
  }

  function findText(anchor) {
    if (anchor.offsetVersion===null) return null
    const key=anchor.key==='title' ? 'title' : 'body'
    const index=indexFor(key)
    const version=anchor.review?.version ?? anchor.offsetVersion
    const preview=anchor.review?.preview ?? anchor.offsetPreview
    const sameVersion=isExactVersion(version,key,preview)
    const oldImport=anchor.review && anchor.review.position===undefined
    const sameLayout=!index.includesDiagram || Boolean(oldImport)===isHistorical()
    const oldOffset=!anchor.review && version
    if ((!sameVersion || !sameLayout) && (oldOffset || oldImport && anchor.review.multiple)) {
      if (!version || preview || !matchReviewPassages(index,anchor.text,1).length) return null
      const original=originIndex(version,key,!oldImport)
      if (!original) return null
      const review=captureReviewPassage(original,anchor.start,anchor.text,version,undefined)
      if (!review) return null
      anchor={...anchor,review}
    }
    if (anchor.review) {
      const match=resolveReviewPassage(index,anchor,sameVersion && (anchor.review.position!==undefined || sameLayout))
      return match && reviewPassageRange(index,match.start,match.start+match.text.length)
    }

    // Exact legacy offsets, field references and intentional replacement previews.
    const {searchable}=index
    let start=anchor.start ?? 0
    if (searchable.slice(start,start+anchor.text.length)!==anchor.text) {
      start=searchable.indexOf(anchor.text)
      if (start<0 || searchable.indexOf(anchor.text,start+1)!==-1) return null
    }
    return reviewPassageRange(index,start,start+anchor.text.length)
  }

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
    return findText(anchor)
  }
  return {
    find,
    capture(key,start,text,version,preview) {
      return captureReviewPassage(indexFor(key),start,text,version,preview)
    },
    reset(){
      indexes.clear()
      syncOriginScope()
    },
  }
}
