#!/usr/bin/env node
// Deterministic peer for the production stream-json launcher and session-scoped MCP server.
const {createInterface} = require('node:readline')
const {spawnSync} = require('node:child_process')
const {appendFileSync,writeFileSync} = require('node:fs')
const {join} = require('node:path')
const thread = '3a93a187-3e09-4bba-9b55-f1d87d77c1d7'
const args = process.argv.slice(2)
const resumed = args.includes('--resume') && args[args.indexOf('--resume') + 1] === thread
const send = value => console.log(JSON.stringify(value))
function createDocument() {
  const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.workspace_artifacts
  if (!resumed) writeFileSync(join(__dirname,'original-tool'),JSON.stringify(config))
  const request = {id:1, method:'tools/call', params:{name:'create_document',
    arguments:{operation_id:'review-delivery', title:'Delivery decision', markdown:'Retry once.'}}}
  const child = spawnSync(config.command, config.args, {input:JSON.stringify(request)+'\n',encoding:'utf8'})
  if (child.status !== 0) throw Error(child.stderr)
  const response = JSON.parse(child.stdout).result
  if (response.isError) throw Error(response.content[0].text)
  return JSON.parse(response.content[0].text)
}
createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line)
  if (message.type === 'control_request' && message.request.subtype === 'initialize') {
    send({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{commands:[]}}})
  }
  if (message.type === 'user') {
    send({type:'system',subtype:'init',session_id:thread,model:'fixture-claude',permissionMode:'default',slash_commands:[]})
    if (message.message.content.startsWith('Resume') && !resumed) throw Error('Missing original Claude session')
    const creation = createDocument()
    appendFileSync(join(__dirname,'staged'), JSON.stringify({resumed,creation})+'\n')
    send({type:'assistant',message:{id:'reading',content:[{type:'text',text:'Created the delivery decision.'}]}})
    send({type:'control_request',request_id:'permission-1',request:{subtype:'can_use_tool',tool_name:'Read',input:{file_path:'notes.md'}}})
  }
  if (message.type === 'control_response' && message.response.request_id === 'permission-1') {
    const decision = message.response.response.behavior
    send({type:'assistant',message:{id:'decision',content:[{type:'text',text:'Read was '+decision+'.'}]}})
    send({type:'result',is_error:false})
  }
})
