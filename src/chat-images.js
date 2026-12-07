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

export function renderDraftImages(list,images,read,remove) {
  list.hidden=!images.length
  const existing=new Map([...list.children].map(item=>[item.dataset.imageId,item]))
  const children=images.map(image=>{
    const previous=existing.get(image.id)
    if (previous) return previous
    const item=document.createElement('li')
    item.dataset.imageId=image.id
    const preview=document.createElement('img')
    preview.alt=image.name
    preview.loading='lazy'
    const caption=document.createElement('span')
    caption.textContent=image.name
    caption.title=image.name
    item.append(preview,caption)
    const button=document.createElement('button')
    button.type='button'
    button.className='icon-button remove-chat-image'
    button.setAttribute('aria-label','Remove '+image.name)
    const icon=graphIcon('close')
    icon.setAttribute('aria-hidden','true')
    button.append(icon)
    button.onclick=()=>remove(image.id)
    item.append(button)
    void read(image.id).then(({url})=>{
      if (typeof url==='string') preview.src=url
    }).catch(()=>preview.remove())
    return item
  })
  reconcileChildren(list,children)
}
