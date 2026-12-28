// Wrong-route detection for the app-scoped WARP tunnel.
//
// A HrazCode WARP tunnel can be healthy by its own trace probe while another
// system-wide tunnel is still active. Cloudflare One / WARP in WARP mode is the
// worst case: the normal route also reports `warp=on`, HrazCode's outer packets
// are nested inside the other WARP client, and requests exit on that client's
// shared Cloudflare address instead of the HrazCode identity. The free usage
// limit arrives as if rotation were broken.
//
// The direct trace below bypasses HrazCode's proxy (`proxy: false`) and uses the
// raw fetch so the app-scoped router cannot send it back through the tunnel.

import os from "node:os"
import { rawFetch, writeDiag } from "./hrazcode-egress-state.js"

export const CLOUDFLARE_TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace"
const DIRECT_TRACE_TIMEOUT_MS = 8_000

export type DirectRouteTrace =
  | { readonly ok: true; readonly ip?: string; readonly warp?: string }
  | { readonly ok: false; readonly error: string; readonly ip?: string; readonly warp?: string }

export type WarpRouteProblemKind = "warp-app" | "same-exit"

export type WarpRouteProblem = {
  readonly kind: WarpRouteProblemKind
  readonly expectedIp: string
  readonly observedIp?: string
  readonly directWarp?: string
  readonly interfaces: string[]
  readonly proxyEnv: string[]
  readonly error: string
  readonly logLine: string
}

export type WarpRouteCheck =
  | { readonly ok: true; readonly direct?: DirectRouteTrace }
  | { readonly ok: false; readonly problem: WarpRouteProblem; readonly direct: DirectRouteTrace }

export type WarpRouteCheckOptions = {
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
  readonly log?: (line: string) => void
  readonly interfaces?: readonly string[]
  readonly proxyEnv?: readonly string[]
}

function logTo(log: ((line: string) => void) | undefined, line: string): void {
  if (log) log(line)
  else writeDiag(line)
}

function parseTraceText(text: string): { ip?: string; warp?: string } {
  let ip: string | undefined
  let warp: string | undefined
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("ip=")) ip = line.slice(3).trim()
    if (line.startsWith("warp=")) warp = line.slice(5).trim()
  }
  return { ip: ip || undefined, warp: warp || undefined }
}

function errorText(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).trim().replace(/\.+$/, "")
  return message.length > 0 ? message : "unknown error"
}

/** Probe Cloudflare's trace through the normal system route, not HrazCode's tunnel. */
export async function probeDirectTrace(
  timeoutMs = DIRECT_TRACE_TIMEOUT_MS,
  fetchImpl: typeof fetch = rawFetch(),
): Promise<DirectRouteTrace> {
  try {
    const response = await fetchImpl(CLOUDFLARE_TRACE_URL, {
      proxy: false,
      redirect: "follow",
      signal: AbortSignal.timeout(Math.max(100, timeoutMs)),
      headers: { "cache-control": "no-cache" },
    } as RequestInit)
    if (!response.ok) return { ok: false, error: `direct trace returned HTTP ${response.status}` }
    const parsed = parseTraceText(await response.text())
    if (!parsed.ip) return { ok: false, error: "direct trace did not report an exit IP", ...(parsed.warp ? { warp: parsed.warp } : {}) }
    return { ok: true, ip: parsed.ip, ...(parsed.warp ? { warp: parsed.warp } : {}) }
  } catch (error) {
    return { ok: false, error: `direct trace failed: ${errorText(error)}` }
  }
}

const TUNNEL_INTERFACE_PATTERN =
  /cloudflare|warp|wireguard|^wg\d|^tun\d|^utun|tailscale|mullvad|proton|nordlynx|anyconnect|globalprotect|openvpn|zerotier|^tap\d/i

/**
 * Names of non-HrazCode tunnel/VPN interfaces visible on this machine. Best
 * effort diagnostics only: the direct trace verdict is what fails the route.
 */
export function systemTunnelInterfaces(): string[] {
  let interfaces: ReturnType<typeof os.networkInterfaces>
  try {
    interfaces = os.networkInterfaces()
  } catch {
    return []
  }
  const names = new Set<string>()
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!addresses || addresses.length === 0) continue
    if (TUNNEL_INTERFACE_PATTERN.test(name)) names.add(name)
  }
  return [...names].sort()
}

/** Names (not values) of a user-configured proxy environment present in this process. */
export function proxyEnvNames(env: Record<string, string | undefined> = process.env): string[] {
  const found = new Set<string>()
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.trim() === "") continue
    const upper = key.toUpperCase()
    if (upper === "HTTP_PROXY" || upper === "HTTPS_PROXY" || upper === "ALL_PROXY") found.add(upper)
  }
  return [...found].sort()
}

