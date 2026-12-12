'use strict'
/* Web GUI for Alt Manager — talks to the Node backend over WebSocket.
 *
 * Click mappings (inventory grids):
 *   left            → PICKUP            (take / place stack)
 *   right           → PICKUP, right btn (split stack / place one)
 *   shift + left    → QUICK_MOVE        (move between regions)
 *   middle          → PICKUP_ALL / grab (mode 3)
 *   alt + click     → THROW one         (mode 4)
 *   keys 1–9 hover  → SWAP with hotbar  (mode 2)
 *   drag over slots → QUICK_CRAFT       (mode 5, "paint" split)
 * Mini hotbar: left-click = select slot, right-click = use item.
 */

const $ = (sel) => document.querySelector(sel)

const state = {
  key: localStorage.getItem('altKey') || '',
  accounts: [],
  selected: null,
  server: {},
  invByAccount: {},
  textureVer: '1.20.1', // server version — selects the mcasset texture folders
  history: [],
  historyIdx: -1,
  ws: null,
  hoverSlot: null
}

/* ---------------- helpers ---------------- */

const ENTITIES = { '\u0026': '\u0026amp;', '<': '\u0026lt;', '>': '\u0026gt;', '"': '\u0026quot;', "'": '\u0026#39;' }
function esc (s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ENTITIES[c])
}

/** Short human label for a slot fallback (underscores → spaces). */
function shortLabel (item) {
  const base = String((item && (item.displayName || item.name)) || '?').replace(/_/g, ' ')
  return base.length > 14 ? base.slice(0, 13) + '…' : base
}

/**
 * Texture source: the mcasset.cloud CDN serves the real vanilla jar textures
 * per version — including 1.20.1 with its MODERN folder names (singular
 * item/ + block/, animated compass/clock frames). The 1.8.9 branch keeps the
 * legacy plural folders + alias names. The clean text label is the fallback.
 */
const TEX_DEFAULT_VER = '1.20.1'
const TEX_BASE = 'https://assets.mcasset.cloud'
const GH_BASE = 'https://raw.githubusercontent.com/PrismarineJS/minecraft-assets/master/data'
// 1.8.9 legacy texture names (only used when the server is 1.8.x)
const LEGACY_ALIASES = {
  cooked_beef: 'items/beef_cooked',
  cooked_porkchop: 'items/porkchop_cooked',
  cooked_chicken: 'items/chicken_cooked',
  cooked_mutton: 'items/mutton_cooked',
  golden_apple: 'items/apple_golden',
  golden_carrot: 'items/carrot_golden',
  grass_block: 'blocks/grass_top',
  planks: 'blocks/planks_oak',
  bow: 'items/bow_standby'
}
const ENTITY_TEXTURES = {
  chest: 'entity/chest/normal.png',
  ender_chest: 'entity/chest/ender.png'
}

/** Pick the assets folder + folder naming for a server version. */
function texRoot (ver) {
  const v = String(ver || TEX_DEFAULT_VER)
  if (v.startsWith('1.8')) return { base: `${TEX_BASE}/1.8.9/assets/minecraft/textures`, plural: true }
  // 1.13+ jars use singular folder names; unknown versions default to 1.20.1
  return { base: `${TEX_BASE}/1.20.1/assets/minecraft/textures`, plural: false }
}

/** Ordered candidate URLs for one item, version-aware. */
function texCandidates (item) {
  const name = String(item.name || '')
  const enc = encodeURIComponent(name)
  const { base, plural } = texRoot(state.textureVer)
  const ifold = plural ? 'items' : 'item'
  const bfold = plural ? 'blocks' : 'block'
  const c = []
  if (plural && LEGACY_ALIASES[name]) c.push(`${base}/${LEGACY_ALIASES[name]}.png`)
  if (!plural) {
    // 1.20.1 animated item textures need a mid-frame name
    if (name === 'compass') c.push(`${base}/item/compass_16.png`)
    if (name === 'clock') c.push(`${base}/item/clock_16.png`)
  }
  if (ENTITY_TEXTURES[name]) c.push(`${base}/${ENTITY_TEXTURES[name]}`)
  c.push(`${base}/${ifold}/${enc}.png`, `${base}/${bfold}/${enc}.png`)
  // Vanilla splits directional blocks into *_top/_front/_side textures
  // (crafting_table → crafting_table_top.png, grass_block → grass_block_top.png, …)
  for (const s of ['_top', '_front', '_side']) {
    c.push(`${base}/${bfold}/${enc}${s}.png`)
  }
  return [...new Set(c)]
}

