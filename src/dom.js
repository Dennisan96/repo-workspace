/**
 * @param {Node} root
 * @returns {Generator<Text,void,unknown>}
 */
export function* textNodes(root) {
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
  for (let node=walker.nextNode();node;node=walker.nextNode()) yield /** @type {Text} */ (node)
}

export function part(tag, className, text) {
  const node=document.createElement(tag)
  node.className=className
  node.textContent=text
  return node
}
