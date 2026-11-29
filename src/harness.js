import artifactInstructions from '../src-tauri/src/artifact-instructions.txt?raw'

const claudeSignedOut=message=>typeof message==='string' && /^not logged in\s*[·-]\s*please run \/login[.!]?$/i.test(message.trim())
const claudeSignIn='Run claude auth login in a terminal to sign in to Claude Code, then send your message again.'

// Translate the two installed harnesses' structured protocols into conversation items.
// The harness owns the conversation, tool execution, and permission policy.
export function connectHarness({harness, folder, remote, prompt, commands, discover, write, publish, identify, submitted, requireOriginalSession, finish, ask}) {
  let thread=remote
  let activeTurn
  let showedText=false
  let claudeThread
  const streams=new Map()
  const text=(id,value,append=false)=>{
    if (!value) return
    showedText=true
    publish({id,kind:'assistant',text:value},append)
  }
  const activity=(id,title,detail='',state='Working')=>publish({id,kind:'activity',title,detail,state})
  const rpc=(id,method,params)=>write({id,method,params})
  function codexRequest({method,id,params:p}) {
    const reply=result=>write({id,result})
    if (['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval'].includes(method)) {
      const permission=method==='item/permissions/requestApproval'
      const title=permission?'Grant permissions':method.includes('fileChange')?'Allow file changes':'Run command'
      const detail=[p.command,p.reason,p.grantRoot,permission && JSON.stringify(p.permissions,null,2)].filter(Boolean).join('\n')
      const decisions=p.availableDecisions
      ask(id,title,detail,answer=>reply(permission ? {permissions:answer ? p.permissions : {},scope:'turn'} : {decision:answer?'accept':decisions&&!decisions.includes('decline')?'cancel':'decline'}),!decisions||decisions.includes('accept'))
    } else if(method==='item/tool/requestUserInput') {
      ask(id,'Agent question','',answers=>reply({answers:Object.fromEntries(p.questions.map(q=>[q.id,{answers:[answers[q.id]]}]))}),true,p.questions)
    } else if(method==='mcpServer/elicitation/request') {
      activity('request-'+id,'MCP request',p.message || '', 'Unsupported')
      reply({action:'decline',content:null,_meta:null})
    } else {
      activity('request-'+id,'Agent request',method,'Unsupported')
      write({id,error:{code:-32601,message:'This workspace does not support '+method}})
    }
  }
  function codex(m) {
    if(m.id===4 && !m.method) {
      if(m.result)discover(m.result.data.flatMap(entry=>entry.skills.filter(s=>s.enabled).map(s=>({name:s.name,path:s.path}))))
      return
    }
    if(m.method && m.id!=null) {codexRequest(m);return}
    if(m.error && m.id!=null) {finish(m.error.message || 'Codex request failed.');return}
    if(m.id===1) {
      write({method:'initialized'})
      rpc(4,'skills/list',{cwds:[folder]})
      rpc(2,thread?'thread/resume':'thread/start',{...(thread?{threadId:thread}:{}),cwd:folder,developerInstructions:artifactInstructions})
      return
    }
    if(m.id===2) {
      if(requireOriginalSession && m.result.thread.id!==remote) {
        finish('Codex opened a different thread. The original session was not continued.')
        return
      }
      thread=m.result.thread.id;identify(thread)
      const input=[{type:'text',text:prompt,text_elements:[]}]
      const skill=commands().find(s=>s.path && '/'+s.name===prompt.split(/\s+/)[0])
      if(skill)input.push({type:'skill',name:skill.name,path:skill.path})
      rpc(3,'turn/start',{threadId:thread,input})
      return
    }
    if(m.id===3){activeTurn=m.result.turn.id;submitted();return}
    const p=m.params || {}
    if(p.threadId && p.threadId!==thread) return
    if(m.method==='item/agentMessage/delta'){text(p.itemId,p.delta,true);return}
    if(m.method==='turn/completed') {
      finish(p.turn.status==='completed' ? '' : p.turn.error?.message || 'Turn '+p.turn.status)
      return
    }
    if(m.method==='error' && !p.willRetry){finish(p.error?.message || 'Codex failed.');return}
    if(!['item/started','item/completed'].includes(m.method))return
    const i=p.item, state=m.method==='item/started'?'Working':({failed:'Failed',declined:'Declined'}[i.status] || 'Done')
    switch(i.type) {
      case 'agentMessage': case 'plan': text(i.id,i.text);break
      case 'commandExecution': activity(i.id,'Run command',[i.command,i.aggregatedOutput].filter(Boolean).join('\n'),state);break
      case 'fileChange': activity(i.id,'Edit files',i.changes.map(c=>c.path).join('\n'),state);break
      case 'mcpToolCall': activity(i.id,i.tool,i.server,state);break
      case 'collabAgentToolCall': activity(i.id,'Subagent · '+i.tool,[i.prompt,...Object.values(i.agentsStates||{}).map(a=>a.message)].filter(Boolean).join('\n'),state);break
      case 'subAgentActivity': activity(i.id,'Subagent · '+i.agentPath,i.kind,state);break
      case 'webSearch': activity(i.id,'Web search',i.query,state);break
    }
  }
  function acceptClaudeTurn() {
    if(claudeThread && claudeThread!==thread){thread=claudeThread;identify(thread)}
    submitted()
  }
  function claude(m) {
    if(m.type==='system' && m.subtype==='init'){
      if(requireOriginalSession && m.session_id!==remote) {
        finish('Claude Code opened a different session. The original session was not continued.')
        return
      }
      claudeThread=m.session_id
      discover((m.slash_commands || []).map(name=>({name})))
      return
    }
    if(m.type==='control_request') {
      if(m.request?.subtype==='can_use_tool') acceptClaudeTurn()
      const r=m.request,id=m.request_id
      const respond=response=>write({type:'control_response',response:{subtype:'success',request_id:id,response}})
      if(r.subtype==='can_use_tool') {
        ask(id,'Allow '+r.tool_name,JSON.stringify(r.input,null,2),allow=>respond(allow?{behavior:'allow',updatedInput:r.input}:{behavior:'deny',message:'Declined by user'}))
      } else {
        write({type:'control_response',response:{subtype:'error',request_id:id,error:'Unsupported control request'}})
      }
      return
    }
    const parent=m.parent_tool_use_id || ''
    if(m.type==='stream_event') {
      const e=m.event, index=e.index
      if(e.type==='message_start'){acceptClaudeTurn();streams.set(parent,e.message.id)}
      if(e.type==='content_block_delta' && e.delta.type==='text_delta' && !parent)text(streams.get(parent)+':'+index,e.delta.text,true)
    } else if(m.type==='assistant') {
      if(!parent && (m.is_api_error_message || m.error==='authentication_failed')) {
        const error=m.message.content.find(part=>part.type==='text')?.text
        if(claudeSignedOut(error)){finish(claudeSignIn,true);return}
        if(m.error==='authentication_failed'){finish(error || 'Claude Code authentication failed.');return}
      }
      acceptClaudeTurn()
      for(const [index,b] of m.message.content.entries()) {
        if(b.type==='text' && !parent)text(m.message.id+':'+index,b.text)
        if(b.type==='tool_use') {
          const agent=['Agent','Task'].includes(b.name)
          activity(b.id,agent?'Subagent · '+(b.input.description||b.name):b.name,agent?b.input.prompt:JSON.stringify(b.input,null,2))
        }
      }
    } else if(m.type==='user' && Array.isArray(m.message?.content)) {
      for(const b of m.message.content)if(b.type==='tool_result')publish({id:b.tool_use_id,kind:'activity',state:b.is_error?'Failed':'Done'})
    } else if(m.type==='system' && ['task_started','task_progress','task_notification'].includes(m.subtype)) {
      activity(m.tool_use_id || m.task_id,'Subagent · '+(m.description || m.task_id),m.summary || m.last_tool_name || '',m.status || 'Working')
    } else if(m.type==='result') {
      const error=m.errors?.join('\n') || m.result || 'Claude Code could not finish the turn.'
      if(m.is_error && claudeSignedOut(error)){finish(claudeSignIn,true);return}
      if(!m.is_error)acceptClaudeTurn()
      if(!m.is_error && !showedText)text('result',m.result)
      finish(m.is_error ? error : '')
    }
  }
  return {
    interrupt(){
      if(harness==='claude')return write({type:'control_request',request_id:crypto.randomUUID(),request:{subtype:'interrupt'}})
      if(activeTurn)return rpc(5,'turn/interrupt',{threadId:thread,turnId:activeTurn})
    },
    start() {
      if(harness==='claude')return write({type:'user',message:{role:'user',content:prompt},parent_tool_use_id:null})
      return rpc(1,'initialize',{clientInfo:{name:'repo_workspace',version:'0.1.0'},capabilities:{experimentalApi:true}})
    },
    receive:harness==='claude'?claude:codex
  }
}