/**
 * Render one item slot: real 1.20.1 texture (mcasset.cloud chain + barrier as
 * the last image fallback), and a data-tooltip attribute carrying the
 * pre-parsed name/lore/durability HTML — decoded and shown by the
 * #custom-tooltip listeners below.
 */
function renderItemSlot (item) {
  if (!item) return '<div class="icon empty">·</div>'
  const label = esc(shortLabel(item))
  const cands = texCandidates(item)
  const root = texRoot(state.textureVer)
  cands.push(`${root.base}/${root.plural ? 'items' : 'item'}/barrier.png`) // "missing texture" fallback
  // onerror chain: step through the candidate URLs; after the last one, hide
  // the image and reveal the clean text label (no broken-image icons).
  const onerror = `const c=JSON.parse(this.dataset.cands);const i=(+this.dataset.i||0)+1;if(i<c.length){this.dataset.i=i;this.src=c[i]}else{this.style.display='none';this.parentElement.querySelector('.fallback').style.display='flex'}`
  const candsJson = JSON.stringify(cands).replace(/'/g, '&#39;')
  return `<img class="item-img" src="${cands[0]}" data-cands='${candsJson}' alt="" loading="lazy" draggable="false"
            onerror="${onerror}">
          <div class="icon fallback" style="display:none">${label}</div>`
}

/**
 * Build the custom tooltip HTML (title + parsed lore + durability) and store
 * it URI-encoded in the slot's data-tooltip attribute.
 */
function tooltipFor (item) {
  let html = `<div class="tt-title">${esc(item.displayName || item.name)}</div>`
  for (const line of (item.lore || [])) {
    const clean = String(line).replace(/§[0-9a-fk-or]/g, '')
    if (clean.trim()) html += `<div class="tt-lore">${esc(clean)}</div>`
  }
  if (item.durabilityUsed != null && item.maxDurability) {
    html += `<div class="tt-lore">Durability: ${item.maxDurability - item.durabilityUsed} / ${item.maxDurability}</div>`
  }
  return encodeURIComponent(html)
}

/** Plain-text version of the tooltip for native titles (mini hotbar). */
function itemText (item) {
  let t = item.displayName || item.name
  if (item.count > 1) t += ` ×${item.count}`
  if (item.durabilityUsed != null && item.maxDurability) t += `\nDurability: ${item.maxDurability - item.durabilityUsed} / ${item.maxDurability}`
  for (const l of (item.lore || [])) t += `\n${l}`
  return t
}

/* ---------------- custom tooltip (mouseover/mousemove/mouseout) ---------------- */

// Event delegation: works for every dynamically rendered slot without
// re-binding listeners. The tooltip HTML is carried URI-encoded in the slot's
// data-tooltip attribute (pre-parsed on the backend — no raw JSON/NBT).
let hoveredTooltipSlot = null

document.addEventListener('mouseover', (e) => {
  const cell = e.target.closest ? e.target.closest('.slot') : null
  state.hoverSlot = cell && cell.dataset.slot ? Number(cell.dataset.slot) : null

  const slot = e.target.closest ? e.target.closest('.slot[data-tooltip]') : null
  if (slot && slot.getAttribute('data-tooltip') !== hoveredTooltipSlot) {
    let tooltip = document.getElementById('custom-tooltip')
    if (!tooltip) {
      tooltip = document.createElement('div')
      tooltip.id = 'custom-tooltip'
      document.body.appendChild(tooltip)
    }
    tooltip.innerHTML = decodeURIComponent(slot.getAttribute('data-tooltip'))
    tooltip.style.display = 'block'
    hoveredTooltipSlot = slot.getAttribute('data-tooltip')
  } else if (!slot) {
    hideCustomTooltip()
  }
})

document.addEventListener('mousemove', (e) => {
  const tooltip = document.getElementById('custom-tooltip')
  if (!tooltip || tooltip.style.display !== 'block') return
  // Follow the mouse, clamped to the viewport
  tooltip.style.left = Math.max(4, Math.min(window.innerWidth - 260, e.pageX + 15)) + 'px'
  tooltip.style.top = Math.max(4, Math.min(window.innerHeight - 140, e.pageY + 15)) + 'px'
})

document.addEventListener('mouseout', (e) => {
  const to = e.relatedTarget
  if (!to || !(to.closest && to.closest('.slot[data-tooltip]'))) {
    hideCustomTooltip()
  }
  if (!to || !(to.closest && to.closest('.slot'))) state.hoverSlot = null
})

function hideCustomTooltip () {
  const tooltip = document.getElementById('custom-tooltip')
  if (tooltip) tooltip.style.display = 'none'
  hoveredTooltipSlot = null
}

/* ---------------- WebSocket plumbing ---------------- */

function wsUrl () {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/?key=${encodeURIComponent(state.key)}`
}

function connect () {
  state.ws = new WebSocket(wsUrl())
  state.ws.onopen = () => $('#authOverlay').classList.add('hidden')
  state.ws.onmessage = (ev) => { try { handle(JSON.parse(ev.data)) } catch (_) {} }
  state.ws.onclose = (ev) => {
    if (ev.code === 4001) { askKey('Wrong password — try again.'); return }
    setTimeout(connect, 1500)
  }
  state.ws.onerror = () => {}
}

function send (msg) {
  if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(msg))
}

function handle (msg) {
  switch (msg.type) {
    case 'snapshot':
      state.accounts = msg.accounts || []
      state.selected = msg.selected
      state.server = msg.server || {}
      for (const a of state.accounts) {
        if (a.inv) {
          state.invByAccount[a.name] = a.inv
          if (a.inv.version) state.textureVer = a.inv.version
        }
      }
      $('#serverLine').textContent = `${state.server.host || '?'}:${state.server.port || '?'}`
      renderAccounts(); renderInventory(); renderMiniHotbar()
      break
    case 'chat': addChatLine(msg); break
    case 'botState': {
      const a = state.accounts.find((x) => x.name === msg.account)
      if (a) { a.state = msg.state; a.detail = msg.detail }
      renderAccounts()
      break
    }
    case 'inv':
      state.invByAccount[msg.account] = msg.view
      if (msg.view && msg.view.version) state.textureVer = msg.view.version
      if (msg.account === state.selected) {
        renderInventory(); renderMiniHotbar()
      } else {
        // Diagnostic: window opened on a different account than the one shown
        console.log('[GUI] inv update for NON-selected account:', msg.account, '(selected:', state.selected + ')')
      }
      break
    case 'authCode':
      addChatLine({ account: msg.account, text: '🔐 ' + msg.message, kind: 'error', ts: Date.now(), mention: true })
      break
    case 'result':
      addChatLine({ account: 'system', text: `[${msg.action || 'action'}] ${msg.ok ? 'OK' : 'ERROR'} — ${msg.message || ''}`, kind: msg.ok ? 'system' : 'error', ts: Date.now() })
      break
  }
}

/* ---------------- accounts ---------------- */

function renderAccounts () {
  const list = $('#accountList')
  list.innerHTML = ''
  for (const a of state.accounts) {
    const card = document.createElement('div')
    card.className = 'account' + (a.name === state.selected ? ' selected' : '')
    const connected = !['offline', 'failed', 'banned'].includes(a.state)
    card.innerHTML = `
      <div class="row">
        <span class="dot ${esc(a.state)}"></span>
        <b class="nm">${esc(a.name)}</b>
        <span class="badge ${esc(a.mode)}">${a.mode === 'microsoft' ? 'MS' : 'OFF'}</span>
      </div>
      <div class="detail">${esc(a.state)}${a.detail ? ' — ' + esc(a.detail) : ''}${a.registered ? ' · registered' : ''}</div>
      <div class="btns">
        <button data-act="select" class="ghost">Select</button>
        ${connected
          ? '<button data-act="disconnect" class="ghost">Disconnect</button>'
          : '<button data-act="connect">Connect</button>'}
        <button data-act="remove" class="danger">✕</button>
      </div>`
    card.addEventListener('click', (e) => {
      const act = e.target && e.target.dataset && e.target.dataset.act
      if (!act) return
      e.stopPropagation()
      if (act === 'select') send({ type: 'selectAccount', name: a.name })
      if (act === 'connect') send({ type: 'connect', name: a.name })
      if (act === 'disconnect') send({ type: 'disconnect', name: a.name })
      if (act === 'remove' && confirm(`Remove account "${a.name}"?`)) send({ type: 'removeAccount', name: a.name })
    })
    list.appendChild(card)
  }
  $('#selectedName').textContent = state.selected || '—'
}

/* ---------------- inventory grids ---------------- */

function currentView () { return state.invByAccount[state.selected] || null }

function buildGrid (area, view, region) {
  const r = view.regions[region]
  if (!r) return
  for (let i = 0; i < r.size; i++) {
    const slot = r.start + i
    const item = view.items[slot]
    const cell = document.createElement('div')
    cell.className = 'slot' + (region === 'hotbar' && view.heldSlot === i ? ' held' : '')
    cell.dataset.slot = slot
    if (item) {
      cell.innerHTML = `
        ${renderItemSlot(item)}
        ${item.count > 1 ? `<span class="count">${item.count}</span>` : ''}
        ${item.durabilityUsed != null && item.maxDurability ? `<div class="durability-bar"><div class="durability-fill" style="width:${Math.max(2, Math.round(100 - (item.durabilityUsed / item.maxDurability) * 100))}%"></div></div>` : ''}`
      // Tooltip content is pre-parsed on the backend and carried URI-encoded —
      // the document-level mouseover/mousemove/mouseout listeners show it.
      cell.setAttribute('data-tooltip', tooltipFor(item))
    } else {
      cell.innerHTML = '<div class="icon empty">·</div>'
    }
    attachSlotPointer(cell)
    area.appendChild(cell)
  }
}

function renderInventory () {
  const view = currentView()
  // Debug: open DevTools (F12) → Console. Every inventory/window update should
  // log here — if you never see this when right-clicking the compass, the
  // WebSocket is not delivering updates.
  console.log('[GUI] renderInventory', view
    ? { windowId: view.windowId, hasContainer: view.hasContainer, title: view.title, slots: view.regions.container && view.regions.container.size }
    : null)
  const cArea = $('#containerArea')
  cArea.innerHTML = ''
  if (view && view.hasContainer) {
    // Render ANY open window as the server menu — no title/type checks.
    // Hylex-style menus (generic_9x6, custom titles) render like a chest.
    // The title comes raw from the backend (e.g. "What you'd like to do?").
    $('#containerLabel').textContent = `Server Menu — ${view.title || 'Server Menu'} (window #${view.windowId})`
    cArea.style.display = 'grid' // force visible
    buildGrid(cArea, view, 'container')
  } else {
    $('#containerLabel').textContent = 'Server Menu — none open (right-click the compass in the hotbar above)'
    cArea.style.display = 'none'
    cArea.innerHTML = ''
  }
  const mArea = $('#mainArea'); mArea.innerHTML = ''
  const hArea = $('#hotbarArea'); hArea.innerHTML = ''
  if (view) {
    buildGrid(mArea, view, 'main')
    buildGrid(hArea, view, 'hotbar')
  }
}

function clickActionFromEvent (e) {
  if (e.button === 1) return 'middle'
  if (e.button === 2) return 'right'
  if (e.altKey) return 'throw'
  if (e.shiftKey) return 'shift'
  return 'left'
}

/* Drag tracking: mousedown starts a possible drag; if the pointer crosses more
 * than one slot before mouseup it becomes a QUICK_CRAFT "paint" action. */
let drag = null

function attachSlotPointer (cell) {
  cell.addEventListener('contextmenu', (e) => e.preventDefault())
  cell.addEventListener('mousedown', (e) => {
    if (e.button === 0 || e.button === 2) {
      drag = { right: e.button === 2, slots: new Set([Number(cell.dataset.slot)]), moved: false }
      e.preventDefault()
    }
  })
  cell.addEventListener('mouseenter', () => {
    if (drag) {
      drag.slots.add(Number(cell.dataset.slot))
      drag.moved = true
      cell.classList.add('qc')
    }
  })
}

document.addEventListener('mouseup', (e) => {
  if (!drag) return
  const d = drag
  drag = null
  document.querySelectorAll('.slot.qc').forEach((el) => el.classList.remove('qc'))
  if (d.moved && d.slots.size > 1) {
    send({ type: 'quickCraft', slots: [...d.slots], right: d.right, account: state.selected })
    return
  }
  const cell = e.target && e.target.closest ? e.target.closest('.slot') : null
  if (cell && cell.dataset.slot) {
    send({ type: 'click', slot: Number(cell.dataset.slot), action: clickActionFromEvent(e), account: state.selected })
  }
})

document.addEventListener('keydown', (e) => {
  if (!/^[1-9]$/.test(e.key) || state.hoverSlot == null) return
  const el = document.activeElement
  if (el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA')) return
  send({ type: 'click', slot: state.hoverSlot, action: 'swap:' + (Number(e.key) - 1), account: state.selected })
  e.preventDefault()
})

/* ---------------- mini hotbar (select / use) ---------------- */

function renderMiniHotbar () {
  const view = currentView()
  const bar = $('#miniHotbar')
  bar.innerHTML = ''
  for (let i = 0; i < 9; i++) {
    const r = view && view.regions.hotbar
    const slot = r ? r.start + i : 36 + i
    const item = view ? view.items[slot] : null
    const cell = document.createElement('div')
    cell.className = 'mslot' + (view && view.heldSlot === i ? ' held' : '')
    cell.innerHTML = item
      ? renderItemSlot(item) + (item.count > 1 ? `<span class="count">${item.count}</span>` : '')
      : String(i + 1)
    cell.title = item ? `${i}: ${itemText(item)}` : `Hotbar ${i} (empty)`
    cell.addEventListener('click', () => send({ type: 'hotbarSelect', slot: i, account: state.selected }))
    cell.addEventListener('contextmenu', (e) => { e.preventDefault(); send({ type: 'useSlot', slot: i, account: state.selected }) })
    bar.appendChild(cell)
  }
  const held = view && view.heldItem
  $('#heldInfo').textContent = 'Held: ' + (held ? `${held.displayName}${held.count > 1 ? ' ×' + held.count : ''}` : '—')
}

/* ---------------- chat feed ---------------- */

function addChatLine (m) {
  const feed = $('#chatFeed')
  const div = document.createElement('div')
  div.className = 'line ' + (m.kind || 'system') + (m.mention ? ' mention' : '')
  const time = new Date(m.ts || Date.now()).toLocaleTimeString()
  div.innerHTML = `<span class="t">${time}</span><span class="a">${esc(m.account)}</span>${esc(m.text)}`
  feed.appendChild(div)
  while (feed.children.length > 400) feed.removeChild(feed.firstChild)
  feed.scrollTop = feed.scrollHeight
}

/* ---------------- forms ---------------- */

$('#chatForm').addEventListener('submit', (e) => {
  e.preventDefault()
  const input = $('#chatInput')
  const text = input.value.trim()
  if (!text) return
  if ($('#bcAll').checked) {
    if (text.startsWith('/')) send({ type: 'broadcastCommand', command: text.slice(1) })
    else send({ type: 'broadcast', text })
  } else if (text.startsWith('/')) {
    send({ type: 'command', command: text, account: state.selected })
  } else {
    send({ type: 'chat', text, account: state.selected })
  }
  state.history.push(text)
  if (state.history.length > 200) state.history.shift()
  state.historyIdx = state.history.length
  input.value = ''
})

$('#chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' && state.historyIdx > 0) {
    state.historyIdx--
    $('#chatInput').value = state.history[state.historyIdx]
    e.preventDefault()
  } else if (e.key === 'ArrowDown') {
    if (state.historyIdx < state.history.length - 1) {
      state.historyIdx++
      $('#chatInput').value = state.history[state.historyIdx]
    } else {
      state.historyIdx = state.history.length
      $('#chatInput').value = ''
    }
    e.preventDefault()
  }
})

$('#addForm').addEventListener('submit', (e) => {
  e.preventDefault()
  const f = e.target
  send({ type: 'addAccount', name: f.name.value.trim(), password: f.password.value, mode: f.mode.value, autostart: f.autostart.checked })
  f.reset()
  f.autostart.checked = true
})

$('#closeWinBtn').addEventListener('click', () => send({ type: 'closeWindow', account: state.selected }))

/* ---------------- auth ---------------- */

function askKey (msg) {
  $('#authOverlay').classList.remove('hidden')
  $('#authError').textContent = msg || ''
  setTimeout(() => $('#authKey').focus(), 50)
}

function tryKey () {
  state.key = $('#authKey').value
  localStorage.setItem('altKey', state.key)
  try { if (state.ws) state.ws.close() } catch (_) {}
  connect()
}

$('#authBtn').addEventListener('click', tryKey)
$('#authKey').addEventListener('keydown', (e) => { if (e.key === 'Enter') tryKey() })

/* ---------------- boot ---------------- */

connect()
