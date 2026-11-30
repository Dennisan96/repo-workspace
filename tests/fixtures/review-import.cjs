#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')

const id='e857f8bb-d134-4808-8d9a-193dc3f7f309'
const documentBody=[
  '## Retry policy',
  'Before publishing, retry once.',
  'Record the **outcome** before notifying the owner.',
  '## Pilot',
  'Run the preflight check.',
  'The pilot owner signs off first.',
  '## Rollout',
  'Run the preflight check.',
  'The rollout owner records approval.',
].join('\n\n')
const notes=[
  'Who records the outcome?', 'Can the rollout owner automate it?',
  'Please identify the retention owner.', 'What is the next review date?',
]
const send=value=>console.log(JSON.stringify(value))

function tool(name,arguments_) {
  const config=key=>{
    const prefix='mcp_servers.workspace_artifacts.'+key+'='
    return JSON.parse(process.argv.find(value=>value.startsWith(prefix)).slice(prefix.length))
  }
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:arguments_}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const reply=JSON.parse(child.stdout).result
  assert.equal(Boolean(reply.isError),false,reply.content[0].text)
  return JSON.parse(reply.content[0].text)
}

createInterface({input:process.stdin}).on('line',line=>{
  const {id:requestId,method,params}=JSON.parse(line)
  if (method==='initialize') send({id:requestId,result:{}})
  if (method==='skills/list') send({id:requestId,result:{data:[]}})
  if (method==='thread/start' || method==='thread/resume') send({id:requestId,result:{thread:{id}}})
  if (method!=='turn/start') return
  try {
    const prompt=params.input[0].text
    let reply
    if (prompt==='Draft the review proposal.') {
      tool('create_document',{operation_id:'review-import-first',title:'Delivery review',markdown:documentBody})
      reply='Staged the document for teammate review.'
    } else {
      assert.match(prompt,/Assess the incoming notes\./)
      const comments=[...prompt.matchAll(/Comment ID: ([\w-]+)/g)].map(match=>match[1])
      assert.equal(new Set(comments).size,notes.length)
      for (const [index,note] of notes.entries()) {
        assert.ok(prompt.includes('[@'+(index+1)+']'))
        assert.ok(prompt.includes(note))
      }
      assert.match(prompt,/> Before publishing, retry once\.\n>\s*\n> Record the outcome before notifying the owner\./)
      tool('suggest_changes',{operation_id:'review-import-replies',base_version_id:2,
        edits:[{target:'body',value:'## Review summary\n\nThe introduction is long enough to shift the original passages to new rendered text offsets.\n\n'+documentBody}],
        comment_replies:comments.map((comment_id,index)=>({comment_id,reply:'Teammate reply '+(index+1)+'.'})),
      })
      reply='Staged replies to the imported comments.'
    }
    const turnId='fixture-turn-'+requestId
    send({id:requestId,result:{turn:{id:turnId}}})
    send({method:'item/agentMessage/delta',params:{threadId:id,turnId,itemId:'answer',delta:reply}})
    send({method:'turn/completed',params:{threadId:id,turn:{id:turnId,status:'completed'}}})
  } catch(error) {
    send({id:requestId,error:{code:-32603,message:error.message}})
  }
})
