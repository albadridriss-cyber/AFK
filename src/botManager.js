'use strict'
/**
 * BotManager — owns one BotController per account and exposes the high-level
 * operations used by the CLI and the web GUI. All bot events are forwarded:
 *   • upstream to the web GUI via the injected `broadcast(msg)` function
 *   • to CLI consumers via this manager's own EventEmitter ('chat', 'state', 'log')
 */
const EventEmitter = require('events')
const { BotController } = require('./bot')

class BotManager extends EventEmitter {
  constructor ({ store, logger, broadcast }) {
    super()
    this.store = store
    this.logger = logger
    this.broadcast = broadcast || (() => {})
    this.bots = new Map() // account name → BotController
    this.selected = null
  }

  _ensure (account) {
    let c = this.bots.get(account.name)
    if (!c) {
      c = new BotController({
        account,
        config: this.store.config,
        dataDir: this.store.dataDir,
        logger: this.logger
      })
      c.on('chat', (p) => { this.broadcast({ type: 'chat', ...p }); this.emit('chat', p) })
      c.on('state', (p) => { this.broadcast({ type: 'botState', ...p }); this.emit('state', p) })
      c.on('inv', (p) => { this.broadcast({ type: 'inv', ...p }) })
      c.on('log', (p) => { this.broadcast({ type: 'log', ...p }); this.emit('log', p) })
      c.on('authCode', (p) => { this.broadcast({ type: 'authCode', ...p }); this.emit('authCode', p) })
      c.on('accountUpdated', () => this.store.save())
      this.bots.set(account.name, c)
    } else {
      c.account = account // pick up config edits (password, mode, autostart…)
    }
    return c
  }

  /** Auto-connect every account flagged autostart on boot (staggered). */
  boot ({ staggerMs = 3000 } = {}) {
    const list = this.store.config.accounts.filter((a) => a.autostart !== false)
    if (!list.length) { this.logger.info('No autostart accounts configured.'); return }
    this.logger.info(`Auto-connecting ${list.length} account(s)…`)
    list.forEach((acc, i) => {
      setTimeout(() => {
        this.connect(acc.name).catch((e) =>
          this.logger.error(`[${acc.name}] auto-connect failed: ${e.message}`))
      }, i * staggerMs)
    })
  }

  async connect (name) {
    const acc = this.store.getAccount(name)
    if (!acc) throw new Error(`Unknown account "${name}"`)
    const c = this._ensure(acc)
    if (!this.selected) this.selected = acc.name
    await c.start()
  }

  disconnect (name) {
    const c = this.bots.get(name)
    if (!c) throw new Error(`"${name}" is not running`)
    c.stop()
  }

  addAccount ({ name, password, mode, autostart }) {
    const acc = this.store.upsertAccount({ name, password, mode, autostart })
    this.logger.info(`Account added: ${acc.name} (${acc.mode})`)
    return { name: acc.name, mode: acc.mode }
  }

  removeAccount (name) {
    const c = this.bots.get(name)
    if (c) { c.stop(); this.bots.delete(name) }
    const ok = this.store.removeAccount(name)
    if (this.selected && this.selected.toLowerCase() === String(name).toLowerCase()) {
      this.selected = this.bots.keys().next().value || null
      this.broadcast({ type: 'selected', account: this.selected })
    }
    return ok
  }

  updateAccount (name, patch) {
    const acc = this.store.updateAccount(name, patch)
    this.logger.info(`Account updated: ${acc.name}`)
    return acc
  }

  select (name) {
    const acc = this.store.getAccount(name)
    if (!acc) throw new Error(`Unknown account "${name}"`)
    this.selected = acc.name
    this.broadcast({ type: 'selected', account: this.selected })
    return this.selected
  }

  _controller (name) {
    const n = name || this.selected
    if (!n) throw new Error('No account selected — use /select <account> or pick one in the GUI')
    const acc = this.store.getAccount(n)
    if (!acc) throw new Error(`Unknown account "${n}"`)
    return this._ensure(acc)
  }

  async sendChat (text, account) { return this._controller(account).sendChat(text) }
  async sendCommand (cmd, account) { return this._controller(account).sendCommand(cmd) }
  selectHotbar (slot, account) { return this._controller(account).selectHotbar(slot) }
  useHotbarSlot (slot, account) { return this._controller(account).useHotbarSlot(slot) }
  async clickWindowSlot (slot, action, account) { return this._controller(account).clickWindowSlot(slot, action) }
  async quickCraft (slots, right, account) { return this._controller(account).quickCraft(slots, right) }
  closeWindow (account) { return this._controller(account).closeWindow() }
  inventory (account) { return this._controller(account).getInventoryView() }

  async broadcastChat (text) {
    for (const c of this.bots.values()) {
      if (c.isOnline) { try { await c.sendChat(text) } catch (_) {} }
    }
  }

  async broadcastCommand (cmd) {
    for (const c of this.bots.values()) {
      if (c.isOnline) { try { await c.sendCommand(cmd) } catch (_) {} }
    }
  }

  /** Force a reconnect (resets the retry counter). */
  async reconnect (account) {
    const c = this._controller(account)
    if (c.isOnline || c.state === 'connecting' || c.state === 'auth') return `${c.name} is already running`
    c.reconnectAttempts = 0
    c.stop()
    await c.start()
    return `${c.name}: connecting`
  }

  /** Snapshot for the web GUI / CLI /status. */
  status () {
    return this.store.config.accounts.map((a) => {
      const c = this.bots.get(a.name)
      return {
        ...c ? c.status() : { name: a.name, mode: a.mode, state: 'offline', detail: '', hasPassword: !!a.password, registered: !!a.registered, autostart: a.autostart !== false },
        inv: c ? c.getInventoryView() : null
      }
    })
  }

  async stopAll () {
    for (const c of this.bots.values()) {
      try { c.stop() } catch (_) {}
    }
  }
}

module.exports = { BotManager }
