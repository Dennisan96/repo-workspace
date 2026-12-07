export function mountSessionLocator(header) {
  const info = /** @type {HTMLButtonElement} */ (header.querySelector('#session-info'))
  const status = header.querySelector('#session-locator-status')
  const fallback = /** @type {HTMLElement} */ (header.querySelector('#session-locator-fallback'))
  const input = /** @type {HTMLTextAreaElement} */ (header.querySelector('#session-locator-text'))
  const close = /** @type {HTMLButtonElement} */ (header.querySelector('#session-locator-close'))
  let locator = '', attempt = 0, feedbackTimer

  function clearFeedback() {
    attempt++
    clearTimeout(feedbackTimer)
    status.textContent = ''
    fallback.hidden = true
    input.value = ''
  }

  function dismiss() {
    clearFeedback()
    info.focus({preventScroll:true})
  }

  info.onclick = async () => {
    if (!locator) return
    clearFeedback()
    const request = attempt
    const text = locator
    try {
      await navigator.clipboard.writeText(text)
      if (request !== attempt) return
      status.textContent = 'Session locator copied.'
      feedbackTimer = setTimeout(clearFeedback, 2200)
    } catch {
      if (request !== attempt) return
      input.value = text
      fallback.hidden = false
      if (document.activeElement === info) {
        input.focus({preventScroll:true})
        input.select()
      }
    }
  }

  close.onclick = dismiss
  header.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || fallback.hidden) return
    event.preventDefault()
    event.stopPropagation()
    dismiss()
  })

  return (sessionId, dataDirectory) => {
    const next = sessionId && dataDirectory
      ? `Repo Workspace session ${sessionId}\nData directory: ${JSON.stringify(dataDirectory)}`
      : ''
    if (next === locator) return
    clearFeedback()
    locator = next
    info.hidden = !locator
  }
}
