#!/usr/bin/env node
const {createInterface}=require('node:readline')
const {appendFileSync,existsSync}=require('node:fs')
const {basename,join}=require('node:path')

const send=message=>console.log(JSON.stringify(message))
const audit=(entry,privateRun=false)=>appendFileSync(join(__dirname,privateRun ? 'title-audit' : 'settings-audit'),JSON.stringify(entry)+'\n')
const codexThread='70ee0edc-dcc9-4262-a1db-0698dbb0d727'
const claudeThread='b660dc5f-cc7b-4b59-b856-79c0aeb4b3df'
const args=process.argv.slice(2)
const flag=name=>args.includes(name) ? args[args.indexOf(name)+1] : undefined

let privateCodex=false,activeModel
const rejectDefault=existsSync(join(__dirname,'reject-default'))

function codex(message) {
  const {id,method,params}=message
  if (method==='initialize') send({id,result:{}})
  if (method==='config/read') {
    const model=basename(params.cwd)==='unresolved' ? null : 'codex-native'
    send({id,result:{config:{model,mcp_servers:{fixture:{enabled:true}}}}})
  }
  if (method==='skills/list') {
    const cwd=params.cwds[0]
    const skills=rejectDefault ? [{name:'batch-check',path:join(cwd,'check/SKILL.md'),enabled:true}] : []
    send({id,result:{data:[{cwd,skills}]}})
  }
  if (method==='configRequirements/read') send({id,result:{requirements:{allowedApprovalPolicies:['untrusted']}}})
  if (method==='model/list') {
    audit({provider:'codex',method,cursor:params.cursor})
    const data=params.cursor ? [{model:'codex-extra',displayName:'Extra Codex'}] : [
      {id:'catalog-card-id',model:'codex-selected',displayName:'Selected Codex',isDefault:true,
        description:'Fixture model',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}],
        defaultReasoningEffort:'low'},
      {model:'codex-mini',displayName:'Mini Codex'},
      {model:' Auto ',displayName:'Automatic Codex'},
      {model:'default',displayName:'Default Codex'},
      {model:'codex-hidden',displayName:'Hidden Codex',hidden:true},
    ]
    send({id,result:{data,nextCursor:params.cursor ? null : 'more'}})
  }
  if (method==='thread/start' || method==='thread/resume') {
    const {model,approvalPolicy,threadId}=params
    privateCodex=params.ephemeral===true
    activeModel=model || 'codex-native'
    audit({provider:'codex',method,model,approvalPolicy,threadId,
      ...(privateCodex ? {ephemeral:params.ephemeral,mcp:params.config.mcp_servers} : {})},privateCodex)
    send({id,result:{thread:{id:codexThread},model:activeModel,approvalPolicy:approvalPolicy || 'untrusted',
      ...(privateCodex ? {sandbox:{type:'readOnly',networkAccess:false}} : {})}})
  }
  if (method==='turn/start') {
    const prompt=params.input[0].text
    if (rejectDefault && !privateCodex) {
      audit({method,input:params.input,effort:params.effort,model:activeModel})
      if (prompt==='Lose the acknowledgement') process.exit(0)
    } else if (privateCodex || params.effort!==undefined) audit({provider:'codex',method,effort:params.effort,prompt},privateCodex)
    const error={message:"The 'codex-native' model is not supported when using Codex with a ChatGPT account."}
    if (rejectDefault && prompt==='Reject before acceptance' && activeModel==='codex-native') {
      send({id,error})
      return
    }
    send({id,result:{turn:{id:'turn'}}})
    const paramsForTurn={threadId:codexThread,turnId:'turn'}
    if (rejectDefault && !privateCodex && activeModel==='codex-native') {
      send({method:'error',params:{...paramsForTurn,error,willRetry:false}})
      send({method:'turn/completed',params:{...paramsForTurn,turn:{id:'turn',status:'failed',error}}})
      return
    }
    send({method:'item/agentMessage/delta',params:{...paramsForTurn,itemId:'answer',delta:privateCodex ? '• “Plan the delivery service!”' : 'Codex received the message.'}})
    const finish=()=>send({method:'turn/completed',params:{...paramsForTurn,turn:{id:'turn',status:'completed'}}})
    if (prompt!=='Fresh Codex message') {finish();return}
    const gate=setInterval(()=>{
      if (!existsSync(join(__dirname,'release-codex'))) return
      clearInterval(gate)
      send({method:'model/rerouted',params:{...paramsForTurn,fromModel:'codex-native',toModel:'codex-rerouted'}})
      finish()
    },25)
  }
}

function claude(message) {
  if (message.type==='control_request' && message.request.subtype==='initialize') {
    const models=[
      {value:'default',displayName:'Default'},
      {value:' Auto ',displayName:'Automatic Claude',resolvedModel:'claude-native'},
      {value:'fixture-alias',displayName:'Selected Claude',resolvedModel:'claude-resolved',
        description:'Fixture Claude model',supportsEffort:true,supportedEffortLevels:['low','high'],defaultEffort:'high'},
      {value:'blocked',displayName:'Blocked Claude'},
      {value:'haiku',displayName:'Haiku',supportedEffortLevels:[]},
    ]
    send({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{commands:[],models}}})
  }
  if (message.type==='user') {
    const model=flag('--model'),permission=flag('--permission-mode'),resume=flag('--resume'),effort=flag('--effort')
    const privateRun=args.includes('--no-session-persistence')
    audit({provider:'claude',model,permission,resume,effort,
      ...(privateRun ? {prompt:message.message.content,tools:flag('--tools'),hooks:flag('--settings')} : {})},privateRun)
    if (model==='blocked' || (model==='haiku' && existsSync(join(__dirname,'haiku-unavailable')))) {
      send({type:'result',subtype:'error_during_execution',is_error:true,errors:['Selected model is unavailable for this workspace.']})
      return
    }
    send({type:'system',subtype:'init',session_id:claudeThread,
      model:model ? 'claude-resolved' : 'claude-native',permissionMode:permission || 'default',effort})
    send({type:'result',subtype:'success',is_error:false,result:privateRun ? '  - `Plan the delivery service.`  ' : 'Claude received the message.'})
  }
}

createInterface({input:process.stdin}).on('line',line=>{
  const receive=basename(process.argv[1])==='codex' ? codex : claude
  receive(JSON.parse(line))
})
