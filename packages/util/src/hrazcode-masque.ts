// App-scoped Cloudflare WARP MASQUE tunnel management via the pinned `usque`
// sidecar. EgressService owns the lifecycle: register an app-scoped usque
// config, run `usque l4-http-proxy` on loopback with random credentials through
// the parent-death supervisor, and prove readiness with an authenticated HTTPS
// trace through the proxy reporting warp=on + an exit IP. No system WARP
// daemon, TUN, admin rights, or system network changes are involved.
//
// MASQUE exits use Cloudflare's IPv6 /64 identities, so rotation reuses the
// same canonical identity rejection, burned-address, backoff, and cancellation
// rules as the WireGuard path. The proxy carries HTTPS CONNECT only.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ensureDependencies, findUsque } from "./hrazcode-dependencies.js"
import { withUpstreamProxyEnv } from "./hrazcode-egress-env.js"
import { runEgressCommand as run } from "./hrazcode-egress-run.js"
import { checkWarpRoute } from "./hrazcode-egress-route.js"
import { rawFetch, sleep, writeDiag } from "./hrazcode-egress-state.js"
import * as HrazcodeSettings from "./hrazcode-settings.js"
import { missingAssetMessage, resolveAsset, USQUE_VERSION } from "./hrazcode-egress-manifest.js"
import {
  cleanupStalePid,
  readPidRecord,
  removePidFile,
  spawnSupervisor,
  stopSupervisedPid,
  tailLogLines,
  type SupervisorSpec,
} from "./hrazcode-egress-supervisor.js"
import {
  pickFreePort,
  randomCredential,
  restoredWarpRotation,
  TRACE_VERIFY_TIMEOUT_MS,
  waitForWarpTrace,
  warpIdentityRejection,
  warpRotationStatus,
  warpStateDir,
  type WarpIdentityRejection,
  type WarpRotationOptions,
  type WarpRotationOutcome,
  type WarpSetupOptions,
  type WarpSetupResult,
  type WarpTunnel,
} from "./hrazcode-warp.js"
import {
  acquireRegistrationLock,
  classifyRegistrationFailure,
  clearRegistrationBackoff,
  noteRegistrationBackoff,
  registrationBackoffRemaining,
  REGISTRATION_BACKOFF_MS,
} from "./hrazcode-warp-pool.js"

const CONFIG_FILE = "usque-config.json"
const CACHED_CONFIG_FILE = "usque-config.last-good.json"
const PID_FILE = "usque.pid"
const LOG_FILE = "usque.log"
const LISTENER_MARKER = "L4 HTTP proxy listening on"
const READY_TIMEOUT_MS = 10_000
const MAX_IN_PLACE_KEY_ROTATIONS = 2
const MASQUE_RECONNECT_ATTEMPTS = 2

type Failure = {
  readonly ok: false
  readonly step: string
  readonly error: string
  readonly retryAfterMs?: number
  readonly logTail?: string[]
  readonly retryable?: boolean
}

function logTo(log: ((line: string) => void) | undefined, line: string): void {
  if (log) log(line)
  else writeDiag(line)
}

function clean(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "").trim()
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function masqueConfigPath(owner = "default"): string {
  return join(warpStateDir(owner), CONFIG_FILE)
}

/** usque flags for registering a fresh app-scoped identity into `configPath`. */
export function usqueRegisterArgs(configPath: string): string[] {
  return ["register", "--accept-tos", "--config", configPath]
}

/** usque flags for rotating the device key on the existing registration. */
export function usqueEnrollArgs(configPath: string): string[] {
  return ["enroll", "--regen-key", "--config", configPath]
}

type UsqueConfigFields = {
  readonly id: string
  readonly accessToken: string
  readonly privateKey: string
}

function usqueConfigFields(text: string): UsqueConfigFields | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const config = value as Record<string, unknown>
  const id = typeof config.id === "string" ? config.id.trim() : ""
  const accessToken = typeof config.access_token === "string" ? config.access_token.trim() : ""
  const privateKey = typeof config.private_key === "string" ? config.private_key.trim() : ""
  if (!id || !accessToken || !privateKey) return undefined
  return { id, accessToken, privateKey }
}

/** Whether an existing usque config can be re-enrolled with `usque enroll --regen-key`. */
export function isUsqueConfigKeyRotatable(text: string): boolean {
  return usqueConfigFields(text) !== undefined
}

/**
 * Rotate the MASQUE device key on the existing usque registration without
 * creating a new Cloudflare account. The temp config starts as a copy of the
 * saved config; usque PATCHes the existing device, writes the new key/addresses
 * back, and the caller only promotes it after a tunnel trace verifies.
 */
