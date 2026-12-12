'use strict'
/**
 * BotController — wraps a single Mineflayer bot and adds everything the spec needs:
 *   • account auth: offline (cracked) or Microsoft Java Edition via the device-code flow
 *     (device code is printed to the console, logs and the web GUI — works headlessly)
 *   • auto-login for AuthMe/LoginSecurity-style servers (/login and /register)
 *   • auto-reconnect with delay + retry limit, never looping on bans
 *   • chat pipeline: classification (system/player/whisper/error), filters, mutes,
 *     username-mention highlighting and rate-limited auto-responses
 *   • hotbar control and full window/inventory clicking (pickup, quick-move, swap,
 *     throw, grab-all and drag "paint" quick-craft), matching the vanilla protocol
 */
const EventEmitter = require('events')
const path = require('path')
const mineflayer = require('mineflayer')

const CHAT_CHUNK = 256 // vanilla chat limit

/** Max inventory/view broadcasts per bot (the GUI stays live at ~10/s). */
const INV_BROADCAST_MS = 100

/** Delay between "select hotbar slot" and "use item" — the server must apply
 * the held-item switch before the right-click lands on the compass
 * (Hylex recipe: select → ~350ms → right-click). */
const USE_AFTER_SELECT_DELAY = 350

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Window-click actions → (mouseButton, mode) pairs. See "Click Container" on the protocol wiki. */
const CLICK_ACTIONS = {
  left: { button: 0, mode: 0 },      // PICKUP: take/place stack
  right: { button: 1, mode: 0 },     // PICKUP with right button: split / place one
  shift: { button: 0, mode: 1 },     // QUICK_MOVE (shift-click)
  middle: { button: 2, mode: 3 },    // middle click: grab a full stack / clone
  throw: { button: 0, mode: 4 },     // drop one item
  throwStack: { button: 1, mode: 4 } // drop whole stack
}

function parseClickAction (action) {
  if (!action) return CLICK_ACTIONS.left
  const key = String(action).toLowerCase()
  if (CLICK_ACTIONS[key]) return CLICK_ACTIONS[key]
  if (key.startsWith('swap')) {
    const n = parseInt(key.split(':')[1], 10)
    if (n >= 0 && n <= 8) return { button: n, mode: 2 } // SWAP with hotbar slot n
  }
  throw new Error(`Unknown click action "${action}" (left|right|shift|middle|throw|throwStack|swap:<0-8>)`)
}

/**
 * Sanitize a window title for the frontend:
 *  • parse any chat-component shape (parseMcText)
 *  • strip § color codes and non-printable / private-use characters
 *    (1.8.9 custom menus often contain stray control bytes and
 *    private-plane "font icon" glyphs that render as garbage)
 *  • fall back to "Server Menu" when nothing readable remains
 */
function cleanWindowTitle (raw) {
  const text = parseMcText(raw)
  if (!text) return 'Server Menu'
  const cleaned = text
    .replace(/§[0-9a-fk-or]/gi, '')
    // control chars, DEL/C1 controls, private-use area (custom menu glyphs), non-characters
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\uE000-\uF8FF\uFFF0-\uFFFE]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || cleaned.length < 3) return 'Server Menu'
  return cleaned
}

/**
 * Convert any Minecraft chat component to plain text — handles ChatMessage
 * instances, raw component objects ({text, extra, translate, key}), JSON
 * strings and § codes. Returns '' for unparsable input.
 */
function parseMcText (component, depth = 0) {
  try {
    if (component == null || depth > 8) return ''
    if (typeof component === 'string') {
      const t = component.trim()
      if ((t.startsWith('{') || t.startsWith('[')) && depth < 8) {
        try { return parseMcText(JSON.parse(t), depth + 1) } catch (_) { /* plain string */ }
      }
      return stripCodes(component)
    }
    if (typeof component === 'number' || typeof component === 'boolean') return String(component)
    if (Array.isArray(component)) {
      return component.map((c) => parseMcText(c, depth + 1)).filter(Boolean).join('')
    }
    if (typeof component === 'object') {
      // ChatMessage-like: try toString() first (rejects "[object Object]")
      if (typeof component.toString === 'function') {
        const s = component.toString()
        if (typeof s === 'string' && s !== '[object Object]') {
          const t = parseMcText(s, depth + 1)
          if (t) return t
        }
      }
      // Raw component object: { text, extra, translate, with, key, fallback }
      let out = ''
      if (component.text != null) out += parseMcText(component.text, depth + 1)
      if (!out && component.translate != null) {
        out += parseMcText(component.translate, depth + 1)
        if (Array.isArray(component.with)) {
          out += component.with.map((w) => parseMcText(w, depth + 1)).join('')
        }
      }
      if (!out && component.key != null) {
        out += parseMcText(component.fallback != null ? component.fallback : component.key, depth + 1)
      }
      if (Array.isArray(component.extra)) {
        out += component.extra.map((w) => parseMcText(w, depth + 1)).join('')
      }
      // NOTE: no .trim() here — child components may carry intentional
      // leading/trailing spaces ("+3 Strength " + "(1:30)").
      out = stripCodes(out)
      if (out) return out
    }
  } catch (_) { /* never let text parsing break the inventory view */ }
  return ''
}

