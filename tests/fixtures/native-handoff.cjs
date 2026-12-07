#!/usr/bin/env node
const assert=require('node:assert/strict')
const {spawnSync}=require('node:child_process')
const {randomUUID}=require('node:crypto')
const {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync}=require('node:fs')
const {basename,join}=require('node:path')
const {createInterface}=require('node:readline')

const provider=basename(process.argv[1]), args=process.argv.slice(2)
const thread=provider==='codex' ? '286e118b-09f5-4f43-8a42-9b414068a690' : '74582da0-09a4-4dd9-9bcb-a388c6d4db04'
const cwd=process.cwd()
const flag=name=>args[args.indexOf(name)+1]
const marker=name=>join(__dirname,provider+'-'+name)
const audit=entry=>appendFileSync(marker('audit'),JSON.stringify(entry)+'\n')
const send=entry=>console.log(JSON.stringify(entry))
const readLines=path=>existsSync(path) ? readFileSync(path,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
const transcript=provider==='codex' ? marker('transcript') :
  join(process.env.CLAUDE_CONFIG_DIR,'projects',cwd.replace(/[^A-Za-z0-9]/g,'-'),thread+'.jsonl')

const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQdSgAAAEzAMbZkzyyAAAAAElFTkSuQmCC'
const childThread='335dfbf9-46c7-4ec1-840e-b9dc5f87a30d'
function persist(question,reply,picture=false) {
  const previous=readLines(transcript)
  if(provider==='codex') {
    appendFileSync(transcript,JSON.stringify({id:randomUUID(),items:[
      {type:'userMessage',id:randomUUID(),content:[{type:'text',text:question}]},
      {type:'agentMessage',id:randomUUID(),text:reply},
      ...(picture ? [{type:'imageGeneration',id:randomUUID(),status:'completed',result:image}] : []),
    ]})+'\n')
  } else {
    mkdirSync(join(transcript,'..'),{recursive:true})
    const user={uuid:randomUUID(),parentUuid:previous.at(-1)?.uuid || null,type:'user',
      sessionId:thread,cwd,message:{content:question}}
    const assistant={uuid:randomUUID(),parentUuid:user.uuid,type:'assistant',
      sessionId:thread,cwd,message:{content:[{type:'text',text:reply},...(picture ? [
        {type:'image',source:{type:'base64',media_type:'image/png',data:image},annotations:{title:'Terminal picture'}},
      ] : [])]}}
    appendFileSync(transcript,[user,assistant].map(JSON.stringify).join('\n')+'\n')
  }
}

const terminal=provider==='codex' ? args[0]==='resume' : args.length===2 && args[0]==='--resume'
if(terminal) {
  assert.deepEqual(args,provider==='codex' ? ['resume','--no-daemon','--',thread] : ['--resume',thread])
  const doc=readFileSync(join(cwd,"docs/Owner's "+provider+".md"),'utf8')
  assert.match(doc,/\\?Retry from the delivery queue/)
  audit({mode:'terminal',args,cwd})
  persist('Read the committed design from its repository path.','Read the repository design in '+provider+' terminal.',true)
  writeFileSync(marker('terminal'),'ready')
  const interval=setInterval(()=>{
    if(existsSync(marker('exit'))) clearInterval(interval)
  },25)
} else {
  function propose() {
    const config=provider==='codex' ? {
      command:JSON.parse(args.find(arg=>arg.startsWith('mcp_servers.workspace_artifacts.command=')).split('=',2)[1]),
      args:JSON.parse(args.find(arg=>arg.startsWith('mcp_servers.workspace_artifacts.args=')).split('=',2)[1]),
    } : JSON.parse(flag('--mcp-config')).mcpServers.workspace_artifacts
    const request={id:1,method:'tools/call',params:{name:'create_document',arguments:{
      operation_id:'handoff-design',title:'Delivery design',markdown:'Retry from the delivery queue.',
    }}}
    const child=spawnSync(config.command,config.args,{input:JSON.stringify(request)+'\n',encoding:'utf8'})
    assert.equal(child.status,0,child.stderr)
    assert.equal(Boolean(JSON.parse(child.stdout).result.isError),false,child.stdout)
  }

  function answer(question) {
    const initial=question==='Create a delivery design.'
    if(initial) propose()
    const reply=initial ? 'Proposed the delivery design.' : 'Resumed the workspace conversation.'
    persist(question,reply)
    return {initial,reply}
  }

  function codex({id,method,params,result}) {
    if(method==='initialize') send({id,result:{}})
    if(method==='skills/list') send({id,result:{data:[]}})
    if(method==='thread/list') {
      send({id,result:{data:existsSync(transcript) ? [{id:thread,cwd,name:'Native Codex history',status:{type:'idle'},source:'cli'}] : []}})
    }
    if(method==='thread/read' && params.threadId===childThread) {
      send({id,result:{thread:{id:childThread,cwd,parentThreadId:thread,agentNickname:'Delivery child',status:{type:'idle'}}}})
      return
    }
    if(method==='thread/read') {
      assert.equal(params.threadId,thread)
      if(!existsSync(transcript) || existsSync(marker('missing'))) {
        send({id,error:{code:-32001,message:'Saved thread does not exist.'}})
        return
      }
      const status={type:existsSync(marker('provider-active')) ? 'active' : 'idle'}
      send({id,result:{thread:{id:thread,name:'Native Codex history',cwd:existsSync(marker('wrong-folder')) ? __dirname : cwd,status}}})
    }
    if(method==='thread/turns/list' && params.threadId===childThread) {
      send({id,result:{data:readLines(marker('child-transcript')).reverse(),nextCursor:null}})
      return
    }
    if(method==='thread/turns/list') {
      assert.equal(params.threadId,thread)
      const turns=readLines(transcript).reverse()
      const start=Number(params.cursor || 0), limit=1
      send({id,result:{data:turns.slice(start,start+limit),nextCursor:start+limit<turns.length ? String(start+limit) : null}})
    }
    if(method==='thread/start' || method==='thread/resume') {
      if(method==='thread/resume') assert.equal(params.threadId,thread)
      const probe=method==='thread/resume' && !params.developerInstructions
      if (probe && existsSync(marker('active-writer'))) {
        send({id,error:{code:-32600,message:'The thread already has an active writer'}})
        return
      }
      if (!probe) audit({mode:'workspace',resume:params.threadId || null,cwd})
      send({id,result:{thread:{id:thread}}})
    }
    if(method==='turn/start') {
      const {initial,reply}=answer(params.input[0].text)
      send({id,result:{turn:{id:'turn'}}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,turnId:'turn',itemId:'reply',delta:reply}})
      if(initial) send({id:751,method:'item/commandExecution/requestApproval',params:{
        threadId:thread,turnId:'turn',itemId:'check',command:'check delivery fixture',availableDecisions:['accept','decline'],
      }})
      else send({method:'turn/completed',params:{threadId:thread,turn:{id:'turn',status:'completed'}}})
    }
    if(id===751 && result) {
      assert.equal(result.decision,'decline')
      audit({mode:'approval',decision:result.decision})
      send({method:'turn/completed',params:{threadId:thread,turn:{id:'turn',status:'completed'}}})
    }
    if(method==='model/list') send({id,result:{data:[]}})
  }

  function claude(message) {
    if(message.type==='control_request' && message.request.subtype==='initialize') {
      send({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{commands:[]}}})
    }
    if(message.type==='user') {
      const resume=args.includes('--resume') ? flag('--resume') : null
      if(resume) assert.equal(resume,thread)
      audit({mode:'workspace',resume,cwd})
      const {reply}=answer(message.message.content)
      send({type:'system',subtype:'init',session_id:thread,model:'fixture-claude',permissionMode:'default'})
      send({type:'result',subtype:'success',is_error:false,result:reply})
    }
  }
  createInterface({input:process.stdin}).on('line',line=>{
    const receive=provider==='codex' ? codex : claude
    receive(JSON.parse(line))
  })
}
