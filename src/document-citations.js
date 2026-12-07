const capturedSource=/^repo-evidence:([a-f0-9]{64})$/
const generatedLabel=/^(Verified current behavior|Working copy|Proposed change context) · (?:(.+?) · )?(.+:\d+(?:–\d+)?(?: \([^)]+\))?) \([a-f0-9]{12}\)$/u
const locationParts=/^(.+):(\d+(?:–\d+)?)(?: \(([^)]+)\))?$/u

export const citationId=href=>capturedSource.exec(href)?.[1]

export function parseGeneratedCitation(label) {
  const match=generatedLabel.exec(label || '')
  if (!match) return null
  const [,kind,summary,location]=match
  const loc=locationParts.exec(location)
  const path=loc?.[1] || location
  const lines=loc?.[2] || ''
  const symbol=loc?.[3] || ''
  return {kind,summary:summary || '',location,path,lines,symbol}
}

export const generatedSourceLocation=label=>parseGeneratedCitation(label)?.location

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

function disambiguatePaths(paths) {
  const unique=[...new Set(paths)]
  const segments=new Map(unique.map(path=>[path,path.split('/')]))
  const depth=new Map(unique.map(path=>[path,1]))
  const display=path=>segments.get(path).slice(-depth.get(path)).join('/')
  for (let round=0;round<8;round++) {
    const groups=new Map()
    for (const path of unique) {
      const name=display(path)
      const list=groups.get(name) || []
      list.push(path)
      groups.set(name,list)
    }
    let changed=false
    for (const list of groups.values()) {
      if (list.length<2) continue
      for (const path of list) {
        const current=depth.get(path)
        if (current<segments.get(path).length) {
          depth.set(path,current+1)
          changed=true
        }
      }
    }
    if (!changed) break
  }
  return new Map(unique.map(path=>[path,display(path)]))
}

function assignClusterDisplay(items) {
  const shortPaths=disambiguatePaths(items.map(item=>item.parsed.path))
  for (const [index,item] of items.entries()) {
    const {link,parsed}=item
    const file=shortPaths.get(parsed.path) || parsed.path
    const range=parsed.lines
    let title, meta
    if (parsed.summary) {
      title=parsed.summary
      meta=range ? file+':'+range : file
    } else if (parsed.symbol) {
      title=parsed.symbol
      meta=range ? file+':'+range : file
    } else {
      title=file
      meta=range ? 'L'+range : ''
    }
    link.dataset.sourceTitle=title
    link.dataset.sourceMeta=meta
    link.dataset.sourceSummary=parsed.summary
    link.dataset.sourceKind=parsed.kind==='Working copy' ? 'working'
      : parsed.kind==='Proposed change context' ? 'proposal' : 'verified'
    link.dataset.citationIndex=String(index)
    link.style.setProperty('--citation-i',String(index))
    link.style.setProperty('--citation-rev-i',String(items.length-1-index))
  }
}

function wrapWithPrecedingWord(target) {
  const previous=target.previousSibling
  const tail=previous?.nodeType===Node.TEXT_NODE && previous.textContent.match(/\S+\s*$/u)
  if (tail && tail[0].length<=40) {
    const word=previous.splitText(tail.index)
    const group=document.createElement('span')
    group.className='citation-with-word'
    word.before(group)
    group.append(word,target)
  }
}

export function markDocumentCitations(body) {
  const numbers=new Map(), sources=new Set()
  let canCheck=false, unknownCount=false
  const marked=[]
  for (const link of body.querySelectorAll('a[href]')) {
    const href=link.getAttribute('href')
    const captured=href.startsWith('repo-evidence:')
    if (!captured && !isPortableCodeLink(href)) continue
    canCheck=true
    const parsed=parseGeneratedCitation(link.textContent)
    const location=parsed?.location
    const key=citationKey(href,link.textContent)
    if (citationId(href) || location) sources.add(key)
    else unknownCount=true
    if (!parsed || link.childElementCount || link.hasAttribute('title')) continue
    if (!numbers.has(key)) numbers.set(key,numbers.size+1)
    const number=numbers.get(key)
    link.dataset.sourceNumber=number
    link.dataset.sourceLocation=location
    link.setAttribute('role','button')
    link.setAttribute('aria-label',parsed.summary
      ? 'Source '+number+', '+parsed.summary+', '+location
      : 'Source '+number+', '+location)
    link.setAttribute('aria-haspopup','dialog')
    link.setAttribute('aria-expanded','false')
    link.setAttribute('aria-controls','citation-preview')
    link.title=parsed.summary ? parsed.summary+' · '+location : location
    // Keep the original text in the reading DOM for review offsets and copy.
    const original=document.createElement('span')
    original.className='citation-original-label'
    original.textContent=link.textContent
    link.replaceChildren(original)
    marked.push({link,parsed})
  }

  // Group co-anchored citations (adjacent marked links separated only by whitespace)
  // into a single compact cluster that uncollapses fluidly on hover or focus.
  const entryByLink=new Map(marked.map(entry=>[entry.link,entry]))
  const visited=new Set()
  for (const entry of marked) {
    if (visited.has(entry.link)) continue
    const items=[entry]
    const nodes=[entry.link]
    visited.add(entry.link)
    let cursor=entry.link.nextSibling
    while (cursor) {
      if (cursor.nodeType===Node.TEXT_NODE && /^\s*$/u.test(cursor.textContent)) {
        const after=cursor.nextSibling
        if (after instanceof Element && entryByLink.has(after)) {
          nodes.push(cursor,after)
          items.push(entryByLink.get(after))
          visited.add(after)
          cursor=after.nextSibling
          continue
        }
        break
      }
      if (cursor instanceof Element && entryByLink.has(cursor)) {
        nodes.push(cursor)
        items.push(entryByLink.get(cursor))
        visited.add(cursor)
        cursor=cursor.nextSibling
        continue
      }
      break
    }

    assignClusterDisplay(items)
    const cluster=document.createElement('span')
    const single=items.length===1
    cluster.className=single ? 'citation-cluster citation-single' : 'citation-cluster'
    cluster.dataset.citationCount=String(items.length)
    const tray=document.createElement('span')
    tray.className='citation-tray'
    nodes[0].before(cluster)
    if (!single) {
      const anchor=document.createElement('span')
      anchor.className='citation-anchor'
      anchor.setAttribute('aria-hidden','true')
      anchor.dataset.citationCount=String(items.length)
      anchor.title=items.map(item=>item.link.dataset.sourceTitle).join(' · ')
      cluster.append(anchor)
    }
    tray.append(...nodes)
    cluster.append(tray)
    wrapWithPrecedingWord(cluster)
  }

  return {numbers,count:unknownCount ? null : sources.size,canCheck}
}

