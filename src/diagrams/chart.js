import {hasFields,labelLines,setDiagramFrame,shorten,svgElement,target,textWidth,validId,validText} from './shared.js'

const tones=['warning','critical','target']
const formatNumber=new Intl.NumberFormat('en',{maximumSignificantDigits:17})
const formatCompact=new Intl.NumberFormat('en',{maximumSignificantDigits:6})
const formatScientific=new Intl.NumberFormat('en',{notation:'scientific',maximumSignificantDigits:6})

const object=(value,fields)=>value && typeof value==='object' && !Array.isArray(value) && hasFields(value,fields)
const name=value=>validText(value) && value.trim()!==''
const between=(array,min,max)=>Array.isArray(array) && array.length>=min && array.length<=max

function parse(diagram) {
  if (!hasFields(diagram,['type','id','title','chart_kind','x_label','y_label','y_unit','y_min','y_max','categories','series','thresholds'])
    || diagram.title===null || !['bar','line'].includes(diagram.chart_kind)
    || ['x_label','y_label'].some(key=>Object.hasOwn(diagram,key) && !validText(diagram[key]))
    || (Object.hasOwn(diagram,'y_unit') && (!validText(diagram.y_unit) || Array.from(diagram.y_unit).length>24))
    || ['y_min','y_max'].some(key=>Object.hasOwn(diagram,key) && !Number.isFinite(diagram[key]))
    || diagram.y_min>=diagram.y_max || !between(diagram.categories,1,24) || !diagram.categories.every(name)
    || !between(diagram.series,1,6) || (Object.hasOwn(diagram,'thresholds') && !between(diagram.thresholds,0,4))) return null
  const seriesIds=new Set(), thresholdIds=new Set()
  for (const series of diagram.series) {
    if (!object(series,['id','label','values']) || !validId(series.id) || seriesIds.has(series.id) || !name(series.label)
      || !between(series.values,diagram.categories.length,diagram.categories.length)
      || !series.values.every(Number.isFinite)) return null
    seriesIds.add(series.id)
  }
  for (const threshold of diagram.thresholds ?? []) {
    if (!object(threshold,['id','label','value','tone']) || !validId(threshold.id) || thresholdIds.has(threshold.id)
      || !name(threshold.label) || !Number.isFinite(threshold.value)
      || (Object.hasOwn(threshold,'tone') && !tones.includes(threshold.tone))) return null
    thresholdIds.add(threshold.id)
  }
  return diagram
}

function numberText(value,compact=false) {
  if (value!==0 && (Math.abs(value)<.001 || Math.abs(value)>=1e9)) {
    return compact ? formatScientific.format(value) : value.toExponential()
  }
  return (compact ? formatCompact : formatNumber).format(value===0 ? 0 : value)
}

function valueText(diagram,value,compact=false) {
  return numberText(value,compact)+(diagram.y_unit?.trim() ? ' '+diagram.y_unit : '')
}

function axisTitle(diagram) {
  const label=diagram.y_label?.trim(), unit=diagram.y_unit?.trim()
  return label && unit ? `${label} (${unit})` : label || unit
}

function pointLabel(diagram,series,index) {
  return `${series.label} · ${diagram.categories[index]}: ${valueText(diagram,series.values[index])}`
}

function describe(diagram) {
  return [
    (diagram.chart_kind==='bar' ? 'Bar chart' : 'Line chart')+(diagram.title?.trim() ? ' · '+diagram.title : ''),
    ...[diagram.x_label,axisTitle(diagram)].filter(label=>label?.trim()),
    ...diagram.series.map(series=>series.label+' · '+series.values.map((value,index)=>
      `${diagram.categories[index]}: ${valueText(diagram,value)}`).join(' · ')),
    ...(diagram.thresholds ?? []).map(({label,value,tone})=>
      `${label}: ${valueText(diagram,value)} (${tone ?? 'target'})`),
  ].join('\n')
}

