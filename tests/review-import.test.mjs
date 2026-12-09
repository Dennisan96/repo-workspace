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
