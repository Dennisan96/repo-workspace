import {animateIn,prefersReducedMotion} from './motion.js'
import {animateReviewExit,reconcileChildren} from './artifact-render.js'
import {labelForHarness} from './harness-catalog.js'
import { fitDocumentDiagrams, isFlowDiagram, renderDiagram } from './diagram.js'
import { graphIcon } from './icons.js'
import { legacyChangeLabels } from './legacy-artifact.js'
import { diagramElement, documentDiagram, documentMarkdown, hydrateDocumentDiagrams } from './markdown.js'

const action=(label,className='quiet')=>{
  const button=document.createElement('button')
  button.type='button'
  button.className=className
  button.textContent=label
  return button
}

const labels={title:'Title',body:'Document body',...legacyChangeLabels}
const keyFor=({proposal,index})=>proposal+':'+index
const selectionFormat=2
const selectable=item=>item.status==='ready' || item.status==='replace'
function overlap(a,b) {
  if (a.target!==b.target || keyFor(a)===keyFor(b)) return false
  const aElement=a.label_target || a.position_target, bElement=b.label_target || b.position_target
  if (aElement && bElement) {
    return Boolean(a.position_target)===Boolean(b.position_target) &&
      ['diagram_id','kind','element_id'].every(key=>aElement[key]===bElement[key])
  }
  if (!a.range || !b.range) return true
  const [start,end]=a.range, [otherStart,otherEnd]=b.range
  if (start===end) return a.diagram_adjacent && b.diagram ? otherStart<start && start<otherEnd : otherStart<=start && start<=otherEnd
  if (otherStart===otherEnd) return b.diagram_adjacent && a.diagram ? start<otherStart && otherStart<end : start<=otherStart && otherStart<=end
  return start<otherEnd && otherStart<end
}

const linesOf=text=>text.match(/[^\n]*\n|[^\n]+$/g) || []

function markdownExcerpt(text,source,start,cache) {
  const fallback=()=>documentMarkdown.render(text)
  if (typeof source!=='string' || !Number.isInteger(start)) return fallback()
  if (!cache.has(source)) {
    /** @type {Record<string,unknown>} */
    const env={}
    const tokens=documentMarkdown.parse(source,env)
    const blocks=[]
    let container
    for (const [index,token] of tokens.entries()) {
      if (token.level!==0) continue
      if (token.nesting===-1 && container) {
        container.end=index+1
        container=null
      } else if (token.map) {
        const block={lines:token.map,start:index,end:index+1}
        blocks.push(block)
        if (token.nesting===1) container=block
      }
    }
    cache.set(source,{env,tokens,blocks,lines:linesOf(source)})
  }
  const {env,tokens,blocks,lines}=cache.get(source)
  const end=start+linesOf(text).length
  if (lines.slice(start,end).join('')!==text) return fallback()
  const touches=([first,last])=>first<end && start<last
  const excerpt=blocks.filter(block=>touches(block.lines)).flatMap(block=>tokens.slice(block.start,block.end))
  if (!excerpt.length) return fallback()
  // Include the surrounding table so a changed row renders with its headers.
  const marked=excerpt.map(token=>token.type==='tr_open' && token.map && touches(token.map)
    ? {...token,attrs:[...(token.attrs || []),['class','change-markdown-row']]} : token)
  return documentMarkdown.renderer.render(marked,documentMarkdown.options,env)
}

export function appendDiff(panel,value,kind,label,html) {
  const row=document.createElement('div')
  row.className='change-diff '+kind
  row.setAttribute('role','group')
  row.setAttribute('aria-label',label || (kind==='removed'?'Removed':'Added'))
  const sign=document.createElement('span')
  sign.className='change-sign'
  sign.setAttribute('aria-hidden','true')
  sign.textContent=kind==='removed'?'−':'+'
  const excerpt=document.createElement('div')
  excerpt.className='change-excerpt'
  if (label) {
    const caption=document.createElement('div')
    caption.className='change-diff-caption'
    caption.textContent=label
    excerpt.append(caption)
  }
  const text=Array.isArray(value)?'('+value.join(', ')+')':String(value)
  const content=document.createElement('div')
  if (html) {
    content.className='change-markdown'
    content.innerHTML=html
    hydrateDocumentDiagrams(content,{interactive:false})
    for (const table of content.querySelectorAll('table')) {
      const wrapper=document.createElement('div')
      wrapper.className='change-markdown-table'
      table.replaceWith(wrapper)
      wrapper.append(table)
    }
  } else {
    content.className='change-text'
    content.textContent=text===''?'(Empty)':text
  }
  excerpt.append(content)
  row.append(sign,excerpt)
  panel.append(row)
}

