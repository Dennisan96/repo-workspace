import {svgElement,validText} from './shared.js'
import {cardShell,cardText,collection,divider,optional,record,recordRow,relations,renderRecordDiagram,requiredText,ROW_HEIGHT} from './er-class-layout.js'

const CARD_WIDTH=234
const stereotypes=['interface','abstract','struct','enum','service']
const visibility={public:'+',private:'-',protected:'#'}
const relationKinds={
  inherits:{description:'inherits from',marker:'triangle',end:'to',dashed:false},
  implements:{description:'implements',marker:'triangle',end:'to',dashed:true},
  composes:{description:'composes',marker:'filled diamond',end:'from',dashed:false},
  aggregates:{description:'aggregates',marker:'hollow diamond',end:'from',dashed:false},
  associates:{description:'associates with',marker:'arrow',end:'to',dashed:false},
  depends:{description:'depends on',marker:'arrow',end:'to',dashed:true},
}

/** @typedef {{id:string,label:string,kind?:'field'|'method',visibility?:keyof typeof visibility}} Member */
/** @typedef {{id:string,label:string,stereotype?:string,members?:Member[]}} Class */
/** @typedef {{id:string,from:string,to:string,kind:keyof typeof relationKinds,label?:string}} Relation */
/** @typedef {{type:'class',id:string,title?:string,classes:Class[],relations:Relation[]}} ClassDiagram */

function parseClass(diagram) {
  if (!record(diagram,['type','id','title','classes','relations']) || !optional(diagram,'title',validText)
    || !collection(diagram.classes,1,16,cls=>record(cls,['id','label','stereotype','members'])
      && requiredText(cls.label) && optional(cls,'stereotype',value=>stereotypes.includes(value))
      && optional(cls,'members',members=>collection(members,0,20,member=>
        record(member,['id','label','kind','visibility']) && requiredText(member.label)
        && optional(member,'kind',value=>value==='field' || value==='method')
        && optional(member,'visibility',value=>typeof value==='string' && Object.hasOwn(visibility,value)))))
    || !relations(diagram.relations,diagram.classes,['kind'],
      relation=>typeof relation.kind==='string' && Object.hasOwn(relationKinds,relation.kind))) return null
  return diagram
}

function layeredRows(cards,relations) {
  const parents=new Map(cards.map(({id})=>[id,new Set()]))
  for (const {from,to,kind} of relations) {
    if (from!==to && (kind==='inherits' || kind==='implements')) parents.get(from).add(to)
  }
  const remaining=new Map(cards.map(card=>[card.id,card]))
  const rows=[]
  const columnsByClass=new Map()
  // Place each parent before its children. A cycle has no topological order,
  // so break it at the first unresolved class and keep all its relations.
  const columns=cards.length>8?3:2
  while (remaining.size) {
    const available=[...remaining.values()].filter(card=>[...parents.get(card.id)].every(id=>!remaining.has(id)))
    const next=available.slice(0,columns)
    if (!next.length) next.push(remaining.values().next().value)
    const free=new Set(next.map((_,index)=>index))
    const row=Array(next.length)
    const unplaced=[]
    for (const card of next) {
      const parentColumns=[...parents.get(card.id)].map(id=>columnsByClass.get(id)).filter(column=>column!==undefined)
      if (parentColumns.length) {
        const target=parentColumns.reduce((sum,column)=>sum+column,0)/parentColumns.length
        const slot=[...free].sort((a,b)=>Math.abs(a-target)-Math.abs(b-target))[0]
        row[slot]=card
        free.delete(slot)
      } else {
        unplaced.push(card)
      }
    }
    for (const [index,slot] of [...free].entries()) row[slot]=unplaced[index]
    row.forEach((card,index)=>{
      columnsByClass.set(card.id,index)
      remaining.delete(card.id)
    })
    rows.push(row)
  }
  return rows
}

function memberLabel(cls,member) {
  return cls.label+'.'+member.label
}

