export const DEFAULT_THEME = 'espresso'

export const THEMES = [
  {
    id: 'espresso',
    name: 'Espresso Desk',
    mode: 'dark',
    description: 'Warm walnut dark, serif docs, amber refs',
    swatches: ['#161412', '#211e1a', '#f2ece3', '#e59a3c', '#82d39f'],
  },
  {
    id: 'editorial',
    name: 'Editorial Paper',
    mode: 'light',
    description: 'Warm ivory paper, serif docs, vermilion refs',
    swatches: ['#f6f3ec', '#ffffff', '#1e1b18', '#b8441f', '#1e6340'],
  },
  {
    id: 'obsidian',
    name: 'Obsidian Studio',
    mode: 'dark',
    description: 'Layered obsidian dark, cyan refs',
    swatches: ['#0b0d11', '#151922', '#eceff5', '#38bdf8', '#34d399'],
  },
  {
    id: 'swiss',
    name: 'Swiss Workbench',
    mode: 'light',
    description: 'Crisp architectural grid, Klein blue',
    swatches: ['#eef0f3', '#ffffff', '#0b0d10', '#1d4ed8', '#c2410c'],
  },
  {
    id: 'nordic',
    name: 'Nordic Atelier',
    mode: 'light',
    description: 'Cool mist frame, floating islands, teal refs',
    swatches: ['#e8eef4', '#ffffff', '#152232', '#0f766e', '#4338ca'],
  },
  {
    id: 'botanical',
    name: 'Botanical Ink',
    mode: 'light',
    description: 'Deep pine sidebar, crisp daylight sheets',
    swatches: ['#132822', '#ffffff', '#13211c', '#b45309', '#0c7a56'],
  },
]

export function resolveTheme(id) {
  return THEMES.find(theme => theme.id === id) ?? THEMES[0]
}

export function applyTheme(id) {
  const theme = resolveTheme(id)
  document.documentElement.dataset.theme = theme.id
  document.documentElement.dataset.colorScheme = theme.mode
  try { localStorage.setItem('workspace.theme', theme.id) } catch {}
  return theme
}

export function readCachedTheme() {
  try { return resolveTheme(localStorage.getItem('workspace.theme')) }
  catch { return resolveTheme(DEFAULT_THEME) }
}

/**
 * @param {Document} root
 * @param {{onSelect: (theme: (typeof THEMES)[number]) => void}} options
 */
export function mountThemeSettings(root, { onSelect }) {
  const trigger = root.getElementById('theme-settings-trigger')
  const panel = root.getElementById('theme-settings')
  const closeButton = root.getElementById('theme-settings-close')
  const current = root.getElementById('theme-settings-current')
  const options = root.getElementById('theme-options')
  let selected = DEFAULT_THEME

  const buttons = THEMES.map(theme => {
    const button = root.createElement('button')
    button.type = 'button'
    button.className = 'theme-option'
    button.setAttribute('role', 'radio')
    button.dataset.themeOption = theme.id

    const swatches = root.createElement('span')
    swatches.className = 'theme-option-swatches'
    swatches.setAttribute('aria-hidden', 'true')
    for (const color of theme.swatches) {
      const swatch = root.createElement('span')
      swatch.className = 'theme-swatch'
      swatch.style.backgroundColor = color
      swatches.append(swatch)
    }

    const meta = root.createElement('span')
    meta.className = 'theme-option-meta'
    const name = root.createElement('strong')
    name.className = 'theme-option-name'
    name.textContent = theme.name
    const description = root.createElement('small')
    description.className = 'theme-option-desc'
    description.textContent = theme.description
    meta.append(name, description)

    const badge = root.createElement('span')
    badge.className = 'theme-option-badge'
    badge.textContent = theme.id === DEFAULT_THEME ? 'Default' : theme.mode === 'dark' ? 'Dark' : 'Light'
    button.append(swatches, meta, badge)
    button.onclick = () => {
      if (selected === theme.id) return
      sync(theme.id)
      onSelect(theme)
    }
    return button
  })
  options.replaceChildren(...buttons)

  function sync(themeId) {
    const theme = resolveTheme(themeId)
    selected = theme.id
    current.textContent = theme.name
    for (const button of buttons) {
      const checked = button.dataset.themeOption === selected
      button.setAttribute('aria-checked', String(checked))
      button.tabIndex = checked ? 0 : -1
    }
  }

  function close(restoreFocus = true) {
    if (panel.hidden) return
    panel.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    if (restoreFocus) trigger.focus()
  }

  trigger.onclick = () => {
    if (!panel.hidden) {
      close()
      return
    }
    panel.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    buttons.find(button => button.dataset.themeOption === selected)?.focus()
  }
  closeButton.onclick = () => close()

  options.addEventListener('keydown', event => {
    const index = buttons.findIndex(button => button === event.target)
    const offset = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key]
    if (index < 0 || typeof offset !== 'number') return
    event.preventDefault()
    const next = buttons[(index + offset + buttons.length) % buttons.length]
    next.focus()
    next.click()
  })
  root.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || panel.hidden) return
    event.preventDefault()
    event.stopPropagation()
    close()
  }, true)
  root.addEventListener('click', event => {
    if (!(event.target instanceof Node)) return
    if (!panel.contains(event.target) && !trigger.contains(event.target)) close(false)
  })

  sync(root.documentElement.dataset.theme)
  return { sync, close }
}