// The store splits independent edits into per-element fences. Use those
// resolved fences, since the proposal body can also contain other changes.
function appendLabelComparison(diff,item,title) {
  const {diagram_id,kind,element_id}=item.label_target
  const before=documentDiagram(item.before,diagram_id)?.diagram
  const after=documentDiagram(item.after,diagram_id)?.diagram
  if (!isFlowDiagram(before) || !isFlowDiagram(after)) return false
  const previous=diagramElement(before,kind,element_id)
  const proposed=diagramElement(after,kind,element_id)
  if (!previous || !proposed) return false
  if ('from' in previous) {
    const endpoint=id=>{
      const label=before.nodes.find(node=>node.id===id).label
      return before.nodes.some(node=>node.id!==id && node.label===label) ? label+' ('+id+')' : label
    }
    title.append(' · '+endpoint(previous.from)+(previous.style==='bidirectional'?' ↔ ':' → ')+endpoint(previous.to))
  }
  const comparison=document.createElement('div')
  comparison.className='change-label-comparison'
  const context=document.createElement('details')
  context.open=true
  context.className='change-diagram-context'
  const summary=document.createElement('summary')
  summary.textContent='Full diagrams · '+diagram_id
  const figures=document.createElement('div')
  context.append(summary,figures)
  context.ontoggle=()=>{if (context.open) fitDocumentDiagrams(figures)}
  const side=(diagram,element,change,caption)=>{
    appendDiff(comparison,element.label?.trim()?element.label:'(No label)',change,caption,null)
    const figure=renderDiagram(diagram,{interactive:false})
    figure.classList.add(change)
    const part=figure.querySelector('[data-diagram-kind="'+kind+'"][data-diagram-element="'+element_id+'"]')
    part.classList.add('change-diagram-part')
    const heading=figure.querySelector('figcaption') || document.createElement('figcaption')
    heading.textContent=caption+(diagram.title?.trim()?' · '+diagram.title:'')
    figure.prepend(heading)
    figures.append(figure)
  }
  side(before,previous,'removed',item.status==='replace'?'Current version':'Before')
  side(after,proposed,'added',item.status==='replace'?'Proposed change':'After')
  diff.append(comparison,context)
  return true
}

