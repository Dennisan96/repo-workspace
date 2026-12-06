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

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='skills/list') send({id,result:{data:[]}})
  if (method==='thread/start' || method==='thread/resume') send({id,result:{thread:{id:thread}}})
  if (method!=='turn/start') return
  try {
    const prompt=params.input[0].text
    let reply
    if (prompt==='Draft Click’s shell completion flow.') {
      const tool=mcp('tools/list').tools.find(tool=>tool.name==='suggest_diagram')
      const variants=tool.inputSchema.properties.operations.properties.edits.items.oneOf
      assert.deepEqual(variants.map(variant=>variant.properties.op.const),
        ['add_node','add_edge','reconnect_edge','update_group'])
      call('create_document',{title:'Click completion flow',operation_id:'draft',markdown})
      reply='Staged the Click completion diagram.'
    } else if (prompt==='Show where Click resolves completion candidates.') {
      const doc=call('read_artifact')
      assert.equal(doc.version,2)
      const args={...request(2,'candidate-resolution'),doc_id:doc.doc_id}
      const previewArgs={doc_id:doc.doc_id,base_version_id:2,operations}
      const render=mcp('tools/call',{name:'preview_diagram',arguments:previewArgs})
      if (render.isError) throw Error(render.content[0].text)
      assert.equal(JSON.parse(render.content[0].text).diagramId,graph.id)
      assert.equal(render.content[1].mimeType,'image/png')
      assert.deepEqual(call('read_artifact',{doc_id:doc.doc_id}).pending,[])
      call('preview_diagram',{...previewArgs,base_version_id:1},/version changed/)
      call('preview_diagram',{...previewArgs,diagram:graph},/either diagram or operations/)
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
      assert.equal(doc.version,2)
      assert.deepEqual(doc.pending,[])
      call('suggest_diagram',request(2,'candidate-resolution-after-discard'))
      reply='Staged candidate resolution again.'
    } else if (prompt==='Restage candidate resolution on the saved layout.') {
      const doc=call('read_artifact')
      assert.equal(doc.version,3)
      const moved=parsed(doc.fields.body).nodes.find(node=>node.id==='request').position
      assert.notDeepEqual(moved,graph.nodes[0].position)
      call('suggest_diagram',request(2,'stale-layout'),/document version changed/)
      call('suggest_diagram',request(3,'candidate-resolution-rebased'))
      reply='Staged candidate resolution on the saved layout.'
    } else {
      assert.equal(prompt,'Verify the committed Click completion diagram.')
      const doc=call('read_artifact')
      assert.equal(doc.version,4)
      const revised=parsed(doc.fields.body)
      assert.notDeepEqual(revised.nodes[0].position,graph.nodes[0].position)
      assert.deepEqual(revised.nodes.slice(1,-1),graph.nodes.slice(1))
      assert.deepEqual(revised.nodes.at(-1),{id:'resolve',label:'Resolve candidates',position:[155,365]})
      assert.deepEqual(revised.edges.slice(0,3),graph.edges.slice(0,3))
      assert.deepEqual(revised.edges[3],{...graph.edges[3],from:'resolve'})
      assert.deepEqual(revised.edges[4],{id:'get-candidates',from:'complete',to:'resolve'})
      assert.deepEqual(revised.groups,[{...graph.groups[0],nodes:['complete','resolve','format']}])
      assert.equal(doc.fields.body.replace(JSON.stringify(revised),JSON.stringify(graph)),markdown)
      assert.equal(call('suggest_diagram',request(3,'candidate-resolution-rebased')).status,'applied')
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
