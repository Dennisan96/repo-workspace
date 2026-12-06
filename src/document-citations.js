const capturedSource=/^repo-evidence:([a-f0-9]{64})$/
const generatedLabel=/^(?:Verified current behavior|Working copy|Proposed change context) · (.+:\d+(?:–\d+)?(?: \([^)]+\))?) \([a-f0-9]{12}\)$/u

export const citationId=href=>capturedSource.exec(href)?.[1]
export const generatedSourceLocation=label=>generatedLabel.exec(label)?.[1]

export function isPortableCodeLink(href) {
  if (!href || href.startsWith('#') || href.startsWith('//')) return false
  if (/^https?:\/\/[^/]+\/[^/]+\/[^/]+\/blob\/[a-f0-9]{40,64}\/.+#L\d+(?:-L?\d+)?$/i.test(href)) return true
  if (/^https?:\/\/[^/]+\/.+\/-\/blob\/[a-f0-9]{40,64}\/.+#L\d+(?:-L?\d+)?$/i.test(href)) return true
  if (/^https?:\/\/bitbucket\.org\/[^/]+\/[^/]+\/src\/[a-f0-9]{40,64}\/.+#lines-\d+(?::\d+)?$/i.test(href)) return true
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('/')) return false
  return /#L\d+(?:-L?\d+)?$/.test(href)
}

export function citationKey(href,label) {
  let url=href
  try { url=decodeURI(href) } catch {}
  // A relative export records the captured revision in its label.
  return /^(?:repo-evidence:|https?:)/i.test(url) ? url : JSON.stringify([url,label])
}

export function markDocumentCitations(body) {
  const numbers=new Map(), sources=new Set()
  let canCheck=false, unknownCount=false
  for (const link of body.querySelectorAll('a[href]')) {
    const href=link.getAttribute('href')
    const captured=href.startsWith('repo-evidence:')
    if (!captured && !isPortableCodeLink(href)) continue
    canCheck=true
    const location=generatedSourceLocation(link.textContent)
    const key=citationKey(href,link.textContent)
    if (citationId(href) || location) sources.add(key)
    else unknownCount=true
    if (!location || link.childElementCount || link.hasAttribute('title')) continue
    if (!numbers.has(key)) numbers.set(key,numbers.size+1)
    const number=numbers.get(key)
    link.dataset.sourceNumber=number
    link.dataset.sourceLocation=location
    link.setAttribute('role','button')
    link.setAttribute('aria-label','Source '+number+', '+location)
    link.setAttribute('aria-haspopup','dialog')
    link.setAttribute('aria-expanded','false')
    link.setAttribute('aria-controls','citation-preview')
    link.title=location
    // Keep the original text in the reading DOM for review offsets and copy.
    const original=document.createElement('span')
    original.className='citation-original-label'
    original.textContent=link.textContent
    link.replaceChildren(original)
    const previous=link.previousSibling
    const tail=previous?.nodeType===Node.TEXT_NODE && previous.textContent.match(/\S+\s*$/u)
    if (tail && tail[0].length<=40) {
      const word=previous.splitText(tail.index)
      const group=document.createElement('span')
      group.className='citation-with-word'
      word.before(group)
      group.append(word,link)
    }
  }
  return {numbers,count:unknownCount ? null : sources.size,canCheck}
}

function sourceLinks(body) {
  return [...body.querySelectorAll('a[href]')].filter(link=>{
    const href=link.getAttribute('href')
    return !link.closest('.workspace-diagram') && (citationId(href) || isPortableCodeLink(href))
  })
}

const markerMetadata=['data-source-number','data-source-location','aria-label','title']

export function citationStructure(body) {
  // Compare rendered markup before diagrams hydrate. Only citation destinations
  // and the metadata of generated markers may differ in an in-place update.
  const clone=body.cloneNode(true)
  for (const element of [clone,...clone.querySelectorAll('[data-source-line],[data-source-end]')]) {
    element.removeAttribute('data-source-line')
    element.removeAttribute('data-source-end')
  }
  for (const link of sourceLinks(clone)) {
    link.setAttribute('href','')
    if (!link.hasAttribute('data-source-number')) continue
    for (const attribute of markerMetadata) link.removeAttribute(attribute)
    link.firstElementChild.textContent=''
  }
  return clone.outerHTML
}

export function updateCitationLinks(body,next) {
  const current=sourceLinks(body), updated=sourceLinks(next)
  if (!current.length || current.length!==updated.length) return false
  const selection=document.getSelection()
  const {anchorNode,anchorOffset,focusNode,focusOffset}=selection
  let labelSelected=false
  for (const [index,link] of current.entries()) {
    const replacement=updated[index]
    link.setAttribute('href',replacement.getAttribute('href'))
    if (!link.hasAttribute('data-source-number')) continue
    for (const attribute of markerMetadata) link.setAttribute(attribute,replacement.getAttribute(attribute))
    const label=link.firstElementChild.firstChild
    const updatedLabel=replacement.textContent
    if (!label) {
      link.firstElementChild.append(updatedLabel)
      continue
    }
    if (label.textContent===updatedLabel) continue
    if (label===anchorNode || label===focusNode) labelSelected=true
    label.nodeValue=updatedLabel
  }
  if (labelSelected) {
    // Updating a label resets range endpoints inside that text node in Chrome.
    const offset=(node,value)=>node instanceof Text ? Math.min(node.length,value) : value
    selection.setBaseAndExtent(anchorNode,offset(anchorNode,anchorOffset),focusNode,offset(focusNode,focusOffset))
  }
  return true
}

export function citationRangeRects(range) {
  const ancestor=range.commonAncestorContainer
  const element=ancestor instanceof Element ? ancestor : ancestor.parentElement
  if (!element) return null
  const source=element.closest('[data-source-number]')
  const markers=source ? [source] : [...element.querySelectorAll('[data-source-number]')]
    .filter(marker=>range.intersectsNode(marker))
  if (!markers.length) return null

  // A prose range keeps the full label for its text offsets. Measure the
  // visible number in place of the label's clipped layout rectangle.
  const rects=[]
  const remaining=range.cloneRange()
  for (const marker of markers) {
    const before=remaining.cloneRange()
    before.setEndBefore(marker)
    if (!before.collapsed) rects.push(...before.getClientRects())
    rects.push(marker.getBoundingClientRect())
    remaining.setStartAfter(marker)
  }
  if (!remaining.collapsed) rects.push(...remaining.getClientRects())
  return rects
}

export function preserveCitationCopy(readingPane,signal) {
  document.addEventListener('copy',event=>{
    if (!event.clipboardData || event.target instanceof Element &&
      event.target.closest('input,textarea,[contenteditable]')) return
    const selection=document.getSelection()
    if (selection.isCollapsed || !readingPane.contains(selection.anchorNode) ||
      !readingPane.contains(selection.focusNode)) return
    const range=selection.getRangeAt(0)
    if (![...readingPane.querySelectorAll('[data-source-number]')].some(link=>range.intersectsNode(link))) return

    // Chromium serializes the clipping styles for the compact number during
    // rich copy. Restore the original link markup in the clipboard fragment.
    const container=document.createElement('div')
    container.append(range.cloneContents())
    for (const marker of container.querySelectorAll('a[data-source-number]')) {
      const link=document.createElement('a')
      link.setAttribute('href',marker.getAttribute('href'))
      link.textContent=marker.textContent
      marker.replaceWith(link)
    }
    for (const label of container.querySelectorAll('.citation-original-label,.citation-with-word')) {
      label.replaceWith(...label.childNodes)
    }
    event.clipboardData.setData('text/plain',selection.toString())
    event.clipboardData.setData('text/html',container.innerHTML)
    event.preventDefault()
  },{signal})
}
