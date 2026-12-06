import { defineConfig } from 'vite'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { WebSocketServer, WebSocket } from 'ws'
import { buildDiagramPreview } from './scripts/build-diagram-preview.mjs'

const loopback = '127.0.0.1'
const chatEvent = 'workspace-chat-update'
const chatReady = 'workspace-chat-ready'
const chatBacklog = 256 * 1024
const heartbeatMs = 5_000
const validSession = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)
const dataDir = process.env.REPO_WORKSPACE_WEB_DATA || join(homedir(),
  'Library', 'Application Support', 'org.repo-workspace.web')

function workspaceBridge() {
  let shutdown
  return {
    name: 'local-rust-workspace',
    async configureServer(server) {
      await buildDiagramPreview(server.config.root)
      const http = server.httpServer
      const credential = randomBytes(32).toString('hex')
      const protocol = 'repo-workspace'
      const sockets = new WebSocketServer({
        noServer: true, maxPayload: 16 * 1024 * 1024,
        handleProtocols: () => protocol,
      })
      const pending = new Map()
      const subscriptions = new Map()
      let backend, exited, hostEpoch, sequence = 0

      function flushMissed(ws, client) {
        for (const [key, frame] of client.missed) {
          if (ws.bufferedAmount >= chatBacklog) break
          ws.send(JSON.stringify({event:chatEvent, payload:frame}))
          client.missed.delete(key)
        }
      }

      function forwardChat(line, frame) {
        const catalog = frame.kind === 'invalidate' && frame.scope === 'catalog'
        const bytes = Buffer.byteLength(line)
        for (const [ws, client] of subscriptions) {
          if (ws.readyState !== WebSocket.OPEN || (!catalog && !client.sessions.has(frame.sessionId))) continue
          flushMissed(ws, client)
          if (ws.bufferedAmount + bytes <= chatBacklog) {
            ws.send(line)
            continue
          }
          const {v, sessionId, runId, hostEpoch, seq, durableRevision} = frame
          const missed = frame.kind === 'invalidate' && bytes <= chatBacklog ? frame : {
            v, sessionId, runId, hostEpoch, seq, durableRevision, kind:'invalidate', scope:'snapshot',
          }
          client.missed.set(catalog ? 'catalog' : sessionId + ':' + missed.scope, missed)
          flushMissed(ws, client)
        }
      }

      const drain = setInterval(() => {
        for (const [ws, client] of subscriptions) {
          if (ws.readyState === WebSocket.OPEN) flushMissed(ws, client)
        }
      }, 50)
      const heartbeat = setInterval(() => {
        for (const [ws, client] of subscriptions) {
          if (ws.readyState !== WebSocket.OPEN) continue
          if (!client.alive) {
            ws.terminate()
            continue
          }
          client.alive = false
          ws.ping()
          if (hostEpoch && ws.bufferedAmount < chatBacklog) {
            ws.send(JSON.stringify({event:chatReady, hostEpoch}))
          }
        }
      }, heartbeatMs)

      function localHost(req) {
        const host = loopback + ':' + http.address().port
        return req.socket.remoteAddress === loopback && req.headers.host === host ? host : null
      }

      server.middlewares.use((req, res, next) => {
        if (req.url !== '/api/workspace-credentials') return next()
        const host = localHost(req)
        res.setHeader('Cache-Control', 'no-store')
        if (req.method !== 'GET' || !host || req.headers['x-workspace-client'] !== '1' ||
            (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host)) {
          res.writeHead(403).end()
          return
        }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({credential}))
      })

      function startHost() {
        const child = spawn('cargo', ['run', '--quiet', '--manifest-path', 'src-tauri/Cargo.toml',
          '--bin', 'repo-workspace', '--', '--web-stdio', dataDir],
          {cwd:server.config.root, stdio:['pipe', 'pipe', 'inherit']})
        backend = child
        exited = new Promise(resolve => child.once('close', resolve))
        const failed = () => {
          if (backend !== child) return
          backend = undefined
          hostEpoch = undefined
          child.stdin.destroy()
          pending.clear()
          for (const ws of sockets.clients) ws.close(1011, 'The local workspace host stopped.')
        }
        child.once('error', failed)
        child.stdin.on('error', failed)
        child.once('close', failed)
        const lines = createInterface({input:child.stdout})
        lines.on('line', line => {
          let message
          try { message = JSON.parse(line) } catch { failed(); return }
          if (child !== backend) return
          if (message.event === chatEvent) {
            forwardChat(line, message.payload)
            return
          }
          if (message.event === chatReady) {
            hostEpoch = message.hostEpoch
            for (const ws of sockets.clients) {
              if (ws.readyState === WebSocket.OPEN) ws.send(line)
            }
            return
          }
          if (message.event==='workspace-artifact-update') {
            for (const ws of sockets.clients) {
              if (ws.readyState===WebSocket.OPEN) ws.send(line)
            }
            return
          }
          const route = pending.get(message.id)
          if (!route) return
          pending.delete(message.id)
          if (route.ws.readyState === WebSocket.OPEN) {
            route.ws.send(JSON.stringify({...message, id:route.id}))
          }
        })
        return child
      }

      http.on('upgrade', (req, socket, head) => {
        if (req.url !== '/api/workspace') return
        const host = localHost(req)
        const protocols = req.headers['sec-websocket-protocol']?.split(',').map(value=>value.trim())
        if (!host || req.headers.origin !== 'http://' + host ||
            protocols?.length !== 2 || protocols[0] !== protocol || protocols[1] !== 'auth.' + credential) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        sockets.handleUpgrade(req, socket, head, ws => {
          const child = backend || startHost()
          const client = {sessions:new Set(), missed:new Map(), alive:true}
          subscriptions.set(ws, client)
          if (hostEpoch) ws.send(JSON.stringify({event:chatReady, hostEpoch}))
          ws.on('pong', () => { client.alive = true })
          ws.on('error', () => ws.terminate())
          ws.on('message', data => {
            let message
            try { message = JSON.parse(data) } catch { /* rejected below */ }
            if (message?.type === 'subscribe_chat' || message?.type === 'unsubscribe_chat') {
              const {sessionId} = message
              if (!validSession(sessionId)) {
                ws.close(1007, 'Invalid chat session')
                return
              }
              if (message.type === 'subscribe_chat') {
                if (client.sessions.size >= 64 && !client.sessions.has(sessionId)) {
                  ws.close(1008, 'Too many chat subscriptions')
                  return
                }
                client.sessions.add(sessionId)
              } else {
                client.sessions.delete(sessionId)
                for (const key of client.missed.keys()) {
                  if (key.startsWith(sessionId + ':')) client.missed.delete(key)
                }
              }
              return
            }
            if (!Number.isSafeInteger(message?.id) || !message.request) {
              ws.close(1007, 'Invalid workspace message')
              return
            }
            if (child !== backend || !child.stdin.writable) {
              ws.close(1011, 'The local workspace host stopped.')
              return
            }
            if (message.request.command === 'chat_stream_replay' && !client.sessions.has(message.sessionId)) {
              ws.send(JSON.stringify({id:message.id, error:'Subscribe to the chat before requesting replay.'}))
              return
            }
            // Different pages start numbering at one. Only the originating socket gets its reply.
            const id = ++sequence
            pending.set(id, {ws, id:message.id})
            child.stdin.write(JSON.stringify({...message, id}) + '\n')
          })
          ws.once('close', () => {
            subscriptions.delete(ws)
            for (const [id, route] of pending) if (route.ws === ws) pending.delete(id)
          })
        })
      })
      shutdown = async () => {
        clearInterval(drain)
        clearInterval(heartbeat)
        for (const ws of sockets.clients) ws.terminate()
        sockets.close()
        backend?.stdin.end()
        await exited
      }
    },
    async closeBundle() { await shutdown?.() },
  }
}

export default defineConfig({
  server: {
    host: loopback, port: 5173, strictPort: true, cors: false,
    headers: { 'X-Frame-Options': 'DENY' },
    watch: { ignored: ['**/src-tauri/target/**', '**/src-tauri/gen/**'] },
  },
  plugins: [workspaceBridge()],
})
