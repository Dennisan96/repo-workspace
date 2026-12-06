// Run the installed headless browser, then add a valid PNG ancillary chunk so
// the real MCP renderer produces a repeatable result above Codex's wire cap.
const {spawnSync}=require('node:child_process')
const {crc32}=require('node:zlib')
const run=spawnSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',process.argv.slice(2),{
  encoding:'utf8',maxBuffer:16*1024*1024,
})
if (run.status!==0) {
  process.stderr.write(run.stderr ?? String(run.error))
  process.exit(run.status ?? 1)
}
const result=/<script id="preview-result" type="application\/json">([^<]+)<\/script>/
process.stdout.write(run.stdout.replace(result,(script,json)=>{
  const output=JSON.parse(json)
  if (output.preview?.report.diagramId!=='large-preview') return script
  const png=Buffer.from(output.preview.png,'base64')
  const size=4.5*1024*1024-png.length-12
  const chunk=Buffer.alloc(size+12)
  chunk.writeUInt32BE(size)
  chunk.write('rwPd',4)
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4)
  output.preview.png=Buffer.concat([png.subarray(0,-12),chunk,png.subarray(-12)]).toString('base64')
  return script.replace(json,JSON.stringify(output))
}))
