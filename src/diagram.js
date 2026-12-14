import './diagram.css'
import {diagramHandler,getDiagramType} from './diagrams/registry.js'
import {svgElement} from './diagrams/shared.js'

export {describeDiagram,diagramElementInfo,getDiagramType,isFlowDiagram,parseDiagram} from './diagrams/registry.js'

/** @typedef {import('./diagrams/registry.js').WorkspaceDiagram} WorkspaceDiagram */

const MIN_HORIZONTAL_OVERFLOW=2
const overflowArrows=new WeakMap()

export function renderDiagram(diagram,{interactive=true}={}) {
  const handler=diagramHandler(diagram)
  const figure=document.createElement('figure')
  figure.className='workspace-diagram'
  figure.dataset.diagramId=diagram.id
  figure.dataset.diagramType=getDiagramType(diagram)
  if (diagram.title?.trim()) {
    const caption=document.createElement('figcaption')
    caption.textContent=diagram.title
    figure.append(caption)
  }
  const stage=document.createElement('div')
  stage.className='workspace-diagram-stage'
  const svg=svgElement('svg',{class:'workspace-diagram-svg',role:interactive?'group':'img','aria-label':diagram.title?.trim() || 'Diagram'})
  handler.render(svg,diagram,interactive)
  const hint=document.createElement('div')
  hint.className='workspace-diagram-overflow'
  hint.hidden=true
  const text=document.createElement('span')
  text.textContent='Scroll sideways to see the full diagram'
  /** @type {[number,string,string][]} */
  const scrollDirections=[[-1,'‹','left'],[1,'›','right']]
  const buttons=scrollDirections.map(([direction,glyph,name])=>{
    const button=document.createElement('button')
    button.type='button'
    button.textContent=glyph
    button.setAttribute('aria-label','Scroll diagram '+name)
    button.onclick=()=>stage.scrollBy({left:direction*Math.max(150,stage.clientWidth*.7),
      behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'})
    return button
  })
  const updateArrows=()=>{
    const remaining=stage.scrollWidth-stage.clientWidth-stage.scrollLeft
    buttons[0].disabled=stage.scrollLeft<=1
    buttons[1].disabled=remaining<=1
  }
  overflowArrows.set(stage,updateArrows)
  stage.addEventListener('scroll',updateArrows,{passive:true})
  hint.append(buttons[0],text,buttons[1])
  stage.append(svg)
  figure.append(hint,stage)
  return figure
}

function selectionBox(start,end) {
  const left=Math.min(start.x,end.x), top=Math.min(start.y,end.y)
  return new DOMRect(left,top,Math.abs(end.x-start.x),Math.abs(end.y-start.y))
}

function intersects(a,b) {
  return a.left<=b.right && a.right>=b.left && a.top<=b.bottom && a.bottom>=b.top
}

function segmentIntersects(start,end,box) {
  let enter=0, leave=1
  for (const [axis,min,max] of [['x',box.left,box.right],['y',box.top,box.bottom]]) {
    const delta=end[axis]-start[axis]
    if (!delta) {
      if (start[axis]<min || start[axis]>max) return false
      continue
    }
    const a=(min-start[axis])/delta, b=(max-start[axis])/delta
    enter=Math.max(enter,Math.min(a,b))
    leave=Math.min(leave,Math.max(a,b))
  }
  return enter<=leave
}

/** @template T @param {(event:T)=>void} update */
function diagramPointerFrame(update) {
  let frame, latest
  function cancel() {
    if (frame!==undefined) cancelAnimationFrame(frame)
    frame=latest=undefined
  }
  return {
    schedule(event) {
      latest=event
      frame ??= requestAnimationFrame(()=>{
        const event=latest
        frame=latest=undefined
        update(event)
      })
    },
    cancel,
  }
}

export function mountDiagramMarquee(container,{allowed,preview,commit}) {
  let drag
  const pointerFrame=diagramPointerFrame(update)
  function point(event,stage,svg) {
    const bounds=stage.getBoundingClientRect()
    const x=Math.max(bounds.left,Math.min(event.clientX,bounds.left+stage.clientWidth))
    const y=Math.max(bounds.top,Math.min(event.clientY,bounds.top+stage.clientHeight))
    return new DOMPoint(x,y).matrixTransform(svg.getScreenCTM().inverse())
  }
  function visibleBox(box,stage,svg) {
    if (!svg.isConnected) return null
    const matrix=svg.getScreenCTM()
    if (!matrix) return null
    const start=new DOMPoint(box.left,box.top).matrixTransform(matrix)
    const end=new DOMPoint(box.right,box.bottom).matrixTransform(matrix)
    const viewport=stage.getBoundingClientRect()
    const left=Math.max(start.x,viewport.left), top=Math.max(start.y,viewport.top)
    const right=Math.min(end.x,viewport.left+stage.clientWidth), bottom=Math.min(end.y,viewport.top+stage.clientHeight)
    return right>left && bottom>top ? new DOMRect(left,top,right-left,bottom-top) : null
  }
  function cancel() {
    if (!drag) return
    const {stage,id,frame}=drag
    drag=null
    pointerFrame.cancel()
    stage.classList.remove('diagram-marquee-active')
    frame.remove()
    if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id)
    document.removeEventListener('keydown',escape,true)
    document.removeEventListener('lostpointercapture',cancelPointer,true)
    window.removeEventListener('blur',cancel)
    preview(null)
  }
  function cancelPointer(event) {
    if (event.pointerId===drag?.id) cancel()
  }
  function escape(event) {
    if (event.key!=='Escape') return
    event.preventDefault()
    event.stopPropagation()
    cancel()
  }
  function update(event) {
    if (event.pointerId!==drag?.id) return
    const {start,stage,svg,frame,parts}=drag
    if (!frame.isConnected) {
      if (Math.hypot(event.clientX-drag.x,event.clientY-drag.y)<5) return
      stage.classList.add('diagram-marquee-active')
      svg.append(frame)
    }
    const box=selectionBox(start,point(event,stage,svg))
    if (drag.box && ['x','y','width','height'].every(key=>drag.box[key]===box[key])) return drag.selected
    drag.box=box
    for (const [name,value] of Object.entries({x:box.x,y:box.y,width:box.width,height:box.height})) {
      frame.setAttribute(name,value)
    }
    const selected=box.width && box.height ? parts.filter(part=>{
      if (intersects(box,part.box)) return true
      if (!part.wire || !intersects(box,part.bounds)) return false
      if (!part.points) {
        // Cache a polyline for each crossed wire for the rest of the gesture.
        const length=part.wire.getTotalLength()
        const steps=Math.max(1,Math.ceil(length/8))
        part.points=Array.from({length:steps+1},(_,index)=>part.wire.getPointAtLength(length*index/steps))
      }
      return part.points.some((end,index)=>index>0 && segmentIntersects(part.points[index-1],end,box))
    }).map(part=>part.element) : []
    if (!drag.selected || selected.length!==drag.selected.length || selected.some((part,index)=>part!==drag.selected[index])) {
      drag.selected=selected
      preview(selected)
    }
    return selected
  }
  container.addEventListener('pointerdown',event=>{
    if (drag || !allowed() || event.pointerType!=='mouse' || !event.isPrimary || event.button!==0 ||
        event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    const stage=event.target.closest('.workspace-diagram-stage')
    const svg=stage?.querySelector('.workspace-diagram-svg[role="group"]')
    if (!svg || (event.target!==stage && event.target!==svg)) return
    const bounds=stage.getBoundingClientRect()
    if (event.clientX>=bounds.left+stage.clientWidth || event.clientY>=bounds.top+stage.clientHeight) return
    event.preventDefault()
    const parts=[...svg.querySelectorAll('[data-diagram-element]')].map(element=>{
      const wire=element.querySelector('.workspace-diagram-wire')
      return {element,box:DOMRect.fromRect(element.querySelector('[data-diagram-anchor]').getBBox()),
        wire,bounds:wire && DOMRect.fromRect(wire.getBBox())}
    })
    drag={stage,svg,parts,id:event.pointerId,x:event.clientX,y:event.clientY,start:point(event,stage,svg),
      frame:svgElement('rect',{class:'workspace-diagram-marquee','aria-hidden':'true'})}
    stage.setPointerCapture(event.pointerId)
    document.addEventListener('keydown',escape,true)
    document.addEventListener('lostpointercapture',cancelPointer,true)
    window.addEventListener('blur',cancel)
  })
  container.addEventListener('pointermove',event=>{
    if (event.pointerId===drag?.id) pointerFrame.schedule(event)
  })
  container.addEventListener('pointerup',event=>{
    if (event.pointerId!==drag?.id) return
    const parts=update(event)
    const {box,stage,svg}=drag
    if (parts?.length) commit(parts,()=>visibleBox(box,stage,svg))
    cancel()
  })
  container.addEventListener('pointercancel',cancelPointer)
  return cancel
}

export function fitDocumentDiagrams(container) {
  for (const figure of container.querySelectorAll('.workspace-diagram')) {
    const stage=figure.querySelector('.workspace-diagram-stage')
    if (stage.classList.contains('diagram-marquee-active')) continue
    const svg=stage.querySelector('svg')
    const overflow=stage.clientWidth>0 && stage.scrollWidth-stage.clientWidth>MIN_HORIZONTAL_OVERFLOW
    figure.querySelector('.workspace-diagram-overflow').hidden=!overflow
    if (overflow) {
      stage.tabIndex=0
      stage.setAttribute('role','region')
      stage.setAttribute('aria-label',svg.getAttribute('aria-label')+' · Scroll sideways')
      overflowArrows.get(stage)()
    } else {
      stage.removeAttribute('tabindex')
      stage.removeAttribute('role')
      stage.removeAttribute('aria-label')
    }
  }
}
