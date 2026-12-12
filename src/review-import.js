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

export function mountReviewImport(dialog,{getTarget,enqueue,finished}) {
  const $=id=>dialog.querySelector('#'+id)
  const paste=$('review-import-paste'), triage=$('review-import-triage'), input=$('review-import-input')
  const preview=$('review-import-preview'), edit=$('review-import-edit'), add=$('review-import-add')
  const status=$('review-import-status'), list=$('review-import-items'), heading=$('review-import-heading')
  const plain=$('review-import-plain')
  let target, index, notes=[], original, plainText

  function showVersion(current) {
    $('review-import-version').textContent=current ? (current.title || current.path || 'Document')+' · Version '+current.version : ''
  }

  function showPaste() {
    showVersion(getTarget())
    paste.hidden=false
    triage.hidden=true
    edit.hidden=add.hidden=true
    preview.hidden=false
    status.textContent=notes.length ? 'Changing the original will replace your preview edits.' : ''
    input.focus({preventScroll:true})
  }

  function validate() {
    const empty=notes.findIndex(note=>!note.comment.trim())
    const unresolved=notes.filter(note=>note.location==='').length
    add.disabled=empty!==-1 || unresolved>0
    status.textContent=empty!==-1 ? 'Add text to comment '+(empty+1)+'.'
      : unresolved ? 'Choose a location for '+unresolved+' '+(unresolved===1?'comment.':'comments.') : ''
  }

  function splitNote(at,editor) {
    const note=notes[at], text=note.comment
    const cursor=editor.selectionStart
    if (!text.slice(0,cursor).trim() || !text.slice(cursor).trim()) {
      status.textContent='Place the cursor between the two comments, then split.'
      editor.focus()
      return
    }
    const boundary=text[cursor-1]==='\n' ? cursor-1 : cursor
    const separator=text[boundary]==='\n' ? '\n' : ''
    note.comment=text.slice(0,boundary)
    notes.splice(at+1,0,{comment:text.slice(boundary+separator.length),quote:'',separator})
    renderNotes(at+1)
  }

  function combineNote(at) {
    const previous=notes[at-1], note=notes[at]
    if (previous.quote && note.quote && (previous.quote!==note.quote || previous.location!==note.location)) {
      status.textContent='Clear one of the two quotes before combining comments on different passages.'
      return
    }
    if (!previous.quote) {
      previous.quote=note.quote
      previous.location=note.location
    }
    previous.comment+=(note.separator ?? '\n')+note.comment
    notes.splice(at,1)
    renderNotes(at-1)
  }

  function passagePicker(picker,choose) {
    const filter=document.createElement('input')
    filter.type='search'
    filter.placeholder='Find a passage in the document'
    filter.setAttribute('aria-label',filter.placeholder)
    const results=part('div','review-import-passages','')
    const lines=[...new Set(index.searchable.split(/[\n\0]+/).map(line=>line.trim()).filter(Boolean))]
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

  function renderLocation(card,note,number) {
    const row=part('div','review-import-row','')
    const label=part('label','review-import-location','Location for comment '+number)
    const location=document.createElement('select')
    location.id='review-import-location-'+number
    label.htmlFor=location.id
    const quote=document.createElement('textarea')
    quote.setAttribute('aria-label','Quote for comment '+number)
    quote.placeholder='Type or paste an exact quote'
    quote.value=note.quote
    const context=part('p','review-import-context review-import-match','')
    const passages=part('div','review-import-picker','')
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
    row.append(label,browse)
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
      const matches=note.matches=matchReviewPassages(index,note.quote,21)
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
      if (reset) validate()
    }
    location.onchange=()=>{updateContext();validate()}
    quote.oninput=()=>updateMatches(true)
    updateMatches()
  }

  function renderNotes(focusAt=undefined) {
    list.replaceChildren()
    notes.forEach((note,at)=>{
      const number=at+1
      const card=part('section','review-import-card','')
      const row=part('div','review-import-row','')
      const editor=document.createElement('textarea')
      editor.id='review-import-comment-'+number
      editor.rows=Math.min(6,Math.max(2,note.comment.split('\n').length))
      editor.value=note.comment
      editor.oninput=()=>{note.comment=editor.value;validate()}
      const label=part('label','','Comment '+number)
      label.htmlFor=editor.id
      row.append(label,action('Split at cursor',()=>splitNote(at,editor)))
      if (at) row.append(action('Combine with previous',()=>combineNote(at)))
      card.append(row,editor)
      renderLocation(card,note,number)
      list.append(card)
    })
    add.textContent='Queue '+notes.length+' '+(notes.length===1?'comment':'comments')
    validate()
    if (focusAt!==undefined) {
      const editor=$('review-import-comment-'+(focusAt+1))
      editor.focus()
      editor.setSelectionRange(0,0)
    }
  }

  function sameTarget(current) {
    return current && current.docId===target?.docId && current.version===target.version
  }

  function showPreview(current) {
    showVersion(current)
    if (!sameTarget(current)) {
      index=indexReviewField(current.body,current.artifact==='document')
      for (const note of notes) {
        if (note.location!=='document') note.location=undefined
      }
    }
    target=current
    paste.hidden=preview.hidden=true
    triage.hidden=edit.hidden=add.hidden=false
    renderNotes()
    triage.parentElement.scrollTop=0
    heading.focus({preventScroll:true})
  }

  preview.onclick=()=>{
    try {
      const current=getTarget()
      showVersion(current)
      if (!current) throw new Error('Open a committed document before importing review notes.')
      if (!notes.length || original!==input.value || plainText!==plain.checked) {
        notes=parseReviewNotes(input.value,plain.checked)
        original=input.value
        plainText=plain.checked
      }
      showPreview(current)
    } catch(error) {
      status.textContent=error.message
      if (input.value.trim()) plain.closest('details').open=true
    }
  }

  add.onclick=()=>{
    if (!dialog.open || add.disabled || add.hidden) return
    const current=getTarget()
    if (!current) {
      status.textContent='Open a committed document before importing review notes.'
      return
    }
    if (!sameTarget(current)) {
      showPreview(current)
      status.textContent='The version changed. Check the updated locations before queuing.'
      return
    }
    const references=notes.map(({comment,quote,location,matches})=>{
      const match=matches[Number(location)]
      const anchor=match ? {key:'body',artifact:target.artifact,start:match.start,text:match.text,
        review:captureReviewPassage(index,match.start,match.text,target.version,undefined)} : null
      const kind=target.artifact==='document'?'Document':legacyArtifactKind
      const placement=match?'body at rendered text offset '+match.start:'whole document'
      return {label:kind+' ('+placement+', version '+target.version+')',excerpt:quote,anchor,
        comment,version:target.version,docId:target.docId,docPath:target.path,docTitle:target.title}
    })
    enqueue(references)
    dialog.close()
    finished(references.length)
  }

  edit.onclick=showPaste
  $('review-import-close').onclick=()=>dialog.close()
  dialog.addEventListener('close',()=>{
    if (dialog.open) return
    input.value=''
    plain.checked=false
    plain.closest('details').open=false
    index=target=null
    list.replaceChildren()
    notes=[]
  })
  return {
    open(){
      dialog.showModal()
      showPaste()
    },
    close(){if (dialog.open) dialog.close()},
  }
}
