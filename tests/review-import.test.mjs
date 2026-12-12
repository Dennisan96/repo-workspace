import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'vite'
import {chromium} from 'playwright-core'
import {chooseWorkspacePath} from './fixtures/workspace-picker.mjs'

test('pasted teammate notes reach agent replies and preserve passage choices across versions', {timeout:90000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'workspace-review-import-'))
  const repo=join(dir,'delivery')
  const previousPath=process.env.PATH, previousData=process.env.REPO_WORKSPACE_WEB_DATA
  const screens=process.env.IMPORT_REVIEW_SCREENSHOTS
  let browser,server,page
  try {
    await mkdir(repo)
    const fixture=await readFile(new URL('./fixtures/review-import.cjs',import.meta.url))
    await writeFile(join(dir,'codex'),fixture,{mode:0o700})
    process.env.PATH=dir+':'+previousPath
    process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
    server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
    await server.listen()
    browser=await chromium.launch({channel:'chrome'})
    page=await browser.newPage({viewport:{width:1280,height:840}})
    page.setDefaultTimeout(12000)
    const origin='http://127.0.0.1:'+server.httpServer.address().port
    await page.goto(origin)
    await chooseWorkspacePath(page,repo)
    const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
    const changes=page.getByRole('region',{name:'Review changes'})
    const prompt=page.getByRole('textbox',{name:'Message',exact:true})
    const commit=async version=>{
      await button(page,'Changes').click()
      await button(changes,'Accept all').click()
      await button(changes,'Commit version').click()
      await page.getByText('Version '+version+' saved.',{exact:true}).waitFor()
    }
    await prompt.fill('Draft the review proposal.')
    await button(page,'Send message').click()
    await page.getByText('Created the document for teammate review.',{exact:true}).waitFor()
    await page.locator('#version').getByText('Version 1',{exact:true}).waitFor()
    await prompt.fill('Assess the incoming notes.')
    await button(page,'Comments').click()
    await button(page,'Import notes').click()
    const dialog=page.getByRole('dialog',{name:'Import review notes'})
    const input=dialog.getByRole('textbox',{name:'Review notes',exact:true})
    await input.fill('Quote: A missing Comment field')
    await button(dialog,'Preview matches').click()
    await dialog.getByRole('status').getByText(/Start note 1 with Quote: or Comment:/).waitFor()
    assert.equal(await input.inputValue(),'Quote: A missing Comment field')

    await input.fill([
      'Quote: Before publishing, retry once.\r\n\r\nRecord the outcome before notifying the owner.',
      'Comment: Who records the outcome?\r\nPlease say where it is logged.',
      '---',
      'Quote: Run the preflight check.',
      'Comment: Can the rollout owner automate it?',
      '---',
      'Quote: The retention owner is Mako.',
      'Comment: Please identify the retention owner.',
      '---',
      'Comment: What is the next review date?',
    ].join('\r\n'))
    if (screens) await page.screenshot({path:join(screens,'01-paste-notes.png')})
    await button(dialog,'Preview matches').click()
    const location=number=>dialog.getByLabel('Location for comment '+number,{exact:true})
    assert.equal(await location(1).inputValue(),'0')
    assert.equal(await location(2).inputValue(),'')
    assert.equal(await location(3).inputValue(),'document')
    assert.equal(await location(4).inputValue(),'document')
    await dialog.getByText('No matching passage in Version 1.',{exact:true}).waitFor()
    assert.equal(await button(dialog,'Queue 4 comments').isDisabled(),true)
    const matches=await location(2).locator('option').allTextContents()
    assert.match(matches[1],/Pilot/)
    assert.match(matches[2],/Rollout/)

    await page.setViewportSize({width:390,height:844})
    await location(2).selectOption('1')
    await dialog.locator('.review-import-match').filter({visible:true}).getByText(/^… the preflight check\./).waitFor()
    if (screens) await page.screenshot({path:join(screens,'02-compact-triage.png')})
    const box=await dialog.boundingBox()
    assert.ok(box.x>=0 && box.x+box.width<=390 && box.y>=0 && box.y+box.height<=844)
    await button(dialog,'Queue 4 comments').click()
    await dialog.waitFor({state:'hidden'})
    await page.getByText('4 review comments queued in chat.',{exact:true}).waitFor()
    const note=page.getByRole('button',{name:/^Edit unsent comment \[2\] on Run the preflight check\./})
    await note.waitFor()
    const noteId=await note.getAttribute('data-reference-id')
    assert.ok(noteId)
    const nearRollout=async()=>{
      // A redraw can replace the badge. Measure it and both headings in the same frame.
      const positions=await page.waitForFunction(id=>{
        const marker=document.querySelector('.document-reference-layer button[data-reference-id="'+CSS.escape(id)+'"]')
        if (!marker) return
        const headings=[...marker.closest('.document').querySelectorAll('#body h2')]
        const heading=text=>headings.find(node=>node.textContent===text)
        const rects=[marker,heading('Pilot'),heading('Rollout')].map(node=>node?.getClientRects()[0])
        if (rects.every(rect=>rect?.height)) return rects.map(rect=>rect.y)
      },noteId)
      const [marker,pilot,rollout]=await positions.jsonValue()
      await positions.dispose()
      assert.ok(Math.abs(marker-rollout)<Math.abs(marker-pilot),'Comment should be nearer Rollout than Pilot')
    }
    await nearRollout()
    if (screens) await page.screenshot({path:join(screens,'03-queued-on-passage.png')})
    await page.setViewportSize({width:1280,height:840})
    assert.equal(await prompt.inputValue(),'Assess the incoming notes.')
    const references=page.locator('#chat-references')
    await references.getByText(/Who records the outcome/).waitFor()
    await references.getByText(/What is the next review date/).waitFor()
    assert.equal(await references.getByRole('button',{name:/^Edit unsent comment:/}).count(),4)

    await page.reload()
    await references.getByText(/Can the rollout owner automate it/).waitFor()
    assert.equal(await prompt.inputValue(),'Assess the incoming notes.')
    await button(page,'Send message').click()
    await page.getByText('Staged replies to the imported comments.',{exact:true}).waitFor()
    await commit(2)
    const marker=page.getByRole('button',{name:/^Read addressed comment on Run the preflight check\./})
    await marker.waitFor()
    assert.equal(await marker.getAttribute('data-reference-id'),noteId)
    await nearRollout()
    await button(page,'Comments').click()
    const comments=page.getByRole('region',{name:'Comments',exact:true})
    const cards=comments.locator('.comment-card')
    const anchored=cards.filter({hasText:'Can the rollout owner automate it?'})
    await anchored.getByText('Teammate reply 2.',{exact:true}).waitFor()
    await button(anchored,'Show in document').waitFor()
    const unanchored=cards.filter({hasText:'Please identify the retention owner.'})
    await unanchored.getByText('Document comment',{exact:true}).waitFor()
    await unanchored.getByText('Teammate reply 3.',{exact:true}).waitFor()
    assert.equal(await button(unanchored,'Show in document').count(),0)
    assert.equal(await cards.count(),4)
    await button(anchored,'Resolve').click()
    await comments.getByRole('status').getByText('Comment resolved.',{exact:true}).waitFor()
    await comments.locator('summary').filter({hasText:'Resolved'}).click()
    await anchored.getByText('Resolved in Version 2',{exact:true}).waitFor()
    await button(anchored,'Reopen').click()
    await comments.getByRole('status').getByText('Comment reopened.',{exact:true}).waitFor()
    await button(anchored,'Show in document').click()
    await marker.waitFor()
    assert.equal(await marker.getAttribute('data-reference-id'),noteId)
    await nearRollout()
    if (screens) await page.screenshot({path:join(screens,'04-reopened-reply.png')})

    await button(page,'Comments').click()
    const outcome=cards.filter({hasText:'Who records the outcome?'})
    await button(outcome,'Resolve').click()
    await comments.getByRole('status').getByText('Comment resolved.',{exact:true}).waitFor()
    await button(comments,'View document').click()
    await button(page,'New chat on this document').click()
    await page.locator('.chat-item.user').getByText(/Assess the incoming notes/).waitFor({state:'hidden'})
    await page.locator('#version').getByText('Version 2',{exact:true}).waitFor()
    await prompt.fill('Answer the two follow-up questions in their threads.')
    await button(page,'Send message').click()
    await page.getByText('Answered both questions on their threads.',{exact:true}).waitFor()
    await page.reload()
    await button(page,'Comments').click()
    await comments.locator('summary').filter({hasText:'Resolved'}).click()
    const assertReply=async(card,text,earlier)=>{
      const replies=card.locator('.comment-reply')
      await card.getByText(text,{exact:true}).waitFor()
      assert.deepEqual((await replies.locator('.comment-reply-text').allTextContents()).map(text=>text.trim()),[earlier,text])
      await replies.last().getByText('Codex · Version 2',{exact:true}).waitFor()
    }
    await assertReply(outcome,'The reviewer records the outcome in the pilot log.','Teammate reply 1.')
    await assertReply(anchored,'The rollout owner can automate the preflight after pilot sign-off.','Teammate reply 2.')
    await outcome.getByText('Resolved in Version 2',{exact:true}).waitFor()
    if (screens) await page.screenshot({path:join(screens,'05-direct-replies-shared.png')})
    await button(outcome,'View in chat').click()
    await page.locator('.chat-item.user').getByText(/Assess the incoming notes/).waitFor()
  } catch(error) {
    if (screens && page) await page.screenshot({path:join(screens,'failure.png')})
    throw error
  } finally {
    await browser?.close()
    await server?.close()
    process.env.PATH=previousPath
    if (previousData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=previousData
    await rm(dir,{recursive:true,force:true})
  }
})

