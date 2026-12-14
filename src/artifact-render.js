import { labelForHarness } from './harness-catalog.js'
import { hydrateDocumentDiagrams, renderDocumentMarkdown } from './markdown.js'
import { fitDocumentDiagrams, getDiagramType, parseDiagram } from './diagram.js'
import { legacyArtifactTitle } from './legacy-artifact.js'
import { part } from './dom.js'
import { citationStructure, markDocumentCitations, updateCitationLinks } from './document-citations.js'

const sourceAttributes=['data-source-line','data-source-end']

function blockKey(block) {
  if (block.matches('pre[data-workspace-diagram-source]')) {
    const diagram=parseDiagram(block.textContent)
    if (diagram) return JSON.stringify([diagram.id,getDiagramType(diagram),diagram],(_,value)=>
      value && typeof value==='object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([left],[right])=>left.localeCompare(right))) : value)
  }
  return citationStructure(block)
}

function indexBlocks(blocks,start,end) {
  const indices=new Map()
  for (let index=start;index<end;index++) {
    const {key}=blocks[index]
    const matches=indices.get(key) || []
    matches.push(index)
    indices.set(key,matches)
  }
  return indices
}

function matchBlocks(before,after) {
  const oldIndices=indexBlocks(before,0,before.length), newIndices=indexBlocks(after,0,after.length)
  const matches=new Map()
  const boundaries=[[-1,-1]]
  for (const [key,[index]] of newIndices) {
    const old=oldIndices.get(key)
    if (old?.length!==1 || newIndices.get(key).length!==1) continue
    matches.set(index,before[old[0]].node)
    if (old[0]>boundaries.at(-1)[0]) boundaries.push([old[0],index])
  }
  boundaries.push([before.length,after.length])
  // A repeated block only has a stable identity within the same ordered run.
  for (let edge=1;edge<boundaries.length;edge++) {
    const [oldStart,newStart]=boundaries[edge-1], [oldEnd,newEnd]=boundaries[edge]
    const repeated=(blocks,start,end,indices)=>blocks.slice(start+1,end)
      .map(({key},offset)=>({key,index:start+1+offset})).filter(({key})=>indices.get(key).length>1)
    const previous=repeated(before,oldStart,oldEnd,oldIndices)
    const next=repeated(after,newStart,newEnd,newIndices)
    if (previous.length!==next.length || !next.every(({key},index)=>key===previous[index].key)) continue
    next.forEach(({index},offset)=>matches.set(index,before[previous[offset].index].node))
  }
  return matches
}

function patchSourceMap(current,next) {
  for (const name of sourceAttributes) {
    const value=next.getAttribute(name)
    if (current.getAttribute(name)===value) continue
    if (value===null) current.removeAttribute(name)
    else current.setAttribute(name,value)
  }
  if (!current.matches('.workspace-diagram')) {
    for (let index=0;index<next.children.length;index++) {
      patchSourceMap(current.children[index],next.children[index])
    }
  }
}

export function animateReviewExit(element) {
  const style=getComputedStyle(element)
  return element.animate([{opacity:1},{opacity:0}],{
    duration:parseFloat(style.getPropertyValue('--dur-exit')),
    easing:style.getPropertyValue('--ease-exit').trim(),
    fill:'forwards',
  })
}

// Keep nodes already in position attached, even when siblings are inserted or removed.
export function reconcileChildren(container,nodes) {
  const keep=new Set(nodes)
  for (const child of [...container.childNodes]) {
    if (!keep.has(child)) child.remove()
  }
  let cursor=container.firstChild
  for (const node of nodes) {
    if (node===cursor) cursor=cursor.nextSibling
    else container.insertBefore(node,cursor)
  }
}

function describeBlocks(container) {
  return [...container.children].map(node=>({node,key:blockKey(node)}))
}

function reconcileBody(body,next,previous,interactive) {
  const blocks=describeBlocks(next)
  const live=matchBlocks(previous,blocks)
  const replacements=new Map()
  const inserted=[]
  for (const [index,block] of blocks.entries()) {
    const node=live.get(index)
    if (node) {
      patchSourceMap(node,block.node)
      updateCitationLinks(node,block.node)
      replacements.set(block.node,node)
      block.node=node
    } else {
      const wrapper=document.createElement('div')
      const placeholder=block.node
      // Keep the rendered separators in their original positions.
      placeholder.replaceWith(wrapper)
      wrapper.append(placeholder)
      hydrateDocumentDiagrams(wrapper,{interactive})
      block.node=wrapper.firstElementChild
      replacements.set(wrapper,block.node)
      inserted.push(block.node)
    }
  }
  const separators=new Map([...body.childNodes].filter(node=>node.nodeType===Node.TEXT_NODE)
    .map(node=>[node.previousSibling,node]))
  const nodes=[...next.childNodes].map(node=>{
    if (replacements.has(node)) return replacements.get(node)
    const previous=node.previousSibling
    const separator=previous ? separators.get(replacements.get(previous)) : separators.get(null)
    return separator?.textContent===node.textContent ? separator : node
  })
  reconcileChildren(body,nodes)
  return {blocks,inserted}
}

export function mountArtifactRenderer(root,{
  sessionId,onNewChatForDocument,onSwitchChat,hideToolbar,beforeBodyRender,drawLegacy,scheduleReferenceHighlights,
}) {
  const $=id=>root.querySelector('#'+id)
  let renderedMarkdown, renderedInteractive, renderedEnvironment, citations
  let blocks=[]

  function draw(snapshot,fields,{doc,historical,annotation,anchorKey}) {
    const general=snapshot.artifact_id==='document'
    root.classList.toggle('markdown-document',general)
    const title=general ? fields.title || 'Untitled document' : legacyArtifactTitle
    const inserted=[]
    let contentChanged=$('artifact-title').textContent!==title
    if (contentChanged) {
      if (anchorKey==='title') hideToolbar()
      inserted.push($('artifact-title'))
      $('artifact-title').textContent=title
    }
    $('artifact-title').tabIndex=general && !historical?0:-1
    $('body').tabIndex=historical?-1:0
    if (historical) {
      $('body').removeAttribute('role')
      $('body').removeAttribute('title')
    } else {
      $('body').setAttribute('role','button')
      $('body').setAttribute('title','Suggest an edit')
    }
    $('architecture').hidden=general
    $('editor').hidden=general || !!historical
    root.querySelector('.board-hint').hidden=!!historical
    $('overview').querySelector('h2').hidden=general
    $('body').classList.toggle('message-body',general)
    if (general) {
      const interactive=!historical
      if (renderedMarkdown!==fields.body || renderedInteractive!==interactive) {
        const body=$('body'), next=document.createElement('div')
        renderedEnvironment={}
        next.innerHTML=renderDocumentMarkdown(fields.body,renderedEnvironment)
        citations=markDocumentCitations(next)
        beforeBodyRender()
        const reconciled=reconcileBody(body,next,renderedInteractive===interactive ? blocks : [],interactive)
        blocks=reconciled.blocks
        inserted.push(...reconciled.inserted)
        fitDocumentDiagrams(body)
        contentChanged=true
        renderedMarkdown=fields.body
        renderedInteractive=interactive
      }
      if (!historical && (citations?.numbers.size || $('body').querySelector('.workspace-diagram'))) {
        $('body').setAttribute('role','group')
      }
      for (const img of $('body').querySelectorAll('img')) img.tabIndex=historical?-1:0
    } else {
      beforeBodyRender()
      renderedMarkdown=undefined
      citations=undefined
      blocks=[]
      $('body').textContent=fields.body
    }
    $('version').textContent='Version '+snapshot.version+annotation
    $('version').parentElement.toggleAttribute('data-version-note',Boolean(annotation))
    $('history-version-label').textContent='v'+snapshot.version
    $('document-changes').dataset.count=doc.pending.length || ''
    const docPath=$('document-path')
    if (docPath) {
      const path=doc?.file_path || ''
      docPath.hidden=!path
      docPath.textContent=path.split('/').pop()
      docPath.title=path
    }
    const docContext=$('document-context')
    const docChats=$('document-chats')
    const newChatBtn=$('new-chat-on-document')
    if (docContext && docChats && newChatBtn) {
      const attached=doc?.attached_sessions || []
      const showContext=!historical && general && Boolean(doc?.doc_id) && Boolean(onNewChatForDocument) && (attached.length>0 || Boolean(doc?.file_path))
      docContext.hidden=!showContext
      if (showContext) {
        const matchingByHarness=new Map()
        for (const entry of attached) {
          if (entry.title!==title) continue
          const matches=matchingByHarness.get(entry.harness) || []
          matches.push(entry.id)
          matchingByHarness.set(entry.harness,matches)
        }
        const chatNumbers=new Map()
        // Recent activity reorders the chips. Number matching chats by their stable IDs.
        for (const matches of matchingByHarness.values()) {
          if (matches.length>1) matches.sort().forEach((id,index)=>chatNumbers.set(id,index+1))
        }
        const current=new Map([...docChats.children].map(chip=>[chip.dataset.sessionId,chip]))
        reconcileChildren(docChats,attached.map(entry=>{
          let chip=current.get(entry.id)
          if (!chip) {
            chip=part('button','document-chat-chip','')
            chip.type='button'
            chip.dataset.sessionId=entry.id
            chip.append(part('span','',''),part('small','',''))
            chip.onclick=()=>{ if (entry.id!==sessionId) onSwitchChat?.(entry.id) }
          }
          const harness=labelForHarness(entry.harness)
          const label=entry.title || 'New session'
          const number=chatNumbers.get(entry.id)
          const provider=number ? harness+' '+number : harness
          chip.setAttribute('aria-current',String(entry.id===sessionId))
          chip.toggleAttribute('data-matches-title',entry.title===title)
          chip.title=[label,provider].join(' · ')
          if (chip.firstElementChild.textContent!==label) chip.firstElementChild.textContent=label
          if (chip.lastElementChild.textContent!==provider) chip.lastElementChild.textContent=provider
          return chip
        }))
        newChatBtn.onclick=()=>onNewChatForDocument(doc.doc_id)
      }
    }
    if (!general) drawLegacy(fields)
    scheduleReferenceHighlights()
    return {general,contentChanged,inserted}
  }

  function matchingSourceLine(source,scope) {
    const body=$('body')
    if (!body.contains(scope) || scope===body) return null
    const path=[]
    let block=scope
    while (block.parentElement!==body) {
      const parent=block.parentElement
      path.unshift([...parent.children].indexOf(block))
      block=parent
    }
    const index=blocks.findIndex(entry=>entry.node===block)
    if (index<0) return null
    const original=document.createElement('div')
    original.innerHTML=renderDocumentMarkdown(source,{})
    markDocumentCitations(original)
    let corresponding=matchBlocks(describeBlocks(original),blocks).get(index)
    for (const child of path) corresponding=corresponding?.children[child]
    return corresponding?.getAttribute('data-source-line') ?? null
  }

  return {
    draw,matchingSourceLine,
    reset(){renderedMarkdown=undefined;blocks=[]},
    get blocks(){return blocks},
    get references(){return renderedEnvironment?.references},
    get citations(){return citations},
  }
}
