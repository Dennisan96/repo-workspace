const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const CONTROL=/\p{Cc}/u
const SVG='http://www.w3.org/2000/svg'

export function validId(value) {
  return typeof value==='string' && ID.test(value)
}

export function validText(value) {
  return typeof value==='string' && !CONTROL.test(value) && Array.from(value).length<=160
}

export function hasFields(value,allowed) {
  return Object.keys(value).every(key=>allowed.includes(key))
}

export function svgElement(tag,attributes={},text) {
  const element=document.createElementNS(SVG,tag)
  for (const [name,value] of Object.entries(attributes)) element.setAttribute(name,value)
  if (text!==undefined) element.textContent=text
  return element
}

export function textWidth(text) {
  return Array.from(text).reduce((width,char)=>width+(
    /[\u2e80-\u9fff\p{Extended_Pictographic}]/u.test(char)?12
      : /[MW@%]/.test(char)?10 : /[il.,:' !]/.test(char)?4 : 7
  ),0)
}

export function shorten(text,maxWidth) {
  if (textWidth(text)<=maxWidth) return text
  const chars=Array.from(text)
  while (chars.length && textWidth(chars.join('')+'…')>maxWidth) chars.pop()
  return chars.join('')+'…'
}

export function labelLines(text,maxWidth) {
  const words=text.trim().split(/\s+/u)
  const lines=[]
  while (words.length && lines.length<2) {
    let line=words.shift()
    while (words.length && textWidth(line+' '+words[0])<=maxWidth) line+=' '+words.shift()
    if (lines.length===1 && words.length) line+=' '+words.join(' ')
    lines.push(shorten(line,maxWidth))
  }
  return lines
}

export function drawLabel(element,lines,x,y,lineHeight,klass) {
  if (lines.some(line=>line.endsWith('…'))) element.dataset.diagramTruncated=''
  const text=svgElement('text',{x,y,class:klass})
  lines.forEach((line,index)=>text.append(svgElement('tspan',
    {x,y:y+(index-(lines.length-1)/2)*lineHeight},line+(index<lines.length-1?' ':''))))
  element.append(text)
}

export function target(kind,id,label,name,interactive,description='',editable=false) {
  const attrs={
    class:`workspace-diagram-part workspace-diagram-${kind}`,
    'data-diagram-kind':kind,
    'data-diagram-element':id,
    'data-diagram-label':label,
  }
  if (interactive) Object.assign(attrs,{role:'button',tabindex:0,'aria-label':name,'aria-pressed':'false'})
  if (interactive && editable) attrs['aria-keyshortcuts']='F2'
  if (interactive && description) attrs['aria-description']=description
  const element=svgElement('g',attrs)
  element.append(svgElement('title',{},description?name+' · '+description:name))
  return element
}

export function setDiagramFrame(svg,left,top,width,height,scale=1) {
  svg.setAttribute('viewBox',`${left} ${top} ${width} ${height}`)
  svg.setAttribute('width',width)
  svg.setAttribute('height',height)
  svg.style.setProperty('--diagram-width',width*scale+'px')
  svg.style.setProperty('--diagram-readable-width',Math.round(width*.8)+'px')
}
