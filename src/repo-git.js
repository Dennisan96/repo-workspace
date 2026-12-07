import { scrollIntoViewSmooth, showButtonFeedback } from './motion.js'

const quote = value=>"'"+value.replaceAll("'","'\\''")+"'"

export function mountRepoGit(root,{call,folder,getSaveState}) {
  const $=id=>root.querySelector('#'+id)
  const indicator=$('repository-git-status'), label=$('repository-git-label')
  const review=$('repository-review'), diff=$('repository-diff')
  const diskButton=$('repository-diff-disk'), headButton=$('repository-diff-head')
  const feedback=$('repository-diff-status'), lines=$('repository-diff-lines')
  const handoff=$('repository-handoff')
  const dialog=/** @type {HTMLDialogElement} */ (diff.closest('dialog'))
  const body=/** @type {HTMLElement} */ (diff.closest('.repository-dialog-content'))
  let scope, generation=0, git=null, nextPoll=0, refreshing=false
  let compareRequest=0, base='working_tree'

  function setContext(available) {
    const next=available ? folder() : null
    if (next===scope) return
    scope=next
    generation++
    git=null
    refreshing=false
    nextPoll=0
    resetDiff()
    draw()
    poll()
  }
  function draw() {
    indicator.hidden=!git
    headButton.hidden=!git
    if (git) {
      const branch=git.branch ?? 'Detached HEAD'+(git.head ? ' at '+git.head.slice(0,8) : '')
      const tree=git.dirty ? 'Dirty' : 'Clean'
      const text=branch+' · '+tree
      if (label.textContent!==text) label.textContent=text
      indicator.title=text+' working tree. Refresh Git status.'
      indicator.setAttribute('aria-label',indicator.title)
      indicator.toggleAttribute('data-dirty',git.dirty)
    }
    const {state, path}=getSaveState()
    handoff.hidden=!git || !path || !state?.saved || !!state?.conflict
    if (!handoff.hidden) {
      const cwd=quote(scope)
      const file=quote(path)
      const command='git --literal-pathspecs '
      const check=git.head ? command+'diff HEAD -- '+file : command+'status --short -- '+file
      $('repository-commit-command').textContent=[
        '(', '  cd -- '+cwd+' &&', '  '+check+' &&', '  '+command+'add -- '+file+' &&',
        '  '+command+'commit --only -m '+quote('Update '+path)+' -- '+file, ')',
      ].join('\n')
      $('repository-pr-command').textContent='cd -- '+cwd+' && gh pr create --web'
    }
  }
  async function refresh() {
    if (!scope || refreshing || !root.isConnected) return
    const request=generation
    refreshing=true
    nextPoll=Date.now()+12_000
    try {
      const result=await call('repo_git_status')
      if (generation===request) git=result
    } catch {
      if (generation===request) git=null
    } finally {
      if (generation===request) {
        refreshing=false
        draw()
      }
    }
  }
  function poll() {
    if (Date.now()>=nextPoll && !document.hidden) void refresh()
  }
  indicator.onclick=()=>void refresh()
  const focus=()=>{if(root.isConnected) void refresh()}
  window.addEventListener('focus',focus)

  function resetDiff() {
    compareRequest++
    diff.hidden=true
    diff.setAttribute('aria-busy','false')
    feedback.textContent=''
    lines.replaceChildren()
    review.setAttribute('aria-expanded','false')
  }
  function textLine(marker,values) {
    return values.map(value=>marker+' '+value.replace(/\r?\n$/,'')).join('\n')
  }
  async function compare(nextBase) {
    const {state,path}=getSaveState()
    if (!state || !path) {
      feedback.textContent='Enter a Markdown path to compare.'
      return
    }
    base=nextBase
    const request=++compareRequest
    diskButton.setAttribute('aria-pressed',String(base==='working_tree'))
    headButton.setAttribute('aria-pressed',String(base==='head'))
    lines.replaceChildren()
    feedback.textContent='Loading comparison…'
    diff.setAttribute('aria-busy','true')
    try {
      const result=await call('compare_repo_document',{path,version:state.version,docId:state.docId,base})
      if (request!==compareRequest || !dialog.open) return
      const destination='workspace version '+state.version
      const label=base==='head' ? 'HEAD' : 'Working tree'
      const before=result.baseline==='no_head' ? 'No HEAD commit yet.'
        : result.baseline==='missing' ? 'This path is absent from '+(base==='head'?'HEAD.':'the working tree.') : ''
      const source=result.revision ? label+' ('+result.revision.slice(0,8)+')' : label
      feedback.textContent=[before,result.changes.length ? source+' → '+destination : 'No differences from '+source+'.',
        result.truncated ? 'Showing the first 200 changed sections.' : ''].filter(Boolean).join(' ')
      for (const change of result.changes) {
        const hunk=document.createElement('section'), heading=document.createElement('h4')
        heading.textContent=label+' line '+change.beforeLine+' · Workspace line '+change.afterLine
        hunk.append(heading)
        for (const [kind,marker,content] of [['removed','−',change.removed],['added','+',change.added]]) {
          if (!content.length) continue
          const source=document.createElement('pre')
          source.className=kind
          source.textContent=textLine(marker,content)
          hunk.append(source)
        }
        lines.append(hunk)
      }
    } catch(error) {
      if(request===compareRequest && dialog.open) feedback.textContent=error.message || String(error)
    } finally {
      if (request===compareRequest && dialog.open) {
        diff.setAttribute('aria-busy','false')
        scrollIntoViewSmooth(body,diff)
      }
    }
  }
  review.onclick=()=>{
    if (!diff.hidden) {resetDiff();return}
    diff.hidden=false
    review.setAttribute('aria-expanded','true')
    void compare('working_tree')
  }
  diskButton.onclick=()=>void compare('working_tree')
  headButton.onclick=()=>void compare('head')

  async function copy(button,id) {
    const request=compareRequest
    const status=$('repository-handoff-status')
    status.textContent=''
    try {
      await navigator.clipboard.writeText($(id).textContent)
      if (request!==compareRequest || !dialog.open) return
      status.textContent='Copied to clipboard.'
      showButtonFeedback(button,'Copied')
    } catch {
      if (request===compareRequest && dialog.open) status.textContent='Select the command text to copy it.'
    }
  }
  $('repository-copy-commit').onclick=event=>void copy(event.currentTarget,'repository-commit-command')
  $('repository-copy-pr').onclick=event=>void copy(event.currentTarget,'repository-pr-command')
  return {setContext,poll,refresh,resetDiff,draw,dispose:()=>window.removeEventListener('focus',focus)}
}
