#!/usr/bin/env node
const {createInterface}=require('node:readline')
const {appendFileSync,existsSync}=require('node:fs')
const {basename,join}=require('node:path')

const send=message=>console.log(JSON.stringify(message))
const audit=entry=>appendFileSync(join(__dirname,'settings-audit'),JSON.stringify(entry)+'\n')
const codexThread='70ee0edc-dcc9-4262-a1db-0698dbb0d727'
const claudeThread='b660dc5f-cc7b-4b59-b856-79c0aeb4b3df'
const args=process.argv.slice(2)
const flag=name=>args.includes(name) ? args[args.indexOf(name)+1] : undefined

function codex(message) {
  const {id,method,params}=message
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='configRequirements/read') send({id,result:{requirements:{allowedApprovalPolicies:['untrusted']}}})
  if (method==='model/list') {
    audit({provider:'codex',method,cursor:params.cursor})
    const data=params.cursor ? [{model:'codex-extra',displayName:'Extra Codex'}] : [
      {id:'catalog-card-id',model:'codex-selected',displayName:'Selected Codex'},
      {model:'codex-hidden',displayName:'Hidden Codex',hidden:true},
    ]
    send({id,result:{data,nextCursor:params.cursor ? null : 'more'}})
  }
  if (method==='thread/start' || method==='thread/resume') {
    const {model,approvalPolicy,threadId}=params
    audit({provider:'codex',method,model,approvalPolicy,threadId})
    send({id,result:{thread:{id:codexThread},model:model || 'codex-native',approvalPolicy:'untrusted'}})
  }
  if (method==='turn/start') {
    const prompt=params.input[0].text
    send({id,result:{turn:{id:'turn'}}})
    const paramsForTurn={threadId:codexThread,turnId:'turn'}
    send({method:'item/agentMessage/delta',params:{...paramsForTurn,itemId:'answer',delta:'Codex received the message.'}})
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
      {value:'fixture-alias',displayName:'Selected Claude',resolvedModel:'claude-resolved'},
      {value:'blocked',displayName:'Blocked Claude'},
    ]
    send({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{commands:[],models}}})
  }
  if (message.type==='user') {
    const model=flag('--model'),permission=flag('--permission-mode'),resume=flag('--resume')
    audit({provider:'claude',model,permission,resume})
    if (model==='blocked') {
      send({type:'result',subtype:'error_during_execution',is_error:true,errors:['Selected model is unavailable for this workspace.']})
      return
    }
    send({type:'system',subtype:'init',session_id:claudeThread,
      model:model ? 'claude-resolved' : 'claude-native',permissionMode:permission || 'default'})
    send({type:'result',subtype:'success',is_error:false,result:'Claude received the message.'})
  }
}

createInterface({input:process.stdin}).on('line',line=>{
  const receive=basename(process.argv[1])==='codex' ? codex : claude
  receive(JSON.parse(line))
})
