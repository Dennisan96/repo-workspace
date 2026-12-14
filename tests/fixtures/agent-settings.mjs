import {showComposerTools} from './folio.mjs'

export const agentTrigger=page=>page.locator('#agent-settings-trigger')
export const modelPill=page=>page.locator('#agent-settings-label')
export const modelRow=(page,value)=>page.locator('#model-choice').getByRole('option').and(page.locator('[data-value="'+value+'"]'))
export const effortRow=(page,value)=>page.locator('#effort-picker').getByRole('option').and(page.locator('[data-value="'+value+'"]'))

export async function setHarness(page,harness) {
  await showComposerTools(page)
  const trigger=agentTrigger(page)
  await trigger.click()
  const tab=page.locator('#agent-harnesses [data-harness="'+harness+'"]')
  if (await tab.getAttribute('aria-pressed')!=='true') await tab.click()
  await page.keyboard.press('Escape')
}
