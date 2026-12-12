# ⚔ Alt Manager — Minecraft alt-account manager

A cloud-first console + web GUI for managing **multiple Minecraft accounts on servers you own
or have permission to use** (testing, staffing, NPC-style helpers, moderation…).

Built on **Node.js + Mineflayer**, with a **web GUI (HTML/JS over HTTP + WebSocket)** as the
primary interface — works locally **and** headlessly on **Railway / Render / Fly.io / Replit**.
No X11, GTK or display libraries required.

> ## ⚠ Disclaimer / Terms of Service
> This tool is for **personal/testing use on servers you own or have explicit permission to
> automate on**. Do **not** use it to evade bans, bypass anti-cheat, grief, spam, or otherwise
> violate a server's rules or the **Minecraft EULA / Microsoft Services Agreement**.
> The app deliberately refuses to reconnect after a ban-like kick, and includes no features
> for bypassing server protections. You are responsible for how you use it.

---

## Features

| Area | What you get |
|---|---|
| Accounts | Multiple accounts (offline/cracked + Microsoft premium), stored in `config.json` or `MC_ACCOUNTS_JSON` env var, add/remove/edit/list via CLI and GUI |
| Auto-login | Sends `/login <pass>` (and `/register <pass> <pass>` when needed) for AuthMe/LoginSecurity-style servers, with delay + retry limit |
| Auto-reconnect | Detects kicks/timeouts/restarts, reconnects after `RECONNECT_DELAY` up to `RECONNECT_MAX_RETRIES`, stops on ban-like kicks |
| Chat preview | Timestamped console + GUI feed, color-coded (system / player / whisper / error), mention highlighting, logged to `logs/chat.log` |
| Chat & commands | Send chat/commands per account, broadcast to all, ↑/↓ command history |
| Hotbar manager | Visual 9-slot grid, selected-slot highlight, click to select, right-click to **use** the item (eat/throw/place/open) |
| Inventory & chest | Clickable grids for the open container + player inventory; left/right/shift/middle clicks, drop, hotbar-swap and **drag quick-craft** — all mapped to real `Click Container` packets (window id, slot, button, mode) with live server sync |
| Chat manager | Keyword/regex filters, player mutes, mention highlights, rate-limited auto-response triggers |
| Cloud-ready | Binds `0.0.0.0:$PORT`, `/health` endpoint, `Dockerfile`, `railway.json`, `Procfile`, `DATA_DIR` volume persistence, Microsoft **device-code** login printed to console/GUI, auto-connect on boot |

---

## Project layout

```
├─ src/
│  ├─ index.js          entry point (env → config → logger → web → CLI → auto-connect)
│  ├─ config.js         config.json + env var handling (DATA_DIR)
│  ├─ logger.js         logs/connection.log + logs/chat.log
│  ├─ bot.js            one bot: auth, auto-login, auto-reconnect, chat pipeline, clicks
│  ├─ botManager.js     all bots + high-level operations
│  ├─ cli.js            console REPL (/accounts, /say, /hotbar, /click, …)
│  └─ server/web.js     HTTP + WebSocket hub (/health, /api/state, static GUI)
├─ public/              web GUI (index.html, app.js, style.css)
├─ data/                created at runtime: config.json, logs/, authCache/
├─ Dockerfile · railway.json · Procfile · .env.example · config.example.json
```

---

## 1) Local setup

Requirements: **Node.js ≥ 18** (22 recommended).

```bash
npm install
copy .env.example .env        # (Windows)  — or: cp .env.example .env
notepad .env                  # set MC_SERVER_HOST / MC_SERVER_PORT, WEB_PASSWORD…
npm start
```

On first boot a `data/` folder is created. Edit `data/config.json` (or copy
`config.example.json` there first) to add accounts:

```json
{
  "server": { "host": "mc.example.com", "port": 25565, "version": false },
  "accounts": [
    { "name": "Steve",  "password": "hunter2",   "mode": "offline",   "autostart": true },
    { "name": "MyMSA",  "password": "",          "mode": "microsoft", "autostart": false }
  ]
}
```

- `mode: "offline"` → cracked/offline-mode servers (username + AuthMe password)
- `mode: "microsoft"` → premium Java account, device-code sign-in (see below)

Then open **http://localhost:3000** for the GUI, or use the console CLI.

### CLI commands

```
/accounts list
/accounts add <name> <password> [--offline]
/accounts edit <name> <password|mode|autostart> <value>
/accounts remove <name>
/select <account>
/connect <account>        /disconnect <account>       /reconnect <account>
/say <message>            send chat as the selected account
/cmd <command>            run a slash command on the selected account
/broadcast <message>      send chat from every online account
/hotbar                   show hotbar grid + selected slot
/hotbar <0-8>             select hotbar slot
/use <0-8>                right-click/use the item in a hotbar slot
/click <windowSlot> [left|right|shift|middle|throw|throwStack|swap:0-8]
/quickcraft <slotA,slotB,…> [left|right]
/open                     print the current container/inventory view
/close                    close the open container
/chat filter <kw|regex>   /chat unfilter <i|all>
/chat mute <player>       /chat unmute <player>
/chat responses           /chat response add <regex> | <reply>   /chat response remove <i>
/status  /help  /quit
anything else             sent as chat to the selected account
```

---

## 2) Railway deployment in 3 steps

