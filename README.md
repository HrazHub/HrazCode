# HrazCode

**Keep OpenCode working when you hit the free limit.**

HrazCode gives OpenCode a fresh internet address the moment the limit appears and tells it to continue, so your chat keeps going.

## What's new in 4.0.0

- **Insights, local to this PC** — a new dashboard shows tokens, cache hits, chats, top projects and models, recent chats and HrazCode's protection counters for the last 7, 14 or 30 days. It reads OpenCode's database strictly read-only, caches results for a few seconds and never uploads anything.
- **Command Palette** — press `Ctrl+K` (or `Ctrl+/`) to jump to any section or run actions like getting a new IP, switching theme or language, exporting settings or refreshing Insights, all from the keyboard.
- **Backup & Restore** — export your HrazCode preferences (tray, notifications, updates, OpenCode extras, language and theme) to one JSON file, restore them later or on another PC, or reset them to defaults. Chats, projects and proxies are never included.
- **Validated restores** — every key and value is checked before anything changes, the exact changes are listed and you confirm first. Resetting asks for confirmation too.
- **Fits both views** — the Insights button joins the rail in Simple and Advanced views, and the top bar has a palette button with the `Ctrl+K` hint, in English and Spanish.
- **OpenCode Desktop 2.6+ support** — OpenCode Desktop 2.6 switched to a native app (`opencode-desktop.exe`). HrazCode now finds and opens it, keeps `opencode://` links on it, uses its newest bundled CLI and keeps auto-rotate and auto-continue working, so OpenCode updates no longer end in "cannot find opencode.exe". The native app's files are never modified; the wordmark, limit-card hiding and extras stay Electron-only (up to 2.5.x).
- **Kept as before** — limit handling, auto-rotate, auto-continue, signed updates and maintenance work as in 3.2.0 on the CLI and on OpenCode Desktop (Electron up to 2.5.x and the native 2.6+ app).
- **Version 4.0.0 everywhere** — the app, the exe properties, the installer and the website all report the same version.

See [CHANGELOG.md](CHANGELOG.md) for the complete list.

## What it does

