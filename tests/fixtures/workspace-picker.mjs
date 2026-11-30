export async function openWorkspaceChooser(page) {
  const chooser=page.getByRole('dialog',{name:'Open folder',exact:true})
  await page.locator('#open').click()
  if (!await chooser.isVisible()) {
    await page.getByRole('button',{name:'Open folder…',exact:true}).click()
  }
  return chooser
}

export async function chooseWorkspacePath(page,folder) {
  const chooser=await openWorkspaceChooser(page)
  const path=chooser.getByRole('textbox',{name:'Folder path'})
  await path.fill(folder)
  await path.press('Enter')
  await chooser.getByRole('button',{name:'Choose folder',exact:true}).click()
  await chooser.waitFor({state:'hidden'})
}
