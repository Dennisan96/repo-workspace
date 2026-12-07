import { prefersReducedMotion } from './motion.js'

const graphemes=new Intl.Segmenter(undefined,{granularity:'grapheme'})

function selected(block) {
  const selection=document.getSelection()
  return selection && !selection.isCollapsed && selection.containsNode(block,true)
}

function compatible(before,after) {
  return before?.nodeType===after.nodeType && before.nodeName===after.nodeName
}

// Appending to existing text nodes leaves a Range's endpoints intact.
function extendsText(before,after) {
  if (before.isEqualNode(after)) return true
  if (!compatible(before,after)) return false
  if (before instanceof Text && after instanceof Text) return after.data.startsWith(before.data)
  return before instanceof Element && after instanceof Element &&
    before.attributes.length===after.attributes.length &&
    [...before.attributes].every(({name,value})=>after.getAttribute(name)===value) &&
    (after.hasAttribute('data-chat-image') || (before.childNodes.length===after.childNodes.length &&
      [...before.childNodes].every((child,index)=>extendsText(child,after.childNodes[index]))))
}

function patch(before,after) {
  if (before.isEqualNode(after)) return
  if (before instanceof Text && after instanceof Text) {
    if (after.data.startsWith(before.data)) before.appendData(after.data.slice(before.length))
    else before.data=after.data
    return
  }
  if (!(before instanceof Element) || !(after instanceof Element)) return
  for (const name of before.getAttributeNames()) {
    if (!after.hasAttribute(name)) before.removeAttribute(name)
  }
  for (const {name,value} of after.attributes) {
    if (before.getAttribute(name)!==value) before.setAttribute(name,value)
  }
  // The output renderer owns thumbnail nodes inside Markdown image slots.
  if (after.hasAttribute('data-chat-image')) return
  const next=[...after.childNodes]
  for (const [index,child] of next.entries()) {
    const current=before.childNodes[index]
    if (compatible(current,child)) patch(current,child)
    else if (current) current.replaceWith(child)
    else before.append(child)
  }
  while (before.childNodes.length>next.length) before.lastChild.remove()
}

// Markdown-it resolves references against the whole message. Compare each
// top-level token group so that only changed blocks move or mutate in the DOM.
function renderedBlocks(markdown,source) {
  /** @type {Record<string,unknown>} */
  const env={}
  const tokens=markdown.parse(source,env)
  const blocks=[]
  let first=0, depth=0
  for (let i=0;i<tokens.length;i++) {
    depth+=tokens[i].nesting
    if (depth) continue
    blocks.push(markdown.renderer.render(tokens.slice(first,i+1),markdown.options,env))
    first=i+1
  }
  return blocks
}

export function mountChatMarkdown(body,markdown,changed) {
  const template=document.createElement('template')
  const blocks=[]
  let target='', visible='', frame=0, deadline=0, live=false, deferred=false
  const motion=matchMedia('(prefers-reduced-motion: reduce)')

  function paint(text) {
    visible=text
    deferred=false
    const next=renderedBlocks(markdown,text)
    for (let i=0;i<Math.max(blocks.length,next.length);i++) {
      const old=blocks[i], html=next[i]
      if (old?.html===html) continue
      if (html===undefined) {
        if (selected(old.element)) {
          deferred=true
          continue
        }
        old.element.remove()
        blocks[i]=undefined
        continue
      }
      template.innerHTML=html
      const element=template.content.firstElementChild
      if (!element) continue
      if (old && selected(old.element) && !extendsText(old.element,element)) {
        deferred=true
        continue
      }
      if (old && compatible(old.element,element)) {
        const scroll=[...old.element.querySelectorAll('pre,table')].map(node=>node.scrollLeft)
        const left=old.element.scrollLeft
        patch(old.element,element)
        old.element.scrollLeft=left
        old.element.querySelectorAll('pre,table').forEach((node,index)=>{node.scrollLeft=scroll[index] || 0})
        old.html=html
      } else {
        if (old) old.element.replaceWith(element)
        else body.insertBefore(element,blocks.slice(i+1).find(Boolean)?.element || null)
        blocks[i]={element,html}
      }
    }
    while (blocks.length && !blocks.at(-1)) blocks.pop()
    changed()
  }

  function refreshSelection() {
    if (deferred && body.isConnected) paint(visible)
  }
  function flush() {
    cancelAnimationFrame(frame)
    frame=0
    deadline=0
    if (visible!==target) paint(target)
  }
  function reveal(now) {
    frame=0
    if (!live || !visible || now>=deadline || prefersReducedMotion() || !target.startsWith(visible)) {
      flush()
      return
    }
    const remaining=target.slice(visible.length)
    const length=Math.ceil(remaining.length/Math.max(1,(deadline-now)/16))
    const parts=graphemes.segment(target)
    const segment=parts.containing(Math.min(target.length-1,visible.length+length-1))
    paint(target.slice(0,segment.index+segment.segment.length))
    if (visible!==target) frame=requestAnimationFrame(reveal)
    else deadline=0
  }
  function visibility() {
    if (document.hidden || prefersReducedMotion()) flush()
  }
  document.addEventListener('selectionchange',refreshSelection)
  document.addEventListener('visibilitychange',visibility)
  motion.addEventListener('change',visibility)
  return {
    render(text,streaming=false,atPaintFrame=false) {
      live=streaming
      body.toggleAttribute('data-chat-streaming',live && Boolean(text))
      target=text
      if (!live || document.hidden || prefersReducedMotion() || !body.isConnected) flush()
      else if (!visible && atPaintFrame) flush()
      else if (target!==visible && !frame) {
        deadline=performance.now()+84
        frame=requestAnimationFrame(reveal)
      }
    },
    dispose(){
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange',refreshSelection)
      document.removeEventListener('visibilitychange',visibility)
      motion.removeEventListener('change',visibility)
    },
  }
}