[OpenCode](https://opencode.ai/) has a free tier with a usage limit, counted per internet address. When you reach it, OpenCode stops answering and shows a "free usage limit" message.

HrazCode runs quietly next to OpenCode and:

1. **Watches** OpenCode's log for the limit message.
2. **Hops** to a fresh internet address (through Cloudflare's free WARP app) in about 10 seconds.
3. **Continues** your chat: it clears the limit banner, sends "continue" for you and checks that it arrived.

Your chats and history are never changed or uploaded. You just keep working.

It is free and open source (MIT). It never asks for money or an account.

## What you need

| | |
|---|---|
| **Windows 10 or 11** (64-bit) | |
| **OpenCode** | The Desktop app (including 2.6+) or the `opencode` command. [Get OpenCode](https://opencode.ai/) |
| **Cloudflare WARP** (free) | The "1.1.1.1" app. HrazCode uses it to get fresh addresses. [Get WARP](https://one.one.one.one/) |
| **Microsoft Edge WebView2** | Windows 10 and 11 normally have it already. |
| **Antigravity IDE** (optional) | If installed, it unlocks the **Launch in Antigravity** quick action. HrazCode finds it automatically. |

You do **not** need Python or any coding knowledge.

## Install

1. **Install OpenCode** and open it once so it sets itself up.
2. **Install Cloudflare WARP** and open it once to accept its terms. No account needed, and you don't have to switch it on.
3. **Run `HrazCode-Setup.exe`** and follow the wizard. It installs HrazCode for your user account, adds a Start Menu shortcut and can launch it when it finishes.
4. **Use OpenCode as usual.**

HrazCode updates itself from [HrazHub/HrazCode](https://github.com/HrazHub/HrazCode) with signed releases, and shows maintenance notices from that repository automatically. There is no ranking, no ad delivery and no forced update gate.

## Everyday use

HrazCode lives in the **tray** (the icons by the clock). The dot on its icon tells you how things are:

| Dot | Meaning |
|---|---|
| Green | Everything is working. |
| Amber | Working, but something needs a look (or HrazCode is switching to a new address). |
| Red | OpenCode can't work right now. Open HrazCode and press **Fix everything**. |

**Click the icon** to open HrazCode. **Right-click it** for quick actions: **Get a new IP**, **Fix everything** and **Quit HrazCode**.

Closing the window with **X** keeps HrazCode running in the tray. Use **Quit HrazCode** to close it completely.

### The window

HrazCode 4.0 uses the **Control Deck** layout: a navigation rail on the left (a strip along the top in narrow windows) that follows your scroll position, a status console at the top, and the footer inspector that explains whatever your mouse is resting on.

- **Simple**: is it working, launch OpenCode Desktop, the standalone CLI or Antigravity, get a new IP, protection on/off, token usage, Insights.
- **Advanced**: adds the shield and connection sections, logs, error history, repair tools and settings (including **Backup & restore**) to the same deck.
- **Insights**: a local-only dashboard with tokens, cache hits, chats, top projects and models, recent chats and protection counters for the last 7, 14 or 30 days. The range buttons and refresh button sit in its header.
- **Command palette**: press `Ctrl+K` or `Ctrl+/` (or use the search button in the top bar) to jump to any visible section, run actions such as **Get a new IP** or **Refresh Insights**, or switch theme, language and view. `Esc` closes it.
- **Theme**: choose **Automatic**, **Dark** (deep navy) or **Light** (ice paper) in the settings or from the palette.
- **What's new**: click the version in the top bar, or open **Advanced → HrazCode app**, to read the 4.0.0 release notes.

### Backup & restore

Open **Advanced → HrazCode app → Backup & restore** (or use the command palette). A backup is a small JSON file holding only your HrazCode preferences: close to tray, start with Windows, the notification switches, the HrazCode wordmark, OpenCode extras, the limit-banner switch, automatic updates, auto-switch to Tor, new chat at limit, language and theme. Chats, projects, proxies, used IPs and internal flags are never exported. Restoring shows exactly what will change and asks before touching anything; **Reset** returns those preferences to their defaults and asks first too.

### Updates and maintenance

- **Automatic updates** are on by default. HrazCode reads `latest.json` from `raw.githubusercontent.com/HrazHub/HrazCode/main`, verifies its Ed25519 signature and the exe's SHA-256, and downloads only from `github.com/HrazHub/HrazCode/releases/download/`. A verified update shows in the update bar with **Update now**, or installs by itself the next time HrazCode starts.
- **You stay in control**: turn **Automatic updates** off under **Advanced → HrazCode app** to check only when you press **Check for updates**, and turn **Notify me when an update is ready** on or off separately. `HRAZCODE_NO_AUTOUPDATE=1` skips installing a staged update at startup.
- **Maintenance notices** come from `raw.githubusercontent.com/HrazHub/HrazCode/main/notices.json` and are checked every 5 minutes. A `notice` mode shows a banner and popup, `block_soft` pauses the app with a "continue anyway" option, and `block` pauses the app and stops IP rotation until maintenance ends. `%LOCALAPPDATA%\HrazCode\skip_maintenance.flag` bypasses maintenance on a development PC.

### Launching OpenCode

- **Launch OpenCode Desktop** opens the original OpenCode Desktop (Electron up to 2.5.x or the native 2.6+ app), already routed through HrazCode.
- **Launch OpenCode CLI** opens a standalone terminal window running the protected `opencode` command.
- **Launch in Antigravity** opens Antigravity IDE with that same protected `opencode` command in its integrated terminal. Each click uses a fresh workspace under `%LOCALAPPDATA%\HrazCode\antigravity`, so it opens a new Antigravity window and terminal instead of focusing an old one. Antigravity IDE must be installed for this button; the other launch buttons are unchanged.
- **Get a new IP** switches address without restarting OpenCode.

### Connection type

- **Only OpenCode** *(recommended)*: only OpenCode goes through Cloudflare. Your browser, games and calls stay on your normal internet and are never interrupted when HrazCode switches address.
- **Whole PC**: everything on your computer goes through Cloudflare WARP.
- **Other routes:** Tor, your own proxy list, or "clean endpoints" for networks where Cloudflare is slow or blocked.

### Extras in OpenCode Desktop

HrazCode adds a few small things to Electron OpenCode Desktop, up to 2.5.x (each one can be turned off under **Advanced → HrazCode app**): voice typing in the chat box, a website or icon for each project, and the HrazCode mark on the start screen. The native OpenCode Desktop 2.6+ app is never modified; launching, protection, auto-rotate and auto-continue still work.

## Something isn't working?

Press **Fix everything** first. It solves most problems.

- **HrazCode doesn't open, or opens and closes by itself:** wait a minute, check the tray, and check your antivirus. Antivirus programs often stop apps that aren't signed yet.
- **OpenCode says "Unable to connect":** HrazCode's background service isn't running. Open HrazCode and press **Fix everything**.
- **The limit banner is still there:** wait about 10 seconds, then press **Get a new IP** or type `continue` yourself.
- **Still stuck?** Open **Advanced → Setup** and press **Copy diagnostics**, then include it with a bug report.

## What HrazCode changes on your PC

Everything runs on your computer. To do its job, HrazCode:

- switches Cloudflare WARP's settings (mode and protocol) when you pick a connection type;
- points OpenCode at HrazCode's local connection (`127.0.0.1:41987`) through OpenCode's own settings;
- runs two background helpers (one keeps the connection healthy, one watches for the limit), plus a "start with Windows" entry you can turn off;
- creates a small local workspace under `%LOCALAPPDATA%\HrazCode\antigravity` and starts Antigravity IDE with it when you press **Launch in Antigravity** (only then);
- checks GitHub for signed HrazCode updates and maintenance notices, keeps the verified update under `%LOCALAPPDATA%\HrazCode\update` and the last notices copy at `%LOCALAPPDATA%\HrazCode\notices.json`, and swaps its own exe when a verified update is installed;
- while Launch OpenCode CLI or Launch in Antigravity is open, remembers that window's local OpenCode server under `%LOCALAPPDATA%\HrazCode\lane\servers` (its loopback port, process ID and that launch's random password) so automatic continue can reach the same terminal window; the record is removed when the window closes;
- reads OpenCode's local database strictly read-only to build the **Insights** dashboard (nothing is uploaded, and a missing or old database just shows an empty state);
- saves a settings backup only when you press **Export** (to the JSON file you choose in the save dialog) and reads one only when you press **Restore**;
- clears OpenCode Desktop's "free limit" lock after switching address (`drafts.sqlite` on Electron versions up to 2.5.x, `opencode.sqlite` on the native 2.6+ app), without touching your chats;
- patches Electron OpenCode Desktop's `app.asar` (up to 2.5.x) so the "free limit" card doesn't hide the chat box, and for the extras above (a backup is kept and restored on uninstall); the native OpenCode Desktop 2.6+ app is never modified.

**Uninstall:** open HrazCode, switch to **Advanced** and press **Uninstall** (under Setup), or use **Apps & features** in Windows. That stops the background helpers, removes the startup entry and puts OpenCode back as it was.

## For advanced users

<details>
<summary><b>How it works</b></summary>

OpenCode's free limit is counted per internet address (an IPv6 `/64` block on WARP). HrazCode routes OpenCode through a small local proxy on `127.0.0.1:41987` and sends that traffic out through Cloudflare WARP. When the limit appears in OpenCode's log, it asks WARP for a new address, removes OpenCode Desktop's local free-limit lock from `drafts.sqlite` (history tables are never modified) and sends `continue` with `opencode run --session <id> continue`, then checks OpenCode's database that it arrived.

For a chat open in a protected CLI window (Launch OpenCode CLI or Launch in Antigravity), the continue goes to that window's own live loopback server instead: HrazCode records the server's port and per-launch password under `%LOCALAPPDATA%\HrazCode\lane\servers` while the window is open, matches the chat to the server whose TUI tab file (`tabs-<sha256(server URL)>.json`) lists it, and runs `opencode --server http://127.0.0.1:<port> run --session <id> continue` with that password. The terminal window showing the chat receives the continue and displays the reply, and the record is deleted when the window closes. Chats in OpenCode Desktop and the normal background service keep the default path.

**Launch in Antigravity** starts the same protected `opencode` command inside Antigravity IDE's integrated terminal. A fresh numbered `.code-workspace` file under `%LOCALAPPDATA%\HrazCode\antigravity` names the chosen folder and carries a folder-open task; Antigravity launches through its bundled Electron CLI (`Antigravity IDE.exe` running `resources\app\out\cli.js` as Node), opens that workspace in a new window and runs the task, which starts `cmd.exe /k <HrazCode bin>\opencode.cmd`. A fresh workspace per click ensures repeated launches open a new window and terminal.

The CLI lane strips the desktop app's engine environment (its `XDG_*` folders and `OPENCODE_*` session markers) before starting OpenCode's private server and client, so Launch OpenCode CLI and Launch in Antigravity always save chats in OpenCode's normal CLI database (`%USERPROFILE%\.local\share\opencode`), never in the desktop engine's database.

```
OpenCode Desktop / CLI
        │  HTTPS via 127.0.0.1:41987 (HrazCode proxy)
        ▼
 ┌─ Only OpenCode (default) ─▶ WARP local SOCKS5 :40000 (MASQUE) ─▶ Cloudflare ─▶ fresh IPv6 /64
 ├─ Whole PC ───────────────▶ WARP system tunnel (WireGuard)
 ├─ Clean endpoint ─────────▶ WARP pinned to an unthrottled Cloudflare IP
 ├─ Tor ────────────────────▶ 127.0.0.1:9050 / 9150 ─▶ new circuit per hop
 └─ Custom proxies ─────────▶ your SOCKS5/HTTP pool, round-robin
```
</details>

<details>
<summary><b>Command line (Windows)</b></summary>

`HrazCode.exe --doctor` runs a health check in the terminal, `HrazCode.exe --hop` gets a new address, and
`HrazCode.exe --tray` starts in the tray. After setup, the `opencode` command is routed through HrazCode automatically,
and these commands work in any new terminal: `hrazcode` (open the app), `hrazcode-hop` and `hrazcode-doctor`.
</details>

<details>
<summary><b>Run or build from source</b></summary>

```powershell
pip install -r requirements.txt
python src\openhop_app.py                                   # run
powershell -ExecutionPolicy Bypass -File .\build.ps1        # build HrazCode.exe
& "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" .\setup.iss # build HrazCode-Setup.exe
```

The download site lives in `website\`. Open `website\index.html` or run `website\start-website.bat`; the current installer is copied into `website\downloads\`.
</details>

---

## Disclaimer

HrazCode is an independent, unofficial project. It isn't affiliated with or endorsed by OpenCode or Cloudflare. It works around OpenCode's free-tier limit; use it at your own risk and follow the terms of the services you use.

## Credits

Based on the original : Harraz.

## License

[MIT](LICENSE). Copyright (c) 2026 Avatar (ShadowySphinX). Modifications Copyright (c) 2026 HrazCode.
