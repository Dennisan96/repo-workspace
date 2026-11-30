import { markdown } from './markdown.js'
import { browserMode } from './transport.js'
import { connectHarness } from './harness.js'
import { mountCommentMentions } from './comment-mentions.js'
import { graphIcon } from './icons.js'
import { mountToolHistory, toolIsRunning } from './tool-history.js'
import { compactDraft, insertReference, isReviewItem, mountReferenceHighlights, referenceAnchor, referenceFragments, referenceLabel, referenceNumbers, renumberReferences, tokenFor } from './references.js'

const node=(tag,cls,value='')=>Object.assign(document.createElement(tag),{className:cls,textContent:value})

function formatReference({id,number,label,excerpt,comment,suggestion,baseProposalId,codeEvidenceId}, includeId=false) {
  const quote=excerpt ? '\n'+excerpt.split('\n').map(line=>'> '+line).join('\n') : ''
  const kind=codeEvidenceId ? 'Code evidence for ' : comment ? 'Comment on ' : suggestion ? 'Suggestion for ' : 'Reference to '
  const detail=comment || suggestion?.detail
  const ids=includeId?(comment?' · Comment ID: '+id:'')+(baseProposalId?' · base_proposal_id: '+baseProposalId:'')+
    (codeEvidenceId?' · Code evidence ID: '+codeEvidenceId:''):''
  return tokenFor(number)+' '+kind+label+ids+quote+(detail ? '\n\n'+detail : '')
}

