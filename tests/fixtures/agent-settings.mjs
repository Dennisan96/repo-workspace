export async function setHarness(page,harness) {
  const trigger=page.locator('#agent-settings-trigger')
  await trigger.click()
  await page.locator('#harness').selectOption(harness)
  await page.keyboard.press('Escape')
}
