import { animateIn } from './motion.js'
import { findHarness } from './harness-catalog.js'

const skillWord=/^[\p{L}\p{M}\p{N}_:/-]*/u
const mentionBoundary=/[\s([{“‘"']/
const skillMarker=skill=>skill.marker+skill.name

export function remapDraftSkills(skills,before,after,caret=after.length) {
  if (!skills.length || before===after) return skills
  let start=0
  while (start<Math.min(before.length,after.length,caret) && before[start]===after[start]) start++
  let suffix=0
  while (suffix<Math.min(before.length-start,after.length-start) &&
    before[before.length-1-suffix]===after[after.length-1-suffix]) suffix++
  const delta=after.length-before.length
  return skills.flatMap(skill=>{
    const end=skill.start+skillMarker(skill).length
    if (end<=start) return [skill]
    if (skill.start>=before.length-suffix) return [{...skill,start:skill.start+delta}]
    return []
  }).filter(skill=>{
    const end=skill.start+skillMarker(skill).length
    const atBoundary=skill.marker==='/' ? !after.slice(0,skill.start).trim()
      : skill.start===0 || mentionBoundary.test(after[skill.start-1])
    return atBoundary && after.slice(skill.start,end)===skillMarker(skill) && !skillWord.exec(after.slice(end))[0]
  })
}

function queryAtCursor(prompt,codex) {
  const {value,selectionStart:cursor,selectionEnd}=prompt
  if (cursor!==selectionEnd) return
  if (!codex) {
    if (/^\/[^\s]*$/.test(value)) return {start:0,end:value.length,query:value.slice(1),marker:'/'}
    return
  }
  const before=value.slice(0,cursor)
  const dollar=before.lastIndexOf('$')
  if (dollar>=0 && (dollar===0 || mentionBoundary.test(value[dollar-1]))) {
    const query=before.slice(dollar+1)
    if (skillWord.exec(query)[0]===query && !/^\d/.test(query)) {
      return {start:dollar,end:cursor+skillWord.exec(value.slice(cursor))[0].length,query,marker:'$'}
    }
  }
  const slash=/^\/([^\s]*)/.exec(value)
  if (!slash || !cursor) return
  if (slash[1]==='skills') {
    const filter=/^[ \t]+([^\s]*)/.exec(value.slice(slash[0].length))
    const start=filter ? slash[0].length+filter[0].length-filter[1].length : slash[0].length
    const end=start+(filter?.[1].length || 0)
    if (cursor<=end) return {start:0,end,query:value.slice(start,Math.max(start,cursor)),marker:'/'}
  } else if (cursor<=slash[0].length) {
    return {start:0,end:slash[0].length,query:before.slice(1),marker:'/'}
  }
}

export function mountCommandPicker(prompt,menu,record,call,reportSelection) {
  let discovery,commands=[],dismissed=false,composing=false,disposed=false
  const scope=()=>[record.folder,record.harness]
  function requestCommands() {
    const [folder,harness]=scope()
    const request={folder,harness,state:'loading',commands:[],error:''}
    discovery=request
    function complete(state) {
      request.state=state
      const [folder,harness]=scope()
      if (!disposed && discovery===request && request.folder===folder && request.harness===harness) refresh()
    }
    call('list_harness_commands',{harness}).then(list=>{
      request.commands=list
      complete('ready')
    }).catch(error=>{
      request.error=String(error?.message || error)
      complete('failed')
    })
  }
  function status(message) {
    const detail=document.createElement('div')
    detail.className='command-menu-status'
    detail.setAttribute('role','status')
    detail.textContent=message
    menu.append(detail)
  }
  function button(label,action) {
    const pick=document.createElement('button')
    pick.type='button'
    pick.textContent=label
    pick.onclick=action
    menu.append(pick)
    return pick
  }
  function select(range,command,codex) {
    const suffix=prompt.value.slice(range.end)
    const space=/^[ \t]/.test(suffix)
    const trailing=/^[\s),.!?;:\]}]/.test(suffix) ? '' : ' '
    const inserted=range.marker+command.name+trailing
    dismissed=true
    menu.hidden=true
    prompt.setRangeText(inserted,range.start,range.end,'end')
    if (space) {
      const caret=prompt.selectionEnd+1
      prompt.setSelectionRange(caret,caret)
    }
    reportSelection(codex ? {
      start:range.start,marker:range.marker,name:command.name,path:command.path,folder:record.folder,
    } : undefined)
    prompt.focus()
  }
  function refresh() {
    if (disposed || menu.contains(document.activeElement)) return
    const codex=record.harness==='codex'
    const range=!dismissed && !composing && document.activeElement===prompt && queryAtCursor(prompt,codex)
    menu.replaceChildren()
    if (range) {
      const [folder,harness]=scope()
      if (folder && findHarness(harness)?.canDiscoverCommands && (codex || !commands.length)) {
        if (discovery?.folder!==folder || discovery?.harness!==harness) requestCommands()
      }
      const available=!codex && commands.length ? commands
        : discovery?.state==='ready' ? discovery.commands : []
      const query=range.query.toLowerCase()
      const matching=available.filter(command=>codex ? command.name.toLowerCase().startsWith(query) : command.name.startsWith(range.query))
      const matches=codex ? matching : matching.slice(0,12)
      for (const command of matches) {
        const pick=button(range.marker+command.name,()=>select(range,command,codex))
        if (!codex) continue
        const ambiguous=available.some(other=>other.name===command.name && other.path!==command.path)
        if (ambiguous || command.description) {
          const detail=document.createElement('span')
          detail.className='skill-detail'
          detail.textContent=ambiguous ? command.path.replace(folder+'/','') : command.description
          pick.append(detail)
        }
      }
      if (codex && !matches.length) {
        if (!folder) status('Choose a workspace folder to find Codex skills.')
        else if (discovery?.state==='loading') status('Finding Codex skills…')
        else if (discovery?.state==='failed') {
          status('Could not load Codex skills. '+discovery.error)
          button('Retry skill discovery',()=>{
            prompt.focus()
            requestCommands()
            refresh()
          })
        } else status(available.length ? 'No matching Codex skills.' : 'No enabled Codex skills in this folder.')
      }
    }
    const opening=menu.hidden && menu.childElementCount>0
    menu.hidden=!menu.childElementCount
    if (opening) animateIn(menu,'menu')
  }
  function dismiss() {
    dismissed=true
    menu.hidden=true
  }
  const closeOnBlur=event=>{
    if (event.relatedTarget!==prompt && !menu.contains(event.relatedTarget)) menu.hidden=true
  }
  prompt.addEventListener('blur',closeOnBlur)
  menu.addEventListener('focusout',closeOnBlur)
  prompt.addEventListener('input',()=>{
    dismissed=false
    if (record.harness!=='codex' && discovery?.state==='failed' && !prompt.value.startsWith('/')) discovery=null
    refresh()
  })
  prompt.addEventListener('focus',refresh)
  prompt.addEventListener('selectionchange',()=>{if (record.harness==='codex') refresh()})
  prompt.addEventListener('compositionstart',()=>{composing=true;menu.hidden=true})
  prompt.addEventListener('compositionend',()=>{composing=false;refresh()})
  prompt.addEventListener('keydown',event=>{
    if (event.defaultPrevented || event.isComposing) return
    if (event.key==='Escape' && !menu.hidden) {
      dismiss()
      event.preventDefault()
    }
    if (event.key==='ArrowDown' || event.key==='ArrowUp') {
      // A caret move can precede the browser's queued selectionchange event.
      refresh()
      const options=menu.querySelectorAll('button')
      const target=event.key==='ArrowDown' ? options[0] : options[options.length-1]
      if (target) {
        event.preventDefault()
        target.focus()
      }
    }
  })
  menu.onkeydown=event=>{
    if (event.key==='Escape') {
      dismiss()
      prompt.focus()
    }
    if (event.key==='ArrowDown' || event.key==='ArrowUp') {
      event.preventDefault()
      const buttons=Array.from(menu.querySelectorAll('button'))
      const next=buttons.indexOf(document.activeElement)+(event.key==='ArrowDown' ? 1 : -1)
      const target=buttons[next] || prompt
      target.focus()
    }
  }
  // Keep the caret stable while applying a pointer selection.
  menu.onmousedown=event=>event.preventDefault()

  return {
    refresh,
    openSkillShortcut(selections) {
      if (record.harness!=='codex' || prompt.value.trimEnd()!=='/skills') return false
      if (selections.some(skill=>skill.name==='skills' && skill.folder===record.folder && skill.start===0)) return false
      dismissed=false
      prompt.focus()
      prompt.setSelectionRange('/skills'.length,'/skills'.length)
      refresh()
      menu.querySelector('button')?.focus()
      return true
    },
    get commands(){return commands.length ? commands : discovery?.commands || []},
    submitted(){
      dismiss()
      if (record.harness==='codex') discovery=null
    },
    setCommands(next){
      if (record.harness==='codex' || JSON.stringify(commands)===JSON.stringify(next)) return
      commands=next
      refresh()
    },
    reset(){
      discovery=null
      commands=[]
      dismissed=false
      if (menu.contains(document.activeElement)) prompt.focus()
      refresh()
    },
    dispose(){disposed=true},
  }
}
