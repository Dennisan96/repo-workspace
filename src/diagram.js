import './diagram.css'

const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const CONTROL=/\p{Cc}/u
const SVG='http://www.w3.org/2000/svg'
const NODE_WIDTH=174
const NODE_HEIGHT=56
const COLUMN_GAP=52
const ROW_GAP=106
const GUTTER=30
const BADGE_RADIUS=5
const MAX_NODE_COORDINATE=8192
const MIN_HORIZONTAL_OVERFLOW=2
const figureDiagrams=new WeakMap()
const editorFrames=new WeakMap()
const overflowArrows=new WeakMap()
export const nodeKinds={
  service:{label:'Service',path:'M -6 -5 H 6 V 5 H -6 Z M -6 -1 H 6 M -3 2 H -1'},
  database:{label:'Database',path:'M -6 -4 C -6 -7 6 -7 6 -4 S -6 -1 -6 -4 V 4 C -6 7 6 7 6 4 V -4 M -6 0 C -6 3 6 3 6 0'},
  queue:{label:'Queue',path:'M -6 -4 H 6 M -6 0 H 6 M -6 4 H 6'},
  external:{label:'External actor',path:'M -7 6 C -7 0 7 0 7 6 M 3 -4 A 3 3 0 1 1 -3 -4 A 3 3 0 1 1 3 -4'},
}
const GROUP_GAP=24
let nextMarker=0

function validId(value) {
  return typeof value==='string' && ID.test(value)
}

function validText(value) {
  return typeof value==='string' && !CONTROL.test(value) && Array.from(value).length<=160
}

function hasFields(value,allowed) {
  return Object.keys(value).every(key=>allowed.includes(key))
}

function validLayout(layout,edges) {
  if (!layout || typeof layout!=='object' || Array.isArray(layout) || !hasFields(layout,['main_path','return_edges'])) return false
  const {main_path:main=[],return_edges:returns=[]}=layout
  if (!Array.isArray(main) || !Array.isArray(returns)) return false
  const returnIds=new Set(returns)
  if (returnIds.size!==returns.length || returns.some(id=>!edges.has(id))) return false
  const visited=new Set()
  let previousEnd
  for (const id of main) {
    const edge=edges.get(id)
    if (!edge || returnIds.has(id) || (previousEnd!==undefined && edge.from!==previousEnd)) return false
    if (previousEnd===undefined) visited.add(edge.from)
    if (visited.has(edge.to)) return false
    visited.add(edge.to)
    previousEnd=edge.to
  }
  return true
}

/** @typedef {{id:string,label:string,kind?:keyof typeof nodeKinds,position?:[number,number]}} WorkspaceDiagramNode */
/** @typedef {{id:string,from:string,to:string,label?:string}} WorkspaceDiagramEdge */
/** @typedef {{id:string,title?:string,nodes:WorkspaceDiagramNode[],edges:WorkspaceDiagramEdge[],groups?:{id:string,label:string,nodes:string[]}[],layout?:{main_path?:string[],return_edges?:string[]}}} WorkspaceDiagram */

/** @returns {WorkspaceDiagram|null} */
export function parseDiagram(source) {
  const line=source.trim()
  if (/[\r\n]/.test(line)) return null
  let diagram
  try { diagram=JSON.parse(line) }
  catch { return null }
  if (!diagram || !validId(diagram.id)
    || !hasFields(diagram,['id','title','nodes','edges','groups','layout'])
    || (diagram.title!=null && !validText(diagram.title))
    || !Array.isArray(diagram.nodes) || !diagram.nodes.length || diagram.nodes.length>24
    || !Array.isArray(diagram.edges) || diagram.edges.length>48) return null
  const nodes=new Set()
  for (const node of diagram.nodes) {
    if (!node || !validId(node.id) || nodes.has(node.id)
      || !validText(node.label) || !node.label.trim() || !hasFields(node,['id','label','kind','position'])
      || (Object.hasOwn(node,'kind') && (typeof node.kind!=='string' || !Object.hasOwn(nodeKinds,node.kind)))
      || (Object.hasOwn(node,'position') && (!Array.isArray(node.position) || node.position.length!==2 ||
        node.position.some(value=>!Number.isInteger(value) || Math.abs(value)>MAX_NODE_COORDINATE)))) return null
    nodes.add(node.id)
  }
  if (Object.hasOwn(diagram,'groups')) {
    if (!Array.isArray(diagram.groups)) return null
    const groups=new Set(), grouped=new Set()
    for (const group of diagram.groups) {
      if (!group || !validId(group.id) || groups.has(group.id)
        || !validText(group.label) || !group.label.trim() || !hasFields(group,['id','label','nodes'])
        || !Array.isArray(group.nodes) || !group.nodes.length) return null
      groups.add(group.id)
      for (const id of group.nodes) {
        if (!nodes.has(id) || grouped.has(id)) return null
        grouped.add(id)
      }
    }
  }
  const edges=new Map()
  for (const edge of diagram.edges) {
    if (!edge || !validId(edge.id) || edges.has(edge.id)
      || !nodes.has(edge.from) || !nodes.has(edge.to)
      || (edge.label!=null && !validText(edge.label))
      || !hasFields(edge,['id','from','to','label'])) return null
    edges.set(edge.id,edge)
  }
  if (Object.hasOwn(diagram,'layout') && !validLayout(diagram.layout,edges)) return null
  return diagram
}

