export async function showTranscript(page) {
  const toggle=page.locator('#document-chat[aria-expanded="false"]')
  if (await toggle.isVisible()) await toggle.click()
  await page.getByRole('region',{name:'Agent chat',exact:true}).waitFor()
}

export async function showSessions(page) {
  if (!await page.locator('#sidebar').isVisible()) await page.locator('#sidebar-toggle').click()
  await page.locator('#sidebar').waitFor()
}

export async function showComposerTools(page) {
  const toggle=page.locator('#folio-tools-toggle')
  if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded')==='false') await toggle.click()
}