function escapeRegex (s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

const stripCodes = (s) => String(s).replace(/§[0-9a-fk-or]/gi, '')

/** Human-readable error text (some net errors have an empty .message). */
function describeError (err) {
  if (!err) return 'unknown error'
  if (err.message) return err.message
  if (err.code) return `${err.code} (${err.constructor && err.constructor.name})`
  if (Array.isArray(err.errors) && err.errors.length) return describeError(err.errors[0])
  try { return JSON.stringify(err) } catch (_) { return String(err) }
}

/** Rough classification used for color-coding in the console and web GUI. */
function classifyChat (text, position, senderName) {
  if (position === 2 || position === 'game_info') return 'info'
  if (senderName) return 'player'
  if (/\b(?:from|to|msg|tell|dm)\b.*[:>]/i.test(text) || /^\[[^\]]*\]\s*\w+\s*[→>:]/.test(text)) return 'whisper'
  if (/\b(banned|kick(?:ed)?|invalid|incorrect|wrong|failed|not registered|timed out|throttl|rate limit|denied|full)\b/i.test(text)) return 'error'
  return 'system'
}

/* ------------------------------------------------------------------ */
/* Item serialization                                                  */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Item serialization                                                  */
/* ------------------------------------------------------------------ */

/**
 * Serialize one inventory slot for the GUI tooltip.
 * Uses prismarine-item's PARSED fields (customName / customLore / durability)
 * — no raw NBT ever leaves the backend. The lore is parsed to clean lines
 * here (handles 1.20.1 components and legacy NBT alike; on some versions
 * customLore is a single string instead of an array).
 */
function serializeItem (item) {
  if (!item) return null
  const out = {
    name: item.name,
    displayName: item.name,
    count: item.count || 1,
    lore: [],
    durabilityUsed: null,
    maxDurability: null
  }
  // Display name: custom name component first, then the item's default name
  try {
    const custom = parseMcText(item.customName)
    if (custom) out.displayName = custom
  } catch (_) { /* fall through to the default name */ }
  if (out.displayName === item.name) {
    try {
      const d = parseMcText(item.displayName)
      if (d) out.displayName = d
    } catch (_) { /* keep item.name */ }
  }
  // Lore: array of components (or a single \n-separated string on some versions)
  try {
    let lore = item.customLore
    if (typeof lore === 'string') lore = lore.split('\n')
    if (Array.isArray(lore)) {
      for (const l of lore) {
        const t = parseMcText(l)
        if (t && t.trim()) out.lore.push(t)
      }
    }
  } catch (_) { /* tooltip is optional — never break the view */ }
  // Durability (flat fields)
  try {
    if (item.maxDurability && item.maxDurability > 0 && item.durabilityUsed != null) {
      out.durabilityUsed = item.durabilityUsed
      out.maxDurability = item.maxDurability
    }
  } catch (_) { /* not a damageable item */ }
  return out
}

/* ------------------------------------------------------------------ */
/* Microsoft device-code options (handled by node-minecraft-protocol)  */
/* ------------------------------------------------------------------ */

/**
 * node-minecraft-protocol supports `profilesFolder` (prismarine-auth token cache)
 * and `onMsaCode` (device-code callback). Pointing the cache at DATA_DIR means
 * tokens survive restarts on cloud volumes and the device code can be shown in
 * the console + web GUI on headless hosts.
 */
function microsoftAuthOptions (account, dataDir, onMsaCode) {
  const safe = String(account.name).replace(/[^a-zA-Z0-9_\-]/g, '_')
  return {
    profilesFolder: path.join(dataDir, 'authCache', safe),
    onMsaCode (code) {
      const uri = code.verification_uri || code.verificationUri || 'https://www.microsoft.com/link'
      const userCode = code.user_code || code.userCode || '(no code)'
      onMsaCode(`Microsoft sign-in needed for "${account.name}" → open ${uri} and enter code: ${userCode}`)
    }
  }
}

/* ------------------------------------------------------------------ */
/* BotController                                                       */
/* ------------------------------------------------------------------ */

class BotController extends EventEmitter {
  constructor ({ account, config, dataDir, logger }) {
    super()
    this.account = account
    this.config = config // live reference to the global config object
    this.dataDir = dataDir
    this.logger = logger
    this.bot = null
    this.state = 'offline' // offline|auth|connecting|online|reconnecting|failed|banned
    this.stateDetail = ''
    this.stopping = false
    this.reconnectAttempts = 0
    // ---- per-connection auto-login state (reset on every (re)connect) ----
    this.authAttempts = 0        // /login + /register sends this connection
    this.authCompleted = false   // true once /login has been sent (or accepted)
    this._promptSeen = false     // a login/register prompt was detected
    this._registerSent = false   // /register already sent this connection
    this._gaveUpLogged = false   // log the "gave up" error only once per connection
    this._authFallbackTimer = null
    this._afkTimer = null
    this._autoJoinTimer = null
    this._kickReason = ''
    this._syncTimer = null
    this._reconnectTimer = null
    // inventory-broadcast throttle state (see pushInventory)
    this._invPending = null
    this._lastInvSent = 0
    // respawn-storm guard (see _onSpawn)
    this._lastSpawnHandledAt = 0
    // high-frequency event log throttles (see _attach)
    this._lastGameLogAt = 0
    this._lastErrorLogAt = 0
    this._lastDimension = null
    // auto-join: true once the bot reached the gamemode server dimension
    this._hasJoinedGame = false
    this._responseCooldowns = new Map()
  }

  get name () { return this.account.name }
  get isOnline () { return this.state === 'online' }

  setState (state, detail = '') {
    // Dedupe: identical state+detail broadcasts were part of the
    // "state=online — spawned" spam that flooded logs and the WS hub.
    if (this.state === state && this.stateDetail === detail) return
    this.state = state
    this.stateDetail = detail
    this.emit('state', { account: this.name, state, detail })
    this.logger.info(`[${this.name}] state=${state}${detail ? ' — ' + detail : ''}`)
  }

