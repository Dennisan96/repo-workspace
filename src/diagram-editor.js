import {boundDiagramPosition,diagramDrawBox,diagramPointerFrame,edgeStyles,fitDocumentDiagrams,mountDiagramNodeMove,nodeKinds,parseDiagram,renderDiagram,updateDiagramCanvas} from './diagram.js'
import {svgElement} from './diagrams/shared.js'
import {graphIcon} from './icons.js'

function element(tag,text,className) {
  const node=document.createElement(tag)
  if (text) node.textContent=text
  if (className) node.className=className
  return node
}

function action(label,run,style='quiet') {
  const button=element('button',label,style)
  button.type='button'
  button.onclick=run
  return button
}

/** @param {Element} part */
function anchorBox(part) {
  return /** @type {SVGGraphicsElement} */ (part.querySelector('[data-diagram-anchor]')).getBBox()
}

function tool(label,icon,run) {
  const button=action(label,run)
  const graphic=graphIcon(icon)
  graphic.setAttribute('aria-hidden','true')
  button.prepend(graphic)
  return button
}

function choice(label,options,change) {
  const field=element('label',label,'diagram-edit-field')
  const input=element('select')
  input.replaceChildren(...options.map(([id,name])=>new Option(name,id)))
  input.onchange=()=>change(input.value)
  field.append(input)
  return {field,input}
}

function updateLayout(diagram,originalLayout) {
  if (!originalLayout) return
  const layout=diagram.layout=structuredClone(originalLayout)
  const {edges}=diagram
  const byId=new Map(edges.map(edge=>[edge.id,edge]))
  if (layout.return_edges) layout.return_edges=layout.return_edges.filter(id=>byId.has(id))
  if (layout.main_path) {
    const visited=new Set()
    const valid=layout.main_path.every((id,index,ids)=>{
      const edge=byId.get(id)
      if (!edge || (index && edge.from!==byId.get(ids[index-1])?.to)) return false
      if (!index) visited.add(edge.from)
      if (visited.has(edge.to)) return false
      visited.add(edge.to)
      return true
    })
    if (!valid) delete layout.main_path
  }
}

/**
 * @typedef {{kind:string,id:string,position?:[number,number],rename?:boolean}} DiagramEditorEntry
 */
/**
 * @param {import('./diagrams/flow.js').FlowDiagram} diagram
 * @param {{save:(draft:import('./diagrams/flow.js').FlowDiagram)=>Promise<void>,onClose:()=>void,entry?:DiagramEditorEntry}} config
 */
