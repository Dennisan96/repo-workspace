import MarkdownIt from 'markdown-it'

export const markdown=new MarkdownIt({html:false,linkify:false,breaks:false}).disable(['image'])

// Documents can carry an embedded diagram. External images would make viewing a local doc issue a network request.
export const documentMarkdown=new MarkdownIt({html:false,linkify:false})
const renderImage=documentMarkdown.renderer.rules.image
documentMarkdown.renderer.rules.image=(tokens,index,options,env,renderer)=>{
  const image=tokens[index]
  if(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(image.attrGet('src')))return renderImage(tokens,index,options,env,renderer)
  return documentMarkdown.utils.escapeHtml(image.content)
}
