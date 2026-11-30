import { invoke } from './transport.js'

let catalog=[]

export async function loadHarnessCatalog(sessionId) {
  catalog=await invoke('list_harnesses',{sessionId})
  return catalog
}

export const harnesses=()=>catalog
export const findHarness=id=>harnesses().find(harness=>harness.id===id)
export const labelForHarness=id=>findHarness(id)?.label || id || 'Unknown agent'
