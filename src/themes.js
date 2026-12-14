import { prefersReducedMotion } from './motion.js'

export const DEFAULT_THEME = 'manuscript'
export const DEFAULT_DOC_FONT = 'theme'
export const DEFAULT_UI_DENSITY = 'comfortable'

export const THEMES = [
  {
    id: DEFAULT_THEME,
    name: 'Manuscript',
    mode: 'light',
    description: 'Document-first workspace with a white page and blue accents',
    preview: { frame: '#f3f4f8', side: '#f3f4f8', chat: '#fafbfe', doc: '#ffffff', ink: '#222639', sideInk: '#222639', accent: '#3859ae', cite: '#316346' },
  },
  {
    id: 'espresso',
    name: 'Espresso Desk',
    mode: 'dark',
    description: 'Warm walnut dark, serif docs, amber refs',
    preview: { frame: '#0f0d0c', side: '#13100e', chat: '#181411', doc: '#1d1815', ink: '#f4eee6', sideInk: '#f4eee6', accent: '#e59a3c', cite: '#6bd196' },
  },
  {
    id: 'editorial',
    name: 'Editorial Paper',
    mode: 'light',
    description: 'Warm ivory paper, serif docs, vermilion refs',
    preview: { frame: '#ebe5db', side: '#ebe5db', chat: '#f9f6f0', doc: '#ffffff', ink: '#1b1815', sideInk: '#1b1815', accent: '#b8441f', cite: '#186a42' },
  },
  {
    id: 'obsidian',
    name: 'Obsidian Studio',
    mode: 'dark',
    description: 'Layered obsidian dark, cyan refs',
    preview: { frame: '#080a0e', side: '#0b0d13', chat: '#0f1219', doc: '#131721', ink: '#eef2f8', sideInk: '#eef2f8', accent: '#38bdf8', cite: '#34d399' },
  },
  {
    id: 'swiss',
    name: 'Swiss Workbench',
    mode: 'light',
    description: 'Crisp architectural grid, Klein blue',
    preview: { frame: '#e8eaef', side: '#e8eaef', chat: '#ffffff', doc: '#ffffff', ink: '#090b10', sideInk: '#090b10', accent: '#1d4ed8', cite: '#15803d' },
  },
  {
    id: 'nordic',
    name: 'Nordic Atelier',
    mode: 'light',
    description: 'Cool mist frame, floating islands, teal refs',
    preview: { frame: '#dfe7f0', side: '#dfe7f0', chat: '#ffffff', doc: '#ffffff', ink: '#122132', sideInk: '#122132', accent: '#0f766e', cite: '#4338ca' },
  },
  {
    id: 'botanical',
    name: 'Botanical Ink',
    mode: 'light',
    description: 'Deep pine sidebar, crisp daylight sheets',
    preview: { frame: '#0f211b', side: '#0f211b', chat: '#f8fbf9', doc: '#ffffff', ink: '#11211c', sideInk: '#eef7f3', accent: '#b45309', cite: '#0c7a56' },
  },
]

export function resolveTheme(id) {
  return THEMES.find(theme => theme.id === id) ?? THEMES[0]
}

let themeMotionTimer
export function applyTheme(id) {
  const theme = resolveTheme(id)
  const root = document.documentElement
  if (root.dataset.theme !== theme.id && !prefersReducedMotion()) {
    clearTimeout(themeMotionTimer)
    root.classList.remove('theme-switching')
    void root.offsetWidth
    root.classList.add('theme-switching')
    themeMotionTimer = setTimeout(() => root.classList.remove('theme-switching'),
      parseFloat(getComputedStyle(root).getPropertyValue('--dur-enter')))
  }
  root.dataset.theme = theme.id
  root.dataset.colorScheme = theme.mode
  try { localStorage.setItem('workspace.theme', theme.id) } catch {}
  return theme
}

export function readCachedTheme() {
  try { return resolveTheme(localStorage.getItem('workspace.theme')) }
  catch { return resolveTheme(DEFAULT_THEME) }
}


export function resolveDocFont(id) {
  return id === 'serif' || id === 'sans' ? id : DEFAULT_DOC_FONT
}

export function resolveUiDensity(id) {
  return id === 'compact' ? id : DEFAULT_UI_DENSITY
}

export function applyDocFont(id) {
  const docFont = resolveDocFont(id)
  document.documentElement.dataset.docFont = docFont
  try { localStorage.setItem('workspace.docFont', docFont) } catch {}
  return docFont
}

export function applyUiDensity(id) {
  const uiDensity = resolveUiDensity(id)
  document.documentElement.dataset.density = uiDensity
  try { localStorage.setItem('workspace.uiDensity', uiDensity) } catch {}
  return uiDensity
}

export function readCachedDocFont() {
  try { return resolveDocFont(localStorage.getItem('workspace.docFont')) }
  catch { return DEFAULT_DOC_FONT }
}

export function readCachedUiDensity() {
  try { return resolveUiDensity(localStorage.getItem('workspace.uiDensity')) }
  catch { return DEFAULT_UI_DENSITY }
}
