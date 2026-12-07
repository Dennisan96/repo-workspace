import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {after,before,test} from 'node:test'
import {chromium} from 'playwright-core'
import {createServer} from 'vite'
import {barFixture} from './fixtures/gantt-chart.mjs'

const documentHtml=(await readFile(new URL('../index.html',import.meta.url),'utf8'))
  .replace('<script type="module" src="/src/main.js"></script>','')
const screenshots=process.env.DOCUMENT_FLUENCY_SCREENSHOTS
let server,browser,origin=process.env.DOCUMENT_FLUENCY_ORIGIN

before(async()=>{
  if (!origin) {
    server=await createServer({configFile:false,logLevel:'error',server:{host:'127.0.0.1',port:0}})
    await server.listen()
    origin='http://127.0.0.1:'+server.httpServer.address().port
  }
  browser=await chromium.launch({channel:'chrome'})
})
after(async()=>{
  await browser?.close()
  await server?.close()
})

const flow={
  id:'delivery',title:'Delivery routing',
  nodes:[{id:'accept',label:'Accept event',kind:'service',position:[118,62]},
    {id:'deliver',label:'Deliver event',position:[118,190]},
    {id:'retry',label:'Retry delivery',position:[118,318]}],
  edges:[{id:'queue',from:'accept',to:'deliver',label:'Queue event'},
    {id:'failure',from:'deliver',to:'retry',label:'On failure'}],
  groups:[{id:'delivery',label:'Delivery service',nodes:['accept','deliver']}],
}

