import { prepareDocumentCopy } from './document-copy-content.js'
import { browserMode } from './transport.js'

const NEW_DOC='https://docs.google.com/document/create'
const RICH_BROWSER_ERROR='Rich clipboard access is unavailable here. Open the workspace in Chrome or use the desktop app.'

function copyDocument(invoke,{html,text}) {
  if (!browserMode) return invoke('copy_review',{content:{kind:'document',html,text}})
  if (!navigator.clipboard?.write || typeof ClipboardItem==='undefined') throw new Error(RICH_BROWSER_ERROR)
  return navigator.clipboard.write([new ClipboardItem({
    'text/html':new Blob([html],{type:'text/html'}),
    'text/plain':new Blob([text],{type:'text/plain'}),
  })])
}

function copyImage(invoke,png) {
  if (!browserMode) return invoke('copy_review',{content:{kind:'image',png}})
  const bytes=Uint8Array.from(atob(png),byte=>byte.charCodeAt(0))
  if (!navigator.clipboard?.write || typeof ClipboardItem==='undefined') throw new Error(RICH_BROWSER_ERROR)
  return navigator.clipboard.write([new ClipboardItem({'image/png':new Blob([bytes],{type:'image/png'})})])
}

export function mountDocumentCopy(root,invoke,{getVersion,drawLegacy}) {
  const $=id=>root.querySelector('#'+id)
  const trigger=$('document-copy'), dialog=$('document-copy-dialog')
  const action=$('copy-committed-version'), info=$('document-copy-info'), status=$('document-copy-status')
  const next=$('document-copy-next'), imageList=$('document-copy-images'), imageHelp=$('document-copy-image-help')
  const appendixOption=$('document-copy-appendix-option'), appendix=$('document-copy-appendix'), appendixLabel=$('document-copy-appendix-label')
  let revision, contents, version, pending=false, generation=0

  function message(value,error=false) {
    status.textContent=value
    status.classList.toggle('copy-error',error)
  }

  async function build(request) {
    const prepared=await prepareDocumentCopy(revision,drawLegacy,{
      includeEvidenceAppendix:!appendix || appendix.checked,
    })
    if (request!==generation) return
    contents=prepared
    info.textContent=contents.title+' · Version '+version
    if (appendixOption && appendixLabel) {
      const count=contents.localEvidenceCount || 0
      appendixOption.hidden=!count
      appendixLabel.textContent=count===1
        ? 'Include source evidence appendix (1 local capture)'
        : 'Include source evidence appendix ('+count+' local captures)'
    }
    message(contents.missingImages ? 'Some diagrams will be copied as text.' : '')
  }

  async function prepare() {
    const request=++generation
    action.disabled=true
    action.textContent='Copy version'
    message('Preparing the committed version…')
    try {
      revision=await invoke('read_copy_version',{version})
      if (request!==generation) return
      await build(request)
    } catch {
      if (request!==generation) return
      message('This committed version could not be prepared. Try loading it again.',true)
      action.textContent='Load again'
    }
    if (request===generation) action.disabled=false
  }

  if (appendix) {
    appendix.onchange=async()=>{
      if (!revision || pending) return
      const request=++generation
      action.disabled=true
      next.hidden=true
      message('Updating copy options…')
      try {
        await build(request)
      } catch {
        if (request===generation) message('This committed version could not be prepared. Try loading it again.',true)
      }
      if (request===generation) action.disabled=false
    }
  }

  async function write(copy,success) {
    if (pending) return
    pending=true
    const request=generation
    const buttons=[action,...imageList.querySelectorAll('button')]
    for (const button of buttons) button.disabled=true
    try {
      await copy()
      if (request===generation) message(success)
      return request===generation
    } catch (error) {
      if (request===generation) message(error.name==='NotAllowedError'
        ? 'Clipboard access was blocked. Allow clipboard access in your browser and try again.'
        : error.message || 'The clipboard could not be written. Try copying again.',true)
      return false
    } finally {
      if (request===generation) {
        pending=false
        for (const button of buttons) button.disabled=false
      }
    }
  }

  trigger.onclick=()=>{
    version=getVersion()
    if (!version) return
    revision=null
    contents=null
    pending=false
    imageList.replaceChildren()
    imageHelp.open=false
    next.hidden=true
    if (appendixOption) appendixOption.hidden=true
    if (appendix) appendix.checked=true
    info.textContent='Version '+version
    dialog.showModal()
    prepare()
  }
  function close() {
    generation++
    if (dialog.open) dialog.close()
  }
  dialog.addEventListener('cancel',event=>{event.preventDefault();close()})
  $('close-document-copy').onclick=close
  action.onclick=async()=>{
    if (!contents) { prepare(); return }
    const warning=contents.missingImages ? ' Some diagrams are included as text.' : ''
    if (!await write(()=>copyDocument(invoke,contents),'Version '+version+' copied.'+warning)) return
    const items=contents.images.map(({caption,png})=>{
      const item=document.createElement('li')
      const button=document.createElement('button')
      button.type='button'
      button.className='secondary'
      button.textContent='Copy image'
      button.setAttribute('aria-label','Copy image: '+caption)
      button.onclick=()=>write(()=>copyImage(invoke,png),'Image copied. Paste it below its caption in Google Docs.')
      const label=document.createElement('span')
      label.textContent=caption
      item.append(label,button)
      return item
    })
    imageList.replaceChildren(...items)
    imageHelp.hidden=!items.length
    next.hidden=false
  }
  $('new-google-doc').href=NEW_DOC
  $('new-google-doc').onclick=event=>{
    if (browserMode) return
    event.preventDefault()
    invoke('open_link',{url:NEW_DOC}).catch(error=>message(error.message,true))
  }
  return {button:trigger,close}
}
