import {test} from 'node:test'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {deliverySequence,deliveryState} from './fixtures/sequence-state.mjs'
import assert from 'node:assert/strict'
import {createServer} from 'vite'
import {chromium} from 'playwright-core'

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