  log (level, text) {
    this.logger[level](`[${this.name}] ${text}`)
    this.emit('log', { account: this.name, level, text, ts: Date.now() })
  }

  /* ---------------- lifecycle ---------------- */

  async start () {
    if (['online', 'connecting', 'auth'].includes(this.state)) return
    this.stopping = false
    clearTimeout(this._reconnectTimer)
    try {
      if (this.account.mode === 'microsoft') {
        this.setState('auth', 'Microsoft login — if a device code is needed it will be printed here')
      }
      const opts = {
        host: this.config.server.host,
        port: this.config.server.port,
        version: this.config.server.version || false,
        username: this.account.name,
        hideErrors: true, // we handle errors ourselves (no stray stack traces on disconnect)
        logErrors: false,
        // PROXY-TRANSFER FIX (Velocity / BungeeCord):
        // With physics enabled, mineflayer streams position/look/position_look
        // packets every tick. During a proxy server-switch (e.g. clicking a
        // gamemode that moves the bot to another backend server) or the
        // configuration phase, those packets are invalid and the proxy drops
        // the connection with "An internal error occurred in your connection".
        // Start with physics OFF — teleport_confirm packets still go out
        // (mineflayer sends them outside the physics gate), so the transfer
        // itself completes — and re-enable physics 2s after spawn (see
        // _attach). Applied here so EVERY reconnect starts safe again.
        physicsEnabled: false
      }
      if (this.account.mode === 'microsoft') {
        Object.assign(opts, microsoftAuthOptions(this.account, this.dataDir, (msg) => {
          this.log('warn', msg)
          this.emit('authCode', { account: this.name, message: msg, ts: Date.now() })
        }))
      }
      this.setState('connecting', `${opts.host}:${opts.port}`)
      this.bot = mineflayer.createBot(opts)
      this._attach(this.bot)
    } catch (err) {
      this.log('error', `Failed to start: ${describeError(err)}`)
      this._scheduleReconnect(`start failed: ${describeError(err)}`)
    }
  }

  stop () {
    this.stopping = true
    clearTimeout(this._reconnectTimer)
    if (this.bot) {
      try { this.bot.quit('stopped by user') } catch (_) { /* already gone */ }
    }
    this._disposeBot()
    this.setState('offline', 'stopped by user')
  }

  _attach (bot) {
    bot.once('login', () => {
      this.log('info', `Logged in as ${bot.username}`)
      this._watchWindow(bot.inventory)
      // Play state is up — reset per-connection auth state and arm the
      // fallback retry. Runs on 'login', never 'spawn' (see _onConnectionReady).
      this._onConnectionReady()
    })
    bot.on('spawn', () => this._onSpawn())
    // Anti-AFK + auto-join loops: armed on the FIRST spawn of each connection
    // (every reconnect creates a fresh bot → fresh loops). Both loops stop
    // themselves on disconnect/end (see _disposeBot).
    bot.once('spawn', () => {
      this._scheduleAntiAfk(bot)
      this._scheduleAutoJoin(bot)
    })
    // Re-enable physics 2s after spawn so the bot can move and play. This
    // listener is attached in _attach, i.e. once per bot instance — and every
    // reconnect creates a fresh bot via createBot (which starts with
    // physicsEnabled: false), so the proxy-transfer-safe startup applies to
    // every connection.
    bot.once('spawn', () => {
      setTimeout(() => {
        // Guards: ignore the timer if this bot was replaced by a reconnect,
        // the account is stopping, or the connection already ended.
        if (this.bot !== bot || this.stopping) return
        if (bot._client && bot._client.ended) return
        bot.physicsEnabled = true
        this.log('info', `[${bot.username}] physics re-enabled after spawn (proxy-transfer safe mode cleared)`)
      }, 2000) // 2s delay to clear the configuration / server-switch phase
    })
    // Use 'message', not 'chat': AuthMe login prompts are SYSTEM messages and
    // never surface through the (player-only, signed) 'chat' event.
    bot.on('message', (jsonMsg, position, sender) => this._onChat(jsonMsg, position, sender))
    bot.on('kicked', (reason) => {
      this._kickReason = typeof reason === 'string' ? reason : JSON.stringify(reason)
      this.log('warn', `Kicked: ${this._kickReason}`)
    })
    bot.on('error', (err) => {
      // Throttle: a misbehaving server can emit errors hundreds of times per
      // second — each one was written to connection.log and broadcast.
      const now = Date.now()
      if (now - this._lastErrorLogAt < 1000) return
      this._lastErrorLogAt = now
      this.log('error', `Connection error: ${describeError(err)}`)
    })
    bot.on('end', (reason) => this._onEnd(reason))
    bot.on('windowOpen', (w) => {
      // Server-side GUI (compass menu / chest / custom generic_9x5, 9x6…) — no
      // type or title filtering. mineflayer emits only AFTER slot data arrived,
      // so the payload is complete; pushed immediately to the GUI via WebSocket.
      // NOTE: window.title is the RAW chat component (mineflayer ≥4.30 no
      // longer wraps it in ChatMessage) — parseMcText turns it into a
      // plain string instead of "[object Object]".
      const title = cleanWindowTitle(w.title)
      this.log('info', `[Window] opened! title="${title}" type=${w.type} slots=${w.slots.length} id=${w.id}`)
      this._watchWindow(w)
      this.pushInventory()
    })
    bot.on('windowClose', (w) => {
      // e.g. the server closes the gamemode menu after a selection —
      // re-broadcast so the GUI hides the chest panel.
      this.log('info', `[Window] closed${w && w.id != null ? ' id=' + w.id : ''}`)
      this.pushInventory()
    })
    // Dimension / gamemode change (e.g. joined a gamemode via the menu).
    bot.on('game', () => {
      // 1.20.1 chunk memory: on a dimension change (proxy server-switch) drop
      // the old world's chunk data — 1.20.1 chunks are heavy and accumulate
      // across switches until the heap OOMs. prismarine-world stores columns
      // in a plain object (bot.world.columns = {}), safe to replace. This MUST
      // run on every real dimension change — only the LOG below is throttled.
      const dim = bot.game && bot.game.dimension
      if (dim && this._lastDimension != null && dim !== this._lastDimension && bot.world) {
        try {
          bot.world.columns = {} // clear the old world's chunks
          this.log('info', `[Game] dimension changed (${this._lastDimension} → ${dim}) — old chunk data cleared`)
        } catch (_) { /* never break the game flow over cleanup */ }
      }
      if (dim) this._lastDimension = dim
      // AUTO-JOIN dimension tracking: the bot is "in the game" ONLY when it is
      // in the gamemode server's dimension (the_end); overworld = the lobby.
      // Reaching the game dimension stops the loop; getting bounced back to
      // the lobby restarts it.
      const aj = this.config.autoJoin || {}
      if (aj.enabled !== false && dim) {
        const gameDim = aj.gameDimension || 'the_end'
        const lobbyDim = aj.lobbyDimension || 'overworld'
        if (dim === gameDim && !this._hasJoinedGame) {
          this._hasJoinedGame = true
          clearTimeout(this._autoJoinTimer)
          this._autoJoinTimer = null
          this.log('info', `[Auto-Join] Bot is in the game server (${gameDim})! Stopping auto-join loop.`)
        } else if (dim === lobbyDim && this._hasJoinedGame) {
          // Sent back to the lobby → restart the auto-join loop
          this._hasJoinedGame = false
          if (this.state === 'online' && !this.stopping && !this._autoJoinTimer) {
            this.log('info', '[Auto-Join] back in the lobby — restarting the loop')
            this._scheduleAutoJoin(bot)
          }
        }
      }
      // Throttle: proxies and minigame servers can fire the 'game' event
      // (respawn / dimension tricks) hundreds of times per second. Logging and
      // broadcasting every one flooded connection.log + the WS hub and OOM'd
      // the process — log at most once every 5 seconds.
      if (!dim) return
      const now = Date.now()
      if (now - this._lastGameLogAt < 5000) return
      this._lastGameLogAt = now
      this.log('info', `[Game] dimension=${dim} gamemode=${bot.game.gameMode}`)
    })
    // Periodic full sync as a safety net (server-side changes we missed).
    this._syncTimer = setInterval(() => { if (this.bot) this.pushInventory() }, 5000)
  }

