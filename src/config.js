'use strict'
/**
 * Config handling.
 *  - config.json lives in DATA_DIR (default ./data), overridable via the DATA_DIR env var
 *  - all important values can also be provided via env vars (see .env.example)
 *  - accounts supplied through MC_ACCOUNTS_JSON are merged at runtime but never written to disk,
 *    so secrets from the environment are not duplicated into the config file
 */
const fs = require('fs')
const path = require('path')

function defaults () {
  return {
    server: { host: 'localhost', port: 25565, version: '1.20.1' },
    web: { port: 3000, password: '' },
    autoLogin: {
      enabled: true,
      command: '/login {password}',
      registerCommand: '/register {password} {password}',
      delayMs: 1500,
      maxRetries: 3,
      // Regexes tested against every incoming message (system messages
      // included) to decide when to send /login or /register. Defaults cover
      // common English, Chinese, Russian, Spanish and German variants.
      loginTrigger: '(?:\\/?log ?in|login|sign ?in|登录|登入|войти|войдите|вход|iniciar sesi[oó]n|entrar|einloggen|anmelden)',
      registerTrigger: '(?:\\/?register|not registered|please register|注册|登记|зарегистри|registriere|registrate|registrar)',
      loginSuccess: '(?:successfully logged in|logged in!|welcome back|you are now logged in)'
    },
    reconnect: { enabled: true, delayMs: 5000, maxRetries: 5 },
    // Auto-join gamemode loop (Hylex-style): the bot spawns in the LOBBY
    // (lobbyDimension, default overworld) and must reach the GAME server
    // (gameDimension, default the_end). Sends the /compass command, clicks
    // autoJoin.slot, retries every 5s — stops only once the dimension is the
    // game server's. If the server bounces it back to the lobby, restarts.
    autoJoin: { enabled: true, slot: 22, command: '/compass', gameDimension: 'the_end', lobbyDimension: 'overworld' },
    chatManager: { filters: [], muted: [], autoResponses: [], highlightMentions: true },
    accounts: []
  }
}

function isPlainObject (v) { return v && typeof v === 'object' && !Array.isArray(v) }

function mergeDeep (base, over) {
  const out = { ...base }
  for (const k of Object.keys(over || {})) {
    if (isPlainObject(base[k]) && isPlainObject(over[k])) out[k] = mergeDeep(base[k], over[k])
    else out[k] = over[k]
  }
  return out
}

class ConfigStore {
  constructor (env, logger) {
    this.logger = logger
    this.dataDir = path.resolve(env.DATA_DIR || path.join(process.cwd(), 'data'))
    fs.mkdirSync(this.dataDir, { recursive: true })
    this.file = path.join(this.dataDir, 'config.json')
    this.config = this._load()
    this._applyEnv(env)
  }

  _load () {
    if (fs.existsSync(this.file)) {
      try {
        return mergeDeep(defaults(), JSON.parse(fs.readFileSync(this.file, 'utf8')))
      } catch (e) {
        this.logger.error(`config.json is invalid (${e.message}) — using defaults`)
      }
    }
    return defaults()
  }

  _applyEnv (env) {
    const c = this.config
    if (env.MC_SERVER_HOST) c.server.host = env.MC_SERVER_HOST
    if (env.MC_SERVER_PORT) c.server.port = parseInt(env.MC_SERVER_PORT, 10) || c.server.port
    if (env.MC_VERSION !== undefined) {
      // MC_VERSION=false → auto-detect; anything else pins the protocol version
      c.server.version = (env.MC_VERSION && env.MC_VERSION !== 'false') ? env.MC_VERSION : false
    }
    if (env.PORT) c.web.port = parseInt(env.PORT, 10) || c.web.port
    if (env.WEB_PASSWORD) c.web.password = env.WEB_PASSWORD
    if (env.AUTO_LOGIN_CMD) c.autoLogin.command = env.AUTO_LOGIN_CMD
    if (env.AUTO_LOGIN_DELAY) c.autoLogin.delayMs = parseInt(env.AUTO_LOGIN_DELAY, 10) || c.autoLogin.delayMs
    if (env.RECONNECT_DELAY) c.reconnect.delayMs = parseInt(env.RECONNECT_DELAY, 10) || c.reconnect.delayMs
    if (env.RECONNECT_MAX_RETRIES !== undefined) c.reconnect.maxRetries = parseInt(env.RECONNECT_MAX_RETRIES, 10)
    if (env.AUTO_JOIN_SLOT) c.autoJoin.slot = parseInt(env.AUTO_JOIN_SLOT, 10)
    if (env.AUTO_JOIN_ENABLED !== undefined) c.autoJoin.enabled = env.AUTO_JOIN_ENABLED !== 'false'
    if (env.AUTO_JOIN_COMMAND) c.autoJoin.command = env.AUTO_JOIN_COMMAND
    if (env.AUTO_JOIN_LOBBY_DIM) c.autoJoin.lobbyDimension = env.AUTO_JOIN_LOBBY_DIM
    if (env.AUTO_JOIN_GAME_DIM) c.autoJoin.gameDimension = env.AUTO_JOIN_GAME_DIM
    if (env.MC_ACCOUNTS_JSON) {
      try {
        const list = JSON.parse(env.MC_ACCOUNTS_JSON)
        for (const a of list) {
          this.upsertAccount({
            name: a.name,
            password: a.password || '',
            mode: a.mode || 'offline',
            autostart: a.autostart !== false,
            _env: true
          })
        }
      } catch (e) {
        this.logger.error('MC_ACCOUNTS_JSON is not valid JSON: ' + e.message)
      }
    }
  }

  save () {
    // env-supplied accounts (marked _env) stay in memory only
    const clone = JSON.parse(JSON.stringify(this.config))
    clone.accounts = (clone.accounts || []).filter((a) => !a._env)
    for (const a of clone.accounts) delete a._env
    try {
      fs.writeFileSync(this.file, JSON.stringify(clone, null, 2))
    } catch (e) {
      this.logger.error(`Could not save config.json: ${e.message}`)
    }
  }

  getAccount (name) {
    return this.config.accounts.find((a) => a.name.toLowerCase() === String(name).toLowerCase())
  }

  upsertAccount ({ name, password = '', mode = 'offline', autostart = true, registered = false, _env = false }) {
    if (!name) throw new Error('Account name is required')
    const existing = this.getAccount(name)
    if (existing) {
      // env accounts never overwrite disk settings; they only register for this run
      if (!_env) {
        existing.password = password
        existing.mode = mode
        existing.autostart = autostart
      }
      if (_env) existing._env = true
      return existing
    }
    const acc = { name, password, mode, autostart, registered, _env }
    this.config.accounts.push(acc)
    if (!_env) this.save()
    return acc
  }

  removeAccount (name) {
    const i = this.config.accounts.findIndex((a) => a.name.toLowerCase() === String(name).toLowerCase())
    if (i === -1) return false
    this.config.accounts.splice(i, 1)
    this.save()
    return true
  }

  updateAccount (name, patch) {
    const acc = this.getAccount(name)
    if (!acc) throw new Error(`Unknown account "${name}"`)
    for (const k of ['password', 'mode', 'autostart', 'registered']) {
      if (patch[k] !== undefined) acc[k] = patch[k]
    }
    this.save()
    return acc
  }
}

module.exports = { ConfigStore, defaults }
