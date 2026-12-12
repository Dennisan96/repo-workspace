import { animateIn } from './motion.js'
import { paintIcons } from './icons.js'
import { defaultEffort, defaultModel, nativeModelLabel, discoverAgentSettings, effortLabel, modelLabel, modelOption, modelOptions, providerIcon } from './agent-settings.js'
import { resolveTheme, THEMES } from './themes.js'

const agentProtocols={codex:'App Server',claude:'Stream JSON'}

function themeCard(root, theme) {
  const button = root.createElement('button')
  button.type = 'button'
  button.className = 'theme-card'
  button.dataset.themeOption = theme.id
  button.setAttribute('role', 'radio')
  button.innerHTML = `
    <span class="theme-mini" aria-hidden="true">
      <span class="theme-mini-col theme-mini-side">
        <span class="theme-mini-brand"></span>
        <span class="theme-mini-line is-short"></span>
        <span class="theme-mini-line is-accent"></span>
        <span class="theme-mini-line"></span>
        <span class="theme-mini-line"></span>
      </span>
      <span class="theme-mini-col theme-mini-chat">
        <span class="theme-mini-line is-accent"></span>
        <span class="theme-mini-line"></span>
        <span class="theme-mini-line is-short"></span>
        <span class="theme-mini-composer"></span>
      </span>
      <span class="theme-mini-col theme-mini-doc">
        <span class="theme-mini-heading"></span>
        <span class="theme-mini-line"></span>
        <span class="theme-mini-line is-cite"></span>
        <span class="theme-mini-line"></span>
        <span class="theme-mini-line is-short"></span>
      </span>
    </span>
    <span class="theme-card-head"><span class="theme-card-name"></span><span class="theme-card-check" data-icon="check"></span></span>
    <span class="theme-card-sub"></span>
  `
  const preview = /** @type {HTMLElement} */ (button.querySelector('.theme-mini'))
  for (const [name, value] of Object.entries(theme.preview)) {
    preview.style.setProperty('--mini-' + (name === 'sideInk' ? 'side-ink' : name), value)
  }
  button.querySelector('.theme-card-name').textContent = theme.name
  button.querySelector('.theme-card-sub').textContent = theme.description
  paintIcons(button)
  return button
}

function mountRadioGroup(group, option, onSelect) {
  const options = Array.from(group.querySelectorAll('button[role="radio"]'))
  const disabled = () => group.getAttribute('aria-disabled') === 'true'
  function sync(value) {
    for (const button of options) {
      const checked = button.dataset[option] === value
      button.setAttribute('aria-checked', String(checked))
      button.tabIndex = checked ? 0 : -1
    }
  }
  for (const button of options) {
    button.onclick = () => {
      if (!disabled() && button.getAttribute('aria-checked') !== 'true') onSelect(button.dataset[option])
    }
  }
  group.addEventListener('keydown', event => {
    const index = options.indexOf(event.target)
    const offset = {ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1}[event.key]
    if (index < 0 || typeof offset !== 'number') return
    event.preventDefault()
    if (disabled()) return
    const next = options[(index + offset + options.length) % options.length]
    next.focus()
    next.click()
  })
  return {
    sync,
    setDisabled(disabled) {
      group.setAttribute('aria-disabled', String(disabled))
    },
  }
}