  _watchWindow (w) {
    if (!w || w.__watchedByAlt) return
    w.__watchedByAlt = true
    // prismarine-windows emits 'updateSlot:<i>' / 'updateSlot' / 'update'
    const poke = () => this.pushInventory()
    w.on('update', poke)
    w.on('updateSlot', poke)
    w.on('close', poke)
  }

  _onSpawn () {
    // Respawn-storm guard: proxies and minigame servers can fire 'spawn' many
    // times per second (server-switch tricks, dimension resets). Handling
    // every event re-broadcast "state=online — spawned" + a full inventory
    // view each time and OOM'd the process — handle at most 1 per second.
    const now = Date.now()
    if (now - this._lastSpawnHandledAt < 1000) return
    this._lastSpawnHandledAt = now
    this.reconnectAttempts = 0
    this._kickReason = ''
    this.setState('online', 'spawned')
    this.pushInventory()
    // NOTE: no proactive /login here. On AuthMe servers that hold players in a
    // void-limbo lobby, 'spawn' never fires until AFTER authentication, so any
    // spawn-delayed /login would never run. The prompt watcher below reacts to
    // the server's "[+] Login: /login <password>" messages instead, and
    // _onConnectionReady() arms a fallback retry for prompt-less servers.
  }

  _onEnd (reason) {
    this._disposeBot()
    if (this.stopping) { this.setState('offline', 'stopped by user'); return }
    const detail = (typeof reason === 'string' && reason !== 'socketClosed' && reason) || this._kickReason || 'disconnected'
    // Never loop on bans / kicks from anti-grief rules.
    if (/ban|blacklist/i.test(detail)) {
      this.setState('banned', detail)
      this.log('error', `Not reconnecting — the server appears to have banned this account (${detail})`)
      return
    }
    this._scheduleReconnect(detail)
  }

  _scheduleReconnect (detail) {
    const rc = this.config.reconnect
    if (!rc.enabled) { this.setState('offline', detail); return }
    if (this.reconnectAttempts >= rc.maxRetries) {
      this.setState('failed', `gave up after ${this.reconnectAttempts} retries — ${detail}`)
      return
    }
    this.reconnectAttempts++
    this.setState('reconnecting', `retry ${this.reconnectAttempts}/${rc.maxRetries} in ${rc.delayMs}ms — ${detail}`)
    // Auth is per-connection: clear it so the next connect re-authenticates.
    this.authCompleted = false
    this._reconnectTimer = setTimeout(() => {
      this.start().catch((e) => this.log('error', `Reconnect failed: ${e.message}`))
    }, rc.delayMs)
  }

