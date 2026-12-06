import {drawLabel,labelLines,setDiagramFrame,shorten,svgElement,target,textWidth,validId,validText,hasFields} from './shared.js'

export const ROW_HEIGHT=23
const COLUMN_GAP=116
const ROW_GAP=88
const PADDING=22
const LABEL_HEIGHT=22

export function record(value,keys) {
  return value!==null && typeof value==='object' && !Array.isArray(value) && hasFields(value,keys)
}

export function requiredText(value) {
  return validText(value) && Boolean(value.trim())
}

export function optional(record,key,validate) {
  return !Object.hasOwn(record,key) || validate(record[key])
}

export function collection(items,min,max,validate) {
  if (!Array.isArray(items) || items.length<min || items.length>max) return false
  const ids=new Set()
  for (const item of items) {
    if (!validate(item) || !validId(item.id) || ids.has(item.id)) return false
    ids.add(item.id)
  }
  return true
}

export function relations(items,cards,keys,validate) {
  const ids=new Set(cards.map(card=>card.id))
  return collection(items,0,32,item=>record(item,['id','from','to','label',...keys])
    && ids.has(item.from) && ids.has(item.to) && optional(item,'label',validText) && validate(item))
}

function positionedRows(rows,width) {
  const cards=new Map()
  const columns=Math.max(...rows.map(row=>row.length))
  const contentWidth=columns*width+(columns-1)*COLUMN_GAP
  let y=PADDING
  rows.forEach((row,index)=>{
    const height=Math.max(...row.map(card=>card.height))
    const rowWidth=row.length*width+(row.length-1)*COLUMN_GAP
    row.forEach((card,column)=>{
      const x=PADDING+(contentWidth-rowWidth)/2+column*(width+COLUMN_GAP)
      cards.set(card.id,{...card,x,y,width,row:index,bottom:y+height})
    })
    y+=height+ROW_GAP
  })
  return {cards,width:contentWidth+2*PADDING,height:y-ROW_GAP+PADDING}
}

function endpointSides(from,to,width) {
  if (from.row!==to.row) return from.row<to.row ? ['bottom','top'] : ['top','bottom']
  if (to.x-from.x===width+COLUMN_GAP) return ['right','left']
  if (from.x-to.x===width+COLUMN_GAP) return ['left','right']
  return ['bottom','bottom']
}

function pointOnCard(card,side,index,count) {
  const fraction=(index+1)/(count+1)
  if (side==='top' || side==='bottom') {
    return {x:card.x+14+(card.width-28)*fraction,y:card.y+(side==='bottom'?card.height:0)}
  }
  return {x:card.x+(side==='right'?card.width:0),y:card.y+9+(Math.min(card.height,54)-18)*fraction}
}

function gridRoutes(cards,relations,width) {
  const ports=new Map()
  function port(card,side,other) {
    const key=card.id+'.'+side
    const item={card,side,order:side==='top' || side==='bottom'?other.x:other.y}
    if (!ports.has(key)) ports.set(key,[])
    ports.get(key).push(item)
    return item
  }
  const edges=relations.map(relation=>{
    const from=cards.get(relation.from),to=cards.get(relation.to)
    const [start,end]=endpointSides(from,to,width)
    return {relation,from,to,start:port(from,start,to),end:port(to,end,from)}
  })
  for (const items of ports.values()) {
    items.sort((a,b)=>a.order-b.order)
    items.forEach((item,index)=>Object.assign(item,pointOnCard(item.card,item.side,index,items.length)))
  }
  const lanes=new Map()
  function lane(key) {
    const index=lanes.get(key) ?? 0
    lanes.set(key,index+1)
    const position=index%9
    return Math.ceil(position/2)*(position%2?1:-1)*7
  }
  return edges.map(edge=>{
    const {from,to,start,end}=edge
    let points
    if (start.side==='left' || start.side==='right') {
      const x=(start.x+end.x)/2+lane('side'+from.row+'.'+Math.min(from.x,to.x))
      points=start.y===end.y ? [start,end] : [start,{x,y:start.y},{x,y:end.y},end]
    } else if (from.row===to.row) {
      const y=from.bottom+ROW_GAP/2+lane('gap'+from.row)
      points=[start,{x:start.x,y},{x:end.x,y},end]
    } else if (Math.abs(from.row-to.row)===1) {
      const y=(from.row<to.row?from.bottom:to.bottom)+ROW_GAP/2+lane('gap'+Math.min(from.row,to.row))
      points=start.x===end.x ? [start,end] : [start,{x:start.x,y},{x:end.x,y},end]
    } else {
      // Skip intervening rows on the nearer outside of their card columns.
      const middle=(start.x+end.x)/2
      const left=Math.min(...[...cards.values()].map(card=>card.x))
      const right=Math.max(...[...cards.values()].map(card=>card.x+card.width))
      const useLeft=middle<(left+right)/2
      const offset=lane(useLeft?'outer-left':'outer-right')
      const x=useLeft ? left-44+offset : right+44+offset
      const startY=(start.side==='bottom'?from.bottom+ROW_GAP/2:from.y-ROW_GAP/2)+lane('gap'+(start.side==='bottom'?from.row:from.row-1))
      const endY=(end.side==='bottom'?to.bottom+ROW_GAP/2:to.y-ROW_GAP/2)+lane('gap'+(end.side==='bottom'?to.row:to.row-1))
      points=[start,{x:start.x,y:startY},{x,y:startY},{x,y:endY},{x:end.x,y:endY},end]
    }
    return {...edge,points}
  })
}

