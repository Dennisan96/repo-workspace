import { animateIn } from './motion.js'
function mentionAtCursor(input) {
  const end=input.selectionEnd
  if (end!==input.selectionStart) return null
  const start=input.value.lastIndexOf('@',end-1)
  if (start<0 || start===end || (start>0 && !/[\s([{“‘"']/.test(input.value[start-1]))) return null
  const query=input.value.slice(start+1,end)
  if (query.length>80 || !/^[\p{L}\p{M}\p{N}_ -]*$/u.test(query)) return null
  return {start,end,query}
}

function part(tag,className,text) {
  const element=document.createElement(tag)
  element.className=className
  element.textContent=text
  return element
}

export function mountCommentMentions(input,menu,comments,insert) {
  const list=menu.querySelector('[role="listbox"]')
  const empty=menu.querySelector('[role="status"]')
  let current, dismissed, active=0, matches=[], composing=false

  const signature=mention=>mention && JSON.stringify(mention)
  function close() {
    menu.hidden=true
    current=null
    input.removeAttribute('aria-activedescendant')
  }
  function select(index,scroll=false) {
    active=index
    for (const [position,option] of Array.from(list.children).entries()) {
      option.setAttribute('aria-selected',String(position===index))
    }
    const option=list.children[index]
    if (option) {
      input.setAttribute('aria-activedescendant',option.id)
      if (scroll) option.scrollIntoView({block:'nearest'})
    } else input.removeAttribute('aria-activedescendant')
  }
  function use(index) {
    const range=mentionAtCursor(input)
    const match=matches[index]
    if (!match || signature(range)!==signature(current)) return close()
    close()
    insert(match.reference.id,range)
  }
  function refresh() {
    const mention=!composing && document.activeElement===input && mentionAtCursor(input)
    if (!mention || signature(mention)===dismissed) return close()

    const previous=signature(mention)===signature(current) ? matches[active]?.reference.id : null
    const words=mention.query.trim().toLocaleLowerCase().split(/\s+/)
    const available=comments()
    matches=available.filter(({reference})=>{
      const searchable=[reference.comment,reference.excerpt,reference.label].join(' ').toLocaleLowerCase()
      return words.every(word=>searchable.includes(word))
    }).slice(0,10)
    list.replaceChildren(...matches.map(({reference,shared},index)=>{
      const option=part('div','comment-mention-option','')
      option.id='comment-mention-option-'+index
      option.setAttribute('role','option')
      const body=part('div','comment-mention-body','')
      body.append(part('div','comment-mention-title',reference.comment))
      if (reference.excerpt) body.append(part('div','comment-mention-quote',reference.excerpt))
      option.append(body,part('span',shared ? 'comment-mention-state' : 'comment-mention-state unsent',shared ? 'Shared' : 'Unsent'))
      option.onclick=()=>use(index)
      return option
    }))
    empty.hidden=matches.length>0
    empty.textContent=available.length ? 'No matching comments' : 'No document comments yet'
    const opening=menu.hidden
    menu.hidden=false
    if (opening) animateIn(menu,'menu')
    current=mention
    select(Math.max(0,matches.findIndex(({reference})=>reference.id===previous)))
  }
  function dismiss() {
    dismissed=signature(mentionAtCursor(input))
    close()
  }

  input.addEventListener('input',()=>{dismissed=null;refresh()})
  input.addEventListener('focus',refresh)
  input.addEventListener('selectionchange',refresh)
  input.addEventListener('click',refresh)
  input.addEventListener('keyup',event=>{
    if (['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) refresh()
  })
  input.addEventListener('blur',close)
  input.addEventListener('compositionstart',()=>{composing=true;close()})
  input.addEventListener('compositionend',()=>{composing=false;refresh()})
  input.addEventListener('keydown',event=>{
    if (event.isComposing || composing || menu.hidden) return
    if (event.key==='Escape') {
      event.preventDefault()
      dismiss()
    } else if (event.key==='Enter' && !event.shiftKey) {
      event.preventDefault()
      if (matches.length) use(active)
    } else if (event.key==='ArrowDown' || event.key==='ArrowUp') {
      if (!matches.length) return
      event.preventDefault()
      const direction=event.key==='ArrowDown' ? 1 : -1
      select((active+direction+matches.length)%matches.length,true)
    }
  })
  // Keep the caret and query intact when choosing an option with the pointer.
  list.addEventListener('mousedown',event=>{
    if (event.target.closest('[role="option"]')) event.preventDefault()
  })

  return {refresh,dismiss}
}
