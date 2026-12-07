import { part } from './dom.js'
import { citationId, citationKey, parseGeneratedCitation } from './document-citations.js'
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
  const parsed=parseGeneratedCitation(citation.label)
  const location=parsed?.location || citation.path || citation.label || citation.href
  const display=parsed?.summary ? parsed.summary+' · '+location : location
  const label=part('span','citation-check-label',(number ? number+' · ' : '')+display)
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

export function mountCitationCheck(root,invoke,codeEvidence,signal) {
  const $=id=>root.querySelector('#'+id)
  const button=$('check-citations'), checkPanel=$('citation-check')
  const preview=$('citation-preview')
  const readingPane=root.querySelector('.scroll')
  const checkHeading=$('citation-check-heading'), checkStatus=$('citation-check-status')
  const results=$('citation-check-results'), disclosure=$('citation-check-content')
  const retry=$('citation-check-retry')
  const previewHeading=$('citation-preview-heading'), previewCode=$('citation-preview-code')
  const previewStatus=$('citation-preview-status'), openEvidence=$('citation-preview-open')
  const previewVersion=$('citation-preview-version')
  const previewSummary=$('citation-preview-summary')
  const checkSource=$('citation-preview-check')
  const sourceActivity=mountCitationSourceActivity($('citation-source-activity'),invoke)
  const checkSlot=reserveContent(checkPanel,5,checkStatus)
  const previewSlot=reserveContent(preview,4,previewStatus)
  let target, active, restoringFocus=false
  let expandedCluster=null, pinnedCluster=false, expandTimer=0, collapseTimer=0

  function clearClusterTimers() {
    if (expandTimer) { clearTimeout(expandTimer); expandTimer=0 }
    if (collapseTimer) { clearTimeout(collapseTimer); collapseTimer=0 }
  }

  function clearClusterLayout(cluster) {
    if (!cluster) return
    const tray=cluster.querySelector('.citation-tray')
    cluster.classList.remove('is-measuring','is-ready','is-expanded')
    cluster.removeAttribute('data-flow-dir')
    cluster.style.removeProperty('--rest-w')
    cluster.style.removeProperty('--rest-h')
    cluster.style.removeProperty('--flow-y-sign')
    if (tray) {
      tray.style.left=''
      tray.style.top=''
      tray.style.width=''
      tray.style.maxWidth=''
      tray.style.maxHeight=''
      tray.style.overflowY=''
      tray.style.transformOrigin=''
    }
    cluster.dispatchEvent(new CustomEvent('citation-layout',{bubbles:true}))
  }

  function clusterAnchorRect(cluster) {
    const anchor=cluster.querySelector('.citation-anchor')
    return (anchor || cluster).getBoundingClientRect()
  }

  function positionCluster(cluster) {
    if (!cluster || !cluster.isConnected) {
      collapseCluster(true)
      return false
    }
    const tray=cluster.querySelector('.citation-tray')
    if (!tray) return false
    const anchor=clusterAnchorRect(cluster)
    const pane=readingPane.getBoundingClientRect()
    const paneLeft=Math.max(8,pane.left+10)
    const paneRight=Math.min(innerWidth-8,pane.right-10)
    const paneTop=Math.max(8,pane.top+8)
    const paneBottom=Math.min(innerHeight-8,pane.bottom-8)
    if (!anchor.width || anchor.bottom<=paneTop-8 || anchor.top>=paneBottom+8) {
      collapseCluster(true)
      return false
    }
    const single=cluster.classList.contains('citation-single')
    const maxWidth=Math.max(150,Math.min(390,paneRight-paneLeft))
    const maxHeight=Math.max(120,Math.min(340,paneBottom-paneTop))
    tray.style.width=''
    tray.style.maxWidth=maxWidth+'px'
    tray.style.maxHeight=maxHeight+'px'
    tray.style.overflowY=''
    if (tray.scrollHeight>maxHeight) tray.style.overflowY='auto'
    const width=tray.offsetWidth
    const height=tray.offsetHeight
    const gap=5
    const left=Math.max(paneLeft,Math.min(anchor.left-6,paneRight-width))
    let top, flowUp=false
    if (single) {
      top=Math.max(paneTop,Math.min(anchor.top+anchor.height/2-height/2,paneBottom-height))
    } else {
      const below=paneBottom-anchor.bottom-gap
      const above=anchor.top-paneTop-gap
      flowUp=height>below && above>below
      top=flowUp
        ? Math.max(paneTop,anchor.top-gap-height)
        : Math.min(paneBottom-height,anchor.bottom+gap)
    }
    const originX=Math.max(10,Math.min(width-10,anchor.left+anchor.width/2-left))
    const originY=single ? Math.round(height/2) : flowUp ? height : 0
    cluster.style.setProperty('--flow-y-sign',flowUp ? '-1' : '1')
    cluster.dataset.flowDir=flowUp ? 'up' : 'down'
    tray.style.left=Math.round(left)+'px'
    tray.style.top=Math.round(top)+'px'
    tray.style.transformOrigin=Math.round(originX)+'px '+originY+'px'
    return true
  }

  function isClusterHeldOpen(cluster) {
    return Boolean(cluster && document.activeElement && cluster.contains(document.activeElement))
  }

  function collapseCluster(immediate=false) {
    clearClusterTimers()
    if (!expandedCluster) return
    const cluster=expandedCluster
    expandedCluster=null
    pinnedCluster=false
    if (immediate) {
      clearClusterLayout(cluster)
      return
    }
    cluster.classList.remove('is-expanded')
    setTimeout(()=>{
      if (expandedCluster!==cluster) clearClusterLayout(cluster)
    },190)
  }

  function scheduleCollapse(cluster) {
    if (!cluster || cluster!==expandedCluster || pinnedCluster || isClusterHeldOpen(cluster)) return
    if (collapseTimer) clearTimeout(collapseTimer)
    collapseTimer=setTimeout(()=>{
      collapseTimer=0
      if (expandedCluster===cluster && !pinnedCluster && !isClusterHeldOpen(cluster) && !cluster.matches(':hover')) {
        collapseCluster(false)
      }
    },200)
  }

  function expandCluster(cluster,{pinned=false}={}) {
    if (!cluster || !cluster.isConnected) return
    clearClusterTimers()
    if (expandedCluster && expandedCluster!==cluster) collapseCluster(true)
    const alreadyExpanded=expandedCluster===cluster && cluster.classList.contains('is-expanded')
    expandedCluster=cluster
    if (pinned) pinnedCluster=true
    if (alreadyExpanded) {
      positionCluster(cluster)
      return
    }
    if (cluster.classList.contains('citation-single') && !cluster.classList.contains('is-ready')) {
      const rest=cluster.getBoundingClientRect()
      if (rest.width) cluster.style.setProperty('--rest-w',rest.width+'px')
      if (rest.height) cluster.style.setProperty('--rest-h',rest.height+'px')
    }
    const tray=cluster.querySelector('.citation-tray')
    if (!tray) return
    cluster.classList.add('is-measuring')
    const ok=positionCluster(cluster)
    cluster.classList.remove('is-measuring')
    if (!ok) return
    cluster.classList.add('is-ready')
    // Commit folded state before expanding so CSS transitions animate cleanly.
    void tray.offsetWidth
    cluster.classList.add('is-expanded')
    cluster.dispatchEvent(new CustomEvent('citation-layout',{bubbles:true}))
  }

  function position() {
    if (expandedCluster) positionCluster(expandedCluster)
    if (!active) return
    const {trigger,panel}=active
    const anchor=(active.anchor || trigger).getBoundingClientRect(), pane=readingPane.getBoundingClientRect()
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

  function capturePassage() {
    const selection=document.getSelection()
    return !selection.isCollapsed && readingPane.contains(selection.anchorNode) &&
      readingPane.contains(selection.focusNode) ? selection.getRangeAt(0).cloneRange() : null
  }

  function restore({trigger,passage,viewed}) {
    if (viewed?.docId!==target?.docId ||
      !trigger.isConnected || !trigger.getClientRects().length) return
    const cluster=trigger.closest('.citation-cluster')
    if (cluster && !cluster.classList.contains('citation-single')) expandCluster(cluster)
    // Closing a single source should focus its inline marker without reopening the tray.
    restoringFocus=true
    trigger.focus({preventScroll:true})
    restoringFocus=false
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
    if (previous.panel===preview) sourceActivity(null)
    results.replaceChildren()
    if (focus) restore(previous)
  }

  function open(trigger,panel,heading,anchor=trigger) {
    if (active?.trigger===trigger) {
      close(true)
      return null
    }
    close()
    active={trigger,panel,anchor,passage:capturePassage(),pending:false,viewed:target}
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

  async function checkSingleSource(viewed,href,label) {
    const {docId,version}=viewed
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
    return message
  }

  async function comparePreview(opened,href,label) {
    if (active!==opened || checkSource.getAttribute('aria-disabled')==='true') return
    checkSource.setAttribute('aria-disabled','true')
    previewStatus.textContent='Checking source…'
    const message=await checkSingleSource(opened.viewed,href,label)
    if (active===opened) {
      previewStatus.textContent=message
      checkSource.removeAttribute('aria-disabled')
      position()
    }
  }

  async function showPreview(opened) {
    if (active!==opened || opened.pending) return
    opened.pending=true
    const {viewed,source:entry,siblings}=opened
    const {href,label}=entry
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
      previewSummary.textContent=result.evidence.summary || entry.summary
      previewSummary.hidden=!previewSummary.textContent
      previewCode.textContent=previewExcerpt(source.text,startLine,endLine)
      previewCode.hidden=false
      previewStatus.textContent=result.notice || 'Showing captured code.'
      previewStatus.hidden=false
      openEvidence.textContent='Open code evidence'
      openEvidence.onclick=()=>{
        if (active!==opened || opened.pending) return
        close()
        collapseCluster(true)
        void codeEvidence.openDocumentSource({
          entry,viewed,siblings,result,
          onCheck:checkSingleSource,
          restore:trigger=>restore({...opened,trigger}),
        })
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
  const clusterAnchor=event=>event.target instanceof Element && event.target.closest('#body .citation-anchor')
  const citationCluster=event=>event.target instanceof Element && event.target.closest('#body .citation-cluster')

  root.addEventListener('pointerover',event=>{
    if (event.pointerType==='touch') return
    const cluster=citationCluster(event)
    if (!cluster || active?.trigger.closest('.citation-cluster')===cluster) return
    if (event.relatedTarget instanceof Node && cluster.contains(event.relatedTarget)) return
    if (expandedCluster===cluster) {
      if (collapseTimer) { clearTimeout(collapseTimer); collapseTimer=0 }
      return
    }
    if (expandTimer) clearTimeout(expandTimer)
    expandTimer=setTimeout(()=>{
      expandTimer=0
      if (cluster.isConnected && cluster.matches(':hover')) expandCluster(cluster)
    },55)
  },{signal})

  root.addEventListener('pointerout',event=>{
    if (event.pointerType==='touch') return
    const cluster=citationCluster(event)
    if (!cluster) return
    if (event.relatedTarget instanceof Node && cluster.contains(event.relatedTarget)) return
    if (expandTimer) { clearTimeout(expandTimer); expandTimer=0 }
    scheduleCollapse(cluster)
  },{signal})

  root.addEventListener('focusin',event=>{
    if (restoringFocus) return
    const trigger=sourceTrigger(event)
    const cluster=trigger?.closest('.citation-cluster')
    if (cluster) expandCluster(cluster)
  },{signal})

  root.addEventListener('focusout',event=>{
    const cluster=citationCluster(event)
    if (!cluster || cluster!==expandedCluster) return
    if (event.relatedTarget instanceof Node && cluster.contains(event.relatedTarget)) return
    scheduleCollapse(cluster)
  },{signal})

  root.addEventListener('click',event=>{
    const anchor=clusterAnchor(event)
    if (anchor) {
      event.preventDefault()
      event.stopPropagation()
      const cluster=anchor.closest('.citation-cluster')
      if (!cluster) return
      if (expandedCluster===cluster && pinnedCluster) collapseCluster(false)
      else expandCluster(cluster,{pinned:true})
      return
    }
    const trigger=sourceTrigger(event)
    if (!trigger) return
    event.preventDefault()
    event.stopPropagation()
    if (active?.trigger===trigger) { close(true); return }
    const cluster=trigger.closest('.citation-cluster')
    const markers=cluster?.querySelectorAll('a[data-source-number]') || [trigger]
    const entries=[...markers].map(link=>({
      trigger:link,href:link.getAttribute('href'),label:link.textContent,
      title:link.dataset.sourceTitle,meta:link.dataset.sourceMeta,
      summary:link.dataset.sourceSummary,location:link.dataset.sourceLocation,
    }))
    const entry=entries.find(item=>item.trigger===trigger)
    collapseCluster(true)
    previewHeading.textContent=entry.location
    previewSummary.textContent=entry.summary
    previewSummary.hidden=!entry.summary
    previewCode.hidden=previewStatus.hidden=openEvidence.hidden=previewVersion.hidden=true
    const opened=open(trigger,preview,previewHeading,cluster?.querySelector('.citation-anchor') || trigger)
    if (!opened) return
    Object.assign(opened,{source:entry,siblings:entries})
    checkSource.hidden=!opened.viewed?.allowCheck
    checkSource.onclick=()=>void comparePreview(opened,entry.href,entry.label)
    void showPreview(opened)
  },{capture:true,signal})

  const isControl=event=>event.target instanceof Element &&
    (sourceTrigger(event) || clusterAnchor(event) || citationCluster(event) || event.target.closest('#check-citations,.citation-popover'))
  root.addEventListener('pointerdown',event=>{
    if (isControl(event)) event.stopPropagation()
  },{capture:true,signal})
  root.addEventListener('mousedown',event=>{
    if (sourceTrigger(event) || clusterAnchor(event) || event.target===button ||
      (active?.passage && event.target instanceof Element && event.target.closest('.citation-popover button,.citation-popover summary'))) {
      event.preventDefault()
    }
  },{signal})
  document.addEventListener('pointerdown',event=>{
    if (active && (!root.contains(event.target) || !isControl(event))) close()
    if (expandedCluster && (!root.contains(event.target) || !isControl(event))) collapseCluster(false)
  },{capture:true,signal})
  document.addEventListener('keydown',event=>{
    if (event.key==='Escape' && !document.querySelector('dialog:modal')) {
      if (active) {
        event.preventDefault()
        event.stopPropagation()
        close(true)
        return
      }
      if (expandedCluster) {
        event.preventDefault()
        event.stopPropagation()
        collapseCluster(false)
        return
      }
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
    collapseCluster(true)
    clearClusterTimers()
    close()
  },{once:true})

  return {
    close,
    sync(viewed) {
      if (expandedCluster && !expandedCluster.isConnected) collapseCluster(true)
      if (active && (viewed?.docId!==target?.docId || !active.trigger.isConnected ||
        (!viewed?.allowCheck && active.viewed?.allowCheck))) close()
      target=viewed
      codeEvidence?.syncDocument?.(viewed)
      if (active?.panel===preview && active.viewed) {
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
