// Leave already ordered nodes connected, including focus, selection, and open details.
export function reconcileChildren(parent,children) {
  const keep=new Set(children)
  for (const child of [...parent.children]) {
    if (!keep.has(child)) child.remove()
  }
  let position=parent.firstElementChild
  for (const child of children) {
    if (child===position) position=position.nextElementSibling
    else parent.insertBefore(child,position)
  }
}
