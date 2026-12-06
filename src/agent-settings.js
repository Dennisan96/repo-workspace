import { labelForHarness } from './harness-catalog.js'

const catalogs=new Map()
const catalogLifetime=60_000
const defaultLabel='Use native setting'

function discover(key,query,force) {
  const now=Date.now()
  for (const [scope,entry] of catalogs) if (entry.expires<now) catalogs.delete(scope)
  const cached=catalogs.get(key)
  if (!force && cached) return cached.result
  const result=query()
  const entry={result,expires:now+catalogLifetime}
  catalogs.set(key,entry)
  return result.catch(error=>{
    if (catalogs.get(key)===entry) catalogs.delete(key)
    throw error
  })
}

function chosenOption(options,value) {
  return options?.find(option=>option.value===value)
}

export function mountAgentSettings(root,record,call,syncChannel,preferencesChanged) {
  const $=id=>root.querySelector('#'+id)
  const trigger=$('agent-settings-trigger'), panel=$('agent-settings')
  const title=$('agent-settings-label'), status=$('agent-settings-status'), retry=$('retry-agent-settings')
  const compactTitle=$('agent-settings-provider')
  const fields=[
    {key:'model',options:'modelOptions',select:$('model-choice'),effective:$('effective-model')},
    {key:'permissionMode',options:'permissionOptions',select:$('permission-mode'),effective:$('effective-permission')},
  ]
  let view={}, scope, discovery
  let preferences={}, readError='', writeError='', readRequest=0, disposed=false
  let writes=Promise.resolve()

  async function readPreferences() {
    if (!scope || disposed) return {}
    const request=++readRequest
    const requestedScope=scope, binding=view.binding, harness=record.harness
    await writes
    if (writeError) throw new Error(writeError)
    const result=await call('read_agent_settings',{binding,harness})
    if (request===readRequest && !disposed) {
      const changed=fields.some(({key})=>preferences[key]!==result[key])
      preferences=result
      readError=''
      paint()
      if (changed) preferencesChanged()
    }
    if (requestedScope!==scope || disposed) {
      throw new Error('The agent or workspace changed. Review your settings before sending.')
    }
    return result
  }

  function refreshPreferences() {
    const requestedScope=scope
    const request=readRequest+1
    void readPreferences().catch(error=>{
      if (disposed || request!==readRequest || requestedScope!==scope || error.staleFolder) return
      readError=error.message || String(error)
      paint()
    })
  }

  function updatedElsewhere(event) {
    if (event.data?.type==='agent-settings' && event.data.sessionId===record.id && event.data.scope===scope) {
      refreshPreferences()
    }
  }
  syncChannel?.addEventListener('message',updatedElsewhere)

  function close(restoreFocus=false) {
    if (panel.hidden) return
    panel.hidden=true
    trigger.setAttribute('aria-expanded','false')
    document.removeEventListener('pointerdown',outside,true)
    document.removeEventListener('focusin',outside,true)
    if (restoreFocus) trigger.focus()
  }

  function outside({target}) {
    if (!panel.contains(target) && !trigger.contains(target)) close()
  }

  function open() {
    if (!panel.hidden || trigger.disabled) return
    panel.hidden=false
    trigger.setAttribute('aria-expanded','true')
    document.addEventListener('pointerdown',outside,true)
    document.addEventListener('focusin',outside,true)
    panel.focus()
    paint()
    load()
    refreshPreferences()
  }

  trigger.onclick=()=>panel.hidden ? open() : close(true)
  function escape(event) {
    if (panel.hidden || event.key!=='Escape' || event.defaultPrevented) return
    event.stopPropagation()
    close(true)
  }
  panel.addEventListener('keydown',escape)
  trigger.addEventListener('keydown',escape)

  async function load(force=false) {
    if (!scope || !view.enabled || discovery?.loading) return
    const job={loading:true,catalog:discovery?.catalog}
    discovery=job
    const harness=record.harness
    paint()
    try {
      job.catalog=await discover(scope,()=>call('list_harness_settings',{harness}),force)
    } catch (error) {
      job.catalog=undefined
      job.error=error.message || String(error)
    } finally {
      job.loading=false
      if (discovery===job) paint()
    }
  }

  retry.onclick=()=>{
    writeError=''
    refreshPreferences()
    void load(true)
  }

  function preferencesError(preferences) {
    const invalid=fields.some(({key,options})=>preferences[key] &&
      Array.isArray(discovery?.catalog?.[options]) && !chosenOption(discovery.catalog[options],preferences[key]))
    return invalid ? 'A selected option is unavailable. Choose Use native setting or select an available option.' : ''
  }

  for (const {key,select} of fields) select.onchange=()=>{
    const savedScope=scope, binding=view.binding, harness=record.harness
    if (!binding || !savedScope) return
    const value=select.value || null
    readRequest++
    writeError=''
    preferences={...preferences,[key]:value}
    preferencesChanged()
    writes=writes.then(async()=>{
      try {
        await call('set_agent_setting',{binding,harness,field:key,value})
        syncChannel?.postMessage({type:'agent-settings',sessionId:record.id,scope:savedScope})
      } catch (error) {
        if (!disposed && scope===savedScope) {
          writeError='Could not save your agent settings. '+(error.message || String(error))
          paint()
        }
      }
    })
    paint()
  }

  function paint() {
    const effective=view.effective || {}
    const catalog=discovery?.catalog || {}
    const agent=labelForHarness(record.harness)
    const effectiveModel=effective.model && (catalog.modelOptions?.find(option=>option.value===effective.model ||
      option.resolvedModel===effective.model)?.label || effective.model)
    title.textContent=effectiveModel || agent
    compactTitle.textContent=agent
    trigger.title=effective.model ? agent+' · '+effective.model : 'Agent settings'
    trigger.setAttribute('aria-label','Agent settings, '+agent+(effectiveModel ? ', '+effectiveModel : ''))
    if (panel.hidden) return

    for (const field of fields) {
      const {key,options,select,effective:label}=field
      const choices=catalog[options] || []
      const value=preferences[key] || ''
      const missing=value && !chosenOption(choices,value)
      const renderKey=JSON.stringify([choices,missing])
      if (field.rendered!==renderKey) {
        const seen=new Set()
        const list=choices.filter(option=>!seen.has(option.value) && seen.add(option.value))
        select.replaceChildren(new Option(defaultLabel,''),...list.map(option=>new Option(option.label,option.value)))
        if (missing) {
          const option=new Option(value,value)
          option.disabled=true
          select.add(option)
        }
        field.rendered=renderKey
      }
      select.value=value
      select.disabled=!view.enabled || (!choices.length && !value)
      const current=key==='model' ? effective.model :
        chosenOption(catalog.permissionOptions || effective.permissionOptions,effective.permissionMode)?.label || effective.permissionMode
      label.hidden=!current
      label.textContent=current ? 'Effective · '+current : ''
    }

    const missing=fields.filter(({options})=>!Array.isArray(catalog[options]))
    const unavailable=missing.length===2 ? 'Native options are unavailable.' : missing.length===1 ?
      (missing[0].key==='model' ? 'Model choices are unavailable.' : 'Permission choices are unavailable.') : ''
    const message=writeError || readError || preferencesError(preferences) || (view.enabled ?
      (discovery?.loading ? 'Loading native options…' : discovery?.error || unavailable) :
      !scope && view.canChooseAgent ? 'Select a workspace to load options.' : '')
    if (status.textContent!==message) status.textContent=message
    status.hidden=!message
    retry.hidden=!view.enabled || (!writeError && !readError && (Boolean(discovery?.loading) || !missing.length))
  }

  return {
    open,
    close,
    get preferences(){return preferences},
    dispose() {
      disposed=true
      close()
      syncChannel?.removeEventListener('message',updatedElsewhere)
    },
    async read() {
      const settings=await readPreferences()
      return {settings,error:preferencesError(settings)}
    },
    render(next) {
      const previous=view
      view=next
      const key=next.binding && JSON.stringify([next.binding.folder,next.binding.identity,record.harness])
      const changed=key!==scope
      if (changed) {
        readRequest++
        scope=key
        discovery=undefined
        preferences={}
        writeError=readError=''
        refreshPreferences()
      }
      if (!panel.hidden && (changed || next.enabled && !previous.enabled)) void load()
      paint()
    },
  }
}
