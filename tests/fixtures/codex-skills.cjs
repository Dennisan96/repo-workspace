#!/usr/bin/env node
const {appendFileSync,existsSync,writeFileSync}=require('node:fs')
const {basename,dirname,join}=require('node:path')
const {createInterface}=require('node:readline')

const thread='11111111-1111-1111-1111-111111111111'
const cwd=process.cwd(), fixtures=dirname(cwd)
const send=message=>console.log(JSON.stringify(message))
const skill=(name,path,description,enabled=true)=>({name,path:join(cwd,path,'SKILL.md'),description,enabled})
let initialized=false

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  appendFileSync(join(fixtures,'protocol.ndjson'),JSON.stringify({cwd,method,params})+'\n')
  if (method==='initialize') send({id,result:{}})
  if (method==='initialized') initialized=true
  if (method==='skills/list') {
    if (!initialized || params.cwds.length!==1 || params.cwds[0]!==cwd) {
      send({id,error:{code:-32602,message:'Expected an initialized request for the selected folder.'}})
      return
    }
    const result=skills=>send({id,result:{data:[
      {cwd:join(fixtures,'other'),skills:[skill('other-folder','other','Unrelated entry.')]},
      {cwd,skills,errors:[]},
    ]}})
    if (basename(cwd)==='north') {
      const timer=setInterval(()=>{
        if (!existsSync(join(fixtures,'release-north'))) return
        clearInterval(timer)
        result([skill('north-only','.agents/skills/north-only','North workspace only.')])
      },20)
    } else if (basename(cwd)==='empty') result([])
    else if (params.forceReload && !existsSync(join(fixtures,'failed-once'))) {
      writeFileSync(join(fixtures,'failed-once'),'1')
      send({id,error:{code:-32603,message:'Fixture discovery unavailable.'}})
    } else result([
      skill('release-notes','.agents/skills/release-notes','Write a release summary.'),
      skill('release-notes','tools/skills/release-notes','Summarize service updates.'),
      skill('release-check','.agents/skills/release-check','Check the release checklist.'),
      skill('release-hidden','.agents/skills/release-hidden','Disabled by the user.',false),
    ])
  }
  if (method==='configRequirements/read') send({id,result:{requirements:null}})
  if (method==='model/list') send({id,result:{data:[]}})
  if (method==='thread/start' || method==='thread/resume') send({id,result:{thread:{id:thread}}})
  if (method==='turn/start') {
    send({id,result:{turn:{id:'turn'}}})
    const skills=params.input.filter(input=>input.type==='skill')
    const delta=skills.length ? 'Attached '+skills.map(({name,path})=>name+' at '+path).join(', ') : 'Received an ordinary message.'
    send({method:'item/agentMessage/delta',params:{threadId:thread,turnId:'turn',itemId:'reply',delta}})
    send({method:'turn/completed',params:{threadId:thread,turn:{id:'turn',status:'completed'}}})
  }
})
