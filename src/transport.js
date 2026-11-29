import { Channel, invoke as desktopInvoke } from '@tauri-apps/api/core'

export const browserMode = !window.__TAURI_INTERNALS__
let connection
let sequence = 0
const pending = new Map()
const streams = new Map()

function connect() {
  if (connection) return connection
  connection = new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://' + location.host + '/api/workspace')
    ws.onopen = () => resolve(ws)
    ws.onmessage = ({data}) => {
      const msg = JSON.parse(data)
      if ('channel' in msg) {
        streams.get(msg.channel)?.receive(msg.event)
        if (msg.event.ended) streams.delete(msg.channel)
        return
      }
      const req = pending.get(msg.id)
      if (!req) return
      pending.delete(msg.id)
      if ('error' in msg) {
        streams.delete(msg.id)
        req.reject(new Error(msg.error))
      } else req.resolve(msg.result)
    }
    ws.onclose = ({reason}) => {
      const error = new Error(reason || 'Lost connection to the local backend. Reload the page to reconnect.')
      reject(error)
      for (const req of pending.values()) req.reject(error)
      pending.clear()
      const listeners = [...streams.values()]
      streams.clear()
      for (const stream of listeners) stream.receive({ended:true, error:error.message})
      // A fresh backend needs the page to restore its folder bindings first.
    }
  })
  return connection
}

export async function invoke(command, {sessionId, events, ...args}) {
  if (!browserMode) {
    if (command === 'start') return desktopInvoke(command, {sessionId, ...args, events:new Channel(events)})
    if (command === 'choose_repo' || command === 'open_link' || command === 'copy_review') return desktopInvoke(command, {sessionId, ...args})
    return desktopInvoke('workspace_request', {sessionId, request:{command, args}})
  }
  if (command === 'open_link') {
    if (['http:', 'https:'].includes(new URL(args.url).protocol)) window.open(args.url, '_blank', 'noopener,noreferrer')
    return
  }
  const ws = await connect()
  if (ws.readyState !== WebSocket.OPEN) throw new Error('The backend disconnected. Reload to reconnect.')
  const id = ++sequence
  if (events) streams.set(id, {runId:args.runId, receive:events})
  try {
    return await new Promise((resolve, reject) => {
      pending.set(id, {resolve, reject})
      ws.send(JSON.stringify({id, sessionId, request:{command, args}}))
    })
  } finally {
    pending.delete(id)
    if (command === 'stop_harness') {
      for (const [key, stream] of streams) if (stream.runId === args.runId) streams.delete(key)
    }
  }
}
