import { part } from './dom.js'
import { legacyArtifactKind } from './legacy-artifact.js'
import {captureReviewPassage,indexReviewField,matchReviewPassages,parseReviewNotes} from './review-passages.js'

function describeMatch(match,number,quote) {
  if (match.heading) return 'Match '+number+' · '+match.heading
  const left=match.before.trimStart().slice(-32), right=match.after.trimEnd().slice(0,32)
  const middle=quote.replace(/\s+/g,' ').slice(0,48)
  return 'Match '+number+' · '+left+'“'+middle+(quote.length>48?'…':'')+'”'+right
}

function action(text,onclick) {
  const button=part('button','quiet',text)
  button.type='button'
  button.onclick=onclick
  return button
}

export function mountCommentComposer(root,{getDocument,getHistorical,enqueue,onQueued}) {
  const $=id=>root.querySelector('#'+id)
  const add=$('comment-queue'), cancel=$('comment-cancel'), plain=$('comment-plain')
  const status=$('comment-draft-status'), list=$('comment-drafts')
  const drafts=new Map()
  let draft, target, index, disabled=false

  function currentTarget() {
    const doc=getDocument(), historical=getHistorical(), snapshot=historical || doc
    if (!doc?.doc_id || !(historical || doc.is_committed)) return null
    return {key:JSON.stringify([doc.doc_id,historical?.version]),docId:doc.doc_id,version:snapshot.version,
      artifact:snapshot.artifact_id,body:snapshot.fields.body,title:snapshot.fields.title,path:doc.file_path}
  }

  function passageIndex() {
    return index ??= indexReviewField(target.body,target.artifact==='document')
  }

  function validate() {
    const {notes}=draft
    const empty=notes.findIndex(note=>!note.comment.trim())
    const unresolved=notes.filter(note=>note.location==='').length
    add.disabled=disabled || Boolean(draft.error) || empty!==-1 || unresolved>0
    cancel.hidden=notes.length===1 && !notes[0].comment && !notes[0].quote
    plain.hidden=!draft.original
    status.textContent=draft.error || (empty!==-1 && notes.length>1 ? 'Add text to comment '+(empty+1)+'.'
      : unresolved ? 'Choose a location for '+unresolved+' '+(unresolved===1?'comment.':'comments.') : '')
  }

  function restore(current,reset=false) {
    target=current
    index=null
    draft=reset ? undefined : drafts.get(target.key)
    draft ??= {notes:[{quote:'',comment:''}],version:target.version}
    drafts.set(target.key,draft)
    if (draft.version!==target.version) {
      for (const note of draft.notes) if (note.location!=='document') note.location=undefined
    }
    $('comment-version').textContent=(target.title || 'Document')+' · Version '+target.version+(target.path?' · '+target.path:'')
    renderNotes()
    if (draft.version!==target.version && !cancel.hidden) {
      status.textContent='The version changed. Check the updated locations before queuing.'
    }
    draft.version=target.version
  }

  // Only interpret a bulk insertion into the initial field. Typing, editing a
  // split comment or appending text to an existing comment stays literal.
  function edit(note,editor,event) {
    // Chrome can deliver more input events to the replaced textarea during a paste.
    if (!editor.isConnected) return
    const value=editor.value
    const repairing=Boolean(draft.error)
    const parse=draft.notes.length===1 && !note.quote && (!note.comment || repairing) &&
      !event.isComposing && value.trim() && value.length>1
    draft.original=draft.error=''
    if (parse) {
      let parsed
      try {
        parsed=parseReviewNotes(value)
      } catch (error) {
        draft.original=value
        draft.error=error.message
      }
      if (parsed && (parsed.length>1 || parsed[0].comment!==value)) {
        draft.original=value
        draft.notes=parsed
        // Start a new batch at the top. During a repair, keep typing at
        // the same point in the comment that just became valid.
        const cursor=editor.selectionStart
        const at=repairing ? parsed.findLastIndex(note=>note.commentAt<=cursor) : -1
        if (at<0) renderNotes(0)
        else renderNotes(at,cursor-parsed[at].commentAt)
        return
      }
    }
    note.comment=value
    validate()
  }

  function splitNote(at,editor) {
    const {notes}=draft
    const note=notes[at], text=note.comment
    const cursor=editor.selectionStart
    if (!text.slice(0,cursor).trim() || !text.slice(cursor).trim()) {
      status.textContent='Place the cursor between the two comments, then split.'
      editor.focus()
      return
    }
    const boundary=text[cursor-1]==='\n' ? cursor-1 : cursor
    const separator=text[boundary]==='\n' ? '\n' : ''
    draft.original=draft.error=''
    note.comment=text.slice(0,boundary)
    notes.splice(at+1,0,{comment:text.slice(boundary+separator.length),quote:'',separator})
    renderNotes(at+1)
  }

  function combineNote(at) {
    const {notes}=draft
    const previous=notes[at-1], note=notes[at]
    if (previous.quote && note.quote && (previous.quote!==note.quote || previous.location!==note.location)) {
      status.textContent='Clear one of the two quotes before combining comments on different passages.'
      return
    }
    if (!previous.quote) {
      previous.quote=note.quote
      previous.location=note.location
    }
    draft.original=''
    previous.comment+=(note.separator ?? '\n')+note.comment
    notes.splice(at,1)
    renderNotes(at-1)
  }

  function passagePicker(picker,choose) {
    const filter=document.createElement('input')
    filter.type='search'
    filter.placeholder='Find a passage in the document'
    filter.setAttribute('aria-label',filter.placeholder)
    const results=part('div','comment-passages','')
    const lines=[...new Set(passageIndex().searchable.split(/[\n\0]+/).map(line=>line.trim()).filter(Boolean))]
    function search() {
      const query=filter.value.trim().toLowerCase()
      results.replaceChildren()
      for (const line of lines) {
        if (!line.toLowerCase().includes(query)) continue
        results.append(action(line,()=>choose(line)))
      }
      if (!results.childElementCount) results.textContent='No passages found. Try a shorter phrase.'
      results.scrollTop=0
    }
    filter.oninput=search
    picker.append(filter,results)
    search()
    filter.focus()
    results.scrollIntoView({block:'nearest'})
  }

  function renderLocation(card,note,number,split) {
    const row=part('div','comment-draft-row','')
    const whole=part('span','','Whole document')
    const location=document.createElement('select')
    location.id='comment-location-'+number
    location.setAttribute('aria-label','Location for comment '+number)
    const quote=document.createElement('textarea')
    quote.setAttribute('aria-label','Quote for comment '+number)
    quote.placeholder='Type or paste an exact quote'
    quote.value=note.quote
    const context=part('p','comment-match','')
    const passages=part('div','comment-picker','')
    passages.hidden=true
    const browse=action('Choose passage',()=>{
      const open=passages.hidden
      passages.hidden=!open
      browse.setAttribute('aria-expanded',String(open))
      quote.hidden=!open && !note.quote
      browse.textContent=open ? 'Close passages' : 'Choose passage'
      passages.replaceChildren()
      if (open) passagePicker(passages,text=>{
        quote.value=text
        updateMatches(true)
        browse.click()
        location.focus()
      })
    })
    browse.setAttribute('aria-expanded','false')
    row.append(whole,browse)
    if (split) row.append(split)
    card.addEventListener('keydown',event=>{
      if (event.key==='Escape' && !passages.hidden) {
        event.preventDefault()
        event.stopPropagation()
        browse.click()
        browse.focus()
      }
    })
    card.append(row,quote,passages,location,context)

    function updateContext() {
      note.location=location.value
      const match=note.location && note.matches[Number(note.location)]
      if (note.matches.length>20) {
        context.textContent='This excerpt matches many passages. Use a longer quote or choose the whole document.'
      } else if (!note.matches.length && note.quote.trim()) {
        context.textContent='No matching passage in Version '+target.version+'.'
      } else if (match && note.matches.length>1) {
        const before=match.beforeTruncated ? '… '+match.before.replace(/^\S*(?:\s+|$)/,'') : match.before
        const after=match.afterTruncated ? match.after.replace(/(?:\s+|^)\S*$/,'')+' …' : match.after
        context.textContent=(before+'“'+note.quote+'”'+after).trim().replace(/\s+/g,' ')
      } else context.textContent=''
      context.hidden=!context.textContent
    }

    function updateMatches(reset=false) {
      if (reset) note.location=undefined
      note.quote=quote.value
      quote.hidden=passages.hidden && !note.quote && document.activeElement!==quote
      quote.rows=Math.min(4,Math.max(1,note.quote.split('\n').length))
      whole.hidden=Boolean(note.quote)
      location.hidden=!note.quote
      const matches=note.matches=note.quote ? matchReviewPassages(passageIndex(),note.quote,21) : []
      location.replaceChildren()
      if (matches.length>1) {
        location.add(new Option(matches.length>20?'Choose a location…':matches.length+' matching passages. Choose one…',''))
      }
      if (matches.length<=20) {
        for (const [matchIndex,match] of matches.entries()) {
          location.add(new Option(matches.length===1?'Use the matching passage':describeMatch(match,matchIndex+1,note.quote),String(matchIndex)))
        }
      }
      location.add(new Option('Add to the whole document','document'))
      if (note.location!==undefined) location.value=note.location
      updateContext()
      if (reset) {if (!draft.error) draft.original='';validate()}
    }
    location.onchange=()=>{if (!draft.error) draft.original='';updateContext();validate()}
    quote.oninput=()=>updateMatches(true)
    updateMatches()
  }

  function renderNotes(focusAt=undefined,cursor=0) {
    const {notes}=draft
    list.replaceChildren()
    notes.forEach((note,at)=>{
      const number=at+1
      const card=part('div','comment-draft','')
      const row=part('div','comment-draft-row','')
      const editor=document.createElement('textarea')
      editor.id='comment-draft-'+number
      editor.rows=Math.min(6,Math.max(2,note.comment.split('\n').length))
      editor.value=note.comment
      editor.placeholder='Write or paste a comment…'
      editor.setAttribute('aria-describedby','comment-version')
      const label=part('label','','Comment '+number)
      label.htmlFor=editor.id
      const split=action('Split at cursor',()=>splitNote(at,editor))
      editor.oninput=event=>{
        split.hidden=!editor.value
        edit(note,editor,event)
      }
      split.hidden=!note.comment
      if (notes.length>1) {
        row.append(label,split)
        if (at) row.append(action('Combine with previous',()=>combineNote(at)))
        card.append(row)
      } else editor.setAttribute('aria-label',label.textContent)
      card.append(editor)
      renderLocation(card,note,number,notes.length===1 ? split : null)
      list.append(card)
    })
    add.textContent=notes.length===1?'Queue comment':'Queue '+notes.length+' comments'
    validate()
    if (focusAt!==undefined) {
      const editor=$('comment-draft-'+(focusAt+1))
      editor.focus()
      editor.setSelectionRange(cursor,cursor)
    }
  }

  plain.onclick=()=>{
    if (!draft.error) draft.notes=[{comment:draft.original,quote:''}]
    draft.original=draft.error=''
    renderNotes(0)
  }
  cancel.onclick=()=>{
    restore(currentTarget(),true)
    $('comment-draft-1').focus()
  }

  root.addEventListener('keydown',event=>{
    if (event.target instanceof HTMLTextAreaElement && !event.isComposing &&
      event.key==='Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      add.click()
    }
  })

  add.onclick=()=>{
    if (add.disabled || !root.getClientRects().length) return
    const current=currentTarget()
    if (current?.key!==target.key) return
    if (current.version!==target.version) {
      restore(current)
      status.scrollIntoView({block:'nearest'})
      return
    }
    const references=draft.notes.map(({comment,quote,location,matches})=>{
      const match=matches[Number(location)]
      const anchor=match ? {key:'body',artifact:target.artifact,start:match.start,text:match.text,
        review:captureReviewPassage(index,match.start,match.text,target.version,undefined)} : null
      const kind=target.artifact==='document'?'Document':legacyArtifactKind
      const placement=match?'body at rendered text offset '+match.start:'whole document'
      return {label:kind+' ('+placement+', version '+target.version+')',excerpt:quote,anchor,
        comment,version:target.version,docId:target.docId,docPath:target.path,docTitle:target.title}
    })
    enqueue(references)
    restore(current,true)
    onQueued(references.length)
  }

  return {
    sync(open,busy,composingFeedback) {
      const current=currentTarget()
      root.hidden=!current || composingFeedback
      if (open && current) {
        const changed=disabled!==busy
        disabled=busy
        if (target?.key!==current.key || (cancel.hidden && target.version!==current.version)) restore(current)
        else if (changed) validate()
      }
      return Boolean(current)
    },
  }
}
