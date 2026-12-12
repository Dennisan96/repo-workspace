#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')

const thread='6abb215f-43b9-4336-ab96-7bd44e9d4a8f'
// Click: Command._main_shell_completion dispatches the environment instruction.
// shell_complete chooses the source or complete branch. ShellComplete.complete
// resolves the arguments, gets candidates, and formats items for the shell.
const graph={id:'click-completion',title:'Click shell completion',nodes:[
  {id:'request',label:'Completion request',position:[155,60]},
  {id:'dispatch',label:'shell_complete()',position:[155,155]},
  {id:'complete',label:'complete()',position:[155,260]},
  {id:'source',label:'source()',position:[376,260]},
  {id:'format',label:'Format items',position:[155,470]},
],edges:[
  {id:'request-dispatch',from:'request',to:'dispatch'},
  {id:'dispatch-complete',from:'dispatch',to:'complete',label:'complete'},
  {id:'dispatch-source',from:'dispatch',to:'source',label:'source'},
  {id:'formatting',from:'complete',to:'format',label:'Candidates'},
],groups:[{id:'completer',label:'Shell adapter',nodes:['complete','format']}]}
const operations={diagram_id:graph.id,edits:[
  {op:'add_node',id:'resolve',label:'Resolve candidates',position:[155,365]},
  {op:'add_edge',id:'get-candidates',from:'complete',to:'resolve'},
  {op:'reconnect_edge',id:'formatting',from:'resolve',to:'format'},
  {op:'update_group',id:'completer',nodes:['complete','resolve','format']},
]}
const intro='Click checks the completion environment variable before invoking the command.'
const outro='An unsupported shell or instruction returns exit status 1.'
const markdown=[intro,'','```workspace-diagram',JSON.stringify(graph),'```','',outro].join('\n')

const send=message=>console.log(JSON.stringify(message))
const config=key=>{
  const prefix='mcp_servers.workspace_artifacts.'+key+'='
  return JSON.parse(process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length))
}
function mcp(method,params={}) {
  const request={id:1,jsonrpc:'2.0',method,params}
  const child=spawnSync(config('command'),config('args'),{
    input:JSON.stringify(request)+'\n',encoding:'utf8',maxBuffer:4*1024*1024,
  })
  if (child.status!==0) throw Error(child.stderr || 'MCP process failed.')
  return JSON.parse(child.stdout).result
}
function call(name,args={},expectedError) {
  const response=mcp('tools/call',{name,arguments:args})
  if (expectedError) {
    assert.equal(response.isError,true)
    assert.match(response.content[0].text,expectedError)
    return
  }
  if (response.isError) throw Error(response.content[0].text)
  return JSON.parse(response.content[0].text)
}
const parsed=body=>JSON.parse(body.split('```workspace-diagram\n')[1].split('\n')[0])
const request=(version,op)=>({base_version_id:version,operation_id:op,operations})

const delivery={id:'delivery',title:'Delivery API',nodes:[
  {id:'caller',label:'Caller',kind:'external',position:[185,55]},
  {id:'api',label:'API',kind:'service',position:[185,205]},
  {id:'queue',label:'Queue',kind:'queue',position:[185,335]},
],edges:[
  {id:'request',from:'caller',to:'api',label:'POST'},
  {id:'reply',from:'api',to:'caller',label:'Result',style:'dashed'},
  {id:'enqueue',from:'api',to:'queue',label:'Result'},
],groups:[{id:'service',label:'Internal',nodes:['api','queue']}],
layout:{main_path:['request','enqueue'],return_edges:['reply']}}
const deliveryBody=graph=>['Return a status after enqueue.','','```workspace-diagram',JSON.stringify(graph),'```'].join('\n')

