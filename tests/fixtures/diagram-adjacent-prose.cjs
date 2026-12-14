#!/usr/bin/env node
const assert=require('node:assert/strict')
const {spawnSync}=require('node:child_process')
const {randomUUID}=require('node:crypto')
const {createInterface}=require('node:readline')

const graph={id:'rollout',title:'Delivery path',nodes:[
  {id:'router',label:'Router'},{id:'worker',label:'Worker'},
],edges:[{id:'deliver',from:'router',to:'worker',label:'Dispatch'}]}
const prose='## Rollout validation\n\nWatch completion.\n'
const before=diagram=>['Keep this introduction unchanged.','','```workspace-diagram',JSON.stringify(diagram),'```'].join('\n')
const send=message=>console.log(JSON.stringify(message))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
function call(name,args={}) {
  const request={id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const {result}=JSON.parse(child.stdout)
  assert.equal(Boolean(result.isError),false,result.content[0].text)
  return JSON.parse(result.content[0].text)
}

let thread
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/start' || method==='thread/resume') {
    thread=params?.threadId || randomUUID()
    send({id,result:{thread:{id:thread}}})
  }
  if (method!=='turn/start') return
  try {
    const prompt=params.input[0].text
    const ending=prompt.includes('with trailing newline')?'\n':''
    let reply
    if (prompt.startsWith('Draft the rollout document')) {
      call('create_document',{title:'Delivery rollout',markdown:before(graph)+ending,operation_id:'draft-rollout'})
      reply='Staged the rollout document.'
    } else if (prompt.includes('Give the router its own space.')) {
      const snapshot=call('read_artifact')
      assert.equal(snapshot.version,1)
      call('suggest_diagram',{base_version_id:1,operation_id:'layout',diagram:{...graph,
        nodes:[{...graph.nodes[0],position:[240,145]},graph.nodes[1]]}})
      reply='Staged the router position for review.'
    } else if (prompt.includes('Add the rollout validation section')) {
      const snapshot=call('read_artifact')
      assert.ok([1,2].includes(snapshot.version))
      const updated=JSON.parse(snapshot.fields.body.split('\n')[3])
      const position=updated.nodes[0].position
      assert.equal(Boolean(position),snapshot.version===2)
      const expected={...graph,nodes:[{...graph.nodes[0],position},graph.nodes[1]]}
      assert.equal(snapshot.fields.body,before(expected)+ending)
      const {comments}=call('list_comments')
      const comment=comments.find(item=>item.reference.comment==='Track this rollout node.')
      assert.ok(comment)
      assert.match(comment.reference.label,/diagram rollout, node router, version 1/)
      const commentId=comment.comment_id
      call('suggest_changes',{base_version_id:snapshot.version,operation_id:'add-validation',
        edits:[{target:'body',value:before(expected)+'\n\n'+prose}],
        comment_replies:[{comment_id:commentId,reply:'The router stays the rollout reference.'}]})
      reply='Staged the adjacent validation section.'
    } else {
      const snapshot=call('read_artifact')
      assert.equal(snapshot.version,3)
      const updated=JSON.parse(snapshot.fields.body.split('\n')[3])
      const position=updated.nodes[0].position
      assert.ok(position?.length===2)
      const expected={...graph,nodes:[{...graph.nodes[0],position},graph.nodes[1]]}
      assert.equal(snapshot.fields.body,before(expected)+'\n\n'+prose)
      const answer=snapshot.addressed_comments.find(item=>item.reply==='The router stays the rollout reference.')
      assert.equal(answer?.version,3)
      reply='Verified the exact committed rollout source and diagram IDs.'
    }
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply-'+Date.now(),delta:reply}})
    send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
  } catch (error) {
    send({id,error:{code:-32603,message:error.stack || error.message}})
  }
})