function elementInfo(diagram,kind,id) {
  if (kind==='point') {
    const match=/^([^.]+)\.(0|[1-9]\d*)$/.exec(id)
    if (!match) return null
    const series=diagram.series.find(item=>item.id===match[1]), index=Number(match[2])
    return series && index<diagram.categories.length ? {label:pointLabel(diagram,series,index)} : null
  }
  const items=kind==='series' ? diagram.series : kind==='threshold' ? diagram.thresholds ?? [] : []
  const item=items.find(element=>element.id===id)
  return item ? {label:item.label} : null
}

function niceStep(span) {
  const rough=span/5
  const power=10**Math.floor(Math.log10(rough))
  const multiple=[1,2,5,10].find(n=>rough<=n*power)
  return multiple*power
}

function yScale(diagram,top,height) {
  const bar=diagram.chart_kind==='bar'
  const values=diagram.series.flatMap(series=>series.values)
  const thresholds=(diagram.thresholds ?? []).map(({value})=>value)
  let min=Math.min(diagram.y_min ?? Math.min(...values,...(bar ? [0] : [])),...thresholds)
  let max=Math.max(diagram.y_max ?? Math.max(...values,...(bar && diagram.y_min===undefined ? [0] : [])),...thresholds)
  if (min>=max) {
    const center=diagram.y_max!==undefined && diagram.y_min===undefined ? max : min
    const padding=center===0 ? 1 : Math.max(Number.MIN_VALUE,Math.abs(center)*.1)
    if (diagram.y_min===undefined || center===Number.MAX_VALUE) min=center-padding
    if (diagram.y_max===undefined || center===-Number.MAX_VALUE) max=center+padding
    if (bar && center===0 && diagram.y_max===undefined) min=0
    min=Math.max(-Number.MAX_VALUE,min)
    max=Math.min(Number.MAX_VALUE,max)
  }
  const step=niceStep(max-min)
  const ticks=[]
  // A very large axis offset can make adjacent multiples indistinguishable.
  // In that case use the endpoints, which also handles subnormal values.
  if (step>0 && Number.isFinite(step) && Math.max(Math.abs(min),Math.abs(max))/step<1e14) {
    const first=Math.floor(min/step), last=Math.ceil(max/step)
    const at=index=>Number((index*step).toPrecision(14))
    if (diagram.y_min===undefined && Number.isFinite(at(first))) min=Math.min(min,at(first))
    if (diagram.y_max===undefined && Number.isFinite(at(last))) max=Math.max(max,at(last))
    for (let index=first;index<=last;index++) {
      const value=at(index)
      if (value>=min && value<=max) ticks.push(value)
    }
  }
  if (ticks.length<2) ticks.splice(0,ticks.length,min,max)
  const overflow=!Number.isFinite(max-min)
  const normalize=value=>overflow ? (value/2-min/2)/(max/2-min/2) : (value-min)/(max-min)
  const y=value=>top+height*(1-normalize(Math.min(max,Math.max(min,value))))
  const baseline=diagram.y_min ?? 0
  return {ticks,y,baseline,min,max}
}

