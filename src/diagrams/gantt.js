import {hasFields,labelLines,drawLabel,setDiagramFrame,shorten,svgElement,target,validId,validText} from './shared.js'

const units={hour:1,day:24,week:168,sprint:336,phase:168}
const statuses=['planned','active','done','critical']
const timeFormat=new Intl.NumberFormat('en',{maximumFractionDigits:3})
const shortDate=new Intl.DateTimeFormat('en',{month:'short',day:'numeric',timeZone:'UTC'})
const longDate=new Intl.DateTimeFormat('en',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'})
const dateTime=new Intl.DateTimeFormat('en',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',
  hourCycle:'h23',timeZone:'UTC'})

function startDate(text) {
  if (typeof text!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(text) || text.startsWith('0000-')) return null
  const date=new Date(text+'T00:00:00Z')
  return Number.isFinite(+date) && date.toISOString().slice(0,10)===text ? date : null
}

const object=(value,fields)=>value && typeof value==='object' && !Array.isArray(value) && hasFields(value,fields)
const name=value=>validText(value) && value.trim()!==''
const between=(array,min,max)=>Array.isArray(array) && array.length>=min && array.length<=max
const offset=value=>Number.isFinite(value) && value>=0 && value<=365

function parse(diagram) {
  if (!hasFields(diagram,['type','id','title','unit','start_date','sections','tasks'])
    || diagram.title===null
    || (Object.hasOwn(diagram,'unit') && (typeof diagram.unit!=='string' || !Object.hasOwn(units,diagram.unit)))
    || (Object.hasOwn(diagram,'start_date') && !startDate(diagram.start_date))
    || !between(diagram.sections,1,10) || !between(diagram.tasks,1,36)) return null
  const sections=new Set(), tasks=new Set()
  for (const section of diagram.sections) {
    if (!object(section,['id','label']) || !validId(section.id) || !name(section.label) || sections.has(section.id)) return null
    sections.add(section.id)
  }
  for (const task of diagram.tasks) {
    if (!object(task,['id','section','label','start','duration','kind','status','depends_on'])
      || !validId(task.id) || tasks.has(task.id) || !sections.has(task.section) || !name(task.label)
      || !offset(task.start) || !offset(task.duration) || task.start+task.duration>365
      || (Object.hasOwn(task,'kind') && !['task','milestone'].includes(task.kind))
      || (task.duration===0 && task.kind!=='milestone')
      || (Object.hasOwn(task,'status') && !statuses.includes(task.status))
      || (Object.hasOwn(task,'depends_on') && !Array.isArray(task.depends_on))) return null
    tasks.add(task.id)
  }
  for (const task of diagram.tasks) {
    const deps=task.depends_on ?? []
    if (new Set(deps).size!==deps.length || deps.some(id=>id===task.id || !tasks.has(id))) return null
  }
  return diagram
}

const titleCase=text=>text[0].toUpperCase()+text.slice(1)

function dateAt(base,unit,offset) {
  return new Date(+base+offset*units[unit]*3_600_000)
}

function taskTiming(diagram,task) {
  const unit=diagram.unit ?? 'week'
  const base=startDate(diagram.start_date)
  const milestone=task.kind==='milestone'
  const end=task.start+task.duration
  if (base) {
    const dated=offset=>{
      const date=dateAt(base,unit,offset)
      return unit==='hour' || date.getUTCHours() || date.getUTCMinutes() ? dateTime.format(date) : longDate.format(date)
    }
    return dated(task.start)+(milestone ? '' : ' – '+dated(end))
  }
  const time=timeFormat.format(task.start+1)+(milestone ? '' : '–'+timeFormat.format(end+1))
  return titleCase(unit)+' '+time
}

function describe(diagram) {
  return ['Timeline'+(diagram.title?.trim() ? ' · '+diagram.title : ''),...diagram.sections.map(section=>[
    section.label,...diagram.tasks.filter(task=>task.section===section.id).map(task=>{
      const dependencies=(task.depends_on ?? []).map(id=>diagram.tasks.find(item=>item.id===id).label)
      return `• ${task.label} · ${taskTiming(diagram,task)} · ${task.status ?? 'planned'}`+
        (task.kind==='milestone' ? ' · milestone' : '')+
        (dependencies.length ? ' · Depends on '+dependencies.join(', ') : '')
    }),
  ].join('\n'))].join('\n')
}

function elementInfo(diagram,kind,id) {
  if (kind==='section') {
    const section=diagram.sections.find(item=>item.id===id)
    return section ? {label:section.label} : null
  }
  const task=diagram.tasks.find(item=>item.id===id && kind===(item.kind==='milestone' ? 'milestone' : 'task'))
  return task ? {label:task.label} : null
}

