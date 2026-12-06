import {drawLabel,hasFields,labelLines,setDiagramFrame,svgElement,target,textWidth,validId,validText} from './shared.js'

const STATE_WIDTH=190
const STATE_HEIGHT=78
const COLUMN_PITCH=217
const TRACK_GAP=50
const GUTTER=23
let nextClip=0
const stateKinds=['initial','normal','terminal','error']
const transitionKinds=['normal','error','return']

function entries(items,min,max,fields,validate) {
  if (!Array.isArray(items) || items.length<min || items.length>max) return false
  const seen=new Set()
  return items.every(item=>{
    if (!item || !hasFields(item,fields) || !validId(item.id) || seen.has(item.id) || !validate(item)) return false
    seen.add(item.id)
    return true
  })
}

const hasLabel=item=>validText(item.label) && !!item.label.trim()
const optionalText=(item,key)=>!Object.hasOwn(item,key) || validText(item[key])

function parseState(diagram) {
  if (!hasFields(diagram,['id','type','title','states','transitions','groups']) || !optionalText(diagram,'title')) return null
  if (!entries(diagram.states,1,24,['id','label','kind','description'],item=>hasLabel(item) &&
    optionalText(item,'description') && (!Object.hasOwn(item,'kind') || stateKinds.includes(item.kind)))) return null
  const states=new Set(diagram.states.map(({id})=>id))
  if (!entries(diagram.transitions,0,48,['id','from','to','label','guard','kind'],item=>
    states.has(item.from) && states.has(item.to) && optionalText(item,'label') && optionalText(item,'guard') &&
    (!Object.hasOwn(item,'kind') || transitionKinds.includes(item.kind)))) return null
  const grouped=new Set()
  if (!entries(diagram.groups===undefined?[]:diagram.groups,0,12,['id','label','states'],group=>{
    if (!hasLabel(group) || !Array.isArray(group.states) || !group.states.length) return false
    return group.states.every(id=>{
      if (!states.has(id) || grouped.has(id)) return false
      grouped.add(id)
      return true
    })
  })) return null
  return diagram
}

/** @param {{label?:string,guard?:string}} transition */
function transitionLabel({label,guard}) {
  return [label?.trim(),guard?.trim() && '['+guard.trim()+']'].filter(Boolean).join(' ')
}

function rankStates(states,transitions) {
  const positions=new Map(states.map(state=>[state.id,{...state,rank:0,incoming:0,next:[]}]))
  for (const edge of transitions) {
    if (edge.kind==='return' || edge.from===edge.to) continue
    positions.get(edge.from).next.push(edge.to)
    positions.get(edge.to).incoming++
  }
  const remaining=new Map(positions)
  while (remaining.size) {
    const available=[...remaining.values()]
    // Break ordinary cycles in document order while preserving incoming-free
    // start states and all forward ordering outside the cycle.
    const state=available.find(item=>item.incoming===0) || available[0]
    remaining.delete(state.id)
    for (const id of state.next) {
      const next=remaining.get(id)
      if (!next) continue
      next.rank=Math.max(next.rank,state.rank+1)
      next.incoming--
    }
  }
  const hasTerminal=states.some(state=>state.kind==='terminal')
  const hasOther=states.some(state=>state.kind!=='terminal')
  const bottom=Math.max(hasTerminal && hasOther?1:0,...[...positions.values()].map(state=>state.rank))
  for (const state of positions.values()) {
    if (state.kind==='terminal' && !state.next.length) state.rank=bottom
  }
  return positions
}

function placeColumns(positions,groups) {
  const grouped=new Set(groups.flatMap(group=>group.states))
  const ungrouped=[...positions.keys()].filter(id=>!grouped.has(id))
  const tracks=[...groups.map(group=>group.states),...(ungrouped.length?[ungrouped]:[])]
  let left=GUTTER
  for (const track of tracks) {
    const rows=new Map()
    for (const id of track) {
      const node=positions.get(id)
      const row=rows.get(node.rank) || []
      row.push(node)
      rows.set(node.rank,row)
    }
    const columns=Math.max(...[...rows.values()].map(row=>row.length))
    const trackWidth=STATE_WIDTH+(columns-1)*COLUMN_PITCH
    for (const row of rows.values()) row.forEach((node,index)=>{
      node.x=left+trackWidth/2+(index-(row.length-1)/2)*COLUMN_PITCH
    })
    left+=trackWidth+TRACK_GAP
  }
  return left-TRACK_GAP
}