1. **Push this repo to GitHub** → on [railway.app](https://railway.app) create
   **New Project → Deploy from GitHub repo**. The `Dockerfile`/`railway.json` are detected
   automatically (start command `node src/index.js`, health check `/health`).
2. **Add a volume** for persistence: Service → *Settings → Volumes* → mount path **`/data`**,
   and set the variable **`DATA_DIR=/data`**. Then set your env vars:
   `WEB_PASSWORD`, `MC_SERVER_HOST`, `MC_SERVER_PORT`, and accounts via
   `MC_ACCOUNTS_JSON` (or drop a `config.json` into the volume).
3. **Deploy & open** the generated public URL. All accounts with `autostart` connect
   automatically on every boot/restart, and re-authenticate after reconnecting.

`Procfile` is included for hosts that prefer buildpacks instead of Docker.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Web GUI + WebSocket port (Railway sets this) |
| `WEB_PASSWORD` | *(none)* | Protects the dashboard + WebSocket (`?key=` auth) — **set this when exposed publicly** |
| `DATA_DIR` | `./data` | Where `config.json`, `logs/`, `authCache/` live (mount a volume here) |
| `MC_SERVER_HOST` | `localhost` | Minecraft server address |
| `MC_SERVER_PORT` | `25565` | Minecraft server port |
| `MC_VERSION` | `false` | Pin protocol version (e.g. `1.20.4`), auto-detect if false |
| `MC_ACCOUNTS_JSON` | *(none)* | JSON array of accounts — **never written to disk** |
| `AUTO_LOGIN_CMD` | `/login {password}` | AuthMe-style login command template |
| `AUTO_LOGIN_DELAY` | `1500` | ms between login attempts / after spawn |
| `RECONNECT_DELAY` | `5000` | ms before each reconnect attempt |
| `RECONNECT_MAX_RETRIES` | `5` | Retry limit (ban kicks never retry) |
| `AUTO_CONNECT` | `true` | Connect all `autostart` accounts on boot |
| `AUTO_CONNECT_STAGGER_MS` | `3000` | Delay between each account's connect on boot |
| `DISABLE_CLI` | `false` | `true` disables the console REPL (cloud hosts) |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error` |

Secrets come **only** from env vars or the `DATA_DIR` volume — nothing is hardcoded.
Env-supplied accounts are kept in memory only, never persisted into `config.json`.

---

## 3) Web GUI usage & click mappings

- **Sidebar** — accounts with live status dots; add/remove/connect/disconnect/select.
- **Mini hotbar (top)** — *left-click* a slot to **select** it, *right-click* to **use** the item
  (eat food, throw ender pearl, place block, open a held container…).
- **Console** — live chat (system/player/whisper/error color-coded, mentions highlighted);
  send messages or `/commands` to the selected account, or tick **broadcast** for all.
- **Inventory panel** — the open chest/container (any size 9×1…9×6) renders when the server
  opens a window; player inventory (27) + hotbar (9) are always shown below it.

Slot interactions (mapped to real `Click Container` packets — window id, slot, button, mode):

| Input | Packet action |
|---|---|
| Left-click | PICKUP (mode 0, button 0) — take/place stack |
| Right-click | PICKUP (mode 0, button 1) — split stack / place one / use |
| Shift + left-click | QUICK_MOVE (mode 1) — quick move between regions |
| Middle-click | grab a full stack / clone (mode 3) |
| Alt + click | THROW one item (mode 4) |
| Press **1–9** while hovering | SWAP with that hotbar slot (mode 2) |
| Drag across slots (left/right) | QUICK_CRAFT "paint" split (mode 5: start 0/4 → add 1/5 → end 2/6) |

Slot cells show item icons, counts and durability bars; hover for a tooltip with the display
name, lore and NBT summary. Everything refreshes in real time via WebSocket as the server
sends `Set Slot` / `Window Items` updates, and the view re-syncs after every click.

---

## 4) Microsoft auth on a headless host (device-code flow)

Microsoft accounts sign in via the **OAuth device-code flow** (handled by
`minecraft-protocol`/`prismarine-auth` under the hood):

1. Connect a `mode: "microsoft"` account.
2. If no valid token is cached, a line appears in the **server console** and in the **web GUI**:
   `Microsoft sign-in needed for "MyMSA" → open https://www.microsoft.com/link and enter code: XXXX-XXXX`
3. Open that URL **on your phone or any browser**, enter the code, sign in with the Microsoft
   account that owns the Java profile.
4. Tokens are cached in `DATA_DIR/authCache/<account>/`, so restarts and reconnects do **not**
   ask again until the refresh token expires (then a new code is printed).

No local browser or display is ever required — ideal for Railway/Render/Fly.io.

---

## Logs & persistence

- `DATA_DIR/logs/connection.log` — connects, kicks, errors, auth, reconnects
- `DATA_DIR/logs/chat.log` — every chat line, per account, timestamped
- `DATA_DIR/config.json` — accounts + settings (saved on every edit)
- `DATA_DIR/authCache/` — Microsoft tokens (so device-code login is one-time)

## Troubleshooting

- **"Server didn't respond to transaction…"** — the view went stale (e.g. the container closed
  server-side). Reopen the window; the GUI resyncs automatically within 5 s.
- **Offline account rejected** — the server is in online-mode; that account must be
  `mode: "microsoft"`.
- **Auto-login not firing** — the AuthMe prompt wording differs; tune `autoLogin.loginTrigger` /
  `registerTrigger` regexes in `config.json`.
- **GUI asks for a password** — you set `WEB_PASSWORD`; the key is stored in your browser's
  localStorage.

## License

MIT — use responsibly and only where you have permission.
