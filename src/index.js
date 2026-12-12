'use strict'
/**
 * Alt Manager — entry point.
 * Boots: .env → config → logger → bot manager → web GUI/WebSocket server → CLI → auto-connect.
 * Designed to run headlessly on Railway / Render / Fly.io / Replit:
 *   • binds to 0.0.0.0:$PORT   • reads secrets from env vars / DATA_DIR volume
 *   • reconnects every account automatically on startup
 */
const fs = require('fs')
const path = require('path')
const { ConfigStore } = require('./config')
const { createLogger } = require('./logger')
const { BotManager } = require('./botManager')
const { startWeb } = require('./server/web')
const { startCli } = require('./cli')

const env = process.env

// Last-resort handlers: log instead of crashing on a stray disconnect error.
process.on('unhandledRejection', (err) =>
  console.error('[unhandledRejection]', err && (err.stack || err.message || err)))
process.on('uncaughtException', (err) =>
  console.error('[uncaughtException]', err && (err.stack || err.message || err)))

/** Tiny .env loader (no dependency needed). Existing process env wins. */
function loadDotEnv () {
  try {
    const p = path.join(process.cwd(), '.env')
    if (!fs.existsSync(p)) return
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
      if (m && !line.trim().startsWith('#') && env[m[1]] === undefined) {
        env[m[1]] = m[2].replace(/^["']|["']$/g, '')
      }
    }
  } catch (_) { /* ignore */ }
}

async function main () {
  loadDotEnv()

  // The web module is created after the manager, so events are routed through
  // this hub which is wired up once the server is listening.
  const hub = { broadcast: () => {} }

  // Bootstrap console logger (swapped for the real file logger below).
  const bootLogger = { info: (t) => console.log(t), warn: (t) => console.warn(t), error: (t) => console.error(t) }
  const store = new ConfigStore(env, bootLogger)
  const logger = createLogger(store.dataDir, env.LOG_LEVEL || 'info')
  store.logger = logger // config store now logs to files too

  logger.info(`Alt Manager starting — data dir: ${store.dataDir}`)

  const manager = new BotManager({ store, logger, broadcast: (msg) => hub.broadcast(msg) })

  const web = await startWeb({
    port: store.config.web.port,
    password: store.config.web.password,
    manager,
    store,
    logger
  })
  hub.broadcast = web.broadcast

  if (env.DISABLE_CLI === 'true') {
    logger.info('CLI disabled (DISABLE_CLI=true) — use the web GUI')
  } else if (!process.stdin.isTTY) {
    logger.info('No interactive terminal — CLI disabled, use the web GUI')
  } else {
    let closing = false
    startCli({
      manager,
      store,
      logger,
      onShutdown: async () => {
        if (closing) return
        closing = true
        await manager.stopAll()
        try { web.server.close() } catch (_) {}
        process.exit(0)
      }
    })
  }

  if (env.AUTO_CONNECT !== 'false') {
    manager.boot({ staggerMs: parseInt(env.AUTO_CONNECT_STAGGER_MS, 10) || 3000 })
  } else {
    logger.info('AUTO_CONNECT=false — connect accounts manually via the GUI or /connect')
  }

  let closing = false
  const shutdown = async (signal) => {
    if (closing) return
    closing = true
    logger.info(`${signal} received — disconnecting all accounts…`)
    await manager.stopAll()
    try { web.server.close() } catch (_) {}
    process.exit(0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((err) => {
  console.error('Fatal startup error:', err && (err.stack || err.message || err))
  process.exit(1)
})
