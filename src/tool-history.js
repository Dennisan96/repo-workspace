import { graphIcon } from './icons.js'

const runningStates=new Set(['working','running','in_progress','pending','started','queued'])
const terminalOutcomes=new Set(['failed','declined','interrupted','stopped','cancelled','unsupported','error'])
const statusKey=item=>String(item.state || '').toLowerCase()
export const toolIsRunning=item=>item.kind==='activity' && runningStates.has(statusKey(item))

function node(tag,className,text='') {
  return Object.assign(document.createElement(tag),{className,textContent:text})
}

export function mountToolHistory(list) {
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
    const group={root,count,status,body,outcomes:new Map()}
    groups.set(root,group)
    return group
  }

  function appendRow() {
    const group=groups.get(list.lastElementChild) || appendGroup()
    const root=node('details','tool-history-row')
    const heading=node('summary','tool-history-row-heading')
    const title=node('span','tool-history-row-title')
    const status=node('span','tool-history-row-status')
    const output=node('pre','tool-history-output')
    heading.append(title,status)
    heading.onclick=event=>{if (output.hidden) event.preventDefault()}
    root.append(heading,output)
    group.body.append(root)
    return {group,root,title,status,output}
  }

  function update(item) {
    let row=rows.get(item.id)
    if (!row) {
      row=appendRow()
      rows.set(item.id,row)
    }
    row.title.textContent=item.title || 'Tool call'
    row.status.textContent=item.state || 'Done'
    row.output.textContent=item.detail || ''
    row.output.hidden=!item.detail
    row.root.dataset.output=String(Boolean(item.detail))
    const state=statusKey(item)
    const outcome=state==='canceled' ? 'cancelled' : state
    const running=toolIsRunning(item), terminal=terminalOutcomes.has(outcome)
    row.root.dataset.state=running ? 'running' : terminal ? 'attention' : 'done'
    row.group.outcomes.set(item.id,running ? 'running' : terminal ? outcome : 'done')
    changed.add(row.group)
  }

  function refresh() {
    for (const group of changed) {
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
