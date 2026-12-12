'use strict'
/**
 * Web server + WebSocket hub (cloud-first).
 *   GET  /health     → 200 OK  (Railway health checks)
 *   GET  /api/state  → JSON snapshot (requires ?key= when WEB_PASSWORD is set)
 *   GET  /           → web GUI (static files from /public)
 *   WebSocket on the same port → live events + commands
 * Binds to 0.0.0.0 so it works on Railway / Render / Fly.io / Replit.
 */
const http = require('http')
const fs = require('fs')
const path = require('path')
const { WebSocketServer } = require('ws')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
}

function startWeb ({ port, password, manager, store, logger }) {
  const publicDir = path.join(__dirname, '..', '..', 'public')
  const clients = new Set()

  const checkKey = (url) => !password || url.searchParams.get('key') === password

  function snapshot () {
    return {
      type: 'snapshot',
      selected: manager.selected,
      server: { ...store.config.server },
      chatManager: { ...store.config.chatManager },
      accounts: manager.status()
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    try {
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('OK')
        return
      }
      if (url.pathname === '/api/state') {
        if (!checkKey(url)) { res.writeHead(401, { 'content-type': 'text/plain' }); res.end('unauthorized'); return }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(snapshot()))
        return
      }
      // Static files (path-traversal safe)
      let file = url.pathname === '/' ? '/index.html' : url.pathname
      const abs = path.join(publicDir, path.normalize(file).replace(/^([/\\])+/, ''))
      if (!abs.startsWith(publicDir)) { res.writeHead(403); res.end(); return }
      fs.readFile(abs, (err, data) => {
        if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return }
        res.writeHead(200, { 'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream' })
        res.end(data)
      })
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('error: ' + e.message)
    }
  })

  const sendTo = (ws, msg) => {
    if (ws.readyState === 1) { try { ws.send(JSON.stringify(msg)) } catch (_) {} }
  }

  const broadcast = (msg) => {
    const s = JSON.stringify(msg)
    for (const c of clients) {
      if (c.readyState === 1) { try { c.send(s) } catch (_) {} }
    }
  }

  const broadcastState = () => broadcast(snapshot())

  async function handleMessage (msg, ws) {
    const m = msg || {}
    let result = { ok: true, message: '' }
    switch (m.type) {
      case 'selectAccount': result.message = `selected ${manager.select(m.name)}`; break
      case 'addAccount': result.message = `added ${manager.addAccount(m).name}`; broadcastState(); break
      case 'removeAccount': manager.removeAccount(m.name); result.message = `removed ${m.name}`; broadcastState(); break
      case 'updateAccount': manager.updateAccount(m.name, m.patch || {}); result.message = `updated ${m.name}`; broadcastState(); break
      case 'connect': await manager.connect(m.name); result.message = `${m.name}: connecting`; break
      case 'disconnect': manager.disconnect(m.name); result.message = `${m.name}: stopped`; break
      case 'reconnect': result.message = await manager.reconnect(m.name); break
      case 'chat': await manager.sendChat(m.text, m.account); result.message = 'sent'; break
      case 'command': await manager.sendCommand(m.command, m.account); result.message = 'sent'; break
      case 'broadcast': await manager.broadcastChat(m.text); result.message = 'broadcast sent'; break
      case 'broadcastCommand': await manager.broadcastCommand(m.command); result.message = 'broadcast sent'; break
      case 'hotbarSelect': { const s = manager.selectHotbar(m.slot, m.account); result.message = `hotbar slot ${s} selected`; break }
      case 'useSlot': await manager.useHotbarSlot(m.slot, m.account); result.message = `used hotbar slot ${m.slot}`; break
      case 'click': await manager.clickWindowSlot(m.slot, m.action, m.account); result.message = `clicked slot ${m.slot} (${m.action || 'left'})`; break
      case 'quickCraft': await manager.quickCraft(m.slots || [], m.right, m.account); result.message = `quick-crafted ${(m.slots || []).length} slot(s)`; break
      case 'closeWindow': manager.closeWindow(m.account); result.message = 'window closed'; break
      case 'getState': sendTo(ws, snapshot()); return
      default: throw new Error(`Unknown message type "${m.type}"`)
    }
    sendTo(ws, { type: 'result', action: m.type, ...result })
  }

  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://localhost')
    if (!checkKey(url)) { ws.close(4001, 'unauthorized'); return }
    clients.add(ws)
    sendTo(ws, snapshot())
    ws.on('message', (raw) => {
      let msg
      try { msg = JSON.parse(String(raw)) } catch (_) { return }
      handleMessage(msg, ws).catch((e) =>
        sendTo(ws, { type: 'result', ok: false, action: msg && msg.type, message: e.message }))
    })
    ws.on('close', () => clients.delete(ws))
    ws.on('error', () => clients.delete(ws))
  })

  return new Promise((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      logger.info(`Web GUI + WebSocket listening on 0.0.0.0:${port}${password ? ' (password protected)' : ' — set WEB_PASSWORD to protect it!'}`)
      resolve({ server, broadcast, port })
    })
  })
}

module.exports = { startWeb }