export async function regenerateUsqueDeviceKey(
  usque: string,
  configPath: string,
  log: (line: string) => void,
  options: { readonly cancelled?: () => boolean; readonly runCommand?: typeof run } = {},
): Promise<{ ok: true; configText: string } | Failure> {
  const cancelledFailure = (): Failure => ({
    ok: false,
    step: "cancelled",
    error: "WARP device key rotation was cancelled",
    retryable: true,
  })
  if (options.cancelled?.()) return cancelledFailure()
  const beforeText = readConfigText(configPath)
  const before = beforeText ? usqueConfigFields(beforeText) : undefined
  if (!before) {
    return {
      ok: false,
      step: "key-rotate",
      error: "The saved usque config is missing id, access_token, or private_key.",
    }
  }
  const upstreamProxy = HrazcodeSettings.resolved().warpUpstreamProxy
  if (upstreamProxy) log("[masque] enroll via configured upstream proxy")
  log("[masque] usque enroll --regen-key")
  const runner = options.runCommand ?? run
  const result = await runner(
    usque,
    usqueEnrollArgs(configPath),
    45_000,
    options.cancelled,
    withUpstreamProxyEnv(upstreamProxy),
  )
  if (result.cancelled || options.cancelled?.()) return cancelledFailure()
  if (result.code !== 0 || !existsSync(configPath)) {
    const detail = clean(result.stderr || result.stdout || result.error || "enroll failed").slice(0, 500)
    log(`[masque] enroll failed code=${result.code} ${detail.slice(0, 300)}`)
    return {
      ok: false,
      step: "key-rotate",
      error: `usque enroll --regen-key failed (${result.code}): ${detail}`,
    }
  }
  const afterText = readConfigText(configPath)
  const after = afterText ? usqueConfigFields(afterText) : undefined
  if (!afterText || !after) {
    return {
      ok: false,
      step: "key-rotate",
      error: "usque enroll --regen-key did not write a usable config with id, access_token, and private_key.",
    }
  }
  if (after.privateKey === before.privateKey) {
    return {
      ok: false,
      step: "key-rotate",
      error: "usque enroll --regen-key left the device private key unchanged.",
    }
  }
  return { ok: true, configText: afterText }
}

/** usque flags for the supervised loopback HTTP CONNECT proxy. */
export function usqueProxyArgs(options: {
  readonly configPath: string
  readonly port: number
  readonly username: string
  readonly password: string
  /** Custom MASQUE endpoint port; omitted keeps usque's default (443). */
  readonly connectPort?: number
}): string[] {
  return [
    "l4-http-proxy",
    "--config",
    options.configPath,
    "--bind",
    "127.0.0.1",
    "--port",
    String(options.port),
    "--username",
    options.username,
    "--password",
    options.password,
    ...(options.connectPort !== undefined ? ["--connect-port", String(options.connectPort)] : []),
  ]
}

export type MasqueEndpoint = {
  readonly host: string
  readonly port: number
  readonly family: "v4" | "v6" | "host"
}

function isIpv4(host: string): boolean {
  const parts = host.split(".")
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
}

/** Parse a `host:port` / `[v6]:port` custom MASQUE endpoint. */
export function parseMasqueEndpoint(value: string): MasqueEndpoint | undefined {
  const trimmed = value.trim()
  if (!/^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):\d{1,5}$/.test(trimmed)) return undefined
  const index = trimmed.lastIndexOf(":")
  const port = Number(trimmed.slice(index + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
  let host = trimmed.slice(0, index)
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1)
  if (isIpv4(host)) return { host, port, family: "v4" }
  if (host.includes(":")) return { host, port, family: "v6" }
  // Numeric dotted hosts that failed IPv4 validation are malformed IPs, not DNS names.
  if (/^[\d.]+$/.test(host)) return undefined
  return { host, port, family: "host" }
}

/**
 * Rewrite a usque config for a per-attempt custom IP endpoint. Hostname
 * endpoints are WireGuard-only (usque's config expects IPs), so they return
 * undefined and are skipped by the MASQUE candidate list. The registered
 * identity, keys and tunnel addresses are preserved.
 */
export function rewriteMasqueConfig(text: string, endpoint: string): string | undefined {
  const parsed = parseMasqueEndpoint(endpoint)
  if (!parsed || parsed.family === "host") return undefined
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const config = { ...(value as Record<string, unknown>) }
  if (parsed.family === "v4") {
    config.endpoint_v4 = parsed.host
    config.endpoint_h2_v4 = parsed.host
    config.endpoint_v6 = ""
    config.endpoint_h2_v6 = ""
  } else {
    config.endpoint_v6 = parsed.host
    config.endpoint_h2_v6 = parsed.host
    config.endpoint_v4 = ""
    config.endpoint_h2_v4 = ""
  }
  return `${JSON.stringify(config, null, 2)}\n`
}

/** Whether the supervised usque proxy logged that its loopback listener is up. */
export function usqueListenerReady(log: string): boolean {
  return log.includes(LISTENER_MARKER)
}

function tempConfigPath(dir: string, tag: string): string {
  return join(dir, `usque-config.${tag}.json`)
}

function readConfigText(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8")
    return text.trim().length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

/** Atomic replace so a live config path is never observed half-written. */
function writeConfigAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 })
    renameSync(temp, path)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
}

/** Restore the cached stable slot to the text it held before a trial candidate. */
function rollbackConfig(path: string, previousText: string | undefined): void {
  try {
    if (previousText !== undefined) {
      if (readConfigText(path) !== previousText) writeConfigAtomic(path, previousText)
    } else if (existsSync(path)) {
      rmSync(path, { force: true })
    }
  } catch {
    /* rollback is best effort; the saved config is never overwritten before verification */
  }
}

/** Persist a verified config to both stable paths; a live proxy keeps its own stable file. */
function promoteConfig(dir: string, text: string): void {
  if (!text) return
  for (const name of [CONFIG_FILE, CACHED_CONFIG_FILE]) {
    const path = join(dir, name)
    if (readConfigText(path) === text) continue
    try {
      writeConfigAtomic(path, text)
    } catch {
      /* the tunnel is already up from its stable config file; caching is best effort */
    }
  }
}

/**
 * Write a trial candidate into the cached stable slot. The proxy is always
 * launched from a stable path (CONFIG_FILE or CACHED_CONFIG_FILE) that cleanup
 * never deletes; rollback restores the prior cached text on failure.
 */
