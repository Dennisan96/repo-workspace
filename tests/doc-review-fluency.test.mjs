import {openDocumentAction} from './fixtures/document-actions.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright-core'
import {createServer} from 'vite'
import {chooseWorkspacePath} from './fixtures/workspace-picker.mjs'
import {ganttFixture} from './fixtures/gantt-chart.mjs'

const diagram={...ganttFixture,tasks:[...ganttFixture.tasks,
  {id:'audit',section:'release',label:'Audit the rollout',start:24,duration:2}]}
const fence=definition=>'```workspace-diagram\n'+JSON.stringify(definition)+'\n```'
const sections=Array.from({length:28},(_,index)=>'## Checklist '+(index+1)+'\n\nRecord rollout gate '+(index+1)+'.')
const source=[
  '## Opening','Start with one pilot.','## Pilot','Repeat the preflight check.',
  ...sections.slice(0,14),
  '## Rollout','Repeat the preflight check.',fence(diagram),
  ...sections.slice(14),
].join('\n\n')+'\n'
const expansion='Start with one pilot.\n\n'+Array.from({length:6},(_,index)=>
  'Record the opening decision '+(index+1)+' before the rollout.').join('\n\n')

const replyHarness=String.raw`#!/usr/bin/env node
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const protocol=key=>JSON.parse(process.argv.find(arg=>arg.startsWith('mcp_servers.workspace_artifacts.'+key+'=')).split(/=(.*)/s)[1])
const thread='d1a66e59-3dfb-412a-a755-83c587ab3ec4'
const send=value=>console.log(JSON.stringify(value))
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/start' || method==='thread/resume') send({id,result:{thread:{id:thread}}})
  if (method!=='turn/start') return
  try {
    const prompt=params.input[0].text
    const rename=prompt.includes('diagram delivery, edge reply')
    const ids=[...prompt.matchAll(/Comment ID: ([\w-]+)/g)].map(match=>match[1])
    if (!rename && ids.length!==2) throw Error('Expected two comment IDs')
    const requests=rename ? [{name:'suggest_diagram',arguments:{
      operation_id:'clarify-reply',base_version_id:1,label_edit:{
        diagram_id:'delivery',element_kind:'edge',element_id:'reply',label:'202 if commit confirmed, else 503',
      },
    }}] : ids.map((comment_id,index)=>({name:'reply_to_comment',arguments:{
      comment_id,operation_id:'fluency-reply-'+index,reply:'Reviewed note '+(index+1)+'.',
    }}))
    for (const params of requests) {
      const request={jsonrpc:'2.0',id:1,method:'tools/call',params}
      const child=spawnSync(protocol('command'),protocol('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
      const reply=JSON.parse(child.stdout).result
      if (reply.isError) throw Error(reply.content[0].text)
    }
    send({id,result:{turn:{id:'fixture-turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply',delta:rename?'Staged the reply label.':'Both notes reviewed.'}})
    send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
  } catch (error) {send({id,error:{code:-32603,message:error.message}})}
})
`

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const settle=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))

