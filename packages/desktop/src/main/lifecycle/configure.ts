import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import { enableCompileCache } from "node:module"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { app, BrowserWindow, shell } from "electron"
import { debugBuild, memoryLogInterval } from "@opencode/gui-plugins/debug/options"
import { APP_ID, APP_NAME, CHANNEL } from "../constants"
import { remoteDebuggingPort } from "../diagnostics/options"

const testOnboarding = process.env.OPENCODE_TEST_ONBOARDING === "1"

const jsCallStackFeature = "DocumentPolicyIncludeJSCallStacksInCrashReports"

// Marks the XDG roots as HrazCode-owned. The shell environment merge normally
// drops XDG_STATE_HOME so the app follows the user's shell, but HrazCode keeps
// its data, config, cache and service registration away from OpenCode's.
export const XDG_ROOT_ENV = "HRAZCODE_DESKTOP_XDG_ROOT"

export function applyXdgRoots(root: string) {
  process.env[XDG_ROOT_ENV] = root
  process.env.XDG_DATA_HOME = path.join(root, "data")
  process.env.XDG_CONFIG_HOME = path.join(root, "config")
  process.env.XDG_CACHE_HOME = path.join(root, "cache")
  process.env.XDG_STATE_HOME = path.join(root, "state")
}

// Runs synchronously from the entry module, before Chromium is ready: command-line switches only
// take effect before ready, the single-instance lock is scoped to userData, and the early window
// needs userData to find the persisted window list and state.
export function configureApplication() {
  try {
    process.chdir(homedir())
  } catch {}

  process.env.OPENCODE_DISABLE_EMBEDDED_WEB_UI = "true"

  app.setName(APP_NAME)
  app.setAppUserModelId(APP_ID)
  app.commandLine.appendSwitch("proxy-bypass-list", "<-loopback>")
  const features = app.commandLine.getSwitchValue("enable-features")
  app.commandLine.appendSwitch("enable-features", features ? `${jsCallStackFeature},${features}` : jsCallStackFeature)

  // Chromium animates each mouse-wheel notch on Linux; native Linux apps scroll by the full delta immediately.
  if (process.platform === "linux") app.commandLine.appendSwitch("disable-smooth-scrolling")

  const build = { packaged: app.isPackaged, channel: CHANNEL }
  const debugPort = remoteDebuggingPort(build, process.env.OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT)

  if (debugPort) app.commandLine.appendSwitch("remote-debugging-port", debugPort)

  if (app.commandLine.hasSwitch("remote-debugging-port"))
    app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1")

  // Precise heap sizes need a launch switch. The debug bar's toggle starts the log without one.
  if (debugBuild(build) && memoryLogInterval(process.env.OPENCODE_DESKTOP_MEMORY_LOG) !== undefined)
    app.commandLine.appendSwitch("enable-precise-memory-info")

  const testRoot = createTestRoot()
  app.setPath("userData", testRoot ? path.join(testRoot, "desktop") : path.join(app.getPath("appData"), APP_ID))

  if (testRoot) {
    app.setPath("sessionData", path.join(testRoot, "session"))

    if (testOnboarding) app.setPath("documents", path.join(testRoot, "documents"))
  } else {
    // Keep the CLI sidecar's config, data, cache and service registration under
    // HrazCode's userData. Without this an installed OpenCode shares
    // ~/.local/share/opencode, ~/.config/opencode and the service registration
    // and one app can replace the other's background service.
    applyXdgRoots(path.join(app.getPath("userData"), "xdg"))
    ensureWindowsDevShortcut()
  }

  // V8 bytecode for the main bundle survives between launches, like the renderer's code cache.
  enableCompileCache(path.join(app.getPath("userData"), "compile-cache"))
}

// Windows resolves a taskbar button's icon through the Start Menu shortcut
// whose AppUserModelID matches the process AUMID. Packaged builds ship that
// shortcut through the installer; an unpacked Electron process has none, so
// Windows falls back to Electron's atom icon even though the window itself
// carries the HrazCode icon. Register a per-user shortcut for the dev AUMID so
// unpackaged runs use the same HrazCode icon as the installed app.
function ensureWindowsDevShortcut() {
  if (process.platform !== "win32" || app.isPackaged) return

  try {
    const appPath = app.getAppPath()
    const programs = path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs")
    mkdirSync(programs, { recursive: true })
    shell.writeShortcutLink(path.join(programs, "HrazCode Dev.lnk"), "replace", {
      target: process.execPath,
      cwd: appPath,
      args: `"${appPath}"`,
      description: APP_NAME,
      icon: path.join(appPath, "resources", "icons", "icon.ico"),
      iconIndex: 0,
      appUserModelId: APP_ID,
    })
  } catch {
    /* best-effort: a missing shortcut only affects the taskbar icon */
  }
}

export function acquireApplicationLock() {
  if (app.requestSingleInstanceLock()) {
    app.on("second-instance", () => {
      try {
        const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
        const target = wins.find((w) => !w.isMinimized()) ?? wins[0]
        if (!target) return
        if (target.isMinimized()) target.restore()
        target.show()
        target.focus()
        target.moveTop()
      } catch {
        /* best-effort focus */
      }
    })
    return true
  }
  app.quit()
  return false
}

function createTestRoot() {
  const root = testOnboarding
    ? path.join(tmpdir(), `opencode-onboarding-${randomUUID()}`)
    : process.env.OPENCODE_DESKTOP_TEST_ROOT

  if (!root) return undefined

  if (testOnboarding) rmSync(root, { recursive: true, force: true })

  for (const dir of ["data", "config", "cache", "state", "desktop", "session", "documents"])
    mkdirSync(path.join(root, dir), { recursive: true })

  if (testOnboarding) process.env.OPENCODE_DB = ":memory:"

  applyXdgRoots(root)

  return root
}