test('mixed feedback keeps the reviewed document, revision and thread across switches and reload', {timeout:90000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-mixed-feedback-'))
  const repo=join(dir,'delivery'), screens=process.env.MIXED_FEEDBACK_SCREENSHOTS
  const previousPath=process.env.PATH, previousData=process.env.REPO_WORKSPACE_WEB_DATA
  let browser,server,page
  t.after(async()=>{
    if (t.error && screens && page) await page.screenshot({path:join(screens,'failure.png')})
    await browser?.close()
    await server?.close()
    process.env.PATH=previousPath
    if (previousData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=previousData
    await rm(dir,{recursive:true,force:true})
  })
  await mkdir(repo)
  const passage='Whoever approves this gate must record the decision.'
  for (const name of ['pilot','rollout']) {
    const sections=['# Delivery review','## Schedule',passage,
      ...Array.from({length:18},(_,index)=>'## Gate '+(index+1)+'\n\nCheck '+name+' record '+(index+1)+' before continuing.')]
    await writeFile(join(repo,name+'.md'),sections.join('\n\n')+'\n')
  }
  const fixture=await readFile(new URL('./fixtures/mixed-feedback.cjs',import.meta.url))
  await writeFile(join(dir,'codex'),fixture,{mode:0o700})
  process.env.PATH=dir+':'+previousPath
  process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
  server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
  await server.listen()
  browser=await chromium.launch({channel:'chrome'})
  const desktop={width:1280,height:840}
  page=await browser.newPage({viewport:desktop,reducedMotion:'reduce'})
  page.setDefaultTimeout(10000)
  const capture=name=>screens && page.screenshot({path:join(screens,name+'.png')})
  let unavailable=false
  await page.routeWebSocket('**/api/workspace',socket=>{
    const upstream=socket.connectToServer()
    socket.onMessage(message=>{
      const {id,request}=JSON.parse(message)
      if (unavailable && request?.command==='read_version') socket.send(JSON.stringify({id,error:'Missing version'}))
      else upstream.send(message)
    })
  })
  const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true})
  const prompt=page.getByRole('textbox',{name:'Message',exact:true})
  const references=page.locator('#chat-references')
  const chips=references.locator('.chat-reference')
  const ids=()=>chips.evaluateAll(items=>items.map(item=>item.dataset.referenceId))
  const locate=number=>button('Find [@'+number+'] in document',references).click()
  const toolbar=page.locator('#document-unsent')
  const comments=page.getByRole('region',{name:'Comments',exact:true})
  const scroll=page.locator('.document .scroll')
  const open=async path=>{
    await button('Repository documents').click()
    await page.locator('#repository-document-results button').filter({hasText:path}).click()
    await page.locator('#document-path').getByText(path,{exact:true}).waitFor()
  }
  const direct=async (target,text)=>{
    await target.click({position:{x:20,y:10}})
    await button('Comment',page.getByRole('group',{name:'Document review actions'})).click()
    await page.getByRole('textbox',{name:'Comment for the agent'}).fill(text)
    await button('Save comment').click()
    await button('Edit unsent comment: '+text).waitFor()
  }
  const send=async count=>{
    await button('Send message').click()
    await page.getByText('Reviewed '+count+(count===1?' document':' documents')+'.',{exact:true}).waitFor()
    await page.locator('#stop').waitFor({state:'hidden'})
  }
  const root='Who approves the pilot?', imported='Where is approval recorded?', whole='Review the entire pilot.'
  const reply='What about weekends?', edited='Who schedules rollout?', message='Address both documents together.'
  await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
  await chooseWorkspacePath(page,repo)
  await open('pilot.md')
  await direct(page.getByRole('heading',{name:'Schedule',exact:true}),root)
  const [rootId]=await ids()
  await send(1)
  await prompt.fill(message)
  await button('Comments').click()
  await button('Import notes').click()
  const dialog=page.getByRole('dialog',{name:'Import review notes'})
  await dialog.getByRole('textbox',{name:'Review notes',exact:true}).fill([
    'Comment: Remove this duplicate.', '---','Quote: '+passage,'Comment: '+imported,'---','Comment: '+whole,
  ].join('\n'))
  await button('Preview matches',dialog).click()
  await button('Queue 3 comments',dialog).click()
  await button('Comments').click()
  await button('Reply',comments).click()
  await comments.getByRole('textbox',{name:'Reply to comment'}).fill(reply)
  await button('Save reply',comments).click()
  if (await comments.isVisible()) await button('View document',comments).click()
  await toolbar.getByText('4 unsent here').waitFor()
  await scroll.evaluate(el=>{el.scrollTop=900})
  const before=await scroll.evaluate(el=>el.scrollTop)
  assert.ok(before>600)
  await open('rollout.md')
  await toolbar.waitFor({state:'hidden'})
  // Identical text on the second document must open a fresh editor.
  await direct(page.locator('#body').getByText(passage),'Edit this note.')
  const [,importId,wholeId,replyId,directId]=await ids()
  const expected=[importId,wholeId,replyId,directId]
  await button('Edit unsent comment: Edit this note.').click()
  await page.getByRole('textbox',{name:'Edit unsent comment'}).fill(edited)
  await locate(3)
  assert.equal(await page.getByRole('textbox',{name:'Edit unsent comment'}).inputValue(),edited)
  await button('Save changes').click()
  await button('Remove reference to Remove this duplicate.').click()
  assert.deepEqual(await ids(),expected)
  await toolbar.getByText('1 unsent here').waitFor()
  await page.getByText(/3 comments and 1 reply across 2 documents/).waitFor()
  await capture('01-desktop')
  await locate(2)
  await page.locator('#document-path').getByText('pilot.md').waitFor()
  await toolbar.getByText('3 unsent here').waitFor()
  assert.ok(Math.abs(await scroll.evaluate(el=>el.scrollTop)-before)<5)
  await locate(4)
  await page.locator('#document-path').getByText('rollout.md').waitFor()
  await page.reload()
  await button('Edit unsent comment: '+edited).waitFor()
  assert.deepEqual(await ids(),expected)
  const source=path=>'Delivery review · Version 1 · '+path+'.md'
  assert.deepEqual(await references.locator('.reference-source').allTextContents(),
    [source('pilot'),source('pilot'),source('pilot'),source('rollout')])
  assert.equal(await prompt.inputValue(),message)
  await page.setViewportSize({width:390,height:844})
  if (!await prompt.isVisible()) await toolbar.click()
  await capture('02-compact')
  assert.ok(await references.evaluate(el=>el.scrollWidth<=el.clientWidth))
  await locate(3)
  await comments.getByText(root,{exact:true}).waitFor()
  await toolbar.getByText('3 unsent here').waitFor()
  await capture('03-reply')
  await toolbar.click()
  await locate(1)
  await page.locator('.document-feedback-badge[data-reference-id="'+importId+'"]').waitFor()
  await capture('04-passage')
  await page.setViewportSize(desktop)

  // A title edit and deleted passage must not move the existing note to the new revision.
  await button('Edit Markdown').click()
  const editor=page.getByRole('dialog',{name:'Edit Markdown'})
  await editor.getByLabel('Document title').fill('Revised pilot')
  const markdown=editor.getByLabel('Markdown source')
  await markdown.fill((await markdown.inputValue()).replace(passage,'Appointment required.'))
  await button('Review changes',editor).click()
  const changes=page.getByRole('region',{name:'Review changes'})
  await button('Accept all',changes).click()
  await button('Commit version',changes).click()
  await page.locator('#version').getByText('Version 2').waitFor()
  await button('Edit unsent comment: '+imported).click()
  await page.locator('#selection-quote').getByText(passage).waitFor()
  await page.locator('#selection-feedback').getByText(/passage changed/).waitFor()
  await capture('05-changed')
  await button('Cancel',page.locator('#selection-review')).click()
  unavailable=true
  await locate(1)
  await references.getByText(/The reviewed version is unavailable/).waitFor()
  await references.getByText('“'+passage+'”',{exact:true}).waitFor()
  assert.equal(await prompt.inputValue(),message)
  assert.deepEqual(await ids(),expected)
  await capture('05-unavailable')
  unavailable=false
  await locate(1)
  await references.getByText(/The reviewed version is unavailable/).waitFor({state:'hidden'})
  await page.getByText('Viewing version 1 · Read-only',{exact:true}).waitFor()
  await page.locator('#body').getByText(passage).waitFor()
  await capture('06-original')
  await button('Back to latest').click()
  await locate(4)
  await toolbar.getByText('1 unsent here').waitFor()
  assert.deepEqual(await ids(),expected)
  await send(2)
  const turns=(await readFile(join(dir,'turns'),'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(turns.length,2)
  const {prompt:outgoing,documents:[pilot,rollout]}=turns[1]
  assert.equal(pilot.doc_id,turns[0].documents[0].doc_id)
  assert.notEqual(pilot.doc_id,rollout.doc_id)
  assert.ok(outgoing.startsWith(message))
  assert.doesNotMatch(outgoing,/Remove this duplicate|Edit this note|Appointment required/)
  const blocks=outgoing.split(/\n\[@\d+\] /).slice(1)
  assert.equal(blocks.length,4)
  for (const [index,text] of [imported,whole,reply,edited].entries()) {
    const block=blocks[index]
    assert.ok(block.includes(text))
    assert.ok(block.includes('Comment ID: '+(index===2?rootId:expected[index])))
    assert.ok(block.includes('doc_id: '+(index===3?rollout:pilot).doc_id))
    assert.match(block,/version 1\)/)
    assert.ok(block.includes('Document: Delivery review · Path: '+(index===3?'rollout':'pilot')+'.md'))
  }
  for (const index of [0,3]) assert.ok(blocks[index].includes('> '+passage))
  assert.deepEqual(pilot.comments.map(item=>item.comment_id).sort(),[rootId,importId,wholeId].sort())
  assert.deepEqual(pilot.comments.find(item=>item.comment_id===rootId).replies.map(item=>item.reply),['Reviewed 1 document.',reply])
  assert.deepEqual(rollout.comments.map(item=>item.comment_id),[directId])
  await page.reload()
  await button('Comments').click()
  await comments.getByText(edited,{exact:true}).waitFor()
  assert.equal(await comments.locator('.comment-card').count(),1)
  await open('pilot.md')
  await button('Comments').click()
  await comments.getByText(whole,{exact:true}).waitFor()
  await comments.getByText(imported,{exact:true}).waitFor()
  assert.equal(await comments.locator('.comment-card').count(),3)
  assert.deepEqual((await comments.locator('.comment-reply-text').allTextContents()).map(text=>text.trim()),['Reviewed 1 document.',reply])
  await capture('07-threads')
})