export function mountChat({record,root,call,changed,saveRecord,trace,referencesChanged,locateReference,editFeedback}) {
  const $=id=>root.querySelector('#'+id)
  const list=$('messages'), prompt=$('prompt'), status=$('status')
  const toolHistory=mountToolHistory(list)
  const entries=new Map(), cards=new Map(), requests=new Map()
  let run,remote=null,commands=[],timer,saveQueue=Promise.resolve(),frame,follow=true
  const dirty=new Set()
  const referenceList=$('chat-references')
  const reviewQueue=$('chat-review-queue')
  const restoredDraft=compactDraft(record.references || [],record.draft)
  record.references=restoredDraft.items
  record.draft=restoredDraft.value
  const draftReferences=()=>record.references
  const pendingFeedback=()=>draftReferences().filter(item=>isReviewItem(item) && !item.reused)
  const sending=id=>run?.submitting?.has(id)

  function sentReferences() {
    return [...new Map(Array.from(entries.values()).flatMap(item=>item.references || [])
      .map(item=>[item.id,item])).values()]
  }
  function pickerReferences() {
    return [...new Map([...sentReferences(),...draftReferences()].map(item=>[item.id,item])).values()]
  }
  function commentReferences() {
    const unsent=new Set(pendingFeedback().map(item=>item.id))
    return pickerReferences().filter(reference=>reference.comment)
      .map(reference=>({reference,shared:!unsent.has(reference.id)}))
  }
  const mentions=mountCommentMentions(prompt,$('comment-mentions'),commentReferences,
    (id,range)=>useReference(id,prompt,range))
  function visibleReferences() {
    if (draftReferences().length) return draftReferences()
    return Array.from(entries.values()).findLast(item=>item.references?.length)?.references || []
  }
  function commentThreads() {
    const turns=items()
    const comments=new Map()
    const assistantReplies=new Map(turns.filter(item=>item.kind==='assistant')
      .map(item=>[item.id.split(':',1)[0],item.text]))
    for (const item of turns) {
      if (item.kind!=='user') continue
      const references=(item.references || []).filter(reference=>reference.comment)
      const reply=references.length===1 && !item.hasCommentIds
        ? assistantReplies.get(item.id)
        : null
      for (const reference of references) {
        if (!comments.has(reference.id)) comments.set(reference.id,{reference,reply,turnId:item.id})
      }
    }
    return [...comments.values()]
  }
  function locateTurn(id) {
    const card=cards.get(id)
    if (!card) return
    follow=false
    card.tabIndex=-1
    card.scrollIntoView({block:'nearest'})
    card.focus({preventScroll:true})
  }
  const renderHighlights=mountReferenceHighlights(prompt,draftReferences)
  function removeReference(reference) {
    const remaining=draftReferences().filter(other=>other!==reference)
    const token=tokenFor(reference.number)
    for (let at=prompt.value.lastIndexOf(token);at>=0;) {
      const end=at+token.length
      const removeSpace=/[ \t]/.test(prompt.value[end] || '') &&
        (at===0 || /\s/.test(prompt.value[at-1]))
      prompt.setRangeText('',at,end+Number(removeSpace),'preserve')
      at=at>0 ? prompt.value.lastIndexOf(token,at-1) : -1
    }
    const compacted=compactDraft(remaining,prompt.value)
    record.references=compacted.items
    const caret=renumberReferences(prompt.value.slice(0,prompt.selectionStart),compacted.numbers).length
    prompt.value=compacted.value
    prompt.setSelectionRange(caret,caret)
    renderReferences()
    referencesChanged(new Map([...compacted.numbers,[reference.number,null]]))
    prompt.dispatchEvent(new Event('input',{bubbles:true}))
    prompt.focus()
  }
  function renderReferences() {
    referenceList.replaceChildren()
    referenceList.hidden=!record.references?.length
    referenceList.setAttribute('aria-label',record.references.some(item=>item.codeEvidenceId) ? 'Chat references' : 'Document references')
    const pending=pendingFeedback()
    const counts=[[pending.filter(item=>item.comment).length,'comment'],[pending.filter(item=>item.suggestion).length,'suggestion']]
    const summary=counts.filter(([count])=>count).map(([count,name])=>count+' '+name+(count===1?'':'s')).join(' and ')
    reviewQueue.hidden=!summary
    reviewQueue.textContent=summary ? 'Unsent · '+summary+' · Sends with your message' : ''
    for (const reference of record.references || []) {
      const item=node('li','chat-reference')
      const label=referenceLabel(reference)
      item.title=formatReference(reference)
      const insert=node('button','reference-insert')
      insert.type='button'
      const draft=pending.includes(reference)
      const canEdit=draft && (reference.comment || reference.suggestion?.editable)
      insert.setAttribute('aria-label',canEdit
        ? 'Edit unsent '+(reference.comment?'comment':'suggestion')+': '+label
        : 'Insert '+tokenFor(reference.number)+' for '+label+' at the cursor')
      const icon=reference.codeEvidenceId ? 'code' : reference.comment ? 'chat' : reference.suggestion ? 'cursor' : 'file'
      const badge=node('button','reference-token reference-locate',tokenFor(reference.number))
      badge.type='button'
      badge.setAttribute('aria-label',reference.codeEvidenceId ? 'Open code for '+tokenFor(reference.number) : 'Find '+tokenFor(reference.number)+' in document')
      badge.disabled=!(reference.codeEvidenceId || referenceAnchor(reference))
      badge.onclick=()=>locateReference(reference)
      insert.append(graphIcon(icon),node('span','reference-label',label))
      insert.disabled=Boolean(canEdit && sending(reference.id))
      insert.onclick=()=>canEdit ? editFeedback(reference) : insertReference(prompt,reference.number)
      const remove=node('button','reference-remove')
      remove.type='button'
      remove.setAttribute('aria-label','Remove reference to '+label)
      remove.append(graphIcon('close'))
      const linked=record.references.some(other=>other!==reference && referenceNumbers(other.comment || '').includes(reference.number))
      remove.disabled=linked || Boolean(sending(reference.id))
      if (linked) remove.title='Referenced by another unsent comment'
      remove.onclick=()=>removeReference(reference)
      item.append(badge,insert,remove)
      referenceList.append(item)
    }
    renderHighlights()
    mentions.refresh()
  }
  renderReferences()
  function saveFeedback(reference,previousId) {
    const pending=pendingFeedback()
    const previous=previousId
      ? pending.find(item=>item.id===previousId)
      : reference.suggestion && pending.find(item=>item.suggestion?.id===reference.suggestion.id)
    if (previousId && (!previous || sending(previousId))) throw new Error('This feedback is no longer available to edit.')
    if (previous && !previousId) return previous
    if (previous) {
      reference={...reference,id:previous.id,number:previous.number}
      record.references=draftReferences().map(item=>item.id===previous.id ? reference : item)
    } else {
      reference={...reference,id:crypto.randomUUID(),number:draftReferences().length+1}
      record.references=[...draftReferences(),reference]
    }
    renderReferences()
    saveRecord()
    referencesChanged()
    return reference
  }
  function reconcileSuggestions(pending, openComment) {
    const current=draftReferences()
    const expired=current.filter(item=>item.suggestion && !item.reused &&
      !sending(item.id) && !pending.has(item.suggestion.id))
    if (!expired.length) return
    const removed=new Set(expired)
    const used=new Set([
      ...referenceNumbers(prompt.value),...referenceNumbers(openComment),
      ...current.flatMap(item=>referenceNumbers(item.comment || '')),
    ])
    const remaining=current.flatMap(item=>{
      if (!removed.has(item)) return [item]
      if (!used.has(item.number)) return []
      const {suggestion,...reference}=item
      return [{...reference,label:reference.label.replace(/suggestion \d+, base version /,'version ')}]
    })
    const compacted=compactDraft(remaining,prompt.value)
    const numbers=new Map(current.map(item=>[item.number,compacted.numbers.get(item.number) ?? null]))
    const position=index=>renumberReferences(prompt.value.slice(0,index),numbers).length
    const selection=[position(prompt.selectionStart),position(prompt.selectionEnd),prompt.selectionDirection]
    prompt.value=record.draft=compacted.value
    prompt.setSelectionRange(...selection)
    record.references=compacted.items
    renderReferences()
    saveRecord()
    referencesChanged(numbers)
  }
  function useReference(id,editor=prompt,range) {
    function importReference(id) {
      const existing=draftReferences().find(item=>item.id===id)
      if (existing) return existing
      const old=sentReferences().find(item=>item.id===id)
      if (!old) return null
      const item={...old,number:draftReferences().length+1,reused:true}
      record.references.push(item)
      const numbers=new Map()
      for (const [number,linkedId] of Object.entries(old.links || {})) {
        const linked=importReference(linkedId)
        if (linked) numbers.set(Number(number),linked.number)
      }
      if (item.comment) item.comment=renumberReferences(item.comment,numbers)
      return item
    }
    const reference=importReference(id)
    if (!reference) return
    renderReferences()
    saveRecord()
    referencesChanged()
    insertReference(editor,reference.number,range)
  }
  const agent=()=>record.harness==='codex'?'Codex':'Claude Code'
  const items=()=>Array.from(entries.values())
  const savedChat=()=>JSON.stringify({remote,commands,items:items(),harness:record.harness,
    title:record.started || record.repoDocument ? record.title : undefined,external:record.external,
    repositoryDocument:record.repoDocument,documentOnly:record.repoDocument && !record.started})
  function persist() {
    clearTimeout(timer);timer=null
    const data=savedChat()
    saveQueue=saveQueue.then(()=>call('save_chat',{data})).catch(e=>{status.textContent='Could not save chat. '+e})
    return saveQueue
  }
  // A reload disconnects the client driving the harness protocol. Preserve
  // the last streamed text even when the normal debounced save is pending.
  const reloadKey='workspace.interrupted.'+record.id
  if(browserMode) {
    window.addEventListener('beforeunload', event=>{
      if(run){event.preventDefault();event.returnValue=''}
    })
    window.addEventListener('pagehide', ()=>{
      if(run && record.started) {
        const notice={id:run.id+':reload',kind:'notice',text:'Reload interrupted this turn. Send a message to continue.'}
        sessionStorage.setItem(reloadKey,JSON.stringify({remote,commands,items:[...items(),notice]}))
      }
    })
  }
  function paint() {
    frame=null
    for(const id of dirty) {
      const item=entries.get(id)
      if(item.kind==='activity') {
        toolHistory.update(item)
        continue
      }
      let card=cards.get(id)
      if(!card) {
        card=node('div','chat-item '+item.kind)
        card.append(node('span','byline',item.kind==='user'?'You':item.kind==='assistant'?agent():item.kind==='archive'?'Earlier conversation':'Session update'),node('div','message-body'))
        list.append(card);cards.set(id,card)
      }
      if(item.kind==='assistant')card.lastChild.innerHTML=markdown.render(item.text || '')
      else if(item.kind==='user' && item.references?.length && item.displayText!==undefined) {
        const body=node('div','sent-draft')
        body.append(...referenceFragments(item.displayText,item.references))
        const details=node('details','sent-references')
        const count=item.references.length
        const hasCode=item.references.some(reference=>reference.codeEvidenceId)
        details.append(node('summary','',count+(hasCode?' attached ':' document ')+(count===1?'reference':'references')))
        for (const reference of item.references) {
          const row=node('div','sent-reference')
          const reuse=node('button','reference-token',tokenFor(reference.number))
          reuse.type='button'
          reuse.setAttribute('aria-label','Insert '+tokenFor(reference.number)+' into your draft')
          reuse.onclick=()=>useReference(reference.id)
          row.append(reuse)
          if (reference.codeEvidenceId) {
            const source=node('button','code-evidence-chat-source',referenceLabel(reference))
            source.type='button'
            source.setAttribute('aria-label','Open code evidence '+referenceLabel(reference))
            source.onclick=()=>locateReference(reference)
            row.append(source)
          } else row.append(node('span','',referenceLabel(reference)))
          details.append(row)
        }
        card.lastChild.replaceChildren(body,details)
      }
      else card.lastChild.textContent=item.text
    }
    toolHistory.refresh()
    dirty.clear()
    if(follow)list.scrollTop=list.scrollHeight
  }
  // Let a reader scroll back while the answer is streaming.
  list.onscroll=()=>{follow=list.scrollHeight-list.scrollTop-list.clientHeight<48}
  list.onclick=e=>{
    const link=e.target.closest('a')
    if(link){e.preventDefault();if(/^https?:\/\//i.test(link.href))call('open_link',{url:link.href}).catch(err=>{status.textContent=String(err)})}
  }
  function put(item,append=false) {
    const old=entries.get(item.id)
    if(append && old)item.text=(old.text || '')+item.text
    entries.set(item.id,{...old,...item});dirty.add(item.id)
    if(!frame)frame=requestAnimationFrame(paint)
    if(!timer)timer=setTimeout(persist,250)
  }
  function clearRequests(){
    requests.clear();$('requests').replaceChildren()
  }
  const menu=$('commands')
  let claudeDiscovery,commandsDismissed=false
  function refreshCommands(){
    const query=prompt.value
    menu.replaceChildren()
    if(!commandsDismissed && /^\/[^\s]*$/.test(query)) {
      let available=commands
      if(record.harness==='claude' && !commands.length && record.folder) {
        if(claudeDiscovery?.folder!==record.folder) {
          const request={folder:record.folder,commands:[]}
          claudeDiscovery=request
          call('list_claude_commands').then(list=>{
            request.commands=list
            if(claudeDiscovery===request)refreshCommands()
          }).catch(()=>{request.failed=true})
        }
        available=claudeDiscovery.commands
      }
      for(const command of available.filter(c=>('/'+c.name).startsWith(query)).slice(0,12)){
        const pick=node('button','','/'+command.name)
        pick.type='button'
        pick.onclick=()=>{prompt.value='/'+command.name+' ';prompt.oninput();menu.hidden=true;prompt.focus()}
        menu.append(pick)
      }
    }
    menu.hidden=!menu.childElementCount
  }
  prompt.addEventListener('input',()=>{
    commandsDismissed=false
    if(claudeDiscovery?.failed && !prompt.value.startsWith('/'))claudeDiscovery=null
    refreshCommands()
  })
  prompt.addEventListener('keydown',e=>{
    if (e.defaultPrevented || e.isComposing) return
    if(!menu.hidden && e.key==='ArrowDown'){e.preventDefault();menu.firstChild.focus()}
    if(e.key==='Escape'){commandsDismissed=true;menu.hidden=true}
  })
  menu.onkeydown=e=>{
    if(e.key==='Escape'){commandsDismissed=true;menu.hidden=true;prompt.focus()}
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault()
      const next=e.key==='ArrowDown'?e.target.nextElementSibling:e.target.previousElementSibling
      const target=next || prompt
      target.focus()
    }
  }
  function ask(id,title,detail,reply,allow=true,questions=null) {
    trace('chat.input_requested',{request:id,title},run?.id)
    const card=node('section','approval')
    card.append(node('strong','',title))
    if(detail)card.append(node('pre','',detail))
    const inputs=new Map()
    for(const q of questions || []) {
      const label=node('label','',q.question)
      const input=document.createElement(q.options?.length&&!q.isOther?'select':'input')
      if(input.tagName==='SELECT')for(const opt of q.options)input.add(new Option(opt.label,opt.label))
      else input.type=q.isSecret?'password':'text'
      label.append(input);card.append(label);inputs.set(q.id,input)
    }
    const actions=node('div','approval-actions')
    const choices=questions?[['Send answer',true]]:[['Decline',false],...(allow?[['Allow once',true]]:[])]
    for(const [label,decision] of choices) {
      const button=node('button','secondary',label)
      button.onclick=()=>{
        if(!requests.has(id))return
        const answers=Object.fromEntries([...inputs].map(([key,input])=>[key,input.value]))
        if(questions && Object.values(answers).some(s=>!s.trim()))return
        trace('chat.input_answered',{request:id,decision:questions?'answered':decision?'allow':'decline'},run?.id)
        requests.delete(id);card.remove();changed()
        reply(questions?answers:decision)
      }
      actions.append(button)
    }
    card.append(actions);$('requests').append(card);requests.set(id,card);changed()
  }
  async function submit() {
    const draft=prompt.value.trim()
    const references=[...draftReferences()]
    if(run || (!draft && !references.length))return
    mentions.dismiss()
    const instruction=draft || (references.some(isReviewItem) ? 'Review the queued items below.' : '')
    const ids=new Map(references.map(item=>[item.number,item.id]))
    const contextItems=references.map(item=>({...item,links:Object.fromEntries(
      referenceNumbers(item.comment || '').filter(number=>ids.has(number)).map(number=>[number,ids.get(number)])
    )}))
    const contextTitle=contextItems.some(item=>item.codeEvidenceId) ? 'Attached context' : 'Document context'
    const context=contextItems.length ? contextTitle+' (reference numbers apply to this message)\n\n'+
      contextItems.map(item=>formatReference(item,true)).join('\n\n') : ''
    const value=[instruction,context].filter(Boolean).join('\n\n')
    const turn={id:crypto.randomUUID(),ending:false,submitting:new Set(references.map(reference=>reference.id))}
    run=turn;follow=true
    if (references.length) renderReferences()
    trace('chat.submit',{harness:record.harness,characters:value.length},turn.id)
    let queue=Promise.resolve()
    async function finish(error='',showInComposer=false) {
      if(run!==turn || turn.ending)return
      turn.ending=true
      clearRequests()
      if(turn.stopping)error='Turn stopped.'
      trace('chat.finish',{error},turn.id)
      if(error && showInComposer)status.textContent=error
      else if(error)put({id:turn.id+':error',kind:'notice',text:error})
      for(const item of entries.values())if(item.id.startsWith(turn.id+':') && toolIsRunning(item))put({...item,state:error?'Interrupted':'Ended'})
      try {await call('stop_harness',{runId:turn.id})}
      catch(e){status.textContent=String(e)}
      await persist()
      run=null
      if (turn.submitting) renderReferences()
      changed()
    }
    const protocol=connectHarness({
      harness:record.harness,folder:record.folder,prompt:value,remote,
      commands:()=>commands,discover(list){commands=list;refreshCommands()},
      write(message){
        queue=queue.then(()=>{if(!turn.ending)return call('write_harness',{runId:turn.id,message})}).catch(e=>{void finish(String(e))})
        return queue
      },
      publish(item,append){put({...item,id:turn.id+':'+item.id},append)},
      identify(id){remote=id;record.upstreamId=id;saveRecord();trace('chat.thread',{thread:id},turn.id);persist()},
      submitted:commitSubmission,requireOriginalSession:record.external===true,
      finish,ask
    })
    turn.stop=()=>{
      if(turn.ending || turn.stopping)return
      turn.stopping=true
      protocol.interrupt()
      setTimeout(()=>finish('Turn stopped.'),800)
    }
    commandsDismissed=true;menu.hidden=true
    const channel=event=>{
      if(run!==turn || turn.ending)return
      try {
        if(event.ended)void finish(event.error || agent()+' disconnected before finishing.')
        else protocol.receive(event.message)
      } catch(e){void finish(String(e))}
    }
    function commitSubmission() {
      if(run!==turn || turn.ending || !turn.submitting)return
      if(!record.started && !record.repoDocument)record.title=(draft || references[0].label).replace(/\s+/g,' ').slice(0,70)
      turn.submitting=null
      record.started=true;record.nativeChat=true
      if(prompt.value.trim()===draft){prompt.value='';record.draft=''}
      if(references.length){
        const submitted=new Set(references.map(reference=>reference.id))
        const current=draftReferences()
        const byNumber=new Map(current.map(reference=>[reference.number,reference]))
        const retained=new Set(current.filter(reference=>!submitted.has(reference.id)))
        const retainLinks=text=>{
          for (const number of referenceNumbers(text)) {
            const item=byNumber.get(number)
            if (item) retained.add(item)
          }
        }
        retainLinks(prompt.value)
        for (const item of retained) retainLinks(item.comment || '')
        const remaining=current.filter(reference=>retained.has(reference)).map(reference=>
          submitted.has(reference.id) ? {...reference,reused:true} : reference)
        const compacted=compactDraft(remaining,prompt.value)
        record.references=compacted.items
        prompt.value=compacted.value
        record.draft=compacted.value
        renderReferences()
        const changes=new Map(current.map(item=>[item.number,compacted.numbers.get(item.number) ?? null]))
        referencesChanged(changes)
      }
      saveRecord()
      put({id:turn.id,kind:'user',text:value,...(contextItems.length
        ? {displayText:instruction,references:contextItems,hasCommentIds:true} : {})})
      referencesChanged()
      changed()
    }
    // An external session can fail to resume after the harness process launches.
    // Keep the message and queued references until the provider accepts the turn.
    changed();status.textContent=''
    try {
      await call('start',{harness:record.harness,runId:turn.id,resume:remote,events:channel})
      if(turn.ending || run!==turn){await call('stop_harness',{runId:turn.id});return}
      if(!record.external && record.harness!=='claude')commitSubmission()
      await protocol.start()
    } catch(e) {
      trace('chat.start_failed',{error:String(e)},turn.id)
      if(run===turn){run=null;renderReferences();clearRequests();status.textContent=String(e);changed()}
    }
  }
  return {
    get busy(){return Boolean(run)},get attention(){return requests.size>0},get runId(){return run?.id},
    draftReferences,pickerReferences,visibleReferences,useReference,commentThreads,locateTurn,
    pendingFeedback,saveFeedback,reconcileSuggestions,commentReferences,
    canEditFeedback(id){return !sending(id) && pendingFeedback().some(item=>item.id===id)},
    renderHighlights,
    addReference(reference,editor=prompt) {
      if (isReviewItem(reference)) {
        const feedback=saveFeedback(reference)
        prompt.focus()
        return feedback
      }
      const existing=record.references || []
      const match=existing.find(item=>!isReviewItem(item) && (reference.codeEvidenceId ? item.codeEvidenceId===reference.codeEvidenceId :
        !item.codeEvidenceId && item.label===reference.label && item.excerpt===reference.excerpt))
      if (match) reference=match
      else {
        reference.number=existing.length+1
        reference.id=crypto.randomUUID()
        record.references=[...existing,reference]
      }
      renderReferences()
      referencesChanged()
      referenceList.scrollTop=referenceList.scrollHeight
      saveRecord()
      insertReference(editor,reference.number)
      return reference
    },
    submit,persist,refreshCommands,stop(){run?.stop()},
    commandScopeChanged(){commands=[];refreshCommands()},
    async restore() {
      const interrupted=browserMode && sessionStorage.getItem(reloadKey)
      const saved=interrupted || await call('read_chat')
      if(saved) {
        const data=JSON.parse(saved);remote=data.remote;commands=data.commands || []
        if (remote && record.upstreamId!==remote) {
          record.upstreamId=remote
          saveRecord()
        }
        for(const item of data.items){
          if(toolIsRunning(item))item.state='Interrupted'
          if(item.references?.some(reference=>!reference.id)) {
            const ids=new Map(item.references.map(reference=>[reference.number,reference.id || item.id+'-'+reference.number]))
            for (const reference of item.references) {
              reference.id=ids.get(reference.number)
              reference.links=Object.fromEntries(referenceNumbers(reference.comment || '')
                .filter(number=>ids.has(number)).map(number=>[number,ids.get(number)]))
            }
          }
          entries.set(item.id,item);dirty.add(item.id)
        }
        paint()
        renderHighlights()
        mentions.refresh()
        referencesChanged()
        if(interrupted){await call('save_chat',{data:savedChat()});sessionStorage.removeItem(reloadKey)}
      } else if(record.started && !record.nativeChat) {
        const screen=await call('read_screen')
        if(screen) {
          // Historical snapshots are terminal state. Decode them once to read-only text.
          const {Terminal}=await import('@xterm/xterm')
          const decoder=new Terminal({cols:200,rows:50,scrollback:10000})
          await new Promise(done=>decoder.write(screen,done))
          const buf=decoder.buffer.active, lines=[]
          for(let i=0;i<buf.length;i++)lines.push(buf.getLine(i).translateToString(true))
          decoder.dispose()
          put({id:'legacy',kind:'archive',text:lines.join('\n').trim()})
        }
        put({id:'legacy-notice',kind:'notice',text:'This is an archived session. Your next message starts a new agent conversation.'})
        await persist()
      }
    }
  }
}
