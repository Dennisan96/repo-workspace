#!/usr/bin/env node
const assert=require('node:assert/strict')
const {createInterface}=require('node:readline')
const {spawnSync}=require('node:child_process')
const {randomUUID}=require('node:crypto')

let id=randomUUID()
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

function tool(name,arguments_,expectedError) {
  const config=key=>{
    const prefix='mcp_servers.workspace_artifacts.'+key+'='
    return JSON.parse(process.argv.find(value=>value.startsWith(prefix)).slice(prefix.length))
  }
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:arguments_}}
  const child=spawnSync(config('command'),config('args'),{input:JSON.stringify(request)+'\n',encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const reply=JSON.parse(child.stdout).result
  if (expectedError) {
    assert.equal(reply.isError,true)
    assert.match(reply.content[0].text,expectedError)
    return
  }
  assert.equal(Boolean(reply.isError),false,reply.content[0].text)
  return JSON.parse(reply.content[0].text)
}

createInterface({input:process.stdin}).on('line',line=>{
  const {id:requestId,method,params}=JSON.parse(line)
  if (method==='initialize') send({id:requestId,result:{}})
  if (method==='skills/list') send({id:requestId,result:{data:[]}})
  if (method==='thread/resume') id=params.threadId
  if (method==='thread/start' || method==='thread/resume') send({id:requestId,result:{thread:{id}}})
  if (method!=='turn/start') return
  try {
    const prompt=params.input[0].text
    let reply
    if (prompt==='Draft the review proposal.') {
      tool('create_document',{operation_id:'review-import-first',title:'Delivery review',markdown:documentBody})
      reply='Created the document for teammate review.'
    } else if (prompt==='Draft the retry policy.') {
      const sections=Array.from({length:24},(_,i)=>'## Stage '+(i+1)+'\n\nRecord the result of stage '+(i+1)+'.')
      const markdown=[...sections,'## Retries','A failed attempt is retried three times.','## Pilot','Run the check.','## Rollout','Run the check.'].join('\n\n')
      tool('create_document',{operation_id:'policy',title:'Retry policy',markdown})
      reply='Created the retry policy.'
    } else if (prompt==='Revise the retry policy.') {
      tool('suggest_changes',{operation_id:'revise',base_version_id:1,edits:[{target:'body',value:'## Retries\n\nDo not retry.'}]})
      reply='Staged a revised policy.'
    } else if (prompt.includes('Answer the policy questions.')) {
      const ids=[...prompt.matchAll(/Comment ID: ([\w-]+)/g)].map(match=>match[1])
      assert.equal(ids.length,2)
      assert.notEqual(ids[0],ids[1])
      const {comments}=tool('list_comments',{})
      assert.equal(comments.length,2)
      const [first,second]=ids.map(id=>comments.find(item=>item.comment_id===id).reference)
      assert.equal(first.comment,'Priya: What backoff do we use between attempts?')
      assert.equal(first.anchor.text,'A failed attempt is retried three times.')
      assert.equal(first.anchor.review.version,1)
      assert.equal(second.comment,'Leo: Please define a rollback trigger before we pilot.')
      assert.equal(second.version,1)
      assert.ok(!second.anchor)
      tool('reply_to_comment',{operation_id:'backoff',comment_id:ids[0],reply:'Use exponential backoff.'})
      tool('reply_to_comment',{operation_id:'rollback',comment_id:ids[1],reply:'Roll back if the pilot fails.'})
      reply='Answered both policy questions.'
    } else if (prompt==='Answer the two follow-up questions in their threads.') {
      const {doc_id,comments}=tool('list_comments',{})
      const [resolved,reopened]=notes.slice(0,2).map(note=>comments.find(item=>item.reference.comment.startsWith(note)))
      assert.equal(resolved.state,'resolved')
      assert.equal(resolved.resolved_version,2)
      assert.equal(reopened.state,'reopened')
      assert.equal(reopened.reopened_version,2)
      assert.equal(resolved.session_id,reopened.session_id)
      assert.equal(resolved.turn_id,reopened.turn_id)
      assert.equal(resolved.replies[0].reply,'Teammate reply 1.')
      const first={comment_id:resolved.comment_id,operation_id:'reply-outcome',reply:'The reviewer records the outcome in the pilot log.'}
      const receipt=tool('reply_to_comment',first)
      assert.deepEqual(tool('reply_to_comment',first),receipt)
      tool('reply_to_comment',{...first,reply:'Changed payload.'},/Operation ID already used/)
      tool('reply_to_comment',{...first,doc_id:'missing-doc'},/Document is unavailable/)
      tool('reply_to_comment',{...first,comment_id:'missing-comment'},/Comment is unavailable/)
      const other=tool('reply_to_comment',{
        doc_id,comment_id:reopened.comment_id,operation_id:'reply-automation',
        reply:'The rollout owner can automate the preflight after pilot sign-off.',
      })
      assert.notEqual(other.reply_id,receipt.reply_id)
      assert.notEqual(receipt.session_id,resolved.session_id)
      assert.notEqual(receipt.turn_id,resolved.turn_id)
      const listed=tool('list_comments',{doc_id}).comments
      assert.deepEqual(listed.find(item=>item.comment_id===resolved.comment_id).replies.map(entry=>entry.reply),
        ['Teammate reply 1.',first.reply])
      assert.equal(listed.find(item=>item.comment_id===resolved.comment_id).state,'resolved')
      assert.equal(listed.find(item=>item.comment_id===reopened.comment_id).state,'reopened')
      const document=tool('read_artifact',{})
      assert.equal(document.version,2)
      assert.deepEqual(document.pending,[])
      reply='Answered both questions on their threads.'
    } else {
      assert.match(prompt,/Assess the incoming notes\./)
      const comments=[...prompt.matchAll(/Comment ID: ([\w-]+)/g)].map(match=>match[1])
      assert.equal(new Set(comments).size,notes.length)
      for (const [index,note] of notes.entries()) {
        assert.ok(prompt.includes('[@'+(index+1)+']'))
        assert.ok(prompt.includes(note))
      }
      assert.match(prompt,/> Before publishing, retry once\.\n>\s*\n> Record the outcome before notifying the owner\./)
      tool('suggest_changes',{operation_id:'review-import-replies',base_version_id:1,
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
