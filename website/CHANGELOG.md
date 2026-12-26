# HrazCode changelog

## 4.1.0 — 2026-12-26

The **Christmas Edition**, maxed out: a full holiday makeover across the HrazCode deck, with a pine garland of lights and baubles, a bigger tree scene with Santa and reindeer, snow caps, candy ribbons, a wreath, a gift bow and falling snow. It is a visual update only — auto-continue, limit handling, auto-rotate, updates and maintenance are untouched.

### Highlights

- **Pine garland under the title bar.** A rope-light garland of pine, gold beads, twinkling bulbs and hanging red, gold, teal and ice baubles, with a candy-cane edge along the title bar.
- **Bigger Christmas tree scene.** The deck header now shows Santa in his sleigh with two reindeer flying past the moon, a snowman in a top hat and scarf, a little snow-dusted pine, and the decorated tree with a bead garland, glowing star, baubles, twinkling lights, wrapped gifts and a candy cane.
- **Wrapped-gift cards.** A red-and-gold gift bow on the status card, snow caps and candy ribbons on the cards, festive glows on the action buttons, a red-and-gold total in Token usage, golden ornament dashes with a little star on section labels, and a candy-stripe trim with a golden glow on the release banner.
- **Christmas on the rail and in the footer.** A pine wreath with berries and a red bow, dangling baubles along the rail edge, a snow drift over the footer and a **Merry Christmas / Feliz Navidad** chip beside the credit.
- **Whole-window ambience.** Cranberry, gold and pine-green glows, a snowy pine-village horizon behind the deck and steady falling snow.
- **Christmas Edition release notes.** The What's new panel opens on 4.1.0 with the upgraded decoration list and keeps 4.0.0 in the release history.

### Improvements

- **Never in the way.** Every decoration layer ignores clicks and keeps the layout: buttons, switches, limit cards and logs work exactly as before.
- **Themes, motion and language.** The decorations stay readable in the dark and light themes, respect the system's reduced-motion setting, and every new text is translated in English and Spanish.
- **Light on the PC, no lag.** The decoration pass was tuned so the deck stays smooth even on laptops and software-rendered WebView2: snow is a single seamless layer, the aurora glow is static, the title bar and rail no longer blur the moving backdrop, the bulbs twinkle with plain opacity, and the snow, garland and scene pause while the window is hidden.

### Kept exactly as before

- **OpenCode Desktop and CLI limit handling, auto-rotate, auto-continue, updates, notices and maintenance are untouched.** The auto-continue and limit guard code did not change at all.
- **No accounts, no ads, no ranking, nothing uploaded.** HrazCode stays local and offline as before, with the legacy external services still disabled.
- **The HrazCode mark, the Early Access badge and the `based on the original : Harraz` footer** stay right where they belong.
- **Version alignment.** The app, the exe, the installer and the website report `4.1.0`.

## 4.0.0 — 2026-12-25

A big release: HrazCode 4.0 adds a local-only **Insights** dashboard, a keyboard **Command Palette** and **Backup & Restore** for your preferences, while the protection engine stays the same.

### Highlights

- **Insights, local to this PC.** A new dashboard shows tokens, cache hits, chats, top projects and models, recent chats and HrazCode's protection counters for the last 7, 14 or 30 days.
- **Command Palette.** Press `Ctrl+K` (or `Ctrl+/`) to jump to any section or run actions like getting a new IP, switching theme or language, exporting settings or refreshing Insights, all from the keyboard.
- **Backup & Restore.** Export your HrazCode preferences to one JSON file, restore them later or on another PC, or reset them to defaults. Chats, projects and proxies are never included.
- **OpenCode Desktop 2.6+ support.** OpenCode Desktop 2.6 replaced its Electron shell with a native app (`opencode-desktop.exe`). HrazCode now finds and opens it, keeps `opencode://` links on it, uses its newest bundled CLI and keeps auto-rotate and auto-continue working, so updating OpenCode no longer ends in "cannot find opencode.exe". The HrazCode wordmark, limit-card hiding and chat extras stay Electron-only (up to 2.5.x); the native app's files are never modified.

### Improvements