function renameReference(prompt) {
  const doc=call('read_artifact')
  const node=prompt.includes('Delivery service')
  const full=prompt.includes('full diagram')
  const kind=node?'node':'edge', id=node?'api':'reply', label=node?'Delivery service':'202 Accepted'
  assert.ok(prompt.includes('diagram delivery, '+kind+' '+id))
  assert.ok(prompt.includes('version 1'))
  assert.equal(doc.fields.body,deliveryBody(delivery))
  const expected=structuredClone(delivery)
  expected[kind+'s'].find(item=>item.id===id).label=label
  const args={doc_id:doc.doc_id,base_version_id:doc.version}
  const edit={diagram_id:delivery.id,element_kind:kind,element_id:id,label}
  const change=full?{diagram:expected}:{label_edit:edit}
  const preview=full?{doc_id:doc.doc_id,...change}:{...args,...change}
  const render=mcp('tools/call',{name:'preview_diagram',arguments:preview})
  if (render.isError) throw Error(render.content[0].text)
  assert.equal(render.content[1].mimeType,'image/png')
  if (!full) {
    const reference=mcp('tools/call',{name:'preview_diagram',arguments:{doc_id:doc.doc_id,diagram:expected}})
    assert.ok(render.content[1].data===reference.content[1].data,'Targeted preview differs from full diagram')
    call('preview_diagram',{...preview,label_edit:{...edit,element_kind:null}},/label_edit.element_kind/)
    call('suggest_diagram',{...args,operation_id:'invalid',operations:{
      diagram_id:delivery.id,edits:[{op:'update_edge',id:'reply',label}]
    }},/update_edge.*label_edit/)
  }
  assert.deepEqual(call('read_artifact').pending,[])
  const suggestion={...args,...change,operation_id:full?'rename-full':'rename-'+id}
  const staged=call('suggest_diagram',suggestion)
  assert.equal(staged.status,'pending')
  assert.deepEqual(call('suggest_diagram',suggestion),staged)
  const after=call('read_artifact')
  assert.equal(after.fields.body,doc.fields.body)
  assert.equal(after.pending.length,1)
  const body=after.pending[0].edits[0].value
  assert.deepEqual(parsed(body),expected)
  if (!full) assert.equal(body,deliveryBody(expected))
  return 'Staged '+(full?'full diagram':kind)+' for review.'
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
    if (prompt==='Draft the delivery API flow.') {
      call('create_document',{title:'Delivery flow',operation_id:'draft-api',markdown:deliveryBody(delivery)})
      reply='Created the delivery API flow.'
    } else if (prompt.includes('Rename this to')) {
      reply=renameReference(prompt)
    } else if (prompt==='Draft Click’s shell completion flow.') {
      const tool=mcp('tools/list').tools.find(tool=>tool.name==='suggest_diagram')
      const variants=tool.inputSchema.properties.operations.properties.edits.items.oneOf
      assert.deepEqual(variants.map(variant=>variant.properties.op.const),
        ['add_node','add_edge','reconnect_edge','update_group'])
      call('create_document',{title:'Click completion flow',operation_id:'draft',markdown})
      reply='Staged the Click completion diagram.'
    } else if (prompt==='Show where Click resolves completion candidates.') {
      const doc=call('read_artifact')
      assert.equal(doc.version,1)
      const args={...request(1,'candidate-resolution'),doc_id:doc.doc_id}
      const previewArgs={doc_id:doc.doc_id,base_version_id:1,operations}
      const render=mcp('tools/call',{name:'preview_diagram',arguments:previewArgs})
      if (render.isError) throw Error(render.content[0].text)
      assert.equal(JSON.parse(render.content[0].text).diagramId,graph.id)
      assert.equal(render.content[1].mimeType,'image/png')
      assert.deepEqual(call('read_artifact',{doc_id:doc.doc_id}).pending,[])
      call('preview_diagram',{...previewArgs,base_version_id:2},/version changed/)
      call('preview_diagram',{...previewArgs,diagram:graph},/exactly one of diagram, label_edit, or operations/)
      call('suggest_diagram',{...args,operations:{...operations,edits:[
        ...operations.edits,{op:'reconnect_edge',id:'formatting',from:'absent',to:'format'},
      ]}},/unknown node/)
      assert.deepEqual(call('read_artifact').pending,[])
      const staged=call('suggest_diagram',args)
      assert.equal(staged.status,'pending')
      assert.deepEqual(call('suggest_diagram',args),staged)
      reply='Staged candidate resolution for review.'
    } else if (prompt==='Stage candidate resolution again.') {
      const doc=call('read_artifact')
      assert.equal(doc.version,1)
      assert.deepEqual(doc.pending,[])
      call('suggest_diagram',request(1,'candidate-resolution-after-discard'))
      reply='Staged candidate resolution again.'
    } else if (prompt==='Restage candidate resolution on the saved layout.') {
      const doc=call('read_artifact')
      assert.equal(doc.version,2)
      const moved=parsed(doc.fields.body).nodes.find(node=>node.id==='request').position
      assert.notDeepEqual(moved,graph.nodes[0].position)
      call('suggest_diagram',request(1,'stale-layout'),/document version changed/)
      call('suggest_diagram',request(2,'candidate-resolution-rebased'))
      reply='Staged candidate resolution on the saved layout.'
    } else {
      assert.equal(prompt,'Verify the committed Click completion diagram.')
      const doc=call('read_artifact')
      assert.equal(doc.version,3)
      const revised=parsed(doc.fields.body)
      assert.notDeepEqual(revised.nodes[0].position,graph.nodes[0].position)
      assert.deepEqual(revised.nodes.slice(1,-1),graph.nodes.slice(1))
      assert.deepEqual(revised.nodes.at(-1),{id:'resolve',label:'Resolve candidates',position:[155,365]})
      assert.deepEqual(revised.edges.slice(0,3),graph.edges.slice(0,3))
      assert.deepEqual(revised.edges[3],{...graph.edges[3],from:'resolve'})
      assert.deepEqual(revised.edges[4],{id:'get-candidates',from:'complete',to:'resolve'})
      assert.deepEqual(revised.groups,[{...graph.groups[0],nodes:['complete','resolve','format']}])
      assert.equal(doc.fields.body.replace(JSON.stringify(revised),JSON.stringify(graph)),markdown)
      assert.equal(call('suggest_diagram',request(2,'candidate-resolution-rebased')).status,'applied')
      assert.deepEqual(call('read_artifact').pending,[])
      reply='Verified the reopened diagram and saved layout.'
    }
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'reply-'+Date.now(),delta:reply}})
    send({method:'turn/completed',params:{threadId:thread,turn:{status:'completed'}}})
  } catch(error) {
    send({id,error:{code:-32603,message:error.stack || error.message}})
  }
})