  _disposeBot () {
    if (this._syncTimer) { clearInterval(this._syncTimer); this._syncTimer = null }
    if (this._authFallbackTimer) { clearTimeout(this._authFallbackTimer); this._authFallbackTimer = null }
    // Clear the anti-AFK / auto-join timers on every end/kick (no leaks)
    if (this._afkTimer) { clearTimeout(this._afkTimer); this._afkTimer = null }
    if (this._autoJoinTimer) { clearTimeout(this._autoJoinTimer); this._autoJoinTimer = null }
    if (this._invPending) { clearTimeout(this._invPending); this._invPending = null }
    // Reset the auto-join join-flag: a fresh connection (auto-reconnect) must
    // join the gamemode again from scratch.
    this._hasJoinedGame = false
    if (this.bot) {
      const b = this.bot
      this.bot = null
      try { b.removeAllListeners() } catch (_) {}
      try { b.end() } catch (_) {}
    }
    // Reset all per-connection auth state on ANY disconnect, so auto-reconnect
    // always re-authenticates from scratch (requirement: authCompleted = false).
    this.authCompleted = false
    this._promptSeen = false
    this._registerSent = false
    this._gaveUpLogged = false
    this.pushInventory()
  }

  /* ---------------- chat / auto-login ---------------- */

  _onChat (jsonMsg, position, sender) {
    const str = String(jsonMsg && jsonMsg.toString ? jsonMsg.toString() : jsonMsg)
    // Color-code-free copy for reliable prompt matching.
    const plain = str.replace(/§[0-9a-fk-or]/gi, '')
    const senderName = (sender && this.bot && this.bot.players[sender] && this.bot.players[sender].username) || null

    // 1) AuthMe-style prompts — handled FIRST and gated only on the connection
    //    being alive, NOT on 'spawn': limbo lobbies deliver prompts before
    //    'spawn' ever fires, and this is exactly when /login must be sent.
    this._maybeHandleAuthPrompt(plain)

    // 2) classification + chat manager pipeline
    const kind = classifyChat(str, position, senderName)
    const cm = this.config.chatManager
    let show = true
    if (senderName && (cm.muted || []).includes(senderName)) show = false
    if (show && (cm.filters || []).length > 0) {
      show = cm.filters.some((f) => {
        try { return new RegExp(f, 'i').test(str) } catch (_) { return str.toLowerCase().includes(String(f).toLowerCase()) }
      })
    }
    let mention = false
    if (cm.highlightMentions && this.bot) {
      mention = new RegExp(`\\b${escapeRegex(this.bot.username)}\\b`, 'i').test(str)
    }

    // 3) auto-responses (rate-limited per trigger)
    if (senderName) this._maybeAutoRespond(str, senderName)

    if (show) {
      this.emit('chat', { account: this.name, text: str, kind, sender: senderName, ts: Date.now(), mention })
    }
    this.logger.chat(`[${this.name}] ${senderName ? senderName + ': ' : ''}${str}`)
  }

  /**
   * Runs once per connection on the 'login' event (play state up) — NOT on
   * 'spawn', because AuthMe servers with a void-limbo lobby never emit 'spawn'
   * until AFTER authentication. All per-connection auth state is reset here and
   * the fallback retry is armed.
   */
  _onConnectionReady () {
    this.authAttempts = 0
    this.authCompleted = false
    this._promptSeen = false
    this._registerSent = false
    this._gaveUpLogged = false
    clearTimeout(this._authFallbackTimer)
    const al = this.config.autoLogin
    if (!al.enabled || !this.account.password) return

    // FALLBACK retry (not the primary trigger): if NO login prompt is detected
    // within AUTO_LOGIN_DELAY ms, try /login once; keep retrying every
    // AUTO_LOGIN_DELAY ms up to autoLogin.maxRetries times. Stops immediately
    // once a prompt is handled or auth is completed.
    let fallbackTries = 0
    const tick = () => {
      if (!this.bot || this.authCompleted || this._promptSeen) return
      if (fallbackTries >= (al.maxRetries || 1)) return
      fallbackTries++
      this.log('info', `No login prompt detected — fallback /login (try ${fallbackTries}/${al.maxRetries})`)
      this._sendAuthCommand('login')
      if (!this.authCompleted) this._authFallbackTimer = setTimeout(tick, al.delayMs)
    }
    this._authFallbackTimer = setTimeout(tick, al.delayMs)
  }

  _sendAuthCommand (kind) {
    const al = this.config.autoLogin
    if (!this.account.password || !this.bot) return false
    if (this.authAttempts >= al.maxRetries) {
      if (!this._gaveUpLogged) {
        this._gaveUpLogged = true
        this.log('error', 'Auto-login gave up (max retries). Check the password in the config/GUI.')
      }
      return false
    }
    const tpl = kind === 'register' ? al.registerCommand : al.command
    const cmd = String(tpl || '').replace(/\{password\}/g, this.account.password)
    try {
      // Sent IMMEDIATELY on prompt detection — bot.chat works in the play
      // state before 'spawn', which is what the void-limbo situation needs.
      this.bot.chat(cmd)
      this.authAttempts++
      this.log('info', `Sent ${kind} command (attempt ${this.authAttempts}/${al.maxRetries})`)
      if (kind === 'register') {
        // /register sent once per connection; after it the server may still
        // ask for /login, which the prompt watcher will then send.
        this._registerSent = true
        // Remember so a restart does not spam /register again.
        if (!this.account.registered) {
          this.account.registered = true
          this.emit('accountUpdated')
        }
      } else {
        // One /login per connection: further prompts are ignored until the
        // next (re)connect resets authCompleted.
        this.authCompleted = true
        clearTimeout(this._authFallbackTimer)
      }
      return true
    } catch (e) {
      this.log('warn', `Could not send ${kind} command: ${e.message}`)
      return false
    }
  }

