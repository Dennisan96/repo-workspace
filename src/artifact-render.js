import { labelForHarness } from './harness-catalog.js'
import { hydrateDocumentDiagrams, renderDocumentMarkdown } from './markdown.js'
import { fitDocumentDiagrams } from './diagram.js'
import { legacyArtifactTitle } from './legacy-artifact.js'
import { part } from './dom.js'
import { citationStructure, markDocumentCitations, updateCitationLinks } from './document-citations.js'

export function mountArtifactRenderer(root,{
  sessionId,onNewChatForDocument,onSwitchChat,hideToolbar,beforeBodyRender,drawLegacy,scheduleReferenceHighlights,
}) {
  const $=id=>root.querySelector('#'+id)
  let renderedMarkdown, renderedInteractive, renderedEnvironment, renderedStructure, citations

  function draw(snapshot,fields,{doc,historical,annotation,anchorKey}) {
    const general=snapshot.artifact_id==='document'
    root.classList.toggle('markdown-document',general)
    const title=general ? fields.title || 'Untitled document' : legacyArtifactTitle
    let contentChanged=$('artifact-title').textContent!==title
    if (contentChanged) {
      if (anchorKey==='title') hideToolbar()
      $('artifact-title').textContent=title
    }
    $('artifact-title').tabIndex=general && !historical?0:-1
    $('body').tabIndex=historical?-1:0
    if (historical) {
      $('body').removeAttribute('role')
      $('body').removeAttribute('title')
    } else {
      $('body').setAttribute('role','button')
      $('body').setAttribute('title','Suggest an edit')
    }
    $('architecture').hidden=general
    $('editor').hidden=general || !!historical
    root.querySelector('.board-hint').hidden=!!historical
    $('overview').querySelector('h2').hidden=general
    $('body').classList.toggle('message-body',general)
    if (general) {
      const interactive=!historical
      if (renderedMarkdown!==fields.body || renderedInteractive!==interactive) {
        const body=$('body'), next=document.createElement('div')
        renderedEnvironment={}
        next.innerHTML=renderDocumentMarkdown(fields.body,renderedEnvironment)
        citations=markDocumentCitations(next)
        const structure=citations.canCheck ? citationStructure(next) : undefined
        const refreshedSources=renderedMarkdown!==undefined && renderedInteractive===interactive &&
          structure!==undefined && renderedStructure===structure && updateCitationLinks(body,next)
        if (!refreshedSources) {
          beforeBodyRender()
          if (anchorKey==='body') hideToolbar()
          body.replaceChildren(...next.childNodes)
          hydrateDocumentDiagrams(body,{interactive})
          fitDocumentDiagrams(body)
        }
        contentChanged=true
        renderedMarkdown=fields.body
        renderedInteractive=interactive
        renderedStructure=structure
      }
      if (!historical && (citations?.numbers.size || $('body').querySelector('.workspace-diagram'))) {
        $('body').setAttribute('role','group')
      }
      for (const img of $('body').querySelectorAll('img')) img.tabIndex=historical?-1:0
    } else {
      beforeBodyRender()
      renderedMarkdown=undefined
      citations=undefined
      $('body').textContent=fields.body
    }
    $('version').textContent='Version '+snapshot.version+annotation
    const docPath=$('document-path')
    if (docPath) {
      const path=doc?.file_path || ''
      docPath.hidden=!path
      docPath.textContent=path
      docPath.title=path
    }
    const docContext=$('document-context')
    const docChats=$('document-chats')
    const newChatBtn=$('new-chat-on-document')
    if (docContext && docChats && newChatBtn) {
      const attached=doc?.attached_sessions || []
      const showContext=!historical && general && Boolean(doc?.doc_id) && Boolean(onNewChatForDocument) && (attached.length>0 || Boolean(doc?.file_path))
      docContext.hidden=!showContext
      if (showContext) {
        docChats.replaceChildren(...attached.map(entry=>{
          const chip=part('button','document-chat-chip','')
          chip.type='button'
          chip.setAttribute('aria-current',String(entry.id===sessionId))
          chip.title=[entry.title,labelForHarness(entry.harness)].filter(Boolean).join(' · ')
          chip.append(part('span','',entry.title || 'New session'),part('small','',labelForHarness(entry.harness)))
          chip.onclick=()=>{ if (entry.id!==sessionId) onSwitchChat?.(entry.id) }
          return chip
        }))
        newChatBtn.onclick=()=>onNewChatForDocument(doc.doc_id)
      }
    }
    if (!general) drawLegacy(fields)
    scheduleReferenceHighlights()
    return {general,contentChanged}
  }

  return {
    draw,
    reset(){renderedMarkdown=undefined},
    get references(){return renderedEnvironment?.references},
    get citations(){return citations},
  }
}
