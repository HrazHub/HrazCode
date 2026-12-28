import { Global } from "@opencode/util/global"
import { dependencyFailureNotice, inspect, torTransportBinaryStatus } from "@opencode/util/hrazcode-dependencies"
import {
  diagLogPath,
  isPidAlive,
  hrazcodeDataDir,
  readDiagTail,
  redactDiagnosticText,
} from "@opencode/util/hrazcode-egress-state"
import { readPidRecord } from "@opencode/util/hrazcode-egress-supervisor"
import * as HrazcodeSettings from "@opencode/util/hrazcode-settings"
import { WARP_ENDPOINTS } from "@opencode/util/hrazcode-warp-pool"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Effect } from "effect"
import { EOL, homedir } from "node:os"
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { databasePath } from "../../database-path"
import { ServerConnection } from "../../services/server-connection"
import { errorMessage } from "../../util/error"
import { OPENCODE_VERSION } from "../../version"
import { request } from "./stats"
import { attempt, collectDebugReport, copyToClipboard, fetchJson, isEgressState, readState } from "./egress/shared"

type Status = "ok" | "warn" | "fail" | "info"

type Check = {
  name: string
  status: Status
  detail: string
  hint?: string
  critical?: boolean
}

const handler = Effect.fn("cli.doctor")(function* (input: Runtime.Input<typeof Commands.commands.doctor>) {
  const global = yield* Global.Service
  const checks: Check[] = []

  const server = yield* Effect.result(
    Effect.gen(function* () {
      const connection = yield* ServerConnection.resolve()
      const client = OpenCode.make({
        baseUrl: connection.endpoint.url,
        headers: Service.headers(connection.endpoint),
      })
      const info = yield* request(connection.endpoint.url, (signal) => client.server.info({ signal }))
      return {
        url: connection.endpoint.url,
        version: info.version,
        standalone: connection.standalone === true,
        endpoint: connection.endpoint,
      }
    }),
  )
  if (server._tag === "Failure") {
    checks.push({
      name: "Server",
      status: "fail",
      detail: errorMessage(server.failure),
      hint: "Start HrazCode, or run `hrazcode serve` and retry.",
      critical: true,
    })
  } else {
    const mismatch = server.success.version !== OPENCODE_VERSION
    checks.push({
      name: "Server",
      status: mismatch ? "warn" : "ok",
      detail: `${server.success.url} · v${server.success.version}${server.success.standalone ? " · standalone" : ""}`,
      hint: mismatch ? `This CLI is ${OPENCODE_VERSION}; restart the background service to match.` : undefined,
    })
  }

  const writable = writableDirectory(global.data)
  checks.push({
    name: "Data directory",
    status: !existsSync(global.data) ? "warn" : writable ? "ok" : "fail",
    detail: existsSync(global.data)
      ? writable
        ? global.data
        : `${global.data} (not writable)`
      : `${global.data} (missing; created on first run)`,
    hint: writable ? undefined : "Check folder permissions or point XDG_DATA_HOME at a writable directory.",
    critical: true,
  })

  const database = databasePath(global.data)
  const memory = database === ":memory:"
  const databaseExists = memory || existsSync(database)
  checks.push({
    name: "Database",
    status: memory ? "info" : databaseExists ? "ok" : "warn",
    detail: memory
      ? "in-memory database"
      : databaseExists
        ? `${database} (${formatBytes(fileSize(database))})`
        : `${database} (not created yet)`,
    hint: databaseExists ? undefined : "The database is created when the server first starts.",
  })

  const dependencies = inspect()
  for (const dependency of dependencies.dependencies) {
    checks.push({
      name: dependency.name,
      status: dependency.installed ? "ok" : "warn",
      detail: dependency.detail,
      hint: dependency.installed ? undefined : dependency.hint,
    })
  }

  checks.push({
    name: "Proxy",
    status: dependencies.proxy.configured ? "ok" : "info",
    detail: dependencies.proxy.value ?? "No HTTPS_PROXY set.",
    hint: dependencies.proxy.configured
      ? undefined
      : "The egress mode chooses WARP/Tor inside HrazCode; a user proxy env applies only to Direct and to tunnel setup downloads.",
  })

  const settings = HrazcodeSettings.resolved()
  const sources = HrazcodeSettings.sources()
  checks.push({
    name: "Egress mode",
    status: "ok",
    detail: `${settings.egress} (${sources.egress})${
      settings.egress === "warp" ? ` · ${settings.warpProtocol} (${sources.warpProtocol})` : ""
    }${settings.egress === "direct" ? " · normal connection" : ""}`,
  })

  const bridges = settings.torBridges
  if (bridges.length === 0) {
    checks.push({
      name: "Tor bridges",
      status: "info",
      detail: "No bridges configured (direct Tor).",
    })
  } else {
    const transports = [...new Set(bridges.map((line) => line.trim().split(/\s+/)[0] ?? "bridge"))]
    const binaryStatus = torTransportBinaryStatus()
    const missing = transports.filter((transport) => binaryStatus[transport]?.found === false)
    checks.push({
      name: "Tor bridges",
      status: missing.length > 0 ? "warn" : "ok",
      detail: `${bridges.length} bridge${bridges.length === 1 ? "" : "s"} · transports: ${transports.join(", ")}${
        missing.length > 0 ? ` · missing PT: ${missing.join(", ")}` : " · PT ready"
      }`,
      hint:
        missing.length > 0
          ? "Set HRAZCODE_<TRANSPORT>_BIN or run `hrazcode egress setup` in Tor mode to install the missing pluggable transport."
          : undefined,
    })
  }

  checks.push({
    name: "WARP endpoints",
    status: "info",
    detail:
      settings.warpEndpoints.length > 0
        ? `${settings.warpEndpoints.length} custom: ${settings.warpEndpoints.join(", ")}`
        : `Default Anycast pool (${WARP_ENDPOINTS.length} endpoints)`,
    hint:
      settings.warpEndpoints.length > 0
        ? undefined
        : "Set custom endpoints in Settings · Network (WARP) or HRAZCODE_WARP_ENDPOINTS for blocked networks.",
  })

  checks.push({
    name: "WARP upstream proxy",
    status: settings.warpUpstreamProxy ? "ok" : "info",
    detail: settings.warpUpstreamProxy
      ? redactDiagnosticText(settings.warpUpstreamProxy)
      : "Not configured (registration helpers connect directly).",
  })

  const logTail = readDiagTail(200)
  const errorLine = [...logTail.lines]
    .reverse()
    .find((line) => /\berror\b|failed|wrong-exit|timed out|refused|unreachable/i.test(line))
  checks.push({
    name: "Diagnostics log",
    status: errorLine ? "warn" : "info",
    detail: `${diagLogPath()} · ${logTail.lines.length} recent line${
      logTail.lines.length === 1 ? "" : "s"
    }${errorLine ? " · recent error" : " · no recent errors"}`,
    hint: errorLine ? redactDiagnosticText(errorLine).slice(0, 300) : undefined,
  })

  const pidFiles = egressPidFiles()
  if (pidFiles.length > 0) {
    let live = 0
    let stale = 0
    let unowned = 0
    for (const pidFile of pidFiles) {
      const record = readPidRecord(pidFile)
      if (!record || !isPidAlive(record.childPid)) {
        stale += 1
        continue
      }
      live += 1
      if (!/hrazcode/i.test(record.configPath)) unowned += 1
    }
    checks.push({
      name: "Egress PIDs",
      status: stale > 0 || unowned > 0 ? "warn" : "ok",
      detail: `${live} live · ${stale} stale${unowned > 0 ? ` · ${unowned} unverified owner` : ""}`,
      hint:
        stale > 0 || unowned > 0
          ? "The next server start removes stale HrazCode tunnel PIDs after verifying their command line."
          : undefined,
    })
  }

  if (server._tag === "Success") {
    const target = { endpoint: server.success.endpoint, url: server.success.url }
    const egress = yield* Effect.result(
      Effect.tryPromise({ try: () => readState(target), catch: (cause) => cause }),
    )
    if (egress._tag === "Failure") {
      checks.push({
        name: "Egress tunnel",
        status: "warn",
        detail: `Could not read the server's egress state: ${errorMessage(egress.failure)}`,
      })
    } else {
      const state = egress.success
      const needsTunnel = state.mode !== "direct"
      const ready = state.phase === "ready" || state.phase === "active"
      const dependencyNotice =
        state.phase === "failed"
          ? dependencyFailureNotice({
              mode: state.mode,
              protocol: settings.warpProtocol,
              step: state.step,
              error: state.error,
            })
          : undefined
      checks.push({
        name: "Egress tunnel",
        status: !needsTunnel
          ? "info"
          : ready
            ? "ok"
            : state.phase === "starting" || state.phase === "rotating" || state.phase === "stopping"
              ? "warn"
              : "fail",
        detail: [
          state.mode,
          state.phase,
          state.exitIp ? `exit ${state.exitIp}` : undefined,
          state.step,
          state.error,
        ]
          .filter(Boolean)
          .join(" · "),
        hint:
          !needsTunnel || ready
            ? undefined
            : dependencyNotice
              ? `${dependencyNotice.message} ${dependencyNotice.hint}`
              : "Open Settings → Network, or run `hrazcode egress status` / `hrazcode egress setup`.",
      })

      if (needsTunnel && ready) {
        const probe = yield* Effect.result(
          Effect.tryPromise({
            try: () => fetchJson(target, "/_hrazcode/egress/test", { method: "POST", timeoutMs: 30_000 }),
            catch: (cause) => cause,
          }),
        )
        if (probe._tag === "Failure") {
          checks.push({
            name: "Egress probe",
            status: "fail",
            detail: `Probe failed: ${errorMessage(probe.failure)}`,
            hint: "Run `hrazcode egress test` after the server is reachable.",
          })
        } else {
          const body = probe.success.body
          const probed = isEgressState(body.state) ? body.state : undefined
          const ok = probe.success.status === 200 && body.ok === true
          const routeFailure = !ok && probed?.step === "route"
          checks.push({
            name: "Egress probe",
            status: ok ? "ok" : "fail",
            detail: ok
              ? `${state.mode === "tor" ? "IsTor verified" : "warp=on verified"}${probed?.exitIp ? ` · exit ${probed.exitIp}` : ""}`
              : String(body.error ?? `HTTP ${probe.success.status}`),
            hint: ok
              ? undefined
              : routeFailure
                ? "HrazCode traffic is not using its own WARP exit. Disconnect the other WARP/VPN client (or proxy), then run `hrazcode egress test`; the route line is in `hrazcode egress logs`."
                : "Run `hrazcode egress test` and read the step/error above.",
          })
        }
      }
    }
  }

  const databases = findOpenCodeDatabases(global.data)
  checks.push({
    name: "OpenCode data",
    status: databases.length > 0 ? "ok" : "info",
    detail:
      databases.length > 0
        ? `${databases.length} database${databases.length === 1 ? "" : "s"}: ${databases.join(", ")}`
        : "No OpenCode sessions found to import.",
    hint:
      databases.length > 0
        ? undefined
        : "Set HRAZCODE_OPENCODE_DB to an OpenCode database to make it visible in /sessions.",
  })

  checks.push({
    name: "HrazCode CLI",
    status: "ok",
    detail: `${process.execPath} · v${OPENCODE_VERSION}`,
  })

  const ok = !checks.some((check) => check.status === "fail" && check.critical)
  const warnings = checks.filter((check) => check.status === "warn" || check.status === "fail")
  const target = server._tag === "Success" ? { endpoint: server.success.endpoint, url: server.success.url } : undefined
  if (input.report) {
    const bundle = yield* attempt(() => collectDebugReport(false, target))
    const report = redactDiagnosticText(bundle.report)
    const output = input.json
      ? JSON.stringify(
          {
            ok,
            checks,
            warnings,
            report,
            logPath: bundle.logPath,
            settingsPath: bundle.settingsPath,
          },
          null,
          2,
        )
      : `${render(checks)}${EOL}${EOL}${report}`
    process.stdout.write(output + EOL)
    if (input.copy) {
      if (copyToClipboard(report + EOL)) {
        process.stderr.write("Copied debug report to the clipboard." + EOL)
      } else {
        process.stderr.write("Could not copy the report to the clipboard on this system." + EOL)
        process.exitCode = 1
      }
    }
  } else {
    const output = input.json ? JSON.stringify({ ok, checks, warnings }, null, 2) : render(checks)
    process.stdout.write(output + EOL)
  }
  if (!ok) process.exitCode = 1
})

