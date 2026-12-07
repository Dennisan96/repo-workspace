const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {execFile}=require('node:child_process')
const {createHash}=require('node:crypto')
const {existsSync,mkdirSync,writeFileSync}=require('node:fs')
const {setTimeout:delay}=require('node:timers/promises')
const {join}=require('node:path')
const {promisify}=require('node:util')

const exec=promisify(execFile)
const threadId='02100000-0000-4000-8000-000000000001'
const turnId='preview-turn'
const childId='02100000-0000-4000-8000-000000000002'
const childTurn='child-preview-turn'
const send=message=>console.log(JSON.stringify(message))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}

async function preview(id,label,requestId,includeCallId=true,scope) {
  const params={name:'preview_diagram',arguments:{diagram:{
    id,title:label,nodes:[{id:'render',label}],edges:[],
  }}}
  if (includeCallId) params._meta={callId:'call-'+id}
  if (scope) params._meta['x-codex-turn-metadata']={thread_id:scope.threadId,turn_id:scope.turnId}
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

function item(method,id,result,scope={threadId,turnId}) {
  send({method,params:{...scope,item:{
    id:'call-'+id,type:'mcpToolCall',server:'workspace_artifacts',tool:'preview_diagram',
    status:method==='item/completed'?'completed':'inProgress',result,
  }}})
}

function completed(item,scope={threadId,turnId}) {
  send({method:'item/completed',params:{...scope,item}})
}
function finish(scope={threadId,turnId}) {
  send({method:'turn/completed',params:{threadId:scope.threadId,turn:{id:scope.turnId,status:'completed',items:[]}}})
}
let recoveryPng
const withheldResult={type:'mcpToolCall',id:'withheld-image',server:'fixture',tool:'Recovery',status:'completed'}

async function run() {
  const ids=['large-preview','small-preview','receipt-only','missing-preview']
  ids.forEach(id=>item('item/started',id))
  // Deliberately use the other tool's call ID as the JSON-RPC ID.
  const child={threadId:childId,turnId:childTurn}
  send({method:'thread/started',params:{thread:{id:childId,parentThreadId:threadId,agentNickname:'Image worker'}}})
  const [large,small,receipt,childPreview]=await Promise.all([
    preview(ids[0],'Large diagram','call-small-preview'),
    preview(ids[1],'Second diagram','call-large-preview',true,{threadId,turnId}),
    preview(ids[2],'Opaque receipt diagram',333,false),
    preview(ids[1],'Child preview content',666,true,child),
  ])
  const serialized=JSON.stringify(large.result)
  assert.equal(large.result.content[1].data.length,6*1024*1024)
  assert.ok(serialized.length>1024*1024)
  const clip=text=>({content:[{type:'text',text:text.slice(0,500000)+'…'+(text.length-1000000)+' chars truncated…'+text.slice(-500000)}]})
  const clipped=clip(serialized)
  const external=clip(JSON.stringify({content:[
    {type:'text',text:'Before external image'},large.result.content[1],{type:'text',text:'After external image'},
  ]}))
  const retry=await preview(ids[0],'This retry must retain the original PNG',444)
  assert.equal(retry.hash,large.hash)
  await preview('abandoned','No completion will claim this',555)
  // Reverse the two verified call completions, and give the small call no result
  // or receipt in the notification. Exact identity is its only recovery path.
  item('item/completed',ids[1],undefined,child)
  item('item/completed',ids[1])
  item('item/completed',ids[0],clipped)
  item('item/completed',ids[0],small.result)
  item('item/completed',ids[2],{content:[receipt.result.content[0]]})
  item('item/completed',ids[3],{content:[{type:'text',text:JSON.stringify({diagramId:ids[3],image:{}})}]})
  item('item/completed',ids[3])
  recoveryPng=small.result.content[1].data
  const viewPath=join(process.cwd(),'viewed.png')
  writeFileSync(viewPath,Buffer.from(recoveryPng,'base64'))
  completed({type:'imageView',id:'viewed-image',path:viewPath})
  completed({type:'imageView',id:'unbound-view',path:'/tmp/unbound-image.png'})
  completed({type:'dynamicToolCall',id:'dynamic-image',tool:'Chart',status:'failed',success:false,contentItems:[
    {type:'inputText',text:'Before dynamic'}, {type:'inputImage',imageUrl:'data:image/png;base64,'+recoveryPng},
    {type:'inputText',text:'After dynamic'},
  ]})
  completed({type:'functionCallOutput',id:'function-image',name:'Chart',output:[
    {type:'input_text',text:'Before function'}, {type:'input_image',image_url:'data:image/png;base64,'+recoveryPng},
    {type:'input_text',text:'After function'},
  ]})
  completed({type:'mcpToolCall',id:'external-image',server:'fixture',tool:'External',status:'completed',result:external})
  completed({...withheldResult,result:{content:[{type:'text',text:'[redacted]'}]}})
  completed({type:'imageGeneration',id:'child-image',status:'completed',result:childPreview.result.content[1].data},child)
  finish(child)

  const saveDir=join(process.cwd(),'generated_images',threadId)
  const savedPath=join(saveDir,'late-image.png')
  mkdirSync(saveDir,{recursive:true})
  writeFileSync(savedPath,Buffer.from(recoveryPng,'base64'))
  const otherThreadDir=join(process.cwd(),'generated_images',childId)
  mkdirSync(otherThreadDir,{recursive:true})
  const foreignPath=join(otherThreadDir,'foreign-image.png')
  writeFileSync(foreignPath,Buffer.from(recoveryPng,'base64'))

  completed({type:'imageGeneration',id:'foreign-image',status:'completed',savedPath:foreignPath})
  send({method:'item/started',params:{threadId,turnId,item:{type:'imageGeneration',id:'late-image',status:'in_progress'}}})
  completed({type:'agentMessage',id:'answer',phase:'final_answer',text:'Preview checks finished.\n\n![Generated preview]('+savedPath+')'})
  writeFileSync(process.env.REPO_WORKSPACE_WEB_DATA+'/fixture-output.json',
    JSON.stringify({hashes:[large.hash,small.hash,receipt.hash,childPreview.hash],serializedSize:serialized.length,savedPath}))
  const deadline=Date.now()+45_000
  while (!existsSync(process.env.REPO_WORKSPACE_WEB_DATA+'/finish-preview-turn')) {
    assert.ok(Date.now()<deadline,'The browser did not release the preview turn.')
    await delay(20)
  }
  finish()
  // The workspace must keep the process alive after the terminal notification.
  setTimeout(()=>{
    const image={type:'imageGeneration',id:'late-image',status:'completed',fileId:'opaque-output',savedPath}
    completed(image)
    completed(image)
  },220)
}

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/start'||method==='thread/resume') send({id,result:{thread:{id:params.threadId||threadId}}})
  if (method==='thread/items/list' && params.turnId===turnId) {
    assert.equal(params.threadId,threadId)
    send({id,result:{data:[{turnId,item:{...withheldResult,result:{content:[
      {type:'text',text:'Hydrated result'}, {type:'image',mimeType:'image/png',data:recoveryPng},
    ],structuredContent:{label:'Also supplied'}}}}]}})
  }
  if (method==='turn/start') {
    const prompt=params.input.find(part=>part.type==='text')?.text
    if (prompt==='Unresolvable reference') {
      const scope={threadId,turnId:'reference-turn'}
      send({id,result:{turn:{id:scope.turnId}}})
      completed({type:'imageGeneration',id:'absent-image',status:'completed',fileId:'/tmp/not-a-file-location.png'},scope)
      // Leave the history read unanswered to exercise the hard deadline.
      finish(scope)
      return
    }
    if (prompt==='Continue after image') {
      const scope={threadId,turnId:'following-turn'}
      send({id,result:{turn:{id:scope.turnId}}})
      completed({type:'agentMessage',id:'following-answer',phase:'final_answer',text:'Next turn completed.'},scope)
      finish(scope)
      return
    }
    send({id,result:{turn:{id:turnId}}})
    run().catch(error=>{
      send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'error',delta:error.message}})
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'failed',error:{message:error.message}}}})
    })
  }
})
