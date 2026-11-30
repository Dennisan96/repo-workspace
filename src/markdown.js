import MarkdownIt from 'markdown-it'
import { parseDiagram, renderDiagram } from './diagram.js'
import { textNodes } from './dom.js'

export const markdown=new MarkdownIt({html:false,linkify:false,breaks:false}).disable(['image'])

// Documents can carry an embedded diagram. External images would make viewing a local doc issue a network request.
export const documentMarkdown=new MarkdownIt({html:false,linkify:false})
const renderImage=documentMarkdown.renderer.rules.image
documentMarkdown.renderer.rules.image=(tokens,index,options,env,renderer)=>{
  const image=tokens[index]
  if(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(image.attrGet('src')))return renderImage(tokens,index,options,env,renderer)
  return documentMarkdown.utils.escapeHtml(image.content)
}

function diagramBlock(token,lines) {
  if (token.type!=='fence' || token.level!==0 || !token.map) return null
  const [start,end]=token.map
  const delimiter=line=>line.replace(/[ \t]+$/,'')
  if (end!==start+3 || delimiter(lines[start])!=='```workspace-diagram' || delimiter(lines[end-1])!=='```') return null
  return parseDiagram(token.content)
}

documentMarkdown.core.ruler.after('block','workspace_diagram',({src,tokens})=>{
  const lines=src.split('\n')
  const blocks=new Map()
  for (const token of tokens) {
    const diagram=diagramBlock(token,lines)
    if (!diagram) continue
    const previous=blocks.get(diagram.id)
    if (previous) {
      delete previous.meta.workspaceDiagram
      continue
    }
    token.meta={...token.meta,workspaceDiagram:diagram}
    blocks.set(diagram.id,token)
  }
})

const renderFence=documentMarkdown.renderer.rules.fence
documentMarkdown.renderer.rules.fence=(tokens,index,options,env,renderer)=>{
  const token=tokens[index]
  if (!token.meta?.workspaceDiagram) return renderFence(tokens,index,options,env,renderer)
  return '<pre data-workspace-diagram-source data-source-line="'+token.map[0]+'">'
    +documentMarkdown.utils.escapeHtml(token.content)+'</pre>\n'
}

export function renderDocumentMarkdown(source,env={}) {
  const tokens=documentMarkdown.parse(source,env)
  for (const token of tokens) {
    if (token.map && token.tag && token.nesting>=0) {
      token.attrSet('data-source-line',String(token.map[0]))
      token.attrSet('data-source-end',String(token.map[1]))
    }
  }
  return documentMarkdown.renderer.render(tokens,documentMarkdown.options,env)
}

// Probe only the selected block. The marker must appear at the same displayed
// offset, so repeated text and link destinations cannot redirect the edit.
export function markdownTextSelection(source,range,quote,references) {
  const container=range.commonAncestorContainer
  const scope=(container.nodeType===Node.ELEMENT_NODE ? container : container.parentElement)
    .closest('[data-source-line][data-source-end]')
  if (!scope || scope.closest('pre,.workspace-diagram') || container.parentElement?.closest('code') ||
    range.toString()!==quote || !quote.trim()) return null
  const lines=source.match(/[^\n]*\n|[^\n]+$/g) || []
  const first=Number(scope.dataset.sourceLine), last=Number(scope.dataset.sourceEnd)
  const start=lines.slice(0,first).join('').length
  const section=lines.slice(first,last).join('')
  const before=range.cloneRange()
  before.setStart(scope,0)
  before.setEnd(range.startContainer,range.startOffset)
  const offset=before.toString().length
  const marker='workspaceInlineTextProbe'
  if (scope.textContent.includes(marker)) return null
  const expected=scope.textContent.slice(0,offset)+marker+scope.textContent.slice(offset+quote.length)

  const pieces=[]
  for (const node of textNodes(range.cloneContents())) {
    if (node.length) pieces.push(node.data)
  }
  if (!pieces.length) return null
  const leading=pieces[0], trailing=pieces.at(-1)
  const starts=[]
  for (let i=section.indexOf(leading);i!==-1;i=section.indexOf(leading,i+1)) starts.push(i)
  starts.sort((a,b)=>Math.abs(a-offset)-Math.abs(b-offset))
  const template=document.createElement('template')
  for (const from of starts.slice(0,20)) {
    const firstEnd=from+leading.length
    let tail=pieces.length===1 ? from : section.indexOf(trailing,firstEnd)
    for (let attempts=0;tail!==-1 && attempts<12;attempts++) {
      const to=tail+trailing.length
      // When an endpoint is at the edge of a partially selected formatted
      // run, try including its delimiter if the ordinary span leaves it open.
      const opening=section.slice(0,from).match(/[\[*_~`]+$/)?.[0]?.length || 0
      const closing=section.slice(to).match(/^(?:\]\([^\n]*?\)|\]\[[^\]\n]*\]|[*_~`]+)/)?.[0]?.length || 0
      const candidates=[[from,to]]
      if (pieces.length>1 && opening) candidates.push([from-opening,to])
      if (pieces.length>1 && closing) candidates.push([from,to+closing])
      if (pieces.length>1 && opening && closing) candidates.push([from-opening,to+closing])
      for (const [left,right] of candidates) {
        const env=references?{references:{...references}}:{}
        template.innerHTML=documentMarkdown.render(section.slice(0,left)+marker+section.slice(right),env)
        if ([...template.content.querySelectorAll(scope.tagName)].some(element=>element.textContent===expected)) {
          return {start:start+left,length:right-left,section,sectionStart:start}
        }
      }
      if (pieces.length===1) break
      tail=section.indexOf(trailing,tail+trailing.length)
    }
  }
  return null
}

