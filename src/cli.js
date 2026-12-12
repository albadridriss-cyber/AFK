'use strict'
/**
 * Console CLI (REPL).
 * Every command from the spec is supported; any input without a leading "/"
 * is sent as chat to the selected account. Command history works with ↑/↓.
 */
const readline = require('readline')

function pad (s, n) { return String(s).padEnd(n) }

function startCli ({ manager, store, logger, onShutdown }) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'alt> ',
    historySize: 200
  })
  rl.prompt()

  // Live feed in the console
  manager.on('chat', ({ account, text, kind, sender, ts, mention }) => {
    const time = new Date(ts || Date.now()).toLocaleTimeString()
    const who = sender ? `${sender}: ` : ''
    console.log(`  ${time} [${account}] (${kind})${mention ? ' [MENTION]' : ''} ${who}${text}`)
  })
  manager.on('state', ({ account, state, detail }) => {
    console.log(`  · ${account} → ${state}${detail ? ' — ' + detail : ''}`)
  })

  const print = (t) => console.log(t)

  function usage () {
    print(`
Commands:
  /accounts list
  /accounts add <name> <password> [--offline]
  /accounts edit <name> <password|mode|autostart> <value>
  /accounts remove <name>
  /select <account>
  /connect <account>            /disconnect <account>       /reconnect <account>
  /say <message>                send chat as the selected account
  /cmd <command>                run a slash command on the selected account
  /broadcast <message>          send chat from every online account
  /hotbar                       show the hotbar grid + selected slot
  /hotbar <0-8>                 select a hotbar slot
  /use <0-8>                    right-click/use the item in a hotbar slot
  /click <windowSlot> [left|right|shift|middle|throw|throwStack|swap:0-8]
  /quickcraft <slotA,slotB,…> [left|right]     drag-split across slots
  /open                         print the current container/inventory view
  /close                        close the open container
  /chat filter <keyword|regex>  only show chat matching this
  /chat unfilter <index|all>    remove filter(s)
  /chat mute <player>           /chat unmute <player>
  /chat responses               list auto-response triggers
  /chat response add <regex> | <reply>         ({player} = sender)
  /chat response remove <index>
  /status                       /help  /quit
Anything without a leading "/" is sent as chat to the selected account.
(GUI passwords with spaces are easier to add via the web GUI or config.json.)`)
  }

  function fmtItem (it) {
    if (!it) return '·'
    return `${it.count > 1 ? it.count + '× ' : ''}${it.displayName || it.name}`
  }

  function renderRegion (view, regionName, perRow = 9) {
    const r = view.regions[regionName]
    if (!r) return
    print(`  ${regionName} (slots ${r.start}–${r.start + r.size - 1}):`)
    for (let row = 0; row < r.size; row += perRow) {
      const cells = []
      for (let i = row; i < Math.min(row + perRow, r.size); i++) {
        const slot = r.start + i
        const it = view.items[slot]
        const held = regionName === 'hotbar' && view.heldSlot === i ? '▶' : ' '
        cells.push(`${held}${String(slot).padStart(3)} ${fmtItem(it)}`.padEnd(30))
      }
      print('    ' + cells.join(''))
    }
  }

  function renderView (view) {
    print(`Window #${view.windowId} (${view.windowType})${view.hasContainer ? ` — container open: ${view.containerTitle || 'yes'}` : ' — no container open (player inventory)'}`)
    print(`Held: slot ${view.heldSlot} → ${view.heldItem ? fmtItem(view.heldItem) : 'empty hand'}`)
    if (view.regions.container) renderRegion(view, 'container')
    if (view.regions.craft) renderRegion(view, 'craft', 4)
    renderRegion(view, 'main')
    renderRegion(view, 'hotbar')
    if (view.regions.offhand) {
      const it = view.items[45]
      print(`  offhand (slot 45): ${fmtItem(it)}`)
    }
  }

  function printStatus () {
    const rows = manager.status()
    if (!rows.length) { print('(no accounts — use /accounts add <name> <password> [--offline])'); return }
    for (const a of rows) {
      const mark = a.name === manager.selected ? '▶' : ' '
      print(`${mark} ${pad(a.name, 16)} ${pad(a.mode, 10)} ${pad(a.state, 12)} pw:${a.hasPassword ? 'yes' : 'no '} auto:${a.autostart ? 'yes' : 'no '} reg:${a.registered ? 'yes' : 'no '}${a.detail ? ' — ' + a.detail : ''}`)
    }
  }

  function handleChatCmd (rest) {
    const cm = store.config.chatManager
    const [sub, ...r] = rest
    const save = () => store.save()
    switch (sub) {
      case 'filter': {
        const kw = r.join(' ')
        if (!kw) { print('Filters: ' + (cm.filters.length ? cm.filters.map((f, i) => `${i}: ${f}`).join(' | ') : '(none — showing all chat)')); break }
        cm.filters.push(kw); save(); print(`Filter added: ${kw}`)
        break
      }
      case 'unfilter': {
        const t = r[0]
        if (t === 'all') { cm.filters = [] } else {
          const i = parseInt(t, 10)
          if (!Number.isInteger(i)) { print('Usage: /chat unfilter <index|all>'); break }
          cm.filters.splice(i, 1)
        }
        save(); print('Filters now: ' + (cm.filters.join(', ') || '(none)'))
        break
      }
      case 'mute': {
        if (!r[0]) { print('Usage: /chat mute <player>'); break }
        if (!cm.muted.includes(r[0])) cm.muted.push(r[0])
        save(); print(`Muted ${r[0]}`)
        break
      }
      case 'unmute': {
        const i = cm.muted.indexOf(r[0])
        if (i !== -1) cm.muted.splice(i, 1)
        save(); print(`Unmuted ${r[0]}`)
        break
      }
      case 'responses': {
        if (!cm.autoResponses.length) { print('(no auto-responses)'); break }
        cm.autoResponses.forEach((x, i) => print(`${i}: /${x.match}/i → "${x.reply}"`))
        break
      }
      case 'response': {
        const [op, ...v] = r
        if (op === 'add') {
          const joined = v.join(' ')
          const idx = joined.indexOf('|')
          if (idx === -1) { print('Usage: /chat response add <regex> | <reply>'); break }
          const match = joined.slice(0, idx).trim()
          const reply = joined.slice(idx + 1).trim()
          if (!match || !reply) { print('Usage: /chat response add <regex> | <reply>'); break }
          cm.autoResponses.push({ match, reply }); save()
          print(`Auto-response added: /${match}/i → "${reply}"`)
        } else if (op === 'remove') {
          cm.autoResponses.splice(parseInt(v[0], 10), 1); save(); print('Removed.')
        } else {
          print('Usage: /chat response add <regex> | <reply>  ·  /chat response remove <index>')
        }
        break
      }
      default:
        print('Usage: /chat <filter|unfilter|mute|unmute|responses|response>')
    }
  }

  async function handle (line) {
    const input = line.trim()
    if (!input) return
    if (!input.startsWith('/')) return manager.sendChat(input)
    const parts = input.slice(1).split(/\s+/)
    const cmd = parts[0].toLowerCase()
    const rest = parts.slice(1)
    switch (cmd) {
      case 'help': usage(); break
      case 'accounts': {
        const [sub, name, key, ...val] = rest
        if (!sub || sub === 'list') { printStatus(); break }
        if (sub === 'add') {
          const offline = rest.includes('--offline')
          const args = rest.slice(1).filter((x) => x !== '--offline')
          if (!args[0]) { print('Usage: /accounts add <name> <password> [--offline]'); break }
          manager.addAccount({ name: args[0], password: args[1] || '', mode: offline ? 'offline' : 'microsoft', autostart: true })
          print(`Added ${args[0]} (${offline ? 'offline' : 'microsoft'})`)
        } else if (sub === 'remove') {
          if (!name) { print('Usage: /accounts remove <name>'); break }
          print(manager.removeAccount(name) ? `Removed ${name}` : `Unknown account "${name}"`)
        } else if (sub === 'edit') {
          if (!name || !key) { print('Usage: /accounts edit <name> <password|mode|autostart> <value>'); break }
          const value = val.join(' ')
          const patch = {}
          if (key === 'password') patch.password = value
          else if (key === 'mode') patch.mode = value === 'offline' ? 'offline' : 'microsoft'
          else if (key === 'autostart') patch.autostart = value === 'true' || value === 'on'
          else { print('Unknown key — use password | mode | autostart'); break }
          manager.updateAccount(name, patch)
          print(`Updated ${name}.${key}`)
        } else {
          print('Usage: /accounts <list|add|edit|remove> …')
        }
        break
      }
      case 'select': print('Selected: ' + manager.select(rest[0])); break
      case 'connect': await manager.connect(rest[0]); print(`${rest[0]}: connecting`); break
      case 'disconnect': manager.disconnect(rest[0]); print(`${rest[0]}: stopped`); break
      case 'reconnect': print(await manager.reconnect(rest[0])); break
      case 'say': await manager.sendChat(rest.join(' ')); break
      case 'cmd': await manager.sendCommand(rest.join(' ')); break
      case 'broadcast': await manager.broadcastChat(rest.join(' ')); print('Broadcast sent'); break
      case 'hotbar': {
        if (!rest.length) {
          const view = manager.inventory()
          if (!view) { print('No inventory yet (account offline?)'); break }
          renderRegion(view, 'hotbar')
          print(`Selected hotbar slot: ${view.heldSlot} (${view.heldItem ? fmtItem(view.heldItem) : 'empty hand'})`)
        } else {
          const s = manager.selectHotbar(parseInt(rest[0], 10))
          print(`Hotbar slot ${s} selected`)
        }
        break
      }
      case 'use': await manager.useHotbarSlot(parseInt(rest[0], 10)); print(`Used hotbar slot ${rest[0]}`); break
      case 'click': {
        const slot = parseInt(rest[0], 10)
        const action = rest[1] || 'left'
        await manager.clickWindowSlot(slot, action)
        print(`Clicked window slot ${slot} (${action})`)
        break
      }
      case 'quickcraft': {
        const slots = String(rest[0] || '').split(',').map((n) => parseInt(n, 10)).filter((n) => !Number.isNaN(n))
        if (!slots.length) { print('Usage: /quickcraft <slotA,slotB,…> [left|right]'); break }
        const right = (rest[1] || 'left') === 'right'
        await manager.quickCraft(slots, right)
        print(`Quick-crafted ${slots.length} slot(s)`)
        break
      }
      case 'open': {
        const view = manager.inventory()
        print(view ? renderView(view) : 'No inventory available (account offline?)')
        break
      }
      case 'close': manager.closeWindow(); print('Close requested'); break
      case 'chat': handleChatCmd(rest); break
      case 'status': printStatus(); break
      case 'quit': case 'exit':
        print('Shutting down…')
        onShutdown().catch(() => process.exit(0))
        break
      default:
        print(`Unknown command "/${cmd}" — try /help`)
    }
  }

  rl.on('line', async (line) => {
    try {
      await handle(line)
    } catch (e) {
      print(`Error: ${e.message}`)
    }
    rl.prompt()
  })

  rl.on('SIGINT', () => {
    print('(^C) Shutting down…')
    onShutdown().catch(() => process.exit(0))
  })

  rl.on('close', () => {
    // stdin closed (piped/EOF) — shut down cleanly
    onShutdown().catch(() => process.exit(0))
  })

  print('Type /help for commands. Anything without "/" is sent as chat to the selected account.')
  return rl
}

module.exports = { startCli }
