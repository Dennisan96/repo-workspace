import {Terminal} from '@xterm/xterm'

/** @param {string} screen */
export async function decodeArchivedScreen(screen) {
  const terminal=new Terminal({cols:200,rows:50,scrollback:10000})
  try {
    await new Promise(resolve=>terminal.write(screen,()=>resolve(undefined)))
    const buffer=terminal.buffer.active
    const lines=Array.from({length:buffer.length},(_,index)=>buffer.getLine(index)?.translateToString(true) ?? '')
    return lines.join('\n').trim()
  } finally {
    terminal.dispose()
  }
}
