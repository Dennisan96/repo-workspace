import geist from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?inline'
import {fitDocumentDiagrams, renderDiagram} from './diagram.js'

const SVG='http://www.w3.org/2000/svg'
const IMAGE_LIMIT=1200
const CROSSING_REPORT_LIMIT=200
const PROPERTIES=[
  'fill','fill-opacity','stroke','stroke-opacity','stroke-width','stroke-linecap',
  'stroke-linejoin','stroke-dasharray','stroke-dashoffset','opacity','font-family',
  'font-size','font-weight','letter-spacing','text-anchor','dominant-baseline','color','paint-order',
]

function svgElement(tag,attributes) {
  const element=document.createElementNS(SVG,tag)
  for (const [name,value] of Object.entries(attributes)) element.setAttribute(name,value)
  return element
}

function waitForAsset(promise) {
  let timer
  const timeout=new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error('A diagram preview asset did not load in time.')),3500)
  })
  return Promise.race([promise,timeout]).finally(()=>clearTimeout(timer))
}

function edgeBoxCrossings(svg,diagram) {
  const boxes=[...svg.querySelectorAll('[data-diagram-kind="node"]')].map(node=>({
    id:node.dataset.diagramElement, rect:node.querySelector('[data-diagram-anchor]').getBBox(),
  }))
  const edges=new Map(diagram.edges.map(edge=>[edge.id,edge]))
  const crossings=[]
  for (const wire of svg.querySelectorAll('.workspace-diagram-wire')) {
    const edge=edges.get(wire.closest('[data-diagram-element]').dataset.diagramElement)
    const bounds=wire.getBBox()
    const candidates=boxes.filter(({id,rect})=>id!==edge.from && id!==edge.to &&
      rect.x<bounds.x+bounds.width && rect.x+rect.width>bounds.x &&
      rect.y<bounds.y+bounds.height && rect.y+rect.height>bounds.y)
    if (!candidates.length) continue
    const length=wire.getTotalLength()
    const step=Math.max(4,length/1000)
    for (let offset=step;offset<length && candidates.length;offset+=step) {
      const point=wire.getPointAtLength(offset)
      for (let index=candidates.length-1;index>=0;index--) {
        const {id,rect}=candidates[index]
        // Inset excludes grazing touches and the parts outside the rounded corners.
        if (point.x>rect.x+3 && point.x<rect.x+rect.width-3 &&
            point.y>rect.y+3 && point.y<rect.y+rect.height-3) {
          crossings.push({edgeId:edge.id,nodeId:id})
          candidates.splice(index,1)
        }
      }
    }
  }
  return crossings
}

function labelSignals(svg,stageRect,viewport,scroll) {
  const truncatedLabels=[],clippedLabels=[]
  let offscreenLabelCount=0
  for (const part of svg.querySelectorAll('[data-diagram-kind]')) {
    const {diagramKind:kind,diagramElement:id,diagramLabel}=part.dataset
    const text=part.querySelector('text')
    if (!text) continue
    const label={kind,id}
    const intended=(diagramLabel?.trim() || id).replace(/\s+/gu,' ')
    if (part.hasAttribute('data-diagram-truncated') && text.textContent.trim()!==intended) {
      truncatedLabels.push(label)
    }
    const {left,top,right,bottom}=text.getBoundingClientRect()
    const x=stageRect.left+scroll.x,y=stageRect.top+scroll.y
    const endX=x+viewport.width,endY=y+viewport.height
    if (right<=x || left>=endX || bottom<=y || top>=endY) offscreenLabelCount++
    else if (left<x-0.5 || right>endX+0.5 || top<y-0.5 || bottom>endY+0.5) clippedLabels.push(label)
  }
  return {truncatedLabels,clippedLabels,offscreenLabelCount}
}

function inlineDrawingStyles(svg) {
  const clone=svg.cloneNode(true)
  const originals=[svg,...svg.querySelectorAll('*')]
  const copies=[clone,...clone.querySelectorAll('*')]
  originals.forEach((source,index)=>{
    const css=getComputedStyle(source)
    for (const property of PROPERTIES) copies[index].style.setProperty(property,css.getPropertyValue(property))
  })
  return clone
}

function drawingFrame({width,height},image,color) {
  const frame=svgElement('svg',{width:image.width,height:image.height,viewBox:`0 0 ${width} ${height}`})
  const styles=svgElement('style',{})
  styles.textContent=`@font-face{font-family:Geist;src:url(${geist}) format('woff2');font-weight:100 900}`
  frame.append(styles,svgElement('rect',{width,height,fill:color}))
  return frame
}