function svgElement(tag,attributes={},text) {
  const element=document.createElementNS(SVG,tag)
  for (const [name,value] of Object.entries(attributes)) element.setAttribute(name,value)
  if (text!==undefined) element.textContent=text
  return element
}

// Visit available nodes in document order. Break a cycle at the earliest
// unresolved main-path step, or use document order when there is no hint.
function layout({nodes,edges,groups},mainEdges,returnEdges) {
  const remaining=new Map(nodes.map(node=>[node.id,{...node,rank:0,incoming:0,next:[]}]))
  const edgesById=new Map(edges.map(edge=>[edge.id,edge]))
  const mainNodes=new Set()
  for (const id of mainEdges) {
    const {from,to}=edgesById.get(id)
    mainNodes.add(from)
    mainNodes.add(to)
  }
  for (const {id,from,to} of edges) {
    if (from===to || returnEdges.has(id)) continue
    remaining.get(from).next.push(to)
    remaining.get(to).incoming++
  }
  const connected=new Set(edges.filter(edge=>edge.from!==edge.to).flatMap(edge=>[edge.from,edge.to]))
  const columns=new Map()
  const islands=[]
  while (remaining.size) {
    const available=[...remaining.values()]
    const node=available.find(item=>item.incoming===0)
      || remaining.get([...mainNodes].find(id=>remaining.has(id))) || available[0]
    remaining.delete(node.id)
    if (connected.has(node.id)) {
      const layer=columns.get(node.rank) || []
      layer.push(node)
      columns.set(node.rank,layer)
    } else islands.push(node)
    for (const id of node.next) {
      const next=remaining.get(id)
      if (!next) continue
      next.rank=Math.max(next.rank,node.rank+1)
      next.incoming--
    }
  }
  // Wrap disconnected rows so independent boxes do not create an unnecessarily
  // wide canvas. Connected ranks keep siblings on one row.
  const rows=[...columns.entries()].sort(([a],[b])=>a-b).map(([,layer])=>layer)
  for (let index=0;index<islands.length;index+=3) rows.push(islands.slice(index,index+3))
  const maxColumns=Math.max(...rows.map(row=>row.length))
  const pitch=NODE_WIDTH+COLUMN_GAP
  let width=Math.max(320,maxColumns*pitch-COLUMN_GAP+2*GUTTER)
  const mainX=(width-(maxColumns-1)*pitch)/2
  const positions=new Map()
  rows.forEach((row,index)=>{
    const mainIndex=row.findIndex(node=>mainNodes.has(node.id))
    const ordered=mainIndex>=0 ? [row[mainIndex],...row.filter((_,column)=>column!==mainIndex)] : row
    const start=mainIndex>=0 ? mainX : (width-(row.length-1)*pitch)/2
    ordered.forEach((node,column)=>positions.set(node.id,{
      label:node.label,row:index,x:start+column*pitch,y:GUTTER+NODE_HEIGHT/2+index*(NODE_HEIGHT+ROW_GAP)
    }))
  })
  if (groups?.length) width=placeGroups(groups,positions,pitch)
  for (const {id,position} of nodes) {
    if (!position) continue
    const node=positions.get(id)
    const [x,y]=position
    Object.assign(node,{x,y,manual:true})
  }
  // Reconnecting an edge can assign a new row to an automatic node. Reserve
  // manually placed boxes first so an automatic neighbor stays selectable.
  const placed=[...positions.values()].filter(node=>node.manual)
  let height=2*GUTTER+NODE_HEIGHT+(rows.length-1)*(NODE_HEIGHT+ROW_GAP)
  if (placed.length) for (const node of positions.values()) {
    if (node.manual) continue
    const lane=placed.filter(other=>Math.abs(other.x-node.x)<NODE_WIDTH+6).sort((a,b)=>a.y-b.y)
    for (const other of lane) {
      if (Math.abs(other.y-node.y)<NODE_HEIGHT+6) node.y=other.y+NODE_HEIGHT+6
    }
    placed.push(node)
    height=Math.max(height,node.y+NODE_HEIGHT/2+GUTTER)
  }
  return {positions,width,height}
}

