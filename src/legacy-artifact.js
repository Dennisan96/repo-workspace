import {graphIcon} from './icons.js'

const legacyArtifactId='event-delivery'
export const legacyArtifactTitle='Event delivery'
export const legacyArtifactKind='Event delivery diagram'

export const legacyChangeLabels={
  router:'Router label',email:'Email worker label',webhook:'Webhook worker label',
  email_path:'Email delivery arrow',webhook_path:'Webhook delivery arrow',
  router_pos:'Router position',email_pos:'Email worker position',webhook_pos:'Webhook worker position',
}

export function legacyReferenceAnchor(reference) {
  const match=reference.label.match(/^Event delivery diagram \((body|router|email|webhook|email_path|webhook_path), version /)
  return match && {artifact:legacyArtifactId,key:match[1],text:reference.excerpt}
}

export function legacyDiagramDefinition(fields) {
  const keys=['router','email','webhook']
  return {id:legacyArtifactId,title:'Delivery routes',
    nodes:keys.map(id=>({id,label:fields[id]})),
    edges:keys.slice(1).map(to=>({id:to+'_path',from:'router',to,label:fields[to+'_path']})),
  }
}

export function mountLegacyDiagram(svg,{
  getDocument,getHistorical,getLiveFields,getSelectedField,onDraw,onSelect,onMove,onError,render,onDragEnd,
}) {
  function element(name,attrs,text='') {
    const el = document.createElementNS('http://www.w3.org/2000/svg',name)
    for (const [k,v] of Object.entries(attrs)) el.setAttribute(k,v)
    el.textContent = text
    return el
  }
  function diagramButton(key, label, interactive) {
    if (!interactive) return element('g',{role:'img','aria-label':label,'data-target':key})
    const button = element('g', {
      role:'button', tabindex:0, 'data-target':key, 'aria-label':label,
      'aria-pressed':String(getSelectedField()===key)
    })
    button.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect(key,button,true)
      }
    }
    return button
  }
  function shortLabel(value,limit) {
    const chars=Array.from(value)
    return chars.length <= limit ? value : chars.slice(0,limit-1).join('')+'…'
  }
  let drag = null
  // Map the stored positions onto the usable canvas while keeping labels at reading size.
  function layout() {
    const width = Math.max(380, svg.clientWidth)
    const height = Math.max(150, svg.clientHeight)
    return {width,height,marginX:76,marginY:28}
  }
  function canvasPosition(position, frame) {
    return [
      frame.marginX + (position[0]-75)/410 * (frame.width-2*frame.marginX),
      frame.marginY + (position[1]-25)/220 * (frame.height-2*frame.marginY)
    ]
  }
  function draw(fields,{graph=svg,interactive=!getHistorical()}={}) {
    const frame = graph===svg ? layout() : {width:560,height:190,marginX:76,marginY:28}
    graph.setAttribute('viewBox', '0 0 '+frame.width+' '+frame.height)
    graph.replaceChildren()
    const defs = element('defs',{})
    graph.append(defs)
    const colors = {email:'#7357b3', webhook:'#44796a', router:'#586781'}
    for (const name of ['email','webhook']) {
      const color = colors[name]
      const markerId=(graph===svg?'arrow-':'copied-arrow-')+name
      const marker = element('marker',{id:markerId,orient:'auto',markerUnits:'userSpaceOnUse',viewBox:'0 0 7 7',markerWidth:10,markerHeight:10,refX:6,refY:3.5})
      marker.append(element('path',{d:'M1 1 L5.8 3.5 L1 6',fill:'none',stroke:color,'stroke-width':1.3}))
      defs.append(marker)
      const [x,y] = canvasPosition(fields.router_pos,frame)
      const [u,v] = canvasPosition(fields[name+'_pos'],frame)
      const side = u >= x ? 1 : -1, x1=x+side*71,x2=u-side*73
      const group = diagramButton(name+'_path',fields[name+'_path'],interactive)
      group.style.setProperty('--wire',color)
      const d='M '+x1+' '+y+' C '+(x1+x2)/2+' '+y+' '+(x1+x2)/2+' '+v+' '+x2+' '+v
      const label=fields[name+'_path']
      const labelText=shortLabel(label,20)
      const labelWidth=labelText.length*6.7+16
      const labelX=(x1+x2)/2, labelY=(y+v)/2
      group.append(
        element('title',{},label),
        element('path',{d,fill:'none',stroke:'transparent','stroke-width':22}),
        element('path',{d,class:'wire','marker-end':'url(#'+markerId+')'}),
        element('rect',{x:labelX-labelWidth/2,y:labelY-10,width:labelWidth,height:20,rx:5,class:'wire-tag'}),
        element('text',{x:labelX,y:labelY+4,class:'wire-label'},labelText)
      )
      const note=!interactive ? -1 : getDocument().pending.findIndex(p=>p.edits.some(e=>e.target===name+'_path'))
      if (note!==-1) {
        const badgeX=labelX+labelWidth/2+3, badgeY=labelY-12
        group.append(element('circle',{cx:badgeX,cy:badgeY,r:9,class:'annotation-pin'}),
          element('text',{x:badgeX,y:badgeY+3.5,class:'pin-label'},String(note+1)))
      }
      if (interactive) group.onclick = () => {
        onSelect(name+'_path',group)
      }
      graph.append(group)
    }
    for (const key of ['router','email','webhook']) {
      const [x,y] = canvasPosition(fields[key+'_pos'],frame)
      const g = diagramButton(key,fields[key],interactive)
      g.classList.add('node')
      g.style.setProperty('--wire',colors[key])
      g.setAttribute('transform','translate('+x+' '+y+')')
      const icon = graphIcon(key)
      for (const [attr,val] of Object.entries({x:-62,y:-10,width:20,height:20,color:colors[key]})) icon.setAttribute(attr,val)
      g.append(
        element('title',{},fields[key]),
        element('rect',{x:-71,y:-24,width:142,height:48,rx:8,class:'node-box'}),
        element('rect',{x:-66,y:-14,width:28,height:28,rx:5,fill:colors[key],'fill-opacity':0.1}),
        icon,element('text',{x:-31,y:-1,class:'node-title'},shortLabel(fields[key],14)),
        element('text',{x:-31,y:13,class:'node-key'},key)
      )
      if (interactive) g.onpointerdown = e => {
        if (e.button!==0) return
        const p=point(e)
        const [storedX,storedY]=fields[key+'_pos']
        drag={key,version:getDocument().version,x:storedX,y:storedY,dx:p.x-storedX,dy:p.y-storedY,fields}
        svg.setPointerCapture(e.pointerId)
      }
      graph.append(g)
    }
    if (graph===svg) onDraw()
  }
  function point(e) {
    const p=new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse())
    const {width,height,marginX,marginY}=layout()
    return {x:75+(p.x-marginX)*410/(width-2*marginX), y:25+(p.y-marginY)*220/(height-2*marginY)}
  }
  function fitGraph() {
    const snapshot=getHistorical() || getDocument()
    if (!snapshot || snapshot.artifact_id==='document' || drag || !svg.clientWidth) return
    const frame=layout()
    if (svg.getAttribute('viewBox')==='0 0 '+frame.width+' '+frame.height) return
    const fields=getHistorical()?.fields || getLiveFields()
    draw(fields)
  }
  const observer=new ResizeObserver(fitGraph)
  observer.observe(svg)
  svg.onpointermove = e => {
    if(!drag) return
    const p=point(e)
    drag.pos=[Math.max(75,Math.min(485,Math.round(p.x-drag.dx))),Math.max(25,Math.min(245,Math.round(p.y-drag.dy)))]
    draw({...drag.fields,[drag.key+'_pos']:drag.pos})
  }
  svg.onpointerup = async () => {
    if (getHistorical() || !drag) return
    const {key,x,y,pos,version}=drag;drag=null
    if (pos && Math.hypot(pos[0]-x,pos[1]-y)>3) {
      try {await onMove(key,pos,version)} catch(error) {onError(error)}
      render()
    } else {
      onSelect(key,findTarget(key))
    }
    onDragEnd()
  }
  svg.onpointercancel = () => {if(drag){drag=null;render();onDragEnd()}}
  function findTarget(key) {
    return svg.querySelector('[data-target="'+key+'"]')
  }
  return {
    draw,findTarget,dispose:()=>observer.disconnect(),
    selectField(key) {
      for (const button of svg.querySelectorAll('[data-target]')) {
        button.setAttribute('aria-pressed',String(button.dataset.target===key))
      }
    },
    fit:fitGraph,
    get dragging(){return Boolean(drag)},
    drawCopy(fields) {
      const graph=element('svg',{style:'font-family:Geist,sans-serif'})
      draw(fields,{graph,interactive:false})
      return graph
    },
  }
}