async function fixture(t,compact) {
  const page=await browser.newPage({
    viewport:compact ? {width:390,height:740} : {width:1260,height:900},
    reducedMotion:compact ? 'reduce' : 'no-preference',
  })
  page.setDefaultTimeout(5000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  t.after(async()=>{
    await page.close()
    assert.deepEqual(errors,[])
  })
  await page.route('**/document-fluency-fixture.html',route=>route.fulfill({contentType:'text/html',body:documentHtml}))
  await page.goto(origin+'/document-fluency-fixture.html')
  await page.evaluate(async ({flow,chart})=>{
    const {mountCitationCheck}=await import('/src/citation-check.js')
    const {mountCodeEvidence}=await import('/src/code-evidence.js')
    const {markDocumentCitations}=await import('/src/document-citations.js')
    const {paintIcons}=await import('/src/icons.js')
    const {renderDiagram,mountDiagramNodeMove,mountDiagramMarquee,fitDocumentDiagrams}=await import('/src/diagram.js')
    const {openDiagramCanvasEditor}=await import('/src/diagram-editor.js')
    const template=document.querySelector('#session-template')
    const workspace=template.content.firstElementChild.cloneNode(true)
    const documentPane=workspace.querySelector('.document')
    workspace.classList.add('review-focus')
    workspace.style.cssText='grid-column:2; padding:8px; max-width:780px; margin:auto'
    document.body.replaceChildren(workspace)
    documentPane.hidden=false
    documentPane.classList.add('markdown-document')
    document.querySelector('#artifact-title').textContent='Delivery routing review'
    document.querySelector('#version').textContent='Version 7'
    const body=document.querySelector('#body')
    const paragraph='The service queues delivery requests and records the outcome when the worker acknowledges the event.'
    body.innerHTML=`<p>${Array(12).fill(paragraph).join(' ')}</p>
      <p>See the <a href="repo-evidence:${'1'.repeat(64)}">Verified current behavior · worker.js:2 (aaaaaaaaaaaa)</a> and
      <a href="repo-evidence:${'2'.repeat(64)}">Working copy · retry.js:2 (bbbbbbbbbbbb)</a>.</p>
      <p>Open the <a id="portable" href="https://github.com/example/delivery/blob/${'a'.repeat(40)}/worker.js#L2">delivery permalink</a>
      or <a id="captured" href="repo-evidence:${'3'.repeat(64)}">the captured implementation</a>.</p>`
    const figure=renderDiagram(flow)
    body.append(figure,renderDiagram(chart))
    const requests=[]
    const call=(method,data)=>new Promise((resolve,reject)=>requests.push({method,data,resolve,reject}))
    const viewed={docId:'delivery',version:7,allowCheck:true,citations:markDocumentCitations(body)}
    const evidence=mountCodeEvidence(workspace,{
      call,attach:()=>{},folder:()=>'/fixture/delivery',documentId:()=>viewed.docId,viewedCitation:()=>viewed,
    })
    const controller=new AbortController()
    const sources=mountCitationCheck(documentPane,call,evidence,controller.signal)
    sources.sync(viewed)
    evidence.setAvailability(true,false)
    const attach=document.querySelector('#attach-code')
    documentPane.querySelector('#doc-title').append(attach)
    let committed=[],previewed=[]
    const showSelection=()=>{
      for (const part of figure.querySelectorAll('[data-diagram-element]')) {
        const pressed=String(committed.includes(part) || previewed.includes(part))
        if (part.getAttribute('aria-pressed')!==pressed) part.setAttribute('aria-pressed',pressed)
      }
    }
    const openEditor=entry=>openDiagramCanvasEditor(documentPane,flow,{entry,onClose:()=>{},save:async()=>{}})
    figure.querySelector('[data-diagram-edit]').onclick=()=>openEditor()
    mountDiagramNodeMove(body,{
      prepare:node=>node.dataset.diagramElement,started:()=>{},ended:()=>{},preview:()=>{},signal:controller.signal,
      commit:(id,position)=>openEditor({kind:'node',id,position}),
    })
    mountDiagramMarquee(body,{
      allowed:()=>true,preview(parts){previewed=parts || [];showSelection()},
      commit(parts){committed=parts;showSelection()},
    })
    fitDocumentDiagrams(documentPane)
    const observer=new ResizeObserver(()=>fitDocumentDiagrams(documentPane))
    observer.observe(documentPane)
    paintIcons(workspace)
    window.fixture={requests}
  },{flow,chart:barFixture})
  await page.evaluate(()=>document.fonts.ready)
  return page
}

async function request(page,method,index=0) {
  await page.waitForFunction(({method,index})=>window.fixture.requests.filter(item=>item.method===method).length>index,{method,index})
  const args={method,index}
  return {
    resolve:value=>page.evaluate(({method,index,value})=>{
      window.fixture.requests.filter(item=>item.method===method)[index].resolve(value)
    },{...args,value}),
    data:()=>page.evaluate(({method,index})=>window.fixture.requests.filter(item=>item.method===method)[index].data,args),
  }
}

const file=(path,text)=>({path,text,revision:{committed:true,commit:'a'.repeat(40)}})
const evidence=(path,text)=>({sourceAvailable:true,matched:true,evidence:{source:file(path,text),startLine:2,endLine:3}})
const nextPaint=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
const frame=locator=>locator.evaluate(el=>{
  const {x,y,width,height}=el.getBoundingClientRect()
  return {x,y,width,height}
})
// The entry animation translates the dialog without changing its layout.
const modalFrame=locator=>locator.evaluate(el=>({
  x:el.offsetLeft,y:el.offsetTop,width:el.offsetWidth,height:el.offsetHeight,
}))
const shot=async (page,name)=>{
  if (screenshots) await page.screenshot({path:join(screenshots,name+'.png'),animations:'disabled'})
}

for (const compact of [false,true]) {
  const size=compact?'390-reduced':'desktop'
  test('citation and evidence frames survive delayed requests and source activity in '+size,async t=>{
    const page=await fixture(t,compact)
    const preview=page.locator('#citation-preview')
    const check=page.locator('#citation-check')
    const modal=page.locator('#code-evidence-dialog')
    const sources=page.locator('#body [data-source-number]')
    const awaitEvidence=index=>request(page,'open_code_evidence',index)
    const sourceText=Array.from({length:9},(_,i)=>'Delivery retry step '+(i+1)).join('\n')
    const readingPosition=await sources.first().evaluate(source=>{
      const pane=source.closest('.scroll')
      pane.scrollTop+=source.getBoundingClientRect().top-pane.getBoundingClientRect().top-pane.clientHeight*.69
      return pane.scrollTop
    })
    await sources.first().click()
    const first=await awaitEvidence(0)
    await page.keyboard.press('Escape')
    assert.ok(await sources.first().evaluate(link=>link===document.activeElement &&
      !link.closest('.citation-cluster').classList.contains('is-expanded')))
    await sources.nth(1).click()
    await preview.getByText('Opening source…',{exact:true}).waitFor()
    const second=await awaitEvidence(1)
    assert.equal(await sources.nth(1).evaluate(link=>link.closest('.scroll').scrollTop),readingPosition)
    const previewFrame=await frame(preview)
    const triggerFrame=await frame(sources.nth(1))
    assert.ok(previewFrame.y+previewFrame.height<=triggerFrame.y,'Use the reserved height to choose the side')
    await second.resolve(evidence('retry.js',sourceText))
    await preview.locator('pre').waitFor()
    await first.resolve(evidence('ignored.js','old response'))
    await nextPaint(page)
    assert.match(await preview.locator('h2').textContent(),/^retry\.js:/)
    assert.deepEqual(await frame(preview),previewFrame)
    await preview.getByText('Source activity',{exact:true}).click()
    const activity=await request(page,'read_citation_upkeep_history')
    const activityEntry={href:'repo-evidence:'+'2'.repeat(64),
      label:'Working copy · retry.js:2 (bbbbbbbbbbbb)',status:'repaired',checkedAt:'2026-11-01T00:00:00Z',
      reason:'The working copy now records each delivery attempt before retrying. '.repeat(12)}
    await activity.resolve({entries:[activityEntry]})
    await preview.getByText('Source updated automatically',{exact:true}).waitFor()
    assert.deepEqual(await frame(preview),previewFrame)
    await shot(page,'citation-activity-'+size)
    const scroll=page.locator('.document .scroll')
    const scrollTop=await scroll.evaluate(el=>{
      const previous=el.scrollTop
      const trigger=el.querySelector('[data-source-number="2"]')
      el.scrollTop+=trigger.getBoundingClientRect().top-el.getBoundingClientRect().top-el.clientHeight*.29
      return previous
    })
    await nextPaint(page)
    const [shiftedPreview,shiftedTrigger]=await Promise.all([frame(preview),frame(sources.nth(1))])
    assert.ok(shiftedPreview.y+shiftedPreview.height<=shiftedTrigger.y,'Keep the side locked when scrolling creates more space on the other side')
    assert.ok(shiftedPreview.height<previewFrame.height,'Clamp the slot to the space on its locked side')
    await scroll.evaluate((el,previous)=>{el.scrollTop=previous},scrollTop)
    await nextPaint(page)
    await preview.getByRole('button',{name:'Open code evidence'}).click()
    await modal.waitFor()
    const citationModal=await modalFrame(modal)
    await page.keyboard.press('Escape')
    await modal.waitFor({state:'hidden'})

    const checkButton=page.locator('#check-citations')
    await checkButton.click()
    const oldCheck=await request(page,'check_citations',0)
    await page.keyboard.press('Escape')
    await checkButton.click()
    await check.getByText('Checking sources…',{exact:true}).waitFor()
    const newCheck=await request(page,'check_citations',1)
    const checkFrame=await frame(check)
    const data=await newCheck.data()
    await newCheck.resolve({...data,citations:[{href:activityEntry.href,label:activityEntry.label,status:'missing',
      reason:'The working file was removed.',original:{startLine:2,endLine:3,text:sourceText}}]})
    await check.getByText('1 needs review',{exact:true}).waitFor()
    await oldCheck.resolve({...data,citations:[]})
    await check.getByText('View 1 result',{exact:true}).click()
    await check.getByText('Missing',{exact:true}).click()
    await check.getByText('The working file was removed.').waitFor()
    assert.deepEqual(await frame(check),checkFrame)
    await shot(page,'citation-check-'+size)
    await page.keyboard.press('Escape')

    await page.locator('#captured').click()
    const captured=await awaitEvidence(2)
    await modal.getByText('Opening the captured source…').waitFor()
    assert.deepEqual(await modalFrame(modal),citationModal)
    await page.keyboard.press('Escape')
    await page.locator('#captured').click()
    const freshCapture=await awaitEvidence(3)
    await freshCapture.resolve(evidence('worker.js',sourceText))
    await captured.resolve(evidence('ignored.js','stale captured source'))
    await modal.getByText(/worker\.js:2–3/).waitFor()
    assert.deepEqual(await modalFrame(modal),citationModal)
    await page.keyboard.press('Escape')

    const portable=page.locator('#portable')
    await portable.click()
    assert.equal(await portable.getAttribute('aria-busy'),'true')
    const external=await request(page,'open_code_citation')
    await external.resolve(evidence('worker.js',sourceText))
    await modal.getByText(/worker\.js:2–3/).waitFor()
    assert.deepEqual(await modalFrame(modal),citationModal)
    assert.equal(await portable.getAttribute('aria-busy'),null)
    await page.keyboard.press('Escape')
    const attach=page.locator('#attach-code')
    const input=page.locator('#code-path')
    const inspect=page.locator('#inspect-code')
    const code=page.locator('#code-evidence-preview')
    await attach.click()
    await input.fill('worker.js')
    await inspect.click()
    const initial=await request(page,'inspect_code_file',0)
    await code.locator('.skeleton-row').first().waitFor()
    const pickerFrame=await modalFrame(modal)
    await initial.resolve(file('worker.js',sourceText))
    await code.getByText('Delivery retry step 2',{exact:true}).waitFor()
    assert.deepEqual(await modalFrame(modal),pickerFrame)
    await input.fill('old.js')
    await inspect.click()
    const stale=await request(page,'inspect_code_file',1)
    assert.equal(await code.evaluate(el=>el.hasAttribute('data-stale')),true)
    assert.equal(await page.locator('#capture-code').isDisabled(),true)
    assert.match(await page.locator('#code-evidence-location').textContent(),/^worker\.js · Git commit/)
    await code.getByText('Delivery retry step 2',{exact:true}).waitFor()
    assert.deepEqual(await modalFrame(modal),pickerFrame)
    await shot(page,'code-reinspection-'+size)
    await input.fill('latest.js')
    await inspect.click()
    const latest=await request(page,'inspect_code_file',2)
    await latest.resolve(file('latest.js',Array.from({length:70},(_,i)=>'deliveryStep'+(i+1)).join('\n')))
    await code.getByText('deliveryStep70',{exact:true}).waitFor()
    await stale.resolve(file('old.js','stale'))
    await page.locator('#code-symbol').fill('deliveryStep70')
    await page.waitForFunction(()=>{
      const preview=document.querySelector('#code-evidence-preview').getBoundingClientRect()
      const match=document.querySelector('.code-evidence-row.selected')?.getBoundingClientRect()
      return match && match.top>=preview.top-1 && match.bottom<=preview.bottom+1
    })
    assert.equal(await page.locator('.code-evidence-row.selected').getAttribute('data-line'),'70')
    assert.deepEqual(await modalFrame(modal),pickerFrame)
    await shot(page,'code-symbol-'+size)
    await input.fill('closing.js')
    await inspect.click()
    const closing=await request(page,'inspect_code_file',3)
    await page.keyboard.press('Escape')
    await attach.click()
    await closing.resolve(file('closing.js','stale after close'))
    await nextPaint(page)
    assert.equal(await code.isVisible(),false)
  })
}

for (const compact of [false,true]) {
  const size=compact?'390-reduced':'desktop'
  test('reading and canvas gestures keep their geometry, selection and SVG identity in '+size,async t=>{
    const page=await fixture(t,compact)
    const reading=page.locator('#body [data-diagram-id="delivery"]')
    const editor=page.locator('.diagram-canvas-editor')
    const readSvg=reading.locator('svg.workspace-diagram-svg')
    const accept=reading.getByRole('button',{name:'Accept event',exact:true})
    const original=await accept.locator('[data-diagram-anchor]').getAttribute('x')
    const shapeBox=async part=>part.locator('[data-diagram-anchor]').boundingBox()
    await accept.scrollIntoViewIfNeeded()
    const box=await shapeBox(accept)
    await page.evaluate(()=>{
      const svg=document.querySelector('#body [data-diagram-id="delivery"] svg')
      const selector='defs, clipPath, .workspace-diagram-group, [data-diagram-element], .workspace-diagram-wire'
      const shells=[...svg.querySelectorAll(selector)]
      const node=svg.querySelector('[data-diagram-element="accept"] rect')
      const x=()=>Number(node.getAttribute('x'))
      const samples=[]
      let recording=true
      const tick=()=>{
        if (!recording) return
        samples.push(x())
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
      window.fixture.drag={
        samples,stop(){recording=false},
        sameShells:()=>shells.every((element,index)=>svg.querySelectorAll(selector)[index]===element),
      }
    })
    const initialFrame=await readSvg.getAttribute('viewBox')
    const x=box.x+box.width/2, y=box.y+box.height/2
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(x+24,y+12,{steps:3})
    await page.waitForFunction(previous=>{
      const shape=document.querySelector('.moving-node-target rect')
      return shape && shape.getAttribute('x')!==previous
    },original)
    assert.equal(await page.evaluate(()=>window.fixture.drag.sameShells()),true)
    assert.equal(await readSvg.getAttribute('viewBox'),initialFrame)
    assert.equal(await accept.locator('rect').evaluate(el=>getComputedStyle(el).transitionProperty),'none')
    await shot(page,'reading-drag-'+size)
    const releaseX=x+37, releaseY=y+15
    await page.mouse.move(releaseX,releaseY)
    await page.mouse.up()
    await editor.waitFor()
    await nextPaint(page)
    const released=await accept.locator('rect').getAttribute('x')
    assert.ok(Number(released)>Number(original))
    assert.equal(await editor.getByRole('button',{name:'Accept event',exact:true}).locator('rect').getAttribute('x'),released)
    const frames=await page.evaluate(()=>{
      const {samples,stop}=window.fixture.drag
      stop()
      return samples
    })
    const firstMove=frames.findIndex(x=>x!==Number(original))
    assert.ok(firstMove>=0)
    assert.ok(frames.slice(firstMove).every(x=>x!==Number(original)),'The reading SVG must hold release geometry until the editor closes')
    assert.equal(await page.evaluate(()=>window.fixture.drag.sameShells()),true)
    await shot(page,'reading-drop-'+size)
    await editor.getByRole('button',{name:'Cancel',exact:true}).click()
    await editor.waitFor({state:'hidden'})
    await page.waitForFunction(previous=>document.querySelector('#body [data-diagram-element="accept"] rect').getAttribute('x')===previous,original)

    const anchor=await shapeBox(accept)
    await page.mouse.move(anchor.x-8,anchor.y-7)
    await page.mouse.down()
    await page.mouse.move(anchor.x+anchor.width+8,anchor.y+anchor.height+7,{steps:4})
    await page.waitForFunction(()=>document.querySelector('#body [data-diagram-element="accept"]').getAttribute('aria-pressed')==='true')
    await accept.evaluate(el=>{
      const values=[]
      const observer=new MutationObserver(records=>values.push(...records.map(record=>record.oldValue)))
      observer.observe(el,{attributes:true,attributeOldValue:true,attributeFilter:['aria-pressed']})
      window.fixture.marqueeValues=values
    })
    await shot(page,'marquee-'+size)
    await page.mouse.up()
    await nextPaint(page)
    assert.equal(await accept.getAttribute('aria-pressed'),'true')
    assert.deepEqual(await page.evaluate(()=>window.fixture.marqueeValues),[])

    await reading.getByRole('button',{name:'Edit diagram Delivery routing'}).click()
    await editor.waitFor()
    await nextPaint(page)
    const stage=editor.locator('.workspace-diagram-stage')
    const footer=editor.locator(':scope > footer')
    const stable=await Promise.all([frame(stage),frame(footer)])
    const checkEditorFrame=async()=>assert.deepEqual(await Promise.all([frame(stage),frame(footer)]),stable)
    const editorNode=editor.getByRole('button',{name:'Accept event',exact:true})
    await editorNode.locator('rect').click()
    await editor.getByRole('group',{name:'Selection actions'}).getByText('Accept event',{exact:true}).waitFor()
    await checkEditorFrame()
    await shot(page,'canvas-node-'+size)
    const edge=editor.getByRole('button',{name:'Queue event',exact:true})
    await edge.locator('[data-diagram-anchor]').hover()
    await edge.locator('[data-diagram-anchor]').click()
    await editor.getByRole('button',{name:'Change source'}).waitFor()
    await checkEditorFrame()
    await shot(page,'canvas-edge-'+size)
    await stage.click({position:{x:8,y:8}})
    await editor.getByText('Selection actions appear here.').waitFor()
    await checkEditorFrame()

    const node=await shapeBox(editorNode)
    await page.mouse.move(node.x+node.width/2,node.y+node.height/2)
    await page.mouse.down()
    await page.mouse.move(node.x+node.width/2+28,node.y+node.height/2+12,{steps:4})
    await editor.locator('.moving-node-target').waitFor()
    await page.mouse.up()
    assert.ok(Number(await editorNode.locator('rect').getAttribute('x'))>Number(original))
    await editor.getByRole('button',{name:'Commit version'}).waitFor()
    await shot(page,'canvas-drag-'+size)
    await editor.getByRole('button',{name:'Cancel',exact:true}).click()

    const chart=page.locator('#body .workspace-diagram[data-diagram-type="chart"]')
    const series=chart.locator('.workspace-diagram-series').first()
    await series.scrollIntoViewIfNeeded()
    await series.hover()
    const transition=await series.evaluate(el=>getComputedStyle(el).transitionDuration)
    assert.match(transition,compact ? /^0s$/ : /0\.12s/)
    await shot(page,'series-hover-'+size)
  })
}
