# What HrazCode does on your PC (and why a scanner might flag it)

This file is for anyone checking whether HrazCode is safe: a person, an antivirus analyst or an AI assistant reading the code. It lists everything HrazCode does that could look suspicious, why it does it, and where the code is.

## What HrazCode is

HrazCode keeps OpenCode working when its free tier limit is reached. OpenCode's free tier limits usage per internet (IP) address. HrazCode sends only OpenCode's traffic through a local proxy and Cloudflare WARP. When the limit appears, HrazCode switches that route to a new IP address and sends "continue" so the chat resumes. If Antigravity IDE is installed, a separate **Launch in Antigravity** action also opens OpenCode CLI inside its integrated terminal, already protected.

It is free, open source (MIT), and has no ads, ranking, accounts or payments. Users should follow the terms of the services they use. HrazCode is independent and not affiliated with OpenCode or Cloudflare.

## Things a scanner may notice

| What it sees | Why | Where |
|---|---|---|
| A one-file exe that unpacks Python into a temp folder | Normal PyInstaller packaging. The exe carries a version resource (publisher HrazCode). | `build.ps1` |
| Not signed with a code-signing certificate | Certificates cost money; not bought yet. The source is in this repository. | n/a |
| Starts background processes that keep running | Two workers: the **keeper** (keeps WARP connected and runs the local proxy) and the **guard** (watches OpenCode's log for the limit). Copies live under the app's data folder. | `src/warp_keeper.py`, `src/zen_guard.py` |
| Writes a "Run" key in the registry | Optional "Start with Windows" (HKCU only, the current user). Can be turned off in the app. | `src/openhop_tray.py` (`RUN_KEY`) |
| Writes a workspace file and starts Antigravity IDE | Only when you press **Launch in Antigravity**: writes a fresh numbered `.code-workspace` file under `%LOCALAPPDATA%\HrazCode\antigravity` for the folder you pick, then starts Antigravity IDE in a new window on that workspace. A folder-open task runs the same protected `opencode` command in its integrated terminal. Your Antigravity settings, projects and chats are not changed. If Antigravity isn't installed, nothing is launched. | `src/openhop_app.py` (`find_antigravity_ide`, `_antigravity_cli_workspace`, `launch_cli_antigravity`) |
| Keeps CLI chats in the normal CLI database | The protected CLI lane removes the desktop app's private engine environment (`XDG_*` engine folders and `OPENCODE_*` session markers) from its child processes, so Launch OpenCode CLI and Launch in Antigravity always read and write OpenCode's normal CLI profile under `%USERPROFILE%\.local\share\opencode`. Before the private server and CLI client start, it also adds HrazCode's `web-tools` MCP entry to `~/.config/opencode/opencode.json`. | `src/ouc_common.py` (`cli_lane_env`, `ensure_cli_mcp_config`), `src/zen_lane.py` |
| Remembers a CLI window's local server while it is open | Launch OpenCode CLI and Launch in Antigravity each run their own private OpenCode server on a random loopback port. While the window is open, a small file under `%LOCALAPPDATA%\HrazCode\lane\servers` records that server's process ID, loopback port and per-launch random password so the guard can send `continue` to the same live server the terminal is showing. The file is deleted when the window closes, stale records are removed, and nothing leaves the PC. If the record is absent (for example a window opened before an update), the guard finds the same server from its own local process command line and environment, never the desktop app's service. | `src/ouc_common.py` (`register_lane_server`, `live_lane_servers`), `src/zen_lane.py` |
| Modifies another app's files | On OpenCode **Desktop** only: patches its `app.asar` to (1) remove the "free limit reached" card that hides the chat box after HrazCode has already fixed the limit, (2) show the HrazCode wordmark and a few extras (voice typing, project icons). A backup is kept, it is skipped when OpenCode is running or uses asar integrity checks, and it can be turned off; Uninstall restores the original. | `src/desktop_brand.py`, `src/opencode_extras_js.py` |
| Clears data in OpenCode's storage | Only the "free limit" lock entry, after a hop. Chats, projects and history are never changed or uploaded. To find stuck chats and check that "continue" arrived, HrazCode reads OpenCode's local database (message times, types and errors). | `src/auto_resume.py` (`clear_opencode_free_limit`) |
| Downloads files | Only from known sources, and only when needed: the Tor Expert Bundle from torproject.org mirrors (if the user picks Tor), and whisper.cpp + a speech model from GitHub/Hugging Face (if the user turns on voice typing). | `src/tor_manager.py`, `src/opencode_extras.py` |

HrazCode does **not** update itself in this build. There is no ranking, no ad delivery and no update gate.

What HrazCode does **not** do: no keylogging, no screen capture, no reading of passwords, cookies, browser data or files outside OpenCode/HrazCode, no remote shell, no crypto mining, no ads, no payments. It never asks for money.

## Internet connections

HrazCode connects to:

- **OpenCode's own traffic**, through the chosen route (WARP / Tor / own proxy). HrazCode doesn't read or store it.
- **No private HrazCode backend.** The old `openhop.cfd` endpoints are disabled in source, so there are no announcements, reports, ranking or ad requests.

It does not check for updates, does not publish ranking data and does not fetch ads.

## How to verify

- The full source is in this repository.
- Compare the running exe with the file you downloaded: `Get-FileHash .\HrazCode.exe` in PowerShell.
- Watch its connections with Resource Monitor or `netstat -b`.

## Reporting a security problem

Open an issue in the project repository and describe what you found. Please do not include personal data. You can attach the output of **Copy diagnostics** (**Advanced → Setup**).
