export function mountDocumentSource(root,{getDraft,writeDraft,clearDraft,stage,reviewProposal}) {
  const $=id=>root.querySelector('#'+id)
  const dialog=$('document-source-editor'), form=dialog.querySelector('form')
  const title=$('document-source-title'), body=$('document-source-body')
  const review=$('document-source-review'), close=$('document-source-close'), status=$('document-source-status')
  let context,draftTimer,submitting=false,staged=false,operation

  function edits() {
    const markdown=context.ending==='\r\n' ? body.value.replace(/\n/g,'\r\n') : body.value
    return {title:title.value.trim(),body:markdown}
  }

  function unchanged(fields) {
    return context.base===context.currentVersion
      && fields.title===context.original.title && fields.body===context.original.body
  }

  function persist() {
    clearTimeout(draftTimer)
    if (!context || staged) return
    const fields=edits()
    if (unchanged(fields)) clearDraft(context.docId)
    else writeDraft(context.docId,{...fields,base:context.base,ending:context.ending})
  }

  function input() {
    const fields=edits()
    review.disabled=submitting || !fields.title || unchanged(fields)
    operation=null
    clearTimeout(draftTimer)
    draftTimer=setTimeout(persist,250)
  }

  function open(options) {
    const stored=getDraft()
    const firstNewline=options.body.indexOf('\n')
    const ending=stored?.ending || (firstNewline>0 && options.body[firstNewline-1]==='\r'?'\r\n':'\n')
    context={...options,base:stored?.base ?? options.currentVersion,ending,
      original:{title:options.title,body:options.body}}
    operation=null
    staged=false
    title.value=stored?.title ?? options.title
    body.value=stored?.body ?? options.body
    status.textContent=context.base===context.currentVersion ? '' : 'Draft based on version '+context.base+'.'
    review.disabled=!title.value.trim() || unchanged(edits())
    dialog.showModal()
    body.focus()
    body.setSelectionRange(0,0)
  }

  form.oninput=input
  form.onsubmit=async event=>{
    event.preventDefault()
    if (submitting || review.disabled) return
    const fields=edits()
    const values=Object.entries(fields).filter(([key,value])=>
      context.base!==context.currentVersion || value!==context.original[key])
    operation ||= crypto.randomUUID()
    clearTimeout(draftTimer)
    submitting=true
    review.disabled=close.disabled=true
    try {
      const proposal=await stage(context,values,operation)
      staged=true
      clearDraft(context.docId)
      dialog.close()
      reviewProposal(proposal)
    } catch (error) {
      status.textContent=error.message || String(error)
    } finally {
      submitting=false
      review.disabled=close.disabled=false
    }
  }
  form.onkeydown=event=>{
    if (event.key==='Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      if (!review.disabled) form.requestSubmit()
    }
  }
  close.onclick=()=>dialog.close()
  dialog.addEventListener('cancel',event=>{if (submitting) event.preventDefault()})
  dialog.addEventListener('close',persist)
  return {
    open,
    close:()=>{ if (dialog.open && !submitting) dialog.close() },
  }
}
