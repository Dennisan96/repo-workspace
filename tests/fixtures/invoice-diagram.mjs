const labels={client:'Client',storage:'S3',extract:'Extract fields',validate:'Validate invoice',
  clerk:'Clerk review',publish:'Publish record'}

export const invoiceDiagram={id:'invoice-workflow',title:'Invoice processing',
  nodes:Object.entries(labels).map(([id,label])=>({id,label})),
  edges:[
    {id:'upload',from:'client',to:'storage',label:'Upload directly'},
    {id:'start',from:'storage',to:'extract',label:'Read invoice'},
    {id:'extracted',from:'extract',to:'validate',label:'Extracted fields'},
    {id:'ready',from:'validate',to:'publish',label:'Ready'},
    {id:'flagged',from:'validate',to:'clerk',label:'Needs review'},
    {id:'recheck',from:'clerk',to:'validate',label:'Corrected fields'},
  ],layout:{main_path:['upload','start','extracted','ready'],return_edges:['recheck']}}

export const invoiceBrief=`Create a short design document in the document panel with one interactive workflow diagram for invoice processing.

The client uploads the invoice directly to S3. The processing system reads it from S3, extracts its fields, and validates the invoice. A valid record goes to publication. A flagged invoice goes to a clerk. When the clerk corrects any fields, send the invoice back through validation. Passing validation is required before publication.

Use these exact box labels so the benchmark can identify the roles: ${Object.values(labels).join(', ')}. Label the two validation outcomes Ready and Needs review. Choose your own element IDs, graph layout, and remaining arrow labels.`

const normalize=text=>String(text ?? '').trim().replace(/\s+/g,' ').toLowerCase()

export function scoreInvoiceDiagram(graph) {
  const roles=new Map()
  for (const [role,label] of Object.entries(labels)) {
    const matches=graph.nodes.filter(node=>normalize(node.label)===normalize(label))
    if (matches.length===1) roles.set(role,matches[0].id)
  }
  const connected=(from,to,label)=>roles.has(from) && roles.has(to) && graph.edges.some(edge=>
    edge.from===roles.get(from) && edge.to===roles.get(to) && (!label || normalize(edge.label)===normalize(label)))
  function reaches(from,to,exclude) {
    if (!roles.has(from) || !roles.has(to) || !roles.has(exclude)) return false
    const blocked=roles.get(exclude), goal=roles.get(to), pending=[roles.get(from)], seen=new Set([blocked])
    while (pending.length) {
      const current=pending.pop()
      if (seen.has(current)) continue
      if (current===goal) return true
      seen.add(current)
      for (const edge of graph.edges) if (edge.from===current) pending.push(edge.to)
    }
    return false
  }
  return {
    'Each required role appears exactly once':roles.size===Object.keys(labels).length,
    'Client uploads directly to S3':connected('client','storage'),
    'Extraction runs after storage and leads to validation':connected('storage','extract') && connected('extract','validate'),
    'Ready invoices go from validation to publication':connected('validate','publish','Ready'),
    'Flagged invoices go from validation to the clerk':connected('validate','clerk','Needs review'),
    'The clerk returns corrections to validation':connected('clerk','validate'),
    'Validation gates every route to publication from upload or review':roles.size===Object.keys(labels).length &&
      !['client','storage','extract','clerk'].some(role=>reaches(role,'publish','validate')),
  }
}