export default Runtime.handler(Commands.commands.doctor, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)

function render(checks: ReadonlyArray<Check>) {
  const lines = ["HRAZCODE DOCTOR", "", ...checks.map(renderCheck)]
  const warnings = checks.filter((check) => check.status === "warn" || check.status === "fail")
  if (warnings.length > 0) {
    lines.push("", "WARNINGS")
    for (const check of warnings) {
      lines.push(`  - ${check.name}: ${check.detail}`)
      if (check.hint) lines.push(`    ${check.hint}`)
    }
  }
  return lines.join(EOL)
}

function renderCheck(check: Check) {
  const label = `[${check.status}]`.padEnd(7)
  return `  ${label}${check.name.padEnd(20)}${check.detail}${check.hint ? `${EOL}         ${check.hint}` : ""}`
}

function writableDirectory(directory: string) {
  try {
    accessSync(directory, constants.W_OK)
    return true
  } catch {
    return false
  }
}

function egressPidFiles(): string[] {
  const root = path.join(hrazcodeDataDir(), "egress")
  if (!existsSync(root)) return []
  try {
    return readdirSync(root).flatMap((owner) =>
      [
        path.join(root, owner, "warp", "wireproxy.pid"),
        path.join(root, owner, "warp", "usque.pid"),
        path.join(root, owner, "tor", "tor.pid"),
      ].filter((file) => existsSync(file)),
    )
  } catch {
    return []
  }
}

