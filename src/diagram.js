import './diagram.css'
import {boundDiagramPosition,renderFlow} from './diagrams/flow.js'
import {diagramHandler,getDiagramType,isDiagramEditable,isFlowDiagram} from './diagrams/registry.js'
import {setDiagramFrame,svgElement} from './diagrams/shared.js'

export {boundDiagramPosition,diagramDrawBox,edgeStyles,nodeKinds} from './diagrams/flow.js'
export {describeDiagram,diagramElementInfo,getDiagramType,isDiagramEditable,isFlowDiagram,parseDiagram} from './diagrams/registry.js'

/** @typedef {import('./diagrams/registry.js').WorkspaceDiagram} WorkspaceDiagram */

const MIN_HORIZONTAL_OVERFLOW=2
const figureDiagrams=new WeakMap()
const editorFrames=new WeakMap()
const overflowArrows=new WeakMap()

function fitEditorFrame(stage,svg,frame) {
  const {left,top,right,bottom}=frame.bounds
  const stageWidth=stage.offsetWidth
  if (!stageWidth) return
  const viewportChanged=stageWidth!==frame.stageWidth
  if (viewportChanged) {
    frame.stageWidth=stageWidth
    frame.scale=Math.max(.8,Math.min(1,stage.clientWidth/(right-left)))
  }
  const {scale}=frame
  const width=stage.clientWidth/scale
  const previous=svg.viewBox.baseVal
  const visibleLeft=viewportChanged ? left-Math.max(0,(width-(right-left))/2) : previous.x+stage.scrollLeft/scale
  const visibleTop=viewportChanged ? top : previous.y+stage.scrollTop/scale
  // Keep the current viewport anchored in diagram coordinates as the drawing
  // grows. Empty space in the editor uses the same scale as the nodes.
  const x=Math.min(left,viewportChanged ? visibleLeft : previous.x)
  const y=Math.min(top,viewportChanged ? visibleTop : previous.y)
  const nextWidth=Math.max(right,visibleLeft+width)-x
  const nextHeight=Math.max(bottom,visibleTop+stage.clientHeight/scale)-y
  if (viewportChanged || previous.x!==x || previous.y!==y || previous.width!==nextWidth || previous.height!==nextHeight) {
    setDiagramFrame(svg,x,y,nextWidth,nextHeight,scale)
    stage.scrollLeft=(visibleLeft-x)*scale
    stage.scrollTop=(visibleTop-y)*scale
  }
}

export function renderDiagram(diagram,{interactive=true,editable=false}={}) {
  const handler=diagramHandler(diagram)
  const editableType=isDiagramEditable(diagram)
  editable=editable && editableType
  const figure=document.createElement('figure')
  figureDiagrams.set(figure,diagram)
  figure.className='workspace-diagram'
  figure.dataset.diagramId=diagram.id
  figure.dataset.diagramType=getDiagramType(diagram)
  figure.dataset.diagramEditable=String(editableType)
  const showEdit=interactive && editableType && !editable
  if (!editable && (showEdit || diagram.title?.trim())) {
    const caption=document.createElement('figcaption')
    if (diagram.title?.trim()) {
      const title=document.createElement('span')
      title.textContent=diagram.title
      caption.append(title)
    }
    if (showEdit) {
      const edit=document.createElement('button')
      edit.type='button'
      edit.className='quiet workspace-diagram-edit'
      edit.dataset.diagramEdit=''
      edit.textContent='Edit diagram'
      if (diagram.title?.trim()) edit.setAttribute('aria-label','Edit diagram '+diagram.title)
      caption.append(edit)
    }
    figure.append(caption)
  }
  const stage=document.createElement('div')
  stage.className='workspace-diagram-stage'
  const svg=svgElement('svg',{class:'workspace-diagram-svg',role:interactive?'group':'img','aria-label':diagram.title?.trim() || 'Diagram'})
  const frame=editable?{}:undefined
  if (frame) editorFrames.set(svg,frame)
  handler.render(svg,diagram,interactive,{editable,frame})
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
  if (editable) figure.append(stage,hint)
  else figure.append(hint,stage)
  return figure
}

