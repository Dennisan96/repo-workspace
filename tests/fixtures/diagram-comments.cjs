#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')

const thread='9f63a55c-24b5-49aa-9ad4-297681f27120'
const graph={id:'delivery',title:'Event routing',nodes:[
  {id:'router',label:'Router',position:[195,72]},{id:'email',label:'Email worker'},
  {id:'webhook',label:'Webhook worker'},{id:'audit',label:'Audit log'},
],edges:[
  {id:'send',from:'router',to:'email',label:'Deliver email'},
  {id:'notify',from:'router',to:'webhook',label:'Notify webhook'},
  {id:'record',from:'router',to:'audit',label:'Record delivery'},
],layout:{main_path:['send']}}
const fence=diagram=>['```workspace-diagram',JSON.stringify(diagram),'```'].join('\n')
const send=message=>console.log(JSON.stringify(message))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
function call(name,args={}) {
  const request={id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}
  const result=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  if (result.status!==0) throw Error(result.stderr)
  const response=JSON.parse(result.stdout).result
  if (response.isError) throw Error(response.content[0].text)
  return JSON.parse(response.content[0].text)
}

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/start' || method==='thread/resume') send({id,result:{thread:{id:thread}}})
  if (method!=='turn/start') return
  try {
    const prompt=params.input[0].text
    let reply
    if (prompt==='Draft the delivery diagram.') {
      call('create_document',{title:'Delivery design',operation_id:'draft',markdown:'## Delivery architecture\n\n'+fence(graph)+'\n\nKeep delivery event metadata.'})
      reply='Staged the delivery diagram.'
    } else {
      assert.ok(prompt.includes('diagram delivery, node router, version 1'))
      assert.ok(prompt.includes('Which service owns routing?'))
      const comment=prompt.match(/Comment ID: (\S+)/)?.[1]
      assert.ok(comment)
      assert.equal(call('read_artifact').version,1)
      call('suggest_diagram',{base_version_id:1,operation_id:'label',
        label_edit:{diagram_id:'delivery',element_kind:'node',element_id:'router',label:'Delivery router'},
        comment_replies:[{comment_id:comment,reply:'The delivery router owns routing.'}]})
      call('suggest_diagram',{base_version_id:1,operation_id:'layout',diagram:{...graph,
        nodes:[{...graph.nodes[0],position:[270,95]},...graph.nodes.slice(1)]}})
      reply='Staged a label and a separate layout change.'
    }
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply-'+Date.now(),delta:reply}})
    send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
  } catch(error) {
    send({id,error:{code:-32603,message:error.stack || error.message}})
  }
})
