import {svgElement,validText} from './shared.js'
import {cardShell,cardText,collection,optional,record,recordRow,relations,renderRecordDiagram,requiredText,ROW_HEIGHT} from './er-class-layout.js'

const CARD_WIDTH=252
const HEADER_HEIGHT=36
const cardinalities={one:'one',zero_or_one:'zero or one',many:'zero or many',one_or_many:'one or many'}
const fieldKeys=['pk','fk','uk']

/** @typedef {{id:string,name:string,field_type?:string,key?:'pk'|'fk'|'uk',nullable?:boolean}} Field */
/** @typedef {{id:string,label:string,fields?:Field[]}} Entity */
/** @typedef {{id:string,from:string,to:string,label?:string,from_cardinality:keyof typeof cardinalities,to_cardinality:keyof typeof cardinalities,identifying?:boolean}} Relation */
/** @typedef {{type:'er',id:string,title?:string,entities:Entity[],relations:Relation[]}} ErDiagram */

function parseEr(diagram) {
  const cardinality=value=>typeof value==='string' && Object.hasOwn(cardinalities,value)
  if (!record(diagram,['type','id','title','entities','relations']) || !optional(diagram,'title',validText)
    || !collection(diagram.entities,1,16,entity=>record(entity,['id','label','fields'])
      && requiredText(entity.label) && optional(entity,'fields',fields=>collection(fields,0,20,field=>
        record(field,['id','name','field_type','key','nullable']) && requiredText(field.name)
        && optional(field,'field_type',validText) && optional(field,'key',key=>fieldKeys.includes(key))
        && optional(field,'nullable',value=>typeof value==='boolean'))))
    || !relations(diagram.relations,diagram.entities,['from_cardinality','to_cardinality','identifying'],
      relation=>cardinality(relation.from_cardinality) && cardinality(relation.to_cardinality)
        && optional(relation,'identifying',value=>typeof value==='boolean'))) return null
  for (const entity of diagram.entities) entity.fields ??= []
  return diagram
}

function fieldLabel(entity,field) {
  return entity.label+'.'+field.name
}

function fieldDescription(field) {
  return [field.field_type,field.key?.toUpperCase(),field.nullable?'nullable':''].filter(Boolean).join(' · ')
}

function drawEntity(scene,card,interactive) {
  const {x,y,width,headerHeight,fields=[]}=card
  const {group,header}=cardShell(scene,card,'entity',interactive)
  cardText(header,card.label,x+12,y+headerHeight/2,width-24,'workspace-diagram-record-title')
  fields.forEach((field,index)=>{
    const top=y+headerHeight+3+index*ROW_HEIGHT
    const center=top+ROW_HEIGHT/2
    const row=recordRow('field',card.id+'.'+field.id,fieldLabel(card,field),fieldDescription(field),card,top,interactive)
    const typeWidth=92
    const nameWidth=field.key?101:129
    cardText(row,field.name+(field.nullable?'?':''),x+12,center,nameWidth,'workspace-diagram-record-mono')
    cardText(row,field.field_type || '',x+width-12-typeWidth,center,typeWidth,'workspace-diagram-record-detail workspace-diagram-record-mono')
    if (field.key) {
      row.append(svgElement('rect',{x:x+117,y:center-7,width:23,height:14,rx:4,class:'workspace-diagram-record-key'}))
      row.append(svgElement('text',{x:x+128.5,y:center,class:'workspace-diagram-record-key-label'},field.key.toUpperCase()))
    }
    group.append(row)
  })
}

function relationDescription(relation,from,to,display=value=>value) {
  return `${from.label} (${display(relation.from_cardinality)}) — ${to.label} (${display(relation.to_cardinality)})`
}

function drawCardinality(marker,relation,start) {
  const cardinality=start?relation.from_cardinality:relation.to_cardinality
  const many=cardinality==='many' || cardinality==='one_or_many'
  const optional=cardinality==='many' || cardinality==='zero_or_one'
  const limit=many?'M 1 -6 L 9 0 L 1 6':'M 6 -6 V 6'
  const minimum=cardinality==='one'?'':' M 16 -6 V 6'
  marker.append(svgElement('path',{d:limit+(optional?'':minimum)}))
  if (optional) marker.append(svgElement('circle',{cx:17,cy:0,r:3.5,class:'workspace-diagram-record-marker-hollow'}))
}

/** @type {import('./registry.js').DiagramHandler<ErDiagram>} */
export const erHandler={
  type:'er',
  editable:false,
  parse:parseEr,
  render(svg,{entities,relations},interactive) {
    const cards=entities.map(entity=>({...entity,headerHeight:HEADER_HEIGHT,
      height:HEADER_HEIGHT+(entity.fields?.length?6+entity.fields.length*ROW_HEIGHT:0)}))
    const columns=entities.length>8?3:2
    const rows=[]
    for (let index=0;index<cards.length;index+=columns) rows.push(cards.slice(index,index+columns))
    renderRecordDiagram(svg,rows,relations,CARD_WIDTH,interactive,drawEntity,
      (relation,from,to)=>({description:relationDescription(relation,from,to),dashed:relation.identifying===false}),
      drawCardinality)
  },
  describe({entities,relations}) {
    const cards=new Map(entities.map(entity=>[entity.id,entity]))
    return [
      ...entities.map(entity=>entity.label+(entity.fields?.length?' ('+entity.fields.map(field=>{
        const details=fieldDescription(field)
        return field.name+(details?' ['+details+']':'')
      }).join(', ')+')':'')),
      ...relations.map(relation=>relationDescription(relation,cards.get(relation.from),cards.get(relation.to),key=>cardinalities[key])
        +(relation.label?.trim()?' · '+relation.label.trim():'')),
    ].join(' • ')
  },
  elementInfo({entities,relations},kind,id) {
    if (kind==='relation') {
      const relation=relations.find(relation=>relation.id===id)
      return relation ? {label:relation.label,from:relation.from,to:relation.to} : null
    }
    const [entityId,fieldId]=id.split('.')
    const entity=entities.find(entity=>entity.id===entityId)
    if (kind==='entity' && !fieldId && entity) return {label:entity.label}
    if (kind==='field' && id===entityId+'.'+fieldId) {
      const field=entity?.fields?.find(field=>field.id===fieldId)
      if (field) return {label:fieldLabel(entity,field)}
    }
    return null
  },
}
