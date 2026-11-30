import { renderDiagramPreview } from './diagram-preview.js'
import './style.css'

const input=document.getElementById('preview-input')
const output=document.getElementById('preview-result')

async function render() {
  try {
    const {diagram,panelWidth,widthSource,scrollX,scrollY}=JSON.parse(input.textContent)
    const preview=await renderDiagramPreview(diagram,{panelWidth,scrollX,scrollY})
    preview.report.widthSource=widthSource
    return {preview}
  } catch(error) {
    return {error:String(error.message || error).slice(0,500)}
  }
}

void render().then(result=>{
  output.textContent=JSON.stringify(result).replaceAll('<','\\u003c')
})
