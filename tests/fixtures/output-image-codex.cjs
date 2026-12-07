const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {execFile}=require('node:child_process')
const {createHash}=require('node:crypto')
const {existsSync,writeFileSync}=require('node:fs')
const {setTimeout:delay}=require('node:timers/promises')
const {promisify}=require('node:util')

const exec=promisify(execFile)
const threadId='02100000-0000-4000-8000-000000000001'
const turnId='preview-turn'
const send=message=>console.log(JSON.stringify(message))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}

async function preview(id,label,requestId,includeCallId=true) {
  const params={name:'preview_diagram',arguments:{diagram:{
    id,title:label,nodes:[{id:'render',label}],edges:[],
  }}}
  if (includeCallId) params._meta={callId:'call-'+id}
  const child=exec(config('command'),config('args'),{maxBuffer:8*1024*1024})
  child.child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:requestId,method:'tools/call',params})+'\n')
  const response=JSON.parse((await child).stdout)
  assert.equal(response.id,requestId)
  assert.equal(response.result.isError,undefined,response.result.content[0].text)
  const report=JSON.parse(response.result.content[0].text)
  const png=response.result.content[1].data
  assert.equal(report.diagramId,id)
  assert.match(report._workspacePreviewReceipt,/^[a-f0-9]{32}$/)
  return {result:response.result, hash:createHash('sha256').update(Buffer.from(png,'base64')).digest('hex')}
}

function item(method,id,result) {
  send({method,params:{threadId,turnId,item:{
    id:'call-'+id,type:'mcpToolCall',server:'workspace_artifacts',tool:'preview_diagram',
    status:method==='item/completed'?'completed':'inProgress',result,
  }}})
}

async function run() {
  const ids=['large-preview','small-preview','receipt-only','missing-preview']
  ids.forEach(id=>item('item/started',id))
  // Deliberately use the other tool's call ID as the JSON-RPC ID.
  const [large,small,receipt]=await Promise.all([
    preview(ids[0],'Large diagram','call-small-preview'),
    preview(ids[1],'Second diagram','call-large-preview'),
    preview(ids[2],'Opaque receipt diagram',333,false),
  ])
  const serialized=JSON.stringify(large.result)
  assert.equal(large.result.content[1].data.length,6*1024*1024)
  assert.ok(serialized.length>1024*1024)
  const clipped={content:[{type:'text',text:serialized.slice(0,500000)+'...'+serialized.slice(-500000)}]}
  const retry=await preview(ids[0],'This retry must retain the original PNG',444)
  assert.equal(retry.hash,large.hash)
  await preview('abandoned','No completion will claim this',555)
  // Reverse the two verified call completions, and give the small call no result
  // or receipt in the notification. Exact identity is its only recovery path.
  item('item/completed',ids[1])
  item('item/completed',ids[0],clipped)
  item('item/completed',ids[0],small.result)
  item('item/completed',ids[2],{content:[receipt.result.content[0]]})
  item('item/completed',ids[3],{content:[{type:'text',text:JSON.stringify({diagramId:ids[3],image:{}})}]})
  item('item/completed',ids[3])
  writeFileSync(process.env.REPO_WORKSPACE_WEB_DATA+'/fixture-output.json',
    JSON.stringify({hashes:[large.hash,small.hash,receipt.hash],serializedSize:serialized.length}))
  const deadline=Date.now()+45_000
  while (!existsSync(process.env.REPO_WORKSPACE_WEB_DATA+'/finish-preview-turn')) {
    assert.ok(Date.now()<deadline,'The browser did not release the preview turn.')
    await delay(20)
  }
  send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'answer',delta:'Preview checks finished.'}})
  send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
}

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/start') send({id,result:{thread:{id:threadId}}})
  if (method==='turn/start') {
    send({id,result:{turn:{id:turnId}}})
    run().catch(error=>{
      send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'error',delta:error.message}})
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'failed',error:{message:error.message}}}})
    })
  }
})
