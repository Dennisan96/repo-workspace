import './artifact-feedback.css'
import { part } from './dom.js'
import { graphIcon } from './icons.js'
import { mountReferenceHighlights, referenceLabel, renumberReferences, tokenFor } from './references.js'

export function mountArtifactFeedback(composer,{chat,keepReading,showComposer,save,onSave,changed}) {
  const prompt=composer.querySelector('#prompt')
  const panel=part('section','document-feedback','')
  panel.id='document-feedback'
  panel.hidden=true
  const target=part('div','feedback-target','')
  const caption=part('span','feedback-target-label','')
  caption.id='document-feedback-target'
  const cancel=part('button','reference-remove','')
  cancel.type='button'
  cancel.append(graphIcon('close'))
  target.append(caption,cancel)

  const editor=part('div','reference-editor composer-message','')
  const backdrop=part('div','reference-backdrop','')
  backdrop.setAttribute('aria-hidden','true')
  const input=part('textarea','','')
  input.id='document-feedback-text'
  input.rows=2
  input.setAttribute('aria-describedby',caption.id)
  editor.append(backdrop,input)
  const footer=part('div','feedback-actions','')
  const picker=part('select','feedback-references','')
  picker.setAttribute('aria-label','Insert reference into comment')
  const submit=part('button','secondary','')
  submit.type='submit'
  const status=part('p','feedback-status','')
  status.setAttribute('role','status')
  footer.append(picker,submit)
  panel.append(target,editor,footer,status)
  composer.append(panel)

  const drafts=new Map()
  const highlights=mountReferenceHighlights(input,chat.draftReferences)
  let active, pickerSignature

  function selection() {
    return [input.selectionStart,input.selectionEnd,input.selectionDirection]
  }
  function focus() {
    input.focus({preventScroll:true})
  }
  function syncPicker() {
    const numbers=new Map(chat.draftReferences().map(item=>[item.id,item.number]))
    const options=chat.pickerReferences().filter(item=>item.id!==active?.feedbackId).map(item=>[
      item.id,(numbers.has(item.id) ? tokenFor(numbers.get(item.id)) : 'Earlier ·')+' '+referenceLabel(item).replace(/\s+/g,' ').slice(0,86),
    ])
    const signature=JSON.stringify(options)
    if (signature!==pickerSignature) {
      pickerSignature=signature
      picker.replaceChildren(new Option('Insert reference…',''),...options.map(([id,label])=>new Option(label,id)))
    }
    picker.hidden=!options.length
    highlights.render()
  }
  /**
   * @param {string} key
   * @param {any} context
   * @param {{feedbackId?:string,text?:string,targetLabel?:string,warning?:string}} [options]
   */
  function open(key,context,{feedbackId,text='',targetLabel,warning=''}={}) {
    if (active?.key!==key) {
      if (active) active.selection=selection()
      active=drafts.get(key) || {key,context,feedbackId,text,selection:[0,0,'none'],error:''}
      drafts.set(key,active)
      const reply=Boolean(context.replyToCommentId)
      const label=reply?'Reply':'Comment'
      caption.textContent=targetLabel || context.excerpt || context.docTitle || label
      caption.title=caption.textContent
      input.setAttribute('aria-label',feedbackId ? 'Edit unsent '+label.toLowerCase() : reply ? 'Reply to comment' : 'Comment for the agent')
      input.placeholder=label+'…'
      cancel.setAttribute('aria-label','Cancel '+label.toLowerCase())
      cancel.title=cancel.getAttribute('aria-label')
      submit.textContent='Save'
      submit.setAttribute('aria-label',feedbackId ? 'Save changes' : 'Save '+label.toLowerCase())
      submit.disabled=!active.text.trim()
      input.value=active.text
      input.setSelectionRange(...active.selection)
      status.textContent=active.error || warning
      keepReading(()=>{
        composer.setAttribute('data-document-feedback','')
        panel.hidden=false
        changed()
      })
      syncPicker()
    }
    keepReading(()=>showComposer?.())
    focus()
  }
  function close({discard=false,restoreFocus=false}={}) {
    if (!active) return
    if (discard) drafts.delete(active.key)
    else active.selection=selection()
    active=null
    keepReading(()=>{
      composer.removeAttribute('data-document-feedback')
      panel.hidden=true
      changed()
    })
    if (restoreFocus) prompt.focus({preventScroll:true})
  }
  function submitFeedback() {
    if (!active || submit.disabled) return
    const {context,text,feedbackId}=active
    let saved
    try { saved=save(context,text,feedbackId) }
    catch (error) {
      status.textContent=active.error=error.message || String(error)
      focus()
      return
    }
    close({discard:true,restoreFocus:true})
    onSave?.(saved)
  }
  input.addEventListener('input',()=>{
    if (!active) return
    active.text=input.value
    submit.disabled=!input.value.trim()
    status.textContent=active.error=''
  })
  picker.onchange=()=>{
    if (picker.value) chat.useReference(picker.value,input)
    picker.value=''
  }
  cancel.onclick=()=>close({discard:true,restoreFocus:true})
  panel.addEventListener('keydown',event=>{
    if (event.isComposing) return
    if (event.key==='Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancel.click()
    } else if (event.target===input && event.key==='Enter' && !event.shiftKey) {
      event.preventDefault()
      submitFeedback()
    }
  })
  function onSubmit(event) {
    if (!active) return
    event.preventDefault()
    event.stopImmediatePropagation()
    submitFeedback()
  }
  composer.addEventListener('submit',onSubmit,true)

  function editingSaved(draft) {
    if (!draft?.feedbackId) return false
    const pending=chat.pendingFeedback().find(item=>item.id===draft.feedbackId)
    return Boolean(pending && draft.text.trim()!==pending.comment)
  }

  return {
    open,close,focus,input,panel,
    get active(){return active},
    get editingSaved(){return editingSaved(active)},
    get text(){
      return [...drafts.values()].filter(draft=>!draft.feedbackId || editingSaved(draft)).map(draft=>draft.text).join('\n')
    },
    updateReferences(numbers) {
      if (numbers) for (const draft of drafts.values()) {
        const position=index=>renumberReferences(draft.text.slice(0,index),numbers).length
        const [start,end,direction]=draft===active ? selection() : draft.selection
        draft.selection=[position(start),position(end),direction]
        draft.text=renumberReferences(draft.text,numbers)
        if (draft===active && input.value!==draft.text) {
          input.value=draft.text
          input.setSelectionRange(...draft.selection)
          submit.disabled=!draft.text.trim()
        }
      }
      if (active) syncPicker()
    },
    dispose() {
      highlights.dispose()
      composer.removeEventListener('submit',onSubmit,true)
    },
  }
}