export function mountChangeQueue(panel,{invoke,discardProposal,getDocument,onClose,onCommit,changed,proposalActions}) {
  const heading=panel.querySelector('h2')
  const list=panel.querySelector('.change-queue-items')
  const observer=new ResizeObserver(()=>fitDocumentDiagrams(list))
  observer.observe(list)
  const feedback=panel.querySelector('.change-queue-status')
  const count=panel.querySelector('.change-queue-count')
  const acceptAll=panel.querySelector('.change-accept-all')
  const commit=panel.querySelector('.change-commit')
  const back=panel.querySelector('.change-back')
  const sourceButton=panel.querySelector('.change-source')
  const note=panel.querySelector('#revision-note')
  const olderBodies=new Map()
  const parsed=new Map()
  const groups=new Map(), cards=new Map()
  let state=null,stateDocId=null,accepted=new Set(),loading=0,busy=false,attempt=null,reviewProposals,scopedReview=false
  let showSource=false
  const currentDocId=()=>getDocument()?.doc_id || null

  function bulkChanges() {
    const ready=state?.changes.filter(item=>item.status==='ready') || []
    const selectedReplacements=state?.changes.filter(item=>item.status==='replace' && accepted.has(keyFor(item))) || []
    const superseded=new Set(ready.map(item=>item.draft_parent).filter(Boolean))
    return ready.filter(item=>!superseded.has(item.proposal) && !selectedReplacements.some(other=>overlap(item,other)))
  }

  function controls() {
    const available=bulkChanges()
    count.textContent=accepted.size ? accepted.size+' accepted for this version'
      : state?.changes.some(selectable) ? 'Select changes to commit' : ''
    acceptAll.hidden=!available.length
    acceptAll.disabled=busy
    const all=available.length && available.every(item=>accepted.has(keyFor(item)))
    acceptAll.textContent=all?(accepted.size>available.length?'Clear clean edits':'Clear selection'):'Accept all'
    const initial=state?.changes.some(item=>item.initial)
    const complete=!initial || ['title','body'].every(target=>
      state.changes.some(item=>item.target===target && accepted.has(keyFor(item))))
    commit.disabled=busy || !accepted.size || !complete
    const showNote=Boolean(accepted.size)
    const revealNote=note.parentElement.hidden && showNote
    note.parentElement.hidden=!showNote
    if (revealNote) animateIn(note.parentElement)
    note.disabled=busy
    if (!complete && accepted.size) count.textContent='Select a title and body to save the first version'
    commit.textContent=busy?'Committing…':'Commit version'
  }

  function remember() {
    if (scopedReview) return
    const docId=currentDocId()
    invoke('save_doc_review_state',{
      ...(docId ? {docId} : {}),
      patch:{reviewFormat:selectionFormat,reviewHead:state?.head ?? null,reviewAccepted:[...accepted]},
    }).catch(()=>{})
  }

  function select(item,checked) {
    // Creation must still produce a complete first document.
    const items=item.initial ? state.changes.filter(change=>change.proposal===item.proposal) : [item]
    for (const change of items) {
      if (checked) {
        for (const other of state.changes) if (overlap(change,other)) accepted.delete(keyFor(other))
        accepted.add(keyFor(change))
      }
      else accepted.delete(keyFor(change))
    }
    feedback.textContent=''
    attempt=null
    remember()
    render()
  }

  function render() {
    const doc=getDocument()
    const markdown=doc?.artifact_id==='document'
    const proposals=new Map(doc?.pending.map(proposal=>[proposal.id,proposal]) || [])
    sourceButton.hidden=!markdown || !state?.changes.some(item=>item.target==='body' && item.status!=='applied')
    sourceButton.setAttribute('aria-pressed',String(showSource))
    const changes=[...(state?.changes || [])].sort((a,b)=>
      Number(Boolean(b.draft_parent))-Number(Boolean(a.draft_parent)) || (a.draft_parent && b.draft_parent ? b.proposal-a.proposal : 0))
    const byProposal=new Map()
    for (const item of changes) {
      if (!byProposal.has(item.proposal)) byProposal.set(item.proposal,[])
      byProposal.get(item.proposal).push(item)
    }
    const liveCards=new Set()
    let newDiff=false
    const sections=[]
    for (const [id,items] of byProposal) {
      let group=groups.get(id)
      if (!group) {
        const section=document.createElement('section')
        section.className='change-group'
        const header=document.createElement('div')
        header.className='change-group-heading'
        const source=document.createElement('h3')
        const actions=document.createElement('div')
        actions.className='change-group-actions'
        const discard=action('Discard suggestion')
        discard.setAttribute('aria-label','Discard suggestion '+id)
        discard.dataset.discardProposal=id
        discard.onclick=()=>discardFromQueue(id)
        header.append(source,actions)
        section.append(header)
        group={section,header,source,actions,discard,extras:[]}
        groups.set(id,group)
      }
      const [item]=items
      const author=item.author==='citation-upkeep' ? 'Citation upkeep' : labelForHarness(item.author)
      const description=author+' · Suggestion '+id+(item.draft_parent?' · Revised draft':'')
      if (group.source.textContent!==description) group.source.textContent=description
      const proposal=proposals.get(id)
      group.discard.disabled=busy
      group.extras=proposal ? proposalActions(proposal,busy,group.extras) : []
      reconcileChildren(group.actions,[...group.extras,group.discard])
      const nodes=items.map(item=>{
        const key=keyFor(item)
        liveCards.add(key)
        let entry=cards.get(key)
        if (!entry) {
          const card=document.createElement('div')
          card.className='change-card'
          card.setAttribute('role','article')
          card.dataset.changeCard=key
          const header=document.createElement('header')
          const title=document.createElement('h4')
          const choose=action('Accept','change-accept')
          choose.dataset.changeKey=key
          const status=document.createElement('span')
          status.className='change-state'
          header.append(title,choose,status)
          const conflict=document.createElement('p')
          conflict.className='change-conflict'
          const diff=document.createElement('div')
          diff.className='change-diff-lines'
          card.append(header,conflict,diff)
          entry={card,title,choose,status,conflict,diff,inputs:[]}
          cards.set(key,entry)
        }
        const {card,title,choose,status,conflict,diff}=entry
        const label=item.label_target,position=item.position_target
        const titleText=position ? 'Node position · '+position.element_id
          : label ? (label.kind==='node'?'Node':'Edge')+' label · '+label.element_id
          : (labels[item.target] || item.target)+(item.line && !item.initial?' · Line '+item.line:'')
        const selected=accepted.has(key)
        choose.hidden=!selectable(item)
        choose.disabled=busy
        choose.setAttribute('aria-pressed',String(selected))
        const chooseText=selected?'Accepted':item.status==='replace'?'Use proposed change':'Accept'
        if (choose.textContent!==chooseText) choose.textContent=chooseText
        choose.onclick=()=>select(item,!selected)
        status.hidden=!choose.hidden
        const statusText=item.status==='applied'?'Already in document':'Needs revision'
        if (status.textContent!==statusText) status.textContent=statusText
        const overlaps=selectable(item) && changes.some(other=>selectable(other) && overlap(item,other))
        const conflictText=item.status==='conflict'
          ? label || position ? 'The diagram element changed or is missing. Revise this suggestion against the current version.'
            : 'The current version also changes nearby text. Ask the agent to update this suggestion against the latest version.'
          : overlaps ? 'Overlaps another suggestion. Choose which edit to commit.' : ''
        conflict.hidden=!conflictText
        if (conflict.textContent!==conflictText) conflict.textContent=conflictText
        const before=item.status==='conflict' && item.base_version!==doc?.version
          ? olderBodies.get(item.base_version) : doc?.fields.body
        const after=proposals.get(item.proposal)?.edits.find(edit=>edit.target===item.target)?.value
        const inputs=[markdown,showSource,before,after,item.before,item.after,item.status,item.line,item.proposed_start,
          item.target,item.draft_before,JSON.stringify(item.draft_diff),titleText,label?.diagram_id]
        if (inputs.some((value,index)=>value!==entry.inputs[index])) {
          entry.inputs=inputs
          newDiff=true
          diff.replaceChildren()
          title.textContent=titleText
          renderDiff(diff,item,{markdown,before,after,title})
        }
        return card
      })
      reconcileChildren(group.section,[group.header,...nodes])
      sections.push(group.section)
    }
    reconcileChildren(list,sections)
    for (const id of groups.keys()) if (!byProposal.has(id)) groups.delete(id)
    for (const key of cards.keys()) if (!liveCards.has(key)) cards.delete(key)
    if (newDiff) fitDocumentDiagrams(list)
    controls()
  }

  function renderDiff(diff,item,{markdown,before,after,title}) {
    let beforeHtml,afterHtml
    if (markdown && !showSource && item.target==='body' && item.status!=='applied') {
      if (item.label_target && appendLabelComparison(diff,item,title)) return
      beforeHtml=markdownExcerpt(item.before,before,item.line-1,parsed)
      afterHtml=markdownExcerpt(item.after,after,item.proposed_start,parsed)
    }
    if (item.draft_diff) {
      if (!item.draft_diff.length) {
        const note=document.createElement('p')
        note.className='change-carried-forward'
        note.textContent='Carried forward from the preview'
        diff.append(note)
      }
      for (const change of item.draft_diff) {
        const renderBody=markdown && !showSource && item.target==='body'
        if (change.before!=='') appendDiff(diff,change.before,'removed',null,
          renderBody && markdownExcerpt(change.before,item.draft_before,change.start,parsed))
        if (change.after!=='') appendDiff(diff,change.after,'added',null,
          renderBody && markdownExcerpt(change.after,after,change.proposed_start,parsed))
      }
    } else if (item.status==='replace') {
      appendDiff(diff,item.before,'removed','Current version',beforeHtml)
      appendDiff(diff,item.after,'added','Proposed change',afterHtml)
    } else if (item.status!=='applied') {
      if(item.before!=='')appendDiff(diff,item.before,'removed',null,beforeHtml)
      if(item.after!=='')appendDiff(diff,item.after,'added',null,afterHtml)
    }
  }

  async function discardFromQueue(id) {
    if (busy) return
    const restoreFocus=document.activeElement?.getAttribute('data-discard-proposal')===String(id)
    busy=true
    feedback.textContent=''
    render()
    changed()
    try {
      await discardProposal(id)
      if (!state) return
      const group=groups.get(id)?.section
      if (group) {
        if (restoreFocus || group.contains(document.activeElement)) heading.focus({preventScroll:true})
        if (!prefersReducedMotion()) await animateReviewExit(group).finished.catch(()=>{})
      }
      attempt=null
      if (!getDocument()?.pending.length) {
        state=null
        accepted.clear()
        if (!panel.hidden) onClose(true)
        return
      }
      state.changes=state.changes.filter(item=>item.proposal!==id)
      accepted=new Set([...accepted].filter(key=>!key.startsWith(id+':')))
      render()
      await load()
      remember()
      feedback.textContent ||= 'Suggestion '+id+' discarded.'
    } catch(error) {
      feedback.textContent=error.message || String(error)
    } finally {
      busy=false
      render()
      changed()
      if (restoreFocus && !panel.hidden && document.activeElement===document.body) {
        const focus=list.querySelector('[data-discard-proposal="'+id+'"]') || heading
        focus.focus({preventScroll:true})
      }
    }
  }

  async function load() {
    const sequence=++loading
    list.setAttribute('aria-busy','true')
    try {
      const doc=getDocument()
      const docId=doc?.doc_id || null
      const latest=await invoke('list_changes')
      if (sequence!==loading || panel.hidden) return
      if (doc?.artifact_id==='document') {
        const missing=new Set(latest.changes.filter(item=>item.target==='body' && item.status==='conflict'
          && item.base_version && item.base_version!==doc.version && !olderBodies.has(item.base_version))
          .map(item=>item.base_version))
        const previous=await Promise.all([...missing].map(async version=>{
          const body=await invoke('read_version',{version}).then(snapshot=>snapshot.fields.body).catch(()=>null)
          return [version,body]
        }))
        if (sequence!==loading || panel.hidden) return
        for (const [version,body] of previous) olderBodies.set(version,body)
      }
      if (!state || state.head!==latest.head || stateDocId!==docId) {
        const saved=await invoke('read_doc_review_state',docId ? {docId} : {}).catch(()=>null)
        if (sequence!==loading || panel.hidden) return
        accepted=new Set((!scopedReview || reviewProposals) && saved?.reviewFormat===selectionFormat && saved.reviewHead===latest.head ? (saved.reviewAccepted || []) : [])
        attempt=null
        stateDocId=docId
      }
      const available=new Set(latest.changes.filter(selectable).map(keyFor))
      accepted=new Set([...accepted].filter(key=>available.has(key)))
      state=latest
      if (reviewProposals) {
        const candidates=state.changes.filter(item=>reviewProposals.has(item.proposal) && item.status==='ready')
        const previous=state.changes.filter(item=>reviewProposals.has(item.proposal) && accepted.has(keyFor(item)))
        accepted=new Set(previous.map(keyFor))
        for (const item of candidates) {
          if (!candidates.some(other=>overlap(item,other)) && !previous.some(other=>overlap(item,other))) {
            accepted.add(keyFor(item))
          }
        }
        reviewProposals=null
        attempt=null
      }
      parsed.clear()
      render()
      if (!feedback.textContent || feedback.textContent==='Loading changes…' || feedback.textContent==='No incoming changes.') {
        feedback.textContent=latest.changes.length ? '' : 'No incoming changes.'
      }
    } catch(error) {
      if (sequence===loading && !panel.hidden) feedback.textContent=error.message || String(error)
    } finally {
      if (sequence===loading) list.removeAttribute('aria-busy')
    }
  }

  sourceButton.onclick=()=>{
    const top=list.getBoundingClientRect().top
    const first=[...list.querySelectorAll('.change-card')].find(card=>card.getBoundingClientRect().bottom>top)
    const offset=first?.getBoundingClientRect().top
    showSource=!showSource
    render()
    if (first) {
      const current=list.querySelector('[data-change-card="'+first.dataset.changeCard+'"]')
      if (current) list.scrollTop+=current.getBoundingClientRect().top-offset
    }
  }
  list.onclick=event=>{
    const link=event.target.closest('a')
    if (!link) return
    event.preventDefault()
    if (/^https?:\/\//i.test(link.getAttribute('href'))) {
      invoke('open_link',{url:link.href}).catch(error=>{feedback.textContent=String(error)})
    }
  }
  acceptAll.onclick=()=>{
    const available=bulkChanges()
    const all=available.every(item=>accepted.has(keyFor(item)))
    const alternatives=available.filter(item=>available.some(other=>overlap(item,other)))
    if (all) for (const item of available) accepted.delete(keyFor(item))
    else {
      for (const item of available) {
        if (alternatives.includes(item)) continue
        for (const other of state.changes) if (overlap(item,other)) accepted.delete(keyFor(other))
        accepted.add(keyFor(item))
      }
      if (alternatives.length) feedback.textContent='Choose one edit in each overlapping section. Other changes are accepted.'
    }
    attempt=null
    remember()
    render()
  }
  note.oninput=()=>{attempt=null}
  commit.onclick=async()=>{
    if(commit.disabled)return
    const picks=state.changes.filter(item=>accepted.has(keyFor(item))).map(({proposal,index,status})=>
      status==='replace'?{proposal,index,replace:true}:{proposal,index})
    const revisionNote=note.value.trim()
    attempt ||= {head:state.head,operation:crypto.randomUUID(),picks,...(revisionNote?{revisionNote}:{})}
    busy=true
    feedback.textContent=''
    render()
    changed()
    let version
    try {
      const docId=currentDocId()
      version=await invoke('commit_changes',attempt)
      note.value=''
      accepted.clear()
      attempt=null
      await invoke('save_doc_review_state',{
        ...(docId ? {docId} : {}),
        patch:{reviewHead:null,reviewAccepted:[]},
      }).catch(()=>{})
      await onCommit(version)
    } catch(error) {
      const message=error.message || String(error)
      feedback.textContent=version ? 'Version '+version+' saved. Could not reload the document. '+message : message
      await load()
    } finally {
      busy=false
      render()
      changed()
    }
  }
  back.onclick=()=>onClose()
  back.prepend(graphIcon('arrow'))
  return {
    dispose:()=>observer.disconnect(),
    get open(){return !panel.hidden},
    get busy(){return busy},
    show(proposals,focusTarget){
      if (panel.hidden) feedback.textContent='Loading changes…'
      reviewProposals=proposals?.length ? new Set(proposals) : null
      if (scopedReview || reviewProposals || stateDocId!==currentDocId() || state?.head!==getDocument()?.version) {
        state=null
        accepted.clear()
        attempt=null
      }
      scopedReview=Boolean(reviewProposals)
      panel.hidden=false
      render()
      const focus=focusTarget || heading
      focus.focus({preventScroll:true})
      void load()
    },
    hide(){
      panel.hidden=true
      loading++
      list.removeAttribute('aria-busy')
      reviewProposals=null
      if (scopedReview) {
        state=null
        accepted.clear()
        attempt=null
        scopedReview=false
      }
    },
    reset(){
      panel.hidden=true
      loading++
      accepted.clear()
      attempt=null
      reviewProposals=null
      scopedReview=false
      state=null
      stateDocId=null
      note.value=''
      showSource=false
      olderBodies.clear()
      parsed.clear()
      groups.clear()
      cards.clear()
      list.removeAttribute('aria-busy')
      list.replaceChildren()
      feedback.textContent=''
      controls()
    },
    sync(){if(!panel.hidden && !busy)void load()},
  }
}
