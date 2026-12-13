export async function showTranscript(page) {
  const messages=page.locator('#messages')
  if (!await messages.isVisible()) await page.locator('#document-chat').click()
  await messages.waitFor()
}

export async function showSessions(page) {
  if (!await page.locator('#sidebar').isVisible()) await page.locator('#sidebar-toggle').click()
  await page.locator('#sidebar').waitFor()
}

export async function showComposerTools(page) {
  const toggle=page.locator('#folio-tools-toggle')
  if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded')==='false') await toggle.click()
}
