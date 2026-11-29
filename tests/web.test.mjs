import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, writeFile, rm } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'vite'
import { chromium } from 'playwright-core'

test('the browser bridge resumes a chat, previews an unsaved diagram, and recovers the saved document', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-web-test-'))
  const repo = join(dir, 'delivery-service')
  const oldPath = process.env.PATH
  const oldData = process.env.REPO_WORKSPACE_WEB_DATA
  let server, browser
  try {
    const checkout = await realpath('.')
    await mkdir(repo)
    // Deterministic harness peer. The real Rust launcher, store, stdio bridge
    // and browser transport all run, with no model account required.
    await writeFile(join(dir, 'codex'), `#!/usr/bin/env node
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const thread='11111111-1111-1111-1111-111111111111'
let resumed=false
const send=msg=>console.log(JSON.stringify(msg))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
const artifact=(name,args)=>{
  const request={id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\\n',encoding:'utf8'})
  if (child.status!==0) throw Error(child.stderr || 'Artifact tool failed.')
  const result=JSON.parse(child.stdout).result
  if (result.isError) throw Error(result.content[0].text)
  return result.content
}
const diagram={id:'delivery',title:'Delivery flow',
  nodes:[{id:'api',label:'Events API'},{id:'worker',label:'Delivery worker'}],
  edges:[{id:'dispatch',from:'api',to:'worker',label:'Queue delivery'}],
  layout:{main_path:['dispatch']}}

function preview(source){
  const content=artifact('preview_diagram',{diagram})
  const report=JSON.parse(content.find(item=>item.type==='text').text)
  const image=content.find(item=>item.type==='image')
  if (report.diagramId!==diagram.id || report.widthSource!==source || image?.mimeType!=='image/png'){
    throw Error('Missing diagram report, panel width source, or PNG.')
  }
  const png=Buffer.from(image.data,'base64')
  if (png.readUInt32BE(0)!==0x89504e47 || png.readUInt32BE(16)!==report.image.width ||
    png.readUInt32BE(20)!==report.image.height) throw Error('PNG dimensions differ from the render report.')
  return report.panelWidth
}

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start'||method==='thread/resume'){
    resumed=method==='thread/resume'&&params.threadId===thread
    send({id,result:{thread:{id:thread}}})
  }
  if(method==='turn/start'){
    let message=resumed?'Resumed after reload.':'Streaming the first turn.'
    try {
      if(params.input[0].text==='Create a design document.'){
        const width=preview('expected_panel')
        if (JSON.parse(artifact('read_artifact',{})[0].text)!==null) throw Error('Preview staged a document.')
        const fence=String.fromCharCode(96).repeat(3)
        artifact('create_document',{
          title:'Delivery retry design',
          markdown:'Keep one dispatch record per delivery.\\n\\n'+fence+'workspace-diagram\\n'+JSON.stringify(diagram)+'\\n'+fence,
          operation_id:'web-recovery-doc'})
        message='Previewed the draft at '+width+' px.'
      } else if(params.input[0].text==='Check the layout at this width.'){
        message='Previewed the open document at '+preview('open_panel')+' px.'
      } else if(params.input[0].text==='Clarify the delivery arrow.'){
        const current=JSON.parse(artifact('read_artifact',{})[0].text)
        artifact('suggest_diagram',{
          base_version_id:current.version,operation_id:'web-arrow-label',
          label_edit:{diagram_id:'delivery',element_kind:'edge',element_id:'dispatch',label:'Queue webhook delivery'}
        })
        message='The new arrow label is ready to review.'
      }
    } catch(error) {
      send({id,error:{code:-32603,message:error.message}})
      return
    }
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply',delta:message}})
    if(resumed)send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
  }
})
`, {mode:0o700})
    process.env.PATH = dir + ':' + oldPath
    process.env.REPO_WORKSPACE_WEB_DATA = join(dir, 'data')
    server = await createServer({configFile:'vite.web.config.js',server:{port:5174,strictPort:false},logLevel:'error'})
    await server.listen()
    browser = await chromium.launch({channel:'chrome'})
    const page = await browser.newPage()
    page.setDefaultTimeout(30000)
    page.on('dialog', dialog => dialog.accept())
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
    await page.locator('#open').click()
    await page.getByRole('button',{name:'Browse folders…'}).click()
    await page.getByRole('button',{name:'src-tauri',exact:true}).click()
    await page.getByRole('button',{name:'examples',exact:true}).waitFor()
    await page.getByRole('button',{name:'Parent folder'}).click()
    await page.getByRole('button',{name:'src-tauri',exact:true}).waitFor()
    await page.getByRole('button',{name:'Open folder',exact:true}).click()
    await page.locator('#repo').getByText(basename(checkout),{exact:true}).waitFor()
    await page.reload()
    await page.locator('#open:enabled').click()
    await page.locator('#folder-path').fill(join(dir,'missing'))
    await page.getByRole('button',{name:'Open folder',exact:true}).click()
    await page.getByText('Could not open folder',{exact:false}).waitFor()
    await page.locator('#folder-path').fill(repo)
    await page.locator('#folder-path').press('Enter')
    await page.getByText(basename(repo),{exact:true}).waitFor()
    await page.locator('#prompt').fill('Review delivery retries.')
    await page.locator('#start').click()
    await page.getByText('Streaming the first turn.').waitFor()
    await page.reload()
    await page.getByText('Reload interrupted this turn. Send a message to continue.').waitFor()
    assert.equal(await page.getByText('Streaming the first turn.').count(),1)
    await page.locator('#prompt').fill('Continue.')
    await page.locator('#start').click()
    await page.getByText('Resumed after reload.').waitFor()
    await page.locator('#stop').waitFor({state:'hidden'})
    await page.reload()
    await page.getByText('Resumed after reload.').waitFor()
    assert.equal(await page.locator('.user').count(),2)
    assert.equal(await page.locator('.document').isVisible(),false)

    await page.locator('#prompt').fill('Create a design document.')
    await page.locator('#start').click()
    await page.getByRole('heading',{name:'Delivery retry design'}).waitFor()
    const body=page.locator('#body')
    const draftWidth=await body.evaluate(element=>element.clientWidth)
    await page.getByText('Previewed the draft at '+draftWidth+' px.',{exact:true}).waitFor()
    await page.locator('#document-changes').click()
    await page.getByRole('button',{name:'Accept all',exact:true}).click()
    await page.getByRole('button',{name:'Commit version',exact:true}).click()
    await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
    await page.setViewportSize({width:1000,height:800})
    const narrowWidth=await body.evaluate(element=>element.clientWidth)
    assert.ok(narrowWidth<draftWidth)
    await page.locator('#prompt').fill('Check the layout at this width.')
    await page.locator('#start').click()
    await page.getByText('Previewed the open document at '+narrowWidth+' px.',{exact:true}).waitFor()

    await page.locator('#prompt').fill('Clarify the delivery arrow.')
    await page.locator('#start').click()
    await page.getByText('The new arrow label is ready to review.').waitFor()
    await page.locator('#document-changes').click()
    await page.getByRole('button',{name:'Accept all',exact:true}).click()
    await page.getByRole('button',{name:'Commit version',exact:true}).click()
    await page.getByRole('button',{name:'Queue webhook delivery',exact:true}).waitFor()

    const fresh=await browser.newPage()
    fresh.setDefaultTimeout(30000)
    await fresh.goto('http://127.0.0.1:' + server.httpServer.address().port)
    await fresh.locator('#sessions').getByRole('button',{name:'Review delivery retries.',exact:true}).waitFor()
    await fresh.getByText('Create a design document.',{exact:true}).waitFor()
    await fresh.getByRole('heading',{name:'Delivery retry design'}).waitFor()
    await fresh.locator('#version').getByText('Version 3',{exact:true}).waitFor()
    await fresh.getByRole('button',{name:'Queue webhook delivery',exact:true}).waitFor()
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH = oldPath
    if (oldData === undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA = oldData
    await rm(dir, {recursive:true,force:true})
  }
})
