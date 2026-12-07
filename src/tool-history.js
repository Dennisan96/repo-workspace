import { graphIcon } from './icons.js'
import { reconcileChildren } from './chat-dom.js'
import { animateIn } from './motion.js'

const workingStates=new Set(['working','running','in_progress','started'])
const runningStates=new Set([...workingStates,'pending','queued'])
const completedStates=new Set(['done','completed',''])
const terminalOutcomes=new Set(['failed','declined','interrupted','stopped','cancelled','unsupported','error'])
const groupIndicators={
  running:{icon:'loader',label:'Working'},
  attention:{icon:'alert',label:'Needs attention'},
  done:{icon:'check',label:'Done'},
}
const statusKey=item=>String(item.state || '').toLowerCase()
export const toolIsRunning=item=>item.kind==='activity' && runningStates.has(statusKey(item))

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
  const count=node('span','tool-history-count')
  const status=node('span','tool-history-status')
  const chevron=graphIcon('down')
  status.setAttribute('aria-hidden','true')
  chevron.setAttribute('aria-hidden','true')
  heading.append(count,status,chevron)
  const body=node('div','tool-history-items')
  root.append(heading,body)
  return {root,body,heading,count,status}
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
        const live=toolIsRunning(item), terminal=terminalOutcomes.has(outcome)
        const bucket=live ? 'running' : terminal ? outcome : 'done'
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
          row.root.dataset.state=live ? 'running' : terminal ? 'attention' : 'done'
        }
        return row.root
      })
      reconcileChildren(group.body,members)
      const running=counts.get('running')
      const outcomes=[]
      for (const outcome of terminalOutcomes) {
        const count=counts.get(outcome)
        if (count) outcomes.push(count+' '+(outcome==='error' && count>1 ? 'errors' : outcome))
      }
      const state=running ? 'running' : outcomes.length ? 'attention' : 'done'
      if (running) outcomes.unshift(running+' running')
      const summary=outcomes.join(' · ') || 'Done'
      const countLabel=run.length+(run.length===1 ? ' tool call' : ' tool calls')
      if (group.count.textContent!==countLabel) {
        group.count.textContent=countLabel
        animateIn(group.count)
      }
      group.heading.setAttribute('aria-label',countLabel+', '+summary)
      if (group.root.dataset.state!==state) {
        group.root.dataset.state=state
        const {icon,label}=groupIndicators[state]
        group.status.replaceChildren(graphIcon(icon))
        group.heading.title='Tool history · '+label
      }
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