function placeGroups(groups,positions,pitch) {
  const grouped=new Set(groups.flatMap(group=>group.nodes))
  const ungrouped=[...positions.keys()].filter(id=>!grouped.has(id))
  const lanes=groups.map(group=>group.nodes)
  if (ungrouped.length) lanes.push(ungrouped)
  let x=GUTTER
  for (const lane of lanes) {
    const rows=new Map()
    for (const id of lane) {
      const node=positions.get(id)
      const row=rows.get(node.row) || []
      row.push(node)
      rows.set(node.row,row)
    }
    const width=NODE_WIDTH+(Math.max(...[...rows.values()].map(row=>row.length))-1)*pitch
    for (const row of rows.values()) {
      const start=x+(width-(row.length-1)*pitch)/2
      row.forEach((node,column)=>{ node.x=start+column*pitch })
    }
    x+=width+COLUMN_GAP+GROUP_GAP
  }
  return Math.max(320,x-COLUMN_GAP-GROUP_GAP+GUTTER)
}

function pairKey(edge) {
  return edge.from<edge.to ? edge.from+':'+edge.to : edge.to+':'+edge.from
}

function cubicPoint(a,b,c,d,t) {
  const s=1-t
  return {
    x:s*s*s*a.x+3*s*s*t*b.x+3*s*t*t*c.x+t*t*t*d.x,
    y:s*s*s*a.y+3*s*s*t*b.y+3*s*t*t*c.y+t*t*t*d.y,
  }
}

const point=({x,y})=>`${x} ${y}`
const between=(a,b,t)=>({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t})

function exitSide(from,to) {
  if (!from.manual && !to.manual) return from.row<to.row ? 'bottom' : 'top'
  const dx=to.x-from.x, dy=to.y-from.y
  if (Math.abs(dx)>=NODE_WIDTH && Math.abs(dy)<NODE_HEIGHT+16) return dx>0?'right':'left'
  return dy>0?'bottom':'top'
}

const horizontal=side=>side==='left' || side==='right'

function edgePorts(edges,positions,mainEdges) {
  const ports=new Map(edges.map(edge=>[edge.id,{from:0,to:0}]))
  const groups=new Map()
  for (const edge of edges) {
    if (edge.from===edge.to) continue
    for (const [end,other] of [['from','to'],['to','from']]) {
      const node=positions.get(edge[end]), peer=positions.get(edge[other])
      const side=exitSide(node,peer)
      const id=edge[end]+':'+side
      const group=groups.get(id) || []
      const dx=peer.x-node.x, dy=peer.y-node.y
      const slope=horizontal(side) ? dy/Math.max(1,Math.abs(dx))
        : dx/Math.max(1,node.manual || peer.manual ? Math.abs(dy) : Math.abs(peer.row-node.row))
      group.push({edge,end,slope})
      groups.set(id,group)
    }
  }
  for (const group of groups.values()) {
    group.sort((a,b)=>a.slope-b.slope)
    const mainIndex=group.findIndex(({edge})=>mainEdges.has(edge.id))
    const center=mainIndex>=0 ? mainIndex : (group.length-1)/2
    const reach=Math.max(center,group.length-1-center,1)
    const step=Math.min(26,57/reach)
    group.forEach(({edge,end},index)=>{ports.get(edge.id)[end]=(index-center)*step})
  }
  return ports
}

function routePlacedNodes(from,to,ports,laneOffset) {
  function endpoint(node,peer,offset) {
    const side=exitSide(node,peer)
    const direction=side==='left' || side==='top' ? -1 : 1
    if (horizontal(side)) {
      const x=node.x+direction*NODE_WIDTH/2
      const y=node.y+Math.max(-18,Math.min(18,offset*.35))
      return [{x,y},{x:x+direction*Math.max(20,Math.abs(peer.x-node.x)-NODE_WIDTH)*.55,y:y+laneOffset}]
    }
    const x=node.x+offset
    const y=node.y+direction*NODE_HEIGHT/2
    return [{x,y},{x:x+laneOffset,y:y+direction*Math.max(34,Math.abs(peer.y-node.y)-NODE_HEIGHT)*.55}]
  }
  const [a,b]=endpoint(from,to,ports.from)
  const [d,c]=endpoint(to,from,ports.to)
  return {path:`M ${point(a)} C ${point(b)} ${point(c)} ${point(d)}`,
    candidates:[.5,.32,.68].map(t=>cubicPoint(a,b,c,d,t)),bounds:[a,b,c,d]}
}

