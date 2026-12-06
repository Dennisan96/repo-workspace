import {boundDiagramPosition,diagramDrawBox,fitDocumentDiagrams,mountDiagramNodeMove,nodeKinds,parseDiagram,renderDiagram,updateDiagramCanvas} from './diagram.js'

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
 * @param {import('./diagram.js').WorkspaceDiagram} diagram
 * @param {{save:(draft:import('./diagram.js').WorkspaceDiagram)=>Promise<void>,onClose:()=>void,entry?:DiagramEditorEntry}} config
 */
export function openDiagramCanvasEditor(root,diagram,config) {
  const {save,onClose,entry}=config
  const initial=JSON.stringify(diagram)
  const draft=structuredClone(diagram)
  const listeners=new AbortController()
  let selected=entry && {kind:entry.kind,id:entry.id}
  let mode, drawing, labelEdit, keyboardMoving=false, saving=false, stale=false
  if (entry?.position) draft.nodes.find(node=>node.id===entry.id).position=entry.position

  const dialog=element('dialog',null,'diagram-canvas-editor')
  const title='Edit diagram'+(diagram.title?.trim() ? ' · '+diagram.title : '')
  dialog.setAttribute('aria-label',title)
  const header=element('header')
  header.append(element('h2',title))
  const tools=element('div',null,'diagram-canvas-tools')
  const draw=action('Draw box',()=>toggleMode('draw'))
  const connect=action('Connect',()=>toggleMode('connect'))
  const from=action('Change source',()=>toggleMode('from'))
  const to=action('Change target',()=>toggleMode('to'))
  const move=action('Move',()=>{
    leavePlacementMode()
    nodeMove.start(selectedPart())
  })
  const rename=action('Rename',()=>editLabel(selectedPart()))
  const remove=action('Delete',removePart)
  tools.append(draw,connect,from,to,move,rename,remove)
  const options=element('div',null,'diagram-canvas-options')
  const kind=choice('Node kind',[['','Unspecified'],...Object.entries(nodeKinds).map(([id,kind])=>[id,kind.label])],value=>{
    const node=draft.nodes.find(node=>node.id===selected.id)
    if (Object.hasOwn(nodeKinds,value)) node.kind=/** @type {keyof typeof nodeKinds} */ (value)
    else delete node.kind
    redraw()
  })
  const group=choice('Group',[],value=>{
    if (!draft.groups) return
    draft.groups=diagram.groups.map(original=>{
      const nodes=draft.groups.find(item=>item.id===original.id)?.nodes.filter(id=>id!==selected.id) || []
      if (original.id===value) nodes.push(selected.id)
      // Keep original members in their stored order if a group change is reversed.
      const members=new Set(nodes)
      const ordered=original.nodes.filter(id=>members.delete(id))
      return {...original,nodes:[...ordered,...members]}
    }).filter(item=>item.nodes.length)
    redraw()
  })
  options.append(kind.field,group.field)

  const instructions=element('p',null,'diagram-edit-instructions')
  instructions.setAttribute('aria-live','polite')
  const figure=renderDiagram(draft,{editable:true})
  const stage=/** @type {HTMLDivElement} */ (figure.querySelector('.workspace-diagram-stage'))
  const svg=stage.querySelector('svg')
  const footer=element('footer')
  const status=element('p',null,'diagram-edit-feedback')
  status.setAttribute('role','status')
  const cancel=action('Cancel',()=>dialog.close())
  const commit=action('Commit version',commitDraft,'secondary')
  footer.append(status,cancel,commit)
  dialog.append(header,tools,options,instructions,figure,footer)
  root.append(dialog)

  /** @param {{kind:string,id:string}} [part] */
  function selection(part=selected) {
    if (!part) return null
    return (part.kind==='node' ? draft.nodes : draft.edges).find(item=>item.id===part.id)
  }

  function selectedPart() {
    return selected && svg.querySelector('[data-diagram-kind="'+selected.kind+'"][data-diagram-element="'+selected.id+'"]')
  }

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
    const node=selected?.kind==='node' && draft.nodes.find(node=>node.id===selected.id)
    const edge=selected?.kind==='edge' && item
    for (const part of svg.querySelectorAll('[data-diagram-element]')) {
      part.setAttribute('aria-pressed',String(part===selectedPart()))
    }
    draw.disabled=saving || stale || draft.nodes.length>=24
    connect.disabled=saving || stale || !node || draft.edges.length>=48
    from.hidden=to.hidden=!edge
    from.disabled=to.disabled=saving || stale
    move.disabled=saving || stale || !node
    rename.disabled=saving || stale || !item
    remove.disabled=saving || stale || !item || Boolean(node && draft.nodes.length===1)
    kind.input.disabled=group.input.disabled=saving || stale
    kind.field.hidden=!node
    group.field.hidden=!node || !diagram.groups?.length
    if (node) {
      kind.input.value=node.kind || ''
      group.input.replaceChildren(new Option('No group',''),...(diagram.groups || []).map(item=>new Option(item.label,item.id)))
      group.input.value=draft.groups?.find(item=>item.nodes.includes(node.id))?.id || ''
    }
    for (const [name,button] of [['draw',draw],['connect',connect],['from',from],['to',to]]) {
      button.setAttribute('aria-pressed',String(mode===name))
    }
    instructions.textContent=({
      move:'Use arrow keys to move the node. Enter keeps the move. Escape cancels.',
      draw:'Drag across empty canvas to draw a box, or press Enter to add one.',
      connect:'Choose the destination node.',
      from:'Choose a new source node.',
      to:'Choose a new destination node.',
    })[keyboardMoving?'move':mode] || (item
      ? (node ? 'Drag to move this node. Press F2 or double-click its label to rename it.' : 'Press F2 or double-click the edge to rename it.')
      : 'Draw a box or select a node or edge to edit it.')
    cancel.disabled=saving
    if (stale) cancel.textContent='Close editor'
    syncCommit()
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

  function toggleMode(next) {
    if (!finishLabel()) return
    nodeMove.cancel()
    mode=mode===next ? null : next
    sync()
    if (mode==='draw') svg.focus({preventScroll:true})
    else if (mode) {
      const candidate=svg.querySelector('.workspace-diagram-node')
      focusPart(mode==='connect' ? selectedPart() : candidate)
    }
  }

  function addNode(x,y) {
    const id='node-'+crypto.randomUUID()
    draft.nodes.push({id,label:'New node',position:boundDiagramPosition(x,y)})
    selected={kind:'node',id}
    mode=null
    redraw()
    editLabel(selectedPart())
  }

  function choosePart(part) {
    if (saving || stale || !finishLabel() || !part) return
    if (mode==='draw') return
    if (mode) {
      if (part.dataset.diagramKind!=='node') return
      const id=part.dataset.diagramElement
      if (mode==='connect') {
        const edge={id:'edge-'+crypto.randomUUID(),from:selected.id,to:id}
        draft.edges.push(edge)
        selected={kind:'edge',id:edge.id}
      } else {
        selection()[mode]=id
        updateLayout(draft,diagram.layout)
      }
      mode=null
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
    selected=mode=null
    redraw()
    svg.focus({preventScroll:true})
  }

  function editLabel(part) {
    if (saving || stale || !part || !finishLabel()) return
    leavePlacementMode()
    nodeMove.cancel()
    selectPart(part)
    focusPart(part)
    const item=selection()
    const input=element('input',null,'diagram-inline-label')
    input.setAttribute('aria-label',selected.kind==='node' ? 'Node label' : 'Edge label')
    input.maxLength=160
    input.value=item.label ?? ''
    labelEdit={id:item.id,kind:selected.kind,input}
    stage.append(input)
    const bounds=stage.getBoundingClientRect()
    const box=part.querySelector('[data-diagram-anchor]').getBoundingClientRect()
    const width=Math.min(stage.clientWidth-8,Math.max(150,box.width))
    const left=Math.max(4,Math.min(stage.clientWidth-width-4,box.left-bounds.left+(box.width-width)/2))
    input.style.width=width+'px'
    input.style.left=left+stage.scrollLeft+'px'
    input.style.top=box.top-bounds.top+(box.height-input.offsetHeight)/2+stage.scrollTop+'px'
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
    } else syncCommit()
    return true
  }

  const nodeMove=mountDiagramNodeMove(figure,{
    signal:listeners.signal,
    prepare:part=>!saving && !stale && !mode && !labelEdit ? part.dataset.diagramElement : null,
    started(id,keyboard,part) {
      keyboardMoving=keyboard
      selectPart(part)
    },
    preview:part=>{if (document.activeElement===part) focusPart(part)},
    ended() {
      if (!keyboardMoving) return
      keyboardMoving=false
      sync()
    },
    commit(id,position) {
      draft.nodes.find(node=>node.id===id).position=position
      redraw(true)
    },
  })
  const point=event=>new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse())
  function positionBox(event) {
    const end=point(event)
    drawing.position=drawing.frame.place((drawing.start.x+end.x)/2,(drawing.start.y+end.y)/2)
  }

  stage.addEventListener('pointerdown',event=>{
    if (mode!=='draw' || event.target!==svg || !event.isPrimary || event.button!==0) return
    event.preventDefault()
    drawing={id:event.pointerId,start:point(event),frame:diagramDrawBox(svg,draft)}
    positionBox(event)
    stage.setPointerCapture(event.pointerId)
  })
  stage.addEventListener('pointermove',event=>{
    if (drawing?.id===event.pointerId) positionBox(event)
  })
  function endDrawing() {
    if (!drawing) return
    const {frame,id}=drawing
    drawing=null
    frame.remove()
    if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id)
  }
  stage.addEventListener('pointerup',event=>{
    if (drawing?.id!==event.pointerId) return
    const [x,y]=drawing.position
    endDrawing()
    addNode(x,y)
  })
  stage.addEventListener('pointercancel',endDrawing)
  stage.addEventListener('lostpointercapture',endDrawing)

  const eventPart=event=>event.target.closest('[data-diagram-element]')
  svg.addEventListener('click',event=>choosePart(eventPart(event)))
  svg.addEventListener('dblclick',event=>editLabel(eventPart(event)))
  svg.addEventListener('keydown',event=>{
    if (nodeMove.active || saving || stale) return
    const part=eventPart(event)
    if (event.key==='F2' && part) editLabel(part)
    else if (event.key==='Delete' && part && !mode) {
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
    mode=null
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

  function leavePlacementMode() {
    if (!mode) return
    endDrawing()
    mode=null
    sync()
  }

  dialog.addEventListener('cancel',event=>{
    if (saving) event.preventDefault()
    else if (mode) {
      event.preventDefault()
      leavePlacementMode()
    }
  })
  dialog.addEventListener('focusin',event=>{
    if (keyboardMoving && !svg.contains(event.target)) nodeMove.cancel()
  })
  const observer=new ResizeObserver(()=>fitDocumentDiagrams(dialog))
  dialog.addEventListener('close',()=>{
    observer.disconnect()
    listeners.abort()
    nodeMove.cancel()
    dialog.remove()
    onClose()
  },{once:true})
  svg.setAttribute('tabindex','-1')
  dialog.showModal()
  observer.observe(figure)
  sync()
  if (entry) {
    const part=selectedPart()
    focusPart(part)
    if (entry.rename) editLabel(part)
  } else draw.focus()
  return dialog
}
