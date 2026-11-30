import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {build} from 'vite'

const input='<!-- diagram preview input -->'

export async function buildDiagramPreview(root) {
  const [{output}]=await build({
    root,configFile:false,logLevel:'error',
    build:{
      write:false,cssCodeSplit:false,
      lib:{entry:resolve(root,'src/diagram-headless.js'),name:'DiagramPreview',formats:['iife']},
    },
  })
  const script=output.find(item=>item.type==='chunk' && item.isEntry)?.code
  const styles=output.find(item=>item.type==='asset' && item.fileName.endsWith('.css'))?.source
  if (!script || !styles) throw new Error('Could not build the standalone diagram renderer.')
  const html=[
    '<!doctype html><html lang="en"><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; font-src data:; img-src data:">',
    '<title>Repo Workspace diagram preview</title>',
    '<style>'+styles+'</style><body>',
    input,'<script id="preview-result" type="application/json"></script>',
    '<script>'+script.replaceAll('</script','<\\/script')+'</script></body></html>',
  ].join('\n')
  const dist=join(root,'dist')
  const path=join(dist,'diagram-preview-shell.html')
  await mkdir(dist,{recursive:true})
  const existing=await readFile(path,'utf8').catch(()=>null)
  if (existing!==html) await writeFile(path,html)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  await buildDiagramPreview(fileURLToPath(new URL('..',import.meta.url)))
}
