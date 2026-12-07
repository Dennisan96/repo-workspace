import {invoke as desktopInvoke} from '@tauri-apps/api/core'
import {listen} from '@tauri-apps/api/event'

export const browserMode = !('__TAURI_INTERNALS__' in window && window.__TAURI_INTERNALS__)
const artifactEvent='workspace-artifact-update'
const chatEvent='workspace-chat-update'
const artifactListeners=new Set()
/** @type {Set<(frame: ChatFrame) => void>} */
const chatListeners=new Set()
/** @type {Set<string>} */
const chatSessions=new Set()
let connection
/** @type {WebSocket | undefined} */
let socket
let sequence = 0
let generation = 0
/** @type {string | null} */
let hostEpoch = null
let connected = false
let desktopListener
/** @type {ReturnType<typeof setTimeout> | undefined} */
let reconnectTimer, heartbeatTimer

/** @typedef {{hostEpoch: string, runId: string, throughSeq: number}} ChatCursor */
/** @typedef {{type:'upsertItem',item:Record<string,unknown>,beforeId?:string}|{type:'appendText',itemId:string,text:string}} ChatOp */
/** @typedef {{v:1,sessionId:string,runId:string|null,hostEpoch:string,seq:number,durableRevision:number}} ChatEnvelope */
/** @typedef {ChatEnvelope & ({kind:'delta',ops:ChatOp[]}|{kind:'checkpoint',baseRevision:number,throughSeq:number,ops:ChatOp[],turn?:object|null,unreadCompletion?:{id:number,runId:string},chat?:Record<string,unknown>}|{kind:'invalidate',scope:'snapshot'|'catalog'}|{kind:'invalidate',scope:'draft',draftVersion:string}|{kind:'invalidate',scope:'followup',followup:object|null,queue:object[],queuePausedReason:string|null})} ChatFrame */

function notifyArtifacts(revision) {
  for (const listener of artifactListeners) listener(revision)
}

export async function subscribeArtifactUpdates(listener) {
  if (!browserMode) return listen(artifactEvent,({payload})=>listener(payload))
  artifactListeners.add(listener)
  return ()=>artifactListeners.delete(listener)
}

/** @param {ChatFrame} frame */
function notifyChat(frame) {
  if (frame.v !== 1 || (frame.hostEpoch !== hostEpoch && browserMode)) return
  if (frame.kind === 'invalidate' && frame.scope === 'catalog' || chatSessions.has(frame.sessionId)) {
    for (const listener of chatListeners) {
      try { listener(frame) } catch (error) { console.error(error) }
    }
  }
}

function sendChatControl(ws, type, sessionId) {
  ws.send(JSON.stringify({type,sessionId}))
}

function reconnectChat() {
  if (reconnectTimer || !browserMode || !(chatListeners.size || chatSessions.size)) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined
    if (chatListeners.size || chatSessions.size) void connect().catch(reconnectChat)
  }, 500)
}

/** @param {(frame: ChatFrame) => void} handler @returns {Promise<() => void>} */
export async function subscribeChatUpdates(handler) {
  chatListeners.add(handler)
  if (browserMode) {
    void connect().catch(reconnectChat)
  } else {
    desktopListener ??= listen(chatEvent, ({payload}) => notifyChat(/** @type {ChatFrame} */ (payload)))
      .catch(error => { desktopListener = undefined; throw error })
    try {
      await desktopListener
      connected = true
    } catch (error) {
      chatListeners.delete(handler)
      throw error
    }
  }
  return () => { chatListeners.delete(handler) }
}

/** @param {string} sessionId @returns {Promise<void>} */
export async function subscribeChatSession(sessionId) {
  const added = !chatSessions.has(sessionId)
  chatSessions.add(sessionId)
  if (browserMode) {
    try {
      if (socket?.readyState === WebSocket.OPEN) {
        if (added && hostEpoch !== null) sendChatControl(socket, 'subscribe_chat', sessionId)
      } else {
        await connect() // The readiness message installs queued subscriptions.
      }
    } catch (error) {
      reconnectChat()
      throw error
    }
  }
}

/** @param {string} sessionId */
export function unsubscribeChatSession(sessionId) {
  if (chatSessions.delete(sessionId) && socket?.readyState === WebSocket.OPEN && hostEpoch !== null) {
    sendChatControl(socket, 'unsubscribe_chat', sessionId)
  }
}

export function getChatStreamState() {
  return {connected, healthy:connected && (!browserMode || hostEpoch !== null), generation, hostEpoch}
}

/** @param {string} sessionId @param {ChatCursor | null} cursor @param {number} revision
 * @returns {Promise<{hostEpoch:string,frames:ChatFrame[]}>}
 */
export async function replayChatUpdates(sessionId, cursor, revision) {
  const launchedAt = generation
  const result = await invoke('chat_stream_replay', {sessionId,cursor,revision})
  if (!browserMode && launchedAt === generation) hostEpoch = result.hostEpoch
  return result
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
    socket = ws
    const pending = new Map()
    ws.onopen = () => {
      if (socket !== ws) return
      generation++
      connected = true
      resolve({ws,pending})
      notifyArtifacts()
    }
    ws.onmessage = ({data}) => {
      if (socket !== ws) return
      let msg
      try { msg = JSON.parse(data) } catch { ws.close(); return }
      if (msg.event === 'workspace-chat-ready') {
        if (typeof msg.hostEpoch !== 'string' || !msg.hostEpoch || !connected) return
        if (hostEpoch !== msg.hostEpoch) {
          if (hostEpoch !== null) generation++
          // A bridge without chat support can still serve ordinary commands.
          for (const sessionId of chatSessions) sendChatControl(ws, 'subscribe_chat', sessionId)
          hostEpoch = msg.hostEpoch
        }
        clearTimeout(heartbeatTimer)
        heartbeatTimer = setTimeout(() => {
          if (socket !== ws) return
          hostEpoch = null
          connected = false
          ws.close()
        }, 16_000)
        return
      }
      if (msg.event === chatEvent) {
        notifyChat(msg.payload)
        return
      }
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
      if (socket === ws) {
        socket = undefined
        connection = undefined
        connected = false
        hostEpoch = null
        clearTimeout(heartbeatTimer)
        reconnectChat()
      }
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
