import './code-evidence.css'
import { part } from './dom.js'
import { browserMode } from './transport.js'
import { citationId, isPortableCodeLink } from './document-citations.js'
import { mountCitationSourceActivity } from './citation-source-activity.js'
import { scrollIntoViewSmooth, skeletonRows } from './motion.js'

function sourceLines(text) {
  const lines=text.split(/\r?\n/)
  if (text.endsWith('\n')) lines.pop()
  return lines
}

function provenance({commit,digest,committed}) {
  return committed ? 'Git commit '+commit : 'Working copy · Snapshot '+digest.slice(0,12)
    +(commit ? ' · Base '+commit.slice(0,12) : '')
}

export function mountCodeEvidence(root,{call,attach,folder,documentId,viewedCitation}) {
  const el=id=>root.querySelector('#'+id)
  const dialog=el('code-evidence-dialog'), trigger=el('attach-code')
  const heading=el('code-evidence-heading'), location=el('code-evidence-location'), status=el('code-evidence-status')
  const summaryEl=el('code-evidence-summary'), siblingsEl=el('code-evidence-siblings')
  const footer=el('code-evidence-footer'), versionNote=el('code-evidence-version')
  const checkButton=el('code-evidence-check'), remoteLink=el('code-evidence-remote')
  const sourceActivity=mountCitationSourceActivity(dialog.querySelector('.code-evidence-activity'),call)
  const inspectForm=el('inspect-code-form'), captureForm=el('capture-code-form'), preview=el('code-evidence-preview')
  const path=el('code-path'), first=el('code-start'), last=el('code-end'), symbol=el('code-symbol')
  const options=el('code-path-options'), matchLabel=el('code-symbol-matches'), matches=el('code-symbol-line')
  const inspectButton=el('inspect-code'), captureButton=el('capture-code')
  const body=document.createElement('div')
  body.className='code-evidence-body'
  body.append(...[...dialog.children].slice(1))
  dialog.append(body)
  let source, lines=[], rows=[], sequence=0, busy=false, afterClose, inspectionPath, clearLinkFeedback, activeViewed

  function nextRequest() {
    clearLinkFeedback?.()
    return ++sequence
  }

  function loadingPreview() {
    preview.hidden=false
    preview.setAttribute('aria-busy','true')
    if (!rows.length) preview.replaceChildren(...skeletonRows(6))
  }

  function finishLoadingPreview() {
    preview.removeAttribute('aria-busy')
    if (!rows.length) {
      preview.hidden=true
      preview.replaceChildren()
    }
  }

  function syncFooter() {
    if (!footer) return
    footer.hidden=status.hidden && (!versionNote || versionNote.hidden) &&
      (!checkButton || checkButton.hidden) && (!remoteLink || remoteLink.hidden)
  }

  function report(message='') {
    status.textContent=message
    status.hidden=!message
    syncFooter()
  }

  function setSummary(text='') {
    if (!summaryEl) return
    summaryEl.textContent=text
    summaryEl.hidden=!text
  }

  function renderPreview(start,end) {
    const container=document.createDocumentFragment()
    rows=[]
    for (let number=start;number<=end;number++) {
      const row=document.createElement('div'), gutter=document.createElement('span'), code=document.createElement('code')
      row.className='code-evidence-row'
      row.dataset.line=number
      gutter.className='code-evidence-number'
      gutter.setAttribute('aria-hidden','true')
      gutter.textContent=number
      code.textContent=lines[number-1] || '\u00a0'
      row.append(gutter,code)
      container.append(row)
      rows.push(row)
    }
    preview.replaceChildren(container)
    preview.hidden=false
    preview.scrollTop=preview.scrollLeft=0
  }

  function markRange(start,end) {
    for (const row of rows) row.classList.toggle('selected',Number(row.dataset.line)>=start && Number(row.dataset.line)<=end)
  }

  function reset(title,metadata,picking,{keepSiblings=false}={}) {
    nextRequest()
    afterClose=undefined
    activeViewed=null
    sourceActivity(null)
    source=undefined
    inspectionPath=undefined
    busy=false
    inspectButton.disabled=false
    heading.textContent=title
    setSummary('')
    location.textContent=metadata
    if (!keepSiblings && siblingsEl) {
      siblingsEl.replaceChildren()
      siblingsEl.hidden=true
    }
    if (versionNote) {
      versionNote.textContent=''
      versionNote.hidden=true
    }
    if (checkButton) {
      checkButton.hidden=true
      checkButton.removeAttribute('aria-disabled')
      checkButton.onclick=null
    }
    if (remoteLink) {
      remoteLink.hidden=true
      remoteLink.removeAttribute('href')
    }
    dialog.classList.toggle('code-evidence-picker',picking)
    inspectForm.hidden=!picking
    captureForm.hidden=true
    preview.hidden=true
    preview.replaceChildren()
    setInspectionStale(false)
    preview.removeAttribute('aria-busy')
    body.scrollTop=0
    rows=[]
    report()
    if (!dialog.open) dialog.showModal()
    if (picking) path.focus()
    else if (!keepSiblings) heading.focus()
  }

  function setInspectionStale(stale) {
    first.disabled=last.disabled=symbol.disabled=matches.disabled=captureButton.disabled=stale
    preview.toggleAttribute('data-stale',stale && Boolean(rows.length))
  }

  trigger.onclick=async()=>{
    inspectForm.reset()
    options.replaceChildren()
    reset('Attach code evidence',folder(),true)
    const current=sequence
    try {
      const files=await call('list_code_files')
      if (dialog.open && sequence===current) options.replaceChildren(...files.map(file=>new Option(file,file)))
    } catch(error) {
      if (dialog.open && sequence===current) report(error.message || String(error))
    }
  }
  el('close-code-evidence').onclick=()=>dialog.close()
  dialog.addEventListener('close',()=>{
    if (dialog.open) return
    activeViewed=null
    sourceActivity(null)
    const restore=afterClose
    afterClose=undefined
    restore?.()
  })
  path.oninput=()=>{
    if (inspectionPath===path.value) return
    if (inspectionPath!==undefined) {
      nextRequest()
      inspectionPath=undefined
      busy=inspectButton.disabled=false
      source=undefined
      setInspectionStale(true)
      finishLoadingPreview()
    }
    report()
  }
  inspectForm.onsubmit=async event=>{
    event.preventDefault()
    if (busy) return
    const requested=path.value
    const current=nextRequest()
    inspectionPath=requested
    busy=inspectButton.disabled=true
    source=undefined
    setInspectionStale(true)
    loadingPreview()
    report('Inspecting file…')
    try {
      const result=await call('inspect_code_file',{path:requested})
      if (!dialog.open || current!==sequence || requested!==path.value) return
      source=result
      lines=sourceLines(source.text)
      location.textContent=source.path+' · '+provenance(source.revision)
      captureForm.reset()
      last.setCustomValidity('')
      first.max=last.max=last.placeholder=lines.length
      first.placeholder='1'
      matches.replaceChildren()
      matchLabel.hidden=true
      renderPreview(1,lines.length)
      setInspectionStale(false)
      captureForm.hidden=false
      report()
    } catch(error) {
      if (dialog.open && current===sequence) report(error.message || String(error))
    } finally {
      if (dialog.open && current===sequence) {
        busy=inspectButton.disabled=false
        finishLoadingPreview()
      }
    }
  }

  function range() {
    return [first.valueAsNumber || 1,last.valueAsNumber || lines.length]
  }

  function showRange() {
    const [start,end]=range()
    last.setCustomValidity(start>end ? 'Choose a last line at or after the first line.' : '')
    markRange(start,end)
    report()
  }

  first.oninput=last.oninput=showRange
  preview.onclick=event=>{
    const row=event.target.closest('[data-line]')
    if (!source || !row || busy || !window.getSelection().isCollapsed) return
    const line=Number(row.dataset.line)
    const anchor=first.valueAsNumber
    first.value=event.shiftKey && anchor ? Math.min(anchor,line) : line
    last.value=event.shiftKey && anchor ? Math.max(anchor,line) : line
    showRange()
  }

  function chooseMatch() {
    if (!matches.value) return
    first.value=last.value=matches.value
    showRange()
    const row=rows[Number(matches.value)-1]
    if (row) scrollIntoViewSmooth(preview,row)
  }

  matches.onchange=chooseMatch
  symbol.oninput=()=>{
    const query=symbol.value.trim()
    matches.replaceChildren()
    matchLabel.hidden=!query
    const valid=/^[\p{L}\p{N}_]+$/u.test(query)
    if (valid) {
      const pattern=new RegExp('(^|[^\\p{L}\\p{N}_])'+query+'(?![\\p{L}\\p{N}_])','u')
      for (let index=0;index<lines.length;index++) {
        const line=lines[index]
        if (pattern.test(line)) matches.add(new Option((index+1)+' · '+line.trim().slice(0,100),String(index+1)))
      }
    }
    captureButton.disabled=Boolean(query && !matches.length)
    if (matches.length) chooseMatch()
    else report(query ? 'No matching symbol in this file.' : '')
  }

  captureForm.onsubmit=async event=>{
    event.preventDefault()
    if (!source || busy) return
    const [startLine,endLine]=range()
    const current=nextRequest()
    busy=captureButton.disabled=inspectButton.disabled=true
    report('Capturing code evidence…')
    try {
      const {id,label,excerpt}=await call('capture_code_evidence',{
        path:source.path,revision:source.revision,startLine,endLine,symbol:symbol.value.trim() || null,
      })
      if (!dialog.open || current!==sequence) return
      dialog.close()
      attach({codeEvidenceId:id,label,excerpt,anchor:null})
    } catch(error) {
      if (dialog.open && current===sequence) report(error.message || String(error))
    } finally {
      if (current===sequence) busy=captureButton.disabled=inspectButton.disabled=false
    }
  }

  function showRemote(url) {
    if (!remoteLink) return
    if (url && /^https?:\/\//i.test(url)) {
      remoteLink.href=url
      remoteLink.hidden=false
    } else {
      remoteLink.hidden=true
      remoteLink.removeAttribute('href')
    }
    syncFooter()
  }

  if (remoteLink) {
    remoteLink.onclick=event=>{
      if (browserMode) return
      event.preventDefault()
      const current=sequence
      call('open_link',{url:remoteLink.href}).catch(error=>{
        if (dialog.open && current===sequence) report(error.message || String(error))
      })
    }
  }

  function displayEvidence({evidence,sourceAvailable,remoteUrl,notice},fallbackSummary='') {
    const {startLine,endLine}=evidence
    const {path,revision,text}=evidence.source
    lines=sourceLines(text)
    const range=startLine===endLine ? startLine : startLine+'–'+endLine
    setSummary(evidence.summary || fallbackSummary || '')
    location.textContent=path+':'+range+(evidence.symbol ? ' · '+evidence.symbol : '')+' · '+provenance(revision)
    showRemote(remoteUrl)
    renderPreview(Math.max(1,startLine-3),Math.min(lines.length,endLine+3))
    markRange(startLine,endLine)
    report(notice || (sourceAvailable ? '' : 'The original source is unavailable or has changed. Showing the code captured for this citation.'))
  }

  async function open(id,label,viewed=null) {
    reset('Code evidence',label,false)
    sourceActivity(viewed,'repo-evidence:'+id,label)
    const current=sequence
    report('Opening the captured source…')
    loadingPreview()
    try {
      const result=await call('open_code_evidence',{id})
      if (!dialog.open || current!==sequence) return
      displayEvidence(result)
    } catch(error) {
      if (dialog.open && current===sequence) report(error.message || String(error))
    } finally {
      if (dialog.open && current===sequence) finishLoadingPreview()
    }
  }

  async function openCitation(href,label,viewed,link) {
    const external=/^https?:\/\//i.test(href)
    if (!external) {
      reset('Code evidence',label,false)
      sourceActivity(viewed,href,label)
      const current=sequence
      report('Opening the cited source…')
      loadingPreview()
      try {
        const result=await call('open_code_citation',{href,label,docId:viewed?.docId || documentId()})
        if (!dialog.open || current!==sequence) return
        if (result.matched) displayEvidence(result)
        else report('This code citation could not be resolved.')
      } catch(error) {
        if (dialog.open && current===sequence) report(error.message || String(error))
      } finally {
        if (dialog.open && current===sequence) finishLoadingPreview()
      }
      return
    }
    const request=nextRequest()
    link.setAttribute('aria-busy','true')
    const clear=clearLinkFeedback=()=>{
      link.removeAttribute('aria-busy')
      clearLinkFeedback=undefined
    }
    const current=()=>{
      const displayed=viewedCitation()
      return request===sequence && link.isConnected &&
        (!viewed || (displayed?.docId===viewed.docId && displayed.version===viewed.version))
    }
    try {
      const result=await call('open_code_citation',{href,label,docId:viewed?.docId || documentId()})
      if (!current()) return
      if (!result.matched) {
        await call('open_link',{url:href})
        return
      }
      reset('Code evidence',label,false)
      sourceActivity(viewed,href,label)
      displayEvidence(result)
    } catch(error) {
      if (!current()) return
      reset('Code evidence',label,false)
      sourceActivity(viewed,href,label)
      showRemote(href)
      report(error.message || String(error))
    } finally {
      if (clearLinkFeedback===clear) clear()
    }
  }

  async function openDocumentSource({entry,viewed,siblings,restore,onCheck,result=null,switching=false}) {
    const {trigger:sourceEl,href,label,summary: fallbackSummary,location}=entry
    const id=citationId(href)
    reset('Code evidence',location || label,false,{keepSiblings:switching})
    activeViewed=viewed
    afterClose=()=>restore?.(sourceEl)
    syncDocument(viewedCitation())
    setSummary(fallbackSummary)
    if (siblingsEl) {
      if (siblings.length>=2) {
        siblingsEl.replaceChildren(...siblings.map(link=>{
          const tab=document.createElement('button')
          tab.type='button'
          tab.className='code-evidence-sibling'
          if (link===entry) tab.setAttribute('aria-current','true')
          tab.append(part('span','code-evidence-sibling-title',link.title || link.location),
            part('span','code-evidence-sibling-meta',link.meta))
          tab.onclick=()=>{
            if (link===entry) return
            void openDocumentSource({entry:link,viewed,siblings,restore,onCheck,switching:true})
          }
          return tab
        }))
        siblingsEl.hidden=false
        if (switching) siblingsEl.querySelector('[aria-current="true"]')?.focus({preventScroll:true})
      } else {
        siblingsEl.replaceChildren()
        siblingsEl.hidden=true
      }
    }
    sourceActivity(viewed,href,label)
    const current=sequence
    if (checkButton && viewed?.allowCheck && onCheck) {
      checkButton.hidden=false
      checkButton.setAttribute('aria-disabled','true')
      checkButton.onclick=async()=>{
        if (checkButton.getAttribute('aria-disabled')==='true') return
        checkButton.setAttribute('aria-disabled','true')
        report('Checking source…')
        const message=await onCheck(viewed,href,label)
        if (dialog.open && current===sequence) {
          report(message)
          checkButton.removeAttribute('aria-disabled')
        }
      }
    }
    if (!result) {
      report('Opening source…')
      loadingPreview()
    }
    try {
      result ??= id ? await call('open_code_evidence',{id})
        : await call('open_code_citation',{href,label,docId:viewed?.docId || documentId()})
      if (!dialog.open || current!==sequence) return
      if (!result.evidence) {
        if (/^https?:\/\//i.test(href)) showRemote(href)
        report('This source is unavailable locally.')
        return
      }
      displayEvidence(result,fallbackSummary)
    } catch(error) {
      if (!dialog.open || current!==sequence) return
      if (/^https?:\/\//i.test(href)) showRemote(href)
      report(error.message || String(error))
    } finally {
      if (dialog.open && current===sequence) {
        finishLoadingPreview()
        if (checkButton && !checkButton.hidden) checkButton.removeAttribute('aria-disabled')
      }
    }
  }

  root.addEventListener('click',event=>{
    const link=event.target.closest('a[href]')
    if (!link || link===remoteLink || link.hasAttribute('data-source-number')) return
    if (window.getSelection && !window.getSelection().isCollapsed) return
    const href=link.getAttribute('href')
    const id=citationId(href)
    const viewed=link.closest('#body') ? viewedCitation() : null
    if (id) {
      event.preventDefault()
      event.stopPropagation()
      void open(id,link.textContent,viewed)
      return
    }
    if (isPortableCodeLink(href) && link.closest('.document,#change-queue,.message-body')) {
      event.preventDefault()
      event.stopPropagation()
      if (link.getAttribute('aria-busy')!=='true') void openCitation(href,link.textContent,viewed,link)
    }
  },{capture:true})

  function syncDocument(viewed) {
    if (!dialog.open || !activeViewed || !versionNote) return
    if (viewed?.docId!==activeViewed.docId) {
      dialog.close()
      return
    }
    versionNote.hidden=activeViewed.version===viewed.version
    versionNote.textContent='Source from version '+activeViewed.version
    syncFooter()
  }

  return {
    open,
    openDocumentSource,
    syncDocument,
    setAvailability(bound,busy){trigger.hidden=!bound;trigger.disabled=busy},
  }
}
