import {reconcileChildren} from './chat-dom.js'
import {part} from './dom.js'
import {graphIcon} from './icons.js'
import {documentMatches} from './repo-markdown.js'

function workspaceLabel(folder,folders) {
  const parts=folder.split('/')
  for (let count=1;count<parts.length;count++) {
    const label=parts.slice(-count).join('/')
    if (!folders.some(other=>other!==folder && other.endsWith('/'+label))) return label
  }
  return folder
}

export function mountSidebarDesigns(sessionLabel,redraw,open) {
  const section=part('section','sidebar-designs','')
  const heading=part('h3','session-group','Designs')
  const recent=part('button','design-toggle','Recent designs')
  recent.append(graphIcon('down'))
  const results=part('div','design-results','')
  section.append(heading,recent,results)
  let expanded=false
  const rows=new Map()
  recent.onclick=()=>{
    expanded=!expanded
    redraw()
  }

  function makeRow() {
    const row=part('div','design-row','')
    const button=part('button','design-open','')
    const title=part('strong','','')
    const location=part('small','','')
    const chat=part('small','','')
    const meta=part('div','design-meta','')
    const pending=part('button','','')
    const more=part('button','','')
    const otherChats=part('div','design-chats','')
    more.setAttribute('aria-expanded','false')
    otherChats.hidden=true
    more.onclick=()=>{
      otherChats.hidden=!otherChats.hidden
      more.setAttribute('aria-expanded',String(!otherChats.hidden))
    }
    button.append(graphIcon('file'),title,location,chat)
    meta.append(pending,more)
    row.append(button,meta,otherChats)
    return {row,button,title,location,chat,meta,pending,more,otherChats}
  }

  function drawRow(key,{design,chats},folder) {
    if (!rows.has(key)) rows.set(key,makeRow())
    const entry=rows.get(key)
    const {row,button,title,location,chat,meta,pending,more,otherChats}=entry
    const signature=JSON.stringify([design,folder,chats.map(record=>[record.id,sessionLabel(record)])])
    if (entry.signature===signature) return row
    entry.signature=signature
    const [last,...others]=chats
    const name=design.title || 'Untitled document'
    const path=design.path || 'Workspace draft'
    title.textContent=name
    const revision=design.committed?'v'+design.version:'Uncommitted'
    location.textContent=[folder,revision,path].join(' · ')
    chat.textContent='Last chat · '+sessionLabel(last)
    button.title=[name,design.folder,path,chat.textContent].join('\n')
    button.onclick=()=>open(design,last,false)
    pending.hidden=!design.pendingCount
    pending.textContent=design.pendingCount+' pending'
    pending.setAttribute('aria-label','Review '+pending.textContent+' for '+name)
    pending.onclick=()=>open(design,last,true)
    more.hidden=!others.length
    more.textContent=others.length===1?'1 other chat':others.length+' other chats'
    meta.hidden=pending.hidden && more.hidden
    const existing=new Map([...otherChats.children].map(child=>[child.dataset.chatId,child]))
    reconcileChildren(otherChats,others.map(record=>{
      const item=existing.get(record.id) || part('button','','')
      item.dataset.chatId=record.id
      item.textContent=sessionLabel(record)
      item.title=item.textContent
      item.setAttribute('aria-label','Open '+name+' in '+item.textContent)
      item.onclick=()=>open(design,record,false)
      return item
    }))
    return row
  }

  // The catalog is newest first. Filter before grouping so an archived or
  // re-bound session can never supply the last chat for a visible design.
  return function draw(designs,sessions,folders,query) {
    const visible=new Map(sessions.map(session=>[session.id,session]))
    const groups=new Map()
    const words=query.split(/\s+/).filter(Boolean)
    for (const design of designs) {
      const record=visible.get(design.sessionId)
      if (!record || record.folder!==design.folder || !documentMatches(design,words)) continue
      const key=JSON.stringify([design.folder,design.id])
      if (!query && !expanded) {
        recent.hidden=false
        recent.setAttribute('aria-expanded','false')
        heading.hidden=results.hidden=true
        return section
      }
      if (!groups.has(key)) groups.set(key,{design,chats:[]})
      groups.get(key).chats.push(record)
    }
    for (const key of rows.keys()) if (!groups.has(key)) rows.delete(key)
    if (!groups.size) return null
    heading.hidden=!query
    recent.hidden=Boolean(query)
    recent.setAttribute('aria-expanded',String(expanded))
    results.hidden=!query && !expanded
    reconcileChildren(results,[...groups].map(([key,group])=>{
      const {folder}=group.design
      return drawRow(key,group,workspaceLabel(folder,folders))
    }))
    return section
  }
}
