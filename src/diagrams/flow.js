import {drawLabel,hasFields,labelLines,setDiagramFrame,shorten,svgElement,target,textWidth,validId,validText} from './shared.js'

const NODE_WIDTH=174
const NODE_HEIGHT=56
const COLUMN_GAP=52
const ROW_GAP=106
const GUTTER=30
const BADGE_RADIUS=5
const MAX_NODE_COORDINATE=8192
export const nodeKinds={
  service:{label:'Service',path:'M -6 -5 H 6 V 5 H -6 Z M -6 -1 H 6 M -3 2 H -1'},
  database:{label:'Database',path:'M -6 -4 C -6 -7 6 -7 6 -4 S -6 -1 -6 -4 V 4 C -6 7 6 7 6 4 V -4 M -6 0 C -6 3 6 3 6 0'},
  queue:{label:'Queue',path:'M -6 -4 H 6 M -6 0 H 6 M -6 4 H 6'},
  external:{label:'External actor',path:'M -7 6 C -7 0 7 0 7 6 M 3 -4 A 3 3 0 1 1 -3 -4 A 3 3 0 1 1 3 -4'},
  decision:{label:'Decision'},
  terminal:{label:'Start / End'},
}
export const edgeStyles={solid:'Solid',dashed:'Dashed',bidirectional:'Bidirectional'}

const GROUP_GAP=24
let nextMarker=0
const flowScenes=new WeakMap()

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
/** @typedef {{id:string,from:string,to:string,label?:string,style?:keyof typeof edgeStyles}} WorkspaceDiagramEdge */
/** @typedef {{id:string,type?:'flow',title?:string,nodes:WorkspaceDiagramNode[],edges:WorkspaceDiagramEdge[],groups?:{id:string,label:string,nodes:string[]}[],layout?:{main_path?:string[],return_edges?:string[]}}} FlowDiagram */

/** @returns {FlowDiagram|null} */
function parseFlow(diagram) {
  if (!hasFields(diagram,['id','type','title','nodes','edges','groups','layout'])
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
      || (Object.hasOwn(edge,'style') && (typeof edge.style!=='string' || !Object.hasOwn(edgeStyles,edge.style)))
      || !hasFields(edge,['id','from','to','label','style'])) return null
    edges.set(edge.id,edge)
  }
  if (Object.hasOwn(diagram,'layout') && !validLayout(diagram.layout,edges)) return null
  delete diagram.type
  for (const edge of diagram.edges) if (edge.style==='solid') delete edge.style
  return diagram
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
      label:node.label,kind:node.kind,row:index,x:start+column*pitch,y:GUTTER+NODE_HEIGHT/2+index*(NODE_HEIGHT+ROW_GAP)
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

// Connect at the visible boundary while keeping the same layout footprint.
function verticalPort(node,offset,direction) {
  const inset=node.kind==='decision' ? Math.abs(offset)*NODE_HEIGHT/NODE_WIDTH : 0
  return {x:node.x+offset,y:node.y+direction*(NODE_HEIGHT/2-inset)}
}

function horizontalPort(node,offset,direction) {
  const radius=NODE_HEIGHT/2
  let reach=NODE_WIDTH/2
  if (node.kind==='decision') reach*=1-Math.abs(offset)/radius
  if (node.kind==='terminal') reach+=Math.sqrt(radius**2-offset**2)-radius
  return {x:node.x+direction*reach,y:node.y+offset}
}

