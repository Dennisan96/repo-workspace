#!/usr/bin/env node
const {existsSync,readFileSync}=require('node:fs')
const {createInterface}=require('node:readline')
const {join}=require('node:path')

const parent='image-parent', turn='image-turn', child='image-child', childTurn='child-turn'
const send=frame=>console.log(JSON.stringify(frame))
const event=(method,threadId,params)=>send({method,params:{threadId,...params}})
const item=(threadId,turnId,entry)=>event('item/completed',threadId,{turnId,item:entry})
const delta=(itemId,text)=>event('item/agentMessage/delta',parent,{turnId:turn,itemId,delta:text})
const when=(path,next)=>{
  const timer=setInterval(()=>{
    if (!existsSync(path)) return
    clearInterval(timer)
    next()
  },30)
}

createInterface({input:process.stdin}).on('line',line=>{
  const {method,id}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/start') send({id,result:{thread:{id:parent}}})
  if (method==='thread/resume') send({id,result:{thread:{id:child,parentThreadId:parent,agentNickname:'Marin'}}})
  if (method!=='turn/start') return
  send({id,result:{turn:{id:turn}}})
  item(parent,turn,{type:'commandExecution',id:'report',command:'Render delivery report',status:'completed',aggregatedOutput:'Delivery report.'})
  item(parent,turn,{type:'commandExecution',id:'verification',command:'Check report',status:'failed',aggregatedOutput:'One check failed.'})
  item(parent,turn,{type:'collabAgentToolCall',id:'spawn',tool:'spawnAgent',status:'completed',
    senderThreadId:parent,receiverThreadIds:[child],prompt:'Review the distribution chart.',agentsStates:{[child]:{status:'running'}}})
  send({method:'thread/started',params:{thread:{id:child,parentThreadId:parent,agentNickname:'Marin',status:{type:'active',activeFlags:[]}}}})
  event('turn/started',child,{turn:{id:childTurn,status:'inProgress',items:[]}})
  item(child,childTurn,{type:'commandExecution',id:'child-report',command:'Render child report',status:'completed',aggregatedOutput:'Child tool report.'})
  item(child,childTurn,{type:'agentMessage',id:'child-answer',text:'Child chart ![Child distribution](child.png).'})
  event('turn/completed',child,{turn:{id:childTurn,status:'completed',items:[]}})
  const beginning='View the delivery chart ![Delivery chart](chart'
  delta('answer',beginning)
  when('continue',()=>{
    const absolute=join(process.cwd(),'chart (week 6).png')
    const text=[
      'View the delivery chart ![Delivery chart](chart%20\\(week%206\\).png) within this paragraph.',
      'Compare ![Second look](<'+absolute+'>) before reading the forecast.',
      '![External reference](https://example.invalid/report.png) ![Missing chart](missing.png)',
      '![Wrong format](notes.txt) ![Oversized chart](oversized.png)',
      '`![Code example](code.png)`',
      '```md\n![Fenced example](code.png)\n```',
      '![Child report ref][chart]',
      '[chart]: ./child.png',
    ].join('\n\n')
    delta('answer',text.slice(beginning.length))
    item(parent,turn,{type:'agentMessage',id:'image-only',text:'Fixture image-only output placeholder.'})
    when('finish',()=>{
      item(parent,turn,{type:'agentMessage',id:'answer',text:text+'\n\n'+readFileSync('finish','utf8')})
      event('turn/completed',parent,{turn:{id:turn,status:'completed',items:[]}})
    })
  })
})
