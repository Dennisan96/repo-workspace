export function mountCitationUpkeepSettings(picker,call) {
  const details=picker.querySelector('#repository-citation-upkeep')
  const mode=/** @type {HTMLSelectElement} */ (details.querySelector('select'))
  const status=details.querySelector('#citation-upkeep-status')
  const retry=details.querySelector('#retry-citation-upkeep')
  let request=0, saving

  function reset() {
    request++
    mode.value=''
    mode.disabled=true
    status.textContent=''
    retry.hidden=true
  }

  async function read() {
    reset()
    const current=request
    const visible=()=>current===request && picker.open && details.open
    status.textContent='Loading setting…'
    if (saving) await saving.catch(()=>{})
    if (!visible()) return
    try {
      const result=await call('read_citation_upkeep')
      if (!visible()) return
      mode.value=result.mode
      mode.disabled=false
      status.textContent=''
    } catch (error) {
      if (!visible()) return
      status.textContent='Could not load citation upkeep. '+(error.message || String(error))
      retry.hidden=false
    }
  }

  mode.onchange=async()=>{
    if (mode.disabled || !picker.open || !details.open) return
    const current=request
    mode.disabled=true
    status.textContent='Saving…'
    saving=call('set_citation_upkeep',{mode:mode.value})
    try {
      const result=await saving
      if (current!==request || !picker.open || !details.open) return
      mode.value=result.mode
      mode.disabled=false
      status.textContent='Saved for this workspace.'
    } catch (error) {
      if (current!==request || !picker.open || !details.open) return
      mode.value=''
      status.textContent='Could not save citation upkeep. '+(error.message || String(error))
      retry.hidden=false
    } finally {
      saving=null
    }
  }
  details.ontoggle=()=>{ if (details.open && picker.open) void read(); else reset() }
  retry.onclick=read
  picker.addEventListener('close',()=>{details.open=false; reset()})
}