function sourceLinks(body) {
  return [...body.querySelectorAll('a[href]')].filter(link=>{
    const href=link.getAttribute('href')
    return !link.closest('.workspace-diagram') && (citationId(href) || isPortableCodeLink(href))
  })
}

const markerMetadata=[
  'data-source-number',
  'data-source-location',
  'data-source-title',
  'data-source-meta',
  'data-source-summary',
  'data-source-kind',
  'aria-label',
  'title',
]

export function citationStructure(body) {
  // Compare rendered markup before diagrams hydrate. Only citation destinations
  // and the metadata of generated markers may differ in an in-place update.
  const clone=body.cloneNode(true)
  for (const element of [clone,...clone.querySelectorAll('[data-source-line],[data-source-end]')]) {
    element.removeAttribute('data-source-line')
    element.removeAttribute('data-source-end')
  }
  for (const anchor of clone.querySelectorAll('.citation-anchor')) anchor.removeAttribute('title')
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
  const touchedClusters=new Set()
  for (const [index,link] of current.entries()) {
    const replacement=updated[index]
    link.setAttribute('href',replacement.getAttribute('href'))
    if (!link.hasAttribute('data-source-number')) continue
    for (const attribute of markerMetadata) link.setAttribute(attribute,replacement.getAttribute(attribute))
    const cluster=link.closest('.citation-cluster')
    if (cluster) touchedClusters.add(cluster)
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
  for (const cluster of touchedClusters) {
    const anchor=cluster.querySelector('.citation-anchor')
    if (!anchor) continue
    anchor.title=[...cluster.querySelectorAll('a[data-source-number]')]
      .map(item=>item.dataset.sourceTitle)
      .filter(Boolean)
      .join(' · ')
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
  const markerRect=marker=>{
    const cluster=marker.closest('.citation-cluster')
    if (cluster && !cluster.classList.contains('citation-single') && !cluster.classList.contains('is-expanded')) {
      return cluster.querySelector('.citation-anchor')?.getBoundingClientRect() || marker.getBoundingClientRect()
    }
    return marker.getBoundingClientRect()
  }
  const source=element.closest('[data-source-number]')
  if (source) return [markerRect(source)]
  const markers=[...element.querySelectorAll('[data-source-number]')]
    .filter(marker=>range.intersectsNode(marker))
  if (!markers.length) return null

  // A prose range keeps the full label for its text offsets. Measure the
  // visible pill or collapsed cluster anchor in place of the clipped label.
  const rects=[]
  const measuredClusters=new Set()
  const remaining=range.cloneRange()
  for (const marker of markers) {
    const cluster=marker.closest('.citation-cluster')
    const collapsedMulti=cluster && !cluster.classList.contains('citation-single') && !cluster.classList.contains('is-expanded')
    if (collapsedMulti) {
      if (measuredClusters.has(cluster)) continue
      measuredClusters.add(cluster)
      const before=remaining.cloneRange()
      before.setEndBefore(cluster)
      if (!before.collapsed) rects.push(...before.getClientRects())
      rects.push(markerRect(marker))
      remaining.setStartAfter(cluster)
    } else {
      const before=remaining.cloneRange()
      before.setEndBefore(marker)
      if (!before.collapsed) rects.push(...before.getClientRects())
      rects.push(markerRect(marker))
      remaining.setStartAfter(marker)
    }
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

    // Chromium serializes the clipping styles for the compact marker during
    // rich copy. Restore the original link markup in the clipboard fragment.
    const container=document.createElement('div')
    container.append(range.cloneContents())
    for (const anchor of container.querySelectorAll('.citation-anchor')) anchor.remove()
    for (const marker of container.querySelectorAll('a[data-source-number]')) {
      const link=document.createElement('a')
      link.setAttribute('href',marker.getAttribute('href'))
      link.textContent=marker.textContent
      marker.replaceWith(link)
    }
    for (const wrapper of container.querySelectorAll('.citation-original-label,.citation-tray,.citation-cluster,.citation-with-word')) {
      wrapper.replaceWith(...wrapper.childNodes)
    }
    event.clipboardData.setData('text/plain',selection.toString())
    event.clipboardData.setData('text/html',container.innerHTML)
    event.preventDefault()
  },{signal})
}
