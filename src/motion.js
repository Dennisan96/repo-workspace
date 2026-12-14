const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
const entries = new WeakMap()
const scrolls = new WeakMap()
const feedbackTimers = new WeakMap()

export function prefersReducedMotion() {
  return reducedMotion?.matches ?? false
}

/** @param {Element} element @param {'fade'|'menu'|'drawer'|null} preset */
export function animateIn(element, preset = 'fade') {
  entries.get(element)?.cancel()
  if (!preset || prefersReducedMotion() || !element.isConnected) return
  const style = getComputedStyle(element)
  // Even an animated translate of 'none' can rebase fixed descendants in Chrome.
  const frames = preset === 'fade' ? [{opacity: .55}, {opacity: 1}] : [
    {opacity: 0, translate: preset === 'drawer'
      ? 'calc(-100% * var(--direction, 1)) 0' : '0 calc(-1 * var(--offset-menu))'},
    {opacity: 1, translate: 'none'},
  ]
  const animation = element.animate(frames, {
    duration: parseFloat(style.getPropertyValue(preset === 'drawer' ? '--dur-layout' : '--dur-enter')),
    easing: style.getPropertyValue('--ease-enter').trim(),
  })
  entries.set(element, animation)
  const controller = new AbortController()
  reducedMotion?.addEventListener('change', event => {
    if (event.matches) animation.cancel()
  }, {signal: controller.signal})
  const clear = () => {
    controller.abort()
    if (entries.get(element) === animation) entries.delete(element)
  }
  void animation.finished.then(clear, clear)
  return animation
}

/** @param {HTMLElement} element @param {HTMLElement} trigger @param {boolean} open */
export function setPopoverOpen(element, trigger, open) {
  const changed = element.hidden === open
  element.hidden = !open
  trigger.setAttribute('aria-expanded', String(open))
  if (changed) animateIn(element, open ? 'menu' : null)
}

/** The child remains laid out so the wrapper can animate, and leaves the tab order immediately.
 * @param {HTMLElement} wrapper @param {HTMLElement} content @param {boolean} open
 */
export function setCollapsibleOpen(wrapper, content, open) {
  wrapper.classList.add('motion-collapsible')
  wrapper.toggleAttribute('data-open', open)
  content.inert = !open
}

/** @param {HTMLElement} scroller @param {{top?:number,left?:number}} options */
export function smoothScrollTo(scroller, {top = scroller.scrollTop, left = scroller.scrollLeft}) {
  scrolls.get(scroller)?.()
  if (prefersReducedMotion()) {
    scroller.scrollTo({top, left, behavior: 'instant'})
    return
  }
  const controller = new AbortController()
  const startTop = scroller.scrollTop, startLeft = scroller.scrollLeft
  const duration = parseFloat(getComputedStyle(scroller).getPropertyValue('--dur-layout'))
  const start = performance.now()
  let frame
  function cancel() {
    cancelAnimationFrame(frame)
    controller.abort()
    scrolls.delete(scroller)
  }
  function step(now) {
    if (!scroller.isConnected) return cancel()
    const progress = prefersReducedMotion() ? 1 : Math.min(1, (now - start) / duration)
    const eased = 1 - (1 - progress) ** 3
    scroller.scrollTo({top: startTop + (top - startTop) * eased, left: startLeft + (left - startLeft) * eased, behavior: 'instant'})
    if (progress < 1) frame = requestAnimationFrame(step)
    else cancel()
  }
  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    scroller.addEventListener(event, cancel, {passive: true, signal: controller.signal})
  }
  scrolls.set(scroller, cancel)
  frame = requestAnimationFrame(step)
  return cancel
}

export function scrollIntoViewSmooth(scroller, target) {
  const area = scroller.getBoundingClientRect()
  const item = target.getBoundingClientRect()
  const delta = item.top < area.top ? item.top - area.top : Math.min(item.top - area.top, item.bottom - area.bottom)
  if (item.top < area.top || item.bottom > area.bottom) smoothScrollTo(scroller, {top: scroller.scrollTop + delta})
}

export function skeletonRows(count, tag = 'div') {
  return Array.from({length: count}, () => {
    const row = document.createElement(tag)
    row.className = 'skeleton-row'
    row.setAttribute('aria-hidden', 'true')
    for (let index = 0; index < 2; index++) {
      const line = document.createElement('span')
      line.className = 'skeleton-line'
      row.append(line)
    }
    return row
  })
}

export function showButtonFeedback(button, label) {
  feedbackTimers.get(button)?.()
  const original = button.textContent
  const hasLabel = button.hasAttribute('aria-label')
  if (!hasLabel) button.setAttribute('aria-label', original)
  button.style.minInlineSize = button.offsetWidth + 'px'
  button.textContent = label
  const timer = setTimeout(restore, 1400)
  function restore() {
    clearTimeout(timer)
    button.style.removeProperty('min-inline-size')
    button.textContent = original
    if (!hasLabel) button.removeAttribute('aria-label')
    feedbackTimers.delete(button)
  }
  feedbackTimers.set(button, restore)
  return restore
}