function labelAnchor(points,width,height,occupied) {
  const segments=points.slice(1).map((end,index)=>{
    const start=points[index]
    const horizontal=start.y===end.y
    const length=Math.abs(end.x-start.x)+Math.abs(end.y-start.y)
    return {start,end,horizontal,length,index}
  }).filter(({length})=>length>0).sort((a,b)=>b.length-a.length)
  const available=(x,y)=>!occupied.some(box=>Math.abs(x-box.x)<(width+box.width)/2+5 &&
    Math.abs(y-box.y)<(height+box.height)/2+5)
  for (const offset of [0,1,-1]) {
    for (const {start,end,horizontal,length,index} of segments) {
      for (const fraction of [.5,.35,.65,.2,.8]) {
        const x=start.x+(end.x-start.x)*fraction
        const y=start.y+(end.y-start.y)*fraction
        const clearance=offset ? 8 : (horizontal?width:height)/2
        if (length*fraction<clearance+(index===0?21:2)
          || length*(1-fraction)<clearance+(index===points.length-2?21:2)) continue
        const center={x:x+(horizontal?0:offset*(width/2+7)),y:y+(horizontal?offset*(height/2+7):0)}
        if (available(center.x,center.y)) return {...center,leader:offset?{x,y}:null}
      }
    }
  }
  return null
}

function markerAt(point,draw) {
  // The marker extends from the card border back along the wire.
  const angles={right:0,bottom:90,left:180,top:270}
  const marker=svgElement('g',{class:'workspace-diagram-record-marker',
    transform:`translate(${point.x} ${point.y}) rotate(${angles[point.side]})`})
  draw(marker)
  return marker
}