async function reviewWorkspace(t,markdown) {
  const dir=await mkdtemp(join(tmpdir(),'doc-fluency-'))
  const repo=join(dir,'repo')
  const previousPath=process.env.PATH, previousData=process.env.REPO_WORKSPACE_WEB_DATA
  const shots=process.env.DOC_FLUENCY_SCREENSHOTS
  await mkdir(repo)
  if (shots) await mkdir(shots,{recursive:true})
  execFileSync('git',['init','--quiet',repo])
  await writeFile(join(repo,'rollout.md'),'# Rollout review\n\n'+markdown)
  await writeFile(join(dir,'codex'),replyHarness,{mode:0o700})
  process.env.PATH=dir+':'+previousPath
  process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
  let server,browser
  t.after(async()=>{
    await browser?.close()
    await server?.close()
    process.env.PATH=previousPath
    if (previousData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=previousData
    await rm(dir,{recursive:true,force:true})
  })
  server=await createServer({configFile:'vite.web.config.js',server:{
    port:Number(process.env.DOC_FLUENCY_PORT || 0),strictPort:false,hmr:false,
  },logLevel:'error'})
  await server.listen()
  browser=await chromium.launch({channel:'chrome'})
  const page=await browser.newPage({viewport:{width:1280,height:840}})
  page.setDefaultTimeout(15_000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  const capture=name=>shots && page.screenshot({path:join(shots,name+'.png'),animations:'disabled'})
  const version=number=>page.locator('#version').getByText('Version '+number,{exact:true}).waitFor()
  const open=async()=>{
    await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
    await chooseWorkspacePath(page,repo)
    await button(page,'Repository documents').click()
    await page.getByRole('button',{name:/Rollout review.*rollout\.md/}).click()
    await version(1)
  }
  return {page,open,version,capture,errors}
}

test('Changes compares a reply label at desktop and compact widths and commits only its text', {timeout:60000}, async t=>{
  const flow={id:'delivery',title:'Delivery flow',nodes:[
    {id:'caller',label:'Caller'},{id:'api',label:'API'},{id:'queue',label:'Durable queue'},{id:'worker',label:'Worker'},
  ],edges:[
    {id:'request',from:'caller',to:'api',label:'POST'},{id:'reply',from:'api',to:'caller',label:'202 or 503'},
    {id:'enqueue',from:'api',to:'queue',label:'Commit'},{id:'wake',from:'queue',to:'worker',label:'Dequeue'},
  ]}
  const markdown=[...sections.slice(0,10),fence(flow),...sections.slice(10)].join('\n\n')+'\n'
  const {page,open,version,capture,errors}=await reviewWorkspace(t,markdown)
  const desktop={width:1366,height:840}
  await page.setViewportSize(desktop)
  await page.emulateMedia({reducedMotion:'reduce'})
  await open()
  const sourceField=page.getByRole('textbox',{name:'Markdown source',exact:true})
  await openDocumentAction(page,'Edit Markdown')
  const original=await sourceField.inputValue()
  await sourceField.press('Escape')
  const draft='Check the retry policy before the pilot.'
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const oldLabel='202 or 503',newLabel='202 if commit confirmed, else 503'
  const reply=page.locator('#body [data-diagram-element="reply"]')
  await prompt.fill('Clarify the reply label. ')
  await reply.evaluate(node=>node.scrollIntoView({block:'center'}))
  await reply.press('Space')
  await button(page,'Add to chat').click()
  await button(page,'Send message').click()
  await page.getByText('Staged the reply label.',{exact:true}).waitFor({state:'attached'})
  await page.locator('#stop').waitFor({state:'hidden'})
  await prompt.fill(draft)
  assert.equal(await reply.getAttribute('data-diagram-label'),oldLabel)
  await reply.evaluate(node=>node.scrollIntoView({block:'center'}))
  await settle(page)
  const initial=(await reply.boundingBox()).y
  await button(page,'Changes').click()
  const queue=page.getByRole('region',{name:'Review changes'})
  const card=queue.getByRole('article')
  await card.getByRole('heading',{name:'Edge label · reply · API → Caller'}).waitFor()
  const labels=card.locator('.change-label-comparison')
  assert.equal(await labels.getByRole('group',{name:'Before'}).locator('.change-text').innerText(),oldLabel)
  assert.equal(await labels.getByRole('group',{name:'After'}).locator('.change-text').innerText(),newLabel)
  for (const viewport of [desktop,{width:900,height:580},{width:390,height:844}]) {
    await page.setViewportSize(viewport)
    await settle(page)
    assert.ok(await labels.evaluate(node=>{
      const list=node.closest('.change-queue-items')
      const box=node.getBoundingClientRect(),bounds=list.getBoundingClientRect()
      return box.top>=bounds.top && box.bottom<=bounds.bottom && list.scrollWidth===list.clientWidth &&
        [...node.querySelectorAll('.change-excerpt')].every(row=>row.scrollWidth===row.clientWidth)
    }),'both labels fit in the first view at '+viewport.width)
    await capture('reply-'+viewport.width)
  }
  const disclosure=card.locator('summary')
  await disclosure.press('Enter')
  assert.equal(await card.getByRole('img').count(),0)
  await disclosure.press('Space')
  assert.equal(await card.getByRole('img',{name:'Delivery flow'}).count(),2)
  assert.deepEqual(await card.locator('.change-diagram-part').evaluateAll(parts=>parts.map(part=>
    [part.dataset.diagramElement,part.dataset.diagramLabel])),[['reply',oldLabel],['reply',newLabel]])
  await page.setViewportSize(desktop)
  await button(queue,'View document').click()
  assert.ok(Math.abs((await reply.boundingBox()).y-initial)<=2)
  assert.equal(await prompt.inputValue(),draft)
  await button(page,'Changes').click()
  await button(card,'Accept').press('Enter')
  await button(queue,'Commit version').click()
  await version(2)
  assert.equal(await prompt.inputValue(),draft)
  await openDocumentAction(page,'Edit Markdown')
  assert.equal(await sourceField.inputValue(),original.replace(oldLabel,newLabel))
  assert.deepEqual(errors,[])
})

test('document review preserves reading, overlays, queue diagrams, comment siblings and comparison height', {timeout:180000}, async t=>{
  const {page,open,version,capture,errors}=await reviewWorkspace(t,source)
  const requests=new Map(), held=new Map()
  let holdComparisons=false
  await page.routeWebSocket('**/api/workspace',socket=>{
    const upstream=socket.connectToServer()
    socket.onMessage(raw=>{
      const message=JSON.parse(raw)
      if (holdComparisons && message.request?.command==='compare_versions') requests.set(message.id,message.request.args.from)
      upstream.send(raw)
    })
    upstream.onMessage(raw=>{
      const {id}=JSON.parse(raw)
      if (requests.has(id)) held.set(requests.get(id),()=>socket.send(raw))
      else socket.send(raw)
    })
  })
  await open()

  const reading=page.locator('.document .scroll')
  const queue=page.getByRole('region',{name:'Review changes'})
  const editor=page.getByRole('dialog',{name:'Edit Markdown',exact:true})
  const body=page.locator('#body')
  const stage=body.locator('.workspace-diagram-stage')
  const rollout=body.getByRole('heading',{name:'Rollout',exact:true})
  const repeated=body.getByText('Repeat the preflight check.',{exact:true}).last()
  const review=page.locator('#selection-review')
  const toolbar=page.locator('#selection-actions')
  const viewDocument=()=>button(queue,'View document').click()
  const edit=async update=>{
    await openDocumentAction(page,'Edit Markdown')
    const markdown=editor.getByLabel('Markdown source')
    await markdown.fill(update(await markdown.inputValue()))
    await button(editor,'Review changes').click()
    await queue.waitFor()
  }
  const accept=()=>button(queue,'Accept all').click()
  const commit=async number=>{
    await button(queue,'Commit version').click()
    await version(number)
  }
  const showRollout=()=>rollout.evaluate(node=>{
    const scroll=node.closest('.scroll')
    scroll.scrollTop+=node.getBoundingClientRect().top-scroll.getBoundingClientRect().top-18
  })
  await showRollout()
  const initial=await stage.evaluate(node=>{
    node.scrollLeft=100
    window.originalStage=node
    return node.scrollLeft
  })
  assert.ok(initial>0,'fixture diagram overflows horizontally')
  const top=(await rollout.boundingBox()).y
  await edit(markdown=>markdown.replace('Start with one pilot.',expansion))
  await capture('desktop-changes')
  await viewDocument()
  assert.ok(Math.abs((await rollout.boundingBox()).y-top)<=2,'preview keeps the surviving heading in place')
  assert.equal(await stage.evaluate(node=>node===window.originalStage && node.scrollLeft),initial)
  await capture('desktop-preview')

  // Select the second identical passage through the reading surface and save with the inline editor.
  const rect=await repeated.evaluate(node=>{
    const range=document.createRange()
    range.selectNodeContents(node)
    return range.getBoundingClientRect().toJSON()
  })
  await page.mouse.move(rect.x+1,rect.y+rect.height/2)
  await page.mouse.down()
  await page.mouse.move(rect.right-1,rect.y+rect.height/2,{steps:10})
  assert.equal(await toolbar.isHidden(),true)
  await page.mouse.up()
  await toolbar.waitFor()
  await capture('desktop-selection')
  await repeated.evaluate(node=>getSelection().selectAllChildren(node))
  await page.keyboard.type('Review the second preflight.')
  const input=review.locator('textarea')
  assert.equal(await input.inputValue(),'Review the second preflight.')
  await input.press('Control+Enter')
  await body.getByText('Review the second preflight.',{exact:true}).waitFor()
  assert.equal(await body.getByText('Repeat the preflight check.',{exact:true}).count(),1)

  await button(page,'Changes').click()
  await accept()
  await commit(2)
  await showRollout()
  const addComment=async text=>{
    await body.getByText('Review the second preflight.',{exact:true}).evaluate(node=>getSelection().selectAllChildren(node))
    await toolbar.waitFor()
    await button(toolbar,'Comment').click()
    const feedback=page.locator('#document-feedback')
    await feedback.getByRole('textbox').fill(text)
    await button(feedback,'Save comment').click()
  }
  await addComment('First rollout note.')
  await addComment('Second rollout note.')
  const find=page.getByRole('searchbox',{name:'Find in document'})
  await openDocumentAction(page,'Find')
  await stage.evaluate(node=>{node.scrollLeft=0})
  await find.fill('rollout')
  await page.locator('.document-find-match').first().waitFor()
  await page.locator('.document-feedback-badge').first().waitFor()
  await settle(page)
  await capture('desktop-find')
  const mutations=await reading.evaluate(async scroll=>{
    const layers=['.document-reference-layer','.document-find-highlights'].map(selector=>scroll.querySelector(selector))
    const originalProse=[...layers[0].children]
    const diagram=scroll.querySelector('.workspace-diagram-stage')
    let count=0
    const observer=new MutationObserver(records=>count+=records.length)
    for (const layer of layers) observer.observe(layer,{childList:true,subtree:true})
    const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    scroll.scrollTop+=140
    await frame()
    const vertical=count
    const marks=[...layers[1].children].map(node=>[node,node.style.left])
    diagram.scrollLeft=120
    await frame()
    observer.disconnect()
    return {vertical,
      referenceIdentity:originalProse.every((node,index)=>node===layers[0].children[index]),
      stableFind:marks.filter(([node,x])=>node.isConnected && node.style.left===x).length,
      changedFind:marks.filter(([node,x])=>!node.isConnected || node.style.left!==x).length}
  })
  assert.equal(mutations.vertical,0)
  assert.ok(mutations.referenceIdentity && mutations.stableFind>0 && mutations.changedFind>0,JSON.stringify(mutations))
  await find.press('Escape')
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  await prompt.fill('Answer the two notes.')
  await button(page,'Send message').click()
  await page.getByText('Both notes reviewed.',{exact:true}).waitFor({state:'attached'})
  await showRollout()
  const groupMarker=page.getByRole('button',{name:/Read 2 addressed comments/})
  await groupMarker.click()
  const peek=page.locator('#comment-peek')
  const first=peek.locator('.comment-card').filter({hasText:'First rollout note.'})
  const second=peek.locator('.comment-card').filter({hasText:'Second rollout note.'})
  const followUp='Who owns this preflight check?'
  const reply=page.locator('.composer').getByRole('textbox',{name:'Reply to comment'})
  await button(second,'Reply').click()
  await reply.fill(followUp)
  const offsetPassage=distance=>body.getByText('Review the second preflight.',{exact:true}).evaluate((node,distance)=>{
    const scroll=node.closest('.scroll')
    scroll.scrollTop+=node.getBoundingClientRect().bottom-scroll.getBoundingClientRect().top+distance
  },distance)
  await offsetPassage(10)
  await settle(page)
  assert.equal(await peek.isVisible(),true)
  assert.equal(await reply.evaluate(node=>node===document.activeElement),true)
  await offsetPassage(40)
  await peek.waitFor({state:'hidden'})
  await showRollout()
  await groupMarker.click()
  assert.equal(await reply.inputValue(),followUp)
  await reply.evaluate(node=>{window.replyDraftNode=node})
  await button(first,'Resolve').click()
  await first.waitFor({state:'detached'})
  assert.equal(await reply.evaluate(node=>node===window.replyDraftNode),true)
  assert.equal(await reply.inputValue(),followUp)
  await button(page.locator('.composer'),'Save reply').click()
  await reply.waitFor({state:'hidden'})
  await button(page,'Edit unsent reply: '+followUp).waitFor()
  assert.equal(await second.locator('.comment-reply-human').count(),0)
  assert.equal(await second.getByText('Reply posted.',{exact:true}).count(),0)
  await capture('desktop-group-peek')
  await button(peek,'Close comment preview').click()

  const replacedStageOffset=await stage.evaluate(node=>{node.scrollLeft=65;return node.scrollLeft})
  await edit(markdown=>markdown.replace(fence(diagram),fence({...diagram,title:'Updated rollout flow'}))
    .replace(/Record rollout gate (\d+)\./g,'Record the revised rollout gate $1.'))
  const diff=queue.locator('.workspace-diagram').first()
  await diff.evaluate(node=>{window.diffDiagram=node})
  await button(diff.locator('xpath=ancestor::*[@data-change-card]'),'Accept').click()
  assert.equal(await diff.evaluate(node=>node===window.diffDiagram),true)
  await accept()
  await commit(3)
  assert.equal(await stage.evaluate(node=>node!==window.originalStage && node.scrollLeft),replacedStageOffset)
  await edit(markdown=>markdown.replace('Start with one pilot.','Discard this temporary wording.'))
  await queue.getByRole('button',{name:/Discard suggestion/}).click()
  await queue.waitFor({state:'hidden'})
  await version(3)

  await showRollout()
  await stage.evaluate(node=>{node.scrollLeft=77})
  const liveTop=(await rollout.boundingBox()).y
  await button(page,'Version history').click()
  const history=page.getByRole('region',{name:'Version history'})
  await button(history,'Version 1').click()
  await page.getByText('Viewing version 1 · Read-only',{exact:true}).waitFor()
  assert.equal(await reading.evaluate(node=>node.scrollTop),0)
  await button(page,'Back to latest').click()
  await version(3)
  assert.ok(Math.abs((await rollout.boundingBox()).y-liveTop)<=2)
  assert.equal(await stage.evaluate(node=>node.scrollLeft),77)

  await button(page,'Version history').click()
  await button(history,'Compare versions').click()
  const dialog=page.getByRole('dialog',{name:'Compare versions',exact:true})
  const changes=dialog.locator('#version-compare-changes')
  await changes.locator('.change-card').first().waitFor()
  const height=await dialog.evaluate(node=>node.offsetHeight)
  holdComparisons=true
  const from=dialog.getByLabel('From version')
  await from.selectOption('1')
  await from.selectOption('2')
  await changes.locator('.change-card').first().waitFor()
  assert.equal(await changes.getAttribute('aria-busy'),'true')
  assert.equal(await dialog.evaluate(node=>node.offsetHeight),height)
  for (const fromVersion of [2,1]) {
    await expectResponse(held,fromVersion)
    held.get(fromVersion)()
  }
  await page.waitForFunction(()=>!document.querySelector('#version-compare-changes').hasAttribute('aria-busy'))
  await settle(page)
  assert.equal(await changes.getByText('Record the opening decision 1 before the rollout.',{exact:true}).count(),0)
  const firstHunk=await changes.evaluate(list=>{
    const card=list.children[Math.min(2,list.children.length-1)]
    list.scrollTop=card.offsetTop-list.firstElementChild.offsetTop
    const top=list.getBoundingClientRect().top
    const visible=[...list.children].findIndex(node=>node.getBoundingClientRect().bottom>top)
    return {index:visible,y:list.children[visible].getBoundingClientRect().top-top}
  })
  await button(dialog,'Source').click()
  const newOffset=await changes.evaluate((list,index)=>
    list.children[index].getBoundingClientRect().top-list.getBoundingClientRect().top,firstHunk.index)
  assert.ok(Math.abs(newOffset-firstHunk.y)<=2,'Source preserves the first visible comparison hunk')
  await capture('desktop-compare')
  await page.keyboard.press('Escape')

  await page.setViewportSize({width:390,height:844})
  await page.emulateMedia({reducedMotion:'reduce'})
  await button(page,'Outline').click()
  const outline=page.getByRole('navigation',{name:'Document outline'})
  await button(outline,'Rollout').click()
  assert.equal(await rollout.evaluate(node=>node===document.activeElement),true)
  await openDocumentAction(page,'Find')
  await find.fill('revised rollout gate 27')
  await page.getByText('1 of 1',{exact:true}).waitFor()
  assert.equal(await find.evaluate(node=>node===document.activeElement),true)
  await capture('compact-find-reduced-motion')
  await find.press('Escape')

  await edit(markdown=>markdown.replace('Record the revised rollout gate 27.','Record the compact rollout gate.'))
  await accept()
  await capture('compact-changes-reduced-motion')
  await commit(4)
  await button(page,'Version history').click()
  holdComparisons=false
  await button(history,'Compare versions').click()
  await from.selectOption('2')
  await changes.locator('.change-card').first().waitFor()
  await capture('compact-compare-reduced-motion')
  await page.keyboard.press('Escape')
  assert.deepEqual(errors,[])
})

async function expectResponse(held,version) {
  for (let count=0;count<100 && !held.has(version);count++) {
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.ok(held.has(version),'comparison response for version '+version)
}
