import { defineConfig } from 'vite'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { WebSocketServer, WebSocket } from 'ws'

const loopback = '127.0.0.1'
const dataDir = process.env.REPO_WORKSPACE_WEB_DATA || join(homedir(),
  'Library', 'Application Support', 'org.repo-workspace.web')

export default defineConfig({
  server: {
    host: loopback, port: 5173, strictPort: true, cors: false,
    headers: { 'X-Frame-Options': 'DENY' },
    watch: { ignored: ['**/src-tauri/target/**', '**/src-tauri/gen/**'] },
  },
  plugins: [{
    name: 'local-rust-workspace',
    configureServer(server) {
      const http = server.httpServer
      const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 })
      http.on('upgrade', (req, socket, head) => {
        if (req.url !== '/api/workspace') return
        const host = loopback + ':' + http.address().port
        if (req.socket.remoteAddress !== loopback || req.headers.host !== host ||
            req.headers.origin !== 'http://' + host) {
          socket.destroy()
          return
        }
        sockets.handleUpgrade(req, socket, head, ws => {
          // Each page owns the Rust process running its sessions. Cargo checks
          // for backend edits each time a new page connects, including reloads.
          const backend = spawn('cargo', ['run', '--quiet', '--manifest-path',
            'src-tauri/Cargo.toml', '--bin', 'repo-workspace', '--', '--web-stdio', dataDir],
            { cwd: server.config.root, stdio: ['pipe', 'pipe', 'inherit'] })
          const lines = createInterface({ input: backend.stdout })
          lines.on('line', line => {
            if (ws.readyState === WebSocket.OPEN) ws.send(line)
          })
          const failed = () => ws.close(1011, 'Rust backend stopped. Check the dev server terminal and reload.')
          backend.once('error', failed)
          backend.stdin.on('error', failed)
          backend.once('exit', failed)
          ws.on('error', () => ws.terminate())
          ws.on('message', data => {
            // Re-encode each request as exactly one stdio message.
            try { backend.stdin.write(JSON.stringify(JSON.parse(data)) + '\n') }
            catch { ws.close(1007, 'Invalid workspace message') }
          })
          ws.once('close', () => backend.stdin.end())
        })
      })
      http.on('close', () => {
        for (const ws of sockets.clients) ws.terminate()
        sockets.close()
      })
    },
  }],
})
