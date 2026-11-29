import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { invoiceBrief, scoreInvoiceDiagram } from './fixtures/invoice-diagram.mjs'

const enabled=process.env.RUN_LIVE_DIAGRAM_BENCHMARK==='1'

test('live Codex produces an invoice diagram that agrees with the brief',{skip:!enabled,timeout:900_000},async t=>{
  const runs=Number(process.env.DIAGRAM_BENCHMARK_RUNS ?? 3)
  assert.ok(Number.isInteger(runs) && runs>=1 && runs<=5,'DIAGRAM_BENCHMARK_RUNS must be between 1 and 5')
  const directory=await mkdtemp(join(tmpdir(),'workspace-invoice-benchmark-'))
  const data=join(directory,'data'), previous=process.env.REPO_WORKSPACE_WEB_DATA
  let browser, server
  try {
    await mkdir(data)
    process.env.REPO_WORKSPACE_WEB_DATA=data
    server=await createServer({configFile:'vite.web.config.js',server:{port:5192,strictPort:false},logLevel:'error'})
    await server.listen()
    const url='http://127.0.0.1:'+server.httpServer.address().port
    browser=await chromium.launch({channel:'chrome'})
    for (let run=1;run<=runs;run++) await t.test('generation '+run,{timeout:160_000},async()=>{
      const repo=join(directory,'run-'+run)
      await mkdir(repo)
      const page=await browser.newPage({viewport:{width:1320,height:920}})
      page.setDefaultTimeout(30_000)
      try {
        await page.goto(url)
        await page.getByRole('button',{name:'New agent session',exact:true}).click()
        await page.locator('#open').click()
        const existing=new Set(await readdir(data))
        await page.locator('#folder-path').fill(repo)
        await page.locator('#folder-path').press('Enter')
        await page.locator('#repo').getByText('run-'+run,{exact:true}).waitFor()
        await page.locator('#prompt').fill(invoiceBrief)
        await page.getByRole('button',{name:'Send message',exact:true}).click()
        await page.locator('.chat-item.user').waitFor()
        await page.locator('#stop').waitFor({state:'hidden',timeout:120_000})
        const figures=page.locator('#body .workspace-diagram')
        await figures.first().waitFor()
        assert.equal(await figures.count(),1,'Expected one staged interactive diagram')

        const databases=(await readdir(data)).filter(name=>!existing.has(name) && name.endsWith('.sqlite') && name!=='session-folders.sqlite')
        assert.equal(databases.length,1,'Expected one new artifact database for the benchmark session')
        const operation={id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'read_artifact',arguments:{}}}
        const read=spawnSync(resolve('src-tauri/target/debug/repo-workspace'),['--artifact-mcp',join(data,databases[0]),'codex'],
          {input:JSON.stringify(operation)+'\n',encoding:'utf8',timeout:15_000})
        assert.equal(read.status,0,read.stderr)
        const result=JSON.parse(read.stdout).result
        assert.ok(!result.isError,result.content[0].text)
        const artifact=JSON.parse(result.content[0].text)
        const draft=artifact.pending.find(item=>item.id===artifact.initial_proposal_id)
        const markdown=draft?.edits.find(edit=>edit.target==='body')?.value ?? artifact.fields.body
        const blocks=[...markdown.matchAll(/^```workspace-diagram[ \t]*\r?\n(.+)\r?\n```[ \t]*$/gm)]
        assert.equal(blocks.length,1,'Expected one structured graph in the document source')
        const facts=scoreInvoiceDiagram(JSON.parse(blocks[0][1]))
        for (const [fact,passed] of Object.entries(facts)) t.diagnostic(`${run}: ${passed?'PASS':'FAIL'} ${fact}`)
        assert.deepEqual(Object.entries(facts).filter(([,passed])=>!passed).map(([fact])=>fact),[])
      } finally {
        await page.close()
      }
    })
  } finally {
    await browser?.close()
    await server?.close()
    if (previous===undefined) delete process.env.REPO_WORKSPACE_WEB_DATA
    else process.env.REPO_WORKSPACE_WEB_DATA=previous
    await rm(directory,{recursive:true,force:true})
  }
})
