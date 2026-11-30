import './document-tools.css'
import { citationRangeRects } from './document-citations.js'

const headings='h1,h2,h3,h4,h5,h6'
const blocks=headings+',p,li,th,td,pre,figcaption,blockquote,svg text'

function searchableText(container) {
  const groups=new Map()
  const walker=document.createTreeWalker(container,NodeFilter.SHOW_TEXT)
  let node
  while ((node=walker.nextNode())) {
    if (!(node instanceof Text)) continue
    const parent=node.parentElement
    if (!node.data || !parent || parent.closest('button,[hidden],title,defs,style,script')) continue
    const block=parent.closest(blocks) || container
    let group=groups.get(block)
    if (!group) {
      group={text:'',segments:[]}
      groups.set(block,group)
    }
    const start=group.text.length
    group.text+=node.data
    group.segments.push({node,start,end:group.text.length})
  }
  return groups.values()
}

function findRanges(containers,query) {
  const literal=[...query].map(character=>'\\u{'+character.codePointAt(0).toString(16)+'}').join('')
  const pattern=new RegExp(literal,'giu')
  const matches=[]
  for (const container of containers) {
    for (const {text,segments} of searchableText(container)) {
      for (const match of text.matchAll(pattern)) {
        const start=match.index, end=start+match[0].length
        const first=segments.find(part=>part.end>start)
        const last=segments.find(part=>part.end>=end)
        const range=new Range()
        range.setStart(first.node,start-first.start)
        range.setEnd(last.node,end-last.start)
        matches.push(range)
      }
    }
  }
  return matches
}

function rangeRects(range) {
  const rects=[]
  for (const rect of citationRangeRects(range) || range.getClientRects()) {
    const previous=rects.at(-1)
    if (previous && Math.abs(previous.top-rect.top)<1 && Math.abs(previous.bottom-rect.bottom)<1 &&
      rect.left>=previous.left && rect.left<=previous.left+previous.width+1) {
      previous.width=Math.max(previous.width,rect.right-previous.left)
    } else {
      const {top,bottom,left,width,height}=rect
      rects.push({top,bottom,left,width,height})
    }
  }
  return rects
}