function fileSize(file: string) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

function findOpenCodeDatabases(exclude: string) {
  const home = homedir()
  const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming")
  const roots = [exclude, process.env.HRAZCODE_DESKTOP_XDG_ROOT].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
  const found: string[] = []
  const databaseName = /^opencode(?:-[a-zA-Z0-9._-]+)?\.db$/i
  const addFile = (file: string) => {
    if (!existsSync(file) || !statSync(file).isFile()) return
    const resolved = path.resolve(file)
    if (roots.some((root) => isInside(resolved, root))) return
    if (!found.includes(resolved)) found.push(resolved)
  }
  const addDirectory = (directory: string | undefined) => {
    if (!directory || !existsSync(directory)) return
    try {
      for (const name of readdirSync(directory)) if (databaseName.test(name)) addFile(path.join(directory, name))
    } catch {
      // An unreadable OpenCode profile is not a HrazCode failure.
    }
  }

  if (process.env.HRAZCODE_OPENCODE_DB) addFile(process.env.HRAZCODE_OPENCODE_DB)
  addDirectory(process.env.HRAZCODE_OPENCODE_DATA)
  addDirectory(path.join(home, ".local", "share", "opencode"))
  if (process.platform === "win32") addDirectory(path.join(appData, "ai.opencode.desktop", "xdg", "data", "opencode"))
  if (process.platform === "darwin")
    addDirectory(path.join(home, "Library", "Application Support", "ai.opencode.desktop", "xdg", "data", "opencode"))
  if (process.platform === "linux")
    addDirectory(
      path.join(
        process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"),
        "ai.opencode.desktop",
        "xdg",
        "data",
        "opencode",
      ),
    )
  if (process.env.XDG_DATA_HOME) addDirectory(path.join(process.env.XDG_DATA_HOME, "opencode"))
  return found
}

function isInside(file: string, root: string) {
  const relative = path.relative(path.resolve(root), file)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}
