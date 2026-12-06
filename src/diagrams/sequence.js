import {nodeKinds} from './flow.js'
import {drawLabel,hasFields,labelLines,setDiagramFrame,svgElement,target,textWidth,validId,validText} from './shared.js'

const PARTICIPANT_WIDTH=146
const PARTICIPANT_PITCH=172
const PARTICIPANT_HEIGHT=46
const GUTTER=24
const BLOCK_INSET=13

const participantKinds=['actor','service','database','queue','external']
const messageKinds=['sync','async','reply']
const blockKinds=['alt','opt','loop','par']

function entries(items,min,max,fields,validate) {
  if (!Array.isArray(items) || items.length<min || items.length>max) return false
  const seen=new Set()
  return items.every(item=>{
    if (!item || !hasFields(item,fields) || !validId(item.id) || seen.has(item.id) ||
      !validText(item.label) || !item.label.trim() || !validate(item)) return false
    seen.add(item.id)
    return true
  })
}

function parseSequence(diagram) {
  if (!hasFields(diagram,['type','id','title','participants','messages','blocks','notes']) ||
    (Object.hasOwn(diagram,'title') && !validText(diagram.title))) return null
  if (!entries(diagram.participants,1,12,['id','label','kind'],
    item=>!Object.hasOwn(item,'kind') || participantKinds.includes(item.kind))) return null
  const participants=new Set(diagram.participants.map(({id})=>id))
  if (!entries(diagram.messages,1,40,['id','label','kind','from','to'],item=>
    participants.has(item.from) && participants.has(item.to) &&
    (!Object.hasOwn(item,'kind') || messageKinds.includes(item.kind)))) return null

  const order=new Map(diagram.messages.map(({id},index)=>[id,index]))
  const ranges=[]
  if (!entries(diagram.blocks===undefined?[]:diagram.blocks,0,12,
    ['id','kind','label','from_message','to_message','else_before','else_label'],block=>{
      const from=order.get(block.from_message),to=order.get(block.to_message)
      if (!blockKinds.includes(block.kind) || from===undefined || to===undefined || from>to) return false
      if (Object.hasOwn(block,'else_before')) {
        const divider=order.get(block.else_before)
        if (block.kind!=='alt' || divider===undefined || divider<=from || divider>to) return false
      }
      if (Object.hasOwn(block,'else_label') && (block.kind!=='alt' || !validText(block.else_label))) return false
      if (ranges.some(([start,end])=>!(to<start || end<from ||
        ((from!==start || to!==end) && ((from<=start && end<=to) || (start<=from && to<=end)))))) return false
      ranges.push([from,to])
      return true
    })) return null
  if (!entries(diagram.notes===undefined?[]:diagram.notes,0,16,['id','label','participant','after_message'],note=>
    participants.has(note.participant) && (!Object.hasOwn(note,'after_message') || order.has(note.after_message)))) return null
  return diagram
}

function drawParticipant(svg,participant,interactive) {
  const {x,id,label,kind}=participant
  const icon=nodeKinds[kind==='actor'?'external':kind]?.path
  const element=target('participant',id,label,label,interactive,kind)
  element.append(svgElement('rect',{x:x-PARTICIPANT_WIDTH/2,y:GUTTER,width:PARTICIPANT_WIDTH,
    height:PARTICIPANT_HEIGHT,rx:9,class:'workspace-diagram-node-box','data-diagram-anchor':''}))
  if (icon) element.append(svgElement('path',{d:icon,
    transform:`translate(${x-PARTICIPANT_WIDTH/2+18} ${GUTTER+PARTICIPANT_HEIGHT/2})`,
    class:'workspace-diagram-kind','aria-hidden':'true'}))
  drawLabel(element,labelLines(label,icon?104:124),x+(icon?10:0),GUTTER+PARTICIPANT_HEIGHT/2,15,'workspace-diagram-node-label')
  svg.append(element)
}

