import './diagram.css'

const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const CONTROL=/\p{Cc}/u
const SVG='http://www.w3.org/2000/svg'
const NODE_WIDTH=174
const NODE_HEIGHT=56
const COLUMN_GAP=52
const ROW_GAP=106
const GUTTER=30
const BADGE_HEIGHT=22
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

export function parseDiagram(source) {
  const line=source.trim()
  if (/[\r\n]/.test(line)) return null
  let diagram
  try { diagram=JSON.parse(line) }
  catch { return null }
  if (!diagram || !validId(diagram.id)
    || !hasFields(diagram,['id','title','nodes','edges'])
    || (diagram.title!=null && !validText(diagram.title))
    || !Array.isArray(diagram.nodes) || !diagram.nodes.length || diagram.nodes.length>24
    || !Array.isArray(diagram.edges) || diagram.edges.length>48) return null
  const nodes=new Set()
  for (const node of diagram.nodes) {
    if (!node || !validId(node.id) || nodes.has(node.id)
      || !validText(node.label) || !node.label.trim() || !hasFields(node,['id','label'])) return null
    nodes.add(node.id)
  }
  const edges=new Set()
  for (const edge of diagram.edges) {
    if (!edge || !validId(edge.id) || edges.has(edge.id)
      || !nodes.has(edge.from) || !nodes.has(edge.to)
      || (edge.label!=null && !validText(edge.label))
      || !hasFields(edge,['id','from','to','label'])) return null
    edges.add(edge.id)
  }
  return diagram
}

function svgElement(tag,attributes={},text) {
  const element=document.createElementNS(SVG,tag)
  for (const [name,value] of Object.entries(attributes)) element.setAttribute(name,value)
  if (text!==undefined) element.textContent=text
  return element
}