function route(from,to,ports,lane,sideLanes,left,right,isReturn) {
  const laneOffset=lane*22
  if (from===to) {
    const port=Math.max(-40,Math.min(40,laneOffset*.42))
    const a={x:from.x-35+port,y:from.y-NODE_HEIGHT/2}
    const d={x:from.x+35+port,y:a.y}
    const extent=58+Math.abs(laneOffset)*.8
    const b={x:a.x-20+laneOffset*.5,y:a.y-extent}
    const c={x:d.x+20+laneOffset*.5,y:d.y-extent}
    return {path:`M ${point(a)} C ${point(b)} ${point(c)} ${point(d)}`,candidates:[.5,.32,.68].map(t=>cubicPoint(a,b,c,d,t)),bounds:[a,b,c,d]}
  }
  if (from.manual || to.manual) {
    const distance=Math.abs(from.y-to.y)
    const outsideDistance=isReturn ? NODE_HEIGHT+80 : NODE_HEIGHT+ROW_GAP*1.8
    if (distance < outsideDistance || horizontal(exitSide(from,to))) {
      return routePlacedNodes(from,to,ports,laneOffset)
    }
  }
  if (!isReturn && !from.manual && !to.manual && Math.abs(from.row-to.row)===1) {
    const direction=from.row<to.row?1:-1
    const a={x:from.x+ports.from,y:from.y+direction*NODE_HEIGHT/2}
    const d={x:to.x+ports.to,y:to.y-direction*NODE_HEIGHT/2}
    const b={x:a.x+laneOffset,y:a.y+direction*ROW_GAP*.42}
    const c={x:d.x+laneOffset,y:d.y-direction*ROW_GAP*.42}
    return {path:`M ${point(a)} C ${point(b)} ${point(c)} ${point(d)}`,candidates:[.5,.3,.7].map(t=>cubicPoint(a,b,c,d,t)),bounds:[a,b,c,d]}
  }
  if (!from.manual && !to.manual && from.row===to.row) {
    const a={x:from.x+ports.from,y:from.y-NODE_HEIGHT/2}
    const d={x:to.x+ports.to,y:to.y-NODE_HEIGHT/2}
    const rise=48+Math.abs(laneOffset)*1.5
    const b={x:a.x+laneOffset,y:a.y-rise}
    const c={x:d.x+laneOffset,y:d.y-rise}
    return {path:`M ${point(a)} C ${point(b)} ${point(c)} ${point(d)}`,candidates:[.5,.32,.68].map(t=>cubicPoint(a,b,c,d,t)),bounds:[a,b,c,d]}
  }
  // Route long arrows and marked returns through an outside lane so they
  // never cross a box in a row in between.
  const firstRow=Math.min(from.y,to.y)
  const lastRow=Math.max(from.y,to.y)
  const available=lanes=>{
    const index=lanes.findIndex(rows=>rows.every(([first,last])=>last<firstRow || lastRow<first))
    return index===-1 ? lanes.length : index
  }
  const midpoint=from.x+to.x-left-right
  const fromSide=isReturn && Math.sign(from.x-to.x)
  const side=fromSide || (midpoint===0 ? (available(sideLanes.get(-1))<available(sideLanes.get(1))?-1:1) : Math.sign(midpoint))
  const lanes=sideLanes.get(side)
  const index=available(lanes)
  if (index===lanes.length) lanes.push([])
  lanes[index].push([firstRow,lastRow])
  const x=side===1 ? right-GUTTER+22+index*24 : left+GUTTER-22-index*24
  const direction=from.y<to.y?1:-1
  const a={x:from.x+ports.from,y:from.y+direction*NODE_HEIGHT/2}
  const d={x:to.x+ports.to,y:to.y-direction*NODE_HEIGHT/2}
  const b={x,y:a.y+direction*34}
  const c={x,y:d.y-direction*34}
  // Join the horizontal approach to the vertical lane without a tangent break.
  const radius=Math.min(20,Math.abs(c.y-b.y)*.45)
  const shoulderX=x-side*radius
  const laneStart={x,y:b.y+direction*radius}
  const laneEnd={x,y:c.y-direction*radius}
  const candidates=[.5,.3,.7,.15,.85].map(t=>between(laneStart,laneEnd,t))
  if (isReturn) {
    const shoulder={x:shoulderX,y:c.y}, control={x:d.x,y:c.y}
    // Try the approach to the destination so a label can stay inside the columns.
    candidates.unshift(...[.38,.55].map(t=>between(between(shoulder,control,t),between(control,d,t),t)))
  }
  return {
    path:`M ${point(a)} Q ${a.x} ${b.y} ${shoulderX} ${b.y}`
      +` Q ${point(b)} ${point(laneStart)} L ${point(laneEnd)}`
      +` Q ${point(c)} ${shoulderX} ${c.y} Q ${d.x} ${c.y} ${point(d)}`,
    candidates,
    bounds:[a,b,c,d],
  }
}