// Allocate a vertical slot only where paths or badges share horizontal
// space. Long and return transitions reuse outside lanes across disjoint ranks.
function routeTransitions(transitions,positions,right) {
  const bands=new Map(),lanes={left:[],right:[]},ports=new Map()
  function reserve(band,left,right,firstSlot=0) {
    const slots=bands.get(band) || []
    let index=slots.findIndex((segments,index)=>index>=firstSlot && segments.every(segment=>right+12<segment.left || segment.right+12<left))
    if (index===-1) {
      index=slots.length
      slots.push([])
    }
    slots[index].push({left,right})
    bands.set(band,slots)
    return {band,index}
  }
  function port(node,side,targetX) {
    const key=node.id+':'+side
    const offsets=ports.get(key) || []
    const endpoint={node,side,x:node.x,targetX}
    offsets.push(endpoint)
    ports.set(key,offsets)
    return endpoint
  }
  const ordered=transitions.map((edge,index)=>{
    const from=positions.get(edge.from),to=positions.get(edge.to)
    const direct=from===to || (Math.abs(to.rank-from.rank)<=1 && edge.kind!=='return')
    return {edge,index,from,to,direct,span:Math.abs(to.x-from.x)}
  })
  // Reserve wider direct fan-out edges first so their higher horizontal channel
  // stays outside shorter sibling transitions leaving the same state.
  ordered.sort((a,b)=>(b.direct-a.direct) || (b.direct ? b.span-a.span : 0) || a.index-b.index)
  const routed=new Array(transitions.length)
  for (const {edge,index,from,to,direct} of ordered) {
    const label=transitionLabel(edge)
    const lines=label?labelLines(label,212):[]
    const width=label?Math.max(...lines.map(textWidth))+22:18
    const direction=Math.sign(to.rank-from.rank)
    const startSide=direction===1?1:-1
    const endSide=direction===-1?1:-1
    const startBand=from.rank+(startSide===1?1:0)
    const endBand=to.rank+(endSide===1?1:0)
    if (direct) {
      const a=port(from,startSide,to.x)
      const b=port(to,endSide,from.x)
      const center=(from.x+to.x)/2
      const slot=reserve(startBand,Math.min(from.x,to.x,center-width/2)-35,Math.max(from.x,to.x,center+width/2)+35)
      routed[index]={edge,from,to,label,lines,width,a,b,slot}
      continue
    }
    const side=(from.x+to.x)/2<(GUTTER+right)/2?'left':'right'
    const ranges=lanes[side]
    const first=Math.min(startBand,endBand),last=Math.max(startBand,endBand)
    let lane=ranges.findIndex(used=>used.every(([start,end])=>last<start || end<first))
    if (lane===-1) {
      lane=ranges.length
      ranges.push([])
    }
    ranges[lane].push([first,last])
    const x=side==='left'?GUTTER-39-lane*23:right+39+lane*23
    const a=port(from,startSide,x)
    const b=port(to,endSide,x)
    const reserveEnd=firstSlot=>reserve(endBand,Math.min(x,to.x),Math.max(x,to.x),firstSlot)
    const reserveStart=firstSlot=>reserve(startBand,Math.min(x,from.x),Math.max(x,from.x),firstSlot)
    let slot,endSlot
    if (startBand===endBand && direction>=0) {
      slot=reserveStart(0)
      endSlot=reserveEnd(slot.index+1)
    } else {
      endSlot=reserveEnd(0)
      slot=reserveStart(startBand===endBand?endSlot.index+1:0)
    }
    routed[index]={edge,from,to,label,lines,width,a,b,slot,endSlot,x,side}
  }
  const routes=routed
  for (const endpoints of ports.values()) {
    endpoints.sort((a,b)=>a.targetX-b.targetX)
    const step=Math.min(31,128/Math.max(1,endpoints.length-1))
    endpoints.forEach((endpoint,index)=>{endpoint.x+=(index-(endpoints.length-1)/2)*step})
  }
  return {routes,bands}
}

