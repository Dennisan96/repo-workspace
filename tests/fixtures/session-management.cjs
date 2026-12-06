#!/usr/bin/env node
const {createInterface}=require('node:readline')
const {appendFileSync,existsSync}=require('node:fs')
const {basename,join}=require('node:path')

const provider=basename(process.argv[1])
const thread=provider==='codex'?'70ee0edc-dcc9-4262-a1db-0698dbb0d727':'b660dc5f-cc7b-4b59-b856-79c0aeb4b3df'
const send=message=>console.log(JSON.stringify(message))
let resumed=false
function respond(content,finish) {
  const input=typeof content==='string'?[{type:'text',text:content}]:content
  const prompt=input.find(item=>item.type==='text').text
  appendFileSync(join(__dirname,'submissions.jsonl'),JSON.stringify({provider,thread,resumed,input})+'\n')
  if (!prompt.startsWith('Hold ')) {finish();return}
  const gate=setInterval(()=>{
    if (!existsSync(join(__dirname,'release-'+provider))) return
    clearInterval(gate)
    finish()
  },25)
}
function codex(message) {
  const {id,method,params}=message
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list' || method==='model/list') send({id,result:{data:[]}})
  if (method==='configRequirements/read') send({id,result:{}})
  if (method==='thread/start' || method==='thread/resume') {
    resumed=method==='thread/resume'
    if (resumed && params.threadId!==thread) throw new Error('Unexpected Codex thread ID')
    send({id,result:{thread:{id:thread}}})
  }
  if (method==='turn/start') {
    const payload={threadId:thread,turnId:'turn'}
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{...payload,itemId:'answer',delta:'Codex accepted the message.'}})
    if (params.input[0].text==='Hold for approval') {
      send({id:71,method:'item/tool/requestUserInput',params:{...payload,
        questions:[{id:'detail',header:'Detail',question:'Which detail should I check?',isOther:true}]}})
    }
    respond(params.input,()=>send({method:'turn/completed',params:{...payload,turn:{id:'turn',status:'completed'}}}))
  }
  if (method==='turn/steer') {
    const text=params.input[0].text
    if (text==='Keep this rejected draft') {
      const gate=setInterval(()=>{
        if (!existsSync(join(__dirname,'reject-steer'))) return
        clearInterval(gate)
        send({id,error:{message:'This review turn cannot be steered.'}})
      },25)
      return
    }
    if (text==='Queue a second pass') {
      send({id,error:{message:'No active turn to steer.'}})
      send({method:'turn/completed',params:{threadId:thread,turn:{id:params.expectedTurnId,status:'completed'}}})
      return
    }
    send({id,result:{turnId:params.expectedTurnId}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,turnId:params.expectedTurnId,
      itemId:'reply-'+id,delta:'Codex continued after steering.'}})
  }
  if (method==='turn/interrupt') {
    send({id,result:{}})
    send({method:'turn/completed',params:{threadId:thread,turn:{id:'turn',status:'interrupted'}}})
  }
}
function claude(message) {
  if (message.type==='control_request' && message.request.subtype==='initialize') {
    send({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{commands:[],models:[]}}})
  }
  if (message.type==='control_request' && message.request.subtype==='interrupt') {
    send({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{}}})
    send({type:'assistant',session_id:thread,message:{id:'final-part',content:[{type:'text',text:'Claude saved the final partial response.'}]}})
    send({type:'result',subtype:'success',is_error:false})
  }
  if (message.type==='user') {
    const index=process.argv.indexOf('--resume')
    resumed=index>=0
    if (resumed && process.argv[index+1]!==thread) throw new Error('Unexpected Claude session ID')
    send({type:'system',subtype:'init',session_id:thread})
    send({type:'assistant',session_id:thread,message:{id:'assistant',content:[{type:'text',text:'Claude accepted the message.'}]}})
    respond(message.message.content,()=>send({type:'result',subtype:'success',is_error:false,result:'Claude completed the message.'}))
  }
}

createInterface({input:process.stdin})
  .on('line',line=>(provider==='codex'?codex:claude)(JSON.parse(line)))
  .on('close',()=>process.exit())
