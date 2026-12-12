import { setPopoverOpen } from './motion.js'
import { findHarness, harnesses, labelForHarness } from './harness-catalog.js'
import { graphIcon } from './icons.js'

const fields=['model','effort','permissionMode']
const catalogs=new Map()
const catalogLifetime=300_000
const effortNames={low:'Low',medium:'Medium',high:'High',max:'Max',xhigh:'Extra High',minimal:'Minimal',none:'None'}
export const effortLabel=value=>effortNames[value] || value
export const modelValue=value=>value && !/^(auto|default)$/i.test(value.trim()) ? value.trim() || null : null
const optionFor=(choices,value)=>value && choices?.find(option=>option.value===value || option.resolvedModel===value)
export const providerIcon=harness=>graphIcon(['codex','claude'].includes(harness) ? harness : 'cpu')
const folderKey=binding=>JSON.stringify(binding ? [binding.folder,binding.identity] : null)
export const modelOptions=(agent,catalog)=> (catalog?.modelOptions ?? agent?.fallbackModels ?? []).filter(option=>modelValue(option.value))
export const defaultModel=(agent,catalog)=>agent?.id==='codex' ? modelValue(catalog?.defaultModel) : catalog?.defaultModel ||
  catalog?.modelOptions?.find(option=>option.isDefault)?.value || (!catalog?.modelOptions && agent?.fallbackModels?.[0]?.value) || null
export const modelOption=(agent,catalog,value)=>optionFor(catalog?.modelOptions,value) || optionFor(agent?.fallbackModels,value)
const cleanModel=value=>value?.split('/').at(-1) || 'Default'
export const modelLabel=(agent,catalog,value)=>modelOption(agent,catalog,value)?.label || cleanModel(value)

export const nativeModelLabel=(agent,catalog)=>catalog?.defaultModelLabel ||
  (modelValue(catalog?.defaultModel) && modelLabel(agent,catalog,catalog.defaultModel))
export const defaultEffort=(agent,catalog,model)=>agent?.id==='codex' ?
  (model?.supportedEffortLevels?.includes(catalog?.defaultEffort) ? catalog.defaultEffort : null) : model?.defaultEffort

export async function discoverAgentSettings(call,harness,binding=null,force=false) {
  const now=Date.now()
  for (const [key,entry] of catalogs) if (entry.expires<now) catalogs.delete(key)
  const key=JSON.stringify([harness,folderKey(binding)])
  const cached=catalogs.get(key)
  if (!force && cached) return cached.result
  const result=call('list_harness_settings',{harness,binding,force})
  const entry={result,expires:now+catalogLifetime}
  catalogs.set(key,entry)
  try {
    return await result
  } catch (error) {
    if (catalogs.get(key)===entry) catalogs.delete(key)
    throw error
  }
}

function optionButton(value,label,description,selected) {
  const button=document.createElement('button')
  button.type='button'
  button.dataset.value=value ?? ''
  button.setAttribute('role','option')
  button.setAttribute('aria-selected',String(selected))
  const copy=document.createElement('span')
  const name=document.createElement('strong')
  name.textContent=label
  copy.append(name)
  if (description) {
    const detail=document.createElement('small')
    detail.textContent=description
    copy.append(detail)
  }
  button.append(copy)
  if (selected) button.append(graphIcon('check'))
  return button
}

