import './code-evidence.css'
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
  const remoteLink=el('code-evidence-remote')
  const sourceActivity=mountCitationSourceActivity(dialog.querySelector('.code-evidence-activity'),call)
  const inspectForm=el('inspect-code-form'), captureForm=el('capture-code-form'), preview=el('code-evidence-preview')
  const path=el('code-path'), first=el('code-start'), last=el('code-end'), symbol=el('code-symbol')
  const options=el('code-path-options'), matchLabel=el('code-symbol-matches'), matches=el('code-symbol-line')
  const inspectButton=el('inspect-code'), captureButton=el('capture-code')
  const body=document.createElement('div')
  body.className='code-evidence-body'
  body.append(...[...dialog.children].slice(1))
  dialog.append(body)
  let source, lines=[], rows=[], sequence=0, busy=false, afterClose, inspectionPath, clearLinkFeedback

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

  function report(message='') {
    status.textContent=message
    status.hidden=!message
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

  function reset(title,metadata,picking) {
    nextRequest()
    afterClose=undefined
    sourceActivity(null)
    source=undefined
    inspectionPath=undefined
    busy=false
    inspectButton.disabled=false
    heading.textContent=title
    location.textContent=metadata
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
    else heading.focus()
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

  function displayEvidence({evidence,sourceAvailable,remoteUrl,notice}) {
    const {startLine,endLine}=evidence
    const {path,revision,text}=evidence.source
    lines=sourceLines(text)
    const range=startLine===endLine ? startLine : startLine+'–'+endLine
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

  return {
    open,
    showCitation(result,label,restore,viewed,href) {
      reset('Code evidence',label,false)
      sourceActivity(viewed,href,label)
      afterClose=restore
      displayEvidence(result)
    },
    setAvailability(bound,busy){trigger.hidden=!bound;trigger.disabled=busy},
  }
}
