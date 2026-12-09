import { graphIcon } from './icons.js'
import { reconcileChildren } from './chat-dom.js'
import { prefersReducedMotion } from './motion.js'

const workingStates=new Set(['working','running','in_progress','started'])
const queuedStates=new Set(['pending','queued'])
const completedStates=new Set(['done','completed',''])
const terminalOutcomes=new Set(['failed','declined','interrupted','stopped','cancelled','unsupported','error'])
const groupIndicators={
  running:'loader',queued:'loader',attention:'alert',done:'check',
}
const statusKey=item=>String(item.state || '').toLowerCase()
export function settleToolActivity(item,state) {
  const current=statusKey(item)
  return state && item.kind==='activity' && (workingStates.has(current) || queuedStates.has(current))
    ? {...item,state} : item
}

// Older Codex items carry a display detail. Claude uses JSON input for these known tools.
const legacyTools=new Map([
  ['run command',['Running','command']],
  ['edit files',['Editing','file_path']],
  ['web search',['Searching','query']],
  ['view image',['Viewing','path']],
  ['generate image',['Generating','']],
  ['bash',['Running','command']],
  ['read',['Reading','file_path']],
  ['edit',['Editing','file_path']],
  ['write',['Writing','file_path']],
  ['glob',['Finding','pattern']],
  ['grep',['Searching','pattern']],
  ['websearch',['Searching','query']],
  ['webfetch',['Fetching','url']],
  ['notebookedit',['Editing','notebook_path']],
  ['ls',['Listing','path']],
])

