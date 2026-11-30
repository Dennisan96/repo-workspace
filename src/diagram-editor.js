import {nodeKinds,parseDiagram} from './diagram.js'

let nextField=0

const operations=[
  ['add-node','Add node'], ['remove-node','Remove node'],
  ['add-edge','Add edge'], ['remove-edge','Remove edge'], ['reconnect-edge','Reconnect edge'],
]

function element(tag,text,className) {
  const node=document.createElement(tag)
  if (text) node.textContent=text
  if (className) node.className=className
  return node
}

function addField(fields,name,control) {
  const row=element('div',null,'diagram-edit-field')
  const label=element('label',name)
  control.id='diagram-edit-field-'+(++nextField)
  label.htmlFor=control.id
  row.append(label,control)
  fields.append(row)
  return control
}

function select(choices,value) {
  const input=element('select')
  input.replaceChildren(...choices.map(([id,label])=>new Option(label,id)))
  if (value!==undefined) input.value=value
  return input
}

function textInput(required=false) {
  const input=element('input')
  input.maxLength=160
  input.required=required
  return input
}

function availableId(items,label,fallback) {
  const existing=new Set(items.map(item=>item.id))
  const base=label.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,56) || fallback
  let id=base
  for (let suffix=2;existing.has(id);suffix++) id=base+'-'+suffix
  return id
}

function updateLayout(diagram) {
  if (!diagram.layout) return
  const {layout,edges}=diagram
  const byId=new Map(edges.map(edge=>[edge.id,edge]))
  if (layout.return_edges) layout.return_edges=layout.return_edges.filter(id=>byId.has(id))
  if (layout.main_path) {
    const visited=new Set()
    const valid=layout.main_path.every((id,index,ids)=>{
      const edge=byId.get(id)
      if (!edge || (index && edge.from!==byId.get(ids[index-1])?.to)) return false
      if (!index) visited.add(edge.from)
      if (visited.has(edge.to)) return false
      visited.add(edge.to)
      return true
    })
    if (!valid) delete layout.main_path
  }
}

export function openDiagramStructureEditor(root,diagram,{save,review}) {
  const dialog=element('dialog',null,'diagram-structure-editor')
  dialog.setAttribute('aria-label','Edit diagram structure')
  const form=element('form')
  const header=element('header')
  header.append(element('h2','Edit diagram structure'))
  const close=element('button','Close','quiet')
  close.type='button'
  close.onclick=()=>dialog.close()
  header.append(close)
  const fields=element('div',null,'diagram-edit-fields')
  const operation=addField(form,'Edit operation',select(operations))
  const action=element('button','Review change','secondary')
  action.type='submit'
  const feedback=element('p',null,'diagram-edit-feedback')
  feedback.setAttribute('role','status')
  const footer=element('footer')
  footer.append(feedback,action)
  form.prepend(header)
  form.append(fields,footer)
  dialog.append(form)
  root.append(dialog)
  dialog.addEventListener('close',()=>dialog.remove())
  let apply, saving=false
  dialog.addEventListener('cancel',event=>{if (saving) event.preventDefault()})

  const nodeChoices=diagram.nodes.map(node=>[node.id,node.label])
  const nodeNames=new Map(nodeChoices)
  const edgeChoices=diagram.edges.map(edge=>{
    const endpoints=nodeNames.get(edge.from)+' → '+nodeNames.get(edge.to)
    return [edge.id,(edge.label ? edge.label+' · ' : '')+endpoints]
  })
  const canEdit={
    'add-node':diagram.nodes.length<24,
    'remove-node':diagram.nodes.length>1,
    'add-edge':diagram.edges.length<48,
    'remove-edge':diagram.edges.length>0,
    'reconnect-edge':diagram.edges.length>0,
  }
  for (const option of operation.options) option.disabled=!canEdit[option.value]
  operation.value=operations.find(([id])=>canEdit[id])[0]

  function renderFields() {
    fields.replaceChildren()
    feedback.textContent=''
    switch (operation.value) {
      case 'add-node': {
        const label=addField(fields,'Node label',textInput(true))
        const kind=addField(fields,'Node kind',select([['','Unspecified'],...Object.entries(nodeKinds).map(([id,kind])=>[id,kind.label])]))
        const group=diagram.groups?.length && addField(fields,'Group',select([['','No group'],...diagram.groups.map(({id,label})=>[id,label])]))
        apply=draft=>{
          const text=label.value.trim()
          const id=availableId(draft.nodes,text,'node')
          draft.nodes.push({id,label:text,...(kind.value ? {kind:kind.value} : {})})
          if (group?.value) draft.groups.find(item=>item.id===group.value).nodes.push(id)
        }
        break
      }
      case 'remove-node': {
        const node=addField(fields,'Node',select(nodeChoices))
        const showAffected=()=>{
          const count=diagram.edges.filter(edge=>edge.from===node.value || edge.to===node.value).length
          feedback.textContent=count ? 'This also removes '+count+' connected '+(count===1?'edge.':'edges.') : ''
        }
        node.onchange=showAffected
        showAffected()
        apply=draft=>{
          draft.nodes=draft.nodes.filter(item=>item.id!==node.value)
          draft.edges=draft.edges.filter(item=>item.from!==node.value && item.to!==node.value)
          if (draft.groups) {
            for (const group of draft.groups) group.nodes=group.nodes.filter(id=>id!==node.value)
            draft.groups=draft.groups.filter(group=>group.nodes.length)
          }
        }
        break
      }
      case 'remove-edge': {
        const edge=addField(fields,'Edge',select(edgeChoices))
        apply=draft=>{ draft.edges=draft.edges.filter(item=>item.id!==edge.value) }
        break
      }
      case 'add-edge':
      case 'reconnect-edge': {
        const edge=operation.value==='reconnect-edge' && addField(fields,'Edge',select(edgeChoices))
        const from=addField(fields,'From',select(nodeChoices))
        const to=addField(fields,'To',select(nodeChoices,diagram.nodes.at(1)?.id ?? diagram.nodes[0].id))
        if (edge) {
          const syncEndpoints=()=>{
            const current=diagram.edges.find(item=>item.id===edge.value)
            from.value=current.from
            to.value=current.to
          }
          edge.onchange=syncEndpoints
          syncEndpoints()
          apply=draft=>Object.assign(draft.edges.find(item=>item.id===edge.value),{from:from.value,to:to.value})
        } else {
          const label=addField(fields,'Edge label (optional)',textInput())
          apply=draft=>{
            const id=availableId(draft.edges,from.value+'-'+to.value,'edge')
            const text=label.value.trim()
            draft.edges.push({id,from:from.value,to:to.value,...(text ? {label:text} : {})})
          }
        }
        break
      }
    }
  }

  operation.onchange=renderFields
  renderFields()
  form.onsubmit=async event=>{
    event.preventDefault()
    if (saving) return
    const draft=structuredClone(diagram)
    apply(draft)
    updateLayout(draft)
    const json=JSON.stringify(draft)
    if (!parseDiagram(json)) {
      feedback.textContent='Enter a one-line label of up to 160 characters.'
      return
    }
    if (json===JSON.stringify(diagram)) {
      feedback.textContent='Choose a different endpoint to reconnect this edge.'
      return
    }
    saving=true
    action.disabled=close.disabled=true
    try {
      await save(draft)
      dialog.close()
      review()
    } catch (error) {
      feedback.textContent=error.message || String(error)
      saving=false
      action.disabled=close.disabled=false
    }
  }
  dialog.showModal()
  operation.focus()
}
