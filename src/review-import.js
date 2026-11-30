import { legacyArtifactKind } from './legacy-artifact.js'
import {hydrateDocumentDiagrams,renderDocumentMarkdown} from './markdown.js'
import {indexReviewText,matchReviewPassages,parseReviewNotes} from './review-passages.js'

function sourceIndex(target) {
  const template=document.createElement('template')
  if (target.artifact==='document') {
    template.innerHTML=renderDocumentMarkdown(target.body)
    hydrateDocumentDiagrams(template.content,{interactive:false})
  } else template.content.textContent=target.body
  return indexReviewText(template.content)
}

function part(tag,text,className='') {
  const node=document.createElement(tag)
  node.className=className
  node.textContent=text
  return node
}

function describeMatch(match,number,quote) {
  if (match.heading) return 'Match '+number+' · '+match.heading
  const left=match.before.trimStart().slice(-32), right=match.after.trimEnd().slice(0,32)
  const middle=quote.replace(/\s+/g,' ').slice(0,48)
  return 'Match '+number+' · '+left+'“'+middle+(quote.length>48?'…':'')+'”'+right
}

export function mountReviewImport(dialog,{getTarget,enqueue,finished}) {
  const $=id=>dialog.querySelector('#'+id)
  const paste=$('review-import-paste'), triage=$('review-import-triage'), input=$('review-import-input')
  const preview=$('review-import-preview'), edit=$('review-import-edit'), add=$('review-import-add')
  const status=$('review-import-status'), list=$('review-import-items'), heading=$('review-import-heading')
  let target, choices=[]

  function showPaste() {
    paste.hidden=false
    triage.hidden=true
    edit.hidden=add.hidden=true
    preview.hidden=false
    status.textContent=''
    input.focus({preventScroll:true})
  }

  function validateLocations() {
    const unresolved=choices.filter(item=>item.location.value==='').length
    add.disabled=unresolved>0
    status.textContent=unresolved ? 'Choose a location for '+unresolved+' '+(unresolved===1?'comment.':'comments.') : ''
  }

  function renderChoice(note,index,matches) {
    const card=part('section','','review-import-card')
    card.append(part('h3','Comment '+(index+1)),part('p',note.comment,'review-import-text'))
    if (note.quote) card.append(part('blockquote',note.quote,'review-import-quote'))
    const label=part('label','Location for comment '+(index+1),'review-import-location')
    const location=document.createElement('select')
    location.id='review-import-location-'+(index+1)
    label.htmlFor=location.id
    const context=part('p','','review-import-context review-import-match')
    context.hidden=true
    if (matches.length>20) {
      card.append(part('p','This excerpt matches many passages. Use a longer excerpt to choose one.','review-import-context'))
      matches=[]
    } else if (matches.length>1) {
      location.add(new Option(matches.length+' matching passages. Choose one…',''))
    } else if (!matches.length) {
      card.append(part('p',note.quote?'No matching passage in Version '+target.version+'.':'No excerpt provided.','review-import-context'))
    }
    for (const [matchIndex,match] of matches.entries()) {
      location.add(new Option(matches.length===1?'Use the matching passage':describeMatch(match,matchIndex+1,note.quote),String(matchIndex)))
    }
    location.add(new Option('Add to the whole document','document'))
    location.onchange=()=>{
      const match=location.value && matches[Number(location.value)]
      context.hidden=matches.length<2 || !match
      if (match) {
        const before=match.beforeTruncated ? '… '+match.before.replace(/^\S*(?:\s+|$)/,'') : match.before
        const after=match.afterTruncated ? match.after.replace(/(?:\s+|^)\S*$/,'')+' …' : match.after
        context.textContent=(before+'“'+note.quote+'”'+after).trim().replace(/\s+/g,' ')
      } else context.textContent=''
      validateLocations()
    }
    card.append(label,location,context)
    list.append(card)
    return {note,location,matches}
  }

  preview.onclick=()=>{
    try {
      const notes=parseReviewNotes(input.value)
      target=getTarget()
      if (!target) throw new Error('Open a committed document before importing review notes.')
      const index=sourceIndex(target)
      list.replaceChildren()
      choices=notes.map((note,number)=>renderChoice(note,number,matchReviewPassages(index,note.quote,21)))
      paste.hidden=preview.hidden=true
      triage.hidden=edit.hidden=add.hidden=false
      $('review-import-version').textContent='Match excerpts against Version '+target.version+'.'
      add.textContent='Queue '+notes.length+' '+(notes.length===1?'comment':'comments')
      validateLocations()
      heading.focus({preventScroll:true})
    } catch(error) {status.textContent=error.message}
  }

  add.onclick=()=>{
    const current=getTarget()
    if (!current || current.docId!==target.docId || current.version!==target.version) {
      status.textContent='The selected version changed. Edit and preview the notes again.'
      return
    }
    const references=choices.map(({note,location,matches})=>{
      const match=matches[Number(location.value)]
      const anchor=match ? {key:'body',artifact:target.artifact,start:match.start,text:match.text,
        review:{version:target.version,before:match.before,after:match.after,multiple:matches.length>1}} : null
      const kind=target.artifact==='document'?'Document':legacyArtifactKind
      const placement=match?'body at rendered text offset '+match.start:'whole document'
      return {label:kind+' ('+placement+', version '+target.version+')',excerpt:note.quote,anchor,
        comment:note.comment,version:target.version,docId:target.docId,docPath:target.path,docTitle:target.title}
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
    list.replaceChildren()
    choices=[]
  })
  return {
    open(){
      dialog.showModal()
      showPaste()
    },
    close(){if (dialog.open) dialog.close()},
  }
}