function render(svg,diagram,interactive) {
  const unit=diagram.unit ?? 'week', base=startDate(diagram.start_date)
  const rail=216, inset=22, header=41, sectionHeight=32, taskHeight=34
  const max=Math.max(1,...diagram.tasks.map(task=>task.start+task.duration))
  const step=[1,2,4,5,10,15,20,30,50].find(step=>Math.ceil(max/step)<=10) ?? 50
  const count=Math.max(2,Math.ceil(max/step))
  const spacedDates=base && (unit==='hour' || max*units[unit]>24*300)
  const gridWidth=Math.max(326,count*(spacedDates ? 108 : 74))
  const gridEnd=rail+inset+gridWidth
  const rightGutter=diagram.tasks.some(task=>task.kind==='milestone') ? 145 : spacedDates ? 110 : 88
  const width=gridEnd+rightGutter
  const timeline=offset=>rail+inset+offset*gridWidth/(step*count)
  const statusesUsed=statuses.filter(status=>diagram.tasks.some(task=>(task.status ?? 'planned')===status))
  const rowsEnd=header+diagram.sections.length*sectionHeight+diagram.tasks.length*taskHeight
  const height=rowsEnd+(statusesUsed.length>1 ? 40 : 12)
  setDiagramFrame(svg,0,0,width,height)

  const decoration=svgElement('g',{class:'diagram-plot-decoration','aria-hidden':'true'})
  decoration.append(svgElement('rect',{width,height,class:'diagram-plot-bg'}),
    svgElement('rect',{width:rail,height:rowsEnd,class:'diagram-plot-panel'}),
    svgElement('rect',{width,height:header,class:'diagram-plot-panel'}),
    svgElement('text',{x:18,y:header/2,class:'diagram-plot-heading'},'Rollout'))
  const formatDate=unit==='hour' ? dateTime : max*units[unit]>24*300 ? longDate : shortDate
  for (let index=0;index<=count;index++) {
    const offset=index*step, x=timeline(offset)
    const label=base ? formatDate.format(dateAt(base,unit,offset)) : titleCase(unit)+' '+(offset+1)
    decoration.append(svgElement('line',{x1:x,x2:x,y1:header,y2:rowsEnd,class:'diagram-plot-grid'}),
      svgElement('text',{x,y:header/2,class:'diagram-plot-tick'},label))
  }
  decoration.append(svgElement('line',{x1:rail,x2:rail,y1:0,y2:rowsEnd,class:'diagram-plot-grid'}))
  svg.append(decoration)
  const links=svgElement('g',{class:'diagram-gantt-links diagram-plot-decoration','aria-hidden':'true'})
  svg.append(links)
  const rows=new Map()
  let rowY=header
  for (const section of diagram.sections) {
    const sectionPart=target('section',section.id,section.label,section.label,interactive)
    decoration.append(svgElement('rect',{x:0,y:rowY,width,height:sectionHeight,class:'diagram-gantt-section-band'}),
      svgElement('line',{x1:0,x2:width,y1:rowY,y2:rowY,class:'diagram-plot-grid'}))
    sectionPart.append(svgElement('rect',{x:4,y:rowY+3,width:rail-8,height:sectionHeight-6,rx:4,
      class:'diagram-plot-hit','data-diagram-anchor':''}))
    drawLabel(sectionPart,labelLines(section.label,rail-32),18,rowY+sectionHeight/2,13,'diagram-plot-heading')
    svg.append(sectionPart)
    rowY+=sectionHeight
    for (const task of diagram.tasks.filter(task=>task.section===section.id)) {
      const y=rowY+taskHeight/2, x=timeline(task.start)
      const milestone=task.kind==='milestone', kind=milestone ? 'milestone' : 'task'
      const status=task.status ?? 'planned'
      const part=target(kind,task.id,task.label,task.label,interactive,
        [section.label,taskTiming(diagram,task),status].join(' · '))
      part.dataset.status=status
      const right=milestone ? x+7 : Math.max(x+3,timeline(task.start+task.duration))
      rows.set(task.id,{left:milestone ? x-7 : x,y,exit:right})
      part.append(svgElement('rect',{x:6,y:rowY+3,width:rail-12,height:taskHeight-6,rx:4,class:'diagram-plot-hit'}))
      drawLabel(part,labelLines(task.label,rail-44),30,y,13,'diagram-plot-label')
      part.append(milestone
        ? svgElement('polygon',{points:`${x},${y-7} ${x+7},${y} ${x},${y+7} ${x-7},${y}`,
          class:'diagram-gantt-mark','data-diagram-anchor':''})
        : svgElement('rect',{x,y:y-7,width:right-x,height:14,rx:6,class:'diagram-gantt-mark','data-diagram-anchor':''}))
      if (milestone) {
        part.append(svgElement('text',{x:x+13,y,class:'diagram-plot-label diagram-gantt-milestone-label'},
          shorten(taskTiming(diagram,task),width-x-23)))
      }
      decoration.append(svgElement('line',{x1:0,x2:width,y1:rowY,y2:rowY,class:'diagram-plot-grid'}))
      svg.append(part)
      rowY+=taskHeight
    }
  }
  for (const task of diagram.tasks) {
    const end=rows.get(task.id)
    for (const id of task.depends_on ?? []) {
      const start=rows.get(id)
      const forward=start.exit+15<end.left
      const elbow=forward ? (start.exit+end.left)/2 : end.left-10
      const lane=start.y+(end.y>start.y ? 12 : -12)
      const arrow=end.left-1
      links.append(svgElement('path',{d:forward
        ? `M ${start.exit} ${start.y} H ${elbow} V ${end.y} H ${arrow}`
        : `M ${start.exit} ${start.y} H ${start.exit+5} V ${lane} H ${elbow} V ${end.y} H ${arrow}`}),
      svgElement('polygon',{points:`${arrow},${end.y} ${arrow-5},${end.y-3} ${arrow-5},${end.y+3}`}))
    }
  }
  if (statusesUsed.length>1) {
    decoration.append(svgElement('rect',{x:0,y:rowsEnd,width,height:40,class:'diagram-plot-panel'}),
      svgElement('line',{x1:0,x2:width,y1:rowsEnd,y2:rowsEnd,class:'diagram-plot-grid'}))
    statusesUsed.forEach((status,index)=>{
      const x=18+index*91, y=rowsEnd+20
      decoration.append(svgElement('rect',{x,y:y-4,width:15,height:8,rx:3,'data-status':status,class:'diagram-gantt-mark'}),
        svgElement('text',{x:x+22,y,class:'diagram-plot-label'},titleCase(status)))
    })
  }
}

/** @type {import('./registry.js').DiagramHandler<import('./registry.js').WorkspaceDiagram>} */
export const ganttHandler={type:'gantt',editable:false,parse,render,describe,elementInfo}