export function mountSettingsPage(root, {
  onThemeSelect, onDocFontSelect, onDensitySelect, onBusySubmitSelect, getWorkspaceScope, getHarnesses, getAgentDefaults, onAgentPreference, callAgentSettings, onOpenChange,
}) {
  const $ = id => root.getElementById(id)
  const trigger = $('settings-trigger')
  const page = $('settings-page')
  const workspace = $('workspace')
  const topbar = /** @type {HTMLElement} */ (root.querySelector('.topbar'))
  const sections = Array.from(page.querySelectorAll('[data-settings-section]'))
  const canvas = page.querySelector('.settings-canvas')
  const panels = page.querySelectorAll('[data-settings-panel]')
  const gallery = $('theme-gallery')
  gallery.replaceChildren(...THEMES.map(theme => themeCard(root, theme)))
  const themeGroup = mountRadioGroup(gallery, 'themeOption', onThemeSelect)
  const fontGroup = mountRadioGroup($('settings-doc-font'), 'docFontOption', onDocFontSelect)
  const densityGroup = mountRadioGroup($('settings-ui-density'), 'densityOption', onDensitySelect)
  const busySubmitGroup = mountRadioGroup($('settings-busy-submit'), 'busySubmitOption', onBusySubmitSelect)
  const upkeepGroup = mountRadioGroup($('settings-citation-upkeep'), 'upkeepOption', mode => {
    void saveWorkspace('set_citation_upkeep', {mode}, result => upkeepGroup.sync(result.mode), 'Citation upkeep saved.')
  })
  const roots = /** @type {HTMLTextAreaElement} */ ($('settings-preferred-roots'))
  const saveRoots = /** @type {HTMLButtonElement} */ ($('settings-save-roots'))
  const workspaceStatus = $('settings-workspace-status')
  const workspaceControls = $('settings-workspace-controls')
  const scopeLabel = $('settings-workspace-scope')
  const retry = $('settings-workspace-retry')
  const agentsList = $('settings-agents-list')
  const defaultAgent = /** @type {HTMLSelectElement} */ ($('default-coding-agent'))
  const autoTitles = /** @type {HTMLInputElement} */ ($('auto-thread-titles'))
  const agentStatus = $('settings-agent-status')
  const agentCatalogs = new Map()
  let agentRenderKey
  async function saveAgent(key,value) {
    agentStatus.textContent=''
    try {
      await onAgentPreference(key,value)
    } catch (error) {
      agentStatus.textContent='Could not save preference. '+(error.message || String(error))
    }
  }
  defaultAgent.onchange=()=>void saveAgent('defaultHarness',defaultAgent.value)
  autoTitles.onchange=()=>void saveAgent('autoThreadTitles',autoTitles.checked)
  let section = 'appearance'
  let previousFocus
  let scope
  let workspaceRequest = 0
  let pendingWrite

  function syncAppearance({theme, docFont, uiDensity, busySubmitBehavior}) {
    const selectedTheme = resolveTheme(theme)
    $('settings-trigger-theme').textContent = selectedTheme.name
    themeGroup.sync(selectedTheme.id)
    fontGroup.sync(docFont)
    densityGroup.sync(uiDensity)
    busySubmitGroup.sync(busySubmitBehavior)
  }

  const isOpen = () => !page.hidden
  function select(next) {
    if (!sections.some(item => item.dataset.settingsSection === next)) return
    const changed = section !== next
    if (changed) canvas.scrollTop = 0
    section = next
    for (const item of sections) {
      if (item.dataset.settingsSection === section) item.setAttribute('aria-current', 'page')
      else item.removeAttribute('aria-current')
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.settingsPanel !== section
      if (changed && isOpen()) animateIn(panel, panel.hidden ? null : 'fade')
    }
    if (section === 'workspace') void refreshWorkspace()
    else {
      workspaceRequest++
      scope = undefined
    }
    if (section === 'agents') {
      if (changed) agentCatalogs.clear()
      refreshAgents()
    }
  }

  function setOpen(open) {
    root.body.classList.toggle('viewing-settings', open)
    workspace.hidden = topbar.hidden = open
    page.hidden = !open
    trigger.setAttribute('aria-expanded', String(open))
    onOpenChange?.(open)
    animateIn(open ? workspace : page, null)
    animateIn(open ? page : workspace, 'fade')
  }

  function open(next = section) {
    if (!isOpen()) {
      previousFocus = root.activeElement
      setOpen(true)
      page.focus()
    }
    select(next)
  }

  function close(restoreFocus = true) {
    if (!isOpen()) return
    workspaceRequest++
    scope = undefined
    setOpen(false)
    if (restoreFocus) {
      const target = !trigger.closest('[hidden]') ? trigger
        : previousFocus instanceof HTMLElement && previousFocus.isConnected && !previousFocus.closest('[hidden]') ? previousFocus
        : $('sidebar-toggle')
      target.focus({preventScroll: true})
    }
  }

  function toggle() {
    if (isOpen()) close()
    else open()
  }

  function setWorkspaceDisabled(disabled) {
    upkeepGroup.setDisabled(disabled)
    roots.disabled = saveRoots.disabled = disabled
  }

  function showWorkspaceStatus(message, state = '') {
    workspaceStatus.textContent = message
    workspaceStatus.dataset.state = state
  }

  async function refreshWorkspace(force = false) {
    if (!isOpen() || section !== 'workspace') return
    const next = getWorkspaceScope()
    if (!force && next === scope) return
    scope = next
    const request = ++workspaceRequest
    workspaceControls.hidden = !scope
    scopeLabel.textContent = scope?.folder || 'Select a workspace folder in the active session to manage these settings.'
    retry.hidden = true
    showWorkspaceStatus(scope ? 'Loading workspace settings…' : '')
    setWorkspaceDisabled(true)
    upkeepGroup.sync(null)
    roots.value = ''
    if (!next) return

    try {
      await pendingWrite?.catch(() => {})
      if (request !== workspaceRequest) return
      const [upkeep, listing] = await Promise.all([
        next.call('read_citation_upkeep'),
        next.call('list_repo_documents'),
      ])
      if (request !== workspaceRequest) return
      upkeepGroup.sync(upkeep.mode)
      roots.value = listing.roots.join('\n')
      showWorkspaceStatus('')
      setWorkspaceDisabled(false)
    } catch (error) {
      if (request !== workspaceRequest) return
      showWorkspaceStatus('Could not load workspace settings. ' + (error.message || String(error)), 'error')
      retry.hidden = false
    }
  }

  async function saveWorkspace(command, args, onSaved, message) {
    if (!scope || roots.disabled) return
    const request = workspaceRequest
    setWorkspaceDisabled(true)
    showWorkspaceStatus('Saving…')
    try {
      pendingWrite = scope.call(command, args)
      const result = await pendingWrite
      if (request !== workspaceRequest) return
      onSaved(result)
      showWorkspaceStatus(message)
    } catch (error) {
      if (request !== workspaceRequest) return
      showWorkspaceStatus('Could not save workspace settings. ' + (error.message || String(error)), 'error')
    } finally {
      pendingWrite = undefined
      if (request === workspaceRequest) setWorkspaceDisabled(false)
    }
  }

  function refreshAgents() {
    if (!isOpen() || section !== 'agents') return
    const agents=getHarnesses()
    const defaults=getAgentDefaults()
    if (JSON.stringify(agents.map(agent=>[agent.id,agent.label]))!==defaultAgent.dataset.choices) {
      defaultAgent.dataset.choices=JSON.stringify(agents.map(agent=>[agent.id,agent.label]))
      defaultAgent.replaceChildren(...agents.map(agent=>new Option(agent.label,agent.id)))
    }
    defaultAgent.disabled=!agents.length
    defaultAgent.value=defaults.harness || agents[0]?.id || ''
    autoTitles.checked=defaults.autoThreadTitles
    for (const agent of agents) {
      if (agentCatalogs.has(agent.id)) continue
      agentCatalogs.set(agent.id,null)
      void discoverAgentSettings(callAgentSettings,agent.id).then(catalog=>{
        agentCatalogs.set(agent.id,catalog)
        refreshAgents()
      }).catch(()=>{})
    }
    const renderKey=JSON.stringify([agents,defaults.models,defaults.efforts,[...agentCatalogs]])
    if (renderKey===agentRenderKey) return
    agentRenderKey=renderKey
    const focusedKey=agentsList.contains(root.activeElement) && root.activeElement.id
    agentsList.replaceChildren(...agents.map(agent=>{
      const card=root.createElement('div')
      card.className='settings-agent-preferences'
      const heading=root.createElement('div')
      heading.className='settings-row settings-agent-row'
      const name=root.createElement('strong')
      name.append(providerIcon(agent.id),agent.label)
      const badge=root.createElement('span')
      badge.className='settings-agent-badge'
      badge.dataset.available=String(agent.available===true)
      badge.textContent=agent.available ? 'Available' : 'Not installed'
      const badges=root.createElement('span')
      badges.className='settings-agent-badges'
      const protocol=agent.protocol || agentProtocols[agent.id]
      if (protocol) {
        const protocolBadge=root.createElement('span')
        protocolBadge.textContent=protocol
        badges.append(protocolBadge)
      }
      badges.append(badge)
      heading.append(name,badges)

      const catalog=agentCatalogs.get(agent.id)
      const rememberedModel=defaults.models[agent.id]
      const models=modelOptions(agent,catalog)
      if (rememberedModel && !models.some(option=>option.value===rememberedModel)) {
        models.unshift({value:rememberedModel,label:modelLabel(agent,catalog,rememberedModel)})
      }
      const model=modelOption(agent,catalog,rememberedModel || defaultModel(agent,catalog))
      const levels=model?.supportedEffortLevels || []
      const rememberedEffort=defaults.efforts[agent.id]
      const makeRow=(label,key,options,value,placeholder)=>{
        const row=root.createElement('label')
        row.className='settings-row settings-agent-control'
        const select=root.createElement('select')
        select.id=key
        select.setAttribute('aria-label',agent.label+' '+label.toLowerCase())
        select.append(new Option(placeholder,''),...options.map(option=>new Option(option.label,option.value)))
        select.value=value || ''
        select.onchange=()=>void saveAgent(key,select.value || null)
        row.append(label,select)
        return row
      }
      const native=nativeModelLabel(agent,catalog)
      const inherited=agent.id==='codex' ? 'Codex default' : 'Native default'
      const effort=defaultEffort(agent,catalog,model)
      card.append(heading,
        makeRow('Default model','lastModel:'+agent.id,models,rememberedModel,native ? inherited+' · '+native : inherited),
        makeRow('Default effort','lastEffort:'+agent.id,
          levels.map(value=>({value,label:effortLabel(value)})),levels.includes(rememberedEffort) ? rememberedEffort : null,
          effort ? 'Model default · '+effortLabel(effort) : 'Model default'))
      return card
    }))
    if (!agents.length) agentsList.textContent='No coding agents are registered.'
    if (focusedKey) $(focusedKey)?.focus({preventScroll:true})
  }

  trigger.onclick = toggle
  $('settings-back').onclick = () => close()
  retry.onclick = () => void refreshWorkspace(true)
  $('settings-roots-form').onsubmit = event => {
    event.preventDefault()
    const values = roots.value.split('\n').map(value => value.trim()).filter(Boolean)
    void saveWorkspace('set_repo_document_roots', {roots: values}, result => {
      roots.value = result.join('\n')
    }, 'Preferred folders saved.')
  }
  for (const item of sections) item.onclick = () => select(item.dataset.settingsSection)
  root.addEventListener('keydown', event => {
    if (event.isComposing || root.querySelector('dialog:modal')) return
    const shortcut = event.key === ',' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
    if (!shortcut && !(event.key === 'Escape' && isOpen())) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat) return
    if (shortcut) toggle()
    else close()
  }, true)
  return {open, close, isOpen, syncAppearance, refreshWorkspace, refreshAgents}
}