export function mountDocumentNavigation(root,signal) {
  const $=id=>root.querySelector('#'+id)
  const tools=$('document-tools'), body=$('body'), title=$('artifact-title')
  const outline=$('document-outline'), outlinePanel=$('document-outline-panel')
  const outlineItems=$('document-outline-items')
  const find=$('document-find'), panel=$('document-find-panel'), input=$('document-find-query')
  const previous=$('document-find-previous'), next=$('document-find-next')
  const scroll=root.querySelector('.scroll'), highlights=root.querySelector('.document-find-highlights')
  let results=[],active=0,frame=0
  input.maxLength=160

  function drawHighlights() {
    frame=0
    highlights.replaceChildren()
    if (panel.hidden || !results.length) return
    const bounds=scroll.getBoundingClientRect()
    const marks=document.createDocumentFragment()
    for (const [index,range] of results.entries()) {
      for (const rect of rangeRects(range)) {
        if (rect.bottom<bounds.top || rect.top>bounds.bottom || !rect.width) continue
        const mark=document.createElement('span')
        mark.className=index===active?'document-find-match active':'document-find-match'
        Object.assign(mark.style,{
          top:(rect.top-bounds.top+scroll.scrollTop)+'px',
          left:(rect.left-bounds.left+scroll.scrollLeft)+'px',
          width:rect.width+'px',height:rect.height+'px',
        })
        marks.append(mark)
      }
    }
    highlights.append(marks)
  }

  function scheduleHighlights() {
    if (!frame && !panel.hidden) frame=requestAnimationFrame(drawHighlights)
  }

  function updateCount() {
    $('document-find-count').textContent=results.length ? (active+1)+' of '+results.length : input.value.trim()?'No matches':''
    previous.disabled=next.disabled=!results.length
  }

  function reveal() {
    if (results.length) {
      const range=results[active]
      const rect=citationRangeRects(range)?.[0] || range.getBoundingClientRect()
      const visible=scroll.getBoundingClientRect()
      if (rect.top<visible.top || rect.bottom>visible.bottom) {
        scroll.scrollTop+=rect.top-visible.top-visible.height/3
      }
      const stage=results[active].startContainer.parentElement.closest('.workspace-diagram-stage')
      if (stage) {
        const viewport=stage.getBoundingClientRect()
        if (rect.left<viewport.left || rect.right>viewport.left+stage.clientWidth) {
          stage.scrollLeft+=rect.left-viewport.left-(stage.clientWidth-rect.width)/2
        }
      }
    }
    updateCount()
    scheduleHighlights()
  }

  function search(jump) {
    const query=input.value.trim()
    results=query ? findRanges([title,body],query) : []
    active=Math.min(active,Math.max(0,results.length-1))
    if (jump) reveal()
    else {
      updateCount()
      scheduleHighlights()
    }
  }

  function navigate(direction) {
    if (results.length) {
      active=(active+direction+results.length)%results.length
      reveal()
    }
  }

  function showOutline(show) {
    outlinePanel.hidden=!show
    outline.setAttribute('aria-expanded',String(show))
    if (show) updateOutline()
  }

  function updateOutline() {
    const items=[...body.querySelectorAll(headings)].map(heading=>{
      const item=document.createElement('li')
      item.style.setProperty('--outline-indent',String(Number(heading.tagName.slice(1))-1))
      const jump=document.createElement('button')
      jump.type='button'
      jump.textContent=heading.textContent
      jump.onclick=()=>{
        heading.tabIndex=-1
        heading.focus({preventScroll:true})
        heading.scrollIntoView({block:'start'})
      }
      item.append(jump)
      return item
    })
    if (!items.length) {
      const empty=document.createElement('li')
      empty.textContent='No headings in this document.'
      items.push(empty)
    }
    outlineItems.replaceChildren(...items)
  }

  function showFind(show,{focus=true}={}) {
    panel.hidden=!show
    find.setAttribute('aria-expanded',String(show))
    if (show) {
      showOutline(false)
      search(false)
      if (focus) { input.focus();input.select() }
    } else {
      results=[]
      highlights.replaceChildren()
      if (focus) find.focus({preventScroll:true})
    }
  }

  outline.onclick=()=>{
    const show=outlinePanel.hidden
    if (show) showFind(false,{focus:false})
    showOutline(show)
  }
  find.onclick=()=>showFind(panel.hidden)
  $('document-find-close').onclick=()=>showFind(false)
  input.oninput=()=>{active=0;search(true)}
  panel.onsubmit=event=>{event.preventDefault();navigate(1)}
  previous.onclick=()=>navigate(-1)
  panel.addEventListener('keydown',event=>{
    if (event.key==='Escape') {
      event.preventDefault()
      event.stopPropagation()
      showFind(false)
    } else if (event.key==='Enter' && event.shiftKey) {
      event.preventDefault()
      navigate(-1)
    }
  })
  outlinePanel.addEventListener('keydown',event=>{
    if (event.key==='Escape') {
      event.stopPropagation()
      showOutline(false)
      outline.focus({preventScroll:true})
    }
  })
  document.addEventListener('keydown',event=>{
    if (event.key.toLowerCase()!=='f' || (!event.metaKey && !event.ctrlKey) || event.altKey ||
      event.shiftKey || event.defaultPrevented || !find.getClientRects().length ||
      document.querySelector('dialog[open]')) return
    const focus=document.activeElement
    const selection=focus===document.body && document.getSelection()
    if (!root.contains(focus) && !(selection && !selection.isCollapsed && root.contains(selection.anchorNode))) return
    event.preventDefault()
    showFind(true)
  },{signal})
  scroll.addEventListener('scroll',scheduleHighlights,true)
  const observer=new ResizeObserver(scheduleHighlights)
  observer.observe(scroll)
  observer.observe(body)
  return {
    dispose() {
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
    },
    render({visible,editable,contentChanged}) {
      tools.hidden=!visible
      $('document-edit-source').hidden=!editable
      if (!visible) {
        showOutline(false)
        showFind(false,{focus:false})
      } else if (contentChanged) {
        if (!outlinePanel.hidden) updateOutline()
        if (!panel.hidden) search(false)
      }
    },
  }
}