function renderState(svg,diagram,interactive) {
  const positions=rankStates(diagram.states,diagram.transitions)
  const groups=diagram.groups || []
  const right=placeColumns(positions,groups)
  const {routes,bands}=routeTransitions(diagram.transitions,positions,right)
  const bottom=Math.max(...[...positions.values()].map(node=>node.rank))
  const bandStarts=[]
  const rankCenters=[]
  let y=GUTTER
  for (let rank=0;rank<=bottom+1;rank++) {
    bandStarts.push(y)
    y+=(bands.get(rank)?.length || 0)*43
    if (rank<=bottom) {
      y+=groups.length?36:16
      rankCenters.push(y+STATE_HEIGHT/2)
      y+=STATE_HEIGHT+14
    }
  }
  for (const node of positions.values()) node.y=rankCenters[node.rank]
  const headings=document.createDocumentFragment()
  const cutouts=[]
  const clipId='workspace-state-badges-'+(++nextClip)
  const clip=svgElement('clipPath',{id:clipId})
  const clipped={'clip-path':`url(#${clipId})`}
  for (const group of groups) {
    const members=group.states.map(id=>positions.get(id))
    const left=Math.min(...members.map(node=>node.x))-STATE_WIDTH/2-12
    const top=Math.min(...members.map(node=>node.y))-STATE_HEIGHT/2-22
    const width=Math.max(...members.map(node=>node.x))+STATE_WIDTH/2+12-left
    const height=Math.max(...members.map(node=>node.y))+STATE_HEIGHT/2+12-top
    svg.append(svgElement('rect',{x:left,y:top,width,height,rx:12,class:'workspace-diagram-group-box state-group-frame','aria-hidden':'true'}))
    const lines=labelLines(group.label,width-20)
    const headingHeight=lines.length*13+6
    const headingWidth=Math.max(...lines.map(textWidth))+12
    cutouts.push({x:left+9,y:top-headingHeight/2,width:headingWidth,height:headingHeight})
    const heading=svgElement('g',{class:'state-group-heading','aria-hidden':'true'})
    heading.append(svgElement('title',{},group.label),svgElement('rect',{x:left+9,y:top-headingHeight/2,width:headingWidth,
      height:headingHeight,rx:5,class:'workspace-diagram-edge-badge'}))
    drawLabel(heading,lines,left+9+headingWidth/2,top,13,'workspace-diagram-edge-label state-group-label')
    headings.append(heading)
  }

  let minX=0,maxX=right+GUTTER
  const badges=document.createDocumentFragment()
  const slotY=({band,index})=>bandStarts[band]+index*43+19
  for (const route of routes) {
    const {edge,from,to,label,lines,width,a,b,slot,endSlot,x,side}=route
    const ay=from.y+a.side*STATE_HEIGHT/2,by=to.y+b.side*STATE_HEIGHT/2
    const sy=slotY(slot),ey=endSlot?slotY(endSlot):sy
    let bx=(a.x+b.x)/2, badgeY=sy
    let path
    if (endSlot) {
      const direction=side==='left'?-1:1
      const travel=ey>=sy?1:-1
      const radius=Math.min(12,Math.abs(ey-sy)/3)
      const shoulder=x-direction*radius
      path=`M ${a.x} ${ay} Q ${a.x} ${sy} ${shoulder} ${sy}`
        +` Q ${x} ${sy} ${x} ${sy+travel*radius} V ${ey-travel*radius}`
        +` Q ${x} ${ey} ${shoulder} ${ey} Q ${b.x} ${ey} ${b.x} ${by}`
      bx=x+direction*(width/2+10)
      badgeY=(sy+ey)/2
      // Keep labels for neighboring outside lanes in separate columns.
      const labelLane=Math.max(0,Math.round((Math.abs(x-(side==='left'?GUTTER:right))-39)/23))
      bx+=direction*labelLane*232
      minX=Math.min(minX,x-GUTTER)
      maxX=Math.max(maxX,x+GUTTER)
    } else {
      path=`M ${a.x} ${ay} Q ${a.x} ${sy} ${bx} ${sy} Q ${b.x} ${sy} ${b.x} ${by}`
    }
    const endpoints=from.label+' → '+to.label
    const element=target('transition',edge.id,label,label || endpoints,interactive,label?endpoints:'')
    element.classList.toggle('state-transition-error',edge.kind==='error')
    if (interactive) element.append(svgElement('path',{d:path,class:'workspace-diagram-edge-hit',...clipped}))
    element.append(svgElement('path',{d:path,class:'workspace-diagram-wire'+(edge.kind==='return'?' workspace-diagram-wire-dashed':''),...clipped}))
    element.append(svgElement('path',{d:'M -7 -4 L 0 0 L -7 4',class:'workspace-diagram-arrow',
      transform:`translate(${b.x} ${by}) rotate(${b.side===-1?90:-90})`}))
    const height=lines.length>1?34:22
    const badge=label
      ? svgElement('rect',{x:bx-width/2,y:badgeY-height/2,width,height,rx:6,class:'workspace-diagram-edge-badge','data-diagram-anchor':''})
      : svgElement('circle',{cx:endSlot?x:bx,cy:badgeY,r:8,fill:'transparent','data-diagram-anchor':''})
    if (label && endSlot) element.append(svgElement('line',{x1:x,x2:bx,y1:badgeY,y2:badgeY,class:'workspace-diagram-badge-leader'}))
    element.append(badge)
    if (label) {
      cutouts.push({x:bx-width/2,y:badgeY-height/2,width,height})
      drawLabel(element,lines,bx,badgeY,13,'workspace-diagram-edge-label')
    }
    minX=Math.min(minX,bx-width/2-GUTTER)
    maxX=Math.max(maxX,bx+width/2+GUTTER)
    badges.append(element)
  }
  // Cut wires and hit strokes out of labels so a later edge cannot cover
  // earlier text or intercept clicks on its badge.
  const outer=`M ${minX} 0 H ${maxX} V ${y+GUTTER} H ${minX} Z`
  const holes=cutouts.map(({x,y,width,height})=>`M ${x} ${y} h ${width} v ${height} h ${-width} Z`)
  clip.append(svgElement('path',{d:[outer,...holes].join(' '),'clip-rule':'evenodd'}))
  const defs=svgElement('defs')
  defs.append(clip)
  svg.prepend(defs)
  svg.append(badges,headings)
  for (const node of positions.values()) drawState(svg,node,interactive)
  setDiagramFrame(svg,minX,0,maxX-minX,y+GUTTER)
}