function displayTarget(value) {
  if (typeof value!=='string') return ''
  const trimmed=value.trim()
  if (/^(?:\{|\[\s*["\]{}])/.test(trimmed)) return ''
  if (trimmed.startsWith('[')) {
    try { if (Array.isArray(JSON.parse(trimmed))) return '' }
    catch { /* A path or shell pattern can also start with a bracket. */ }
  }
  const line=trimmed.split(/\r?\n/,1)[0].trim()
  return line.length>240 ? line.slice(0,239)+'…' : line
}

function activityLabel(item) {
  const verb=item.activityLabel?.verb
  if (typeof verb==='string' && /^[\p{L}][\p{L} -]{0,31}$/u.test(verb.trim())) {
    return {verb:verb.trim(),target:displayTarget(item.activityLabel.target)}
  }
  const title=typeof item.title==='string' ? item.title.trim() : ''
  const key=title.toLowerCase()
  if (key==='agent' || key==='task' || /^(?:subagent|task) ·/.test(key)) return {verb:'Delegating',target:''}
  const action=legacyTools.get(key)
  if (!action) {
    const target=/^[\w.-]{1,80}$/.test(title) ? title : ''
    return {verb:target ? 'Calling' : 'Working',target}
  }
  const [actionVerb,field]=action
  const detail=typeof item.detail==='string' ? item.detail.trim() : ''
  if (!field || !detail) return {verb:actionVerb,target:''}
  if (detail.startsWith('{')) {
    try { return {verb:actionVerb,target:displayTarget(JSON.parse(detail)?.[field])} }
    catch { return {verb:actionVerb,target:''} }
  }
  return {verb:actionVerb,target:displayTarget(detail)}
}

function node(tag,className,text='') {
  return Object.assign(document.createElement(tag),{className,textContent:text})
}

function showRowStatus(slot,label,icon) {
  if (slot.title===label) return
  slot.title=label
  if (!icon) {
    slot.textContent=label
    return
  }
  const mark=graphIcon(icon)
  mark.setAttribute('role','img')
  mark.setAttribute('aria-label',label)
  slot.replaceChildren(mark)
}

function makeGroup() {
  const root=node('details','tool-history')
  const heading=node('summary','tool-history-heading')
  const line=node('span','tool-history-line')
  const stage=node('span','tool-history-stage')
  const headline=node('span','tool-history-headline')
  const verb=node('span','tool-history-verb')
  const target=node('code','tool-history-target')
  const activity=node('span','tool-history-activity')
  const count=node('span','tool-history-count')
  const result=node('span','tool-history-outcomes')
  const content=node('span','tool-history-summary')
  const status=node('span','tool-history-status')
  const chevron=graphIcon('down')
  status.setAttribute('aria-hidden','true')
  chevron.setAttribute('aria-hidden','true')
  headline.append(verb,target)
  stage.append(headline)
  line.append(stage,activity,count)
  content.append(line,result)
  heading.append(status,content,chevron)
  const body=node('div','tool-history-items')
  root.append(heading,body)
  return {root,body,heading,line,stage,headline,verb,target,count,activity,result,status,label:null,active:null,
    shortcut:null,shortcutKey:null}
}

function updateText(slot,text) {
  if (slot.textContent!==text) slot.textContent=text
  slot.hidden=!text
}

function updateHeadline(group,previous,label,count,callChanged) {
  const {line,stage,headline,verb,target}=group
  const sameVerb=label && previous && label.verb===previous.verb
  const changed=sameVerb ? callChanged || label.target!==previous.target : Boolean(label || previous)
  if (!changed && group.count.textContent===count) return
  const move=changed && group.root.isConnected && !document.hidden && !prefersReducedMotion() &&
    !group.root.closest('[data-chat-hidden],[data-tool-stopping]')
  let incoming
  if (move) {
    // Keep the outgoing pixels out of layout and the accessibility tree. Output
    // deltas never reach this path, so the current sweep and disclosure stay put.
    const old=node('span','tool-history-previous')
    old.setAttribute('aria-hidden','true')
    old.dataset.verb=previous?.verb || group.count.textContent
    old.dataset.target=previous?.target || ''
    old.toggleAttribute('data-count',!previous)
    const targetOnly=sameVerb && (previous.target || label.target) && !headline.hasAttribute('data-arriving')
    old.toggleAttribute('data-target-only',Boolean(targetOnly))
    old.style.width=stage.getBoundingClientRect().width+'px'
    incoming=targetOnly ? target : headline
    const painted=getComputedStyle(incoming)
    old.style.setProperty('--from-opacity',painted.opacity)
    old.style.setProperty('--from-translate',painted.translate==='none' ? '0 0' : painted.translate)
    if (!targetOnly && target.hasAttribute('data-arriving')) {
      const paintedTarget=getComputedStyle(target)
      old.style.setProperty('--target-opacity',paintedTarget.opacity)
      old.style.setProperty('--target-translate',paintedTarget.translate)
    }
    stage.append(old)
    // Restart just the incoming transition if another call arrived mid-fade.
    // The outgoing layers continue from the opacity they had on screen.
    headline.removeAttribute('data-arriving')
    target.removeAttribute('data-arriving')
    void incoming.offsetWidth
    const exit=old.getAnimations()[0]
    if (exit) void exit.finished.then(()=>old.remove(),()=>old.remove())
    else old.remove()
  }
  updateText(verb,label?.verb || '')
  updateText(target,label?.target || '')
  if (target.title!==target.textContent) target.title=target.textContent
  const countParent=label ? line : headline
  if (group.count.parentElement!==countParent) countParent.append(group.count)
  updateText(group.count,count)
  if (incoming) {
    incoming.setAttribute('data-arriving','')
    const arrival=incoming.getAnimations()[0]
    group.arrival=arrival
    const clear=()=>{
      if (group.arrival!==arrival) return
      incoming.removeAttribute('data-arriving')
      group.arrival=null
    }
    if (arrival) void arrival.finished.then(clear,clear)
    else clear()
  }
}

function updateHeading(group,total,counts,active) {
  const running=counts.get('running') || 0
  const queued=counts.get('queued') || 0
  const outcomes=[]
  for (const outcome of terminalOutcomes) {
    const count=counts.get(outcome)
    if (count) outcomes.push(count+' '+(outcome==='error' && count>1 ? 'errors' : outcome))
  }
  const state=running ? 'running' : queued ? 'queued' : outcomes.length ? 'attention' : 'done'
  const previous=group.label
  if (!active) group.label=null
  else if (active.title!==group.active?.title || active.detail!==group.active?.detail ||
    active.activityLabel?.verb!==group.active?.activityLabel?.verb ||
    active.activityLabel?.target!==group.active?.activityLabel?.target || !group.label) {
    group.label=activityLabel(active)
  }
  const callChanged=active?.id!==group.active?.id
  group.active=active
  const {verb='',target=''}=group.label || {}
  const count=total+(total===1 ? ' tool call' : ' tool calls')
  const concurrency=[running>1 ? '+'+(running-1)+' running' : '',queued ? queued+' queued' : ''].filter(Boolean).join(' · ')
  const result=outcomes.join(' · ')
  updateHeadline(group,previous,group.label,count,callChanged)
  updateText(group.activity,concurrency)
  updateText(group.result,result)
  const label=[verb && [verb,target].filter(Boolean).join(' '),count,
    running ? running+' running' : '',queued ? queued+' queued' : '',result,state==='done' ? 'Done' : '']
    .filter(Boolean).join(', ')
  if (group.heading.getAttribute('aria-label')!==label) group.heading.setAttribute('aria-label',label)
  if (group.root.dataset.state!==state) {
    group.root.dataset.state=state
    group.status.replaceChildren(graphIcon(groupIndicators[state]))
  }
}

function makeRow() {
  const root=node('details','tool-history-row')
  const heading=node('summary','tool-history-row-heading')
  const title=node('span','tool-history-row-title')
  const status=node('span','tool-history-row-status')
  const output=node('pre','tool-history-output')
  const result=node('div','tool-history-result chat-output-parts')
  result.hidden=true
  heading.append(title,status)
  heading.onclick=event=>{if (root.dataset.output!=='true') event.preventDefault()}
  root.append(heading,output,result)
  return {root,title,status,output,result,group:null,item:null}
}

function updateOutput(output,item,open) {
  const value=[item.detail,item.outputTruncated ? '… earlier output omitted …' : '',item.output]
    .filter(Boolean).join('\n')
  const text=output.firstChild
  if (text instanceof Text && text.data===value) return
  const left=output.scrollLeft
  const top=output.scrollTop
  const following=open && output.scrollHeight-output.clientHeight-top<=2
  if (!(text instanceof Text)) output.append(document.createTextNode(value))
  else if (value.startsWith(text.data)) text.appendData(value.slice(text.length))
  else text.data=value
  output.hidden=!value
  output.scrollLeft=left
  output.scrollTop=following ? output.scrollHeight : top
}

export function mountToolHistory(list,output) {
  const rows=new Map(), progress=new Map()
  function reconcile(items,card) {
    const children=[], used=new Set(), groups=new Set()
    let index=0
    while (index<items.length) {
      if (items[index].kind==='progress') {
        const item=items[index++]
        used.add(item.id)
        let view=progress.get(item.id)
        if (!view) {
          const root=node('details','chat-item provider-progress')
          const heading=node('summary','')
          heading.append(node('span','tool-history-row-status','Progress summary'))
          const output=node('pre','tool-history-output')
          root.dataset.chatItem=item.id
          root.append(heading,output)
          view={root,output,item:null}
          progress.set(item.id,view)
        }
        if (view.item!==item) {
          updateOutput(view.output,item,view.root.open)
          view.item=item
        }
        children.push(view.root)
        continue
      }
      if (items[index].kind!=='activity') {
        children.push(card(items[index++]))
        continue
      }
      const run=[]
      while (items[index]?.kind==='activity') run.push(items[index++])
      const group=run.map(item=>rows.get(item.id)?.group).find(group=>group && !groups.has(group)) || makeGroup()
      groups.add(group)
      group.root.dataset.chatItem=run[0].id
      const counts=new Map(), pictures=[]
      let active=null
      const members=run.map(item=>{
        used.add(item.id)
        let row=rows.get(item.id)
        if (!row) {
          row=makeRow()
          row.root.dataset.chatItem=item.id
          rows.set(item.id,row)
        }
        row.group=group
        const state=statusKey(item)
        const outcome=state==='canceled' ? 'cancelled' : state
        const working=workingStates.has(state), queued=queuedStates.has(state), terminal=terminalOutcomes.has(outcome)
        const bucket=working ? 'running' : queued ? 'queued' : terminal ? outcome : 'done'
        if (working && !active) active=item
        counts.set(bucket,(counts.get(bucket) || 0)+1)
        for (const part of item.parts || []) {
          if (part.type==='image') pictures.push({id:item.id,part})
        }
        if (row.item!==item) {
          if (row.item?.title!==item.title || !row.item) row.title.textContent=item.title || 'Tool call'
          const label=item.state || 'Done'
          const icon=workingStates.has(state) ? 'loader' : completedStates.has(state) ? 'check' : null
          showRowStatus(row.status,label,icon)
          updateOutput(row.output,item,row.root.open)
          output.renderParts(row.result,item.id,item.parts || [])
          row.item=item
          row.root.dataset.output=String(!row.output.hidden || Boolean(item.parts?.length))
          row.root.dataset.state=working ? 'running' : queued ? 'queued' : terminal ? 'attention' : 'done'
        }
        return row.root
      })
      reconcileChildren(group.body,members)
      updateHeading(group,run.length,counts,active)
      children.push(group.root)
      const picture=pictures.find(({part})=>part.imageId) || pictures[0]
      const key=picture ? JSON.stringify(picture) : null
      if (group.shortcutKey!==key) {
        group.shortcut=null
        if (picture) {
          const {id,part}=picture
          group.shortcut=node('div','tool-image-shortcut')
          group.shortcut.append(output.toolShortcut(part,id+':shortcut:'+part.slot))
        }
        group.shortcutKey=key
      }
      if (group.shortcut) children.push(group.shortcut)
    }
    for (const [id,row] of rows) if (!used.has(id)) {
      output.clear(row.root)
      rows.delete(id)
    }
    for (const id of progress.keys()) if (!used.has(id)) progress.delete(id)
    reconcileChildren(list,children)
  }
  return {reconcile}
}
