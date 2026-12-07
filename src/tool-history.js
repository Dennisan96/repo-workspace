import { graphIcon } from './icons.js'

const runningStates=new Set(['working','running','in_progress','pending','started','queued'])
const terminalOutcomes=new Set(['failed','declined','interrupted','stopped','cancelled','unsupported','error'])
const statusKey=item=>String(item.state || '').toLowerCase()
export const toolIsRunning=item=>item.kind==='activity' && runningStates.has(statusKey(item))

function node(tag,className,text='') {
  return Object.assign(document.createElement(tag),{className,textContent:text})
}

export function mountToolHistory(list,images) {
  const groups=new WeakMap(), rows=new Map(), changed=new Set()

  function appendGroup() {
    const root=node('details','tool-history')
    const heading=node('summary','tool-history-heading')
    const count=node('span','tool-history-count')
    const status=node('span','tool-history-status')
    const icon=graphIcon('layers')
    const chevron=graphIcon('down')
    icon.setAttribute('aria-hidden','true')
    chevron.setAttribute('aria-hidden','true')
    heading.append(icon,count,status,chevron)
    const body=node('div','tool-history-items')
    root.append(heading,body)
    list.append(root)
    const group={root,count,status,body,outcomes:new Map(),images:new Map(),shortcut:null,shortcutKey:null}
    groups.set(root,group)
    return group
  }

  function appendRow() {
    const group=groups.get(list.lastElementChild) || appendGroup()
    const root=node('details','tool-history-row')
    const heading=node('summary','tool-history-row-heading')
    const title=node('span','tool-history-row-title')
    const status=node('span','tool-history-row-status')
    const detail=node('pre','tool-history-output')
    const output=node('div','tool-history-result')
    heading.append(title,status)
    heading.onclick=event=>{if (detail.hidden && output.hidden) event.preventDefault()}
    root.append(heading,detail,output)
    group.body.append(root)
    return {group,root,title,status,detail,output}
  }

  function update(item) {
    let row=rows.get(item.id)
    if (!row) {
      row=appendRow()
      rows.set(item.id,row)
    }
    row.title.textContent=item.title || 'Tool call'
    row.status.textContent=item.state || 'Done'
    const detail=item.detail || ''
    if (row.detail.textContent!==detail) row.detail.textContent=detail
    row.detail.hidden=!detail
    const parts=Boolean(item.parts?.length)
    const value=JSON.stringify(item.parts)
    if (row.value!==value) {
      if (parts) images.renderParts(row.output,item)
      else {
        images.clear(row.output)
        row.output.replaceChildren()
      }
      row.value=value
    }
    row.output.hidden=!parts
    row.root.dataset.output=String(Boolean(detail) || parts)
    const pictures=(item.parts || []).filter(part=>part.type==='image')
    if (pictures.length) row.group.images.set(item.id,pictures)
    else row.group.images.delete(item.id)
    const state=statusKey(item)
    const outcome=state==='canceled' ? 'cancelled' : state
    const running=toolIsRunning(item), terminal=terminalOutcomes.has(outcome)
    row.root.dataset.state=running ? 'running' : terminal ? 'attention' : 'done'
    row.group.outcomes.set(item.id,running ? 'running' : terminal ? outcome : 'done')
    changed.add(row.group)
  }

  function refresh() {
    for (const group of changed) {
      const pictures=[...group.images].flatMap(([id,parts])=>parts.map(part=>({id,part})))
      const picture=pictures.find(({part})=>part.imageId) || pictures[0]
      const key=picture ? JSON.stringify(picture) : null
      if (group.shortcutKey!==key) {
        group.shortcut?.remove()
        group.shortcut=null
        if (picture) {
          const {id,part}=picture
          const shortcut=node('div','tool-image-shortcut')
          shortcut.append(images.toolShortcut(part,id+':shortcut:'+part.slot))
          group.root.after(shortcut)
          groups.set(shortcut,group)
          group.shortcut=shortcut
        }
        group.shortcutKey=key
      }
      const counts=new Map()
      for (const outcome of group.outcomes.values()) {
        counts.set(outcome,(counts.get(outcome) || 0)+1)
      }
      const total=group.outcomes.size
      group.count.textContent=total+(total===1 ? ' tool call' : ' tool calls')
      const running=counts.get('running')
      const outcomes=[]
      for (const outcome of terminalOutcomes) {
        const count=counts.get(outcome)
        if (count) outcomes.push(count+'\u00a0'+(outcome==='error' && count>1 ? 'errors' : outcome))
      }
      const summaries=running ? [running+'\u00a0running',...outcomes] : outcomes
      group.status.textContent=summaries.join('\u00a0· ') || 'Done'
      group.root.dataset.state=outcomes.length ? 'attention' : running ? 'running' : 'done'
    }
    changed.clear()
  }
  return {update,refresh}
}