export function updateDiagramCanvas(figure,diagram) {
  figureDiagrams.set(figure,diagram)
  const svg=figure.querySelector('.workspace-diagram-svg')
  diagramHandler(diagram).render(svg,diagram,true,{editable:true,frame:editorFrames.get(svg)})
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
export function diagramPointerFrame(update) {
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
    stage.classList.remove('diagram-dragging')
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
      stage.classList.add('diagram-dragging')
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

const MOVE_KEYS={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}

export function mountDiagramNodeMove(container,{prepare,started,preview,ended,commit,signal}) {
  let move, cancelledPointer, swallowClick=false
  const pointerFrame=diagramPointerFrame(track)
  const svgPoint=(event,svg)=>new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse())
  const nodeToMove=element=>element.closest('.workspace-diagram[data-diagram-editable="true"] .workspace-diagram-node[role="button"]')

  function begin(node,pointer) {
    const figure=node?.closest('.workspace-diagram[data-diagram-editable="true"]')
    if (move || !figure || !isFlowDiagram(figureDiagrams.get(figure))) return false
    const context=prepare(node)
    if (!context) return false
    const svg=node.ownerSVGElement
    const stage=svg.parentElement
    const rect=node.querySelector('[data-diagram-anchor]').getBBox()
    const original=[rect.x+rect.width/2,rect.y+rect.height/2]
    const id=node.dataset.diagramElement
    move={node,context,stage,svg,figure,id,pointer,original,position:original}
    if (!pointer) activate()
    return true
  }

  function activate() {
    move.active=true
    move.node.classList.add('moving-node-target')
    move.stage.classList.add('moving-diagram-node')
    if (move.pointer && !move.pointer.touch) move.stage.setPointerCapture(move.pointer.id)
    if (!move.pointer) move.node.focus({preventScroll:true})
    started(move.context,!move.pointer,move.node)
  }

  function update(position) {
    position=boundDiagramPosition(...position)
    if (position.every((value,index)=>value===move.position[index])) return
    move.position=position
    const diagram=figureDiagrams.get(move.figure)
    const nodes=diagram.nodes.map(node=>node.id===move.id?{...node,position}:node)
    // Keep the viewport stable while the pointer or keyboard changes the geometry.
    renderFlow(move.svg,{...diagram,nodes},true,{keepFrame:true,editable:editorFrames.has(move.svg)})
    preview(move.node,!move.pointer)
  }

  function finish(save=false) {
    if (!move) return
    const {node,context,stage,svg,figure,pointer,active,original,position}=move
    move=null
    pointerFrame.cancel()
    if (!active) {
      ended(context)
      return
    }
    node.classList.remove('moving-node-target')
    stage.classList.remove('moving-diagram-node')
    const diagram=figureDiagrams.get(figure)
    const editable=editorFrames.has(svg)
    const restore=()=>{
      if (svg.isConnected && figureDiagrams.get(figure)===diagram) {
        renderFlow(svg,diagram,true,{keepFrame:true,editable})
      }
    }
    const moved=position.some((value,index)=>value!==original[index])
    if (!save || !moved) restore()
    if (pointer) {
      if (!save) cancelledPointer=pointer.id
      if (stage.hasPointerCapture(pointer.id)) stage.releasePointerCapture(pointer.id)
    }
    ended(context)
    if (!save || !moved) return
    let handedOff=false
    try {
      const committed=commit(context,position)
      if (editable) handedOff=committed!==false
      else {
        const editor=figure.closest('.document')?.querySelector('.diagram-canvas-editor[open]')
        if (editor) {
          handedOff=true
          // Restore the reading figure before the editor returns focus to it.
          // A successful save replaces the reading figure with the new version.
          editor.addEventListener('close',restore,{capture:true,once:true})
        }
      }
    } finally {
      if (!handedOff) restore()
    }
  }

  container.addEventListener('pointerdown',event=>{
    if (event.pointerId===cancelledPointer) cancelledPointer=undefined
    if (!event.isPrimary || event.button!==0 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    const node=nodeToMove(event.target)
    if (!node) return
    const {x,y}=svgPoint(event,node.ownerSVGElement)
    begin(node,{id:event.pointerId,touch:event.pointerType==='touch',x,y,clientX:event.clientX,clientY:event.clientY})
  })
  function startTracking(event) {
    const pointer=move?.pointer
    if (event.pointerId!==pointer?.id) return false
    if (!move.active) {
      if (Math.hypot(event.clientX-pointer.clientX,event.clientY-pointer.clientY)<5) return false
      activate()
    }
    return true
  }
  function track(event) {
    const pointer=move.pointer
    const {x,y}=svgPoint(event,move.svg)
    update([move.original[0]+x-pointer.x,move.original[1]+y-pointer.y])
  }
  // Chromium can pan even with touch-action on an SVG box. Handle only
  // gestures that started on a node and crossed the move threshold.
  container.addEventListener('touchmove',event=>{
    if (move?.pointer?.touch && move.active && event.cancelable) event.preventDefault()
  },{passive:false})
  document.addEventListener('pointermove',event=>{
    if (startTracking(event)) pointerFrame.schedule(event)
  },{signal})
  document.addEventListener('pointerup',event=>{
    const active=event.pointerId===move?.pointer?.id
    if (event.pointerId===cancelledPointer || (active && startTracking(event))) {
      if (active) track(event)
      cancelledPointer=undefined
      swallowClick=true
      setTimeout(()=>{ swallowClick=false },0)
    }
    if (active) finish(true)
  },{signal})
  document.addEventListener('pointercancel',event=>{
    if (event.pointerId===move?.pointer?.id) finish()
  },{signal})
  container.addEventListener('lostpointercapture',event=>{
    if (event.pointerId===move?.pointer?.id && event.target===move.stage) finish()
  })
  container.addEventListener('click',event=>{
    if (swallowClick && event.detail) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  },true)
  window.addEventListener('blur',()=>finish(),{signal})
  document.addEventListener('keydown',event=>{
    if (!move || event.key!=='Escape') return
    event.preventDefault()
    event.stopImmediatePropagation()
    finish()
  },{capture:true,signal})
  container.addEventListener('keydown',event=>{
    if (!move || move.pointer || event.target.ownerSVGElement!==move.svg ||
      nodeToMove(event.target)?.dataset.diagramElement!==move.id) return
    const direction=MOVE_KEYS[event.key]
    if (!direction && event.key!=='Enter' && event.key!=='Tab') return
    if (event.key!=='Tab') {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    if (direction) {
      const step=event.shiftKey?40:12
      update(move.position.map((value,index)=>value+direction[index]*step))
    } else {
      finish(event.key==='Enter')
    }
  },true)
  return {start:node=>begin(node),cancel:()=>finish(),get active(){return Boolean(move)}}
}

export function fitDocumentDiagrams(container) {
  for (const figure of container.querySelectorAll('.workspace-diagram')) {
    const stage=figure.querySelector('.workspace-diagram-stage')
    if (stage.matches('.moving-diagram-node,.diagram-dragging')) continue
    const svg=stage.querySelector('svg')
    const frame=editorFrames.get(svg)
    if (frame) fitEditorFrame(stage,svg,frame)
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