export function renderRecordDiagram(svg,rows,relations,width,interactive,drawCard,relationStyle,drawMarker) {
  const {cards,width:canvasWidth,height:canvasHeight}=positionedRows(rows,width)
  const routes=gridRoutes(cards,relations,width)
  const scene=document.createDocumentFragment()
  const occupied=[...cards.values()].map(card=>({...card,x:card.x+card.width/2,y:card.y+card.height/2}))
  const bounds={left:0,top:0,right:canvasWidth,bottom:canvasHeight}
  function include(x,y,paddingX=PADDING,paddingY=PADDING) {
    bounds.left=Math.min(bounds.left,x-paddingX)
    bounds.top=Math.min(bounds.top,y-paddingY)
    bounds.right=Math.max(bounds.right,x+paddingX)
    bounds.bottom=Math.max(bounds.bottom,y+paddingY)
  }
  const wireBoxes=routes.map(({points})=>points.slice(1).map((point,index)=>{
    const start=points[index]
    return {x:(start.x+point.x)/2,y:(start.y+point.y)/2,
      width:Math.abs(start.x-point.x),height:Math.abs(start.y-point.y)}
  }))
  for (const [index,{relation,from,to,points,start,end}] of routes.entries()) {
    const {description,dashed}=relationStyle(relation,from,to)
    const label=relation.label?.trim() || ''
    const element=target('relation',relation.id,label,label || description,interactive,label?description:'')
    const path=points.map(({x,y},index)=>(index?'L':'M')+` ${x} ${y}`).join(' ')
    if (interactive) element.append(svgElement('path',{d:path,class:'workspace-diagram-edge-hit'}))
    element.append(svgElement('path',{d:path,class:'workspace-diagram-wire'+(dashed?' workspace-diagram-wire-dashed':'')}))
    element.append(markerAt(start,marker=>drawMarker(marker,relation,true)),markerAt(end,marker=>drawMarker(marker,relation,false)))
    points.forEach(({x,y})=>include(x,y))
    const lines=label ? labelLines(label,124) : []
    const badgeWidth=lines.length?Math.max(...lines.map(textWidth))+16:0
    const badgeHeight=lines.length===2?34:LABEL_HEIGHT
    const mid=labelAnchor(points,0,0,[]) || {
      x:(points[0].x+points[1].x)/2,y:(points[0].y+points[1].y)/2,leader:null,
    }
    const otherWires=wireBoxes.flatMap((boxes,routeIndex)=>routeIndex===index?[]:boxes)
    let center=label?labelAnchor(points,badgeWidth,badgeHeight,[...occupied,...otherWires]):mid
    if (!center) {
      const x=canvasWidth+82
      let y=Math.max(PADDING,mid.y)
      while (occupied.some(box=>Math.abs(x-box.x)<(badgeWidth+box.width)/2+5 &&
        Math.abs(y-box.y)<(badgeHeight+box.height)/2+5)) y+=badgeHeight+5
      center={x,y,leader:mid}
    }
    if (center.leader) element.append(svgElement('path',{
      d:`M ${center.leader.x} ${center.leader.y} L ${center.x} ${center.y}`,class:'workspace-diagram-badge-leader',
    }))
    if (label) {
      const {x,y}=center
      occupied.push({x,y,width:badgeWidth,height:badgeHeight})
      include(x,y,badgeWidth/2+PADDING,badgeHeight/2+PADDING)
      element.append(svgElement('rect',{x:x-badgeWidth/2,y:y-badgeHeight/2,width:badgeWidth,height:badgeHeight,rx:badgeHeight/2,
        class:'workspace-diagram-edge-badge','data-diagram-anchor':''}))
      drawLabel(element,lines,x,y,12,'workspace-diagram-edge-label')
    } else {
      element.append(svgElement('circle',{cx:center.x,cy:center.y,r:9,fill:'transparent','data-diagram-anchor':''}))
    }
    scene.append(element)
  }
  for (const card of cards.values()) drawCard(scene,card,interactive)
  svg.replaceChildren(scene)
  const {left,top,right,bottom}=bounds
  setDiagramFrame(svg,left,top,right-left,bottom-top)
}

export function cardShell(scene,card,kind,interactive,description='') {
  const {id,label,x,y,width,height,headerHeight}=card
  const group=svgElement('g')
  group.append(svgElement('rect',{x,y,width,height,rx:7,class:'workspace-diagram-record-card'}))
  const header=target(kind,id,label,label,interactive,description)
  const d=`M ${x} ${y+7} Q ${x} ${y} ${x+7} ${y} H ${x+width-7} Q ${x+width} ${y} ${x+width} ${y+7} V ${y+headerHeight} H ${x} Z`
  header.append(svgElement('path',{d,class:'workspace-diagram-record-header','data-diagram-anchor':''}))
  group.append(header)
  if (height>headerHeight) group.append(divider(x,y+headerHeight,width))
  scene.append(group)
  return {group,header}
}

export function divider(x,y,width) {
  return svgElement('path',{d:`M ${x} ${y} h ${width}`,class:'workspace-diagram-record-divider'})
}

export function recordRow(kind,id,label,description,card,y,interactive) {
  const part=target(kind,id,label,label,interactive,description)
  part.append(svgElement('rect',{x:card.x+1,y,width:card.width-2,height:ROW_HEIGHT,
    class:'workspace-diagram-record-row','data-diagram-anchor':''}))
  return part
}

export function cardText(part,text,x,y,width,style) {
  let caption
  if (style.includes('workspace-diagram-record-mono')) {
    const characters=Array.from(text)
    const widths=characters.map(char=>textWidth(char)>10?14:7)
    let total=widths.reduce((sum,value)=>sum+value,0)
    while (widths.length && total>width-(widths.length===characters.length?0:7)) {
      total-=widths.pop()
    }
    caption=widths.length===characters.length?text:characters.slice(0,widths.length).join('')+'…'
  } else {
    caption=shorten(text,width/1.12)
  }
  if (caption!==text) part.dataset.diagramTruncated=''
  part.append(svgElement('text',{x,y,class:'workspace-diagram-record-text '+style},caption))
}
