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
    for (const item of scope.querySelectorAll('.chat-images > li')) {
      if (pending.delete(item)) observer?.unobserve(item)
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
      const show=()=>{
        if (!previews.has(image.id)) {
          previews.set(image.id,read(image.id).catch(error=>{
            previews.delete(image.id)
            throw error
          }))

        }
        return previews.get(image.id).then(({url})=>{
          if (typeof url==='string') preview.src=url
        }).catch(()=>preview.remove())
      }
      if (remove || !observer) void show()
      else {
        pending.set(item,show)
        observer.observe(item)
      }
      return item
    })
    for (const item of existing.values()) {
      if (pending.delete(item)) observer?.unobserve(item)
    }
    reconcileChildren(list,children)
  }

  return {render,clear,dispose:()=>observer?.disconnect()}
}
