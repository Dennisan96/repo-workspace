import { part } from './dom.js'
import './citation-check.css'

const statusLabels={
  current:'Current',
  moved:'Moved',
  changed:'Changed',
  ambiguous:'Ambiguous',
  missing:'Missing',
  unavailable:'Unavailable',
}

function excerpt(label,range) {
  const figure=part('figure','citation-excerpt','')
  const location=range.startLine===range.endLine
    ? 'Line '+range.startLine
    : 'Lines '+range.startLine+'–'+range.endLine
  const caption=part('figcaption','',label)
  caption.append(part('span','citation-location',location))
  const code=part('pre','',range.text)
  code.tabIndex=0
  code.setAttribute('aria-label',label+', '+location.toLowerCase())
  figure.append(caption,code)
  return figure
}

function citationItem(citation) {
  const item=part('li','citation-check-item','')
  const details=document.createElement('details')
  const summary=part('summary','citation-check-row','')
  const label=part('span','citation-check-label',citation.label || citation.path || citation.href)
  if (citation.path && citation.path!==label.textContent) {
    label.append(part('code','',citation.path))
  }
  const badge=part('span','citation-check-badge',statusLabels[citation.status] || statusLabels.unavailable)
  badge.dataset.status=citation.status
  summary.append(label,badge)
  details.append(summary)
  const body=part('div','citation-check-detail','')
  if (citation.reason) body.append(part('p','',citation.reason))
  if (citation.status==='ambiguous' && !citation.reason) {
    body.append(part('p','','More than one passage matches the captured code.'))
  }
  const ranges=part('div','citation-check-excerpts','')
  if (citation.original) ranges.append(excerpt('Captured code',citation.original))
  if (citation.current && citation.status!=='ambiguous') {
    const label=citation.status==='changed' ? 'Current code at captured location' : 'Current code'
    ranges.append(excerpt(label,citation.current))
  }
  if (ranges.childElementCount) body.append(ranges)
  else body.append(part('p','','No excerpts available.'))
  details.append(body)
  item.append(details)
  return item
}

function sameVersion(left,right) {
  return Boolean(left && right && left.docId===right.docId && left.version===right.version)
}

export function mountCitationCheck(root,invoke,getTarget) {
  const $=id=>root.querySelector('#'+id)
  const button=$('check-citations'), dialog=$('citation-check')
  const closeButton=$('citation-check-close'), retry=$('citation-check-retry')
  const status=$('citation-check-status'), results=$('citation-check-results')
  const content=$('citation-check-content'), footer=$('citation-check-footer')
  let target=null, request=0, pending=false, passage=null

  function close(focus=false) {
    request++
    target=null
    pending=false
    if (dialog.open) dialog.close()
    if (focus && !button.hidden) {
      button.focus({preventScroll:true})
      if (passage && root.contains(passage.commonAncestorContainer)) {
        const selection=document.getSelection()
        selection.removeAllRanges()
        selection.addRange(passage)
      }
    }
    passage=null
  }

  async function check() {
    if (!dialog.open || !target || pending) return
    const viewed=target
    const id=++request
    const isCurrent=()=>id===request && dialog.open && sameVersion(viewed,getTarget())
    pending=true
    retry.setAttribute('aria-disabled','true')
    content.hidden=true
    status.textContent='Checking citations…'
    try {
      const result=await invoke('check_citations',viewed)
      if (!isCurrent()) return
      if (!sameVersion(viewed,result) || !Array.isArray(result.citations)) {
        throw new Error('The check returned an unexpected result for this version.')
      }
      const {citations}=result
      results.replaceChildren(...citations.map(citationItem))
      content.hidden=!citations.length
      content.scrollTop=0
      const unavailable=citations.filter(citation=>citation.status==='unavailable').length
      const count=citations.length
      status.textContent=count
        ? count+' '+(count===1?'citation':'citations')+(unavailable?' · '+unavailable+' unavailable':'')
        : 'No code citations in this version.'
      retry.textContent='Check again'
    } catch (error) {
      if (!isCurrent()) return
      results.replaceChildren()
      content.hidden=true
      status.textContent='Could not check citations. '+(error?.message || String(error))
      retry.textContent='Retry'
    } finally {
      if (isCurrent()) {
        pending=false
        retry.removeAttribute('aria-disabled')
        footer.hidden=false
      }
    }
  }

  button.addEventListener('pointerdown',event=>event.stopPropagation())
  button.addEventListener('mousedown',event=>event.preventDefault())
  dialog.addEventListener('pointerdown',event=>event.stopPropagation())
  dialog.addEventListener('keydown',event=>event.stopPropagation())
  button.onclick=()=>{
    const viewed=getTarget()
    if (!viewed || dialog.open) return
    const selection=document.getSelection()
    if (!selection.isCollapsed && root.contains(selection.anchorNode) && root.contains(selection.focusNode)) {
      passage=selection.getRangeAt(0).cloneRange()
    }
    target=viewed
    $('citation-check-version').textContent='Version '+viewed.version
    results.replaceChildren()
    status.textContent=''
    content.hidden=footer.hidden=true
    dialog.showModal()
    void check()
  }
  retry.onclick=check
  closeButton.onclick=()=>close(true)
  dialog.addEventListener('cancel',event=>{event.preventDefault();close(true)})
  return {
    button,
    close,
    sync() {
      const viewed=getTarget()
      button.hidden=!viewed
      if (target && !sameVersion(viewed,target)) close()
    },
  }
}