function drawSequenceBlock(frames,headers,block,interactive) {
  const {left,right,top,bottom}=block
  const frame=svgElement('rect',{x:left,y:top,width:right-left,height:bottom-top,rx:9,
    class:'workspace-diagram-group-box sequence-block-frame','aria-hidden':'true'})
  frames.append(frame)
  const element=target('block',block.id,block.label,block.label,interactive,block.kind)
  const headerWidth=block.headingWidth
  element.append(svgElement('rect',{x:left+8,y:top+8,width:headerWidth,height:22,rx:5,
    class:'workspace-diagram-edge-badge','data-diagram-anchor':''}))
  element.append(svgElement('rect',{x:left+9,y:top+9,width:33,height:20,rx:4,class:'sequence-block-tab'}))
  drawLabel(element,[block.label.trim()],left+44+(headerWidth-38)/2,top+19,13,'workspace-diagram-edge-label')
  element.append(svgElement('text',{x:left+25.5,y:top+19,class:'workspace-diagram-edge-label sequence-block-kind'},block.kind))
  if (block.dividerY!==undefined) {
    const label='['+(block.else_label?.trim() || 'Otherwise')+']'
    element.append(
      svgElement('line',{x1:left,x2:right,y1:block.dividerY,y2:block.dividerY,class:'sequence-block-divider'}),
      svgElement('rect',{x:left+8,y:block.dividerY-10,width:textWidth(label)+18,height:20,rx:5,class:'workspace-diagram-edge-badge'}),
    )
    drawLabel(element,[label],left+17+textWidth(label)/2,block.dividerY,13,'workspace-diagram-edge-label')
  }
  headers.append(element)
}

function renderSequence(svg,diagram,interactive) {
  const participants=new Map(diagram.participants.map((item,index)=>[
    item.id,{...item,x:GUTTER+PARTICIPANT_WIDTH/2+index*PARTICIPANT_PITCH},
  ]))
  const order=new Map(diagram.messages.map(({id},index)=>[id,index]))
  const blocks=(diagram.blocks || []).map(block=>({...block,start:order.get(block.from_message),end:order.get(block.to_message),
    headingWidth:Math.max(100,textWidth(block.label)+58),left:Infinity,right:-Infinity}))
  blocks.sort((a,b)=>a.start-b.start || b.end-a.end)

  const content=document.createDocumentFragment()
  let y=GUTTER+PARTICIPANT_HEIGHT+18
  let left=0,right=GUTTER*2+PARTICIPANT_WIDTH+(participants.size-1)*PARTICIPANT_PITCH
  const active=[]
  const extend=(x1,x2)=>{
    left=Math.min(left,x1-GUTTER)
    right=Math.max(right,x2+GUTTER)
    for (const block of active) {
      block.left=Math.min(block.left,x1-BLOCK_INSET)
      block.right=Math.max(block.right,x2+BLOCK_INSET)
    }
  }
  function drawNotes(after) {
    for (const note of diagram.notes || []) {
      if (note.after_message!==after) continue
      const {x}=participants.get(note.participant)
      const lines=labelLines(note.label,176)
      const width=Math.max(92,...lines.map(line=>textWidth(line)+28))
      const height=lines.length*14+20
      const element=target('note',note.id,note.label,note.label,interactive,participants.get(note.participant).label)
      element.append(svgElement('rect',{x:x-width/2,y,width,height,rx:7,
        class:'workspace-diagram-node-box sequence-note-card','data-diagram-anchor':''}))
      drawLabel(element,lines,x,y+height/2,14,'workspace-diagram-edge-label')
      content.append(element)
      extend(x-width/2,x+width/2)
      y+=height+13
    }
  }

  drawNotes(undefined)
  diagram.messages.forEach((message,index)=>{
    for (const block of active) {
      if (block.else_before!==message.id) continue
      block.dividerY=y+10
      y+=29
    }
    for (const block of blocks) {
      if (block.start!==index) continue
      block.top=y
      y+=39
      active.push(block)
    }
    const from=participants.get(message.from),to=participants.get(message.to)
    const self=from===to
    const direction=self?-1:Math.sign(to.x-from.x)
    const tip=to.x-direction*3
    const loopX=from.x+55
    const badgeX=self?from.x+31:(from.x+to.x)/2
    const lines=labelLines(message.label,self?172:Math.min(295,Math.abs(to.x-from.x)-24))
    const badgeWidth=Math.max(...lines.map(textWidth))+20
    const badgeHeight=lines.length*14+10
    const lineY=y+badgeHeight+6
    const tipY=lineY+(self?21:0)
    const path=self
      ? `M ${from.x} ${lineY} H ${loopX-7} Q ${loopX} ${lineY} ${loopX} ${lineY+7} V ${tipY-7} Q ${loopX} ${tipY} ${loopX-7} ${tipY} H ${tip}`
      : `M ${from.x} ${lineY} H ${tip}`
    const kind=message.kind || 'sync'
    const element=target('message',message.id,message.label,message.label,interactive,from.label+' → '+to.label)
    if (interactive) element.append(svgElement('path',{d:path,class:'workspace-diagram-edge-hit'}))
    element.append(svgElement('path',{d:path,class:'workspace-diagram-wire'+(kind==='reply'?' workspace-diagram-wire-dashed':'')}))
    element.append(svgElement('path',{d:kind==='sync'?'M -8 -4 L 0 0 L -8 4 Z':'M -7 -4 L 0 0 L -7 4',
      class:'workspace-diagram-arrow'+(kind==='sync'?' review-arrow-filled':''),
      transform:`translate(${tip} ${tipY}) scale(${direction} 1)`}))
    element.append(svgElement('rect',{x:badgeX-badgeWidth/2,y,width:badgeWidth,height:badgeHeight,rx:6,
      class:'workspace-diagram-edge-badge','data-diagram-anchor':''}))
    drawLabel(element,lines,badgeX,y+badgeHeight/2,14,'workspace-diagram-edge-label')
    content.append(element)
    extend(Math.min(from.x,to.x,badgeX-badgeWidth/2),Math.max(from.x,to.x,badgeX+badgeWidth/2,self?loopX:0))
    y=tipY+19
    drawNotes(message.id)
    while (active.at(-1)?.end===index) {
      const block=active.pop()
      block.right=Math.max(block.right,block.left+block.headingWidth+16,
        block.dividerY===undefined?0:block.left+textWidth(block.else_label?.trim() || 'Otherwise')+42)
      block.bottom=y
      extend(block.left,block.right)
      y+=12
    }
  })
  const endY=y+10
  const headers=document.createDocumentFragment()
  for (const block of blocks) drawSequenceBlock(svg,headers,block,interactive)
  for (const {x} of participants.values()) {
    svg.append(
      svgElement('line',{x1:x,x2:x,y1:GUTTER+PARTICIPANT_HEIGHT,y2:endY,class:'sequence-lifeline'}),
      svgElement('line',{x1:x-13,x2:x+13,y1:endY,y2:endY,class:'sequence-lifeline-cap'}),
    )
  }
  svg.append(headers,content)
  for (const participant of participants.values()) drawParticipant(svg,participant,interactive)
  setDiagramFrame(svg,left,0,right-left,endY+GUTTER)
}

