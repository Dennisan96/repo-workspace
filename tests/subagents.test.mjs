import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {chromium} from 'playwright-core'
import {createServer} from 'vite'
import {chooseWorkspacePath} from './fixtures/workspace-picker.mjs'
import {setHarness} from './fixtures/agent-settings.mjs'

const exact=(scope,name)=>scope.getByRole('button',{name,exact:true})
const fixture=await readFile(new URL('./fixtures/subagents.cjs',import.meta.url), 'utf8')
const design=['# Retry policy design', ...Array.from({length:45},(_,i)=>
  '## Rollout checkpoint '+(i+1)+'\n\nReview the retry budget, queue age and delivery outcome before increasing the next batch.\n')]
  .join('\n\n')

for (const [provider,label] of [['codex','Codex'],['claude','Claude Code']]) {
  test(label+' keeps subagent attention and transcripts available during document review',{timeout:90_000}, async()=>{
    const dir=await mkdtemp(join(tmpdir(),'workspace-subagents-'))
    const repo=join(dir,'delivery'), tools=join(dir,'harness')
    const oldPath=process.env.PATH, oldData=process.env.REPO_WORKSPACE_WEB_DATA
    const shots=process.env.REPO_WORKSPACE_SUBAGENT_SCREENSHOTS
    let server,browser
    try {
      await mkdir(join(repo,'docs'),{recursive:true})
      await mkdir(tools)
      await writeFile(join(repo,'docs','design.md'),design)
      execFileSync('git',['init','--quiet',repo])
      await writeFile(join(tools,provider),fixture,{mode:0o700})
      process.env.PATH=tools+':'+oldPath
      process.env.REPO_WORKSPACE_WEB_DATA=join(dir,'data')
      server=await createServer({configFile:'vite.web.config.js',server:{port:0,strictPort:false,hmr:false},logLevel:'error'})
      await server.listen()
      browser=await chromium.launch({channel:'chrome'})
      const page=await browser.newPage({viewport:{width:1320,height:860}})
      page.setDefaultTimeout(25_000)
      await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
      await chooseWorkspacePath(page,repo)
      await setHarness(page,provider)
      await exact(page,'Repository documents').click()
      await page.getByRole('button',{name:/Retry policy design.*docs\/design\.md/}).click()
      await page.getByRole('heading',{name:'Retry policy design',exact:true}).waitFor()
      const prompt=page.getByRole('textbox',{name:'Message'})
      await prompt.fill('Run the architecture review with two subagents.')
      await exact(page,'Send message').click()

      const subagents=page.getByRole('button',{name:/^Subagents, /})
      await page.getByRole('button',{name:'Subagents, 2 total, 1 running',exact:true}).waitFor()
      assert.equal(await page.locator('#messages').getByText('Retry coverage matches the policy.').count(),0)
      await exact(page,'Show chat').waitFor()
      assert.equal(await page.locator('#messages').isVisible(),false)
      const document=page.getByRole('complementary',{name:'Session document'})
      const docScroll=document.locator('.scroll')
      await docScroll.evaluate(node=>{node.scrollTop=1150})
      const before=await docScroll.evaluate(node=>node.scrollTop)
      assert.equal(before,1150)
      if (shots) await page.screenshot({path:join(shots,provider+'-reading.png')})

      await subagents.click()
      const dialog=page.locator('.subagent-dialog')
      await dialog.getByRole('button',{name:/Marin.*Running/}).click()
      const liveTool=dialog.getByLabel((provider==='codex' ? 'Running read retry design' : 'Reading docs/design.md')+
        ', 1 tool call, 1 running',{exact:true})
      const verb=liveTool.locator('.tool-history-verb')
      await verb.waitFor()
      assert.equal(await verb.evaluate(node=>getComputedStyle(node).animationName),'tool-verb-highlight')
      if (shots) await page.screenshot({path:join(shots,provider+'-live-tool.png')})
      await writeFile(join(repo,'finish-scan'),'go')
      await dialog.getByLabel('1 tool call, Done',{exact:true}).waitFor()
      await exact(dialog,'Close subagents').click()

      await writeFile(join(repo,'request-input'),'go')
      await page.getByRole('button',{name:'Subagents, 2 total, 1 needs input',exact:true}).waitFor()
      assert.equal(await document.isVisible(),true)
      assert.equal(await page.locator('#messages').isVisible(),false)
      assert.equal(await docScroll.evaluate(node=>node.scrollTop),before)
      if (shots) await page.screenshot({path:join(shots,provider+'-attention.png')})

      await subagents.click()
      const metrics=dialog.getByRole('button',{name:provider==='codex'
        ? /Sable.*Done.*Task path.*check-metrics-contract/ : /Sable.*Done.*Check the metrics contract/})
      const reviewer=dialog.getByRole('button',{name:/Marin.*Needs input.*Check the retry policy/})
      await reviewer.waitFor()
      if (shots) await page.screenshot({path:join(shots,provider+'-list.png')})
      await metrics.click()
      await dialog.getByText('Queue age is sampled once per minute.',{exact:true}).waitFor()
      assert.equal(await dialog.getByText('Retry coverage matches the policy.').count(),0)
      const checkChildImage=async (scope,label)=>{
        const picture=exact(scope,'View '+label)
        await picture.press('Enter')
        const img=page.getByRole('dialog',{name:label,exact:true}).getByRole('img')
        await img.waitFor()
        assert.deepEqual(await img.evaluate(node=>[node.naturalWidth,node.naturalHeight]),[16,16])
        if (shots) await page.screenshot({path:join(shots,provider+'-child-image.png')})
        await page.keyboard.press('Escape')
        assert.ok(await picture.evaluate(button=>button===document.activeElement))
        assert.equal(await page.locator('#messages .chat-image-thumb').count(),0)
      }
      if (provider==='codex') await checkChildImage(dialog,'Generated image')
      await exact(dialog,'Subagents').click()
      assert.equal(await metrics.evaluate(node=>node===document.activeElement),true)
      await reviewer.click()
      await dialog.getByText('Retry coverage matches the policy.',{exact:true}).waitFor()
      assert.equal(await dialog.getByText('Queue age is sampled once per minute.').count(),0)
      assert.equal(await dialog.getByText('Unrelated child transcript.').count(),0)
      const toolHistory=dialog.locator('.tool-history-heading')
      await toolHistory.click()
      const calls=await dialog.locator('.tool-history-row').count()
      assert.equal(await toolHistory.locator('.tool-history-count').innerText(),calls+(calls===1?' tool call':' tool calls'))
      await dialog.locator('.tool-history-row-title').getByText(provider==='codex'?'Run command':'Read',{exact:true}).waitFor()
      if (provider==='claude') {
        const row=dialog.locator('.tool-history-row').filter({hasText:'Retry section found'})
        await row.locator('summary').click()
        assert.deepEqual((await row.locator('.tool-history-result > *').allTextContents()).map(text=>text.trim()),
          ['Retry section found','Image','End of retry excerpt'])
        await checkChildImage(row,'Image')
      }
      await dialog.getByText('Approve the retry profile?',{exact:true}).waitFor()
      const childReply=dialog.locator('.assistant p').getByText('Retry coverage matches the policy.',{exact:true})
      await childReply.evaluate(block=>{
        window.chatChildBlock=block
        const range=document.createRange()
        range.selectNodeContents(block)
        document.getSelection().removeAllRanges()
        document.getSelection().addRange(range)
      })
      if (shots) await page.screenshot({path:join(shots,provider+'-transcript.png')})
      await dialog.getByLabel('Use staged rollout').check()
      await exact(dialog,'Send answer').click()
      await dialog.getByText('The retry profile uses staged rollout.',{exact:true}).waitFor()
      assert.ok(await childReply.evaluate(block=>block===window.chatChildBlock))
      assert.ok(await dialog.locator('.tool-history').evaluate(group=>group.open))
      await dialog.locator('.existing-session-header .subagent-state').getByText('Done',{exact:true}).waitFor()
      assert.equal(await readFile(join(repo,'provider.log'),'utf8'),'Use staged rollout\n')
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      assert.equal(await subagents.evaluate(node=>node===document.activeElement),true)
      assert.equal(await docScroll.evaluate(node=>node.scrollTop),before)

      // Changing the viewport and opening/closing a completed child keeps the
      // expanded document in place on the compact layout too.
      await page.setViewportSize({width:390,height:844})
      await docScroll.evaluate(node=>{node.scrollTop=840})
      await subagents.click()
      await dialog.getByRole('button',{name:/Marin.*Done/}).click()
      if (shots) await page.screenshot({path:join(shots,provider+'-mobile.png')})
      await exact(dialog,'Close subagents').click()
      assert.equal(await docScroll.evaluate(node=>node.scrollTop),840)
      await page.setViewportSize({width:1320,height:860})

      await writeFile(join(repo,'finish-parent'),'go')
      await exact(page,'Show chat').click()
      await page.getByText('The parent review is complete.',{exact:true}).waitFor()
      await exact(page,'Send message').waitFor()
      assert.equal(await page.locator('#messages').getByText('Queue age is sampled once per minute.').count(),0)

      await page.reload()
      await page.getByRole('button',{name:'Subagents, 2 total',exact:true}).waitFor()
      await exact(page,'Show chat').click()
      await prompt.fill('Continue the parent conversation.')
      await exact(page,'Send message').click()
      await page.getByText('The parent chat resumed.',{exact:true}).waitFor()
      assert.equal(await readFile(join(repo,'provider.log'),'utf8'),'Use staged rollout\nresumed parent\n')
      await subagents.click()
      await dialog.getByRole('button',{name:/Marin.*Done/}).click()
      await dialog.getByText('Retry coverage matches the policy.',{exact:true}).waitFor()
      assert.equal(await dialog.getByText('Unattributed stale child text.').count(),0)
      await exact(dialog,'Close subagents').click()
      await exact(page,'Show sessions').click()
      await exact(page,'New agent session').click()
      assert.equal(await subagents.count(),0)
    } finally {
      await browser?.close()
      await server?.close()
      process.env.PATH=oldPath
      if (oldData===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
      else process.env.REPO_WORKSPACE_WEB_DATA=oldData
      await rm(dir,{force:true,recursive:true})
    }
  })
}
