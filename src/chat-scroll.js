import { prefersReducedMotion, scrollIntoViewSmooth } from './motion.js'

const scrollKeys=new Set(['ArrowDown','ArrowUp','PageDown','PageUp','Home','End',' '])

export function mountChatScroll(scroller,jump,content=scroller,canFollow=()=>true) {
  let pinned=true, frame=0, expected, paused=false, restoreFrame=0
  const listeners=new AbortController()
  const options={signal:listeners.signal,passive:true}
  const bottom=()=>Math.max(0,scroller.scrollHeight-scroller.clientHeight)
  const nearBottom=()=>bottom()-scroller.scrollTop<=3
  const selected=()=>{
    const selection=document.getSelection()
    return selection && !selection.isCollapsed && selection.containsNode(content,true)
  }
  function indicate() {jump.hidden=pinned || nearBottom() || !scroller.clientHeight}
  function yieldFollow() {
    pinned=false
    cancelAnimationFrame(frame)
    frame=0
    indicate()
  }
  function available() {return !paused && scroller.isConnected && scroller.clientHeight>0}
  function follow() {
    frame=0
    if (!available() || !pinned || !canFollow() || selected()) return
    const top=scroller.scrollTop, destination=bottom(), distance=destination-top
    scroller.scrollTop=distance<=2 || prefersReducedMotion() ? destination : top+Math.max(2,distance*.32)
    expected=scroller.scrollTop
    if (!nearBottom()) frame=requestAnimationFrame(follow)
    else if (scroller.scrollTop!==destination) scroller.scrollTop=expected=destination
  }
  function changed() {
    indicate()
    if (available() && pinned && !frame) frame=requestAnimationFrame(follow)
  }
  function pin() {
    pinned=true
    changed()
  }
  function userIntent() {expected=undefined;yieldFollow()}
  for (const type of ['wheel','touchstart','pointerdown']) scroller.addEventListener(type,userIntent,options)
  scroller.addEventListener('keydown',event=>{
    if (scrollKeys.has(event.key)) userIntent()
  },options)
  scroller.addEventListener('scroll',()=>{
    if (scroller.scrollTop===expected) return
    if (nearBottom() && !selected()) pin()
    else yieldFollow()
  },options)
  document.addEventListener('selectionchange',()=>{
    if (selected()) yieldFollow()
  },options)
  jump.addEventListener('click',()=>{
    document.getSelection()?.removeAllRanges()
    pin()
    scroller.focus({preventScroll:true})
  },options)

  const observer=new ResizeObserver(changed)
  observer.observe(scroller)
  if (content!==scroller) observer.observe(content)

  function capture() {
    const top=scroller.getBoundingClientRect().top
    const anchor=[...content.children].find(item=>item.dataset.chatItem && item.getBoundingClientRect().bottom>top)
    return {pinned,itemId:anchor?.dataset.chatItem,offset:anchor ? anchor.getBoundingClientRect().top-top : 0,
      scrollTop:scroller.scrollTop}
  }
  function restore(anchor) {
    paused=false
    cancelAnimationFrame(restoreFrame)
    restoreFrame=requestAnimationFrame(()=>{
      if (!available()) return
      pinned=anchor?.pinned ?? true
      const item=anchor?.itemId && [...content.children].find(node=>node.dataset.chatItem===anchor.itemId)
      const top=item ? item.getBoundingClientRect().top-scroller.getBoundingClientRect().top+scroller.scrollTop-anchor.offset
        : anchor?.scrollTop || 0
      scroller.scrollTop=expected=pinned ? bottom() : top
      expected=scroller.scrollTop
      changed()
    })
  }
  function pause() {
    paused=true
    cancelAnimationFrame(frame)
    cancelAnimationFrame(restoreFrame)
    frame=restoreFrame=0
  }

  return {
    changed,pin,capture,restore,pause,
    locate(card){
      cancelAnimationFrame(restoreFrame)
      userIntent()
      scrollIntoViewSmooth(scroller,card)
      card.tabIndex=-1
      card.focus({preventScroll:true})
    },
    dispose(){pause();observer.disconnect();listeners.abort()},
  }
}
