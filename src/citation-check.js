import { part } from './dom.js'
import { citationId, citationKey, generatedSourceLocation } from './document-citations.js'
import { mountCitationSourceActivity } from './citation-source-activity.js'
import { animateIn, skeletonRows } from './motion.js'
import './citation-check.css'

const statusLabels={
  current:'Current',
  moved:'Moved',
  changed:'Changed',
  ambiguous:'Ambiguous',
  missing:'Missing',
  unavailable:'Unavailable',
}
const needsAttention=({status})=>status!=='current' && status!=='moved'
const rangeLabel=(start,end)=>start===end ? 'Line '+start : 'Lines '+start+'–'+end

function excerpt(label,range) {
  const figure=part('figure','citation-excerpt','')
  const location=rangeLabel(range.startLine,range.endLine)
  const caption=part('figcaption','',label)
  caption.append(part('span','citation-location',location))
  const code=part('pre','',range.text)
  code.tabIndex=0
  code.setAttribute('aria-label',label+', '+location.toLowerCase())
  figure.append(caption,code)
  return figure
}

function citationItem(citation,number) {
  const item=document.createElement('li')
  const details=document.createElement('details')
  const summary=part('summary','citation-check-row','')
  const location=generatedSourceLocation(citation.label) || citation.path || citation.label || citation.href
  const label=part('span','citation-check-label',(number ? number+' · ' : '')+location)
  const status=part('span','citation-check-state',statusLabels[citation.status] || statusLabels.unavailable)
  if (needsAttention(citation)) status.classList.add('citation-needs-attention')
  summary.append(label,status)
  details.append(summary)
  const body=part('div','citation-check-detail','')
  if (citation.label && citation.label!==location && !number) body.append(part('p','',citation.label))
  if (citation.reason) body.append(part('p','',citation.reason))
  if (citation.status==='ambiguous' && !citation.reason) {
    body.append(part('p','','More than one passage matches the captured code.'))
  }
  if (citation.original) body.append(excerpt('Captured code',citation.original))
  if (citation.current && citation.status!=='ambiguous') {
    const label=citation.status==='changed' ? 'Current code at captured location' : 'Current code'
    body.append(excerpt(label,citation.current))
  }
  if (!citation.original && (!citation.current || citation.status==='ambiguous')) {
    body.append(part('p','','No excerpts available.'))
  }
  details.append(body)
  item.append(details)
  return item
}

function summarize(citations,attention) {
  const count=citations.length
  if (!count) return 'No code citations in this version.'
  const moved=citations.filter(citation=>citation.status==='moved').length
  const matched=count-attention
  const movedNote=moved ? ' ('+moved+' moved)' : ''
  if (attention) return attention+' '+(attention===1?'needs':'need')+' review'+
    (matched ? ' · '+matched+' matching'+movedNote : '')
  return (count===1 ? '1 source matches' : 'All '+count+' sources match')+movedNote+'.'
}

function previewExcerpt(text,start,end) {
  const lines=text.split(/\r?\n/)
  if (lines.at(-1)==='') lines.pop()
  const from=Math.max(0,start-2), to=Math.min(lines.length,end+1,from+7)
  const excerpt=lines.slice(from,to).map(line=>line.length>200 ? line.slice(0,200)+'…' : line)
  if (to<end) excerpt.push('…')
  return excerpt.join('\n')
}

function reserveContent(panel,count,status) {
  const content=part('div','citation-popover-content','')
  const loading=part('div','citation-popover-loading','')
  loading.append(...skeletonRows(count))
  const [, ...children]=panel.children
  content.append(...children)
  status.after(loading)
  panel.append(content)
  return {content,loading}
}

