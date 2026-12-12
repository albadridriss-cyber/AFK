'use strict'
/**
 * Minimal logger: console + files.
 *   logs/connection.log → lifecycle, errors, auth, reconnects
 *   logs/chat.log       → every chat line seen by any account
 * Files live under DATA_DIR so they persist on cloud volumes.
 */
const fs = require('fs')
const path = require('path')

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }

function createLogger (dataDir, level = 'info') {
  const logDir = path.join(dataDir, 'logs')
  fs.mkdirSync(logDir, { recursive: true })

  const streams = {
    connection: fs.createWriteStream(path.join(logDir, 'connection.log'), { flags: 'a' }),
    chat: fs.createWriteStream(path.join(logDir, 'chat.log'), { flags: 'a' })
  }

  const minLevel = LEVELS[String(level).toLowerCase()] || LEVELS.info
  const stamp = () => new Date().toISOString()

  function write (stream, line) {
    try {
      // Backpressure guard: if the disk can't keep up (log floods), Node grows
      // the stream's internal buffer in memory — one of the amplifiers of the
      // old OOM. Drop the line instead of accumulating it.
      if (stream.writableNeedDrain) return
      stream.write(line + '\n')
    } catch (_) { /* ignore disk errors */ }
  }

  function emit (kind, text) {
    const line = `[${stamp()}] [${kind.toUpperCase()}] ${text}`
    write(streams.connection, line)
    if (kind === 'error') console.error(line)
    else if (kind === 'warn') console.warn(line)
    else if ((LEVELS[kind] || LEVELS.info) >= minLevel) console.log(line)
  }

  return {
    info: (t) => emit('info', t),
    warn: (t) => emit('warn', t),
    error: (t) => emit('error', t),
    debug: (t) => emit('debug', t),
    chat: (t) => write(streams.chat, `[${stamp()}] ${t}`)
  }
}

module.exports = { createLogger }
