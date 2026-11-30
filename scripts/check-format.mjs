import {readdir,readFile} from 'node:fs/promises'
import {join} from 'node:path'

const paths=['src','tests','scripts','.github/workflows']
const files=['index.html','package.json','tsconfig.json','vite.web.config.js']
const codeFile=/\.(?:[cm]?js|css|html|json|yml)$/

for (const path of paths) {
  const entries=await readdir(path,{withFileTypes:true,recursive:true})
  for (const entry of entries) {
    if (entry.isFile() && codeFile.test(entry.name)) files.push(join(entry.parentPath,entry.name))
  }
}

for (const file of files.sort()) {
  const source=await readFile(file,'utf8')
  if (source.includes('\r') || (source && !source.endsWith('\n'))) {
    console.error(file+' must use LF line endings and end with a newline.')
    process.exitCode=1
  }
  for (const [index,line] of source.split('\n').entries()) {
    const issue=/[ \t]+$/.test(line) ? 'trailing whitespace' : /^ *\t/.test(line) ? 'tab indentation' : ''
    if (!issue) continue
    console.error(file+':'+(index+1)+' '+issue)
    process.exitCode=1
  }
}