function drawClass(scene,card,interactive) {
  const {id,x,y,width,headerHeight,stereotype,fields,methods}=card
  const {group,header}=cardShell(scene,card,'class',interactive,stereotype)
  cardText(header,card.label,x+12,y+(stereotype?33:headerHeight/2),width-24,'workspace-diagram-record-title')
  if (stereotype) cardText(header,'«'+stereotype+'»',x+12,y+15,width-24,'workspace-diagram-record-detail')
  let top=y+headerHeight+3
  for (const compartment of [fields,methods]) {
    if (compartment===methods && fields.length && methods.length) {
      group.append(divider(x,top+3,width))
      top+=6
    }
    for (const member of compartment) {
      const part=recordRow('member',id+'.'+member.id,memberLabel(card,member),
        [member.visibility,member.kind].filter(Boolean).join(' '),card,top,interactive)
      const prefix=visibility[member.visibility] || ''
      const label=prefix?prefix+' '+member.label:member.label
      cardText(part,label,x+12,top+ROW_HEIGHT/2,width-24,'workspace-diagram-record-mono')
      group.append(part)
      top+=ROW_HEIGHT
    }
  }
}

function relationDescription(relation,from,to) {
  return `${from.label} ${relationKinds[relation.kind].description} ${to.label}`
}

function drawClassMarker(marker,relation,start) {
  const style=relationKinds[relation.kind]
  if (start!==(style.end==='from')) return
  const paths={
    triangle:'M 1 0 L 13 -7 L 13 7 Z',
    'filled diamond':'M 1 0 L 8 -5 L 15 0 L 8 5 Z',
    'hollow diamond':'M 1 0 L 8 -5 L 15 0 L 8 5 Z',
    arrow:'M 10 -5 L 1 0 L 10 5',
  }
  const fill=style.marker==='arrow'?'':style.marker==='filled diamond'?'workspace-diagram-record-marker-filled':'workspace-diagram-record-marker-hollow'
  marker.append(svgElement('path',{d:paths[style.marker],class:fill}))
}

/** @type {import('./registry.js').DiagramHandler<ClassDiagram>} */
export const classHandler={
  type:'class',
  editable:false,
  parse:parseClass,
  render(svg,{classes,relations},interactive) {
    const cards=classes.map(cls=>{
      const headerHeight=cls.stereotype?50:36
      const fields=(cls.members || []).filter(member=>member.kind!=='method')
      const methods=(cls.members || []).filter(member=>member.kind==='method')
      const count=fields.length+methods.length
      const height=headerHeight+(count?6+count*ROW_HEIGHT:0)+(fields.length && methods.length?6:0)
      return {...cls,headerHeight,fields,methods,height}
    })
    renderRecordDiagram(svg,layeredRows(cards,relations),relations,CARD_WIDTH,interactive,drawClass,
      (relation,from,to)=>({description:`${from.label} ${relation.kind} ${to.label}`,dashed:relationKinds[relation.kind].dashed}),
      drawClassMarker)
  },
  describe({classes,relations}) {
    const cards=new Map(classes.map(cls=>[cls.id,cls]))
    return [
      ...classes.map(cls=>cls.label+(cls.stereotype?' «'+cls.stereotype+'»':'')
        +(cls.members?.length?' ('+cls.members.map(member=>member.label).join(', ')+')':'')),
      ...relations.map(relation=>relationDescription(relation,cards.get(relation.from),cards.get(relation.to))
        +(relation.label?.trim()?' · '+relation.label.trim():'')),
    ].join(' • ')
  },
  elementInfo({classes,relations},kind,id) {
    if (kind==='relation') {
      const relation=relations.find(relation=>relation.id===id)
      return relation ? {label:relation.label,from:relation.from,to:relation.to} : null
    }
    const [classId,memberId]=id.split('.')
    const cls=classes.find(cls=>cls.id===classId)
    if (kind==='class' && !memberId && cls) return {label:cls.label}
    if (kind==='member' && id===classId+'.'+memberId) {
      const member=cls?.members?.find(member=>member.id===memberId)
      if (member) return {label:memberLabel(cls,member)}
    }
    return null
  },
}