  /**
   * AuthMe / LoginSecurity prompt handling. Runs on every incoming message
   * (system messages included), from the moment the play state is up.
   */
  _maybeHandleAuthPrompt (text) {
    const al = this.config.autoLogin
    if (!al.enabled || !this.account.password || !this.bot) return
    if (this.authAttempts >= al.maxRetries) {
      if (!this._gaveUpLogged) {
        this._gaveUpLogged = true
        this.log('error', 'Auto-login gave up (max retries). Check the password in the config/GUI.')
      }
      return
    }
    // 1) Success messages complete auth for this connection and stand down
    //    any pending fallback retries (also refresh the reconnect budget,
    //    since the account is genuinely usable now).
    if (al.loginSuccess && new RegExp(al.loginSuccess, 'i').test(text)) {
      if (!this.authCompleted) {
        this.authCompleted = true
        clearTimeout(this._authFallbackTimer)
        this.reconnectAttempts = 0
        this.log('info', 'Login accepted by server')
      }
      return
    }
    // 2) Registration prompts first — they usually contain "password" too, so
    //    they must win over the login trigger.
    if (!this._registerSent && new RegExp(al.registerTrigger, 'i').test(text)) {
      this._promptSeen = true
      this._sendAuthCommand('register')
      return
    }
    // 3) Login prompt → immediately send /login <password> (once per connection).
    if (!this.authCompleted && new RegExp(al.loginTrigger, 'i').test(text)) {
      this._promptSeen = true
      this._sendAuthCommand('login')
    }
  }

  _maybeAutoRespond (text, senderName) {
    const cm = this.config.chatManager
    if (!cm.autoResponses || !cm.autoResponses.length) return
    if (this.bot && senderName === this.bot.username) return
    for (const r of cm.autoResponses) {
      let hit = false
      try { hit = new RegExp(r.match, 'i').test(text) } catch (_) { hit = text.toLowerCase().includes(String(r.match).toLowerCase()) }
      if (!hit) continue
      const last = this._responseCooldowns.get(r.match) || 0
      if (Date.now() - last < 5000) continue // 5s cooldown per trigger
      this._responseCooldowns.set(r.match, Date.now())
      this.sendChat(String(r.reply).replace(/\{player\}/g, senderName)).catch(() => {})
      break
    }
  }

  /* ---------------- actions ---------------- */

  _requireOnline () {
    if (!this.bot || !this.isOnline) throw new Error(`"${this.name}" is not online (state: ${this.state})`)
  }

  async sendChat (text) {
    this._requireOnline()
    const msg = String(text)
    if (!msg) return
    for (let i = 0; i < msg.length; i += CHAT_CHUNK) this.bot.chat(msg.slice(i, i + CHAT_CHUNK))
  }

  async sendCommand (cmd) {
    this._requireOnline()
    const withSlash = String(cmd).startsWith('/') ? String(cmd) : '/' + cmd
    if (withSlash === '/') return
    await this.bot.chat(withSlash)
  }

  selectHotbar (slot) {
    this._requireOnline()
    const s = Number(slot)
    if (!Number.isInteger(s) || s < 0 || s > 8) throw new Error('Hotbar slot must be 0-8')
    this.bot.setQuickBarSlot(s)
    this.pushInventory()
    return s
  }

  /**
   * Right-click a hotbar slot: select it, wait for the server to apply the
   * held-item switch, then "use" the held item (compass menu, eat, throw,
   * place, open…).
   *
   * Hylex-style compass menus: the right-click must arrive AFTER the
   * held_item_slot packet has been processed, otherwise the server uses the
   * previously selected (empty/wrong) slot and nothing happens — hence the
   * USE_AFTER_SELECT_DELAY wait between select and activateItem.
   */
  async useHotbarSlot (slot) {
    this._requireOnline()
    const s = this.selectHotbar(slot)
    // 1) Select slot 0 (hotbar 1) — packet already sent by selectHotbar().
    await sleep(USE_AFTER_SELECT_DELAY)
    if (!this.bot) return // disconnected while waiting
    // 2) Helpful diagnostics when auth is still in flight (compass menus only
    //    open after full auth + spawn).
    const al = this.config.autoLogin
    if (al.enabled && this.account.password && !this.authCompleted) {
      this.log('warn', `Using hotbar slot ${s} but auto-login has not completed yet — server menus may ignore this`)
    }
    const item = this.bot.heldItem
    if (!item) {
      this.log('warn', `[Compass] right-click skipped: hotbar slot ${s} is empty`)
      return
    }
    // 3) Right-click in air — triggers the compass use / opens the server GUI.
    this.log('info', `[Compass] right-clicking slot ${s} (${item.name})`)
    try { this.bot.activateItem() } catch (e) {
      this.log('warn', `[Compass] activateItem failed: ${e.message}`)
    }
  }

