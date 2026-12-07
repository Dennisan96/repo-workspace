import MarkdownIt from 'markdown-it'
import { graphIcon } from './icons.js'
import { mountChatMarkdown } from './chat-markdown.js'
import { reconcileChildren } from './chat-dom.js'

const assistantMarkdown=new MarkdownIt({html:false,linkify:false,breaks:false})
// Parse blocked image destinations so they can show a label and reason.
// Keep the normal URL validation for clickable links.
const validateLink=assistantMarkdown.validateLink
assistantMarkdown.validateLink=()=>true
assistantMarkdown.renderer.rules.link_open=(tokens,index,options,_env,renderer)=>{
  const token=tokens[index]
  const href=token.attrIndex('href')
  if (href!==-1 && !validateLink(token.attrs[href][1])) token.attrs.splice(href,1)
  return renderer.renderToken(tokens,index,options)
}
assistantMarkdown.renderer.rules.image=(tokens,index,options,env,renderer)=>{
  const token=tokens[index]
  const escape=assistantMarkdown.utils.escapeHtml
  const caption=renderer.renderInlineAsText(token.children,options,env) || 'Image'
  return '<span data-chat-image="'+escape(token.attrGet('src'))+'" data-image-caption="'+escape(caption)+'"></span>'
}
const el=(tag,className='',text='')=>Object.assign(document.createElement(tag),{className,textContent:text})
const imageIcon=name=>{
  const icon=graphIcon(name)
  icon.setAttribute('aria-hidden','true')
  return icon
}
const labelFor=part=>part.caption || 'Image'

