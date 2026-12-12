#!/usr/bin/env node
const {appendFileSync}=require('node:fs')
const {join}=require('node:path')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const {randomUUID}=require('node:crypto')

const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}

function comments(doc_id) {
  const params={name:'list_comments',arguments:{doc_id}}
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  const {result}=JSON.parse(child.stdout)
  if (result.isError) throw new Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}

let threadId=randomUUID()
const send=value=>console.log(JSON.stringify(value))
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/resume') threadId=params.threadId
  if (method==='thread/start' || method==='thread/resume') send({id,result:{thread:{id:threadId}}})
  if (method!=='turn/start') return
  try {
    const prompt=params.input[0].text
    const docs=[...new Set([...prompt.matchAll(/ · doc_id: (\S+)/g)].map(match=>match[1]))]
    appendFileSync(join(__dirname,'turns'),JSON.stringify({prompt,documents:docs.map(comments)})+'\n')
    const turnId=randomUUID()
    send({id,result:{turn:{id:turnId}}})
    send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'answer',delta:'Reviewed '+docs.length+(docs.length===1?' document.':' documents.')}})
    send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
  } catch(error) {
    send({id,error:{code:-32603,message:error.message}})
  }
})
