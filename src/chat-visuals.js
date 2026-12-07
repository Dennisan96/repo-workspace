import './chat-visuals.css'
import frameTemplate from './chat-visual-frame.html?raw'
import { graphIcon } from './icons.js'
import { resolveTheme } from './themes.js'

const element=(tag,className,text='')=>Object.assign(document.createElement(tag),{className,textContent:text})
const button=(label,act)=>{
  const control=element('button','quiet chat-visual-action',label)
  control.type='button'
  control.onclick=act
  return control
}

function documentFor({html,css}) {
  const {mode,preview}=resolveTheme(document.documentElement.dataset.theme)
  return frameTemplate
    .replace('/* scheme */ light',mode)
    .replace('/* palette */',`--visual-bg:${preview.doc};--visual-ink:${preview.ink};--visual-accent:${preview.accent};`)
    .replace('/* generated css */',()=>css)
    .replace('<!-- generated body -->',()=>html)
}

function visualFrame(title) {
  const frame=element('iframe','chat-visual-frame')
  frame.title=title
  frame.setAttribute('sandbox','')
  frame.referrerPolicy='no-referrer'
  return frame
}

export function mountChatVisuals(read,scroll) {
  const views=new Map()
  let active
  const observer=new IntersectionObserver(entries=>{
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      observer.unobserve(entry.target)
      const view=views.get(entry.target.getAttribute('data-chat-item'))
      if (view) void load(view)
    }
  })
  const theme=new MutationObserver(()=>{
    for (const view of views.values()) {
      if (!view.content) continue
      view.frame.srcdoc=documentFor(view.content)
    }
  })
  theme.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']})

  function close(restore=true) {
    if (!active) return
    const {view,anchor}=active
    active=null
    view.dialog.close()
    view.dialog.setAttribute('role','group')
    view.dialog.open=true
    if (restore && view.card.isConnected) {
      view.expand.focus({preventScroll:true})
      scroll.restore({...anchor,pinned:false})
    }
  }

  function open(view) {
    if (active || !view.content) return
    active={view,anchor:scroll.capture()}
    scroll.pause()
    // Promote the existing frame so local controls retain their state.
    view.dialog.open=false
    view.dialog.removeAttribute('role')
    view.dialog.showModal()
    view.dismiss.focus({preventScroll:true})
  }

  function viewer(view,frame) {
    const dialog=element('dialog','chat-image-viewer chat-visual-viewer')
    dialog.setAttribute('aria-label',view.title)
    dialog.setAttribute('role','group')
    dialog.open=true
    const header=element('header','chat-image-viewer-header')
    const dismiss=button('Close',()=>close())
    header.append(element('h2','',view.title),dismiss)
    dialog.append(header,frame)
    dialog.addEventListener('cancel',event=>{
      event.preventDefault()
      close()
    })
    dialog.onclick=event=>{if (event.target===dialog) close()}
    view.dismiss=dismiss
    view.dialog=dialog
    return dialog
  }

  async function load(view) {
    if (view.loading || view.content) return
    view.loading=true
    view.status.textContent='Loading visual…'
    view.retry.setAttribute('aria-disabled','true')
    try {
      const payload=await read(view.id)
      if (views.get(view.card.dataset.chatItem)!==view) return
      const frame=visualFrame(view.title)
      frame.srcdoc=documentFor(payload)
      view.content=payload
      view.frame=frame
      const retryFocused=document.activeElement===view.retry
      view.stage.classList.remove('chat-visual-placeholder')
      view.stage.replaceChildren(viewer(view,frame))
      view.expand.hidden=false
      if (retryFocused) view.expand.focus({preventScroll:true})
    } catch {
      if (views.get(view.card.dataset.chatItem)!==view) return
      view.status.textContent='This visual could not be loaded.'
      view.retry.hidden=false
      view.retry.removeAttribute('aria-disabled')
    } finally {
      view.loading=false
      scroll.changed()
    }
  }

  return {
    create(item) {
      const card=element('section','chat-item chat-visual')
      card.dataset.chatItem=item.id
      card.dataset.visualTurn=item.runId
      const title=item.title || 'Chat visual'
      const heading=element('h3','chat-visual-title',title)
      heading.id='chat-visual-'+item.visualId
      card.setAttribute('aria-labelledby',heading.id)
      card.style.setProperty('--visual-height',`${Math.min(800,Math.max(120,Number(item.height) || 280))}px`)
      const header=element('header','chat-visual-header')
      const stage=element('div','chat-visual-stage chat-visual-placeholder')
      const status=element('span','','Loading visual…')
      status.setAttribute('role','status')
      const view={card,title,stage,status,id:item.visualId,expand:null,retry:null,frame:null,content:null,loading:false}
      const expand=button('Expand',()=>open(view))
      const icon=graphIcon('expand')
      icon.setAttribute('aria-hidden','true')
      expand.prepend(icon)
      expand.setAttribute('aria-label','Expand '+title)
      expand.setAttribute('aria-haspopup','dialog')
      expand.hidden=true
      view.expand=expand
      view.retry=button('Retry',()=>void load(view))
      view.retry.hidden=true
      header.append(heading,expand)
      stage.append(status,view.retry)
      card.append(header,stage)
      views.set(item.id,view)
      observer.observe(card)
      return card
    },
    remove(id) {
      const view=views.get(id)
      if (!view) return
      if (active?.view===view) close()
      observer.unobserve(view.card)
      views.delete(id)
    },
    close:()=>close(false),
    dispose() {
      close(false)
      observer.disconnect()
      theme.disconnect()
      views.clear()
    },
  }
}
