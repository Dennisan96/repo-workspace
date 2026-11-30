import { defineConfig } from 'vite'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { WebSocketServer, WebSocket } from 'ws'
import { buildDiagramPreview } from './scripts/build-diagram-preview.mjs'

const loopback = '127.0.0.1'
const dataDir = process.env.REPO_WORKSPACE_WEB_DATA || join(homedir(),
  'Library', 'Application Support', 'org.repo-workspace.web')

function workspaceBridge() {
  let shutdown
  return {
    name: 'local-rust-workspace',
    async configureServer(server) {
      await buildDiagramPreview(server.config.root)
      const http = server.httpServer
      const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 })
      const pending = new Map()
      let backend, exited, sequence = 0

      function startHost() {
        const child = spawn('cargo', ['run', '--quiet', '--manifest-path', 'src-tauri/Cargo.toml',
          '--bin', 'repo-workspace', '--', '--web-stdio', dataDir],
          {cwd:server.config.root, stdio:['pipe', 'pipe', 'inherit']})
        backend = child
        exited = new Promise(resolve => child.once('close', resolve))
        const failed = () => {
          if (backend !== child) return
          backend = undefined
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
        const host = loopback + ':' + http.address().port
        if (req.socket.remoteAddress !== loopback || req.headers.host !== host ||
            req.headers.origin !== 'http://' + host) {
          socket.destroy()
          return
        }
        sockets.handleUpgrade(req, socket, head, ws => {
          const child = backend || startHost()
          ws.on('error', () => ws.terminate())
          ws.on('message', data => {
            let message
            try { message = JSON.parse(data) } catch { /* rejected below */ }
            if (!Number.isSafeInteger(message?.id) || !message.request) {
              ws.close(1007, 'Invalid workspace message')
              return
            }
            if (child !== backend || !child.stdin.writable) {
              ws.close(1011, 'The local workspace host stopped.')
              return
            }
            // Different pages start numbering at one. Only the originating socket gets its reply.
            const id = ++sequence
            pending.set(id, {ws, id:message.id})
            child.stdin.write(JSON.stringify({...message, id}) + '\n')
          })
          ws.once('close', () => {
            for (const [id, route] of pending) if (route.ws === ws) pending.delete(id)
          })
        })
      })
      shutdown = async () => {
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
