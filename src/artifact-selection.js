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
export function placeAnchoredCard(card,rect,panel,placement) {
  const gap=10
  const width=card.offsetWidth,height=card.offsetHeight
  const right=rect.right+gap, left=rect.left-width-gap
  const materialResize=!placement || Math.abs(placement.width-panel.width)>24 || Math.abs(placement.height-panel.height)>24
  const side=materialResize
    ? right+width<=panel.right-gap ? 'right' : left>=panel.left+gap ? 'left'
      : rect.bottom+gap+height<=panel.bottom ? 'below' : 'above'
    : placement.side
  const x=side==='right' ? right : side==='left' ? left : panel.right-width-gap
  const y=side==='below' ? rect.bottom+gap : side==='above' ? rect.top-height-gap : rect.top
  card.style.left=Math.max(panel.left+gap,Math.min(x,panel.right-width-gap))+'px'
  card.style.top=Math.max(panel.top+gap,Math.min(y,panel.bottom-height-gap))+'px'
  return materialResize ? {side,width:panel.width,height:panel.height} : placement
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

export function mountArtifactTargetLookup({body,title,getDocument,findLegacyTarget,isExactVersion,readVersion,onOriginLoaded}) {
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

  function originIndex(version,key,legacyDiagramControls=false) {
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
    const layout=key==='title' ? key : legacyDiagramControls ? 'body with legacy diagram controls' : key
    if (!origin.indexes.has(layout)) {
      const value=key==='title' ? origin.fields.title || 'Untitled document' : origin.fields.body
      origin.indexes.set(layout,indexReviewField(value,key==='body' && getDocument().artifact_id==='document',legacyDiagramControls))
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
    const oldOffset=!anchor.review && version
    if ((oldOffset && (!sameVersion || index.includesDiagram)) || (oldImport && anchor.review.multiple)) {
      if (!version || preview || !matchReviewPassages(index,anchor.text,1).length) return null
      const original=originIndex(version,key)
      if (!original) return null
      const capture=layout=>captureReviewPassage(layout,anchor.start,anchor.text,version,undefined)
      const review=capture(original)
      const legacy=oldOffset && original.includesDiagram && capture(originIndex(version,key,true))
      if (review && legacy && review.position!==legacy.position) return null
      if (!review && !legacy) return null
      anchor={...anchor,review:review || legacy}
    }
    if (anchor.review) {
      const match=resolveReviewPassage(index,anchor,sameVersion)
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
