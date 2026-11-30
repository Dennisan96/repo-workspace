import {invoke as desktopInvoke} from '@tauri-apps/api/core'
import {listen} from '@tauri-apps/api/event'

export const browserMode = !('__TAURI_INTERNALS__' in window && window.__TAURI_INTERNALS__)
const artifactEvent='workspace-artifact-update'
const artifactListeners=new Set()
let connection
let sequence = 0

function notifyArtifacts(revision) {
  for (const listener of artifactListeners) listener(revision)
}

export async function subscribeArtifactUpdates(listener) {
  if (!browserMode) return listen(artifactEvent,({payload})=>listener(payload))
  artifactListeners.add(listener)
  return ()=>artifactListeners.delete(listener)
}

function connect() {
  if (connection) return connection
  const attempt = openConnection()
  connection = attempt
  attempt.catch(()=> {
    if (connection === attempt) connection = undefined
  })
  return attempt
}

async function openConnection() {
  const response = await fetch('/api/workspace-credentials', {
    headers: {'X-Workspace-Client': '1'},
    cache: 'no-store',
  })
  if (!response.ok) throw new Error('Could not connect to the local workspace.')
  const {credential} = await response.json()
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://' + location.host + '/api/workspace',
      ['repo-workspace', 'auth.' + credential])
    const pending = new Map()
    ws.onopen = () => {
      resolve({ws,pending})
      notifyArtifacts()
    }
    ws.onmessage = ({data}) => {
      const msg = JSON.parse(data)
      if (msg.event===artifactEvent) {
        notifyArtifacts(msg.revision)
        return
      }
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