function routeError(problem: Omit<WarpRouteProblem, "error" | "logLine">): string {
  const context: string[] = []
  if (problem.interfaces.length > 0) context.push(`Active tunnel interfaces: ${problem.interfaces.join(", ")}.`)
  if (problem.proxyEnv.length > 0) context.push(`Proxy environment set: ${problem.proxyEnv.join(", ")}.`)
  const suffix = context.length > 0 ? ` ${context.join(" ")}` : ""
  const logHint = "The route check was written to the HrazCode diagnostics log (Settings › Network › Diagnostics or `hrazcode egress logs`)."
  if (problem.kind === "warp-app") {
    return (
      `Another WARP client is active on this system: the normal route reports Cloudflare warp=on with exit IP ` +
      `${problem.observedIp ?? "unknown"}, while HrazCode's own WARP tunnel exit is ${problem.expectedIp}. ` +
      "HrazCode traffic is exiting through the Cloudflare One / WARP app's shared address instead of HrazCode's tunnel, so requests hit the free usage limit. " +
      `Disconnect Cloudflare One / WARP (or turn off its WARP mode) and retry, or switch HrazCode to Direct.${suffix} ${logHint}`
    )
  }
  return (
    `The normal system route and HrazCode's WARP tunnel report the same exit IP (${problem.observedIp ?? problem.expectedIp}), ` +
    "so HrazCode traffic is not leaving through its own WARP tunnel. Another VPN, proxy, or Cloudflare WARP client is overriding the route. " +
    `Disconnect the other VPN/proxy and retry, or switch HrazCode to Direct.${suffix} ${logHint}`
  )
}

/**
 * Pure verdict from the tunnel exit IP and the direct-route trace.
 *
 * - Direct route reports `warp=on`: another WARP client (Cloudflare One/WARP)
 *   owns the system route even though HrazCode's tunnel trace looks healthy.
 * - Direct route reports the same exit IP as HrazCode's tunnel: the tunnel is
 *   not adding a separate HrazCode exit (system VPN/proxy/interceptor).
 */
export function detectWarpRouteProblem(
  expectedIp: string,
  direct: DirectRouteTrace,
  extras: { readonly interfaces?: readonly string[]; readonly proxyEnv?: readonly string[] } = {},
): WarpRouteProblem | undefined {
  if (!direct.ok || !direct.ip) return undefined
  const expected = expectedIp.trim()
  if (!expected) return undefined
  const kind: WarpRouteProblemKind | undefined = direct.warp === "on" ? "warp-app" : direct.ip === expected ? "same-exit" : undefined
  if (!kind) return undefined
  const base = {
    kind,
    expectedIp: expected,
    observedIp: direct.ip,
    ...(direct.warp !== undefined ? { directWarp: direct.warp } : {}),
    interfaces: [...(extras.interfaces ?? [])],
    proxyEnv: [...(extras.proxyEnv ?? [])],
  }
  const logLine =
    `[route] wrong-exit kind=${kind} expected=${expected} observed=${direct.ip} ` +
    `directWarp=${direct.warp ?? "unknown"} interfaces=${base.interfaces.join(",") || "none"} ` +
    `proxyEnv=${base.proxyEnv.join(",") || "none"}`
  return { ...base, error: routeError(base), logLine }
}

/** Compare the HrazCode WARP tunnel exit with the normal system route and log any interference. */
export async function checkWarpRoute(expectedIp: string | undefined, options: WarpRouteCheckOptions = {}): Promise<WarpRouteCheck> {
  if (!expectedIp?.trim()) return { ok: true }
  const direct = await probeDirectTrace(
    options.timeoutMs ?? DIRECT_TRACE_TIMEOUT_MS,
    options.fetchImpl ?? rawFetch(),
  )
  if (!direct.ok) {
    logTo(options.log, `[route] direct probe unavailable: ${direct.error}`)
    return { ok: true, direct }
  }
  const problem = detectWarpRouteProblem(expectedIp, direct, {
    interfaces: options.interfaces ?? systemTunnelInterfaces(),
    proxyEnv: options.proxyEnv ?? proxyEnvNames(),
  })
  if (!problem) {
    logTo(
      options.log,
      `[route] ok expected=${expectedIp.trim()} direct=${direct.ip ?? "unknown"} directWarp=${direct.warp ?? "unknown"}`,
    )
    return { ok: true, direct }
  }
  logTo(options.log, problem.logLine)
  return { ok: false, problem, direct }
}