function stageTrialConfig(
  dir: string,
  tag: string,
  text: string,
): { ok: true; configPath: string } | { ok: false; error: string } {
  const configPath = join(dir, CACHED_CONFIG_FILE)
  try {
    writeConfigAtomic(configPath, text)
    return { ok: true, configPath }
  } catch (error) {
    return {
      ok: false,
      error: `could not prepare MASQUE ${tag} config: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

async function resolveDeps(
  options: WarpSetupOptions,
): Promise<{ ok: true; usque: string } | { ok: false; step: string; error: string }> {
  let usque = findUsque()
  if (options.skipDependencies) {
    if (!usque) {
      return { ok: false, step: "dependency", error: `Missing WARP MASQUE dependency: usque=missing` }
    }
    return { ok: true, usque }
  }
  if (!usque) {
    const asset = resolveAsset("usque")
    if (!asset) return { ok: false, step: "dependency", error: missingAssetMessage("usque") }
    const ensured = await ensureDependencies(["usque"], {
      onInstalling: (info) => options.onInstalling?.(info),
    })
    const result = ensured.results[0]
    if (!result?.ok || !result.path) {
      return {
        ok: false,
        step: result?.attemptedUrls?.length ? "install-usque" : "dependency",
        error: result?.error ?? "Could not install usque",
      }
    }
    usque = result.path
  }
  return { ok: true, usque }
}

/** Drop usque's harmless missing-config warning so the real API failure leads. */
export function cleanUsqueRegisterDetail(detail: string): string {
  const marker = /Failed to register:/i.exec(detail)
  const trimmed = (marker ? detail.slice(marker.index) : detail)
    .replace(/Config file not found:[^]*?The system cannot find the file specified\.\s*/i, "")
    .replace(/You may only use the register command to generate one\.?\s*/i, "")
    .trim()
  return trimmed || detail.trim()
}

/** User-facing error for a failed `usque register`, distinguishing rate limits from HTTPS interception. */
export function usqueRegisterFailureMessage(code: number, detail: string): string {
  const cleaned = cleanUsqueRegisterDetail(detail)
  const kind = classifyRegistrationFailure(cleaned)
  const hint =
    kind === "rate-limit"
      ? "Cloudflare is rate-limiting registrations; try again later, switch the WARP protocol to WireGuard, or use Direct."
      : kind === "https-interception"
        ? "The HTTPS registration request received a plain HTTP response, so a proxy, VPN, antivirus HTTPS scan, or captive portal is intercepting api.cloudflareclient.com. Disable HTTPS interception or complete the captive-portal login, then retry."
        : kind === "proxy"
          ? "The proxy connection to Cloudflare failed before reaching the API; check proxy/VPN settings, then retry or use Direct."
          : "Cloudflare did not report a rate limit; check the error above, retry, or switch the WARP protocol to WireGuard or use Direct."
  return `usque register failed (${code}): ${cleaned}. ${hint}`
}

async function registerIdentity(
  usque: string,
  dir: string,
  tag: string,
  log: (line: string) => void,
  cancelled?: () => boolean,
): Promise<{ ok: true; configPath: string } | Failure> {
  const configPath = tempConfigPath(dir, tag)
  rmSync(configPath, { force: true })
  const cancelledFailure = (): Failure => ({
    ok: false,
    step: "cancelled",
    error: "WARP registration was cancelled",
    retryable: true,
  })
  if (cancelled?.()) return cancelledFailure()
  const lock = await acquireRegistrationLock(dir)
  if (!lock.ok) {
    log(`[masque] registration lock busy: ${lock.error}`)
    return { ok: false, step: "register", error: lock.error }
  }
  try {
    if (cancelled?.()) return cancelledFailure()
    const backoff = registrationBackoffRemaining(dir)
    if (backoff > 0) {
      const minutes = Math.max(1, Math.ceil(backoff / 60_000))
      return {
        ok: false,
        step: "register",
        retryAfterMs: backoff,
        error: `usque register is cooling down after Cloudflare rate limiting. Try again in ${minutes} min. You can switch the WARP protocol to WireGuard in Network settings, or use Direct.`,
      }
    }
    log("[masque] usque register")
    const upstreamProxy = HrazcodeSettings.resolved().warpUpstreamProxy
    if (upstreamProxy) log("[masque] register via configured upstream proxy")
    const result = await run(
      usque,
      usqueRegisterArgs(configPath),
      45_000,
      cancelled,
      withUpstreamProxyEnv(upstreamProxy),
    )
    if (result.cancelled || cancelled?.()) {
      rmSync(configPath, { force: true })
      return cancelledFailure()
    }
    if (result.code !== 0 || !existsSync(configPath)) {
      rmSync(configPath, { force: true })
      const detail = cleanUsqueRegisterDetail(
        clean(result.stderr || result.stdout || result.error || "register failed"),
      )
      const kind = classifyRegistrationFailure(detail)
      if (kind === "rate-limit") noteRegistrationBackoff(dir, undefined, REGISTRATION_BACKOFF_MS, detail.slice(0, 200))
      log(`[masque] register failed kind=${kind} code=${result.code} ${detail.slice(0, 300)}`)
      return {
        ok: false,
        step: "register",
        ...(kind === "rate-limit" ? { retryAfterMs: REGISTRATION_BACKOFF_MS } : {}),
        error: usqueRegisterFailureMessage(result.code, detail),
      }
    }
    clearRegistrationBackoff(dir)
    return { ok: true, configPath }
  } finally {
    lock.release()
  }
}

function resetAttemptLog(path: string): number {
  try {
    writeFileSync(path, "", { encoding: "utf8", mode: 0o600 })
    return 0
  } catch {
    return 0
  }
}

function readLogSince(path: string, offset: number): string {
  try {
    const raw = readFileSync(path)
    return raw.subarray(Math.min(offset, raw.length)).toString("utf8")
  } catch {
    return ""
  }
}

type ListenerWait =
  | { readonly kind: "listening" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "exited" | "timeout"; readonly tail: string[] }

/**
 * Ordered custom MASQUE endpoint candidates from explicit override + user
 * settings. Hostname entries cannot be written into usque's IP config and are
 * skipped here (they remain valid for WireGuard).
 */
function masqueEndpointCandidates(options: WarpSetupOptions): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []
  const push = (value: string | undefined) => {
    const trimmed = value?.trim()
    if (!trimmed || seen.has(trimmed)) return
    const parsed = parseMasqueEndpoint(trimmed)
    if (!parsed || parsed.family === "host") return
    seen.add(trimmed)
    candidates.push(trimmed)
  }
  push(options.endpoint)
  for (const endpoint of HrazcodeSettings.resolved().warpEndpoints) push(endpoint)
  return candidates
}

function attemptLimit(options: WarpSetupOptions, desired: number): number {
  return Math.max(1, Math.min(desired, options.maxEndpointAttempts ?? desired))
}

async function waitForListener(
  pidFile: string,
  logPath: string,
  logOffset: number,
  timeoutMs: number,
  cancelled?: () => boolean,
): Promise<ListenerWait> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cancelled?.()) return { kind: "cancelled" }
    const record = readPidRecord(pidFile)
    if (record && (record.childPid <= 0 || !isAlive(record.childPid))) {
      return { kind: "exited", tail: tailLogLines(logPath, 5) }
    }
    if (usqueListenerReady(readLogSince(logPath, logOffset))) return { kind: "listening" }
    await sleep(100)
  }
  return { kind: "timeout", tail: tailLogLines(logPath, 5) }
}

async function startProxy(
  usque: string,
  options: WarpSetupOptions,
  dir: string,
  configPath: string,
  label: string,
  log: (line: string) => void,
  reject?: (ip: string) => WarpIdentityRejection | undefined,
  connectPort?: number,
): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
  const pidFile = join(dir, PID_FILE)
  const logPath = join(dir, LOG_FILE)
  const fetchImpl = options.probeFetch ?? rawFetch()
  const readyTimeoutMs = Math.max(250, options.readyTimeoutMs ?? READY_TIMEOUT_MS)
  const traceTimeoutMs = options.traceTimeoutMs ?? TRACE_VERIFY_TIMEOUT_MS
  const cancelledFailure = (): Failure => ({
    ok: false,
    step: "cancelled",
    error: "WARP setup was cancelled",
    retryable: true,
  })
  if (options.cancelled?.()) {
    await stopSupervisedPid(pidFile)
    return cancelledFailure()
  }
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  if (options.cancelled?.()) return cancelledFailure()
  try {
    const port = await pickFreePort()
    if (options.cancelled?.()) return cancelledFailure()
    const username = randomCredential()
    const password = randomCredential()
    const spec: SupervisorSpec = {
      kind: "masque",
      binary: usque,
      args: usqueProxyArgs({ configPath, port, username, password, connectPort }),
      configPath,
      parentPid: process.pid,
      pidFile,
      logPath,
    }
    const logOffset = resetAttemptLog(logPath)
    log(`[masque] start identity=${label} port=${port}`)
    try {
      spawnSupervisor(spec)
    } catch (error) {
      if (options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return cancelledFailure()
      }
      return {
        ok: false,
        step: "start",
        error: error instanceof Error ? error.message : String(error),
        retryable: true,
      }
    }
    const wait = await waitForListener(pidFile, logPath, logOffset, readyTimeoutMs, options.cancelled)
    if (wait.kind === "cancelled") {
      await stopSupervisedPid(pidFile)
      return cancelledFailure()
    }
    if (wait.kind !== "listening") {
      await stopSupervisedPid(pidFile)
      const tail = wait.tail
      return {
        ok: false,
        step: wait.kind === "exited" ? "start" : "ready",
        retryable: true,
        error:
          wait.kind === "exited"
            ? `usque exited before the MASQUE proxy started${tail.length ? `: ${tail[tail.length - 1]}` : ""}`
            : `WARP MASQUE proxy did not start${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
        ...(tail.length > 0 ? { logTail: tail } : {}),
      }
    }
    const httpUrl = `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}`
    if (options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return cancelledFailure()
    }
    const traceStartedAt = Date.now()
    const trace = await waitForWarpTrace(httpUrl, traceTimeoutMs, fetchImpl, {
      log,
      cancelled: options.cancelled,
    })
    if (!trace.ok) {
      const elapsed = Date.now() - traceStartedAt
      const tail = tailLogLines(logPath, 5)
      await stopSupervisedPid(pidFile)
      log(`[masque] trace failed identity=${label} elapsed=${elapsed}ms: ${trace.error}`)
      if (options.cancelled?.() || trace.error === "trace probe cancelled") return cancelledFailure()
      return {
        ok: false,
        step: "trace",
        error: trace.error,
        retryable: true,
        ...(tail.length > 0 ? { logTail: tail } : {}),
      }
    }
    if (options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return cancelledFailure()
    }
    const route = await checkWarpRoute(trace.ip, { log })
    if (options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return cancelledFailure()
    }
    if (!route.ok) {
      const tail = tailLogLines(logPath, 5)
      await stopSupervisedPid(pidFile)
      log(`[masque] wrong route ip=${trace.ip} kind=${route.problem.kind}`)
      return {
        ok: false,
        step: "route",
        error: route.problem.error,
        retryable: true,
        ...(tail.length > 0 ? { logTail: tail } : {}),
      }
    }
    const rejection = reject?.(trace.ip)
    if (rejection) {
      const tail = tailLogLines(logPath, 5)
      await stopSupervisedPid(pidFile)
      log(`[masque] rejected ip=${trace.ip} step=${rejection.step}: ${rejection.error}`)
      return {
        ok: false,
        step: rejection.step,
        error: rejection.error,
        retryable: true,
        ...(tail.length > 0 ? { logTail: tail } : {}),
      }
    }
    log(`[masque] ready ip=${trace.ip}`)
    return {
      ok: true,
      tunnel: {
        dir,
        configPath,
        pidFile,
        logPath,
        httpPort: port,
        username: `${username}:${password}`,
        password,
        httpUrl,
        exitIp: trace.ip,
      },
    }
  } catch (error) {
    await stopSupervisedPid(pidFile)
    if (options.cancelled?.()) return cancelledFailure()
    return {
      ok: false,
      step: "setup",
      error: error instanceof Error ? error.message : String(error),
      retryable: true,
    }
  }
}