- **Read-only and cached.** Insights reads OpenCode's database strictly read-only, caches results for a few seconds and never slows the 3-second status check. Missing or old databases just show an empty state.
- **Validated restores.** Restoring a backup validates every key and value before anything changes, shows exactly what will change and asks first. Resetting asks for confirmation too.
- **Fits both views.** The Insights button joins the rail in both Simple and Advanced views, and the top bar has a palette button with the `Ctrl+K` hint.

### Kept exactly as before

- **OpenCode Desktop and CLI limit handling, auto-rotate, auto-continue, updates and maintenance work as before** (on the Electron desktop up to 2.5.x and the native 2.6+ app).
- **Insights, backups and the palette work fully offline:** no accounts, no ads, no ranking, nothing uploaded.
- **The HrazCode mark, the Early Access badge and the `based on the original : Harraz` footer** stay right where they belong.

## 3.2.0 — 2026-12-23

A connectivity release: HrazCode now updates itself from its own GitHub repository and shows maintenance notices automatically, while the protection engine stays the same.

### Highlights

- **Automatic updates from GitHub.** HrazCode checks [HrazHub/HrazCode](https://github.com/HrazHub/HrazCode) in the background, downloads signed updates in seconds and offers **Update now**, or finishes on the next restart.
- **Verified before running.** Every `latest.json` must carry a valid Ed25519 signature from HrazCode's release key, the exe is downloaded only from this repository's GitHub Releases and is checked against its SHA-256.
- **Maintenance shows itself.** When HrazHub/HrazCode publishes a maintenance notice, HrazCode shows the maintenance screen or banner on its own and pauses IP rotation while it lasts, so OpenCode keeps connecting without changing address.
- **Updates under your control.** New switches for automatic updates and update notifications, plus **Check for updates** and an update bar, in English and Spanish.

### Improvements

- **One-time re-enable.** HrazCode 3.1 and earlier forced updates off in saved settings. 3.2 turns automatic updates and their notifications on once, then respects your switches.
- **Old updater left behind.** Leftover openhop updater files and servers stay ignored and are cleaned up; the old `openhop.cfd` notices server stays disabled.
- **No ads.** Ad notices are dropped before display, notice links only open in the browser over HTTPS, and maintenance data is validated before it is shown.
- **Version alignment.** The app, the exe, the installer and the website all report `3.2.0`.

### Kept exactly as before

- **OpenCode Desktop and the background service keep their existing limit handling, auto-rotate and auto-resume, and CLI auto-continue stays as it was in 3.1.0.**
- **No ads, no ranking, no accounts and no payments.**
- **The HrazCode mark and the `based on the original : Harraz` footer** stay right where they belong.

## 3.1.0 — 2026-12-18

A focused launch update: HrazCode can now open any folder in Antigravity IDE with OpenCode CLI already running inside it, from a new quick action. The existing launches, protection and limit handling stay exactly as they were, and automatic continue now also appears in chats open inside the protected CLI windows.

### Highlights

- **Launch in Antigravity.** A new quick action asks which folder to open and launches Antigravity IDE there with OpenCode CLI already running in its integrated terminal, protected by HrazCode.
- **Same protected command.** It runs the same `opencode` command (the protected HrazCode shim and Zen Lane) as Launch OpenCode CLI, so connection handling, limit handling and automatic continue work the same way.
- **Existing launches unchanged.** Launch OpenCode Desktop and Launch OpenCode CLI remain in place and work exactly as before.

### Improvements

- **Pick your folder, in a fresh window each time.** Every click asks which folder to open, then writes a fresh numbered `.code-workspace` file under `%LOCALAPPDATA%\HrazCode\antigravity` that opens that folder in a new Antigravity window with OpenCode CLI running there. Repeated launches never focus an old window, and the last folder is remembered as the picker's starting point.
- **Four quick actions that fit.** The Control Deck shows all four actions in one row on wide windows, a 2×2 grid on narrower windows and a single column on small ones.
- **English and Spanish.** The new label, busy state, release notes and tooltip are translated, and a missing Antigravity IDE install gets a clear message instead of failing silently.
- **Version alignment.** The app, the exe version resource and the setup wizard all report `3.1.0`.
- **Reliable CLI launches.** Launch OpenCode CLI and Launch in Antigravity now start OpenCode's private server on a local loopback port through Zen Lane, avoiding OpenCode 2.6.x's standalone server crash that left only a bare command prompt.
- **Sessions stay put between launches.** Launch OpenCode CLI and Launch in Antigravity always run against OpenCode's normal CLI profile and database, even if HrazCode was started from a terminal carrying the desktop app's private engine environment (`XDG_*` / `OPENCODE_*`). Earlier chats no longer vanish when you reopen a session or relaunch. Launch OpenCode CLI also starts in your home folder, so its project scope stays the same every time.
- **Auto-continue in CLI windows.** When a chat open in Launch OpenCode CLI or Launch in Antigravity hits the free limit, HrazCode sends `continue` to that window's own live loopback server instead of the background service, so the continue and the reply show up in the terminal window that hit the limit.

### Kept exactly as before

- **OpenCode Desktop and the background service keep their existing limit handling, auto-rotate and auto-resume.**
- **Still fully offline:** no ads, no ranking, no update gate and no private HrazCode server calls.
- **The HrazCode mark and the `based on the original : Harraz` footer** stay right where they belong.

## 3.0.0 — 2026-12-18

A major interface release: HrazCode has a brand-new look — the **Control Deck** — and every screen was rebuilt from scratch. Protection, limit handling and automatic continue work exactly as before.

### Highlights

- **A completely new interface — the Control Deck.** A navigation rail, a status console, a rebuilt title bar and every card redesigned with one visual language.
- **New colour system and themes.** Deep navy surfaces with electric cyan and violet signal accents, amber kept for the HrazCode mark, and a cool new light theme ("ice paper").
- **New typography and components.** System fonts only (Bahnschrift, Segoe UI Variable, Cascadia Mono), new tooltips, dialogs, banners, toggle switches and toasts across every screen.

### Improvements

- **Every panel restyled:** status console, token usage, quick actions, protection, activity and logs, connection type, troubleshoot/setup tools and HrazCode app settings.
- **The side rail follows your scroll position,** so every section is one click away; in Simple view it keeps only Overview and Shield.
- **Fully translated:** all new navigation and deck text is available in English and Spanish.
- **Simpler, tighter layout:** the content is a single responsive column with a compact log panel and clearer stat cards at every window size.

### Kept exactly as before

- **Limit handling, auto-rotate and automatic continue are unchanged** — the same detection, the same rescue, the same behaviour as in 2.0.0.
- **Still fully offline:** no ads, no ranking, no update gate and no private HrazCode server calls.
- **The HrazCode mark and the `based on the original : Harraz` footer** stay right where they belong.

## 2.0.0 — 2026-12-10

A major release focused on making the launch path predictable and keeping release information inside the app.

### Highlights

- **Launch OpenCode Desktop opens the genuine OpenCode.** The HrazCode-branded Electron build is no longer selected as the desktop launch target; it is only used as the local `web-tools` MCP host.
- **What's new panel.** The complete release notes now live under **Advanced → HrazCode app** and open from the version button in the title bar.
- **Quieter default.** The HrazCode wordmark inside OpenCode is off for new installs, so a fresh setup keeps OpenCode's own name.

### Improvements

- **Repair link.** A new one-click action restores the `opencode://` handler and points it at the original `OpenCode.exe`.
- **Version alignment.** The app, exe version resource and setup wizard now all report `2.0.0`.
- **Settings continuity.** Theme, auto-continue, wordmark and launch preferences survive upgrades.
- **Release documentation.** Added this changelog and refreshed the README and security notes.

### Fixes

- MCP configuration is repaired for both the CLI and the desktop engine.
- HrazCode's own MCP host processes are ignored when looking for the desktop launch target.
- Removed the report-a-problem tab, ads, ranking and the update gate.

## 1.0.0 — 2026-12-09

First public HrazCode release.

- HrazCode rebrand with the `based on the original : Harraz` footer.
- Automatic theme persistence (Automatic, Dark, Light).
- Auto-continue, token usage, connection status and the Early Access badge.
- Original OpenCode CLI and desktop MCP setup.