  /**
   * Click a window slot safely:
   *  • 150ms pause before the click so the server finishes sending Set Slot /
   *    Window Items from previous actions — clicking into that stream is what
   *    causes stale-window "Server didn't respond to transaction" rejections
   *  • transaction rejections are absorbed (logged once, not thrown): they are
   *    harmless — the next window_items / set_slot sync corrects the view
   *  • every other error propagates
   *  • containerOnly: NEVER fall back to the player inventory (window 0) —
   *    used by the auto-join loop so a closed menu can never produce a
   *    "[Click] window=0 slot=36" packet against the bot's own inventory.
   */
  async safeClick (slot, mouseButton = 0, mode = 0, containerOnly = false) {
    await sleep(150)
    if (!this.bot) throw new Error('Disconnected during click')
    const w = containerOnly ? this.bot.currentWindow : (this.bot.currentWindow || this.bot.inventory)
    if (!w) throw new Error(containerOnly ? 'No container open' : 'No window available')
    this.log('info', `[Click] window=${w.id} (${w.type}) slot=${slot} button=${mouseButton} mode=${mode}`)
    try {
      await this.bot.clickWindow(slot, mouseButton, mode)
      this.pushInventory()
      return true
    } catch (e) {
      if (/transaction|didn't respond|rejected|stale/i.test(e && e.message)) {
        this.log('warn', `[Click] slot ${slot} ignored (stale window / transfer in progress): ${e.message}`)
        this.pushInventory()
        return false
      }
      throw e
    }
  }

  /** Click a slot in the CURRENT window (absolute window slot index). */
  async clickWindowSlot (slot, action = 'left') {
    this._requireOnline()
    const s = Number(slot)
    if (!Number.isInteger(s)) throw new Error('Slot must be an integer (window slot index)')
    const { button, mode } = parseClickAction(action)
    await this.safeClick(s, button, mode)
  }

  /** Drag "paint" (QUICK_CRAFT): start → add each painted slot → end. */
  async quickCraft (slots, right = false) {
    this._requireOnline()
    const start = right ? 4 : 0
    const add = right ? 5 : 1
    const end = right ? 6 : 2
    await this.bot.clickWindow(-999, start, 5)
    for (const s of slots) await this.bot.clickWindow(Number(s), add, 5)
    await this.bot.clickWindow(-999, end, 5)
    this.pushInventory()
  }

  closeWindow () {
    this._requireOnline()
    const w = this.bot.currentWindow
    if (w) {
      try { this.bot.closeWindow(w) } catch (_) {}
      this.pushInventory()
    }
  }

  /* ---------------- anti-AFK + auto-join loops ---------------- */

  /**
   * ANTI-AFK LOOP: every 30–45s (randomized) perform a small human-like
   * activity so anti-AFK plugins don't kick the idle bot:
   *   • jump, or sneak, or a slight head rotation (random pick)
   * CRITICAL: skipped entirely while a window/menu is open — moving or
   * looking around can close server GUIs or misfire clicks.
   * The timer is cleared in _disposeBot on every end/kick (no leaks).
   */
  _scheduleAntiAfk (bot) {
    clearTimeout(this._afkTimer)
    const nextIn = () => 30000 + Math.floor(Math.random() * 15000) // 30–45s
    const wiggle = () => {
      this._afkTimer = null
      if (this.bot !== bot || this.stopping) return
      if (bot._client && bot._client.ended) return
      if (!bot.currentWindow) { // never disturb an open menu
        try {
          const roll = Math.random()
          if (roll < 0.4) {
            bot.setControlState('jump', true)
            setTimeout(() => { try { bot.setControlState('jump', false) } catch (_) {} }, 250)
          } else if (roll < 0.8) {
            bot.setControlState('sneak', true)
            setTimeout(() => { try { bot.setControlState('sneak', false) } catch (_) {} }, 400)
          } else {
            const yaw = (bot.entity ? bot.entity.yaw : 0) + (Math.random() * 0.6 - 0.3)
            const pitch = bot.entity ? bot.entity.pitch : 0
            Promise.resolve(bot.look(yaw, pitch, true)).catch(() => {})
          }
          this.log('info', '[Anti-AFK] activity sent')
        } catch (_) { /* never kill the loop over a wiggle */ }
      }
      this._afkTimer = setTimeout(wiggle, nextIn())
    }
    this._afkTimer = setTimeout(wiggle, nextIn())
  }