async function startProxyAcrossEndpoints(
  usque: string,
  options: WarpSetupOptions,
  dir: string,
  configPath: string,
  label: string,
  log: (line: string) => void,
  reject?: (ip: string) => WarpIdentityRejection | undefined,
): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
  const candidates = masqueEndpointCandidates(options)
  if (candidates.length === 0) {
    return startProxy(usque, options, dir, configPath, label, log, reject)
  }
  const baseText = readConfigText(configPath)
  if (!baseText) {
    return startProxy(usque, options, dir, configPath, label, log, reject)
  }
  const endpoints = candidates.slice(0, attemptLimit(options, candidates.length))
  let lastFailure: Failure = { ok: false, step: "setup", error: "WARP MASQUE setup failed", retryable: true }
  for (let attempt = 0; attempt < endpoints.length; attempt++) {
    if (options.cancelled?.()) {
      return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
    }
    const endpoint = endpoints[attempt]!
    const parsed = parseMasqueEndpoint(endpoint)
    const rewritten = parsed ? rewriteMasqueConfig(baseText, endpoint) : undefined
    if (!parsed || parsed.family === "host" || rewritten === undefined) {
      log(`[masque] skip unsupported endpoint=${endpoint}`)
      continue
    }
    log(`[masque] endpoint=${endpoint} attempt=${attempt + 1}/${endpoints.length} identity=${label}`)
    const attemptPath = tempConfigPath(dir, "attempt")
    try {
      writeFileSync(attemptPath, rewritten, { encoding: "utf8", mode: 0o600 })
      const result = await startProxy(
        usque,
        options,
        dir,
        attemptPath,
        label,
        log,
        reject,
        parsed.port,
      )
      if (result.ok) return result
      if (result.step === "cancelled") return result
      // A route problem is machine-wide, not endpoint-specific; trying another
      // endpoint would only repeat the same wrong-route failure.
      if (result.step === "route") return result
      lastFailure = result
    } finally {
      rmSync(attemptPath, { force: true })
    }
  }
  return lastFailure
}

