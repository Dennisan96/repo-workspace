import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {chromium} from 'playwright-core'
import {createServer} from 'vite'
import {chooseWorkspacePath} from './fixtures/workspace-picker.mjs'

const exact=(scope,name)=>scope.getByRole('button',{name,exact:true})
const focusIs=locator=>locator.evaluate(el=>el===document.activeElement)
const scrollTop=locator=>locator.evaluate(el=>el.scrollTop)

async function picture(page,title,color) {
  const url=await page.evaluate(({title,color})=>{
    const canvas=document.createElement('canvas')
    canvas.width=640
    canvas.height=380
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='#f1f5f7'
    ctx.fillRect(0,0,640,380)
    ctx.fillStyle='#183245'
    ctx.font='bold 34px sans-serif'
    ctx.fillText(title,44,58)
    ctx.font='20px sans-serif'
    ctx.fillText('Weekly operations report',44,93)
    for (const [index,height] of [54,98,85,138,152,193].entries()) {
      ctx.fillStyle=color
      ctx.fillRect(44+index*94,314-height,62,height)
      ctx.fillStyle='#183245'
      ctx.fillText('W'+(index+1),64+index*94,344)
    }
    return canvas.toDataURL('image/png').split(',')[1]
  },{title,color})
  return Buffer.from(url,'base64')
}