export function inlineMarkdownText(text,prefix) {
  const escaped=text.replace(/[\\`*_\[\]<>~|]|&(?=[a-z#])/gi,'\\$&').replace(/\s*\n\s*/g,' ')
  const line=prefix.slice(prefix.lastIndexOf('\n')+1)
  return /^(?: {0,3}(?:[#>*+-]+ +|\d+[.)] +)?|\s*\|\s*)$/.test(line)
    ? escaped.replace(/^(?:[#=+-]|\d+[.)])/,match=>match.replace(/[\D]$/,'\\$&'))
    : escaped
}

export function hydrateDocumentDiagrams(container,{interactive=true}={}) {
  for (const placeholder of container.querySelectorAll('pre[data-workspace-diagram-source]')) {
    const diagram=parseDiagram(placeholder.textContent)
    if (!diagram) continue
    const figure=renderDiagram(diagram,{interactive})
    figure.dataset.sourceLine=placeholder.dataset.sourceLine
    placeholder.replaceWith(figure)
  }
}

/** @param {{meta?:Record<string,unknown>}} token */
export function diagramFromToken(token) {
  // The Markdown core rule attaches only diagrams accepted by parseDiagram.
  return /** @type {import('./diagram.js').WorkspaceDiagram|undefined} */ (token.meta?.workspaceDiagram)
}

export function documentDiagram(source,id) {
  const token=documentMarkdown.parse(source,{}).find(token=>diagramFromToken(token)?.id===id)
  return token && {diagram:diagramFromToken(token),start:token.map[0]}
}

export function diagramElement(diagram,kind,id) {
  const elements=kind==='node' ? diagram?.nodes : diagram?.edges
  return elements?.find(element=>element.id===id)
}

export function diagramEditSummary(source,proposed,delta,currentBase) {
  const changedBlock=(markdown,excerpt)=>{
    if (!excerpt || !markdown.includes('```workspace-diagram')) return null
    const end=delta.start+excerpt.split('\n').length
    return documentMarkdown.parse(markdown,{}).find(token=>token.meta?.workspaceDiagram &&
      token.map[0]<end && delta.start<token.map[1])
  }
  const oldBlock=changedBlock(source,delta.before)
  const newBlock=changedBlock(proposed,delta.after)
  if (!oldBlock && !newBlock) return null
  const fallback={diagramChanged:true}
  if (!currentBase || !oldBlock || !newBlock ||
    oldBlock.map[0]+1!==delta.start || newBlock.map[0]+1!==delta.start ||
    delta.before.includes('\n') || delta.after.includes('\n')) return fallback
  const before=diagramFromToken(oldBlock)
  const after=diagramFromToken(newBlock)
  if (before.id!==after.id) return fallback
  const edits=[]
  for (const [kind,list] of [['node','nodes'],['edge','edges']]) {
    for (const element of before[list]) {
      const candidate=after[list].find(item=>item.id===element.id)
      if (!candidate) continue
      const oldLabel=element.label || '', newLabel=candidate.label || ''
      if (oldLabel!==newLabel) edits.push({
        diagramId:before.id,elementKind:kind,elementId:element.id,before:oldLabel,after:newLabel
      })
      if (kind==='node' && String(element.position)!==String(candidate.position)) {
        edits.push({diagramId:before.id,elementKind:kind,elementId:element.id,label:candidate.label,position:true,
          before:element.position,after:candidate.position})
        if (candidate.position) element.position=candidate.position
        else delete element.position
      }
      if (candidate.label==null) delete element.label
      else element.label=candidate.label
    }
  }
  // Field order and JSON whitespace can differ even in a label-only proposal.
  const comparable=diagram=>JSON.stringify(diagram,(_,value)=>value && typeof value==='object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))) : value)
  return edits.length===1 && comparable(before)===comparable(after) ? edits[0] : fallback
}

export function replaceDiagramLabel(source,{diagramId,elementKind,elementId},label) {
  const block=documentDiagram(source,diagramId)
  const element=diagramElement(block?.diagram,elementKind,elementId)
  if (!element) throw new Error('This diagram element is no longer available.')
  if (elementKind==='edge' && !label) delete element.label
  else element.label=label
  return replaceDiagram(source,block,'Use a valid label of up to 160 characters.')
}

export function replaceDiagramPosition(source,{diagramId,elementId},position) {
  const block=documentDiagram(source,diagramId)
  const node=diagramElement(block?.diagram,'node',elementId)
  if (!node) throw new Error('This diagram node is no longer available.')
  node.position=position
  return replaceDiagram(source,block,'This position is outside the diagram coordinate range.')
}

export function replaceDiagramStructure(source,diagram) {
  const block=documentDiagram(source,diagram.id)
  if (!block) throw new Error('This diagram is no longer available.')
  return replaceDiagram(source,{...block,diagram},'The diagram structure is invalid.')
}

function replaceDiagram(source,block,error) {
  const json=JSON.stringify(block.diagram)
  if (!parseDiagram(json)) throw new Error(error)
  const lines=source.match(/[^\n]*\n|[^\n]+$/g) || []
  const row=block.start+1
  lines[row]=json+(lines[row].endsWith('\r\n')?'\r\n':'\n')
  return lines.join('')
}
