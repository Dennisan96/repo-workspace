import {part} from './dom.js'
import {citationKey} from './document-citations.js'
import {skeletonRows} from './motion.js'

const outcomes={
  repaired:'Source updated automatically',
  proposed:'Correction staged in Changes',
  historical:'Historical source retained',
  unresolved:'Original source retained',
}

export function mountCitationSourceActivity(details,invoke) {
  const content=details.querySelector('div')
  let source, request=0
  const isOpen=()=>details.open && !details.closest('dialog:not([open])')

  async function read() {
    if (!source || !isOpen()) return
    const current=++request
    const {docId,version,href,label}=source
    content.replaceChildren(part('p','','Loading source activity…'),...skeletonRows(2))
    try {
      const {entries}=await invoke('read_citation_upkeep_history',{docId,version})
      if (current!==request || !isOpen()) return
      const matches=entries.filter(entry=>citationKey(entry.href,entry.label)===citationKey(href,label))
      if (!matches.length) {
        content.textContent='No automatic updates recorded for this source in version '+version+'.'
        return
      }
      const list=part('ul','citation-activity-list','')
      for (const entry of matches) {
        const item=part('li','','')
        item.append(part('strong','',outcomes[entry.status] || 'Source checked'))
        if (entry.reason) item.append(part('p','',entry.reason))
        const date=new Date(entry.checkedAt)
        if (Number.isFinite(date.getTime())) {
          const time=part('time','',date.toLocaleString([], {dateStyle:'medium',timeStyle:'short'}))
          time.setAttribute('datetime',date.toISOString())
          item.append(time)
        }
        if (entry.status==='repaired' && entry.previousHref) {
          item.append(part('p','','Open the previous version in Version history to see its captured source.'))
        }
        list.append(item)
      }
      content.replaceChildren(list)
    } catch {
      if (current!==request || !isOpen()) return
      const retry=part('button','quiet citation-action','Retry')
      retry.type='button'
      retry.onclick=read
      content.replaceChildren(part('p','','Could not load source activity.'),retry)
    }
  }
  details.ontoggle=()=>{if (details.open) void read(); else request++}
  return (viewed,href,label)=>{
    request++
    source=viewed?.allowCheck && href ? {docId:viewed.docId,version:viewed.version,href,label} : null
    details.hidden=!source
    details.open=false
    content.replaceChildren()
  }
}
