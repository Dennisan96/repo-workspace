import { graphIcon } from './icons.js'

export function readImageFile(file) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(String(reader.result).split(',',2)[1])
    reader.onerror=()=>reject(new Error('Could not read '+file.name+'.'))
    reader.readAsDataURL(file)
  })
}

export function renderImages(list,images,read,remove) {
  list.hidden=!images?.length
  list.replaceChildren(...(images || []).map(image=>{
    const item=document.createElement('li')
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
    const show=()=>read(image.id).then(({url})=>{
      if (typeof url==='string') preview.src=url
    }).catch(()=>preview.remove())
    if (remove || typeof IntersectionObserver!=='function') void show()
    else {
      const observer=new IntersectionObserver(entries=>{
        if (entries.some(entry=>entry.isIntersecting)) {
          observer.disconnect()
          void show()
        }
      })
      observer.observe(item)
    }
    return item
  }))
}
