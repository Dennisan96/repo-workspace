import { graphIcon } from './icons.js'
import { mountToolHistory } from './tool-history.js'

const element=(tag,className,text='')=>Object.assign(document.createElement(tag),{className,textContent:text})
const statusFor=(child,pending)=>pending ? 'Needs input' : child.state || 'Status unavailable'
const taskFor=child=>child.task && child.task!==child.name ? child.task : child.taskLabel ? 'Task path · '+child.taskLabel : child.task ? '' : 'Task description unavailable'
const statusStyle=state=>state==='Needs input' ? 'attention' : state==='Running' ? 'running' : ''

function displayStatus(node,state) {
  node.textContent=state
  node.dataset.state=statusStyle(state)
}

export function mountSubagents(root,openLink,output) {
  const button=element('button','subagent-trigger')
  const summary=element('span','subagent-count')
  button.type='button'
  button.hidden=true
  button.setAttribute('aria-haspopup','dialog')
  button.append(graphIcon('router'),element('span','subagent-trigger-label','Subagents'),summary)

  const announcement=root.querySelector('.subagent-announcement')
  const dialog=root.querySelector('.subagent-dialog')
  const $=className=>dialog.querySelector('.'+className)
  const heading=$('existing-session-header').querySelector('h2')
  const back=$('subagent-back'), close=$('subagent-close'), nameState=$('subagent-state')
  const list=$('subagent-list'), transcript=$('subagent-transcript'), task=$('subagent-task')
  const scroll=$('subagent-transcript-content'), history=$('subagent-entries'), empty=$('subagent-empty')
  const approvals=$('subagent-requests'), error=$('subagent-error')
  const rows=new Map(), children=new Map(), messages=new Map(), pending=new Map(), errors=new Map()
  let tools=mountToolHistory(history,output), selected, needsInput=0

  function select(id) {
    selected=id
    messages.clear()
    output.clear(history)
    history.replaceChildren()
    tools=mountToolHistory(history,output)
    scroll.scrollTop=0
    list.hidden=Boolean(id)
    transcript.hidden=!id
    back.hidden=!id
    nameState.hidden=!id
    if (id) drawTranscript(children.get(id))
    else heading.textContent='Subagents'
    heading.focus({preventScroll:true})
  }

  function drawTranscript(child) {
    heading.textContent=child.name
    task.textContent=taskFor(child)
    task.hidden=!task.textContent
    displayStatus(nameState,child.status)
    const entries=child.entries
    empty.hidden=entries.length>0
    empty.textContent=child.status==='Running' || child.status==='Needs input'
      ? 'Waiting for transcript activity…' : 'The harness did not provide transcript activity.'
    const follow=scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<48
    for (const entry of entries) {
      const previous=messages.get(entry.id)
      const value=JSON.stringify(entry)
      if (previous?.value===value) continue
      let card=previous?.card
      if (entry.kind==='activity') {
        tools.update(entry)
      } else {
        if (!card) {
          card=element('div','chat-item '+entry.kind)
          const speaker=entry.kind==='user' ? 'Assigned task' : entry.kind==='notice' ? 'Task summary' : child.name
          card.append(element('span','byline',speaker),element('div','message-body'))
          history.append(card)
        }
        if (entry.kind==='assistant') output.renderAssistant(card.lastChild,entry)
        else if (entry.kind==='user' && entry.parts?.length) output.renderUser(card.lastChild,entry)
        else card.lastChild.textContent=entry.text || ''
      }
      messages.set(entry.id,{value,card})
    }
    tools.refresh()
    if (follow && messages.size && !output.open) scroll.scrollTop=scroll.scrollHeight
    const cards=(pending.get(selected) || []).map(view=>view.card)
    if (cards.length!==approvals.children.length || cards.some((card,index)=>card!==approvals.children[index])) {
      approvals.replaceChildren(...cards)
    }
    approvals.hidden=!cards.length
    error.textContent=errors.get(selected) || ''
    error.hidden=!error.textContent
  }

  button.onclick=()=>{
    select(null)
    dialog.showModal()
    heading.focus({preventScroll:true})
  }
  close.onclick=()=>dialog.close()
  dialog.addEventListener('close',()=>button.focus({preventScroll:true}))
  back.onclick=()=>{
    const row=rows.get(selected)
    select(null)
    row?.button.focus({preventScroll:true})
  }
  history.onclick=openLink

  function render(items,requests) {
    children.clear()
    pending.clear()
    for (const item of items) {
      if (item.kind==='subagent') {
        children.set(item.id,{...item,entries:[],name:item.name || 'Subagent '+(children.size+1)})
      }
    }
    for (const item of items) {
      if (item.childId) children.get(item.childId)?.entries.push(item)
    }
    for (const view of requests.values()) {
      const id=view.request.childId
      if (!id) continue
      if (!pending.has(id)) pending.set(id,[])
      pending.get(id).push(view)
    }
    const previousNeedsInput=needsInput
    needsInput=0
    let running=0
    for (const [id,child] of children) {
      child.status=statusFor(child,pending.has(id))
      if (child.status==='Needs input') needsInput++
      if (child.status==='Running') running++
      let row=rows.get(id)
      if (!row) {
        const item=element('li','')
        const action=element('button','subagent-row')
        action.type='button'
        const title=element('strong','subagent-name')
        const description=element('span','subagent-description')
        const state=element('span','subagent-state')
        action.append(title,state,description)
        item.append(action)
        list.append(item)
        action.onclick=()=>select(id)
        row={item,button:action,title,description,state}
        rows.set(id,row)
      }
      row.title.textContent=child.name
      row.description.textContent=taskFor(child)
      row.description.hidden=!row.description.textContent
      displayStatus(row.state,child.status)
    }
    for (const [id,row] of rows) {
      if (children.has(id)) continue
      row.item.remove()
      rows.delete(id)
      errors.delete(id)
    }
    if (previousNeedsInput!==needsInput) {
      announcement.textContent=needsInput ? needsInput+(needsInput===1 ? ' subagent needs input.' : ' subagents need input.') : ''
    }
    if (selected && dialog.open) {
      if (children.has(selected)) drawTranscript(children.get(selected))
      else select(null)
    }
    button.hidden=!children.size
    const inputSummary=needsInput+(needsInput===1?' needs input':' need input')
    const count=needsInput ? inputSummary : running ? running+' running' : String(children.size)
    if (summary.textContent!==count) summary.textContent=count
    summary.dataset.state=needsInput ? 'attention' : running ? 'running' : ''
    const label='Subagents, '+children.size+' total'+(needsInput ? ', '+inputSummary : running ? ', '+running+' running' : '')
    if (button.getAttribute('aria-label')!==label) button.setAttribute('aria-label',label)
  }

  return {
    button,render,
    get attention(){return needsInput>0},
    setError(id,message){
      if (!id) return
      errors.set(id,message)
      if (selected===id) {
        error.textContent=message
        error.hidden=!message
      }
    },
  }
}