function render(svg,diagram,interactive) {
  const bar=diagram.chart_kind==='bar', series=diagram.series
  const categories=diagram.categories, thresholds=diagram.thresholds ?? []
  const height=260, top=80, bottom=top+height
  const {ticks,y,baseline,min,max}=yScale(diagram,top,height)
  const tickLabels=ticks.map(value=>numberText(value,true))
  if (new Set(tickLabels).size!==tickLabels.length) {
    ticks.forEach((value,index)=>{tickLabels[index]=numberText(value)})
  }
  const left=Math.max(62,...tickLabels.map(label=>textWidth(label)+19))
  const badgeLabels=thresholds.map(threshold=>`${threshold.label} · ${valueText(diagram,threshold.value,true)}`)
  const badgeWidth=thresholds.length ? Math.max(100,...badgeLabels.map(label=>Math.min(184,textWidth(label)+26))) : 0
  const plotWidth=Math.max(thresholds.length ? 484 : 540,categories.length*Math.max(68,series.length*(bar ? 15 : 8)+16),
    series.length*107)
  const right=left+plotWidth
  const width=right+badgeWidth+(thresholds.length ? 25 : 22)
  const frameHeight=bottom+(diagram.x_label?.trim() ? 80 : 56)
  const groupWidth=plotWidth/categories.length
  const categoryX=index=>left+(index+.5)*groupWidth
  setDiagramFrame(svg,0,0,width,frameHeight)
  const decoration=svgElement('g',{class:'diagram-plot-decoration','aria-hidden':'true'})
  decoration.append(svgElement('rect',{width,height:frameHeight,class:'diagram-plot-bg'}),
    svgElement('rect',{width,height:42,class:'diagram-plot-panel'}))
  const title=axisTitle(diagram)
  if (title) decoration.append(svgElement('text',{x:left,y:57,class:'diagram-plot-heading'},shorten(title,plotWidth)))
  if (diagram.x_label?.trim()) decoration.append(svgElement('text',{x:left+plotWidth/2,y:bottom+64,
    class:'diagram-plot-heading','text-anchor':'middle'},shorten(diagram.x_label,plotWidth)))
  ticks.forEach((tick,index)=>{
    decoration.append(svgElement('line',{x1:left,x2:right,y1:y(tick),y2:y(tick),class:'diagram-plot-grid'}),
      svgElement('text',{x:left-9,y:y(tick),class:'diagram-plot-tick','text-anchor':'end'},tickLabels[index]))
  })
  if (bar) decoration.append(svgElement('line',{x1:left,x2:right,y1:y(baseline),y2:y(baseline),class:'diagram-chart-baseline'}))
  categories.forEach((label,index)=>{
    const x=categoryX(index), lines=labelLines(label,Math.min(170,groupWidth-12))
    const text=svgElement('text',{x,y:bottom+17,class:'diagram-plot-label','text-anchor':'middle'})
    text.append(svgElement('title',{},label))
    for (const [lineIndex,line] of lines.entries()) text.append(svgElement('tspan',{x,y:bottom+17+lineIndex*14},line))
    decoration.append(text)
  })
  svg.append(decoration)

  const slot=Math.min(216,(width-32)/series.length)
  const barWidth=Math.min(42,(groupWidth-14)/series.length-4)
  const points=[]
  series.forEach((item,index)=>{
    const seriesIndex=index+1, color={'data-chart-series':seriesIndex}
    const legend=target('series',item.id,item.label,item.label,interactive)
    legend.dataset.chartSeries=String(seriesIndex)
    const lx=16+slot*index, legendLabel=shorten(item.label,slot-34)
    if (legendLabel!==item.label) legend.dataset.diagramTruncated=''
    legend.append(svgElement('rect',{x:lx,y:9,width:slot-5,height:24,rx:4,class:'diagram-plot-hit','data-diagram-anchor':''}),
      svgElement('rect',{x:lx+6,y:16,width:12,height:10,rx:3,class:'diagram-chart-swatch'}),
      svgElement('text',{x:lx+25,y:21,class:'diagram-plot-heading'},legendLabel))
    svg.append(legend)
    const plotted=item.values.map((value,i)=>({
      x:categoryX(i)+(bar ? (index-(series.length-1)/2)*(barWidth+4) : 0), y:y(value),
    }))
    if (!bar && plotted.length>1) {
      const coords=plotted.map(({x,y})=>`${x},${y}`).join(' ')
      if (series.length===1) svg.append(svgElement('polygon',{...color,class:'diagram-chart-area diagram-plot-decoration',
        points:`${plotted[0].x},${bottom} ${coords} ${plotted.at(-1).x},${bottom}`}))
      svg.append(svgElement('polyline',{...color,points:coords,class:'diagram-chart-line diagram-plot-decoration'}))
    }
    item.values.forEach((value,i)=>{
      const label=pointLabel(diagram,item,i), point=target('point',`${item.id}.${i}`,label,label,interactive,
        value<min || value>max ? 'Outside the displayed axis range' : '')
      point.dataset.chartSeries=String(seriesIndex)
      const {x,y:py}=plotted[i]
      if (bar) {
        const base=y(baseline), h=Math.max(2,Math.abs(py-base)), above=py<=base
        const barTop=Math.max(top,Math.min(bottom-h,above ? base-h : base))
        // Round the value end of each bar and keep the baseline end square.
        const a=x-barWidth/2, b=x+barWidth/2, end=barTop+h
        const r=Math.min(5,h,barWidth/2)
        const d=above ? `M ${a} ${end} V ${barTop+r} Q ${a} ${barTop} ${a+r} ${barTop}
          H ${b-r} Q ${b} ${barTop} ${b} ${barTop+r} V ${end} Z`
          : `M ${a} ${barTop} H ${b} V ${end-r} Q ${b} ${end} ${b-r} ${end}
          H ${a+r} Q ${a} ${end} ${a} ${end-r} Z`
        point.append(svgElement('path',{d,class:'diagram-chart-bar','data-diagram-anchor':''}))
        const text=numberText(value,true)
        if (textWidth(text)<=barWidth+2 && value>=min && value<=max) {
          const labelY=above ? py-10 : py+11
          if (labelY>=top-9 && labelY<=bottom-4) {
            point.append(svgElement('text',{x,y:labelY,class:'diagram-chart-value','text-anchor':'middle'},text))
          }
        }
      } else {
        point.append(svgElement('circle',{cx:x,cy:py,r:5,class:'diagram-chart-point','data-diagram-anchor':''}))
      }
      points.push(point)
    })
  })
  const badgeRows=thresholds.map((threshold,index)=>({threshold,index,y:y(threshold.value)})).sort((a,b)=>a.y-b.y)
  let next=top
  for (const [i,row] of badgeRows.entries()) {
    row.badgeY=Math.min(bottom-(badgeRows.length-i-1)*25,Math.max(next,row.y))
    next=row.badgeY+25
    const {threshold}=row
    svg.append(svgElement('line',{x1:left,x2:right,y1:row.y,y2:row.y,'data-tone':threshold.tone ?? 'target',
      class:'diagram-chart-threshold-line diagram-plot-decoration'}))
  }
  svg.append(...points)
  for (const {threshold,index,y,badgeY} of badgeRows) {
    const part=target('threshold',threshold.id,threshold.label,threshold.label,interactive,valueText(diagram,threshold.value))
    part.dataset.tone=threshold.tone ?? 'target'
    const x=right+9, value=valueText(diagram,threshold.value,true)
    const shortValue=shorten(value,badgeWidth-20)
    const shortLabel=shorten(threshold.label,Math.max(0,badgeWidth-30-textWidth(shortValue)))
    const label=shortLabel+' · '+shortValue
    if (label!==badgeLabels[index]) part.dataset.diagramTruncated=''
    part.append(svgElement('path',{d:`M ${right} ${y} L ${x} ${badgeY}`,class:'diagram-chart-threshold-stem'}),
      svgElement('rect',{x,y:badgeY-10,width:badgeWidth,height:20,rx:10,
        class:'diagram-chart-threshold-badge','data-diagram-anchor':''}),
      svgElement('text',{x:x+badgeWidth-10,y:badgeY,class:'diagram-chart-threshold-label','text-anchor':'end'},label))
    svg.append(part)
  }
}

/** @type {import('./registry.js').DiagramHandler<import('./registry.js').WorkspaceDiagram>} */
export const chartHandler={type:'chart',editable:false,parse,render,describe,elementInfo}
