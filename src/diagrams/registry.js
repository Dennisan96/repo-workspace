import {chartHandler} from './chart.js'
import {classHandler} from './class.js'
import {erHandler} from './er.js'
import {flowHandler} from './flow.js'
import {ganttHandler} from './gantt.js'
import {sequenceHandler} from './sequence.js'
import {stateHandler} from './state.js'
import {validId,validText} from './shared.js'

/** @typedef {{id:string,type:string,title?:string}} ReviewDiagram */
/** @typedef {import('./flow.js').FlowDiagram|ReviewDiagram} WorkspaceDiagram */
/** @typedef {{label?:string,from?:string,to?:string}} DiagramElementInfo */
/**
 * A handler validates its own fields and keeps the discriminator for non-flow diagrams.
 * Render selectable parts with the shared target helper and a geometry element
 * marked data-diagram-anchor for toolbar positioning and marquee hit testing.
 * @template {WorkspaceDiagram} T
 * @typedef {{
 *   type:string,
 *   editable:boolean,
 *   parse:(object:any)=>T|null,
 *   render:(svg:SVGSVGElement,diagram:T,interactive:boolean,options:{editable?:boolean,frame?:object})=>void,
 *   describe:(diagram:T)=>string,
 *   elementInfo:(diagram:T,kind:string,id:string)=>DiagramElementInfo|null,
 * }} DiagramHandler
 */

/** @type {Map<string,DiagramHandler<any>>} */
const handlers=new Map()

/** @template {WorkspaceDiagram} T @param {DiagramHandler<T>} handler */
export function registerDiagramHandler(handler) {
  if (handlers.has(handler.type)) throw new Error('Diagram type already registered: '+handler.type)
  handlers.set(handler.type,handler)
}

registerDiagramHandler(flowHandler)
registerDiagramHandler(sequenceHandler)
registerDiagramHandler(stateHandler)
registerDiagramHandler(erHandler)
registerDiagramHandler(classHandler)
registerDiagramHandler(ganttHandler)
registerDiagramHandler(chartHandler)

export function getDiagramType(diagram) {
  return diagram?.type || 'flow'
}

/** @returns {diagram is import('./flow.js').FlowDiagram} */
export function isFlowDiagram(diagram) {
  return diagram!=null && getDiagramType(diagram)==='flow'
}

export function diagramHandler(diagram) {
  return handlers.get(getDiagramType(diagram))
}

export function isDiagramEditable(diagram) {
  return diagram!=null && diagramHandler(diagram)?.editable===true
}

/** @returns {WorkspaceDiagram|null} */
export function parseDiagram(source) {
  const line=source.trim()
  if (/[\r\n]/.test(line)) return null
  let diagram
  try { diagram=JSON.parse(line) }
  catch { return null }
  if (!diagram || Array.isArray(diagram) || !validId(diagram.id)
    || (diagram.title!=null && !validText(diagram.title))
    || (Object.hasOwn(diagram,'type') && typeof diagram.type!=='string')) return null
  const type=diagram.type ?? 'flow'
  return handlers.get(type)?.parse(diagram) ?? null
}

export function describeDiagram(diagram) {
  return diagramHandler(diagram)?.describe(diagram) ?? ''
}

export function diagramElementInfo(diagram,kind,id) {
  return diagram ? diagramHandler(diagram)?.elementInfo(diagram,kind,id) ?? null : null
}
