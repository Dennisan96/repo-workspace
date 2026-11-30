import { diagramFromToken, documentMarkdown, hydrateDocumentDiagrams } from './markdown.js'

const PNG_PREFIX='data:image/png;base64,'
const CODE_FONT='font-family:Courier New,monospace;background-color:#f3f3f3'

function element(tag,text,style) {
  const node=document.createElement(tag)
  if (text) node.textContent=text
  if (style) node.setAttribute('style',style)
  return node
}

function diagramDescription({nodes,edges}) {
  const labels=new Map(nodes.map(({id,label})=>[id,label]))
  const connected=new Set(edges.flatMap(({from,to})=>[from,to]))
  return [
    ...edges.map(({from,to,label})=>labels.get(from)+' → '+labels.get(to)+(label?.trim()?' ('+label.trim()+')':'')),
    ...nodes.filter(({id})=>!connected.has(id)).map(({label})=>label),
  ].join(' • ')
}

function plain(node,depth=0) {
  if (node.nodeType===Node.TEXT_NODE) return node.textContent
  if (node.matches('img')) return node.parentElement.nextElementSibling?.textContent===node.alt ? '' : node.alt
  if (node.matches('br')) return '\n'
  if (node.matches('pre')) return node.textContent.replace(/\n$/,'')+'\n\n'
  if (node.matches('table')) {
    return [...node.rows].map(row=>[...row.cells].map(cell=>plain(cell).trim()).join(' | ')).join('\n')+'\n\n'
  }
  if (node.matches('ul,ol')) {
    const ordered=node.matches('ol')
    return [...node.children].map((item,index)=>{
      const indent='  '.repeat(depth)
      const marker=ordered ? (node.start+index)+'. ' : '• '
      const text=[...item.childNodes].map(child=>plain(child,depth+1)).join('').trimEnd()
      return indent+marker+text.trimStart()+'\n'
    }).join('')+(depth?'':'\n')
  }
  const value=[...node.childNodes].map(child=>plain(child,depth)).join('')
  return node.matches('p,h1,h2,h3,h4,h5,h6,blockquote') ? value.trim()+'\n\n' : value
}

function addPicture(target,src,width,caption) {
  const image=element('img')
  image.src=src
  image.alt=caption
  image.width=Math.min(600,Math.round(width))
  image.style.cssText='max-width:100%;height:auto'
  const paragraph=element('p')
  paragraph.append(image)
  target.before(paragraph)
}