function previewVector(figure,stage,svg,viewport,scroll,image) {
  const {width,height}=viewport
  const frame=drawingFrame(viewport,image,getComputedStyle(figure).backgroundColor)

  const css=getComputedStyle(stage)
  const dot=css.backgroundImage.match(/(?:rgba?|color)\([^)]*\)/)?.[0]
  const interval=parseFloat(css.backgroundSize)
  if (dot && interval>0) {
    const pattern=svgElement('pattern',{id:'preview-dot',width:interval,height:interval,patternUnits:'userSpaceOnUse'})
    pattern.append(svgElement('circle',{cx:interval/2,cy:interval/2,r:1,fill:dot}))
    frame.append(pattern,svgElement('rect',{width,height,fill:'url(#preview-dot)'}))
  }

  const clone=inlineDrawingStyles(svg)
  const rect=svg.getBoundingClientRect(),stageRect=stage.getBoundingClientRect()
  clone.setAttribute('width',rect.width)
  clone.setAttribute('height',rect.height)
  clone.setAttribute('x',rect.left-stageRect.left-scroll.x)
  clone.setAttribute('y',rect.top-stageRect.top-scroll.y)
  frame.append(clone)
  return new XMLSerializer().serializeToString(frame)
}

async function pngBase64(vector,{width,height}) {
  const image=new Image()
  image.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(vector)
  await waitForAsset(image.decode())
  const canvas=document.createElement('canvas')
  canvas.width=width
  canvas.height=height
  const context=canvas.getContext('2d')
  if (!context) throw new Error('The diagram preview canvas is unavailable.')
  context.drawImage(image,0,0,width,height)
  const png=canvas.toDataURL('image/png').split(',')[1]
  if (!png) throw new Error('The diagram preview could not be encoded.')
  return png
}

function offscreenDrawingHost(width) {
  const host=document.createElement('div')
  host.inert=true
  host.setAttribute('aria-hidden','true')
  host.style.cssText=`position:fixed;left:-10000px;top:0;width:${width}px;visibility:hidden;pointer-events:none`
  return host
}

// Rasterize the full SVG bounds even when the visible document scrolls.
export async function renderDiagramImage(svg) {
  const {width,height}=svg.viewBox.baseVal
  const scale=Math.min(2,4096/Math.max(width,height))
  const image={width:Math.max(1,Math.round(width*scale)),height:Math.max(1,Math.round(height*scale))}
  await waitForAsset(document.fonts.load('600 13px Geist')).catch(()=>{})
  const host=offscreenDrawingHost(width)
  const paper=document.createElement('figure')
  paper.className='workspace-diagram'
  paper.dataset.exportSurface='paper'
  const source=svg.cloneNode(true)
  paper.append(source)
  host.append(paper)
  let vector
  try {
    document.body.append(host)
    const frame=drawingFrame({width,height},image,getComputedStyle(paper).backgroundColor)
    const drawing=inlineDrawingStyles(source)
    drawing.setAttribute('width',width)
    drawing.setAttribute('height',height)
    frame.append(drawing)
    vector=new XMLSerializer().serializeToString(frame)
  } finally {
    host.remove()
  }
  return {png:await pngBase64(vector,image),width}
}

// Measure the same figure as the document, then render just its scrollable
// drawing area. The temporary host never participates in the visible layout.
export async function renderDiagramPreview(diagram,{panelWidth,scrollX=0,scrollY=0}) {
  if (!Number.isFinite(panelWidth) || panelWidth<3) throw new Error('The document pane is too narrow to preview.')
  const host=offscreenDrawingHost(panelWidth)
  const figure=renderDiagram(diagram,{interactive:false})
  const stage=figure.querySelector('.workspace-diagram-stage')
  const svg=figure.querySelector('svg')
  host.append(figure)
  document.body.append(host)
  try {
    // Use the same loaded font for measuring the text bounds.
    await waitForAsset(document.fonts.load('600 13px Geist')).catch(()=>{})
    fitDocumentDiagrams(host)
    const viewport={width:stage.clientWidth,height:Math.min(stage.clientHeight,IMAGE_LIMIT)}
    if (!viewport.width || !viewport.height) throw new Error('The diagram viewport could not be measured.')
    const maxX=Math.max(0,stage.scrollWidth-viewport.width),maxY=Math.max(0,stage.scrollHeight-viewport.height)
    const offset=(requested,maximum)=>Math.min(maximum,Math.max(0,Math.round(requested)))
    const scroll={x:offset(scrollX,maxX),y:offset(scrollY,maxY),maxX,maxY}
    const scale=Math.min(1,IMAGE_LIMIT/viewport.width)
    const image={width:Math.round(viewport.width*scale),height:Math.max(1,Math.round(viewport.height*scale))}
    const crossings=edgeBoxCrossings(svg,diagram)
    const report={diagramId:diagram.id,title:diagram.title,panelWidth,viewport,image,scroll,signals:{
      horizontalOverflow:maxX>0,
      ...labelSignals(svg,stage.getBoundingClientRect(),viewport,scroll),
      edgeBoxCrossingCount:crossings.length,
      edgeBoxCrossings:crossings.slice(0,CROSSING_REPORT_LIMIT),
    }}
    return {png:await pngBase64(previewVector(figure,stage,svg,viewport,scroll,image),image),report}
  } finally {
    host.remove()
  }
}
