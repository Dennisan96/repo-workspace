#!/usr/bin/env node
const {appendFileSync,existsSync}=require('node:fs')
const {createInterface}=require('node:readline')
const {basename}=require('node:path')

const send=event=>console.log(JSON.stringify(event))
const audit=entry=>appendFileSync('provider.log',entry+'\n')
const when=(file,next)=>{
  const timer=setInterval(()=>{
    if (!existsSync(file)) return
    clearInterval(timer)
    next()
  },35)
}
const children=[
  {id:'reviewer-alpha',tool:'tool-review',name:'Marin',task:'Check the retry policy against the design.',reply:'Retry coverage matches the policy.'},
  {id:'reviewer-beta',tool:'tool-metrics',name:'Sable',task:'Check the metrics contract.',reply:'Queue age is sampled once per minute.'},
]
const [reviewer,metrics]=children
const png='iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGOQqzjxnxLMMGrAqAGjBgwXAwC6dV0fK4JiqwAAAABJRU5ErkJggg=='

function codex() {
  const parent='parent-thread', turn='parent-turn'
  const event=(method,threadId,params)=>send({method,params:{threadId,...params}})
  const item=(threadId,turnId,value)=>event('item/completed',threadId,{turnId,item:value})
  const status=(child,type,activeFlags=[])=>event('thread/status/changed',child.id,{status:{type,activeFlags}})
  const childDone=child=>event('turn/completed',child.id,{turn:{id:'turn-'+child.id,status:'completed',items:[]}})
  let asked=false
  return message=>{
    const {id,method,params,result}=message
    if (method==='initialize') send({id,result:{}})
    if (method==='skills/list') send({id,result:{data:[]}})
    if (method==='thread/start' || (method==='thread/resume' && params.threadId===parent)) {
      send({id,result:{thread:{id:parent}}})
      if (method==='thread/resume') audit('resumed parent')
    }
    if (method==='thread/resume' && params.threadId!==parent) {
      const child=children.find(child=>child.id===params.threadId)
      if (!child) throw Error('Requested an unrelated thread')
      if (child===metrics) {
        // Older or unavailable child history must not fail the parent.
        send({id,error:{code:-32602,message:'Child history unavailable'}})
      } else {
        send({id,result:{thread:{id:child.id,parentThreadId:parent,agentNickname:child.name}}})
      }
    }
    if (method==='turn/start') {
      if (params.input[0].text==='Continue the parent conversation.') {
        send({id,result:{turn:{id:'next'}}})
        event('item/agentMessage/delta',reviewer.id,{turnId:'turn-'+reviewer.id,itemId:'reuse',delta:'Unattributed stale child text.'})
        item(parent,'next',{type:'agentMessage',id:'resumed',text:'The parent chat resumed.'})
        event('turn/completed',parent,{turn:{id:'next',status:'completed'}})
        return
      }
      send({id,result:{turn:{id:turn}}})
      for (const child of children) {
        if (child===metrics) {
          item(parent,turn,{type:'subAgentActivity',id:'call-metrics',kind:'started',
            agentThreadId:child.id,agentPath:'/root/check-metrics-contract'})
        } else {
          item(parent,turn,{type:'collabAgentToolCall',id:'spawn-'+child.id,tool:'spawnAgent',status:'completed',
            senderThreadId:parent,receiverThreadIds:[child.id],prompt:child.task,agentsStates:{[child.id]:{status:'running'}}})
        }
        send({method:'thread/started',params:{thread:{id:child.id,parentThreadId:parent,agentNickname:child.name,status:{type:'active',activeFlags:[]}}}})
        event('turn/started',child.id,{turn:{id:'turn-'+child.id,status:'inProgress',items:[]}})
        item(child.id,'turn-'+child.id,{type:'agentMessage',id:'response',text:child.reply})
      }
      const scan={type:'commandExecution',id:'scan',command:'read retry design'}
      event('item/started',reviewer.id,{turnId:'turn-'+reviewer.id,item:{...scan,status:'inProgress'}})
      when('finish-scan',()=>item(reviewer.id,'turn-'+reviewer.id,
        {...scan,status:'completed',aggregatedOutput:'Retry section found'}))
      item(metrics.id,'turn-'+metrics.id,{type:'imageGeneration',id:'metrics-chart',status:'completed',result:png})
      childDone(metrics)
      event('turn/completed','unrelated-thread',{turn:{id:'turn-'+reviewer.id,status:'failed'}})
      when('request-input',()=>{
        asked=true
        status(reviewer,'active',['waitingOnUserInput'])
        send({id:501,method:'item/tool/requestUserInput',params:{threadId:reviewer.id,turnId:'turn-'+reviewer.id,itemId:'question',
          questions:[{id:'level',header:'Release',question:'Approve the retry profile?',options:[{label:'Use staged rollout',description:''}]}]}})
      })
    }
    if (id===501 && !method && asked) {
      audit(result.answers.level.answers[0])
      status(reviewer,'active')
      item(reviewer.id,'turn-'+reviewer.id,{type:'agentMessage',id:'after',text:'The retry profile uses staged rollout.'})
      childDone(reviewer)
      when('finish-parent',()=>{
        item(parent,turn,{type:'agentMessage',id:'parent-final',text:'The parent review is complete.'})
        event('turn/completed',parent,{turn:{id:turn,status:'completed'}})
      })
    }
  }
}

