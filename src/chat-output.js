import MarkdownIt from 'markdown-it'
import { graphIcon } from './icons.js'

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
assistantMarkdown.renderer.rules.image=(tokens,index,options,env,renderer)=>env.image(tokens[index],options,renderer)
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

  function render(scope,draw) {
    const previous=renders.get(scope) || new Map()
    const next=new Map()
    const focused=scope.contains(document.activeElement) && document.activeElement instanceof HTMLElement
      ? document.activeElement.dataset.imageTrigger : undefined
    const result=draw((part,key)=>{
      const signature=JSON.stringify(part)
      const saved=previous.get(key)
      const node=saved?.signature===signature ? saved.node : thumbnail(part,key)
      next.set(key,{signature,node})
      return node
    })
    scope.replaceChildren(result)
    for (const [key,{node}] of previous) {
      if (node===next.get(key)?.node) continue
      observer.unobserve(node)
      observed.delete(node)
    }
    if (focused) next.get(focused)?.node.focus({preventScroll:true})
    renders.set(scope,next)
  }

  function appendParts(container,parts,item,thumb) {
    for (const part of parts) {
      if (part.type==='text') container.append(el('pre','tool-history-output',part.text || ''))
      if (part.type==='image') container.append(thumb(part,item.id+':part:'+part.slot))
    }
  }

  function renderAssistant(scope,item) {
    render(scope,thumb=>{
      const content=document.createDocumentFragment()
      const bound=new Map(), shown=new Set(), images=[]
      for (const part of item.markdownImages || []) {
        const destination=assistantMarkdown.normalizeLink(part.destination)
        if (!bound.has(destination)) bound.set(destination,[])
        bound.get(destination).push(part)
      }
      const env={image:(token,options,renderer)=>{
        const part=bound.get(token.attrGet('src'))?.shift()
        const caption=renderer.renderInlineAsText(token.children,options,env) || 'Image'
        if (part?.imageId) shown.add(part.imageId)
        const index=images.push({...part,caption})-1
        return '<span data-chat-image="'+index+'"></span>'
      }}
      const markdownFragment=text=>{
        const template=el('template')
        template.innerHTML=assistantMarkdown.render(text,env)
        for (const placeholder of template.content.querySelectorAll('[data-chat-image]')) {
          const index=Number(placeholder.dataset.chatImage)
          placeholder.replaceWith(thumb(images[index],item.id+':markdown:'+index))
        }
        return template.content
      }
      const parts=item.parts || []
      if (!parts.some(part=>part.type==='text')) content.append(markdownFragment(item.text || ''))
      const fragments=parts.map(part=>part.type==='text' ? markdownFragment(part.text) : null)
      parts.forEach((part,index)=>{
        if (fragments[index]) content.append(fragments[index])
        else if (part.type==='image' && !shown.has(part.imageId)) content.append(thumb(part,item.id+':part:'+part.slot))
      })
      return content
    })
  }

  return {
    renderAssistant,
    renderParts:(scope,item)=>render(scope,thumb=>{
      const content=document.createDocumentFragment()
      appendParts(content,item.parts,item,thumb)
      return content
    }),
    renderUser:(scope,item)=>render(scope,thumb=>{
      const content=document.createDocumentFragment()
      if (!item.parts.some(part=>part.type==='text')) content.append(item.text || '')
      for (const part of item.parts) {
        if (part.type==='text') content.append(el('div','',part.text))
        else if (part.type==='image') content.append(thumb(part,item.id+':part:'+part.slot))
      }
      return content
    }),
    renderSent:(scope,item)=>render(scope,thumb=>{
      const content=document.createDocumentFragment()
      for (const image of item.images) {
        const row=el('li')
        row.append(thumb({imageId:image.id,caption:image.name},item.id+':sent:'+image.id))
        content.append(row)
      }
      return content
    }),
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
