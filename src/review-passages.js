import {textNodes} from './dom.js'
import {hydrateDocumentDiagrams,renderDocumentMarkdown} from './markdown.js'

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

export function indexReviewText(body,retainNodes=true) {
  const source=[], visible=[], headings=[], nodes=[]
  let start=0, previousHeading, includesDiagram=false
  for (const node of textNodes(body)) {
    if (retainNodes && node.length) nodes.push({node,start})
    const heading=node.parentElement?.closest('h1,h2,h3,h4,h5,h6')
    if (heading && heading!==previousHeading) {
      headings.push({start,text:heading.textContent})
      previousHeading=heading
    }
    const inDiagram=Boolean(node.parentElement?.closest('.workspace-diagram'))
    includesDiagram ||= inDiagram
    source.push(node.data)
    visible.push(inDiagram?'\0'.repeat(node.length):node.data)
    start+=node.length
  }
  const raw=source.join(''), searchable=includesDiagram ? visible.join('') : raw
  const text=[], offsets=[]
  for (let offset=0;offset<searchable.length;offset++) {
    const character=searchable[offset]
    if (/\s/.test(character)) {
      if (!text.length || text.at(-1)===' ') continue
      text.push(' ')
    } else {
      // A diagram is a boundary. Its controls can add text in the live view.
      if (character==='\0' && text.at(-1)==='\0') continue
      text.push(character)
    }
    offsets.push(offset)
  }
  return {raw,searchable,text:text.join(''),offsets,headings,nodes,includesDiagram,matchesByQuote:new Map()}
}

export function indexReviewField(value,markdown,interactive=false) {
  const template=document.createElement('template')
  if (markdown) {
    template.innerHTML=renderDocumentMarkdown(value)
    hydrateDocumentDiagrams(template.content,{interactive})
  } else template.content.textContent=value
  return indexReviewText(template.content,false)
}

export function matchReviewPassages(index,quote,limit=Infinity) {
  const phrase=normalizeQuote(quote)
  const cached=index.matchesByQuote.get(phrase)
  if (cached) return limit===Infinity ? cached : cached.slice(0,limit)
  const matches=[]
  if (!phrase) return matches
  for (let at=index.text.indexOf(phrase);at!==-1;at=index.text.indexOf(phrase,at+1)) {
    const end=at+phrase.length
    const start=index.offsets[at]
    const heading=index.headings[entryAt(index.headings,start)]?.text
    const before=index.text.slice(Math.max(0,at-contextWidth),at).split('\0').at(-1)
    const after=index.text.slice(end,end+contextWidth).split('\0')[0]
    matches.push({
      position:at,start,heading,text:index.raw.slice(start,index.offsets[end-1]+1),
      before,after,beforeTruncated:at>contextWidth && before.length===contextWidth,
      afterTruncated:end+contextWidth<index.text.length && after.length===contextWidth,
    })
    if (matches.length===limit) return matches
  }
  index.matchesByQuote.set(phrase,matches)
  return matches
}

const beforeMatches=(match,before)=>Boolean(before && match.before.endsWith(before))
const afterMatches=(match,after)=>Boolean(after && match.after.startsWith(after))

export function captureReviewPassage(index,start,text,version,preview) {
  if (!text.trim() || index.searchable.slice(start,start+text.length)!==text) return null
  const matches=matchReviewPassages(index,text)
  const firstLetter=start+text.length-text.trimStart().length
  const selected=matches.find(match=>match.start===firstLetter)
  if (!selected) return null
  const {before,after}=selected
  const others=matches.filter(match=>match!==selected)
  return {version,position:selected.position,before,after,multiple:others.length>0,
    uniqueBefore:Boolean(before && !others.some(match=>beforeMatches(match,before))),
    uniqueAfter:Boolean(after && !others.some(match=>afterMatches(match,after))),
    uniquePair:Boolean(before && after && !others.some(match=>beforeMatches(match,before) && afterMatches(match,after))),
    ...(preview ? {preview} : {}),
  }
}

export function resolveReviewPassage(index,anchor,sameVersion) {
  const review=anchor.review
  if (sameVersion) {
    const {position}=review
    if (position===undefined) {
      const {start,text}=anchor
      if (index.searchable.slice(start,start+text.length)===text) return {start,text}
    } else {
      const phrase=normalizeQuote(anchor.text)
      if (phrase && index.text.startsWith(phrase,position)) {
        const offset=index.offsets[position]
        const start=offset-anchor.text.length+anchor.text.trimStart().length
        if (index.searchable.slice(start,start+anchor.text.length)===anchor.text) return {start,text:anchor.text}
        return {start:offset,text:index.raw.slice(offset,index.offsets[position+phrase.length-1]+1)}
      }
    }
  }
  const matches=matchReviewPassages(index,anchor.text)
  if (matches.length===1 && !review.multiple) return matches[0]
  // Evidence has to distinguish the original occurrence as well as the live one.
  // A shared neighbor may survive verbatim beside the wrong copy.
  const before=matches.filter(match=>beforeMatches(match,review.before))
  const after=matches.filter(match=>afterMatches(match,review.after))
  if (before.length && after.length) {
    const both=before.filter(match=>afterMatches(match,review.after))
    return review.uniquePair && both.length===1 ? both[0] : null
  }
  if (review.uniqueBefore && before.length===1) return before[0]
  if (review.uniqueAfter && after.length===1) return after[0]
  return null
}

export function reviewPassageRange(index,start,end) {
  const first=index.nodes[entryAt(index.nodes,start)], last=index.nodes[entryAt(index.nodes,end-1)]
  if (!first || !last || end<=start || end>last.start+last.node.length) return null
  const range=document.createRange()
  range.setStart(first.node,start-first.start)
  range.setEnd(last.node,end-last.start)
  return range
}

function entryAt(entries,offset) {
  let low=0, high=entries.length
  while (low<high) {
    const middle=(low+high)>>>1
    if (entries[middle].start<=offset) low=middle+1
    else high=middle
  }
  return low-1
}
