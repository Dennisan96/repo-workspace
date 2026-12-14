import { legacyReferenceAnchor } from './legacy-artifact.js'

export const tokenFor=number=>'[@'+number+']'
// Saved diagram suggestions can still be sent and reviewed in Changes.
export function editableSuggestion(reference) {
  const edit=reference.suggestion?.editable
  return edit?.mode==='field' || edit?.mode==='suggest' ? edit : undefined
}

export const isReviewItem=reference=>Boolean(reference.comment || reference.suggestion)
export const referenceLabel=reference=>reference.codeEvidenceId ? reference.label : reference.comment || reference.suggestion?.label || reference.excerpt || reference.label

export function referenceVersion(reference) {
  return reference.version ?? Number(/(?:, |base )version (\d+)/.exec(reference.label)?.[1])
}

// The title and path belong to the reviewed snapshot. Only docId is a locator.
export function referenceSource(reference,others) {
  const {docTitle,docPath,docId}=reference
  const version=referenceVersion(reference)
  const title=docTitle || 'Untitled document'
  const duplicate=docId && others.some(item=>item.docId && item.docId!==docId &&
    (item.docTitle || 'Untitled document')===title && (item.docPath || '')===(docPath || ''))
  return [title,Number.isFinite(version)?'Version '+version:'Version unknown',docPath,
    duplicate?'ID '+docId.slice(-8):null].filter(Boolean).join(' · ')
}

export function referenceAnchor(reference) {
  let anchor=reference.anchor
  if (anchor===undefined) {
    if (typeof reference.label!=='string') return null
    const document=reference.label.match(/^Document \((body|title|image (\d+))(?: at rendered text offset (\d+))?, version /)
    anchor=document && reference.excerpt
      ? {artifact:'document',key:document[2] ? 'body' : document[1],text:reference.excerpt,
        ...(document[2] ? {image:Number(document[2])} : {start:Number(document[3] || 0)})}
      : legacyReferenceAnchor(reference)
  }
  if (anchor?.artifact==='document' && anchor.text && !anchor.review && Number.isInteger(anchor.start)) {
    const version=referenceVersion(reference)
    const preview=/, preview(?: proposal |ing suggestions )([\d, ]+)/.exec(reference.label)?.[1]?.trim()
    return {...anchor,offsetVersion:version || null,...(preview ? {offsetPreview:preview} : {})}
  }
  return anchor
}

export function referenceNumbers(value) {
  return [...value.matchAll(/\[@(\d+)\]/g)].map(match=>Number(match[1]))
}

export function renumberReferences(value,numbers) {
  return value.replace(/\[@(\d+)\]/g,(token,number)=>{
    const old=Number(number)
    const next=numbers.get(old)
    return next===null ? '' : next===undefined ? token : tokenFor(next)
  })
}

export function compactDraft(references,value) {
  const numbers=new Map(references.flatMap((item,index)=>item.number ? [[item.number,index+1]] : []))
  const items=references.map((item,index)=>({
    ...item,
    id:item.id || (item.number ? 'legacy-'+item.number : crypto.randomUUID()),
    number:index+1,
    ...(item.comment ? {comment:renumberReferences(item.comment,numbers)} : {}),
  }))
  return {items,value:renumberReferences(value,numbers),numbers}
}

export function referenceFragments(value,available) {
  const known=new Set(available.map(item=>item.number))
  const fragments=[]
  let end=0
  for (const match of value.matchAll(/\[@(\d+)\]/g)) {
    if (!known.has(Number(match[1]))) continue
    fragments.push(document.createTextNode(value.slice(end,match.index)))
    const mark=document.createElement('mark')
    mark.textContent=match[0]
    fragments.push(mark)
    end=match.index+match[0].length
  }
  fragments.push(document.createTextNode(value.slice(end)))
  return fragments
}

export function insertReference(input,number,{start=input.selectionStart,end=start}={}) {
  const before=input.value.slice(0,start)
  const after=input.value.slice(end)
  const left=before && !/[\s([{“‘"']$/.test(before) ? ' ' : ''
  const right=/^[\s.,;:!?)}\]”’"']/.test(after) ? '' : ' '
  input.focus({preventScroll:true})
  input.setRangeText(left+tokenFor(number)+right,start,end,'end')
  input.dispatchEvent(new Event('input',{bubbles:true}))
}

// Keep the editable textarea, including selection and IME behavior. The
// backdrop uses the same text and line breaks to style recognized references.
export function mountReferenceHighlights(input,available) {
  const backdrop=input.previousElementSibling
  function syncScroll() {
    if (!input.clientWidth) return
    backdrop.style.width=input.clientWidth+'px'
    backdrop.scrollTop=input.scrollTop
    backdrop.scrollLeft=input.scrollLeft
  }
  function render() {
    backdrop.replaceChildren(...referenceFragments(input.value,available()),'\u200b')
    syncScroll()
  }
  input.addEventListener('input',render)
  input.addEventListener('scroll',syncScroll)
  const observer=new ResizeObserver(syncScroll)
  observer.observe(input)
  return {render,dispose:()=>observer.disconnect()}
}