function routePlacedNodes(from,to,ports,laneOffset) {
  function endpoint(node,peer,offset) {
    const side=exitSide(node,peer)
    const direction=side==='left' || side==='top' ? -1 : 1
    if (horizontal(side)) {
      const {x,y}=horizontalPort(node,Math.max(-18,Math.min(18,offset*.35)),direction)
      return [{x,y},{x:x+direction*Math.max(20,Math.abs(peer.x-node.x)-NODE_WIDTH)*.55,y:y+laneOffset}]
    }
    const {x,y}=verticalPort(node,offset,direction)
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
    const a=verticalPort(from,-35+port,-1)
    const d=verticalPort(to,35+port,-1)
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
    const a=verticalPort(from,ports.from,direction)
    const d=verticalPort(to,ports.to,-direction)
    const b={x:a.x+laneOffset,y:a.y+direction*ROW_GAP*.42}
    const c={x:d.x+laneOffset,y:d.y-direction*ROW_GAP*.42}
    return {path:`M ${point(a)} C ${point(b)} ${point(c)} ${point(d)}`,candidates:[.5,.3,.7].map(t=>cubicPoint(a,b,c,d,t)),bounds:[a,b,c,d]}
  }
  if (!from.manual && !to.manual && from.row===to.row) {
    const a=verticalPort(from,ports.from,-1)
    const d=verticalPort(to,ports.to,-1)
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
  const a=verticalPort(from,ports.from,direction)
  const d=verticalPort(to,ports.to,-direction)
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

function boxOverlap(a,b,clearance) {
  return Math.abs(a.x-b.x)*2<a.width+b.width+clearance && Math.abs(a.y-b.y)*2<a.height+b.height+clearance
}

function badgePosition(candidates,width,height,occupied,clearance) {
  const side=width/2+28,step=height+5
  for (const [dx,dy] of [[0,0],[0,-step],[0,step],[-side,0],[side,0],[-side,-step],[side,-step],
    [-side,step],[side,step],[0,-step*2],[0,step*2],[-side*2,0],[side*2,0]]) {
    for (const {x,y} of candidates) {
      const box={x:x+dx,y:y+dy,width,height,anchor:{x,y}}
      if (occupied.every(other=>!boxOverlap(box,other,clearance))) return box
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

function setGeometry(element,geometry) {
  for (const [name,value] of Object.entries(geometry)) {
    const next=String(value)
    if (element.getAttribute(name)!==next) element.setAttribute(name,next)
  }
}

function placeLabel(label,x,y,lineHeight) {
  if (x===Number(label.getAttribute('x')) && y===Number(label.getAttribute('y'))) return
  setGeometry(label,{x,y})
  for (const [index,line] of [...label.children].entries()) {
    setGeometry(line,{x,y:y+(index-(label.children.length-1)/2)*lineHeight})
  }
}

function placeNode(node,{x,y}) {
  const label=node.querySelector('text')
  const icon=node.querySelector('.workspace-diagram-kind')
  const shape=node.querySelector('[data-diagram-anchor]')
  const diamond=shape.tagName==='polygon'
  setGeometry(shape,nodeShapePosition(x,y,diamond))
  if (icon) setGeometry(icon,{transform:kindPosition(x,y)})
  placeLabel(label,icon ? x+11 : x,y,diamond?15:18)
}

function nodeShapePosition(x,y,diamond) {
  const halfWidth=NODE_WIDTH/2,halfHeight=NODE_HEIGHT/2
  return diamond
    ? {points:`${x},${y-halfHeight} ${x+halfWidth},${y} ${x},${y+halfHeight} ${x-halfWidth},${y}`}
    : {x:x-halfWidth,y:y-halfHeight}
}

const kindPosition=(x,y)=>`translate(${x-NODE_WIDTH/2+18} ${y})`

function drawGroup(scene,group,positions,bounds) {
  const nodes=group.nodes.map(id=>positions.get(id))
  const x=Math.min(...nodes.map(node=>node.x))-NODE_WIDTH/2-12
  const y=Math.min(...nodes.map(node=>node.y))-NODE_HEIGHT/2-24
  const width=Math.max(...nodes.map(node=>node.x))+NODE_WIDTH/2+12-x
  const height=Math.max(...nodes.map(node=>node.y))+NODE_HEIGHT/2+12-y
  bounds.push({x:x-8,y:y-8},{x:x+width+8,y:y+height+8})
  let element=scene.groups.get(group.id)
  if (!element) {
    element=svgElement('g',{class:'workspace-diagram-group','aria-hidden':'true'})
    element.append(
      svgElement('title',{},group.label),
      svgElement('rect',{rx:10,class:'workspace-diagram-group-box'}),
      svgElement('text',{class:'workspace-diagram-group-label'}),
    )
    scene.groups.set(group.id,element)
    scene.fragment.append(element)
  }
  const [,box,label]=element.children
  setGeometry(box,{x,y,width,height})
  setGeometry(label,{x:x+10,y:y+15})
  const text=shorten(group.label,width-20)
  if (label.textContent!==text) label.textContent=text
}

function createFlowScene(diagram) {
  const fragment=document.createDocumentFragment()
  const defs=svgElement('defs')
  const markerId='workspace-diagram-arrow-'+(++nextMarker)
  const marker=svgElement('marker',{id:markerId,viewBox:'0 0 8 8',markerWidth:8,markerHeight:8,
    refX:7,refY:4,orient:'auto-start-reverse',markerUnits:'userSpaceOnUse'})
  marker.append(svgElement('path',{d:'M1 1 L7 4 L1 7',class:'workspace-diagram-arrow'}))
  defs.append(marker)
  fragment.append(defs)
  let clip, clipUrl='none'
  if (diagram.edges.some(edge=>edge.label?.trim())) {
    const clipId=markerId+'-badge-cutouts'
    const cutouts=svgElement('clipPath',{id:clipId})
    clip=svgElement('path',{'clip-rule':'evenodd'})
    cutouts.append(clip)
    defs.append(cutouts)
    clipUrl=`url(#${clipId})`
  }
  return {fragment,markerUrl:`url(#${markerId})`,clip,clipUrl,groups:new Map(),edges:new Map(),nodes:new Map()}
}

function drawEdge(scene,edge,from,to,interactive) {
  const label=edge.label || ''
  const arrow=edge.style==='bidirectional'?' ↔ ':' → '
  const endpoints=from.label+arrow+to.label
  const name=label.trim() || endpoints
  const element=target('edge',edge.id,label,name,interactive,label.trim() ? endpoints : '',true)
  const {clipUrl,markerUrl}=scene
  const hit=interactive && svgElement('path',{class:'workspace-diagram-edge-hit','clip-path':clipUrl})
  if (hit) element.append(hit)
  const wireClass='workspace-diagram-wire'+(edge.style==='dashed'?' workspace-diagram-wire-dashed':'')
  const wire=svgElement('path',{class:wireClass,'marker-end':markerUrl,'clip-path':clipUrl,
    ...(edge.style==='bidirectional'?{'marker-start':markerUrl}:{})})
  element.append(wire)
  scene.fragment.append(element)
  if (!label.trim()) {
    const anchor=svgElement('circle',{r:9,fill:'transparent','data-diagram-anchor':''})
    element.append(anchor)
    return {hit,wire,anchor}
  }
  const lines=labelLines(name,146)
  const anchor=svgElement('rect',{rx:BADGE_RADIUS,class:'workspace-diagram-edge-badge','data-diagram-anchor':''})
  element.append(anchor)
  drawLabel(element,lines,0,0,13,'workspace-diagram-edge-label')
  return {hit,wire,anchor,label:element.lastElementChild,leader:null,
    width:Math.max(...lines.map(textWidth))+16,height:lines.length===1?22:36}
}

export function renderFlow(svg,diagram,interactive,{keepFrame=false,editable=false,frame=undefined}={}) {
  const mainEdges=new Set(diagram.layout?.main_path)
  const returnEdges=new Set(diagram.layout?.return_edges)
  const {positions,width,height}=layout(diagram,mainEdges,returnEdges)
  // During a drag only positions change. Keep event targets, focus, selection,
  // and fragment IDs attached while the full routing calculation runs again.
  const existing=keepFrame && flowScenes.get(svg)
  const scene=existing || createFlowScene(diagram)
  const cutouts=[]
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
    let parts=scene.edges.get(edge.id)
    if (!parts) {
      parts=drawEdge(scene,edge,from,to,interactive)
      scene.edges.set(edge.id,parts)
    }
    bounds.push(...pathBounds)
    if (parts.hit) setGeometry(parts.hit,{d:path})
    setGeometry(parts.wire,{d:path})
    if (!parts.label) {
      const {x,y}=candidates[0]
      setGeometry(parts.anchor,{cx:x,cy:y})
      continue
    }
    // A centered badge needs room for both arrowheads in a narrow gap.
    const clearance=edge.style==='bidirectional'?18:6
    const badge=badgePosition(candidates,parts.width,parts.height,occupied,clearance)
    const {x,y,width,height,anchor}=badge
    occupied.push(badge)
    cutouts.push(badgeCutout(badge))
    bounds.push({x:x-width/2-8,y:y-height/2-8},{x:x+width/2+8,y:y+height/2+8})
    if (Math.abs(x-anchor.x)>width/2 || Math.abs(y-anchor.y)>height/2) {
      parts.leader ||= svgElement('path',{class:'workspace-diagram-badge-leader','clip-path':scene.clipUrl})
      setGeometry(parts.leader,{d:`M ${point(anchor)} L ${point(badge)}`})
      if (!parts.leader.parentNode) parts.anchor.before(parts.leader)
    } else {
      parts.leader?.remove()
    }
    setGeometry(parts.anchor,{x:x-width/2,y:y-height/2,width,height})
    placeLabel(parts.label,x,y,13)
  }
  if (existing) {
    for (const [id,node] of scene.nodes) placeNode(node,positions.get(id))
  } else {
    const groupLabels=new Map((diagram.groups || []).flatMap(group=>group.nodes.map(id=>[id,group.label])))
    for (const {id,label,kind} of diagram.nodes) {
      const {x,y}=positions.get(id)
      const semantic=nodeKinds[kind]
      const description=[semantic?.label,groupLabels.get(id)].filter(Boolean).join(' · ')
      const element=target('node',id,label,label,interactive,description,true)
      const diamond=kind==='decision'
      const geometry=nodeShapePosition(x,y,diamond)
      element.append(svgElement(diamond?'polygon':'rect',{
        ...geometry,...(!diamond?{width:NODE_WIDTH,height:NODE_HEIGHT,rx:kind==='terminal'?NODE_HEIGHT/2:9}:{}),
        class:'workspace-diagram-node-box','data-diagram-anchor':'',...(semantic && !semantic.path?{'data-diagram-node-kind':kind}:{}),
      }))
      if (semantic?.path) element.append(svgElement('path',{d:semantic.path,transform:kindPosition(x,y),class:'workspace-diagram-kind',
        'data-diagram-node-kind':kind,'aria-hidden':'true'}))
      // Keep wrapped labels within the narrower area above and below the center.
      const maxWidth=diamond ? (textWidth(label)<=126?126:86) : NODE_WIDTH-(semantic?.path?43:kind==='terminal'?40:22)
      drawLabel(element,labelLines(label,maxWidth),x+(semantic?.path?11:0),y,diamond?15:18,'workspace-diagram-node-label')
      scene.nodes.set(id,element)
      scene.fragment.append(element)
    }
    svg.replaceChildren(scene.fragment)
    flowScenes.set(svg,scene)
  }
  const left=Math.floor(Math.min(...bounds.map(item=>item.x))),top=Math.floor(Math.min(...bounds.map(item=>item.y)))
  const viewWidth=Math.ceil(Math.max(...bounds.map(item=>item.x)))-left
  const viewHeight=Math.ceil(Math.max(...bounds.map(item=>item.y)))-top
  if (scene.clip) {
    // Invisible hit strokes use the same gaps as the visible wires, so a badge
    // retains priority even when another edge is drawn after it.
    const outer=`M ${left} ${top} h ${viewWidth} v ${viewHeight} h ${-viewWidth} Z`
    setGeometry(scene.clip,{d:[outer,...cutouts].join(' ')})
  }
  if (!keepFrame) {
    if (frame) frame.bounds={left,top,right:left+viewWidth,bottom:top+viewHeight}
    else setDiagramFrame(svg,left,top,viewWidth,viewHeight)
  }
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

function describeFlow({nodes,edges}) {
  const labels=new Map(nodes.map(({id,label})=>[id,label]))
  const connected=new Set(edges.flatMap(({from,to})=>[from,to]))
  return [
    ...edges.map(({from,to,label,style})=>labels.get(from)+(style==='bidirectional'?' ↔ ':' → ')+labels.get(to)
      +(label?.trim()?' ('+label.trim()+')':'')),
    ...nodes.filter(({id})=>!connected.has(id)).map(({label})=>label),
  ].join(' • ')
}

/** @type {import('./registry.js').DiagramHandler<FlowDiagram>} */
export const flowHandler={
  type:'flow',
  editable:true,
  parse:parseFlow,
  render:renderFlow,
  describe:describeFlow,
  elementInfo(diagram,kind,id) {
    if (kind==='node') return diagram.nodes.find(node=>node.id===id) || null
    if (kind==='edge') return diagram.edges.find(edge=>edge.id===id) || null
    return null
  },
}