export async function startProxyAcrossEndpointsWithReconnect(
  usque: string,
  options: WarpSetupOptions,
  dir: string,
  configPath: string,
  label: string,
  log: (line: string) => void,
  reject?: (ip: string) => WarpIdentityRejection | undefined,
): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
  let lastFailure: Failure = { ok: false, step: "setup", error: "WARP MASQUE setup failed", retryable: true }
  for (let attempt = 1; attempt <= MASQUE_RECONNECT_ATTEMPTS; attempt++) {
    if (options.cancelled?.()) {
      return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
    }
    if (attempt > 1) log(`[masque] reconnect identity=${label} attempt=${attempt}/${MASQUE_RECONNECT_ATTEMPTS}`)
    const result = await startProxyAcrossEndpoints(usque, options, dir, configPath, label, log, reject)
    if (result.ok) return result
    lastFailure = result
    if (result.step === "cancelled" || result.step === "route") return result
    // Only reconnect when the connection worked but Cloudflare handed back a
    // rejected identity; config/network failures are not fixed by reconnecting.
    if (result.step !== "same-ip" && result.step !== "burned") return result
  }
  return lastFailure
}

export async function setupMasque(options: WarpSetupOptions = {}): Promise<WarpSetupResult> {
  const log = (line: string) => logTo(options.log, line)
  const dir = warpStateDir(options.owner)
  mkdirSync(dir, { recursive: true })
  const pidFile = join(dir, PID_FILE)
  cleanupStalePid(pidFile, dir)
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)

  const deps = await resolveDeps(options)
  if (!deps.ok) return deps
  const cancelledResult = (): WarpSetupResult => ({
    ok: false,
    step: "cancelled",
    error: "WARP setup was cancelled",
  })
  const cancelled = () => options.cancelled?.() === true
  if (cancelled()) {
    await stopSupervisedPid(pidFile)
    return cancelledResult()
  }

  const savedPath = join(dir, CONFIG_FILE)
  const cachedPath = join(dir, CACHED_CONFIG_FILE)
  const savedText = readConfigText(savedPath)
  const cachedText = readConfigText(cachedPath)
  let firstFailure: Failure | undefined
  if (options.freshIdentity !== true) {
    if (savedText) {
      const result = await startProxyAcrossEndpoints(deps.usque, options, dir, savedPath, "saved", log)
      if (result.ok) {
        if (cachedText !== savedText) {
          try {
            writeConfigAtomic(cachedPath, savedText)
          } catch {
            /* cache refresh is best effort */
          }
        }
        return { ok: true, tunnel: result.tunnel }
      }
      if (cancelled() || result.step === "cancelled") {
        await stopSupervisedPid(pidFile)
        return cancelledResult()
      }
      firstFailure = result
    }
    if (cachedText && cachedText !== savedText) {
      const result = await startProxyAcrossEndpoints(deps.usque, options, dir, cachedPath, "cached", log)
      if (result.ok) {
        promoteConfig(dir, cachedText)
        return { ok: true, tunnel: result.tunnel }
      }
      if (cancelled() || result.step === "cancelled") {
        await stopSupervisedPid(pidFile)
        return cancelledResult()
      }
      if (!firstFailure) firstFailure = result
    }
  }

  const fresh = await registerIdentity(deps.usque, dir, "fresh", log, options.cancelled)
  if (!fresh.ok) {
    rmSync(tempConfigPath(dir, "fresh"), { force: true })
    if (cancelled() || fresh.step === "cancelled") {
      await stopSupervisedPid(pidFile)
      return cancelledResult()
    }
    if (!firstFailure) {
      await stopSupervisedPid(pidFile)
      return {
        ok: false,
        step: fresh.step,
        error: fresh.error,
        ...(fresh.retryAfterMs !== undefined ? { retryAfterMs: fresh.retryAfterMs } : {}),
      }
    }
  } else {
    const candidateText = readConfigText(fresh.configPath)
    rmSync(fresh.configPath, { force: true })
    if (!candidateText) {
      if (!firstFailure) {
        firstFailure = {
          ok: false,
          step: "register",
          error: "usque register did not produce a usable config",
          retryable: true,
        }
      }
    } else {
      const trial = stageTrialConfig(dir, "fresh", candidateText)
      if (!trial.ok) {
        if (!firstFailure) firstFailure = { ok: false, step: "config", error: trial.error, retryable: true }
      } else {
        const result = await startProxyAcrossEndpoints(deps.usque, options, dir, trial.configPath, "fresh", log)
        if (result.ok) {
          promoteConfig(dir, candidateText)
          return { ok: true, tunnel: result.tunnel }
        }
        rollbackConfig(cachedPath, cachedText)
        if (cancelled() || result.step === "cancelled") {
          await stopSupervisedPid(pidFile)
          return cancelledResult()
        }
        if (!firstFailure) firstFailure = result
      }
    }
  }

  await stopSupervisedPid(pidFile)
  const failure = firstFailure ?? { ok: false, step: "setup", error: "WARP MASQUE setup failed" }
  return {
    ok: false,
    step: failure.step,
    error: failure.error,
    ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
    ...(failure.logTail && failure.logTail.length > 0 ? { logTail: failure.logTail } : {}),
  }
}

