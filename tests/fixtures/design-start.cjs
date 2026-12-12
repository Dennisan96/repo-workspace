#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const {randomUUID}=require('node:crypto')
const {existsSync}=require('node:fs')
const {join}=require('node:path')
const send=value=>console.log(JSON.stringify(value))
let threadId=randomUUID()
function create(title,markdown) {
  const config=key=>{
    const prefix='mcp_servers.workspace_artifacts.'+key+'='
    return JSON.parse(process.argv.find(value=>value.startsWith(prefix)).slice(prefix.length))
  }
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'create_document',arguments:{title,markdown,operation_id:randomUUID()}}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const result=JSON.parse(child.stdout).result
  assert.ok(!result.isError,result.content[0].text)
  return JSON.parse(result.content[0].text)
}
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list' || method==='model/list') send({id,result:{data:[]}})
  if (method==='config/read') send({id,result:{config:{}}})
  if (method==='thread/resume') threadId=params.threadId
  if (method==='thread/start' || method==='thread/resume') send({id,result:{thread:{id:threadId}}})
  if (method!=='turn/start') return
  const turnId=randomUUID(), prompt=params.input[0].text
  send({id,result:{turn:{id:turnId}}})
  let delta='Return a job ID so the import can outlive the HTTP request.'
  if (prompt==='What about storage?') delta='Keep results for one day.'
  if (prompt.startsWith('Draft a new design')) {
    create('Upload design','## Approach\n\nUpload the CSV in chunks.')
    delta='Created the upload design.'
  }
  if (prompt.includes('decision record')) {
    if (!existsSync(join(__dirname,'retry'))) {
      const error={message:'Fixture generation failed.'}
      send({method:'turn/completed',params:{threadId,turnId,turn:{id:turnId,status:'failed',error}}})
      return
    }
    const body='## Decision\n\nReturn a job ID.\n\n## Rejected alternative\n\nStreaming risks a timeout.\n\n## Open question\n\nWhen should jobs expire?'
    const receipt=create('Import decision',body)
    assert.deepEqual(create('Import decision',body),receipt)
    delta='Saved the decision record.'
  }
  send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'answer',delta}})
  send({method:'turn/completed',params:{threadId,turnId,turn:{id:turnId,status:'completed'}}})
})
