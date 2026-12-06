import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import recordDiagrams from './fixtures/er-class.json' with {type:'json'}
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'vite'
import {chromium} from 'playwright-core'
import {deliverySequence,deliveryState} from './fixtures/sequence-state.mjs'
import {ganttFixture,barFixture,lineFixture} from './fixtures/gantt-chart.mjs'

const stages=['Upload invoice','Decode file','Detect orientation','Run OCR','Normalize text','Extract fields',
  'Validate invoice','Check duplicates','Create ledger entry','Publish status']
const queues=['Attach source PDF','Request a scan','Escalate to clerk']
const invoice={id:'invoice',title:'Invoice processing',nodes:[
  ...stages.map((label,index)=>({id:`step${index}`,label})),
  ...queues.map((label,index)=>({id:`exception${index}`,label})),
  {id:'audit',label:'This long audit label deliberately exceeds the wrapping budget to detect shortening in the rendered node'},
],edges:[
  ...stages.slice(1).map((_,index)=>({id:`next${index}`,from:`step${index}`,to:`step${index+1}`})),
  ...queues.map((label,index)=>({id:`branch${index}`,from:'step0',to:`exception${index}`,label})),
  {id:'log',from:'step0',to:'audit'},
]}

async function withDiagramPage(run) {
  const server=await createServer({configFile:false,logLevel:'error',server:{host:'127.0.0.1',port:0}})
  let browser
  try {
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    const page=await browser.newPage()
    await page.route('**/diagram-preview-fixture.html',route=>route.fulfill({
      contentType:'text/html',body:'<!doctype html><html><body><button>Keep focus</button></body></html>',
      headers:{'content-security-policy':"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'"},
    }))
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/diagram-preview-fixture.html`)
    await run(page)
  } finally {
    await browser?.close()
    await server.close()
  }
}

test('diagram preview uses the fitted canvas, reports crop and labels, and leaves the page unchanged',()=>withDiagramPage(async page=>{
  const result=await page.evaluate(async diagram=>{
    await import('/src/style.css')
    const {renderDiagram,fitDocumentDiagrams}=await import('/src/diagram.js')
    const {renderDiagramPreview}=await import('/src/diagram-preview.js')
    const width=472
    const viewer=document.createElement('section')
    viewer.style.width=width+'px'
    const figure=renderDiagram(diagram)
    viewer.append(figure)
    document.body.append(viewer)
    fitDocumentDiagrams(viewer)
    const stage=figure.querySelector('.workspace-diagram-stage')
    const focus=document.querySelector('body > button')
    focus.focus()
    const before=document.body.innerHTML
    const first=await renderDiagramPreview(diagram,{panelWidth:width})
    const last=await renderDiagramPreview(diagram,{panelWidth:width,scrollX:9999,scrollY:9999})
    return {first,last,samePage:document.body.innerHTML===before && document.activeElement===focus,
      stage:{width:stage.clientWidth,height:stage.clientHeight,totalWidth:stage.scrollWidth,totalHeight:stage.scrollHeight}}
  },invoice)
  const {png,report}=result.first
  assert.equal(result.samePage,true)
  assert.equal(report.panelWidth,472)
  assert.equal(report.viewport.width,result.stage.width)
  assert.equal(report.scroll.maxX,result.stage.totalWidth-result.stage.width)
  assert.equal(report.scroll.maxY,result.stage.totalHeight-report.viewport.height)
  assert.ok(report.scroll.maxX>0 && report.scroll.maxY>0)
  assert.equal(report.signals.horizontalOverflow,true)
  assert.deepEqual(report.signals.truncatedLabels,[{kind:'node',id:'audit'}])
  assert.ok(report.signals.offscreenLabelCount>0)
  assert.equal(result.last.report.scroll.x,report.scroll.maxX)
  assert.equal(result.last.report.scroll.y,report.scroll.maxY)
  const bytes=Buffer.from(png,'base64')
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[report.image.width,report.image.height])
  assert.ok(report.image.width<=1200 && report.image.height<=1200)
  assert.notEqual(result.last.png,png)
}))

test('diagram PNG export draws dark labels and wires on white paper from a dark theme',()=>withDiagramPage(async page=>{
  const result=await page.evaluate(async()=>{
    const {renderDiagram}=await import('/src/diagram.js')
    const {renderDiagramImage}=await import('/src/diagram-preview.js')
    document.documentElement.dataset.theme='espresso'
    const theme=document.createElement('style')
    theme.textContent=`
      :root[data-theme="espresso"] {
        --diagram-bg: #221d19;
        --diagram-node-bg: #2d2620;
        --diagram-ink: #f2ece3;
        --diagram-wire: #d1bfb0;
      }
    `
    document.head.append(theme)
    const figure=renderDiagram({
      id:'export',nodes:[{id:'read',label:'Read invoice'},{id:'file',label:'File invoice'}],
      edges:[{id:'next',from:'read',to:'file',label:'Next'}],
    },{interactive:false})
    document.body.append(figure)
    const svg=figure.querySelector('svg')
    const label=svg.querySelector('.workspace-diagram-node-label')
    const wire=svg.querySelector('.workspace-diagram-wire')
    const focus=document.querySelector('button')
    focus.focus()
    const before=document.body.innerHTML
    const foreground=getComputedStyle(label).fill
    const liveWire=getComputedStyle(wire).stroke
    const {png,width}=await renderDiagramImage(svg)

    const image=new Image()
    image.src='data:image/png;base64,'+png
    await image.decode()
    const canvas=document.createElement('canvas')
    canvas.width=image.width
    canvas.height=image.height
    const context=canvas.getContext('2d')
    context.drawImage(image,0,0)
    const view=svg.viewBox.baseVal
    const scale=image.width/view.width
    const box=label.getBBox()
    const labelPixels=context.getImageData(
      Math.floor((box.x-view.x)*scale),Math.floor((box.y-view.y)*scale),
      Math.ceil(box.width*scale),Math.ceil(box.height*scale),
    ).data
    const allPixels=context.getImageData(0,0,image.width,image.height).data
    const containsColor=(pixels,r,g,b)=>pixels.some((value,index)=>
      index%4===0 && value===r && pixels[index+1]===g && pixels[index+2]===b && pixels[index+3]===255)
    return {
      foreground,liveWire,width,viewWidth:view.width,
      background:[...allPixels.slice(0,4)],
      hasPaperLabel:containsColor(labelPixels,30,27,24),
      hasPaperWire:containsColor(allPixels,95,90,99),
      samePage:document.body.innerHTML===before && document.activeElement===focus &&
        getComputedStyle(label).fill===foreground,
    }
  })
  assert.equal(result.foreground,'rgb(242, 236, 227)')
  assert.equal(result.liveWire,'rgb(209, 191, 176)')
  assert.equal(result.width,result.viewWidth)
  assert.deepEqual(result.background,[255,255,255,255])
  assert.equal(result.hasPaperLabel,true)
  assert.equal(result.hasPaperWire,true)
  assert.equal(result.samePage,true)
}))

test('a review-only handler renders, describes, and selects components without a flow graph',()=>withDiagramPage(async page=>{
  const result=await page.evaluate(async()=>{
    const {registerDiagramHandler}=await import('/src/diagrams/registry.js')
    const {drawLabel,labelLines,setDiagramFrame,svgElement,target}=await import('/src/diagrams/shared.js')
    const {diagramElementInfo,describeDiagram,mountDiagramMarquee,mountDiagramNodeMove,parseDiagram,renderDiagram}=await import('/src/diagram.js')
    const {diagramEditSummary,diagramElement,documentDiagram,documentMarkdown,hydrateDocumentDiagrams}=await import('/src/markdown.js')
    const {prepareInlineEdit}=await import('/src/artifact-inline-edit.js')
    const {renderDiagramPreview}=await import('/src/diagram-preview.js')
    registerDiagramHandler({
      type:'review-fixture',editable:false,
      parse:object=>Array.isArray(object.components)?object:null,
      render(svg,{components},interactive) {
        setDiagramFrame(svg,0,0,320,120)
        components.forEach(({id,label},index)=>{
          const x=60+index*130
          const part=target('node',id,label,label,interactive)
          part.append(svgElement('rect',{x:x-36,y:28,width:72,height:44,'data-diagram-anchor':''}))
          drawLabel(part,labelLines(label,65),x,50,14,'workspace-diagram-node-label')
          svg.append(part)
        })
      },
      describe:({components})=>components.map(({label})=>label).join(' / '),
      elementInfo:({components},kind,id)=>kind==='node' ? components.find(component=>component.id===id) : null,
    })
    const raw=JSON.stringify({id:'review',type:'review-fixture',components:[
      {id:'first',label:'First step'},{id:'second',label:'An unusually long label requiring truncation'},
    ]})
    const source=['```workspace-diagram',raw,'```'].join('\n')
    const revised=source.replace('First step','New step')
    const viewer=document.createElement('section')
    viewer.style.width='360px'
    viewer.innerHTML=documentMarkdown.render(source)
    hydrateDocumentDiagrams(viewer)
    document.body.append(viewer)
    const diagram=documentDiagram(source,'review').diagram
    const figure=viewer.querySelector('figure')
    const node=figure.querySelector('[data-diagram-element="first"]')
    const preview=await renderDiagramPreview(diagram,{panelWidth:360})
    const move=mountDiagramNodeMove(viewer,{prepare:()=>{throw Error('Review-only node entered drag logic')}})
    mountDiagramMarquee(viewer,{allowed:()=>true,preview:()=>{},commit:parts=>{
      viewer.dataset.selected=parts.map(part=>part.dataset.diagramElement).join(',')
    }})
    return {
      diagramType:figure.dataset.diagramType,editable:figure.dataset.diagramEditable,
      editButton:!!renderDiagram(diagram,{editable:true}).querySelector('[data-diagram-edit]'),
      keyshortcuts:node.getAttribute('aria-keyshortcuts'),keyboardMove:move.start(node),
      element:diagramElement(diagram,'node','first'),info:diagramElementInfo(diagram,'node','first'),
      summary:diagramEditSummary(source,revised,{start:1,before:raw,after:raw.replace('First step','New step')},true),
      inlineError:prepareInlineEdit({key:'body',element:node,diagram:{diagramId:'review',elementKind:'node',elementId:'first'}},{source}).error,
      description:describeDiagram(diagram),crossings:preview.report.signals.edgeBoxCrossings,
      truncated:preview.report.signals.truncatedLabels,png:preview.png.slice(0,12),
      unknown:parseDiagram(raw.replace('review-fixture','unknown')),
      empty:parseDiagram(raw.replace('review-fixture','')),
    }
  })
  assert.deepEqual(result,{
    diagramType:'review-fixture',editable:'false',editButton:false,keyshortcuts:null,keyboardMove:false,
    element:null,info:{id:'first',label:'First step'},summary:{diagramChanged:true},
    inlineError:'This diagram is available for review.',
    description:'First step / An unusually long label requiring truncation',crossings:[],
    truncated:[{kind:'node',id:'second'}],png:'iVBORw0KGgoA',unknown:null,empty:null,
  })
  const svg=await page.locator('section .workspace-diagram-svg').boundingBox()
  await page.mouse.move(svg.x+3,svg.y+5)
  await page.mouse.down()
  await page.mouse.move(svg.x+243,svg.y+92,{steps:5})
  await page.mouse.up()
  assert.equal(await page.locator('section').getAttribute('data-selected'),'first,second')
}))

test('sequence and state render legible selectable geometry in the live and paper palettes',()=>withDiagramPage(async page=>{
  await page.setViewportSize({width:1200,height:1100})
  for (const diagram of [deliverySequence,deliveryState]) {
    const result=await page.evaluate(async diagram=>{
      await import('/src/style.css')
      const {parseDiagram,renderDiagram}=await import('/src/diagram.js')
      const {renderDiagramImage,renderDiagramPreview}=await import('/src/diagram-preview.js')
      const viewer=document.createElement('section')
      viewer.id='diagram-inspection'
      viewer.style.cssText='width:950px; padding:16px'
      const figure=renderDiagram(parseDiagram(JSON.stringify(diagram)))
      viewer.append(figure)
      document.body.append(viewer)
      await document.fonts.ready
      const svg=figure.querySelector('svg')
      const view=svg.viewBox.baseVal
      const labels=[...svg.querySelectorAll('text')]
      const outside=labels.filter(text=>{
        const {x,y,width,height}=text.getBBox()
        return x<view.x || y<view.y || x+width>view.x+view.width || y+height>view.y+view.height
      })
      const overflow=[...svg.querySelectorAll('[data-diagram-anchor]')].filter(anchor=>{
        if (anchor.tagName!=='rect') return false
        const label=anchor.parentElement.querySelector('text')
        if (!label) return false
        const box=anchor.getBBox(),text=label.getBBox()
        return text.x<box.x || text.x+text.width>box.x+box.width
      })
      const preview=await renderDiagramPreview(diagram,{panelWidth:950})
      const compact=await renderDiagramPreview(diagram,{panelWidth:360,scrollX:9999})
      const paper=await renderDiagramImage(svg)
      const invalid=diagram.type==='sequence'?[
        draft=>{draft.blocks[0].else_before='write'},
        draft=>{draft.messages[0].from='missing'},
        draft=>{draft.notes[1].after_message='missing'},
        draft=>{draft.participants[0].kind=null},
      ]:[
        draft=>{draft.groups.push({id:'duplicate',label:'Duplicate',states:['recorded']})},
        draft=>{draft.transitions[0].to='missing'},
        draft=>{draft.transitions[0].guard='x'.repeat(161)},
        draft=>{draft.states[0].description=null},
      ]
      return {
        outside:outside.map(item=>item.textContent),overflow:overflow.map(item=>item.parentElement.dataset.diagramElement),
        truncated:preview.report.signals.truncatedLabels,clipped:preview.report.signals.clippedLabels,
        compactScroll:compact.report.scroll,
        invalid:invalid.map(change=>{
          const draft=structuredClone(diagram)
          change(draft)
          return parseDiagram(JSON.stringify(draft))
        }),
        paper:paper.png,
      }
    },diagram)
    assert.deepEqual(result.outside,[])
    assert.deepEqual(result.overflow,[])
    assert.deepEqual(result.truncated,[])
    assert.deepEqual(result.clipped,[])
    assert.ok(result.compactScroll.x>0)
    assert.equal(result.compactScroll.x,result.compactScroll.maxX)
    assert.deepEqual(result.invalid,[null,null,null,null])
    assert.ok(result.paper.startsWith('iVBORw0KGgo'))
    const figure=page.locator('#diagram-inspection figure')
    const count=diagram.type==='sequence'?13:11
    assert.equal(await figure.locator('[data-diagram-anchor]').count(),count)
    assert.equal(await figure.locator('.workspace-diagram-part[aria-keyshortcuts], [data-diagram-edit]').count(),0)
    if (process.env.SEQUENCE_STATE_SCREENSHOT_DIR) {
      const destination=process.env.SEQUENCE_STATE_SCREENSHOT_DIR
      await figure.screenshot({path:join(destination,'repo-workspace-83-'+diagram.type+'.png')})
      await writeFile(join(destination,'repo-workspace-83-'+diagram.type+'-paper.png'),Buffer.from(result.paper,'base64'))
    }
    await page.locator('#diagram-inspection').evaluate(element=>element.remove())
  }
}))

test('Gantt and quantitative charts render full dark and paper images with bounded plot geometry',()=>withDiagramPage(async page=>{
  const result=await page.evaluate(async ({ganttFixture,barFixture,lineFixture})=>{
    await import('/src/style.css')
    const {parseDiagram,renderDiagram,diagramElementInfo}=await import('/src/diagram.js')
    const {renderDiagramPreview,renderDiagramImage}=await import('/src/diagram-preview.js')
    const invalid=[
      {...ganttFixture,start_date:'2026-02-29'},
      {...ganttFixture,start_date:'2026-1-05'},
      {...ganttFixture,unit:['week']},
      {...ganttFixture,tasks:[{...ganttFixture.tasks[0],duration:0}]},
      {...ganttFixture,tasks:[{...ganttFixture.tasks[0],depends_on:['instrument']}]},
      {...barFixture,y_min:null},
      {...barFixture,y_min:100,y_max:100},
      {...barFixture,y_unit:'a'.repeat(25)},
      {...barFixture,series:[{...barFixture.series[0],values:[1,2]}]},
      {...barFixture,thresholds:[{...barFixture.thresholds[0],extra:true}]},
    ]
    const acceptsInvalid=invalid.some(value=>parseDiagram(JSON.stringify(value)))
    const figures=[]
    for (const raw of [ganttFixture,barFixture,lineFixture]) {
      const diagram=parseDiagram(JSON.stringify(raw))
      const figure=renderDiagram(diagram)
      document.body.append(figure)
      const svg=figure.querySelector('svg')
      const view=svg.viewBox.baseVal
      const parts=[...svg.querySelectorAll('[data-diagram-element]')].map(part=>{
        const {diagramKind:kind,diagramElement:id,diagramLabel:label}=part.dataset
        return {kind,id,label,info:diagramElementInfo(diagram,kind,id)?.label,
          anchor:!!part.querySelector('[data-diagram-anchor]'),editable:part.hasAttribute('aria-keyshortcuts')}
      })
      const laidOut=[...svg.querySelectorAll('text')].every(text=>{
        const box=text.getBBox()
        return box.x>=0 && box.x+box.width<=view.width && box.y>=0 && box.y+box.height<=view.height
      })
      const thresholdBoxes=[...svg.querySelectorAll('.diagram-chart-threshold-badge')].map(badge=>badge.getBBox().y)
      const milestoneLabels=[...svg.querySelectorAll('.diagram-gantt-milestone-label')].map(node=>node.textContent)
      const dark=await renderDiagramPreview(diagram,{panelWidth:view.width+2})
      const paper=await renderDiagramImage(svg)
      figures.push({parts,laidOut,thresholdBoxes,milestoneLabels,dark,paper,editable:figure.dataset.diagramEditable})
    }
    const extreme={...lineFixture,categories:['Negative','Positive'],thresholds:[],
      series:[{id:'extreme',label:'Extreme values',values:[-Number.MAX_VALUE,Number.MAX_VALUE]}]}
    const extremeSvg=renderDiagram(parseDiagram(JSON.stringify(extreme))).querySelector('svg')
    const invalidCoordinates=/NaN|Infinity/.test(extremeSvg.innerHTML)
    return {acceptsInvalid,figures,invalidCoordinates}
  },{ganttFixture,barFixture,lineFixture})
  assert.equal(result.acceptsInvalid,false)
  assert.equal(result.invalidCoordinates,false)
  assert.deepEqual(result.figures[0].milestoneLabels,['Feb 5, 12:00'])
  for (const {parts,laidOut,thresholdBoxes,dark,paper,editable} of result.figures) {
    assert.equal(editable,'false')
    assert.equal(laidOut,true)
    assert.ok(parts.every(({label,info,anchor,editable})=>label===info && anchor && !editable))
    assert.ok(thresholdBoxes.every((y,i)=>i===0 || y-thresholdBoxes[i-1]>=20))
    assert.equal(dark.report.signals.horizontalOverflow,false)
    assert.equal(dark.report.signals.offscreenLabelCount,0)
    assert.match(dark.png,/^iVBORw0KGgo/)
    assert.match(paper.png,/^iVBORw0KGgo/)
  }
  assert.deepEqual(result.figures.map(({parts})=>[...new Set(parts.map(part=>part.kind))]),
    [['section','task','milestone'],['series','point','threshold'],['series','point','threshold']])
  if (process.env.REPO_WORKSPACE_85_SCREENSHOTS) {
    const [gantt,bar,line]=result.figures
    for (const [name,png] of [['gantt',gantt.dark.png],['gantt-paper',gantt.paper.png],
      ['bar',bar.dark.png],['line-paper',line.paper.png]]) {
      await writeFile('/tmp/repo-workspace-85-'+name+'.png',Buffer.from(png,'base64'))
    }
  }
}))

test('state fan-out transitions order ports left-to-right and keep outer spans above inner spans',()=>withDiagramPage(async page=>{
  const layout=await page.evaluate(async ()=>{
    await import('/src/style.css')
    const {parseDiagram,renderDiagram}=await import('/src/diagram.js')
    const diagram=parseDiagram(JSON.stringify({
      type:'state',id:'fanout',title:'Inventory allocation',
      states:[
        {id:'intake',label:'Intake',kind:'initial'},
        {id:'reserving',label:'Reserving'},
        {id:'waiting',label:'Waiting'},
        {id:'rejected',label:'Rejected',kind:'error'},
        {id:'reserved',label:'Reserved',kind:'terminal'},
      ],
      transitions:[
        {id:'enter',from:'intake',to:'reserving'},
        {id:'shortage',from:'reserving',to:'waiting',label:'Shortage'},
        {id:'retry',from:'waiting',to:'reserving',guard:'retry due',kind:'return'},
        {id:'deny',from:'reserving',to:'rejected',label:'Final denial',kind:'error'},
        {id:'hold',from:'reserving',to:'reserved',label:'Stock held'},
      ],
      groups:[{id:'alloc',label:'Allocation',states:['reserving','waiting']}],
    }))
    const figure=renderDiagram(diagram)
    document.body.append(figure)
    const info=id=>{
      const part=figure.querySelector('[data-diagram-element="'+id+'"]')
      const d=part.querySelector('.workspace-diagram-wire').getAttribute('d')
      const match=d.match(/^M ([\d.-]+) ([\d.-]+) Q ([\d.-]+) ([\d.-]+)/)
      return {startX:Number(match[1]),channelY:Number(match[4])}
    }
    return {shortage:info('shortage'),deny:info('deny'),hold:info('hold')}
  })
  assert.ok(layout.shortage.startX<layout.deny.startX && layout.deny.startX<layout.hold.startX)
  assert.ok(layout.hold.channelY<layout.deny.channelY)
}))

test('ER and class diagrams render semantic cards, obstacle-free wires, and Paper exports',()=>withDiagramPage(async page=>{
  await page.evaluate(async graphs=>{
    await import('/src/style.css')
    const {applyTheme}=await import('/src/themes.js')
    const {renderDiagram,parseDiagram}=await import('/src/diagram.js')
    applyTheme('espresso')
    Object.assign(document.body.style,{display:'block',width:'760px',height:'auto',overflow:'auto',margin:'auto'})
    for (const graph of Object.values(graphs)) {
      const diagram=parseDiagram(JSON.stringify(graph))
      const figure=renderDiagram(diagram)
      document.body.append(figure)
    }
  },recordDiagrams)
  for (const [kind,graph] of Object.entries(recordDiagrams)) {
    const result=await page.evaluate(async ({kind,graph})=>{
      const {describeDiagram,diagramElementInfo,parseDiagram}=await import('/src/diagram.js')
      const {renderDiagramImage,renderDiagramPreview}=await import('/src/diagram-preview.js')
      const diagram=parseDiagram(JSON.stringify(graph))
      const figure=document.querySelector('[data-diagram-id="'+graph.id+'"]')
      const svg=figure.querySelector('svg')
      const cards=[...svg.querySelectorAll('.workspace-diagram-record-card')].map(card=>card.getBBox())
      const hasCrossing=[...svg.querySelectorAll('.workspace-diagram-wire')].some(wire=>{
        const length=wire.getTotalLength()
        for (let offset=1;offset<length;offset+=2) {
          const {x,y}=wire.getPointAtLength(offset)
          if (cards.some(card=>x>card.x+.1 && x<card.x+card.width-.1 && y>card.y+.1 && y<card.y+card.height-.1)) return true
        }
        return false
      })
      const part=id=>svg.querySelector('[data-diagram-element="'+id+'"]')
      const hasShape=(id,selector)=>!!part(id).querySelector(selector)
      const semantic=kind==='er' ? {
        keys:[...svg.querySelectorAll('.workspace-diagram-record-key-label')].map(el=>el.textContent),
        nullable:part('account.tax').querySelector('text').textContent,
        nonIdentifying:hasShape('settles','.workspace-diagram-wire-dashed'),
        zeroOrOne:hasShape('settles','circle.workspace-diagram-record-marker-hollow'),
        crowFoot:part('bills').querySelectorAll('.workspace-diagram-record-marker path')[1].getAttribute('d'),
        defaultFields:parseDiagram('{"id":"empty","type":"er","entities":[{"id":"empty","label":"Empty"}],"relations":[]}').entities[0].fields,
      } : {
        parentIsAboveChild:part('store').getBBox().y<part('repository').getBBox().y,
        interface:part('store').textContent.includes('«interface»'),
        privateLabel:part('service.store').querySelector('text').textContent,
        implements:hasShape('implements','.workspace-diagram-wire-dashed') && hasShape('implements','.workspace-diagram-record-marker-hollow'),
        composes:hasShape('issues','.workspace-diagram-record-marker-filled'),
        aggregates:hasShape('aggregates','.workspace-diagram-record-marker-hollow'),
      }
      const bad=mutate=>{
        const copy=structuredClone(graph)
        mutate(copy)
        return parseDiagram(JSON.stringify(copy))===null
      }
      const invalid=[
        bad(copy=>{delete copy.type}),
        bad(copy=>{copy.title=null}),
        bad(copy=>{copy.relations[0].to='missing'}),
        bad(copy=>{copy.relations[1].id=copy.relations[0].id}),
        bad(copy=>{copy.relations[0].unknown=true}),
        bad(copy=>{copy.relations[0]=Object.values(copy.relations[0])}),
        kind==='er'?bad(copy=>{copy.entities[0].fields[0].key='primary'}):bad(copy=>{copy.classes[0].members[0].visibility='package'}),
      ]
      return {semantic,invalid,hasCrossing,description:describeDiagram(diagram),
        info:diagramElementInfo(diagram,'relation',graph.relations[0].id),
        preview:await renderDiagramPreview(diagram,{panelWidth:760}),paper:await renderDiagramImage(svg)}
    },{kind,graph})
    assert.deepEqual(result.invalid,Array(7).fill(true))
    assert.equal(result.hasCrossing,false)
    assert.equal(result.preview.report.diagramId,graph.id)
    assert.match(result.preview.png,/^iVBORw0KGgo/)
    assert.match(result.paper.png,/^iVBORw0KGgo/)
    const {label,from,to}=graph.relations[0]
    assert.deepEqual(result.info,{label,from,to})
    if (kind==='er') {
      assert.deepEqual([...new Set(result.semantic.keys)],['PK','UK','FK'])
      assert.equal(result.semantic.nullable,'tax_number?')
      assert.equal(result.semantic.nonIdentifying,true)
      assert.equal(result.semantic.zeroOrOne,true)
      assert.deepEqual(result.semantic.defaultFields,[])
      assert.match(result.semantic.crowFoot,/^M 1 -6 L 9 0 L 1 6$/)
      assert.match(result.description,/Customer account \(one\) — Invoice \(zero or many\) · Receives/)
    } else {
      assert.deepEqual(result.semantic,{parentIsAboveChild:true,interface:true,privateLabel:'- store: InvoiceStore',
        implements:true,composes:true,aggregates:true})
      assert.match(result.description,/SqlInvoiceStore implements InvoiceStore · Persists through/)
    }
    if (process.env.ER_CLASS_CAPTURE_PREFIX) {
      await page.locator('[data-diagram-id="'+graph.id+'"]').screenshot({path:process.env.ER_CLASS_CAPTURE_PREFIX+'-'+kind+'.png'})
      await writeFile(process.env.ER_CLASS_CAPTURE_PREFIX+'-'+kind+'-paper.png',Buffer.from(result.paper.png,'base64'))
    }
  }
}))