function describeSequence(diagram) {
  const names=new Map(diagram.participants.map(({id,label})=>[id,label]))
  const notes=after=>(diagram.notes || []).filter(note=>note.after_message===after)
    .map(note=>names.get(note.participant)+': '+note.label)
  return [
    'Participants: '+[...names.values()].join(', '),
    ...notes(undefined),
    ...diagram.messages.flatMap(message=>[
      ...(diagram.blocks || []).filter(block=>block.else_before===message.id).map(block=>block.else_label?.trim() || 'Otherwise'),
      ...(diagram.blocks || []).filter(block=>block.from_message===message.id).map(block=>block.label),
      names.get(message.from)+' → '+names.get(message.to)+' ('+message.label+')',...notes(message.id),
    ]),
  ].join(' • ')
}

/** @typedef {{type:'sequence',id:string,title?:string,participants:{id:string,label:string,kind?:string}[],messages:{id:string,label:string,from:string,to:string,kind?:string}[],blocks?:{id:string,label:string,kind:string,from_message:string,to_message:string,else_before?:string,else_label?:string}[],notes?:{id:string,label:string,participant:string,after_message?:string}[]}} SequenceDiagram */

/** @type {import('./registry.js').DiagramHandler<SequenceDiagram>} */
export const sequenceHandler={
  type:'sequence',editable:false,parse:parseSequence,render:renderSequence,describe:describeSequence,
  elementInfo(diagram,kind,id) {
    if (kind==='message') {
      const message=diagram.messages.find(item=>item.id===id)
      if (!message) return null
      const {label,from,to}=message
      return {label,from,to}
    }
    const collection={participant:'participants',block:'blocks',note:'notes'}
    const item=Object.hasOwn(collection,kind) && diagram[collection[kind]]?.find(item=>item.id===id)
    return item?{label:item.label}:null
  },
}
