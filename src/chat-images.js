import { graphIcon } from './icons.js'
import { reconcileChildren } from './chat-dom.js'

export function readImageFile(file) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(String(reader.result).split(',',2)[1])
    reader.onerror=()=>reject(new Error('Could not read '+file.name+'.'))
    reader.readAsDataURL(file)
  })
}

export function mountChatImages(read) {
  const pending=new WeakMap(), previews=new Map()
  const observer=typeof IntersectionObserver==='function' ? new IntersectionObserver(entries=>{
    for (const {target,isIntersecting} of entries) {
      if (!isIntersecting || !pending.has(target)) continue
      const show=pending.get(target)
      pending.delete(target)
      observer.unobserve(target)
      void show()
    }
  }) : null

  function clear(scope) {
    for (const item of scope.querySelectorAll('.chat-images > li, .chat-output-image')) {
      if (pending.delete(item)) observer?.unobserve(item)
    }
  }

  function load(item,id,preview,eager,onError) {
    const show=()=>{
      if (!previews.has(id)) {
        previews.set(id,read(id).catch(error=>{
          previews.delete(id)
          throw error
        }))
      }
      return previews.get(id).then(({url})=>{
        if (typeof url==='string') preview.src=url
      }).catch(onError)
    }
    if (eager || !observer) void show()
    else {
      pending.set(item,show)
      observer.observe(item)
    }
  }

  function render(list,images,remove) {
    list.hidden=!images?.length
    const existing=new Map([...list.children].map(item=>[item.dataset.imageId,item]))
    const children=(images || []).map(image=>{
      const previous=existing.get(image.id)
      if (previous) {
        existing.delete(image.id)
        return previous
      }
      const item=document.createElement('li')
      item.dataset.imageId=image.id
      const preview=document.createElement('img')
      preview.alt=image.name
      preview.loading='lazy'
      const caption=document.createElement('span')
      caption.textContent=image.name
      caption.title=image.name
      item.append(preview,caption)
      if (remove) {
        const button=document.createElement('button')
        button.type='button'
        button.className='icon-button remove-chat-image'
        button.setAttribute('aria-label','Remove '+image.name)
        const icon=graphIcon('close')
        icon.setAttribute('aria-hidden','true')
        button.append(icon)
        button.onclick=()=>remove(image.id)
        item.append(button)
      }
      load(item,image.id,preview,Boolean(remove),()=>preview.remove())
      return item
    })
    for (const item of existing.values()) {
      if (pending.delete(item)) observer?.unobserve(item)
    }
    reconcileChildren(list,children)
  }

  const outputContent=new WeakMap()
  function renderOutput(scope,parts) {
    let output=scope.querySelector(':scope > .chat-output-parts')
    if (!parts?.length) {
      if (output) {
        clear(output)
        output.remove()
      }
      return
    }
    const content=JSON.stringify(parts)
    if (output && outputContent.get(output)===content) return
    if (output) clear(output)
    else {
      output=document.createElement('div')
      output.className='chat-output-parts'
      scope.append(output)
    }
    outputContent.set(output,content)
    output.replaceChildren(...parts.map(part=>{
      if (part.type==='text') {
        const text=document.createElement('pre')
        text.className='tool-history-output'
        text.textContent=part.text
        return text
      }
      const figure=document.createElement('figure')
      figure.className='chat-output-image'
      const caption=document.createElement('figcaption')
      caption.textContent=part.caption || 'Agent output image'
      const unavailable=reason=>{
        caption.textContent=(part.caption || 'Agent output image')+' · '+reason
      }
      if (part.imageId) {
        const preview=document.createElement('img')
        preview.alt=caption.textContent
        preview.loading='lazy'
        preview.width=part.width
        preview.height=part.height
        figure.append(preview)
        load(figure,part.imageId,preview,false,()=>{
          preview.remove()
          unavailable('Image content is unavailable.')
        })
      } else unavailable(part.reason || 'Image content is unavailable.')
      figure.append(caption)
      return figure
    }))
  }

  return {render,renderOutput,clear,dispose:()=>observer?.disconnect()}
}
