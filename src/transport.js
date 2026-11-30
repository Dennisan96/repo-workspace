import {invoke as desktopInvoke} from '@tauri-apps/api/core'

export const browserMode = !('__TAURI_INTERNALS__' in window && window.__TAURI_INTERNALS__)
let connection
let sequence = 0

function connect() {
  if (connection) return connection
  connection = new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://' + location.host + '/api/workspace')
    const pending = new Map()
    ws.onopen = () => resolve({ws,pending})
    ws.onmessage = ({data}) => {
      const msg = JSON.parse(data)
      const request = pending.get(msg.id)
      if (!request) return
      pending.delete(msg.id)
      if ('error' in msg) request.reject(new Error(msg.error))
      else request.resolve(msg.result)
    }
    ws.onclose = ({reason}) => {
      connection = undefined
      const error = new Error(reason || 'Lost connection to the local workspace.')
      reject(error)
      for (const request of pending.values()) request.reject(error)
      pending.clear()
    }
  })
  return connection
}

export async function invoke(command, {sessionId, ...args}) {
  if (!browserMode) {
    if (command === 'choose_repo' || command === 'open_link' || command === 'copy_review') {
      return desktopInvoke(command, {sessionId, ...args})
    }
    return desktopInvoke('workspace_request', {sessionId, request:{command, args}})
  }
  if (command === 'open_link') {
    if (['http:', 'https:'].includes(new URL(args.url).protocol)) window.open(args.url, '_blank', 'noopener,noreferrer')
    return
  }
  const {ws,pending} = await connect()
  if (ws.readyState !== WebSocket.OPEN) throw new Error('The local workspace disconnected.')
  const id = ++sequence
  try {
    return await new Promise((resolve, reject) => {
      pending.set(id, {resolve,reject})
      ws.send(JSON.stringify({id, sessionId, request:{command, args}}))
    })
  } finally {
    pending.delete(id)
  }
}