export function mountCitationCheck(root,invoke,showEvidence,signal) {
  const $=id=>root.querySelector('#'+id)
  const button=$('check-citations'), checkPanel=$('citation-check'), preview=$('citation-preview')
  const readingPane=root.querySelector('.scroll')
  const checkHeading=$('citation-check-heading'), checkStatus=$('citation-check-status')
  const results=$('citation-check-results'), disclosure=$('citation-check-content')
  const retry=$('citation-check-retry')
  const previewHeading=$('citation-preview-heading'), previewCode=$('citation-preview-code')
  const previewStatus=$('citation-preview-status'), openEvidence=$('citation-preview-open')
  const previewVersion=$('citation-preview-version')
  const checkSource=$('citation-preview-check')
  const sourceActivity=mountCitationSourceActivity($('citation-source-activity'),invoke)
  const checkSlot=reserveContent(checkPanel,5,checkStatus)
  const previewSlot=reserveContent(preview,4,previewStatus)
  let target, active

  function position() {
    if (!active) return
    const {trigger,panel}=active
    const anchor=trigger.getBoundingClientRect(), pane=readingPane.getBoundingClientRect()
    const left=Math.max(0,pane.left), right=Math.min(innerWidth,pane.right)
    const top=Math.max(0,pane.top), bottom=Math.min(innerHeight,pane.bottom)
    const gap=7
    if (!trigger.isConnected || !anchor.width || anchor.bottom<=top || anchor.top>=bottom) {
      close(panel.contains(document.activeElement))
      return
    }
    panel.style.maxWidth=Math.max(0,right-left-gap*2)+'px'
    const below=bottom-anchor.bottom-gap*2, above=anchor.top-top-gap*2
    const width=right-left, height=bottom-top
    // Scrolling or changing the contents never changes the attachment side.
    if (!active.viewport || Math.abs(width-active.viewport.width)>=16 || Math.abs(height-active.viewport.height)>=16) {
      const reserved=parseFloat(getComputedStyle(panel).getPropertyValue('--citation-popover-height'))
      active.placeBelow=reserved<=below || below>=above
      active.viewport={width,height}
    }
    const {placeBelow}=active
    panel.style.maxHeight=Math.max(0,placeBelow ? below : above)+'px'
    panel.style.left=Math.max(left+gap,Math.min(anchor.left,right-panel.offsetWidth-gap))+'px'
    panel.style.top=(placeBelow ? anchor.bottom+gap : anchor.top-gap-panel.offsetHeight)+'px'
  }

  function restore({trigger,passage,viewed}) {
    if (viewed?.docId!==target?.docId ||
      !trigger.isConnected || !trigger.getClientRects().length) return
    trigger.focus({preventScroll:true})
    if (passage && root.contains(passage.commonAncestorContainer)) {
      const selection=document.getSelection()
      selection.removeAllRanges()
      selection.addRange(passage)
    }
  }

  function close(focus=false) {
    if (!active) return
    const previous=active
    active=null
    animateIn(previous.panel,null)
    previous.panel.hidden=true
    previous.trigger.setAttribute('aria-expanded','false')
    if (previous.panel===preview) {
      previewCode.textContent=''
      openEvidence.onclick=null
      checkSource.onclick=null
      sourceActivity(null)
    } else {
      results.replaceChildren()
    }
    if (focus) restore(previous)
  }

  function open(trigger,panel,heading) {
    if (active?.trigger===trigger) {
      close(true)
      return null
    }
    close()
    const selection=document.getSelection()
    const passage=!selection.isCollapsed && readingPane.contains(selection.anchorNode) &&
      readingPane.contains(selection.focusNode) ? selection.getRangeAt(0).cloneRange() : null
    active={trigger,panel,passage,pending:false,viewed:target}
    trigger.setAttribute('aria-expanded','true')
    panel.hidden=false
    const slot=panel===checkPanel ? checkSlot : previewSlot
    slot.content.scrollTop=0
    slot.loading.hidden=false
    const opened=active
    position()
    if (active!==opened) return null
    animateIn(panel)
    heading.focus({preventScroll:true})
    return opened
  }

  async function check() {
    const opened=active
    if (opened?.panel!==checkPanel || opened.pending) return
    const {docId,version,citations:sourceMap}=opened.viewed
    opened.pending=true
    retry.setAttribute('aria-disabled','true')
    disclosure.hidden=true
    checkSlot.loading.hidden=false
    checkStatus.textContent='Checking sources…'
    position()
    try {
      const result=await invoke('check_citations',{docId,version})
      if (active!==opened) return
      if (docId!==result.docId || version!==result.version || !Array.isArray(result.citations)) {
        throw new Error('The check returned an unexpected result for this version.')
      }
      const unique=new Map()
      for (const citation of result.citations) {
        const key=citationKey(citation.href,citation.label)
        if (!unique.has(key)) unique.set(key,citation)
      }
      const citations=[...unique.values()]
      const attention=citations.filter(needsAttention)
      const matching=citations.filter(citation=>!needsAttention(citation))
      results.replaceChildren(...[...attention,...matching].map(citation=>
        citationItem(citation,sourceMap.numbers.get(citationKey(citation.href,citation.label)))))
      disclosure.open=false
      disclosure.hidden=!citations.length
      $('citation-check-disclosure').textContent='View '+citations.length+' '+(citations.length===1?'result':'results')
      checkStatus.textContent=summarize(citations,attention.length)
      retry.textContent='Check again'
    } catch (error) {
      if (active!==opened) return
      checkStatus.textContent='Could not check sources. '+(error?.message || String(error))
      retry.textContent='Retry'
    } finally {
      if (active===opened) {
        opened.pending=false
        checkSlot.loading.hidden=true
        retry.removeAttribute('aria-disabled')
        retry.hidden=false
        position()
      }
    }
  }

  async function comparePreview(opened,href,label) {
    if (active!==opened || checkSource.getAttribute('aria-disabled')==='true') return
    checkSource.setAttribute('aria-disabled','true')
    previewStatus.textContent='Checking source…'
    const {docId,version}=opened.viewed
    let message='Could not verify these lines against the working tree.'
    try {
      const result=await invoke('check_citations',{docId,version,sourceLabel:label})
      if (result.docId===docId && result.version===version) {
        const key=citationKey(href,label)
        const row=result.citations.find(item=>citationKey(item.href,item.label)===key)
        if (row?.status==='moved' && row.current) {
          message='Moved to '+rangeLabel(row.current.startLine,row.current.endLine).toLowerCase()+'.'
        } else if (row?.status==='current') {
          message='Matches the working tree.'
        } else if (row?.status==='changed') {
          message='The code at this location has changed.'
        } else if (row?.reason) {
          message=row.reason
        }
      }
    } catch {
      // The immutable excerpt remains readable if the comparison is unavailable.
    }
    if (active===opened) {
      previewStatus.textContent=message
      checkSource.removeAttribute('aria-disabled')
      position()
    }
  }

  async function showPreview(opened) {
    if (active!==opened || opened.pending) return
    opened.pending=true
    const {viewed,href,label}=opened
    const id=citationId(href)
    const docId=viewed?.docId
    sourceActivity(viewed,href,label)
    const permalink=/^https?:\/\//i.test(href)
    function recover(message) {
      previewStatus.textContent=message
      openEvidence.textContent=permalink ? 'Open permalink' : 'Retry'
      openEvidence.hidden=false
      openEvidence.onclick=async()=>{
        if (active!==opened || opened.pending) return
        if (!permalink) return showPreview(opened)
        try {
          await invoke('open_link',{url:href})
          if (active===opened) close(true)
        } catch (error) {
          if (active===opened) previewStatus.textContent=error.message || String(error)
        }
      }
    }
    previewStatus.hidden=false
    previewStatus.textContent='Opening source…'
    previewSlot.loading.hidden=false
    openEvidence.setAttribute('aria-disabled','true')
    checkSource.setAttribute('aria-disabled','true')
    position()
    try {
      const result=id ? await invoke('open_code_evidence',{id})
        : await invoke('open_code_citation',{href,label,docId})
      if (active!==opened) return
      if (!result.evidence) {
        recover('This source is unavailable locally.')
        return
      }
      const {source,startLine,endLine}=result.evidence
      previewHeading.textContent=source.path+':'+(startLine===endLine ? startLine : startLine+'–'+endLine)
      previewCode.textContent=previewExcerpt(source.text,startLine,endLine)
      previewCode.hidden=false
      previewStatus.textContent=result.notice || 'Showing captured code.'
      previewStatus.hidden=false
      openEvidence.textContent='Open code evidence'
      openEvidence.onclick=()=>{
        if (active!==opened || opened.pending) return
        close(true)
        showEvidence(result,label,()=>restore(opened),viewed,href)
      }
      openEvidence.hidden=false
    } catch (error) {
      if (active!==opened) return
      recover(error.message || String(error))
    } finally {
      if (active===opened) {
        opened.pending=false
        previewSlot.loading.hidden=true
        openEvidence.removeAttribute('aria-disabled')
        checkSource.removeAttribute('aria-disabled')
        position()
      }
    }
  }

  button.onclick=()=>{
    if (!target?.allowCheck) return
    checkHeading.textContent='Sources · Version '+target.version
    disclosure.hidden=retry.hidden=true
    checkStatus.textContent=''
    if (open(button,checkPanel,checkHeading)) void check()
  }
  retry.onclick=check
  $('citation-check-close').onclick=()=>close(true)
  $('citation-preview-close').onclick=()=>close(true)

  const sourceTrigger=event=>event.target instanceof Element && event.target.closest('#body [data-source-number]')
  root.addEventListener('click',event=>{
    const trigger=sourceTrigger(event)
    if (!trigger) return
    event.preventDefault()
    event.stopPropagation()
    if (active?.trigger===trigger) {close(true);return}
    previewHeading.textContent=trigger.dataset.sourceLocation
    previewCode.hidden=previewStatus.hidden=openEvidence.hidden=true
    previewVersion.hidden=true
    const opened=open(trigger,preview,previewHeading)
    if (opened) {
      const href=trigger.getAttribute('href'), label=trigger.textContent
      Object.assign(opened,{href,label})
      checkSource.hidden=!opened.viewed?.allowCheck
      checkSource.onclick=()=>void comparePreview(opened,href,label)
      void showPreview(opened)
    }
  },{capture:true,signal})

  const isControl=event=>event.target instanceof Element &&
    (sourceTrigger(event) || event.target.closest('#check-citations,.citation-popover'))
  root.addEventListener('pointerdown',event=>{
    if (isControl(event)) event.stopPropagation()
  },{capture:true,signal})
  root.addEventListener('mousedown',event=>{
    if (sourceTrigger(event) || event.target===button ||
      (active?.passage && event.target instanceof Element && event.target.closest('.citation-popover button,.citation-popover summary'))) {
      event.preventDefault()
    }
  },{signal})
  document.addEventListener('pointerdown',event=>{
    if (active && (!root.contains(event.target) || !isControl(event))) close()
  },{capture:true,signal})
  document.addEventListener('keydown',event=>{
    if (active && event.key==='Escape' && !document.querySelector('dialog[open]')) {
      event.preventDefault()
      event.stopPropagation()
      close(true)
    } else if (root.contains(event.target) && event.key===' ' && event.target instanceof HTMLElement && sourceTrigger(event)) {
      event.preventDefault()
      if (!event.repeat) event.target.click()
    }
  },{capture:true,signal})
  readingPane.addEventListener('scroll',position,{signal})
  window.addEventListener('resize',position,{signal})
  const resize=new ResizeObserver(position)
  resize.observe(readingPane)
  signal.addEventListener('abort',()=>{
    resize.disconnect()
    close()
  },{once:true})

  return {
    close,
    sync(viewed) {
      if (active && (viewed?.docId!==target?.docId || !active.trigger.isConnected ||
        (!viewed?.allowCheck && active.viewed?.allowCheck))) close()
      target=viewed
      if (active?.panel===preview) {
        previewVersion.hidden=active.viewed.version===viewed.version
        previewVersion.textContent='Source from version '+active.viewed.version
        position()
      }
      button.hidden=!viewed?.allowCheck
      if (viewed?.allowCheck) {
        const count=viewed.citations.count
        button.textContent=count ? count+' '+(count===1?'source':'sources') : 'Check sources'
      }
    },
    get target() {return target},
  }
}