export function mountAgentSettings(root,record,call,syncChannel,preferencesChanged,{getDefaults,trackPreference,chooseHarness,seedDefaults}) {
  const $=id=>root.querySelector('#'+id)
  const trigger=$('agent-settings-trigger'), panel=$('agent-settings')
  const effortTrigger=$('effort-picker-trigger'), effortPanel=$('effort-picker')
  const modelList=$('model-choice'), provider=$('agent-settings-provider')
  const tabs=$('agent-harnesses'), permission=$('permission-mode'), search=$('agent-model-search')
  const status=$('agent-settings-status'), retry=$('retry-agent-settings')
  const scopes=new Map(), epochs=new Map(), choicesToSeed=new Set(seedDefaults ? [record.harness] : [])
  let view={}, scope, opened, disposed=false
  let writes=Promise.resolve()
  let iconHarness, renderedTabs, renderedModels, renderedPermissions, renderedEfforts

  const writeEpoch=(state,field)=>epochs.get(JSON.stringify([state.harness,field])) || 0
  const active=state=>!disposed && scope===state
  const changed=state=>{if (active(state)) {paint();preferencesChanged()}}
  const selected=()=>scope?.selected || {}

  function write(state,field,value) {
    const key=JSON.stringify([state.harness,field])
    const epoch=writeEpoch(state,field)+1
    epochs.set(key,epoch)
    state.selected[field]=value
    state.failed.delete(field)
    const finish=field==='permissionMode' ? null : trackPreference(
      (field==='model' ? 'lastModel:' : 'lastEffort:')+state.harness,value)
    writes=writes.then(async()=>{
      try {
        await call('set_agent_setting',{binding:state.binding,harness:state.harness,field,value})
        finish?.(true)
        syncChannel?.postMessage({type:'agent-settings',sessionId:record.id,scope:state.key})
      } catch (error) {
        finish?.(false)
        if (epoch===writeEpoch(state,field)) state.failed.set(field,error.message || String(error))
      }
      if (active(state)) paint()
    })
    changed(state)
  }

  async function readPreferences(state) {
    const request=++state.readRequest
    const before=Object.fromEntries(fields.map(field=>[field,writeEpoch(state,field)]))
    await writes
    const result=await call('read_agent_settings',{binding:state.binding,harness:state.harness,includeCleared:true})
    if (disposed || request!==state.readRequest) return
    state.readError=''
    const defaults=state.defaults
    state.defaults=null
    let updated=false
    for (const field of fields) {
      if (before[field]!==writeEpoch(state,field) || state.failed.has(field)) continue
      const value=field==='model' ? modelValue(result[field]) : result[field] || null
      if (defaults?.[field] && !Object.hasOwn(result,field)) {
        write(state,field,defaults[field])
      } else {
        updated ||= state.selected[field]!==value
        state.selected[field]=value
      }
    }
    if (updated) changed(state)
    else if (active(state)) paint()
  }

  function refresh(state) {
    const request=state.readRequest+1
    state.loadingPreferences=readPreferences(state).catch(error=>{
      if (!disposed && request===state.readRequest && !error.staleFolder) {
        state.readError=error.message || String(error)
        if (active(state)) paint()
      }
    })
    return state.loadingPreferences
  }

  async function load(state,force=false) {
    if (state.loading) return
    state.loading=discoverAgentSettings(call,state.harness,state.binding,force)
    state.discoveryError=''
    if (active(state)) paint()
    try {
      state.catalog=await state.loading
      if (!Array.isArray(state.catalog?.modelOptions)) state.discoveryError='Live model options are unavailable.'
    } catch {
      state.discoveryError='Could not load live model options.'
    } finally {
      state.loading=null
      if (active(state)) paint()
    }
  }

  function updatedElsewhere(event) {
    if (event.data?.type==='agent-settings' && event.data.sessionId===record.id) {
      const state=scopes.get(event.data.scope)
      if (state) void refresh(state)
    }
  }
  syncChannel?.addEventListener('message',updatedElsewhere)

  function close(restoreFocus=false) {
    if (!opened) return
    const {panel,trigger}=opened
    opened=undefined
    setPopoverOpen(panel,trigger,false)
    document.removeEventListener('pointerdown',outside,true)
    document.removeEventListener('focusin',outside,true)
    if (restoreFocus) trigger.focus({preventScroll:true})
  }
  function outside({target}) {
    if (!opened.panel.contains(target) && !opened.trigger.contains(target)) close()
  }
  function open(menu=panel) {
    const anchor=menu===panel ? trigger : effortTrigger
    if (anchor.disabled || anchor.hidden || opened?.panel===menu) return
    close()
    if (menu===panel) search.value=''
    const bar=menu.closest('.composer-tools')
    const left=anchor.getBoundingClientRect().left-bar.getBoundingClientRect().left
    menu.style.setProperty('--agent-menu-offset',left+'px')
    opened={panel:menu,trigger:anchor}
    setPopoverOpen(menu,anchor,true)
    paint()
    document.addEventListener('pointerdown',outside,true)
    document.addEventListener('focusin',outside,true)
    menu.focus({preventScroll:true})
  }
  function navigate(event,list) {
    if (!opened || event.defaultPrevented) return
    if (event.key==='Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
    } else if (['ArrowUp','ArrowDown','Home','End'].includes(event.key) &&
      (event.target===opened.panel || event.target===opened.trigger || event.target===search || list.contains(event.target))) {
      const options=[...list.querySelectorAll('button:not(:disabled)')]
      if (!options.length) return
      event.preventDefault()
      const current=options.indexOf(document.activeElement)
      const next=event.key==='Home' ? 0 : event.key==='End' ? options.length-1 :
        current<0 ? (event.key==='ArrowDown' ? 0 : options.length-1) :
        (current+(event.key==='ArrowDown' ? 1 : -1)+options.length)%options.length
      options[next].focus()
    }
  }
  for (const [menu,anchor,list] of [[panel,trigger,modelList],[effortPanel,effortTrigger,effortPanel]]) {
    anchor.onclick=()=>opened?.panel===menu ? close(true) : open(menu)
    menu.onkeydown=event=>navigate(event,list)
    anchor.onkeydown=event=>{
      if (!opened && event.key==='ArrowDown') open(menu)
      navigate(event,list)
    }
  }

  function choose(field,value,closeMenu=true) {
    if (!scope || !view.enabled) return
    write(scope,field,value)
    if (closeMenu) close(true)
  }
  function chooseProvider(harness) {
    if (!view.canChooseAgent || record.harness===harness) return
    choicesToSeed.add(harness)
    search.value=''
    chooseHarness(harness)
  }
  tabs.onclick=event=>{
    const button=event.target.closest('button')
    if (button) chooseProvider(button.dataset.harness)
  }
  modelList.onclick=event=>{
    const option=event.target.closest('button')
    if (option) choose('model',option.dataset.value || null)
  }
  effortPanel.onclick=event=>{
    const option=event.target.closest('button')
    if (option) choose('effort',option.dataset.value || null)
  }
  permission.onchange=()=>choose('permissionMode',permission.value || null,false)
  search.oninput=paint
  retry.onclick=()=>{
    if (!scope) return
    if (scope.failed.size) retryWrites(scope)
    if (scope.readError) void refresh(scope)
    if (scope.discoveryError) void load(scope,true)
  }

  function retryWrites(state) {
    for (const field of state.failed.keys()) write(state,field,state.selected[field])
  }

  function activeModel() {
    const agent=findHarness(record.harness), catalog=scope?.catalog
    const value=selected().model || (record.harness!=='codex' && record.started && view.effective?.model) || defaultModel(agent,catalog)
    return modelOption(agent,catalog,value)
  }

  function paint() {
    const harness=record.harness, agent=findHarness(harness), catalog=scope?.catalog
    const effective=view.effective || {}
    const preferences=selected()
    const current=record.started && effective.model && modelLabel(agent,catalog,effective.model)
    const nativeLabel=nativeModelLabel(agent,catalog)
    const defaultLabel=harness==='codex' ? 'Codex default' : 'Default'
    const label=preferences.model ? modelLabel(agent,catalog,preferences.model) :
      (harness!=='codex' && current) || nativeLabel || defaultLabel
    $('agent-settings-label').textContent=label
    if (iconHarness!==harness) {
      iconHarness=harness
      provider.dataset.harness=harness
      provider.replaceChildren(providerIcon(harness))
    }
    const name=labelForHarness(harness)
    const selection=harness==='codex' && !preferences.model ? defaultLabel+(nativeLabel ? ' · '+nativeLabel : '') : name+' · '+label
    trigger.title=selection+(current ? '\nCurrent turn · '+current : '')
    trigger.setAttribute('aria-label','Agent settings, '+selection)
    trigger.disabled=!view.enabled && Boolean(agent)
    const model=activeModel()
    const levels=model?.supportedEffortLevels || []
    const effort=levels.includes(preferences.effort) ? preferences.effort : null
    const inheritedEffort=defaultEffort(agent,catalog,model)
    $('effort-picker-label').textContent=effortLabel(effort || inheritedEffort) || 'Default'
    effortTrigger.setAttribute('aria-label','Effort, '+$('effort-picker-label').textContent)
    effortTrigger.disabled=!view.enabled
    effortTrigger.hidden=!levels.length
    if (opened?.panel===effortPanel && !levels.length) close(true)
    if (opened?.panel===effortPanel) {
      const key=JSON.stringify([levels,effort,inheritedEffort,view.enabled])
      if (key!==renderedEfforts) {
        renderedEfforts=key
        effortPanel.replaceChildren(optionButton(null,'Default',effortLabel(inheritedEffort),!effort),
          ...levels.map(level=>optionButton(level,effortLabel(level),null,level===effort)))
        for (const option of effortPanel.children) option.disabled=!view.enabled
      }
    }
    if (opened?.panel!==panel) return
    const agents=agent ? harnesses() : [...harnesses(),{id:harness,label:name,available:false}]
    const tabsKey=JSON.stringify([harness,view.canChooseAgent,agents.map(agent=>[agent.id,agent.label,agent.available])])
    if (tabsKey!==renderedTabs) {
      const focus=tabs.contains(document.activeElement) && document.activeElement.closest('button')?.dataset.harness
      renderedTabs=tabsKey
      tabs.replaceChildren(...agents.map(agent=>{
        const tab=document.createElement('button')
        tab.type='button'
        tab.dataset.harness=agent.id
        tab.setAttribute('aria-pressed',String(agent.id===harness))
        tab.disabled=agent.id!==harness && !view.canChooseAgent
        tab.append(providerIcon(agent.id),agent.label)
        if (agent.available===false) {
          const unavailable=document.createElement('small')
          unavailable.textContent='Unavailable'
          tab.append(unavailable)
        }
        return tab
      }))
      if (focus) [...tabs.querySelectorAll('button')].find(tab=>tab.dataset.harness===focus)?.focus({preventScroll:true})
    }
    $('agent-harness-hint').hidden=!view.harnessLocked
    const options=modelOptions(agent,catalog)
    search.parentElement.hidden=options.length<=6
    const term=search.parentElement.hidden ? '' : search.value.trim().toLowerCase()
    const match=(...parts)=>parts.some(part=>part?.toLowerCase().includes(term))
    const rows=options.filter(option=>match(option.label,option.value,option.description))
    if (preferences.model && !options.some(option=>option.value===preferences.model) && match(label,preferences.model)) {
      rows.unshift({value:preferences.model,label,description:'Selected model'})
    }
    const showDefault=match(defaultLabel,nativeLabel)
    const modelKey=JSON.stringify([harness,rows,showDefault,nativeLabel,preferences.model,view.enabled])
    if (modelKey!==renderedModels) {
      const focus=modelList.contains(document.activeElement) ? document.activeElement.closest('button')?.dataset.value : undefined
      renderedModels=modelKey
      const buttons=rows.map(option=>optionButton(option.value,option.label,option.description,option.value===preferences.model))
      if (showDefault) buttons.unshift(optionButton(null,defaultLabel,nativeLabel,!preferences.model))
      for (const button of buttons) button.disabled=!view.enabled
      modelList.replaceChildren(...buttons)
      if (focus!==undefined) (buttons.find(button=>button.dataset.value===focus) || panel).focus({preventScroll:true})
    }
    $('agent-model-empty').hidden=showDefault || rows.length>0
    $('effective-model').hidden=!current
    $('effective-model').textContent=current ? 'Current turn · '+current : ''

    const permissions=catalog?.permissionOptions || effective.permissionOptions || []
    const missing=preferences.permissionMode && !optionFor(permissions,preferences.permissionMode)
    const permissionKey=JSON.stringify([permissions,missing && preferences.permissionMode])
    if (permissionKey!==renderedPermissions) {
      renderedPermissions=permissionKey
      permission.replaceChildren(new Option('Native default',''),...permissions.map(option=>new Option(option.label,option.value)))
      if (missing) permission.add(new Option(preferences.permissionMode,preferences.permissionMode))
    }
    permission.value=preferences.permissionMode || ''
    permission.disabled=!view.enabled || (!permissions.length && !missing)
    const mode=effective.permissionMode && (optionFor(permissions,effective.permissionMode)?.label || effective.permissionMode)
    $('effective-permission').textContent=mode ? 'Current turn · '+mode : ''
    $('effective-permission').hidden=!mode
    const failed=scope?.failed.values().next().value
    const message=failed ? 'Could not save agent settings. '+failed :
      scope?.readError || scope?.discoveryError || (scope?.loading && !catalog ? 'Loading live options…' : '')
    if (status.textContent!==message) status.textContent=message
    status.hidden=!message
    retry.hidden=!view.enabled || !(failed || scope?.readError || scope?.discoveryError)
  }

  function submissionSettings() {
    const result=Object.fromEntries(fields.filter(field=>selected()[field]).map(field=>[field,selected()[field]]))
    const model=activeModel()
    if (model ? !model.supportedEffortLevels?.includes(result.effort) : record.harness==='codex' && !result.model) delete result.effort
    return result
  }

  async function readSettings(state) {
    await state.loadingPreferences
    await writes
    retryWrites(state)
    await writes
    if (!active(state)) throw new Error('The agent or workspace changed. Review your settings before sending.')
    if (state.readError) await refresh(state)
    return {settings:submissionSettings(),error:state.failed.size || state.readError}
  }

  return {
    open,close,
    async models() {
      await scope?.loading?.catch(()=>{})
      return modelOptions(findHarness(record.harness),scope?.catalog)
    },
    selectModel:value=>choose('model',value),
    get preferences(){return submissionSettings()},
    async flush() {
      if (!scope) return
      const result=await readSettings(scope)
      if (result.error) throw new Error('Could not save agent settings. Open the model picker to retry.')
    },
    dispose() {
      disposed=true
      close()
      syncChannel?.removeEventListener('message',updatedElsewhere)
    },
    read:()=>readSettings(scope),
    render(next) {
      view=next
      const harness=record.harness, binding=next.binding || null
      const key=JSON.stringify([harness,folderKey(binding)])
      if ((next.enabled || scope) && key!==scope?.key) {
        const previous=scope
        scope=scopes.get(key)
        const defaults=getDefaults()
        const remembered=choicesToSeed.delete(harness) ? {model:defaults.models[harness],effort:defaults.efforts[harness]} : null
        if (!scope) {
          const inherited=scopes.get(JSON.stringify([harness,folderKey(null)]))
          scope={key,binding,harness,selected:{...remembered,...inherited?.selected},defaults:remembered,readRequest:0,failed:new Map()}
          scopes.set(key,scope)
        } else if (remembered) scope.defaults=remembered
        if (previous?.harness!==harness) search.value=''
        void refresh(scope)
        if (!scope.catalog) void load(scope)
      }
      paint()
    },
  }
}