test('chat images stay in their transcripts and survive streaming, renamed sources and a fresh host', {timeout:120_000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-chat-output-'))
  const repo=join(dir,'images'), data=join(dir,'data')
  const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
  const evidence=process.env.CHAT_OUTPUT_SCREENSHOT_DIR
  let browser,server
  const start=async(port=0)=>{
    server=await createServer({configFile:'vite.web.config.js',server:{port,strictPort:Boolean(port),hmr:false},logLevel:'error'})
    await server.listen()
    return server.httpServer.address().port
  }
  try {
    await mkdir(repo)
    await writeFile(join(dir,'codex'),await readFile(new URL('./fixtures/chat-output.cjs',import.meta.url)),{mode:0o700})
    process.env.PATH=dir+':'+oldPath
    process.env.REPO_WORKSPACE_WEB_DATA=data
    const port=await start(), origin='http://127.0.0.1:'+port
    browser=await chromium.launch({channel:'chrome'})
    const context=await browser.newContext({viewport:{width:1280,height:860}})
    const reads=[], errors=[], failures=new Set(), images={}
    let sessionId
    // The peer sends ordinary Codex text. This overlay feeds the browser the
    // #109 public native-part shape without depending on #110's adapters.
    await context.routeWebSocket('**/api/workspace',socket=>{
      const host=socket.connectToServer()
      socket.onMessage(data=>{
        const frame=JSON.parse(data.toString())
        if (frame.request.command==='read_session_image') {
          const {id}=frame.request.args
          reads.push(id)
          if (failures.delete(id)) {
            socket.send(JSON.stringify({id:frame.id,error:'Fixture transport interruption.'}))
            return
          }
        }
        host.send(data)
      })
      host.onMessage(data=>{
        const frame=JSON.parse(data.toString())
        const items=frame.result?.chat?.items
        if (!items || !images.first) {socket.send(data);return}
        for (const item of items) {
          if (item.id.endsWith(':report')) item.parts=[
            {type:'text',slot:0,text:'Before the first chart.'}, {...images.first,slot:1,caption:'Tool throughput'},
            {type:'text',slot:2,text:'Between the two charts.'}, {...images.second,slot:3,caption:'Tool forecast'},
            {type:'text',slot:4,text:'After the second chart.'},
          ]
          if (item.childId && item.detail?.startsWith('Render child report')) item.parts=[{...images.second,slot:0,caption:'Child tool forecast'}]
          if (item.id.endsWith(':image-only')) {
            item.text=''
            item.parts=[{...images.second,slot:0,caption:'Generated forecast'}]
          }
          if (item.id.endsWith(':answer') && item.markdownImages?.[0]?.imageId) item.parts=[
            {...item.markdownImages[0],slot:0,caption:'Duplicate generated chart'},
          ]
        }
        socket.send(JSON.stringify(frame))
      })
    })
    const page=await context.newPage()
    page.on('pageerror',error=>errors.push(error.message))
    page.setDefaultTimeout(18000)
    await page.goto(origin)
    await chooseWorkspacePath(page,repo)
    sessionId=await page.evaluate(async()=>{
      const {invoke}=await import('/src/transport.js')
      return (await invoke('list_sessions',{sessionId:crypto.randomUUID()})).activeSession
    })
    const chart=await picture(page,'Delivery throughput','#176c80')
    const forecast=await picture(page,'Delivery forecast','#ae532f')
    const child=await picture(page,'Distribution chart','#5f679b')
    await writeFile(join(repo,'chart (week 6).png'),chart)
    await writeFile(join(repo,'child.png'),child)
    await writeFile(join(repo,'notes.txt'),'This is not a raster image.')
    await writeFile(join(repo,'oversized.png'),Buffer.alloc(5*1024*1024))
    for (const [key,bytes] of [['first',chart],['second',forecast]]) {
      const imageId='out-'+createHash('sha256').update(sessionId).update('\0').update(bytes).digest('hex')
      images[key]={type:'image',slot:0,imageId,mime:'image/png',width:640,height:380,byteLength:bytes.length}
      execFileSync('sqlite3',[join(data,'workspace.sqlite'),
        `INSERT INTO session_images(session,id,name,mime,bytes,draft,added_at) VALUES ('${sessionId}','${imageId}','Fixture chart','image/png',X'${bytes.toString('hex')}',0,0)`])
    }
    await page.locator('#image-file').setInputFiles({name:'draft-upload.png',mimeType:'image/png',buffer:child})
    await exact(page,'Remove draft-upload.png').waitFor()
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    await prompt.fill('Show me the charts.')
    await exact(page,'Send message').click()
    const messages=page.locator('#messages')
    await messages.getByText('View the delivery chart ![Delivery chart](chart',{exact:true}).waitFor()
    const group=messages.locator('.tool-history').first()
    assert.equal(await group.getAttribute('open'),null)
    assert.equal(await group.locator('.tool-history-count').innerText(),'3 tool calls')
    assert.match(await group.locator('.tool-history-status').innerText(),/1\sfailed/)
    assert.ok(!reads.includes(images.first.imageId))
    assert.ok(!reads.includes(images.second.imageId))

    const shortcut=exact(messages,'View Tool throughput')
    failures.add(images.first.imageId)
    await shortcut.press('Enter')
    const viewer=page.getByRole('dialog',{name:'Tool throughput',exact:true})
    await viewer.getByText('The image could not be loaded.').waitFor()
    await exact(viewer,'Retry').click()
    await viewer.getByRole('img',{name:'Tool throughput'}).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await focusIs(shortcut),true)
    assert.equal(await group.getAttribute('open'),null)
    await prompt.fill('Keep my working draft')
    const recent=messages.locator('.sent-images').getByRole('button',{name:'View draft-upload.png'})
    await recent.click()
    await page.getByRole('dialog',{name:'draft-upload.png',exact:true}).getByRole('img').waitFor()
    const readingPosition=await scrollTop(messages)
    await writeFile(join(repo,'continue'),'go')
    await messages.getByText(/within this paragraph/).waitFor({state:'attached'})
    assert.equal(await exact(messages,'View Delivery chart').count(),0)
    await writeFile(join(repo,'finish'),'All chart checks are complete.')
    await messages.getByText('All chart checks are complete.',{exact:true}).waitFor({state:'attached'})
    await exact(messages,'View Delivery chart').waitFor({state:'attached'})
    assert.equal(await page.getByRole('dialog',{name:'draft-upload.png',exact:true}).isVisible(),true)
    assert.equal(await scrollTop(messages),readingPosition)
    await page.keyboard.press('Escape')
    assert.equal(await focusIs(recent),true)
    assert.equal(await scrollTop(messages),readingPosition)
    assert.equal(await prompt.inputValue(),'Keep my working draft')

    await group.locator('.tool-history-heading').click()
    const row=group.locator('.tool-history-row').first()
    await row.locator('summary').click()
    assert.match(await row.innerText(),/Render delivery report/)
    assert.deepEqual((await row.locator('.tool-history-result > *').allTextContents()).map(text=>text.trim()),[
      'Before the first chart.','Tool throughput','Between the two charts.','Tool forecast','After the second chart.',
    ])
    assert.equal(await messages.getByRole('button',{name:'View Child distribution'}).count(),0)
    assert.equal(await exact(messages,'View Duplicate generated chart').count(),0)
    await exact(messages,'View Generated forecast').waitFor()
    await messages.getByText('External reference',{exact:true}).waitFor()
    await messages.getByText('Remote image links are unavailable.',{exact:true}).waitFor()
    await messages.getByText('Missing chart',{exact:true}).waitFor()
    await messages.getByText('Wrong format',{exact:true}).waitFor()
    await messages.getByText('Image exceeds the output size limit.',{exact:true}).waitFor()
    assert.equal(await messages.locator('code').getByText('![Code example](code.png)',{exact:true}).count(),1)
    await exact(messages,'View Child report ref').waitFor()

    for (const width of [1280,390,320]) {
      await page.setViewportSize({width,height:860})
      await group.locator('.tool-history-heading').click()
      await shortcut.scrollIntoViewIfNeeded()
      if (evidence) await page.screenshot({path:join(evidence,'tool-group-'+width+'.png')})
      await group.locator('.tool-history-heading').click()
      if (evidence) {
        await row.locator('.tool-history-result').scrollIntoViewIfNeeded()
        await page.screenshot({path:join(evidence,'tool-result-'+width+'.png')})
      }
      const thumbnail=exact(messages,'View Second look')
      await thumbnail.scrollIntoViewIfNeeded()
      await page.waitForFunction(()=>document.querySelector('[aria-label="View Second look"] img')?.naturalWidth===640)
      if (evidence) await page.screenshot({path:join(evidence,'root-chat-'+width+'.png')})
      await thumbnail.press('Space')
      const preview=page.getByRole('dialog',{name:'Second look',exact:true})
      await preview.getByRole('img').waitFor()
      const box=await preview.boundingBox()
      assert.ok(box.x>=0 && box.x+box.width<=width)
      if (evidence) await page.screenshot({path:join(evidence,'root-viewer-'+width+'.png')})
      await page.keyboard.press('Escape')
      assert.equal(await focusIs(thumbnail),true)

      const subagents=page.getByRole('button',{name:/^Subagents, /})
      await subagents.click()
      const childDialog=page.locator('.subagent-dialog')
      await childDialog.getByRole('button',{name:/Marin/}).click()
      const childImage=exact(childDialog,'View Child distribution')
      await childImage.click()
      const childPreview=page.getByRole('dialog',{name:'Child distribution',exact:true})
      await childPreview.getByRole('img').waitFor()
      if (evidence) await page.screenshot({path:join(evidence,'child-viewer-'+width+'.png')})
      await page.keyboard.press('Escape')
      assert.equal(await childDialog.isVisible(),true)
      assert.equal(await focusIs(childImage),true)
      const childTool=exact(childDialog,'View Child tool forecast')
      await childTool.click()
      await page.getByRole('dialog',{name:'Child tool forecast',exact:true}).getByRole('img').waitFor()
      await exact(page,'Close image').click()
      assert.equal(await focusIs(childTool),true)
      await page.keyboard.press('Escape')
      assert.equal(await childDialog.isVisible(),false)
    }

    await rename(join(repo,'chart (week 6).png'),join(repo,'moved-chart.png'))
    await writeFile(join(repo,'chart (week 6).png'),forecast)
    const second=await context.newPage()
    await second.goto(origin)
    const reopened=exact(second,'View Delivery chart')
    await reopened.click()
    assert.equal(await second.getByRole('dialog',{name:'Delivery chart'}).getByRole('img').getAttribute('src'),
      'data:image/png;base64,'+chart.toString('base64'))
    await second.close()
    await server.close()
    await start(port)
    await page.reload()
    await exact(page,'View Delivery chart').click()
    assert.equal(await page.getByRole('dialog',{name:'Delivery chart'}).getByRole('img').getAttribute('src'),
      'data:image/png;base64,'+chart.toString('base64'))
    assert.deepEqual(errors,[])
    assert.equal(reads.filter(id=>id===images.first.imageId).length>=3,true)
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=oldPath
    if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=oldData
    await rm(dir,{recursive:true,force:true})
  }
})