  /**
   * AUTO-JOIN GAMEMODE LOOP (command-based):
   *   The bot spawns in the LOBBY (overworld) and must reach the GAME server
   *   (the_end). 3s after spawn → bot.chat('/compass') → wait up to 10s for
   *   windowOpen → 1.5s → click autoJoin.slot (default 22) → wait for the
   *   dimension to become the_end. Retries every 5s on any failure and does
   *   NOT give up: the loop only stops when _hasJoinedGame is set (the bot is
   *   in the game server) or the connection is lost. Armed once per
   *   connection via bot.once('spawn'); the 'game' listener restarts it if
   *   the server bounces the bot back to the lobby.
   */
  _scheduleAutoJoin (bot) {
    clearTimeout(this._autoJoinTimer)
    const aj = this.config.autoJoin || {}
    if (aj.enabled === false) return
    const slot = Number.isInteger(aj.slot) ? aj.slot : 22
    const command = aj.command || '/compass'
    const gameDim = aj.gameDimension || 'the_end'      // gamemode server dimension
    const lobbyDim = aj.lobbyDimension || 'overworld'  // lobby dimension

    const finished = (logText) => {
      clearTimeout(this._autoJoinTimer)
      this._autoJoinTimer = null
      this.log('info', logText)
    }

    const attemptOnce = async () => {
      this._autoJoinTimer = null
      if (this.bot !== bot || this.stopping) return
      if (bot._client && bot._client.ended) return

      // Stop condition: hasJoinedGame = we reached the game server dimension
      if (this._hasJoinedGame || (bot.game && bot.game.dimension === gameDim)) {
        this._hasJoinedGame = true
        return finished('[Auto-Join] Successfully joined gamemode!')
      }

      // 1) open the menu via chat command — no right-click packets involved
      this.log('info', `[Auto-Join] sending ${command}…`)
      try {
        await this.sendCommand(command)
      } catch (e) {
        this.log('warn', `[Auto-Join] command failed: ${e.message} — retrying in 5s`)
        this._autoJoinTimer = setTimeout(attemptOnce, 5000)
        return
      }

      // 2) wait for the menu — up to 10s; resolves immediately if already open
      const opened = await new Promise((resolve) => {
        if (bot.currentWindow) return resolve(true)
        const onOpen = () => { cleanup(); resolve(true) }
        const timer = setTimeout(() => { cleanup(); resolve(false) }, 10000)
        const cleanup = () => { clearTimeout(timer); bot.removeListener('windowOpen', onOpen) }
        bot.on('windowOpen', onOpen)
      })
      if (this.bot !== bot || this.stopping) return

      if (!opened) {
        this.log('warn', '[Auto-Join] menu did not open — retrying in 5s')
        this._autoJoinTimer = setTimeout(attemptOnce, 5000)
        return
      }

      // 3) menu confirmed open — 1.20.1 sends a lot of item data; give the
      //    server 1.5s to finish before clicking the gamemode slot.
      //    containerOnly: this can never click the player inventory (window 0).
      await sleep(1500)
      if (this.bot !== bot || this.stopping) return
      this.log('info', `[Auto-Join] menu opened — clicking slot ${slot}`)
      try {
        await this.safeClick(slot, 0, 0, true)
      } catch (e) {
        this.log('warn', `[Auto-Join] click failed: ${e.message} — retrying in 5s`)
        this._autoJoinTimer = setTimeout(attemptOnce, 5000)
        return
      }

      // 4) 3s for the 1.20.1 transfer, then loop — the dimension check at the
      //    top decides success; the loop only ends on success or disconnect.
      await sleep(3000)
      this._autoJoinTimer = setTimeout(attemptOnce, 500)
    }

    this._autoJoinTimer = setTimeout(attemptOnce, 3000) // armed once on spawn
  }

  /* ---------------- inventory view (for GUI + CLI) ---------------- */

  /**
   * Broadcast the current inventory/window view — THROTTLED to at most one
   * broadcast per INV_BROADCAST_MS with a trailing send (latest state always
   * arrives). Previously `pushInventory(true)` bypassed the debounce on every
   * spawn/window event; respawn storms then flooded the WS hub with full
   * JSON views hundreds of times per second and OOM'd the process.
   */
  pushInventory () {
    const send = () => this.emit('inv', { account: this.name, view: this.getInventoryView() })
    const now = Date.now()
    const elapsed = now - this._lastInvSent
    if (elapsed >= INV_BROADCAST_MS) {
      this._lastInvSent = now
      send()
      return
    }
    if (this._invPending) return
    this._invPending = setTimeout(() => {
      this._invPending = null
      this._lastInvSent = Date.now()
      send()
    }, INV_BROADCAST_MS - elapsed)
  }

  /**
   * Serialize the open window (or the player inventory) into regions + items keyed
   * by absolute window slot index, so GUI clicks map 1:1 to protocol clicks.
   */
  getInventoryView () {
    if (!this.bot) return null
    const w = this.bot.currentWindow || this.bot.inventory
    if (!w) return null
    // Some servers never echo a held_item_slot packet (quickBarSlot stays
    // null) — fall back to slot 0 instead of hiding the whole view, so the
    // chest panel still renders when the compass menu opens.
    const heldSlot = this.bot.quickBarSlot == null ? 0 : this.bot.quickBarSlot
    // window.title is the RAW chat component (see parseMcText) —
    // sanitize it (color codes, control/private-use chars) for the GUI.
    const view = {
      windowId: w.id,
      windowType: w.type,
      hasContainer: !!this.bot.currentWindow,
      title: cleanWindowTitle(w.title),
      version: this.bot.version || null, // used by the GUI to pick texture folders
      heldSlot,
      heldItem: serializeItem(this.bot.heldItem),
      regions: {},
      items: {}
    }
    const setRegion = (name, start, size) => {
      view.regions[name] = { start, size }
      for (let i = start; i < start + size; i++) {
        const it = serializeItem(w.slots[i])
        if (it) view.items[i] = it
      }
    }
    if (w.id === 0 || w.type === 'minecraft:inventory') {
      // Player inventory: 0 result, 1-4 craft, 5-8 armor, 9-35 main, 36-44 hotbar, 45 offhand
      setRegion('craft', 1, 4)
      setRegion('main', 9, 27)
      setRegion('hotbar', 36, 9)
      view.regions.offhand = { start: 45, size: 1 }
      const off = serializeItem(w.slots[45])
      if (off) view.items[45] = off
    } else {
      // Container window (chest / server menu). prismarine-windows exposes
      // inventoryStart (= container size), inventoryEnd (EXCLUSIVE, all 36
      // player slots) and hotbarStart (= last 9 player slots). For a double
      // chest: container 0–53, main 54–80, hotbar 81–89.
      const containerEnd = w.inventoryStart != null
        ? w.inventoryStart
        : Math.max(0, w.slots.length - 36)
      setRegion('container', 0, containerEnd)
      setRegion('main', containerEnd, 27)
      setRegion('hotbar', w.hotbarStart != null ? w.hotbarStart : containerEnd + 27, 9)
    }
    return view
  }

  status () {
    return {
      name: this.account.name,
      mode: this.account.mode,
      state: this.state,
      detail: this.stateDetail,
      hasPassword: !!this.account.password,
      registered: !!this.account.registered,
      autostart: this.account.autostart !== false
    }
  }
}

module.exports = { BotController, CLICK_ACTIONS, parseClickAction }
