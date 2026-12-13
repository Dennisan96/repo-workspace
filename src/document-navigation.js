import './document-tools.css'
import { citationRangeRects } from './document-citations.js'
import { diagramStage, targetRect } from './artifact-selection.js'
import { prefersReducedMotion, smoothScrollTo } from './motion.js'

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
  const actions=$('document-actions'), actionToggle=actions.querySelector('summary')
  const outline=$('document-outline'), outlinePanel=$('document-outline-panel')
  const outlineItems=$('document-outline-items')
  const find=$('document-find'), panel=$('document-find-panel'), input=$('document-find-query')
  const previous=$('document-find-previous'), next=$('document-find-next')
  const scroll=root.querySelector('.scroll'), highlights=root.querySelector('.document-find-highlights')
  let results=[],active=0,frame=0,arrival,cancelMotion
  const marks=new Map()
  input.maxLength=160

  function drawHighlights(stage=null) {
    if (!stage) frame=0
    if (panel.hidden) return
    const bounds=scroll.getBoundingClientRect()
    const left=scroll.scrollLeft-bounds.left, top=scroll.scrollTop-bounds.top
    const limit=stage?.getBoundingClientRect()
    const geometry=[]
    for (const [index,entry] of results.entries()) {
      if (stage && entry.stage!==stage) continue
      const clip=limit || entry.stage?.getBoundingClientRect()
      for (const [ordinal,rect] of rangeRects(entry.range).entries()) {
        const x=Math.max(rect.left,clip?.left ?? -Infinity)
        const right=Math.min(rect.left+rect.width,clip?.right ?? Infinity)
        if (right>x) geometry.push({key:index+':'+ordinal,index,stage:entry.stage,x,y:rect.top,width:right-x,height:rect.height})
      }
    }
    const keep=new Set()
    for (const box of geometry) {
      let mark=marks.get(box.key)?.node
      if (!mark) {
        mark=document.createElement('span')
        highlights.append(mark)
      }
      keep.add(box.key)
      marks.set(box.key,{node:mark,stage:box.stage})
      mark.className=box.index===active?'document-find-match active':'document-find-match'
      Object.assign(mark.style,{top:box.y+top+'px',left:box.x+left+'px',width:box.width+'px',height:box.height+'px'})
    }
    for (const [key,record] of marks) {
      if ((!stage || record.stage===stage) && !keep.has(key)) {
        record.node.remove()
        marks.delete(key)
      }
    }
  }

  function scheduleHighlights() {
    if (!frame && !panel.hidden) frame=requestAnimationFrame(()=>drawHighlights())
  }

  function cancelReveal() {
    cancelMotion?.()
    cancelMotion=null
    arrival?.remove()
    arrival=null
  }

  function revealTarget(target,{align='nearest',immediate=false,horizontalOnly=false}={}) {
    cancelReveal()
    const range=target instanceof Range
    const stage=diagramStage(range ? target.startContainer.parentElement : target)
    const first=Array.isArray(target) ? target[0] : target
    const measure=()=>range ? citationRangeRects(target)?.[0] || target.getBoundingClientRect()
      : targetRect(target) || targetRect(first)
    const rect=measure()
    if (!rect) return
    const moves=[]
    if (stage) {
      const viewport=stage.getBoundingClientRect()
      if (rect.left<viewport.left-1 || rect.right>viewport.left+stage.clientWidth+1) {
        moves.push([stage,{left:stage.scrollLeft+rect.left-viewport.left-(stage.clientWidth-rect.width)/2}])
      }
    }
    const pane=scroll.getBoundingClientRect()
    const top=panel.hidden ? pane.top : Math.max(pane.top,panel.getBoundingClientRect().bottom+6)
    if (!horizontalOnly && (align!=='nearest' || rect.top<top || rect.bottom>pane.bottom)) {
      const offset=top-pane.top+(align==='start' ? 8 : (pane.bottom-top)/3)
      moves.push([scroll,{top:scroll.scrollTop+rect.top-pane.top-offset}])
    }
    const simple=immediate || prefersReducedMotion()
    const cancels=moves.map(([scroller,options])=>{
      if (simple) scroller.scrollTo({...options,behavior:'instant'})
      else return smoothScrollTo(scroller,options)
    })
    const controller=new AbortController()
    const cancelOnInput=()=>cancelReveal()
    for (const event of ['wheel','touchstart','pointerdown','keydown']) {
      root.addEventListener(event,cancelOnInput,{passive:true,signal:controller.signal})
    }
    let timer
    cancelMotion=()=>{
      clearTimeout(timer)
      controller.abort()
      cancels.forEach(cancel=>cancel?.())
    }
    const land=()=>{
      if (range ? !target.startContainer.isConnected : !first.isConnected) return
      const box=measure()
      if (!box?.width || !box.height) return
      const panelRect=scroll.getBoundingClientRect()
      const clip=stage?.getBoundingClientRect()
      const x=Math.max(box.left,clip?.left ?? box.left)
      const width=Math.min(box.right,clip?.right ?? box.right)-x
      if (width<=0) return
      arrival=document.createElement('span')
      arrival.className='doc-arrival'
      arrival.setAttribute('aria-hidden','true')
      Object.assign(arrival.style,{left:x-panelRect.left+scroll.scrollLeft+'px',
        top:box.top-panelRect.top+scroll.scrollTop+'px',width:width+'px',height:box.height+'px'})
      scroll.append(arrival)
      timer=setTimeout(cancelReveal,650)
    }
    if (cancels.some(Boolean)) {
      const duration=parseFloat(getComputedStyle(scroll).getPropertyValue('--dur-layout'))
      timer=setTimeout(land,duration+34)
    } else land()
  }

  function updateCount() {
    $('document-find-count').textContent=results.length ? (active+1)+' of '+results.length : input.value.trim()?'No matches':''
    previous.disabled=next.disabled=!results.length
  }

  function reveal() {
    if (results.length) revealTarget(results[active].range)
    else cancelReveal()
    updateCount()
    scheduleHighlights()
  }

  function search(jump) {
    const query=input.value.trim()
    results=query ? findRanges([title,body],query).map(range=>({range,stage:diagramStage(range.startContainer.parentElement)})) : []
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
      jump.onclick=event=>{
        showOutline(false)
        heading.tabIndex=-1
        heading.focus({preventScroll:true})
        revealTarget(heading,{align:'start',immediate:event.detail===0})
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
      actions.open=false
      showOutline(false)
      search(false)
      if (focus) { input.focus();input.select() }
    } else {
      results=[]
      cancelReveal()
      marks.clear()
      highlights.replaceChildren()
      if (focus) actionToggle.focus({preventScroll:true})
    }
  }

  outline.onclick=()=>{
    const show=outlinePanel.hidden
    if (show) showFind(false,{focus:false})
    showOutline(show)
  }
  actions.addEventListener('click',event=>{
    const action=event.target.closest('button')
    if (action && action!==find) {
      actions.open=false
      actionToggle.focus({preventScroll:true})
    }
  },{capture:true,signal})
  actions.addEventListener('keydown',event=>{
    if (event.key==='Escape' && actions.open) {
      event.preventDefault()
      event.stopPropagation()
      actions.open=false
      actionToggle.focus({preventScroll:true})
    }
  },{signal})
  actions.addEventListener('toggle',()=>{
    if (actions.open) showOutline(false)
  },{signal})
  document.addEventListener('pointerdown',event=>{
    if (actions.open && !actions.contains(event.target)) actions.open=false
    if (!outlinePanel.hidden && !tools.contains(event.target)) showOutline(false)
  },{signal})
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
  tools.addEventListener('keydown',event=>{
    if (event.key==='Escape' && !outlinePanel.hidden) {
      event.stopPropagation()
      showOutline(false)
      outline.focus({preventScroll:true})
    }
  })
  document.addEventListener('keydown',event=>{
    if (event.key.toLowerCase()!=='f' || (!event.metaKey && !event.ctrlKey) || event.altKey ||
      event.shiftKey || event.defaultPrevented || !outline.getClientRects().length ||
      document.querySelector('dialog:modal')) return
    const focus=document.activeElement
    const selection=focus===document.body && document.getSelection()
    if (!root.contains(focus) && !(selection && !selection.isCollapsed && root.contains(selection.anchorNode))) return
    event.preventDefault()
    showFind(true)
  },{signal})
  scroll.addEventListener('scroll',event=>{
    if (event.target.matches('.workspace-diagram-stage')) drawHighlights(event.target)
  },{capture:true,signal})
  body.addEventListener('load',scheduleHighlights,{capture:true,signal})
  body.addEventListener('citation-layout',scheduleHighlights,{signal})
  window.addEventListener('resize',cancelReveal,{signal})
  const observer=new ResizeObserver(scheduleHighlights)
  observer.observe(scroll)
  observer.observe(body)
  return {
    cancelReveal,revealTarget,
    dispose() {
      cancelReveal()
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
    },
    render({visible,editable,contentChanged}) {
      tools.hidden=!visible
      find.hidden=!visible
      $('document-edit-source').hidden=!editable
      if (!visible) {
        showOutline(false)
        showFind(false,{focus:false})
      } else if (contentChanged) {
        cancelReveal()
        if (!outlinePanel.hidden) updateOutline()
        if (!panel.hidden) search(false)
      }
    },
  }
}