export async function prepareDocumentCopy(snapshot,drawLegacy,{includeEvidenceAppendix=true}={}) {
  const generic=snapshot.artifact_id==='document'
  const title=generic ? snapshot.fields.title || 'Untitled document' : 'Event delivery'
  const source='Repo Workspace · Version '+snapshot.version+' · '+snapshot.source_id
  const content=element('div')
  const tokens=generic ? documentMarkdown.parse(snapshot.fields.body,{}) : []
  if (generic) content.innerHTML=documentMarkdown.renderer.render(tokens,documentMarkdown.options,{})
  else content.append(element('p',snapshot.fields.body))
  const definitions=new Map(tokens.flatMap(token=>{
    const definition=diagramFromToken(token)
    return definition ? [[definition.id,definition]] : []
  }))
  // The same definitions used by the live document supply the full diagrams.
  hydrateDocumentDiagrams(content,{interactive:false})
  const host=element('div')
  host.inert=true
  host.setAttribute('aria-hidden','true')
  host.style.cssText='position:fixed;left:-10000px;top:0;width:600px;visibility:hidden;pointer-events:none'
  host.append(content)
  document.body.append(host)
  let missingImages=0
  try {
    for (const img of content.querySelectorAll('img')) {
      const caption=img.alt.trim() || 'Embedded diagram'
      try {
        await img.decode()
        img.width=Math.min(600,img.naturalWidth)
        img.style.cssText='max-width:100%;height:auto'
        if (!img.alt) img.alt=caption
        const paragraph=img.parentElement
        if (paragraph.matches('p') && paragraph.childElementCount===1 && !paragraph.textContent.trim()) {
          paragraph.after(element('p',caption,'font-style:italic;color:#454545'))
        }
      } catch {
        img.replaceWith(document.createTextNode(caption))
        missingImages++
      }
    }
    const diagrams=[...content.querySelectorAll('.workspace-diagram')].map(figure=>({
      figure,
      definition:definitions.get(figure.dataset.diagramId),
    }))
    if (!generic) {
      const figure=element('figure')
      figure.append(drawLegacy(snapshot.fields))
      content.append(figure)
      const keys=['router','email','webhook']
      diagrams.push({figure,definition:{id:'event-delivery',title:'Delivery routes',
        nodes:keys.map(id=>({id,label:snapshot.fields[id]})),
        edges:keys.slice(1).map(to=>({id:to+'_path',from:'router',to,label:snapshot.fields[to+'_path']})),
      }})
    }
    const rasterize=diagrams.length ? (await import('./diagram-preview.js')).renderDiagramImage : null
    for (const [index,{figure,definition}] of diagrams.entries()) {
      const caption=definition.title?.trim() || 'Diagram '+(index+1)
      const label=element('p',caption,'font-style:italic;color:#454545')
      const description=element('p',diagramDescription(definition),'font-size:10pt;color:#454545')
      try {
        const {png,width}=await rasterize(figure.querySelector('svg'))
        addPicture(figure,PNG_PREFIX+png,width,caption)
      } catch {
        missingImages++
      }
      figure.replaceWith(label,description)
    }
    // Keep portable links, upgrade commit-pinned code citations, and collect local captures for an optional appendix.
    const citations=snapshot.code_evidence || {}
    const localCaptures=[]
    const seenLocal=new Set()
    for (const link of content.querySelectorAll('a')) {
      const href=link.getAttribute('href') || ''
      const entry=citations[href]
      if (entry?.remoteUrl) {
        link.setAttribute('href',entry.remoteUrl)
      } else if (entry) {
        link.replaceWith(...link.childNodes)
        if (!seenLocal.has(entry.key)) {
          seenLocal.add(entry.key)
          localCaptures.push(entry)
        }
      } else if (!/^(https?:\/\/|mailto:)/i.test(href)) {
        link.replaceWith(...link.childNodes)
      }
    }
    if (includeEvidenceAppendix && localCaptures.length) {
      content.append(element('h2','Source evidence'))
      for (const capture of localCaptures) {
        content.append(
          element('h3',capture.location),
          element('p',capture.provenance,'font-size:10pt;color:#454545'),
        )
        const pre=element('pre')
        pre.append(element('code',capture.excerpt))
        content.append(pre)
      }
    }
    for (const block of content.querySelectorAll('pre')) {
      block.style.cssText=CODE_FONT+';white-space:pre-wrap;padding:8px'
    }
    for (const code of content.querySelectorAll('code')) code.style.cssText=CODE_FONT
    for (const cell of content.querySelectorAll('th,td')) {
      cell.style.border='1px solid #c9c9c9'
      cell.style.padding='5px 8px'
      if (cell.matches('th')) cell.style.backgroundColor='#f3f3f3'
    }
    for (const table of content.querySelectorAll('table')) {
      table.style.cssText='width:100%;border-collapse:collapse'
      // Docs reads column widths from the clipboard. Measure the rendered
      // Markdown table at the export width, including its content and padding.
      const columns=element('colgroup')
      for (const cell of table.rows[0].cells) {
        const column=element('col')
        column.setAttribute('width',String(Math.round(cell.getBoundingClientRect().width)))
        columns.append(column)
      }
      table.prepend(columns)
    }
    const images=[...content.querySelectorAll('img')].map(img=>({
      caption:img.alt,png:img.getAttribute('src').slice(PNG_PREFIX.length),
    }))
    const text=title+'\n'+source+'\n\n'+plain(content).replace(/\n{3,}/g,'\n\n').trim()
    content.prepend(element('h1',title),element('p',source,'font-size:10pt;color:#454545'))
    return {title,source,html:content.innerHTML,text,images,missingImages,localEvidenceCount:localCaptures.length}
  } finally {
    host.remove()
  }
}