// Visit available nodes in document order. In a cycle, break the tie in the
// same order and route the resulting backward arrows around the graph.
function layout({nodes,edges}) {
  const remaining=new Map(nodes.map(node=>[node.id,{...node,rank:0,incoming:0,next:[]}]))
  for (const {from,to} of edges) {
    if (from===to) continue
    remaining.get(from).next.push(to)
    remaining.get(to).incoming++
  }
  const connected=new Set(edges.filter(edge=>edge.from!==edge.to).flatMap(edge=>[edge.from,edge.to]))
  const columns=new Map()
  const islands=[]
  while (remaining.size) {
    const available=[...remaining.values()]
    const node=available.find(item=>item.incoming===0) || available[0]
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
  const width=Math.max(320,Math.max(...rows.map(row=>row.length))*(NODE_WIDTH+COLUMN_GAP)-COLUMN_GAP+2*GUTTER)
  const positions=new Map()
  rows.forEach((row,index)=>{
    const start=(width-(row.length-1)*(NODE_WIDTH+COLUMN_GAP))/2
    row.forEach((node,column)=>positions.set(node.id,{
      label:node.label,row:index,x:start+column*(NODE_WIDTH+COLUMN_GAP),y:GUTTER+NODE_HEIGHT/2+index*(NODE_HEIGHT+ROW_GAP)
    }))
  })
  return {positions,width,height:2*GUTTER+NODE_HEIGHT+(rows.length-1)*(NODE_HEIGHT+ROW_GAP)}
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

function route(from,to,lane,sideLanes,width) {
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
  if (Math.abs(from.row-to.row)===1) {
    const direction=from.row<to.row?1:-1
    const port=Math.max(-60,Math.min(60,laneOffset*.45))
    const a={x:from.x+port,y:from.y+direction*NODE_HEIGHT/2}
    const d={x:to.x+port,y:to.y-direction*NODE_HEIGHT/2}
    const b={x:a.x+laneOffset,y:a.y+direction*ROW_GAP*.42}
    const c={x:d.x+laneOffset,y:d.y-direction*ROW_GAP*.42}
    return {path:`M ${point(a)} C ${point(b)} ${point(c)} ${point(d)}`,candidates:[.5,.3,.7].map(t=>cubicPoint(a,b,c,d,t)),bounds:[a,b,c,d]}
  }
  if (from.row===to.row) {
    const a={x:from.x,y:from.y-NODE_HEIGHT/2}
    const d={x:to.x,y:to.y-NODE_HEIGHT/2}
    const rise=48+Math.abs(laneOffset)*1.5
    const b={x:a.x+laneOffset,y:a.y-rise}
    const c={x:d.x+laneOffset,y:d.y-rise}
    return {path:`M ${point(a)} C ${point(b)} ${point(c)} ${point(d)}`,candidates:[.5,.32,.68].map(t=>cubicPoint(a,b,c,d,t)),bounds:[a,b,c,d]}
  }
  // Route arrows that span several rows through an outside lane so they
  // never cross a box in a row in between.
  const side=from.x+to.x<width?-1:1
  const firstRow=Math.min(from.row,to.row)
  const lastRow=Math.max(from.row,to.row)
  const lanes=sideLanes.get(side)
  let index=lanes.findIndex(rows=>rows.every(([first,last])=>last<firstRow || lastRow<first))
  if (index===-1) index=lanes.push([])-1
  lanes[index].push([firstRow,lastRow])
  const x=side===1 ? width-GUTTER+22+index*24 : GUTTER-22-index*24
  const direction=from.row<to.row?1:-1
  const a={x:from.x,y:from.y+direction*NODE_HEIGHT/2}
  const d={x:to.x,y:to.y-direction*NODE_HEIGHT/2}
  const b={x,y:a.y+direction*34}
  const c={x,y:d.y-direction*34}
  return {
    path:`M ${point(a)} Q ${a.x} ${b.y} ${point(b)} L ${point(c)} Q ${d.x} ${c.y} ${point(d)}`,
    candidates:[.5,.3,.7,.15,.85].map(t=>between(b,c,t)),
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

function nodeLines(text) {
  const words=text.trim().split(/\s+/u)
  const lines=[]
  const maxWidth=NODE_WIDTH-22
  while (words.length && lines.length<2) {
    let line=words.shift()
    while (words.length && textWidth(line+' '+words[0])<=maxWidth) line+=' '+words.shift()
    if (lines.length===1 && words.length) line+=' '+words.join(' ')
    lines.push(shorten(line,maxWidth))
  }
  return lines
}

function target(kind,id,label,name,interactive,description) {
  const attrs={
    class:`workspace-diagram-part workspace-diagram-${kind}`,
    'data-diagram-kind':kind,
    'data-diagram-element':id,
    'data-diagram-label':label,
  }
  if (interactive) Object.assign(attrs,{role:'button',tabindex:0,'aria-label':name,'aria-pressed':'false'})
  if (interactive && description) attrs['aria-description']=description
  const element=svgElement('g',attrs)
  element.append(svgElement('title',{},description?name+' · '+description:name))
  return element
}

function boxOverlap(a,b) {
  return Math.abs(a.x-b.x)*2<a.width+b.width+6 && Math.abs(a.y-b.y)*2<a.height+b.height+6
}

function badgePosition(candidates,width,occupied) {
  const side=width/2+28
  for (const [dx,dy] of [[0,0],[0,-27],[0,27],[-side,0],[side,0],[-side,-27],[side,-27],
    [-side,27],[side,27],[0,-54],[0,54],[-side*2,0],[side*2,0]]) {
    for (const {x,y} of candidates) {
      const box={x:x+dx,y:y+dy,width,height:BADGE_HEIGHT,anchor:{x,y}}
      if (occupied.every(other=>!boxOverlap(box,other))) return box
    }
  }
  const y=Math.max(...occupied.map(other=>other.y+other.height/2))+BADGE_HEIGHT/2+8
  return {x:candidates[0].x,y,width,height:BADGE_HEIGHT,anchor:candidates[0]}
}

export function renderDiagram(diagram,{interactive=true}={}) {
  const {positions,width,height}=layout(diagram)
  const figure=document.createElement('figure')
  figure.className='workspace-diagram'
  figure.dataset.diagramId=diagram.id
  if (diagram.title?.trim()) {
    const caption=document.createElement('figcaption')
    caption.textContent=diagram.title
    figure.append(caption)
  }
  const stage=document.createElement('div')
  stage.className='workspace-diagram-stage'
  const svg=svgElement('svg',{class:'workspace-diagram-svg',role:interactive?'group':'img','aria-label':diagram.title?.trim() || 'Diagram'})
  const markerId='workspace-diagram-arrow-'+(++nextMarker)
  const defs=svgElement('defs')
  const marker=svgElement('marker',{id:markerId,viewBox:'0 0 8 8',markerWidth:8,markerHeight:8,
    refX:7,refY:4,orient:'auto',markerUnits:'userSpaceOnUse'})
  marker.append(svgElement('path',{d:'M1 1 L7 4 L1 7',class:'workspace-diagram-arrow'}))
  defs.append(marker)
  svg.append(defs)

  const groups=new Map()
  for (const edge of diagram.edges) {
    const key=pairKey(edge)
    if (!groups.has(key)) groups.set(key,[])
    groups.get(key).push(edge.id)
  }
  const bounds=[{x:0,y:0},{x:width,y:height}]
  const occupied=[...positions.values()].map(node=>({...node,width:NODE_WIDTH,height:NODE_HEIGHT}))
  const sideLanes=new Map([[-1,[]],[1,[]]])
  for (const edge of diagram.edges) {
    const from=positions.get(edge.from),to=positions.get(edge.to)
    const group=groups.get(pairKey(edge))
    const lane=group.indexOf(edge.id)-(group.length-1)/2
    const {path,candidates,bounds:pathBounds}=route(from,to,lane,sideLanes,width)
    const label=edge.label || ''
    const name=label.trim() || edge.id
    const element=target('edge',edge.id,label,name,interactive,from.label+' → '+to.label)
    const text=shorten(name,130)
    const badge=badgePosition(candidates,textWidth(text)+16,occupied)
    occupied.push(badge)
    bounds.push(...pathBounds,{x:badge.x-badge.width/2-8,y:badge.y-badge.height/2-8},
      {x:badge.x+badge.width/2+8,y:badge.y+badge.height/2+8})
    if (interactive) element.append(svgElement('path',{d:path,class:'workspace-diagram-edge-hit'}))
    if (Math.abs(badge.x-badge.anchor.x)>badge.width/2 || Math.abs(badge.y-badge.anchor.y)>badge.height/2) {
      element.append(svgElement('path',{
        d:`M ${point(badge.anchor)} L ${point(badge)}`,class:'workspace-diagram-badge-leader',
      }))
    }
    element.append(
      svgElement('path',{d:path,class:'workspace-diagram-wire','marker-end':`url(#${markerId})`}),
      svgElement('rect',{x:badge.x-badge.width/2,y:badge.y-badge.height/2,width:badge.width,height:badge.height,rx:5,
        class:'workspace-diagram-edge-badge','data-diagram-anchor':''}),
      svgElement('text',{x:badge.x,y:badge.y,class:'workspace-diagram-edge-label'},text),
    )
    svg.append(element)
  }
  for (const {id,label} of diagram.nodes) {
    const {x,y}=positions.get(id)
    const element=target('node',id,label,label,interactive)
    const lines=nodeLines(label)
    element.append(svgElement('rect',{x:x-NODE_WIDTH/2,y:y-NODE_HEIGHT/2,width:NODE_WIDTH,height:NODE_HEIGHT,rx:9,
      class:'workspace-diagram-node-box','data-diagram-anchor':''}))
    lines.forEach((line,index)=>element.append(svgElement('text',{x,y:y+(index-(lines.length-1)/2)*18,
      class:'workspace-diagram-node-label'},line)))
    svg.append(element)
  }
  const left=Math.floor(Math.min(...bounds.map(item=>item.x))),top=Math.floor(Math.min(...bounds.map(item=>item.y)))
  const viewWidth=Math.ceil(Math.max(...bounds.map(item=>item.x)))-left
  const viewHeight=Math.ceil(Math.max(...bounds.map(item=>item.y)))-top
  svg.setAttribute('viewBox',`${left} ${top} ${viewWidth} ${viewHeight}`)
  svg.setAttribute('width',viewWidth)
  svg.setAttribute('height',viewHeight)
  stage.append(svg)
  figure.append(stage)
  return figure
}
