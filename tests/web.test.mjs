import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, writeFile, rm } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'vite'
import { chromium } from 'playwright-core'

test('browser reload resumes a partial turn and a fresh browser can recover the saved chat and document', async () => {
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
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list')send({id,result:{data:[]}})
  if(method==='thread/start'||method==='thread/resume'){
    resumed=method==='thread/resume'&&params.threadId===thread
    send({id,result:{thread:{id:thread}}})
  }
  if(method==='turn/start'){
    if(params.input[0].text==='Create a design document.'){
      const request={id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'create_document',arguments:{
        title:'Delivery retry design',markdown:'Keep one dispatch record per delivery.',operation_id:'web-recovery-doc'}}}
      const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\\n',encoding:'utf8'})
      if(child.status!==0||JSON.parse(child.stdout).result.isError){
        send({id,error:{code:-32603,message:'Could not create the fixture document.'}})
        return
      }
    }
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply',delta:resumed?'Resumed after reload.':'Streaming the first turn.'}})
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
    await page.locator('#document-changes').click()
    await page.getByRole('button',{name:'Accept all',exact:true}).click()
    await page.getByRole('button',{name:'Commit version',exact:true}).click()
    await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()

    const fresh=await browser.newPage()
    fresh.setDefaultTimeout(30000)
    await fresh.goto('http://127.0.0.1:' + server.httpServer.address().port)
    await fresh.locator('#sessions').getByRole('button',{name:'Review delivery retries.',exact:true}).waitFor()
    await fresh.getByText('Create a design document.',{exact:true}).waitFor()
    await fresh.getByRole('heading',{name:'Delivery retry design'}).waitFor()
    await fresh.locator('#version').getByText('Version 2',{exact:true}).waitFor()
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH = oldPath
    if (oldData === undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA = oldData
    await rm(dir, {recursive:true,force:true})
  }
})