function drawState(svg,{id,label,kind,description,x,y},interactive) {
  const element=target('state',id,label,label,interactive,[kind,description].filter(Boolean).join(' · '))
  const left=x-STATE_WIDTH/2,top=y-STATE_HEIGHT/2
  const box={x:left,y:top,width:STATE_WIDTH,height:STATE_HEIGHT,rx:12,
    class:'workspace-diagram-node-box','data-diagram-anchor':''}
  if (kind==='error') element.classList.add('state-error')
  element.append(svgElement('rect',box))
  if (kind==='terminal') {
    element.append(svgElement('rect',{x:left+5,y:top+5,width:STATE_WIDTH-10,height:STATE_HEIGHT-10,
      rx:8,class:'state-terminal-ring'}))
  }
  const icon=kind==='initial' || kind==='error'
  if (kind==='initial') {
    element.append(svgElement('circle',{cx:left+17,cy:y,r:4,class:'state-start-dot'}))
  } else if (kind==='error') {
    element.append(svgElement('path',{d:`M ${left+17} ${y-7} v 8 m 0 4 v 1`,class:'workspace-diagram-kind state-error-icon'}))
  }
  drawLabel(element,labelLines(label,icon?143:160),x+(icon?8:0),y-(description?.trim()?13:0),14,'workspace-diagram-node-label')
  if (description?.trim()) {
    drawLabel(element,labelLines(description,icon?143:160),x+(icon?8:0),y+16,12,'workspace-diagram-edge-label state-description')
  }
  svg.append(element)
}

function describeState(diagram) {
  const labels=new Map(diagram.states.map(({id,label})=>[id,label]))
  return [
    ...(diagram.groups || []).map(group=>group.label+': '+group.states.map(id=>labels.get(id)).join(', ')),
    'States: '+diagram.states.map(({label,kind,description})=>
      label+(['initial','terminal','error'].includes(kind)?' ('+kind+')':'')+(description?.trim()?' — '+description:'')).join(', '),
    ...diagram.transitions.map(edge=>{
      const label=transitionLabel(edge)
      return labels.get(edge.from)+' → '+labels.get(edge.to)+(label?' ('+label+')':'')
    }),
  ].join(' • ')
}

/** @typedef {{type:'state',id:string,title?:string,states:{id:string,label:string,kind?:string,description?:string}[],transitions:{id:string,from:string,to:string,label?:string,guard?:string,kind?:string}[],groups?:{id:string,label:string,states:string[]}[]}} StateDiagram */

/** @type {import('./registry.js').DiagramHandler<StateDiagram>} */
export const stateHandler={
  type:'state',editable:false,parse:parseState,render:renderState,describe:describeState,
  elementInfo(diagram,kind,id) {
    if (kind==='state') {
      const state=diagram.states.find(item=>item.id===id)
      return state?{label:state.label}:null
    }
    if (kind==='transition') {
      const edge=diagram.transitions.find(item=>item.id===id)
      return edge?{label:transitionLabel(edge),from:edge.from,to:edge.to}:null
    }
    return null
  },
}
