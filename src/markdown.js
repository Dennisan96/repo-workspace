import MarkdownIt from 'markdown-it'
import { parseDiagram, renderDiagram } from './diagram.js'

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

export function hydrateDocumentDiagrams(container,{interactive=true}={}) {
  for (const placeholder of container.querySelectorAll('pre[data-workspace-diagram-source]')) {
    const diagram=parseDiagram(placeholder.textContent)
    if (!diagram) continue
    const figure=renderDiagram(diagram,{interactive})
    figure.dataset.sourceLine=placeholder.dataset.sourceLine
    placeholder.replaceWith(figure)
  }
}

export function documentDiagram(source,id) {
  const token=documentMarkdown.parse(source,{}).find(token=>token.meta?.workspaceDiagram?.id===id)
  return token && {diagram:token.meta.workspaceDiagram,start:token.map[0]}
}

export function diagramElement(diagram,kind,id) {
  const elements=kind==='node' ? diagram?.nodes : diagram?.edges
  return elements?.find(element=>element.id===id)
}

export function replaceDiagramLabel(source,{diagramId,elementKind,elementId},label) {
  const block=documentDiagram(source,diagramId)
  const element=diagramElement(block?.diagram,elementKind,elementId)
  if (!element) throw new Error('This diagram element is no longer available.')
  element.label=label
  const json=JSON.stringify(block.diagram)
  if (!parseDiagram(json)) throw new Error('Use a valid label of up to 160 characters.')
  const lines=source.match(/[^\n]*\n|[^\n]+$/g) || []
  const row=block.start+1
  lines[row]=json+(lines[row].endsWith('\r\n')?'\r\n':'\n')
  return lines.join('')
}