// Each mount owns its session's reads and one viewer. Native history can use the
// same renderer by supplying a reader scoped to its transcript.
export function mountChatOutput(root,read,{autoLoad=true}={}) {
  const dialog=el('dialog','chat-image-viewer')
  const heading=el('h2')
  heading.id='chat-image-'+crypto.randomUUID()
  dialog.setAttribute('aria-labelledby',heading.id)
  const close=el('button','icon-button')
  close.type='button'
  close.setAttribute('aria-label','Close image')
  close.append(imageIcon('close'))
  const header=el('div','chat-image-viewer-header')
  header.append(heading,close)
  const stage=el('div','chat-image-stage')
  dialog.append(header,stage)
  root.append(dialog)

  const cache=new Map(), pending=new Map(), renders=new WeakMap(), observed=new WeakMap()
  let cacheSize=0, active=null, disposed=false
  const observer=new IntersectionObserver(entries=>{
    for (const {target,isIntersecting} of entries) {
      if (!isIntersecting) continue
      const load=observed.get(target)
      observer.unobserve(target)
      observed.delete(target)
      if (target.isConnected) load?.()
    }
  })

  function imageUrl(id) {
    if (cache.has(id)) {
      const url=cache.get(id)
      cache.delete(id)
      cache.set(id,url)
      return Promise.resolve(url)
    }
    if (pending.has(id)) return pending.get(id)
    const result=Promise.resolve().then(()=>read(id)).then(({url,reason})=>{
      if (reason) throw Object.assign(new Error(reason),{imageReason:reason})
      if (!/^data:image\/(?:png|jpeg|webp);base64,/.test(url)) throw new Error('Image data unavailable.')
      if (!disposed) {
        cache.set(id,url)
        cacheSize+=url.length
        while (cacheSize>12*1024*1024) {
          const first=cache.keys().next().value
          cacheSize-=cache.get(first).length
          cache.delete(first)
        }
      }
      return url
    }).finally(()=>pending.delete(id))
    pending.set(id,result)
    return result
  }

  function loadPreview(view) {
    const loading=el('p','chat-image-feedback','Loading image…')
    loading.setAttribute('role','status')
    stage.replaceChildren(loading)
    imageUrl(view.id).then(url=>{
      if (active!==view || !dialog.open) return
      const img=el('img')
      img.alt=view.label
      img.src=url
      return img.decode().then(()=>{
        if (active!==view || !dialog.open) return
        stage.replaceChildren(img)
        const frame=view.trigger.querySelector('.chat-image-thumb-frame')
        if (frame) revealThumbnail(frame,url,view.label)
      }).catch(error=>{
        if (cache.get(view.id)===url) {
          cache.delete(view.id)
          cacheSize-=url.length
        }
        throw error
      })
    }).catch(error=>{
      if (active!==view || !dialog.open) return
      const message=el('p','',error.imageReason || 'The image could not be loaded.')
      const retry=el('button','chat-image-retry','Retry')
      retry.type='button'
      retry.onclick=()=>{
        close.focus({preventScroll:true})
        loadPreview(view)
      }
      const feedback=el('div','chat-image-feedback')
      feedback.setAttribute('role','status')
      feedback.append(message,retry)
      stage.replaceChildren(feedback)
    })
  }

  function activate(trigger,id,label) {
    active={trigger,id,label}
    heading.textContent=label
    loadPreview(active)
    if (!dialog.open) dialog.showModal()
    close.focus({preventScroll:true})
  }

  close.onclick=()=>dialog.close()
  dialog.addEventListener('close',()=>{
    if (dialog.open) return
    const trigger=active?.trigger
    active=null
    stage.replaceChildren()
    if (trigger?.isConnected) trigger.focus({preventScroll:true})
    else if (trigger?.dataset.imageTrigger) {
      const replacement=root.querySelector('[data-image-trigger="'+CSS.escape(trigger.dataset.imageTrigger)+'"]')
      replacement?.focus({preventScroll:true})
    }
  })

  function triggerFor(part,className,key) {
    const label=labelFor(part)
    const button=el('button',className)
    button.type='button'
    button.dataset.imageTrigger=key
    button.setAttribute('aria-label','View '+label)
    button.setAttribute('aria-haspopup','dialog')
    button.onclick=event=>{
      event.preventDefault()
      event.stopPropagation()
      activate(button,part.imageId,label)
    }
    return button
  }

  function revealThumbnail(frame,url,label) {
    frame.querySelector('.chat-image-thumb-error')?.remove()
    if (frame.querySelector('img')) return
    const img=el('img')
    img.alt=label
    img.src=url
    frame.prepend(img)
  }

  function thumbnail(part,key) {
    const label=labelFor(part)
    if (!part.imageId) {
      const fallback=el('span','chat-image-unavailable')
      fallback.append(el('strong','',label),el('span','',part.reason || 'Image content is unavailable.'))
      return fallback
    }
    const button=triggerFor(part,'chat-image-thumb',key)
    const frame=el('span','chat-image-thumb-frame')
    const icon=imageIcon('expand')
    frame.append(icon)
    button.append(frame,el('span','chat-image-caption',label))
    observed.set(button,()=>{
      imageUrl(part.imageId).then(url=>{
        if (button.isConnected) revealThumbnail(frame,url,label)
      }).catch(()=>{
        if (button.isConnected) frame.append(el('span','chat-image-thumb-error','Load image'))
      })
    })
    if (autoLoad) observer.observe(button)
    return button
  }

  function reconcile(scope,draw) {
    const previous=renders.get(scope) || new Map()
    const next=new Map()
    const focused=scope.contains(document.activeElement) && document.activeElement instanceof HTMLElement
      ? document.activeElement.dataset.imageTrigger : undefined
    draw((key,signature,create)=>{
      const saved=previous.get(key)
      const node=saved?.signature===signature ? saved.node : create()
      next.set(key,{signature,node})
      return node
    })
    for (const [key,{node}] of previous) {
      if (node===next.get(key)?.node) continue
      const button=node.matches('.chat-image-thumb') ? node : node.querySelector('.chat-image-thumb')
      if (button) {
        observer.unobserve(button)
        observed.delete(button)
      }
    }
    if (focused && document.activeElement?.getAttribute('data-image-trigger')!==focused) {
      scope.querySelector('[data-image-trigger="'+CSS.escape(focused)+'"]')?.focus({preventScroll:true})
    }
    renders.set(scope,next)
  }

  function image(key,part,reuse,wrap=undefined) {
    const signature=JSON.stringify([part.imageId,part.caption,part.reason])
    return reuse(key,signature,()=>{
      const thumb=thumbnail(part,key)
      if (!wrap) return thumb
      const row=el(wrap)
      row.append(thumb)
      return row
    })
  }

  function renderParts(scope,id,parts) {
    if (scope.hidden && !parts.length) return
    scope.hidden=!parts.length
    reconcile(scope,reuse=>reconcileChildren(scope,parts.map(part=>{
      const key=id+':part:'+part.slot
      if (part.type==='image') return image(key,part,reuse)
      const text=reuse(key,'text',()=>el('pre','tool-history-output'))
      if (text.textContent!==part.text) text.textContent=part.text || ''
      return text
    })))
  }

  function fillMarkdownImages(scopes,item,reuse) {
    const bound=new Map(), shown=new Set(), occurrences=new Map()
    for (const part of item.markdownImages || []) {
      const destination=assistantMarkdown.normalizeLink(part.destination)
      if (!bound.has(destination)) bound.set(destination,[])
      bound.get(destination).push(part)
    }
    for (const scope of scopes) {
      for (const slot of scope.querySelectorAll('[data-chat-image]')) {
        const destination=slot.dataset.chatImage
        const index=occurrences.get(destination) || 0
        occurrences.set(destination,index+1)
        const part=bound.get(destination)?.[index]
        if (part?.imageId) shown.add(part.imageId)
        const key=item.id+':markdown:'+destination+':'+index
        const child=image(key,{...part,caption:slot.dataset.imageCaption},reuse)
        if (slot.firstChild!==child) slot.replaceChildren(child)
      }
    }
    return shown
  }

  // Native history can interleave message text and images in provider order.
  function renderMessage(body,item) {
    let parts=item.parts || []
    if (item.text && !parts.some(part=>part.type==='text')) {
      parts=[{type:'text',slot:'body',text:item.text},...parts]
    }
    const assistant=item.kind==='assistant'
    reconcile(body,reuse=>{
      const blocks=new Map()
      for (const part of parts) {
        if (part.type!=='text') continue
        const block=reuse(item.id+':text:'+part.slot,part.text,()=>{
          const node=el('div')
          if (assistant) node.innerHTML=assistantMarkdown.render(part.text)
          else node.textContent=part.text
          return node
        })
        blocks.set(part.slot,block)
      }
      const shown=assistant ? fillMarkdownImages(blocks.values(),item,reuse) : new Set()
      const children=[]
      for (const part of parts) {
        if (part.type==='text') children.push(blocks.get(part.slot))
        else if (part.type==='image' && !shown.has(part.imageId)) children.push(image(item.id+':part:'+part.slot,part,reuse))
      }
      if (body.firstChild instanceof Text) body.firstChild.remove()
      reconcileChildren(body,children)
    })
  }

  function mountAssistant(body,changed) {
    const gallery=el('div','chat-output-parts')
    gallery.hidden=true
    body.after(gallery)
    let item, renderer, painted=false
    function syncImages() {
      reconcile(body,reuse=>{
        const shown=fillMarkdownImages([body],item,reuse)
        renderParts(gallery,item.id,(item.parts || []).filter(part=>!part.imageId || !shown.has(part.imageId)))
      })
    }
    return {
      render(next,streaming,atPaintFrame){
        if (next.parts?.some(part=>part.type==='text')) {
          if (renderer) {
            renderer.dispose()
            renderer=null
            body.removeAttribute('data-chat-streaming')
            renderParts(gallery,next.id,[])
          }
          if (item!==next) {
            renderMessage(body,next)
            changed()
          }
          item=next
          return
        }
        if (!renderer) {
          if (item) reconcile(body,()=>body.replaceChildren())
          renderer=mountChatMarkdown(body,assistantMarkdown,()=>{
            painted=true
            syncImages()
            changed()
          })
        }
        const imagesChanged=item?.markdownImages!==next.markdownImages || item?.parts!==next.parts
        item=next
        painted=false
        renderer.render(item.text || '',streaming,atPaintFrame)
        if (!painted && imagesChanged) {
          syncImages()
          changed()
        }
      },
      dispose:()=>renderer?.dispose(),
    }
  }

  return {
    mountAssistant,
    renderMessage,
    renderParts,
    renderSent:(scope,item)=>reconcile(scope,reuse=>reconcileChildren(scope,item.images.map(attachment=>
      image(item.id+':sent:'+attachment.id,{imageId:attachment.id,caption:attachment.name},reuse,'li')))),
    toolShortcut:(part,key)=>{
      if (!part.imageId) return el('span','tool-image-missing','Image unavailable')
      const button=triggerFor(part,'tool-image-open',key)
      button.append(imageIcon('expand'),el('span','','View '+labelFor(part)))
      return button
    },
    clear(scope) {
      for (const button of scope.querySelectorAll('.chat-image-thumb')) {
        observer.unobserve(button)
        observed.delete(button)
      }
    },
    get open(){return dialog.open},
    dispose(){
      disposed=true
      active=null
      if (dialog.open) dialog.close()
      observer.disconnect()
      cache.clear()
      dialog.remove()
    },
  }
}
