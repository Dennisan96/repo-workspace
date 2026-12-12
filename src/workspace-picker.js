import { setPopoverOpen } from './motion.js'
import { graphIcon } from './icons.js'
import { browserMode } from './transport.js'

export function workspaceName(path) {
  return path?.split('/').filter(Boolean).pop() || path
}

export function mountWorkspacePicker(root,{call,choose,currentFolder,records,focusComposer,trace}) {
  const el=id=>root.querySelector('#'+id)
  const wrap=root.querySelector('.folder-wrap')
  const trigger=el('open'), menu=el('folder-menu'), recents=el('recent-folders')
  const menuFeedback=el('recent-folder-feedback'), openFolder=el('browse')
  const dialog=el('folder-chooser'), path=el('folder-path'), entries=el('folder-entries')
  const feedback=el('folder-feedback'), confirm=el('bind-path'), go=el('go-to-folder')
  const target=el('folder-target')
  const home=el('folder-home'), working=el('folder-working'), parent=el('folder-parent'), cancel=el('cancel-folder')
  const pathHint=path.placeholder
  let listing, locationText='', loading=false, selecting=false, request=0, afterSelection

  function showMenu(open) {
    if (menu.hidden===open) trace('ui.folder_menu',{open})
    setPopoverOpen(menu,trigger,open)
  }

  function close() {
    afterSelection=null
    showMenu(false)
    request++
    if (dialog.open) dialog.close()
  }

  async function select(options, message, returnFocus) {
    if (selecting) return
    selecting=true
    syncChooser()
    if (message!==el('status')) message.textContent=''
    let selected=false
    try {
      selected=await choose(options)
    } catch (error) {
      const detail=error.message || String(error)
      message.textContent=options.sourceId && detail.startsWith('Could not open folder ') ? 'Could not open folder.' : detail
    } finally {
      selecting=false
      syncChooser()
    }
    if (selected) {
      const resume=afterSelection
      close()
      if (root.isConnected) resume?.()
    } else if (root.isConnected) {
      returnFocus.focus()
    }
  }

  function open(resume=focusComposer) {
    if (trigger.disabled || dialog.open) return
    afterSelection=resume
    const seen=new Set()
    const choices=[]
    for (const {id,folder} of records()) {
      if (!folder || seen.has(folder)) continue
      seen.add(folder)
      const button=document.createElement('button')
      button.type='button'
      button.title=folder
      const label=document.createElement('span')
      label.className='recent-workspace-label'
      const name=document.createElement('strong')
      name.textContent=workspaceName(folder)
      const parentPath=document.createElement('small')
      const fullParent=document.createElement('bdi')
      fullParent.dir='ltr'
      fullParent.textContent=folder.slice(0,folder.lastIndexOf('/')) || '/'
      parentPath.append(fullParent)
      label.append(name,parentPath)
      button.append(graphIcon('folder'),label)
      if (folder===currentFolder()) {
        button.setAttribute('aria-current','true')
        button.append(graphIcon('check'))
      }
      button.onclick=()=>void select({sourceId:id,expectedFolder:folder},menuFeedback,button)
      choices.push(button)
    }
    if (!choices.length) return showChooser()
    recents.replaceChildren(...choices)
    menuFeedback.textContent=''
    showMenu(true)
    choices[0].focus()
  }

  function syncChooser() {
    const atLocation=listing && path.value===locationText
    confirm.disabled=selecting || loading || !atLocation
    target.hidden=!atLocation
    target.textContent=atLocation ? workspaceName(listing.path) : ''
    path.title=target.title=atLocation ? listing.path : ''
    go.disabled=selecting || !path.value.trim()
    parent.disabled=selecting || !listing?.parent
    home.disabled=working.disabled=cancel.disabled=path.disabled=entries.inert=selecting
  }

  function showLocationPath() {
    path.value=locationText=listing.path
  }

  async function browse(destination, focusEntries=false) {
    const browsing=++request
    loading=true
    feedback.textContent='Loading folders…'
    syncChooser()
    let loaded=false, restoreEntriesFocus=false
    try {
      const next=await call('list_folders',{path:destination})
      if (browsing!==request || !dialog.open) return
      listing=next
      path.placeholder=next.path
      locationText=path.value
      // Changing the value during editing can collapse the selection before a paste.
      if (document.activeElement!==path) showLocationPath()
      restoreEntriesFocus=focusEntries && entries.contains(document.activeElement)
      entries.replaceChildren(...next.folders.map((name,index)=>{
        const button=document.createElement('button')
        button.type='button'
        button.tabIndex=index===0 ? 0 : -1
        button.append(graphIcon('folder'),document.createTextNode(name),graphIcon('arrow'))
        button.onclick=()=>{
          button.focus()
          void browse(next.path.replace(/\/$/,'')+'/'+name,true)
        }
        return button
      }))
      entries.scrollTop=0
      feedback.textContent=next.folders.length ? '' : 'No subfolders'
      loaded=true
    } catch (error) {
      if (browsing!==request || !dialog.open) return
      feedback.textContent=error.message || String(error)
    } finally {
      if (browsing===request) {
        loading=false
        syncChooser()
      }
    }
    if (loaded && restoreEntriesFocus) (entries.firstElementChild || confirm).focus()
    return loaded
  }

  async function showChooser() {
    showMenu(false)
    if (!browserMode) return select({},el('status'),trigger)
    listing=undefined
    entries.replaceChildren()
    path.value=''
    path.placeholder=pathHint
    dialog.showModal()
    trigger.setAttribute('aria-expanded','true')
    const start=currentFolder() || '~'
    if (await browse(start)===false && start!=='~') void browse('~')
  }

  function dismissChooser() {
    if (selecting) return
    close()
    trigger.focus()
  }

  trigger.onclick=()=>menu.hidden ? open() : close()
  openFolder.onclick=()=>void showChooser()
  cancel.onclick=dismissChooser
  dialog.oncancel=event=>{event.preventDefault();dismissChooser()}
  home.onclick=()=>{home.focus();void browse('~')}
  working.onclick=()=>{working.focus();void browse('.')}
  parent.onclick=()=>{parent.focus();void browse(listing.parent)}
  path.onblur=()=>{
    if (!loading && listing && path.value===locationText) {
      showLocationPath()
      syncChooser()
    }
  }
  path.oninput=()=>{
    request++
    loading=false
    feedback.textContent=''
    syncChooser()
  }
  el('folder-location').onsubmit=event=>{
    event.preventDefault()
    if (!go.disabled) void browse(path.value.trim())
  }
  confirm.onclick=()=>void select({path:listing.path},feedback,confirm)

  entries.onkeydown=event=>{
    const current=event.target.closest('button')
    if (!current) return
    const target={
      ArrowDown:current.nextElementSibling,ArrowUp:current.previousElementSibling,
      Home:entries.firstElementChild,End:entries.lastElementChild,
    }[event.key]
    if (!target) return
    event.preventDefault()
    current.tabIndex=-1
    target.tabIndex=0
    target.focus()
  }
  root.addEventListener('focusout',event=>{
    // WebKit can briefly blur to no target before a pointer click.
    if (!selecting && !menu.hidden && event.relatedTarget && !wrap.contains(event.relatedTarget)) close()
  })
  root.addEventListener('pointerdown',event=>{
    if (!selecting && !menu.hidden && !wrap.contains(event.target)) close()
  })
  root.addEventListener('keydown',event=>{
    if (event.key==='Escape' && !menu.hidden && !selecting) {
      event.preventDefault()
      close()
      trigger.focus()
    }
  })
  return {open,close}
}