export function openDiagramCanvasEditor(root,diagram,config) {
  const {save,onClose,entry}=config
  const initial=JSON.stringify(diagram)
  const draft=structuredClone(diagram)
  const listeners=new AbortController()
  const touch=matchMedia('(pointer: coarse)')
  let selected=entry && {kind:entry.kind,id:entry.id}
  let mode='select', source, target, drawing, labelEdit, moving=false, keyboardMoving=false, saving=false, stale=false
  if (entry?.position) draft.nodes.find(node=>node.id===entry.id).position=entry.position

  const dialog=element('dialog',null,'diagram-canvas-editor')
  const title='Edit diagram'+(diagram.title?.trim() ? ' · '+diagram.title : '')
  dialog.setAttribute('aria-label',title)
  const header=element('header')
  header.append(element('h2',title))
  const tools=element('div',null,'diagram-canvas-tools')
  tools.setAttribute('role','group')
  tools.setAttribute('aria-label','Diagram tools')
  const select=tool('Select','cursor',()=>setMode('select'))
  const draw=tool('Add box','square-plus',()=>setMode('draw'))
  const connect=tool('Connect','arrow',event=>setMode('connect',null,event.detail===0))
  tools.append(select,draw,connect)
  const from=action('Change source',event=>setMode('from',null,event.detail===0))
  const to=action('Change target',event=>setMode('to',null,event.detail===0))
  const move=action('Move',()=>{
    if (finishLabel()) nodeMove.start(selectedPart())
  })
  const rename=action('Rename',()=>editLabel(selectedPart()))
  const remove=action('Delete',removePart)
  const context=element('div',null,'diagram-canvas-context')
  const selectionActions=element('div')
  selectionActions.setAttribute('role','group')
  selectionActions.setAttribute('aria-label','Selection actions')
  const selectionName=element('strong',null,'diagram-selection-name')
  const contextHint=element('p','Selection actions appear here.','diagram-context-hint')
  const options=element('div',null,'diagram-canvas-options')
  const kind=choice('Node kind',[['','Unspecified'],...Object.entries(nodeKinds).map(([id,kind])=>[id,kind.label])],value=>{
    const node=draft.nodes.find(node=>node.id===selected.id)
    if (Object.hasOwn(nodeKinds,value)) node.kind=/** @type {keyof typeof nodeKinds} */ (value)
    else delete node.kind
    redraw()
  })
  const style=choice('Edge style',Object.entries(edgeStyles),value=>{
    const edge=draft.edges.find(edge=>edge.id===selected.id)
    if (value==='solid') delete edge.style
    else edge.style=/** @type {keyof typeof edgeStyles} */ (value)
    redraw()
  })
  const group=choice('Group',[['','No group'],...(diagram.groups || []).map(item=>[item.id,item.label])],value=>{
    draft.groups=diagram.groups.map(original=>{
      const nodes=draft.groups?.find(item=>item.id===original.id)?.nodes.filter(id=>id!==selected.id) || []
      if (original.id===value) nodes.push(selected.id)
      // Keep original members in their stored order if a group change is reversed.
      const members=new Set(nodes)
      const ordered=original.nodes.filter(id=>members.delete(id))
      return {...original,nodes:[...ordered,...members]}
    }).filter(item=>item.nodes.length)
    redraw()
  })
  options.append(rename,move,from,to,kind.field,group.field,style.field,remove)
  selectionActions.append(selectionName,options)
  context.append(contextHint,selectionActions)

  const instructions=element('p',null,'diagram-edit-instructions')
  instructions.setAttribute('aria-live','polite')
  const figure=renderDiagram(draft,{editable:true})
  const stage=/** @type {HTMLDivElement} */ (figure.querySelector('.workspace-diagram-stage'))
  const svg=stage.querySelector('svg')
  const toolbar=element('div',null,'diagram-canvas-bar')
  toolbar.append(tools,instructions)
  figure.prepend(toolbar)
  figure.append(context)

  const handle=svgElement('g',{class:'diagram-connect-handle',role:'button',tabindex:'0','aria-label':'Connect from selected box'})
  const handleIcon=graphIcon('arrow')
  handleIcon.setAttribute('viewBox','0 0 24 24')
  handleIcon.setAttribute('x','-8')
  handleIcon.setAttribute('y','-8')
  handleIcon.setAttribute('width','16')
  handleIcon.setAttribute('height','16')
  handle.append(svgElement('rect',{x:-11,y:-19,width:32,height:38,fill:'transparent'}),
    svgElement('circle',{r:10}),handleIcon)
  handle.addEventListener('click',()=>setMode('connect',selected.id))
  handle.addEventListener('keydown',event=>{
    if (!['Enter',' '].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    setMode('connect',selected.id)
  })
  const preview=svgElement('path',{class:'diagram-connection-preview','aria-hidden':'true'})
  const footer=element('footer')
  const status=element('p',null,'diagram-edit-feedback')
  status.setAttribute('role','status')
  const cancel=action('Cancel',()=>dialog.close())
  const commit=action('Commit version',commitDraft,'secondary')
  footer.append(status,cancel,commit)
  dialog.append(header,figure,footer)
  root.append(dialog)

  /** @param {{kind:string,id:string}} [part] */
  function selection(part=selected) {
    if (!part) return null
    return (part.kind==='node' ? draft.nodes : draft.edges).find(item=>item.id===part.id)
  }

  function selectedPart() {
    return selected && diagramPart(selected.kind,selected.id)
  }

  const diagramPart=(kind,id)=>svg.querySelector('[data-diagram-kind="'+kind+'"][data-diagram-element="'+id+'"]')

  function focusPart(part) {
    if (!part) return
    part.focus({preventScroll:true})
    part.scrollIntoView({block:'nearest',inline:'nearest'})
  }

  function syncCommit() {
    const changingLabel=labelEdit && labelEdit.input.value.trim()!==(selection(labelEdit).label ?? '')
    const changed=changingLabel || JSON.stringify(draft)!==initial
    commit.disabled=saving || stale || !changed
    if (!stale) status.textContent=saving ? 'Saving version…' : changed ? 'Unsaved changes' : ''
  }

  function sync() {
    const item=selection()
    const node=selected?.kind==='node' && item
    const edge=selected?.kind==='edge' && item
    const showContext=mode==='select' && Boolean(item)
    const part=selectedPart()
    const parts=/** @type {NodeListOf<SVGGElement>} */ (svg.querySelectorAll('[data-diagram-element]'))
    for (const candidate of parts) {
      candidate.setAttribute('aria-pressed',String(
        (candidate.dataset.diagramKind==='node' && candidate.dataset.diagramElement===source) || candidate===part))
    }
    select.disabled=saving || stale
    draw.disabled=saving || stale || draft.nodes.length>=24
    connect.disabled=saving || stale || draft.edges.length>=48
    selectionActions.hidden=!showContext
    contextHint.hidden=showContext
    if (showContext) selectionName.textContent=part.getAttribute('aria-label')
    from.hidden=to.hidden=!edge
    from.disabled=to.disabled=saving || stale
    move.hidden=!node
    move.disabled=saving || stale || !node
    rename.disabled=saving || stale || !item
    remove.disabled=saving || stale || !item || Boolean(node && draft.nodes.length===1)
    kind.input.disabled=group.input.disabled=style.input.disabled=saving || stale
    style.field.hidden=!edge
    if (edge) style.input.value='style' in edge ? edge.style || 'solid' : 'solid'
    kind.field.hidden=!node
    group.field.hidden=!node || !diagram.groups?.length
    if (node) {
      kind.input.value='kind' in node ? node.kind || '' : ''
      group.input.value=draft.groups?.find(item=>item.nodes.includes(node.id))?.id || ''
    }
    dialog.dataset.tool=mode
    for (const [name,button] of [['select',select],['draw',draw],['connect',connect]]) {
      const active=name===mode || (name==='connect' && (mode==='from' || mode==='to'))
      button.setAttribute('aria-pressed',String(active))
    }
    instructions.textContent=({
      move:'Use arrow keys to move the box. Enter keeps the move. Escape cancels.',
      draw:touch.matches ? 'Tap or drag on empty canvas to place a box.' : 'Click or drag on empty canvas, or press Enter to place a box.',
      connect:source ? 'Choose a destination box, or use Select to cancel.' : 'Choose a source box, or use Select to cancel.',
      from:'Choose a new source box, or use Select to cancel.',
      to:'Choose a new destination box, or use Select to cancel.',
    })[keyboardMoving?'move':mode] || (item
      ? (node
        ? touch.matches ? 'Drag to move the box. Use Rename to edit its label.' : 'Drag the box to move it. Press F2 to rename it.'
        : touch.matches ? 'Use Rename to edit the arrow label.' : 'Press F2 to label the arrow.')
      : 'Select a box or arrow to edit it.')
    syncHandle()
    cancel.disabled=saving
    if (stale) cancel.textContent='Close editor'
    syncCommit()
  }

  function syncHandle() {
    const part=mode==='select' && !moving && !saving && !stale && !labelEdit &&
      !connect.disabled && selected?.kind==='node' && selectedPart()
    if (!part) {
      handle.remove()
      return
    }
    const {x,y,width,height}=anchorBox(part)
    handle.setAttribute('transform',`translate(${x+width+8} ${y+height/2})`)
    if (!handle.isConnected) part.after(handle)
  }

  function redraw(focus=false) {
    updateDiagramCanvas(figure,draft)
    fitDocumentDiagrams(dialog)
    sync()
    if (focus) focusPart(selectedPart())
  }

  function selectPart(part) {
    selected=part ? {kind:part.dataset.diagramKind,id:part.dataset.diagramElement} : null
    sync()
  }

  function setMode(next,start,keyboard=false) {
    if (saving || stale || !finishLabel()) return
    endDrawing()
    nodeMove.cancel()
    clearPreview()
    mode=next
    source=start
    if (mode==='draw' || mode==='connect') selected=null
    sync()
    if (start || keyboard) {
      focusPart(source ? diagramPart('node',source) : svg.querySelector('.workspace-diagram-node'))
      clearPreview()
    } else if (mode!=='select') svg.focus({preventScroll:true})
  }

  function addNode(x,y) {
    const id='node-'+crypto.randomUUID()
    draft.nodes.push({id,label:'New node',position:boundDiagramPosition(x,y)})
    selected={kind:'node',id}
    mode='select'
    redraw()
    editLabel(selectedPart())
  }

  function choosePart(part) {
    if (saving || stale || !finishLabel() || !part) return
    if (mode==='draw') return
    if (mode!=='select') {
      if (part.dataset.diagramKind!=='node') return
      const id=part.dataset.diagramElement
      if (mode==='connect') {
        if (!source) {
          source=id
          focusPart(part)
          sync()
          clearPreview()
          return
        }
        const edge={id:'edge-'+crypto.randomUUID(),from:source,to:id}
        draft.edges.push(edge)
        selected={kind:'edge',id:edge.id}
      } else {
        selection()[mode]=id
        updateLayout(draft,diagram.layout)
      }
      mode='select'
      source=null
      clearPreview()
      redraw(true)
      return
    }
    selectPart(part)
  }

  function removePart() {
    if (!finishLabel() || remove.disabled) return
    const {kind,id}=selected
    if (kind==='node') {
      draft.nodes=draft.nodes.filter(node=>node.id!==id)
      draft.edges=draft.edges.filter(edge=>edge.from!==id && edge.to!==id)
      if (draft.groups) {
        for (const item of draft.groups) item.nodes=item.nodes.filter(node=>node!==id)
        draft.groups=draft.groups.filter(item=>item.nodes.length)
      }
    } else {
      draft.edges=draft.edges.filter(edge=>edge.id!==id)
    }
    updateLayout(draft,diagram.layout)
    selected=null
    redraw()
    svg.focus({preventScroll:true})
  }

  function editLabel(part) {
    if (saving || stale || mode!=='select' || !part || !finishLabel()) return
    nodeMove.cancel()
    selectPart(part)
    focusPart(part)
    const item=selection()
    const input=element('input',null,'diagram-inline-label')
    input.setAttribute('aria-label',selected.kind==='node' ? 'Node label' : 'Edge label')
    input.maxLength=160
    input.value=item.label ?? ''
    labelEdit={id:item.id,kind:selected.kind,input}
    syncHandle()
    stage.append(input)
    positionLabel()
    input.onkeydown=event=>{
      if (event.isComposing || !['Enter','Escape'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      if (finishLabel(event.key==='Enter')) focusPart(selectedPart())
    }
    input.onblur=()=>finishLabel()
    input.oninput=()=>{
      input.setCustomValidity('')
      syncCommit()
    }
    input.focus({preventScroll:true})
    input.select()
  }

  function positionLabel() {
    if (!labelEdit) return
    const {input,id,kind}=labelEdit
    const bounds=stage.getBoundingClientRect()
    const box=diagramPart(kind,id).querySelector('[data-diagram-anchor]').getBoundingClientRect()
    const width=Math.min(stage.clientWidth-8,Math.max(150,box.width))
    const left=Math.max(4,Math.min(stage.clientWidth-width-4,box.left-bounds.left+(box.width-width)/2))
    input.style.width=width+'px'
    input.style.left=left+stage.scrollLeft+'px'
    input.style.top=box.top-bounds.top+(box.height-input.offsetHeight)/2+stage.scrollTop+'px'
  }

  function finishLabel(apply=true) {
    if (!labelEdit) return true
    const {input,kind,id}=labelEdit
    const item=selection({kind,id})
    const label=input.value.trim()
    if (apply && ((kind==='node' && !label) || /\p{Cc}/u.test(label))) {
      input.setCustomValidity('Enter a one-line label for this '+kind+'.')
      input.reportValidity()
      input.focus({preventScroll:true})
      return false
    }
    labelEdit=null
    input.remove()
    if (apply && label!==(item.label ?? '')) {
      if (label) item.label=label
      else delete item.label
      redraw()
    } else {
      syncCommit()
      syncHandle()
    }
    return true
  }

  const nodeMove=mountDiagramNodeMove(figure,{
    signal:listeners.signal,
    prepare:part=>!saving && !stale && mode==='select' && !labelEdit ? part.dataset.diagramElement : null,
    started(id,keyboard,part) {
      moving=true
      keyboardMoving=keyboard
      selectPart(part)
    },
    preview:part=>{if (document.activeElement===part) focusPart(part)},
    ended() {
      if (!moving) return
      moving=false
      keyboardMoving=false
      sync()
    },
    commit(id,position) {
      draft.nodes.find(node=>node.id===id).position=position
      redraw(true)
    },
  })
  const canvasPoint=(x,y)=>new DOMPoint(x,y).matrixTransform(svg.getScreenCTM().inverse())
  const point=event=>canvasPoint(event.clientX,event.clientY)
  const eventPart=event=>event.target.closest('[data-diagram-element]')
  const isBackground=event=>event.target===svg || event.target===stage
  const pointerFrame=diagramPointerFrame(updatePointerPreview)

  function clearPreview() {
    pointerFrame.cancel()
    target?.classList.remove('diagram-connection-target')
    target=null
    preview.remove()
  }

  function showPreview(part,cursor) {
    const edge=mode==='from' || mode==='to' ? draft.edges.find(edge=>edge.id===selected?.id) : null
    const fixed=source || (edge && (mode==='from' ? edge.to : edge.from))
    if (!fixed) return
    const nextTarget=part?.dataset.diagramKind==='node' ? part : null
    if (nextTarget!==target) {
      clearPreview()
      target=nextTarget
      target?.classList.add('diagram-connection-target')
    }
    const anchor=anchorBox(diagramPart('node',fixed))
    const other=target && anchorBox(target)
    const center=({x,y,width,height})=>({x:x+width/2,y:y+height/2})
    const boundary=(box,toward)=>{
      const {x,y}=center(box), dx=toward.x-x, dy=toward.y-y
      const scale=Math.max(Math.abs(dx)/(box.width/2),Math.abs(dy)/(box.height/2))
      return scale ? {x:x+dx/scale,y:y+dy/scale} : {x,y}
    }
    const coords=({x,y})=>x+' '+y
    let path,last,end
    if (target?.dataset.diagramElement===fixed) {
      const {x,y}=center(anchor)
      const right=anchor.x+anchor.width, top=anchor.y
      end={x,y:top}
      last={x,y:top-24}
      path=`M ${right} ${y} C ${right+30} ${y} ${right+30} ${top-24} ${right+10} ${top-24} Q ${coords(last)} ${coords(end)}`
    } else if (other || cursor) {
      const destination=other ? center(other) : cursor
      const start=boundary(anchor,destination)
      end=other ? boundary(other,center(anchor)) : destination
      if (mode==='from') [end,last]=[start,end]
      else last=start
      path=`M ${coords(last)} L ${coords(end)}`
    } else {
      preview.remove()
      return
    }
    const angle=Math.atan2(end.y-last.y,end.x-last.x)
    const tip=offset=>coords({x:end.x-8*Math.cos(angle+offset),y:end.y-8*Math.sin(angle+offset)})
    preview.setAttribute('d',`${path} M ${tip(.48)} L ${coords(end)} L ${tip(-.48)}`)
    if (!preview.isConnected) svg.append(preview)
  }

  function positionBox(event) {
    const end=point(event)
    drawing.position=drawing.frame.place((drawing.start.x+end.x)/2,(drawing.start.y+end.y)/2)
  }

  let suppressPlacementClick=false
  stage.addEventListener('pointerdown',event=>{
    if (mode!=='draw' || !isBackground(event) || !event.isPrimary || event.button!==0) return
    event.preventDefault()
    const stageBox=stage.getBoundingClientRect()
    const {x:left,y:top}=canvasPoint(stageBox.left,stageBox.top)
    const {x:right,y:bottom}=canvasPoint(stageBox.left+stage.clientWidth,stageBox.top+stage.clientHeight)
    drawing={id:event.pointerId,start:point(event),frame:diagramDrawBox(svg,draft,{left,top,right,bottom})}
    stage.classList.add('diagram-dragging')
    positionBox(event)
    stage.setPointerCapture(event.pointerId)
  })
  function updatePointerPreview(event) {
    if (drawing?.id===event.pointerId) positionBox(event)
    else if (event.pointerType!=='touch' && (source || mode==='from' || mode==='to')) {
      showPreview(eventPart(event),point(event))
    }
  }
  stage.addEventListener('pointermove',event=>pointerFrame.schedule(event))
  function endDrawing() {
    if (!drawing) return
    pointerFrame.cancel()
    const {frame,id}=drawing
    drawing=null
    stage.classList.remove('diagram-dragging')
    frame.remove()
    if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id)
  }
  stage.addEventListener('pointerup',event=>{
    if (drawing?.id!==event.pointerId) return
    positionBox(event)
    const [x,y]=drawing.position
    endDrawing()
    suppressPlacementClick=true
    setTimeout(()=>{suppressPlacementClick=false},0)
    addNode(x,y)
  })
  stage.addEventListener('pointercancel',endDrawing)
  stage.addEventListener('lostpointercapture',endDrawing)
  stage.addEventListener('pointerleave',clearPreview)

  stage.addEventListener('click',event=>{
    if (suppressPlacementClick && event.detail) return
    const part=eventPart(event)
    if (part) choosePart(part)
    else if (mode==='select' && !saving && !stale && isBackground(event) && finishLabel()) selectPart(null)
  })
  svg.addEventListener('focusin',event=>{
    if (source || mode==='from' || mode==='to') showPreview(eventPart(event))
  })
  svg.addEventListener('dblclick',event=>editLabel(eventPart(event)))
  svg.addEventListener('keydown',event=>{
    if (nodeMove.active || saving || stale) return
    const part=eventPart(event)
    if (event.key==='F2' && part) editLabel(part)
    else if (event.key==='Delete' && part && mode==='select') {
      selectPart(part)
      removePart()
    } else if (['Enter',' '].includes(event.key)) {
      if (mode==='draw') {
        const box=svg.viewBox.baseVal
        const visible=new DOMPoint(stage.getBoundingClientRect().left+stage.clientWidth/2,
          stage.getBoundingClientRect().top+stage.clientHeight/2).matrixTransform(svg.getScreenCTM().inverse())
        stage.scrollTop=stage.scrollHeight
        const frame=diagramDrawBox(svg,draft)
        const [x,y]=frame.place(visible.x,box.y+box.height-46)
        frame.remove()
        addNode(x,y)
      } else choosePart(part)
    } else return
    event.preventDefault()
  })

  async function commitDraft() {
    if (saving || stale || !finishLabel() || commit.disabled) return
    if (!parseDiagram(JSON.stringify(draft))) {
      status.textContent='Check the labels and connections before committing.'
      return
    }
    saving=true
    mode='select'
    source=null
    clearPreview()
    endDrawing()
    nodeMove.cancel()
    sync()
    try {
      await save(draft)
      dialog.close()
    } catch (error) {
      saving=false
      stale=error.stale===true
      sync()
      status.textContent=error.message || String(error)
      if (stale) cancel.focus()
    }
  }

  dialog.addEventListener('cancel',event=>{
    if (saving) event.preventDefault()
    else if (!stale && (mode!=='select' || selected)) {
      event.preventDefault()
      selected=null
      setMode('select')
      select.focus({preventScroll:true})
    }
  })
  dialog.addEventListener('focusin',event=>{
    if (keyboardMoving && !svg.contains(event.target)) nodeMove.cancel()
  })
  const observer=new ResizeObserver(()=>{
    fitDocumentDiagrams(dialog)
    positionLabel()
  })
  dialog.addEventListener('close',()=>{
    observer.disconnect()
    listeners.abort()
    pointerFrame.cancel()
    nodeMove.cancel()
    dialog.remove()
    onClose()
  },{once:true})
  svg.setAttribute('tabindex','-1')
  dialog.showModal()
  fitDocumentDiagrams(dialog)
  observer.observe(figure)
  touch.addEventListener('change',sync,{signal:listeners.signal})
  sync()
  if (entry) {
    const part=selectedPart()
    focusPart(part)
    if (entry.rename) editLabel(part)
  } else select.focus()
  return dialog
}