export async function stopMasque(owner = "default"): Promise<void> {
  const dir = warpStateDir(owner)
  const pidFile = join(dir, PID_FILE)
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  writeDiag(`[masque] stopped owner=${owner}`)
}

function rotationResult(ipBefore: string | null, tunnel: WarpTunnel, steps: string[]): WarpRotationOutcome {
  const ipAfter = tunnel.exitIp
  steps.push(`ip_after=${ipAfter}`)
  const status = warpRotationStatus(ipBefore, ipAfter)
  if (status === "unverified") return { status, ip_before: ipBefore, ip_after: ipAfter || null, steps, tunnel }
  if (status === "same_ip") {
    return { status, ip: ipAfter, ip_before: ipBefore!, ip_after: ipAfter, steps, tunnel }
  }
  return { status, ip_before: ipBefore!, ip_after: ipAfter, steps, tunnel }
}

export async function rotateMasque(options: WarpRotationOptions = {}): Promise<WarpRotationOutcome> {
  const log = (line: string) => logTo(options.log, line)
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    log(`[masque] ${line}`)
  }
  const dir = warpStateDir(options.owner)
  const pidFile = join(dir, PID_FILE)
  const savedPath = join(dir, CONFIG_FILE)
  const cachedPath = join(dir, CACHED_CONFIG_FILE)
  const hadLiveTunnel = (() => {
    const record = readPidRecord(pidFile)
    return record !== undefined && record.childPid > 0 && isAlive(record.childPid)
  })()
  const ipBefore = options.ipBefore ?? null
  step(`ip_before=${ipBefore ?? "unknown"}`)

  const deps = await resolveDeps(options)
  if (!deps.ok) {
    step(`setup failed step=${deps.step} error=${deps.error}`)
    return {
      status: "failed",
      step: deps.step,
      error: deps.error,
      ip_before: ipBefore,
      steps,
      ...(hadLiveTunnel ? { keptPrevious: true } : {}),
    }
  }
  const cancelled = () => options.cancelled?.() === true
  const cancelledOutcome = (keptPrevious = false): WarpRotationOutcome => ({
    status: "failed",
    step: "cancelled",
    error: "WARP rotation was cancelled",
    ip_before: ipBefore,
    steps,
    ...(hadLiveTunnel && keptPrevious ? { keptPrevious: true } : {}),
  })
  if (cancelled()) return cancelledOutcome(true)

  const rejectIdentity = (ip: string) =>
    warpIdentityRejection(ipBefore, ip, { rejectIdentities: options.rejectIdentities })

  // The previous config stays in its stable file: CONFIG_FILE when present,
  // otherwise CACHED_CONFIG_FILE after rollback. The cached slot is used as the
  // trial path for rotated/fresh/backup candidates and is restored when one
  // fails, so cleanup never deletes a config a live proxy was started from.
  const savedText = readConfigText(savedPath)
  const cachedText = readConfigText(cachedPath)
  const previousText = savedText ?? cachedText
  const restorePath = savedText ? savedPath : previousText ? cachedPath : undefined
  const rotatePath = tempConfigPath(dir, "rotate")
  let stoppedCurrent = false
  const keptPrevious = () => hadLiveTunnel && !stoppedCurrent
  let firstFailure: Failure | undefined
  let identityFailure: Failure | undefined
  let retryAfterMs: number | undefined
  const isIdentityFailure = (failure: Failure) => failure.step === "same-ip" || failure.step === "burned"
  let rekeyed = false
  let lastRotatedText: string | undefined

  try {
    // First try Cloudflare's same-registration key rotation (`usque enroll
    // --regen-key`), which mirrors `warp-cli tunnel rotate-keys`: it PATCHes
    // the existing device and often yields a fresh /64 without registering a
    // new account, including while fresh registration is rate-limited.
    if (previousText && isUsqueConfigKeyRotatable(previousText)) {
      let sourceText = previousText
      for (let attempt = 1; attempt <= MAX_IN_PLACE_KEY_ROTATIONS; attempt++) {
        if (cancelled()) return cancelledOutcome(keptPrevious())
        step(attempt === 1 ? "rotate usque device key" : `rotate usque device key attempt=${attempt}`)
        const lock = await acquireRegistrationLock(dir)
        if (!lock.ok) {
          log(`[masque] registration lock busy during key rotation: ${lock.error}`)
          step(`device key rotation skipped step=register error=${lock.error}`)
          break
        }
        let rotated: { ok: true; configText: string } | Failure
        try {
          if (cancelled()) return cancelledOutcome(keptPrevious())
          try {
            writeFileSync(rotatePath, sourceText, { encoding: "utf8", mode: 0o600 })
            rotated = await regenerateUsqueDeviceKey(deps.usque, rotatePath, log, {
              cancelled: options.cancelled,
            })
          } catch (error) {
            rotated = {
              ok: false,
              step: "config",
              error: `could not prepare MASQUE rotated config: ${error instanceof Error ? error.message : String(error)}`,
            }
          }
        } finally {
          lock.release()
        }
        if (!rotated.ok) {
          rmSync(rotatePath, { force: true })
          if (rotated.step === "cancelled" || cancelled()) return cancelledOutcome(keptPrevious())
          step(`device key rotation failed step=${rotated.step} error=${rotated.error}`)
          break
        }
        rekeyed = true
        sourceText = rotated.configText
        lastRotatedText = rotated.configText
        if (!stoppedCurrent) {
          step("stop current tunnel")
          await stopSupervisedPid(pidFile)
          removePidFile(pidFile)
          stoppedCurrent = true
        }
        if (cancelled()) return cancelledOutcome()
        const rotatedTrial = stageTrialConfig(dir, "rotated", lastRotatedText)
        const rotatedResult: { ok: true; tunnel: WarpTunnel } | Failure = rotatedTrial.ok
          ? await startProxyAcrossEndpointsWithReconnect(
              deps.usque,
              options,
              dir,
              rotatedTrial.configPath,
              "rotated-key",
              log,
              rejectIdentity,
            )
          : { ok: false, step: "config", error: rotatedTrial.error, retryable: true }
        if (rotatedResult.ok) {
          promoteConfig(dir, lastRotatedText)
          return rotationResult(ipBefore, rotatedResult.tunnel, steps)
        }
        rollbackConfig(cachedPath, cachedText)
        if (rotatedResult.step === "cancelled" || cancelled()) return cancelledOutcome()
        if (isIdentityFailure(rotatedResult)) identityFailure = rotatedResult
        if (rotatedResult.retryAfterMs !== undefined) retryAfterMs = rotatedResult.retryAfterMs
        step(`rotated profile failed step=${rotatedResult.step} error=${rotatedResult.error}`)
        // Another key rotation only helps when Cloudflare rejected the identity;
        // a tunnel/config failure will not be fixed by enrolling another key.
        if (!isIdentityFailure(rotatedResult)) break
      }
    }

    if (cancelled()) return cancelledOutcome(keptPrevious())

    step("register fresh usque identity")
    const fresh = await registerIdentity(deps.usque, dir, "fresh", log, options.cancelled)
    if (!fresh.ok) {
      rmSync(tempConfigPath(dir, "fresh"), { force: true })
      if (cancelled() || fresh.step === "cancelled") return cancelledOutcome(keptPrevious())
      step(`register failed step=${fresh.step} error=${fresh.error}`)
      return {
        status: "failed",
        step: fresh.step,
        error: fresh.error,
        ip_before: ipBefore,
        steps,
        ...(fresh.retryAfterMs !== undefined ? { retryAfterMs: fresh.retryAfterMs } : {}),
        ...(keptPrevious() ? { keptPrevious: true } : {}),
      }
    }
    const freshText = readConfigText(fresh.configPath)
    rmSync(fresh.configPath, { force: true })
    if (!freshText) {
      const failure = {
        ok: false as const,
        step: "register",
        error: "usque register did not produce a usable config",
        retryable: true,
      }
      step(`register failed step=${failure.step} error=${failure.error}`)
      return {
        status: "failed",
        step: failure.step,
        error: failure.error,
        ip_before: ipBefore,
        steps,
        ...(keptPrevious() ? { keptPrevious: true } : {}),
      }
    }

    try {
      if (!stoppedCurrent) {
        step("stop current tunnel")
        await stopSupervisedPid(pidFile)
        removePidFile(pidFile)
        stoppedCurrent = true
      }
      if (cancelled()) return cancelledOutcome()

      const freshTrial = stageTrialConfig(dir, "fresh", freshText)
      const freshResult: { ok: true; tunnel: WarpTunnel } | Failure = freshTrial.ok
        ? await startProxyAcrossEndpointsWithReconnect(
            deps.usque,
            options,
            dir,
            freshTrial.configPath,
            "fresh",
            log,
            rejectIdentity,
          )
        : { ok: false, step: "config", error: freshTrial.error, retryable: true }
      if (freshResult.ok) {
        promoteConfig(dir, freshText)
        return rotationResult(ipBefore, freshResult.tunnel, steps)
      }
      rollbackConfig(cachedPath, cachedText)
      if (freshResult.step === "cancelled" || cancelled()) return cancelledOutcome()
      firstFailure = freshResult
      if (isIdentityFailure(freshResult)) identityFailure = freshResult
      step(`fresh identity failed step=${freshResult.step} error=${freshResult.error}`)

      step("register backup usque identity")
      const backup = await registerIdentity(deps.usque, dir, "backup", log, options.cancelled)
      if (!backup.ok) {
        rmSync(tempConfigPath(dir, "backup"), { force: true })
        if (cancelled() || backup.step === "cancelled") return cancelledOutcome()
        if (backup.retryAfterMs !== undefined) retryAfterMs = backup.retryAfterMs
        step(`backup register failed step=${backup.step} error=${backup.error}`)
      } else {
        const backupText = readConfigText(backup.configPath)
        rmSync(backup.configPath, { force: true })
        if (!backupText) {
          step("backup register failed step=register error=usque register did not produce a usable config")
        } else {
          const backupTrial = stageTrialConfig(dir, "backup", backupText)
          const backupResult: { ok: true; tunnel: WarpTunnel } | Failure = backupTrial.ok
            ? await startProxyAcrossEndpointsWithReconnect(
                deps.usque,
                options,
                dir,
                backupTrial.configPath,
                "backup",
                log,
                rejectIdentity,
              )
            : { ok: false, step: "config", error: backupTrial.error, retryable: true }
          if (backupResult.ok) {
            promoteConfig(dir, backupText)
            return rotationResult(ipBefore, backupResult.tunnel, steps)
          }
          rollbackConfig(cachedPath, cachedText)
          if (backupResult.step === "cancelled" || cancelled()) return cancelledOutcome()
          if (isIdentityFailure(backupResult)) identityFailure ??= backupResult
          if (backupResult.retryAfterMs !== undefined) retryAfterMs = backupResult.retryAfterMs
          step(`backup identity failed step=${backupResult.step} error=${backupResult.error}`)
        }
      }

      if (cancelled()) return cancelledOutcome()
      // After a successful in-place key rotation the old account key is no
      // longer valid server-side, so restore the latest rotated config instead.
      const rotatedText = lastRotatedText
      const restoredRotated = rekeyed && rotatedText !== undefined
      let restoreText = restoredRotated ? rotatedText : previousText
      let restoreCandidatePath = restorePath
      if (restoredRotated && rotatedText) {
        const restoreTrial = stageTrialConfig(dir, "restore", rotatedText)
        restoreCandidatePath = restoreTrial.ok ? restoreTrial.configPath : undefined
        if (!restoreTrial.ok) step(`restore rotated config failed step=config error=${restoreTrial.error}`)
      }
      if (restoreCandidatePath && restoreText) {
        step(restoredRotated ? "restore rotated identity" : "restore previous identity")
        const restored = await startProxyAcrossEndpoints(
          deps.usque,
          options,
          dir,
          restoreCandidatePath,
          "previous",
          log,
        )
        if (restored.ok) {
          promoteConfig(dir, restoreText)
          const restoredRejection = rejectIdentity(restored.tunnel.exitIp)
          return restoredWarpRotation(
            ipBefore,
            restored.tunnel,
            identityFailure ?? firstFailure,
            retryAfterMs,
            steps,
            restoredRejection,
          )
        }
        if (restoredRotated) rollbackConfig(cachedPath, cachedText)
        if (restored.step === "cancelled" || cancelled()) return cancelledOutcome()
        if (restored.retryAfterMs !== undefined) retryAfterMs ??= restored.retryAfterMs
        step(
          `${restoredRotated ? "rotated" : "previous"} identity failed step=${restored.step} error=${restored.error}`,
        )
      }
    } finally {
      rmSync(tempConfigPath(dir, "fresh"), { force: true })
      rmSync(tempConfigPath(dir, "backup"), { force: true })
    }
  } finally {
    rmSync(rotatePath, { force: true })
  }

  await stopSupervisedPid(pidFile)
  const failure = identityFailure ?? firstFailure
  const retry = retryAfterMs ?? failure?.retryAfterMs ?? firstFailure?.retryAfterMs
  return {
    status: "failed",
    step: failure?.step ?? "setup",
    error: failure?.error ?? "WARP rotation failed",
    ip_before: ipBefore,
    steps,
    ...(retry !== undefined ? { retryAfterMs: retry } : {}),
  }
}

export const MASQUE_VERSIONS = { usque: USQUE_VERSION } as const

/** Test seam for the stable MASQUE config lifecycle helpers. */
export const _masqueConfigForTests = {
  CONFIG_FILE,
  CACHED_CONFIG_FILE,
  writeConfigAtomic,
  rollbackConfig,
  promoteConfig,
  stageTrialConfig,
} as const
