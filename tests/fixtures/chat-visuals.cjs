#!/usr/bin/env node
const assert=require('node:assert/strict')
const {spawnSync}=require('node:child_process')
const {existsSync,writeFileSync}=require('node:fs')
const {basename,dirname,join}=require('node:path')
const {createInterface}=require('node:readline')
const {setTimeout:delay}=require('node:timers/promises')

const provider=basename(process.argv[1])
const folder=dirname(process.argv[1])
const threadId=provider==='codex'?'a5588888-3333-4000-8000-000000000001':'a5588888-3333-4000-8000-000000000002'
const send=message=>console.log(JSON.stringify(message))
const key=field=>JSON.parse(process.argv.find(arg=>arg.startsWith('mcp_servers.workspace_artifacts.'+field+'=')).split(/=(.*)/s)[1])
const config=()=>provider==='codex'?{command:key('command'),args:key('args')}:
  JSON.parse(process.argv[process.argv.indexOf('--mcp-config')+1]).mcpServers.workspace_artifacts

const visual={
  title:'Benchmark timings',
  height:310,
  html:`<figure aria-label="Runtime by implementation"><figcaption>Median elapsed time · ms</figcaption>
  <div class="row"><span>Baseline</span><span class="bar baseline"></span><strong>84</strong></div>
  <div class="row"><span>Batched</span><span class="bar batched"></span><strong>53</strong></div>
  <div class="row"><span>Indexed</span><span class="bar indexed"></span><strong>29</strong></div>
  <details><summary>Measurement notes</summary><p>Median of 20 local runs after warm-up.</p></details></figure>`,
  css:`figure{margin:0;padding:4px;display:grid;gap:14px}
  figcaption{font-weight:650;font-size:16px;margin-bottom:4px}
  .row{display:grid;grid-template-columns:65px 1fr 28px;align-items:center;gap:10px}
  .bar{height:16px;border-radius:4px;background:var(--visual-accent);display:block}
  .batched{width:63%;opacity:.8}.indexed{width:35%;opacity:.55}
  strong{text-align:right;font-variant-numeric:tabular-nums}
  details{border-top:1px solid var(--visual-border);padding-top:10px;color:var(--visual-muted)}
  details p{margin:6px 0 0}
  @media(max-width:360px){figure{gap:11px}.row{gap:7px}}`,
}
const answer='The **indexed** implementation was fastest at 29 ms.\n\n```html\n<p>ordinary code sample</p>\n```'
let counter=0
function mcp(method,params={}) {
  const {command,args}=config()
  const id=++counter
  const child=spawnSync(command,args,{input:JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n',
    encoding:'utf8',maxBuffer:8*1024*1024,timeout:22000})
  assert.equal(child.status,0,child.stderr || String(child.error))
  const message=JSON.parse(child.stdout)
  assert.equal(message.id,id)
  return message.result
}

async function chart(events) {
  const names=mcp('tools/list').tools.map(tool=>tool.name)
  assert.ok(names.includes('preview_chat_visual') && names.includes('publish_chat_visual'))
  const previewArgs={visual,width:320}
  const invalid={...previewArgs,visual:{...visual,html:'<figure><figcaption>Draft</figure>'}}
  const rejected=mcp('tools/call',{name:'preview_chat_visual',arguments:invalid})
  assert.equal(rejected.isError,true)
  assert.match(rejected.content[0].text,/Unexpected closing tag/)
  events.tool('draft','preview_chat_visual',invalid,rejected)
  const preview=mcp('tools/call',{name:'preview_chat_visual',arguments:previewArgs})
  assert.equal(preview.isError,undefined,preview.content[0].text)
  assert.deepEqual(JSON.parse(preview.content[0].text),{title:visual.title,width:320,height:310,scheme:'light'})
  const png=Buffer.from(preview.content[1].data,'base64')
  assert.equal(preview.content[1].mimeType,'image/png')
  assert.equal(png.readUInt32BE(16),320)
  assert.equal(png.readUInt32BE(20),310)
  writeFileSync(join(folder,provider+'-preview.png'),png)
  events.tool('preview','preview_chat_visual',previewArgs,preview)

  const args={visual,operation_id:'benchmark-timings'}
  const first=mcp('tools/call',{name:'publish_chat_visual',arguments:args})
  assert.equal(first.isError,undefined,first.content[0].text)
  const retry=mcp('tools/call',{name:'publish_chat_visual',arguments:args})
  assert.deepEqual(retry,first)
  const receipt=JSON.parse(first.content[0].text)
  writeFileSync(join(folder,provider+'-receipt.json'),JSON.stringify(receipt))
  events.tool('publish','publish_chat_visual',args,first)
  events.tool('publish-retry','publish_chat_visual',args,retry)
  for (let i=0;!existsSync(join(folder,provider+'-finish')) && i<300;i++) await delay(100)
  events.text('answer',answer)
}

function codex(turnId) {
  const scope={threadId,turnId}
  const item=(method,item)=>send({method,params:{...scope,item}})
  return {
    tool(id,tool,args,result){
      const data={id,type:'mcpToolCall',server:'workspace_artifacts',tool,arguments:args}
      item('item/started',{...data,status:'inProgress'})
      const completed={...data,status:result.isError?'failed':'completed',result}
      item('item/completed',completed)
      item('item/completed',completed)
    },
    text(id,text){
      send({method:'item/agentMessage/delta',params:{...scope,itemId:id,delta:text.slice(0,12)}})
      item('item/completed',{id,type:'agentMessage',phase:'final_answer',text})
    },
    finish:error=>send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:error?'failed':'completed',error:error?{message:error.message}:undefined}}}),
  }
}

function claude() {
  const assistant=(id,content)=>send({type:'assistant',message:{id,content}})
  return {
    tool(id,name,input,result) {
      assistant('tool-'+id,[{type:'tool_use',id,name:'mcp__workspace_artifacts__'+name,input}])
      const completed={type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:result.content,is_error:!!result.isError}]}}
      send(completed)
      send(completed)
    },
    text:(id,text)=>assistant(id,[{type:'text',text}]),
    finish:error=>send({type:'result',is_error:!!error,result:error?.message}),
  }
}

async function respond(events,prompt) {
  try {
    if (prompt.includes('Continue after chart')) events.text('next','The follow-up is complete.')
    else {
      events.text('context',Array.from({length:18},(_,i)=>'Benchmark sample '+(i+1)).join('\n\n'))
      await chart(events)
    }
    events.finish()
  } catch(error) {
    events.text('fixture-failure',String(error.stack))
    events.finish(error)
  }
}

createInterface({input:process.stdin}).on('line',line=>{
  const message=JSON.parse(line)
  const {id,method,params}=message
  if (provider==='codex') {
    if (method==='initialize') send({id,result:{}})
    if (method==='skills/list') send({id,result:{data:[]}})
    if (method==='thread/start'||method==='thread/resume') send({id,result:{thread:{id:threadId}}})
    if (method==='turn/start') {
      const prompt=params.input.find(part=>part.type==='text')?.text || ''
      const turnId=prompt.includes('Continue after chart')?'follow-up':'benchmark'
      send({id,result:{turn:{id:turnId}}})
      void respond(codex(turnId),prompt)
    }
  } else {
    if (message.type==='control_request' && message.request.subtype==='initialize') {
      send({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{commands:[]}}})
    }
    if (message.type==='user') {
      send({type:'system',subtype:'init',session_id:threadId,model:'fixture-claude',permissionMode:'default',slash_commands:[]})
      void respond(claude(),JSON.stringify(message.message.content))
    }
  }
})
