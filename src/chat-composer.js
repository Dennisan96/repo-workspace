import { prefersReducedMotion } from './motion.js'

export function mountChatComposer(root,prompt,changed) {
  const composer=prompt.closest('form')
  const greeting=root.querySelector('.greeting')
  const backdrop=prompt.previousElementSibling
  const measure=document.createElement('div')
  measure.className='reference-backdrop chat-prompt-measure'
  measure.setAttribute('aria-hidden','true')
  prompt.parentElement.append(measure)
  const motion=matchMedia('(prefers-reduced-motion: reduce)')
  let origin, glide, fade, ghost, resize=0, height, width

  function cancelGlide() {
    origin=null
    glide?.cancel()
    fade?.cancel()
    ghost?.remove()
    ghost=null
  }

  function prepare() {
    if (prefersReducedMotion() || !root.isConnected || root.classList.contains('has-history') ||
      root.classList.contains('has-document') && document.documentElement.dataset.theme==='manuscript') return
    origin={composer:composer.getBoundingClientRect(),greeting:greeting.getBoundingClientRect()}
  }

  function setLayout(history,hasDocument,restoring) {
    const before=origin
    origin=null
    if (!history || restoring) cancelGlide()
    root.classList.toggle('has-history',history)
    root.classList.toggle('has-document',hasDocument)
    if (!before || !history || restoring || !root.isConnected) return
    const end=composer.getBoundingClientRect()
    if (!end.width || !before.composer.width) return
    const easing=getComputedStyle(composer).getPropertyValue('--ease-enter').trim()
    glide=composer.animate([
      {translate:(before.composer.left-end.left+(before.composer.width-end.width)/2)+'px '+(before.composer.top-end.top)+'px',
        width:before.composer.width+'px'},
      {translate:'0 0',width:end.width+'px'},
    ],{duration:220,easing})
    if (before.greeting.width) {
      const view=root.getBoundingClientRect()
      ghost=/** @type {HTMLElement} */ (greeting.cloneNode(true))
      ghost.classList.add('chat-greeting-exit')
      ghost.inert=true
      ghost.setAttribute('aria-hidden','true')
      Object.assign(ghost.style,{top:before.greeting.top-view.top+'px',left:before.greeting.left-view.left+'px',
        width:before.greeting.width+'px'})
      root.append(ghost)
      const layer=ghost
      fade=layer.animate([{opacity:1},{opacity:0}],{duration:140,easing})
      void fade.finished.then(()=>layer.remove(),()=>layer.remove())
    }
  }

  function size() {
    if (resize) return
    resize=requestAnimationFrame(()=>{
      resize=0
      if (!prompt.isConnected || !prompt.clientWidth) return
      const style=getComputedStyle(prompt)
      const line=parseFloat(style.lineHeight)
      const padding=parseFloat(style.paddingTop)+parseFloat(style.paddingBottom)
      const lines=root.classList.contains('folio-stage') ? 1 : 2
      const min=Math.max(parseFloat(style.minHeight) || 0,line*lines+padding)
      const max=Math.max(min,Math.min(line*8+padding,window.innerHeight*.30))
      const top=prompt.scrollTop
      measure.style.width=prompt.clientWidth+'px'
      measure.textContent=prompt.value+'​'
      const natural=measure.scrollHeight
      const next=Math.min(max,Math.max(min,natural))
      if (next!==height) {
        height=next
        prompt.style.height=next+'px'
      }
      prompt.style.overflowY=natural>max ? 'auto' : 'hidden'
      prompt.scrollTop=top
      syncBackdrop()
      changed()
    })
  }

  function syncBackdrop() {
    backdrop.style.width=prompt.clientWidth+'px'
    backdrop.scrollTop=prompt.scrollTop
    backdrop.scrollLeft=prompt.scrollLeft
  }

  function onViewportResize() {
    // The first-message animation uses positions measured in the previous viewport.
    cancelGlide()
    size()
  }

  const observer=new ResizeObserver(()=>{
    syncBackdrop()
    if (width!==prompt.clientWidth) {
      width=prompt.clientWidth
      size()
    }
  })
  observer.observe(prompt)
  window.addEventListener('resize',onViewportResize)
  motion.addEventListener('change',cancelGlide)
  return {prepare,setLayout,size,cancelGlide,dispose(){
    cancelGlide()
    cancelAnimationFrame(resize)
    observer.disconnect()
    window.removeEventListener('resize',onViewportResize)
    motion.removeEventListener('change',cancelGlide)
  }}
}