function textWidth(text) {
  return Array.from(text).reduce((width,char)=>width+(
    /[\u2e80-\u9fff\p{Extended_Pictographic}]/u.test(char)?12
      : /[MW@%]/.test(char)?10 : /[il.,:' !]/.test(char)?4 : 7
  ),0)
}

function shorten(text,maxWidth) {
  if (textWidth(text)<=maxWidth) return text
  const chars=Array.from(text)
  while (textWidth(chars.join('')+'…')>maxWidth) chars.pop()
  return chars.join('')+'…'
}

function labelLines(text,maxWidth) {
  const words=text.trim().split(/\s+/u)
  const lines=[]
  while (words.length && lines.length<2) {
    let line=words.shift()
    while (words.length && textWidth(line+' '+words[0])<=maxWidth) line+=' '+words.shift()
    if (lines.length===1 && words.length) line+=' '+words.join(' ')
    lines.push(shorten(line,maxWidth))
  }
  return lines
}

function drawLabel(element,lines,x,y,lineHeight,klass) {
  if (lines.some(line=>line.endsWith('…'))) element.dataset.diagramTruncated=''
  const text=svgElement('text',{x,y,class:klass})
  lines.forEach((line,index)=>text.append(svgElement('tspan',
    {x,y:y+(index-(lines.length-1)/2)*lineHeight},line+(index<lines.length-1?' ':''))))
  element.append(text)
}

function target(kind,id,label,name,interactive,description) {
  const attrs={
    class:`workspace-diagram-part workspace-diagram-${kind}`,
    'data-diagram-kind':kind,
    'data-diagram-element':id,
    'data-diagram-label':label,
  }
  if (interactive) Object.assign(attrs,{role:'button',tabindex:0,'aria-label':name,'aria-pressed':'false','aria-keyshortcuts':'F2'})
  if (interactive && description) attrs['aria-description']=description
  const element=svgElement('g',attrs)
  element.append(svgElement('title',{},description?name+' · '+description:name))
  return element
}

function boxOverlap(a,b) {
  return Math.abs(a.x-b.x)*2<a.width+b.width+6 && Math.abs(a.y-b.y)*2<a.height+b.height+6
}

function badgePosition(candidates,width,height,occupied) {
  const side=width/2+28,step=height+5
  for (const [dx,dy] of [[0,0],[0,-step],[0,step],[-side,0],[side,0],[-side,-step],[side,-step],
    [-side,step],[side,step],[0,-step*2],[0,step*2],[-side*2,0],[side*2,0]]) {
    for (const {x,y} of candidates) {
      const box={x:x+dx,y:y+dy,width,height,anchor:{x,y}}
      if (occupied.every(other=>!boxOverlap(box,other))) return box
    }
  }
  const y=Math.max(...occupied.map(other=>other.y+other.height/2))+height/2+8
  return {x:candidates[0].x,y,width,height,anchor:candidates[0]}
}

function badgeCutout({x,y,width,height}) {
  const padding=1
  const r=BADGE_RADIUS+padding
  const w=width+padding*2-r*2, h=height+padding*2-r*2
  return `M ${x-width/2-padding+r} ${y-height/2-padding}
    h ${w} a ${r} ${r} 0 0 1 ${r} ${r} v ${h} a ${r} ${r} 0 0 1 ${-r} ${r}
    h ${-w} a ${r} ${r} 0 0 1 ${-r} ${-r} v ${-h} a ${r} ${r} 0 0 1 ${r} ${-r} Z`
}

function placeNode(node,{x,y}) {
  const label=node.querySelector('text')
  const icon=node.querySelector('.workspace-diagram-kind')
  const labelX=icon ? x+11 : x
  const offsetY=y-Number(label.getAttribute('y'))
  if (labelX===Number(label.getAttribute('x')) && !offsetY) return
  const rect=node.querySelector('[data-diagram-anchor]')
  rect.setAttribute('x',x-NODE_WIDTH/2)
  rect.setAttribute('y',y-NODE_HEIGHT/2)
  icon?.setAttribute('transform',kindPosition(x,y))
  label.setAttribute('x',labelX)
  label.setAttribute('y',y)
  for (const line of label.children) {
    line.setAttribute('x',labelX)
    line.setAttribute('y',Number(line.getAttribute('y'))+offsetY)
  }
}

const kindPosition=(x,y)=>`translate(${x-NODE_WIDTH/2+18} ${y})`

function drawGroup(scene,group,positions,bounds) {
  const nodes=group.nodes.map(id=>positions.get(id))
  const x=Math.min(...nodes.map(node=>node.x))-NODE_WIDTH/2-12
  const y=Math.min(...nodes.map(node=>node.y))-NODE_HEIGHT/2-24
  const width=Math.max(...nodes.map(node=>node.x))+NODE_WIDTH/2+12-x
  const height=Math.max(...nodes.map(node=>node.y))+NODE_HEIGHT/2+12-y
  bounds.push({x:x-8,y:y-8},{x:x+width+8,y:y+height+8})
  const element=svgElement('g',{class:'workspace-diagram-group','aria-hidden':'true'})
  element.append(
    svgElement('title',{},group.label),
    svgElement('rect',{x,y,width,height,rx:10,class:'workspace-diagram-group-box'}),
    svgElement('text',{x:x+10,y:y+15,class:'workspace-diagram-group-label'},shorten(group.label,width-20)),
  )
  scene.append(element)
}

function setDiagramFrame(svg,left,top,width,height,scale=1) {
  svg.setAttribute('viewBox',`${left} ${top} ${width} ${height}`)
  svg.setAttribute('width',width)
  svg.setAttribute('height',height)
  svg.style.setProperty('--diagram-width',width*scale+'px')
  svg.style.setProperty('--diagram-readable-width',Math.round(width*.8)+'px')
}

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

function drawDiagram(svg,diagram,interactive,{keepFrame=false,editable=false}={}) {
  const mainEdges=new Set(diagram.layout?.main_path)
  const returnEdges=new Set(diagram.layout?.return_edges)
  const {positions,width,height}=layout(diagram,mainEdges,returnEdges)
  const markerId='workspace-diagram-arrow-'+(++nextMarker)
  const clipId=markerId+'-badge-cutouts'
  const clipUrl=diagram.edges.some(edge=>edge.label?.trim()) ? `url(#${clipId})` : 'none'
  const cutouts=[]
  const scene=document.createDocumentFragment()
  const defs=svgElement('defs')
  const marker=svgElement('marker',{id:markerId,viewBox:'0 0 8 8',markerWidth:8,markerHeight:8,
    refX:7,refY:4,orient:'auto',markerUnits:'userSpaceOnUse'})
  marker.append(svgElement('path',{d:'M1 1 L7 4 L1 7',class:'workspace-diagram-arrow'}))
  defs.append(marker)
  scene.append(defs)

  const groups=new Map()
  for (const edge of diagram.edges) {
    const key=pairKey(edge)
    if (!groups.has(key)) groups.set(key,[])
    groups.get(key).push(edge.id)
  }
  const occupied=[...positions.values()].map(node=>({...node,width:NODE_WIDTH,height:NODE_HEIGHT}))
  const canvasRight=editable ? Math.max(320,...occupied.map(node=>node.x+NODE_WIDTH/2+GUTTER)) : width
  const bounds=[{x:0,y:0},{x:canvasRight,y:editable?Math.max(280,height+88):height}]
  for (const group of diagram.groups || []) drawGroup(scene,group,positions,bounds)
  const leftNode=Math.min(0,...occupied.map(node=>node.x-NODE_WIDTH/2-GUTTER))
  const rightNode=Math.max(width,...occupied.map(node=>node.x+NODE_WIDTH/2+GUTTER))
  for (const node of occupied) {
    if (!node.manual) continue
    bounds.push({x:node.x-NODE_WIDTH/2-GUTTER,y:node.y-NODE_HEIGHT/2-GUTTER},
      {x:node.x+NODE_WIDTH/2+GUTTER,y:node.y+NODE_HEIGHT/2+GUTTER})
  }
  const sideLanes=new Map([[-1,[]],[1,[]]])
  const ports=edgePorts(diagram.edges,positions,mainEdges)
  for (const edge of diagram.edges) {
    const from=positions.get(edge.from),to=positions.get(edge.to)
    const group=groups.get(pairKey(edge))
    const lane=mainEdges.has(edge.id) ? 0 : group.indexOf(edge.id)-(group.length-1)/2
    const {path,candidates,bounds:pathBounds}=route(from,to,ports.get(edge.id),lane,sideLanes,leftNode,rightNode,returnEdges.has(edge.id))
    const label=edge.label || ''
    const endpoints=from.label+' → '+to.label
    const name=label.trim() || endpoints
    const element=target('edge',edge.id,label,name,interactive,label.trim() ? endpoints : '')
    bounds.push(...pathBounds)
    if (interactive) element.append(svgElement('path',{d:path,class:'workspace-diagram-edge-hit','clip-path':clipUrl}))
    element.append(svgElement('path',{d:path,class:'workspace-diagram-wire','marker-end':`url(#${markerId})`,'clip-path':clipUrl}))
    if (!label.trim()) {
      const anchor=candidates[0]
      element.append(svgElement('circle',{cx:anchor.x,cy:anchor.y,r:9,fill:'transparent','data-diagram-anchor':''}))
      scene.append(element)
      continue
    }
    const lines=labelLines(name,146)
    const badge=badgePosition(candidates,Math.max(...lines.map(textWidth))+16,lines.length===1?22:36,occupied)
    occupied.push(badge)
    cutouts.push(badgeCutout(badge))
    bounds.push({x:badge.x-badge.width/2-8,y:badge.y-badge.height/2-8},
      {x:badge.x+badge.width/2+8,y:badge.y+badge.height/2+8})
    if (Math.abs(badge.x-badge.anchor.x)>badge.width/2 || Math.abs(badge.y-badge.anchor.y)>badge.height/2) {
      element.append(svgElement('path',{
        d:`M ${point(badge.anchor)} L ${point(badge)}`,class:'workspace-diagram-badge-leader','clip-path':clipUrl,
      }))
    }
    element.append(svgElement('rect',{x:badge.x-badge.width/2,y:badge.y-badge.height/2,width:badge.width,height:badge.height,rx:BADGE_RADIUS,
        class:'workspace-diagram-edge-badge','data-diagram-anchor':''}))
    drawLabel(element,lines,badge.x,badge.y,13,'workspace-diagram-edge-label')
    scene.append(element)
  }
  if (keepFrame) {
    // Keep the node that received pointerdown connected while rerouting wires.
    // Touch browsers keep dispatching this gesture to that original node.
    for (const child of [...svg.children]) {
      if (child.classList.contains('workspace-diagram-node')) {
        placeNode(child,positions.get(child.dataset.diagramElement))
      } else child.remove()
    }
    svg.prepend(scene)
  } else {
    const groupLabels=new Map((diagram.groups || []).flatMap(group=>group.nodes.map(id=>[id,group.label])))
    for (const {id,label,kind} of diagram.nodes) {
      const {x,y}=positions.get(id)
      const semantic=nodeKinds[kind]
      const description=[semantic?.label,groupLabels.get(id)].filter(Boolean).join(' · ')
      const element=target('node',id,label,label,interactive,description)
      element.append(svgElement('rect',{x:x-NODE_WIDTH/2,y:y-NODE_HEIGHT/2,width:NODE_WIDTH,height:NODE_HEIGHT,rx:9,
        class:'workspace-diagram-node-box','data-diagram-anchor':''}))
      if (semantic) element.append(svgElement('path',{d:semantic.path,transform:kindPosition(x,y),class:'workspace-diagram-kind',
        'data-diagram-node-kind':kind,'aria-hidden':'true'}))
      drawLabel(element,labelLines(label,NODE_WIDTH-(semantic?43:22)),x+(semantic?11:0),y,18,'workspace-diagram-node-label')
      scene.append(element)
    }
    svg.replaceChildren(scene)
  }
  const left=Math.floor(Math.min(...bounds.map(item=>item.x))),top=Math.floor(Math.min(...bounds.map(item=>item.y)))
  const viewWidth=Math.ceil(Math.max(...bounds.map(item=>item.x)))-left
  const viewHeight=Math.ceil(Math.max(...bounds.map(item=>item.y)))-top
  if (cutouts.length) {
    // Invisible hit strokes use the same gaps as the visible wires, so a badge
    // retains priority even when another edge is drawn after it.
    const clip=svgElement('clipPath',{id:clipId})
    const outer=`M ${left} ${top} h ${viewWidth} v ${viewHeight} h ${-viewWidth} Z`
    clip.append(svgElement('path',{d:[outer,...cutouts].join(' '),'clip-rule':'evenodd'}))
    defs.append(clip)
  }
  if (!keepFrame) {
    const editorFrame=editorFrames.get(svg)
    if (editorFrame) editorFrame.bounds={left,top,right:left+viewWidth,bottom:top+viewHeight}
    else setDiagramFrame(svg,left,top,viewWidth,viewHeight)
  }
}

export function renderDiagram(diagram,{interactive=true,editable=false}={}) {
  const figure=document.createElement('figure')
  figureDiagrams.set(figure,diagram)
  figure.className='workspace-diagram'
  figure.dataset.diagramId=diagram.id
  if (!editable && (interactive || diagram.title?.trim())) {
    const caption=document.createElement('figcaption')
    if (diagram.title?.trim()) {
      const title=document.createElement('span')
      title.textContent=diagram.title
      caption.append(title)
    }
    if (interactive) {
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
  if (editable) editorFrames.set(svg,{})
  drawDiagram(svg,diagram,interactive,{editable})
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
  drawDiagram(figure.querySelector('.workspace-diagram-svg'),diagram,true,{editable:true})
}

// Nodes use a fixed footprint. Preview that footprint at a free position in
// the resulting layout so adding an unconnected node cannot cover a neighbor.
export function diagramDrawBox(svg,diagram,viewport) {
  const frame=svgElement('rect',{class:'diagram-draw-box','aria-hidden':'true',width:NODE_WIDTH,height:NODE_HEIGHT,rx:9})
  const newNode={id:crypto.randomUUID(),label:'New node'}
  const positions=layout({...diagram,nodes:[...diagram.nodes,newNode]},new Set(diagram.layout?.main_path),
    new Set(diagram.layout?.return_edges)).positions
  positions.delete(newNode.id)
  const occupied=[...positions.values()]
  svg.append(frame)
  function nearest(x,y,limits) {
    const {left=-MAX_NODE_COORDINATE,right=MAX_NODE_COORDINATE,top=-MAX_NODE_COORDINATE,bottom=MAX_NODE_COORDINATE}=limits || {}
    if (left>right || top>bottom) return
    const [requestedX,requestedY]=boundDiagramPosition(x,y)
    const cx=Math.max(left,Math.min(right,requestedX)), cy=Math.max(top,Math.min(bottom,requestedY))
    // A free rectangle's nearest center is either the requested center or
    // aligned with a neighboring rectangle's expanded boundary on each axis.
    const xs=new Set([cx]),ys=new Set([cy])
    for (const node of occupied) {
      xs.add(Math.ceil(node.x+NODE_WIDTH+6)).add(Math.floor(node.x-NODE_WIDTH-6))
      ys.add(Math.ceil(node.y+NODE_HEIGHT+6)).add(Math.floor(node.y-NODE_HEIGHT-6))
    }
    let position,distance=Infinity
    for (const px of xs) for (const py of ys) {
      const d=(px-requestedX)**2+(py-requestedY)**2
      if (d>=distance || px<left || px>right || py<top || py>bottom) continue
      if (occupied.some(node=>Math.abs(node.x-px)<NODE_WIDTH+6 && Math.abs(node.y-py)<NODE_HEIGHT+6)) continue
      position=[px,py]
      distance=d
    }
    return position
  }
  const limits=viewport && {
    left:Math.max(-MAX_NODE_COORDINATE,Math.ceil(viewport.left+NODE_WIDTH/2+4)),
    right:Math.min(MAX_NODE_COORDINATE,Math.floor(viewport.right-NODE_WIDTH/2-4)),
    top:Math.max(-MAX_NODE_COORDINATE,Math.ceil(viewport.top+NODE_HEIGHT/2+4)),
    bottom:Math.min(MAX_NODE_COORDINATE,Math.floor(viewport.bottom-NODE_HEIGHT/2-4)),
  }
  function place(x,y) {
    const position=nearest(x,y,limits) || nearest(x,y) || boundDiagramPosition(x,y)
    frame.setAttribute('x',position[0]-NODE_WIDTH/2)
    frame.setAttribute('y',position[1]-NODE_HEIGHT/2)
    return position
  }
  return {place,remove:()=>frame.remove()}
}

/** @returns {[number,number]} */
export function boundDiagramPosition(x,y) {
  const bounded=value=>Math.max(-MAX_NODE_COORDINATE,Math.min(MAX_NODE_COORDINATE,Math.round(value)))
  return [bounded(x),bounded(y)]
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

export function mountDiagramMarquee(container,{allowed,preview,commit}) {
  let drag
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
      svg.append(frame)
    }
    const box=selectionBox(start,point(event,stage,svg))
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
    preview(selected)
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
  container.addEventListener('pointermove',update)
  container.addEventListener('pointerup',event=>{
    if (event.pointerId!==drag?.id) return
    const parts=update(event)
    const {box,stage,svg}=drag
    cancel()
    if (parts?.length) commit(parts,()=>visibleBox(box,stage,svg))
  })
  container.addEventListener('pointercancel',cancelPointer)
  return cancel
}

const MOVE_KEYS={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}

export function mountDiagramNodeMove(container,{prepare,started,preview,ended,commit,signal}) {
  let move, cancelledPointer, swallowClick=false
  const svgPoint=(event,svg)=>new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse())
  const nodeToMove=element=>element.closest('.workspace-diagram-node[role="button"]')

  function begin(node,pointer) {
    if (move || !node) return false
    const context=prepare(node)
    if (!context) return false
    const figure=node.closest('.workspace-diagram')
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
    drawDiagram(move.svg,{...diagram,nodes},true,{keepFrame:true})
    preview(move.node,!move.pointer)
  }

  function finish(save=false) {
    if (!move) return
    const {node,context,stage,svg,figure,pointer,active,original,position}=move
    move=null
    if (!active) {
      ended(context)
      return
    }
    node.classList.remove('moving-node-target')
    stage.classList.remove('moving-diagram-node')
    drawDiagram(svg,figureDiagrams.get(figure),true,{keepFrame:true})
    if (pointer) {
      if (!save) cancelledPointer=pointer.id
      if (stage.hasPointerCapture(pointer.id)) stage.releasePointerCapture(pointer.id)
    }
    ended(context)
    if (save && position.some((value,index)=>value!==original[index])) commit(context,position)
  }

  container.addEventListener('pointerdown',event=>{
    if (event.pointerId===cancelledPointer) cancelledPointer=undefined
    if (!event.isPrimary || event.button!==0 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    const node=nodeToMove(event.target)
    if (!node) return
    const {x,y}=svgPoint(event,node.ownerSVGElement)
    begin(node,{id:event.pointerId,touch:event.pointerType==='touch',x,y,clientX:event.clientX,clientY:event.clientY})
  })
  function track(event) {
    const pointer=move?.pointer
    if (event.pointerId!==pointer?.id) return false
    if (!move.active) {
      if (Math.hypot(event.clientX-pointer.clientX,event.clientY-pointer.clientY)<5) return false
      activate()
    }
    const {x,y}=svgPoint(event,move.svg)
    update([move.original[0]+x-pointer.x,move.original[1]+y-pointer.y])
    return true
  }
  // Chromium can pan even with touch-action on an SVG box. Handle only
  // gestures that started on a node and crossed the move threshold.
  container.addEventListener('touchmove',event=>{
    if (move?.pointer?.touch && move.active && event.cancelable) event.preventDefault()
  },{passive:false})
  document.addEventListener('pointermove',track,{signal})
  document.addEventListener('pointerup',event=>{
    const active=event.pointerId===move?.pointer?.id
    if (event.pointerId===cancelledPointer || (active && move.active && track(event))) {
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