function claude() {
  const session_id='456789ab-cdef-4012-8945-6789abcdef01'
  const event=frame=>send({session_id,...frame})
  const assistant=(parent_tool_use_id,id,content)=>event({type:'assistant',parent_tool_use_id,message:{id,model:'fixture-claude',content}})
  const reply=(child,text,id)=>assistant(child.tool,id,[{type:'text',text}])
  const done=child=>event({type:'system',subtype:'task_updated',task_id:child.id,patch:{status:'completed'}})
  const finish=()=>event({type:'result',subtype:'success',is_error:false})
  return message=>{
    if (message.type==='user') {
      event({type:'system',subtype:'init',model:'fixture-claude',permissionMode:'default'})
      if (message.message.content==='Continue the parent conversation.') {
        if (process.argv[process.argv.indexOf('--resume')+1]!==session_id) throw Error('Incorrect parent resumed')
        audit('resumed parent')
        reply(reviewer,'Unattributed stale child text.','stale')
        reply({tool:null},'The parent chat resumed.','resumed')
        finish()
        return
      }
      assistant(null,'spawn',children.map(child=>({type:'tool_use',id:child.tool,name:'Agent',
        input:{name:child.name,description:child.task,prompt:child.task,subagent_type:'general-purpose'}})))
      for (const child of children) {
        event({type:'system',subtype:'task_started',task_id:child.id,tool_use_id:child.tool,
          description:child.task,subagent_type:'general-purpose',task_type:'local_agent'})
        reply(child,child.reply,'response')
      }
      assistant(reviewer.tool,'read',[{type:'tool_use',id:'scan',name:'Read',input:{file_path:'docs/design.md'}}])
      when('finish-scan',()=>event({type:'user',parent_tool_use_id:reviewer.tool,message:{content:[{type:'tool_result',tool_use_id:'scan',content:[
        {type:'text',text:'Retry section found'},
        {type:'image',source:{type:'base64',media_type:'image/png',data:png}},
        {type:'text',text:'End of retry excerpt'},
      ]}]}}))
      done(metrics)
      event({type:'system',subtype:'task_updated',task_id:metrics.id,patch:{status:'running'}})
      event({type:'assistant',session_id:'4f301230-f302-4eed-a038-cd951740ed93',parent_tool_use_id:reviewer.tool,
        message:{id:'unrelated',content:[{type:'text',text:'Unrelated child transcript.'}]}})
      when('request-input',()=>send({type:'control_request',request_id:'ask-reviewer',request:{
        subtype:'can_use_tool',tool_name:'AskUserQuestion',tool_use_id:'question',agent_id:reviewer.id,
        input:{questions:[{header:'Release',question:'Approve the retry profile?',options:[{label:'Use staged rollout',description:''}]}]},
      }}))
    }
    if (message.type==='control_response' && message.response.request_id==='ask-reviewer') {
      audit(message.response.response.updatedInput.answers['Approve the retry profile?'])
      reply(reviewer,'The retry profile uses staged rollout.','after')
      done(reviewer)
      when('finish-parent',()=>{
        reply({tool:null},'The parent review is complete.','parent-final')
        finish()
      })
    }
  }
}

const handle=basename(process.argv[1])==='codex' ? codex() : claude()
createInterface({input:process.stdin}).on('line',line=>handle(JSON.parse(line)))
