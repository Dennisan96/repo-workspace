export async function openDocumentAction(page, name) {
  await page.getByRole('button',{name:'Document actions',exact:true}).click()
  await page.locator('#document-action-list').getByRole('button',{name,exact:true}).click()
}
