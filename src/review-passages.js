export function parseReviewNotes(input) {
  const source=input.replace(/\r\n?/g,'\n').trim()
  if (!source) throw new Error('Paste at least one review note.')
  const notes=source.split(/^[ \t]*---[ \t]*$\n(?=(?:[ \t]*\n)*[ \t]*(?:Quote|Comment):)/im)
  return notes.map((note,index)=>{
    const value=note.trim()
    const body=/^[ \t]*Comment:[ \t]*/im.exec(value)
    if (!body || (body.index!==0 && !/^Quote:/i.test(value))) {
      throw new Error('Start note '+(index+1)+' with Quote: or Comment:, and put its comment after Comment:.')
    }
    const comment=value.slice(body.index+body[0].length).trim()
    if (!comment) throw new Error('Add comment text to note '+(index+1)+'.')
    return {quote:value.slice(0,body.index).replace(/^Quote:[ \t]*/i,'').trim(),comment}
  })
}

const normalizeQuote=value=>value.trim().replace(/\s+/g,' ')
const contextWidth=64

export function indexReviewText(body) {
  const nodes=document.createTreeWalker(body,NodeFilter.SHOW_TEXT)
  const source=[], visible=[], headings=[]
  let start=0
  for (let node=nodes.nextNode();node;node=nodes.nextNode()) {
    const heading=node.parentElement?.closest('h1,h2,h3,h4,h5,h6')
    if (heading && headings.at(-1)?.element!==heading) headings.push({start,element:heading})
    source.push(node.data)
    visible.push(node.parentElement?.closest('.workspace-diagram')?'\0'.repeat(node.length):node.data)
    start+=node.length
  }
  const raw=source.join(''), searchable=visible.join('')
  const text=[], offsets=[]
  for (let offset=0;offset<searchable.length;offset++) {
    const character=searchable[offset]
    if (/\s/.test(character)) {
      if (!text.length || text.at(-1)===' ') continue
      text.push(' ')
    } else text.push(character)
    offsets.push(offset)
  }
  return {raw,text:text.join(''),offsets,headings}
}

export function matchReviewPassages(index,quote,limit=Infinity) {
  const phrase=normalizeQuote(quote)
  const matches=[]
  if (!phrase) return matches
  for (let at=index.text.indexOf(phrase);at!==-1;at=index.text.indexOf(phrase,at+1)) {
    const end=at+phrase.length
    const start=index.offsets[at]
    const heading=index.headings.findLast(item=>item.start<=start)?.element.textContent
    const before=index.text.slice(Math.max(0,at-contextWidth),at).split('\0').at(-1)
    const after=index.text.slice(end,end+contextWidth).split('\0')[0]
    matches.push({
      start,heading,text:index.raw.slice(start,index.offsets[end-1]+1),
      before,after,beforeTruncated:at>contextWidth && before.length===contextWidth,
      afterTruncated:end+contextWidth<index.text.length && after.length===contextWidth,
    })
    if (matches.length===limit) break
  }
  return matches
}

export function resolveReviewPassage(index,anchor,sameVersion) {
  const review=anchor.review
  const matches=matchReviewPassages(index,anchor.text)
  if (sameVersion) {
    const match=matches.find(item=>item.start===anchor.start)
    if (match) return match
  }
  if (matches.length===1 && !review.multiple) return matches[0]
  const score=match=>Number(Boolean(review.before && match.before.endsWith(review.before)))
    +Number(Boolean(review.after && match.after.startsWith(review.after)))
  const ranked=matches.map(match=>({match,score:score(match)})).sort((a,b)=>b.score-a.score)
  return ranked[0]?.score>0 && ranked[0].score!==ranked[1]?.score ? ranked[0].match : null
}
