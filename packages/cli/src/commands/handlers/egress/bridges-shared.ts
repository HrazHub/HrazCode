import * as HrazcodeSettings from "@opencode/util/hrazcode-settings"
import { findTor, findTorTransportBinary } from "@opencode/util/hrazcode-dependencies"
import { EOL } from "node:os"
import { fetchJson, type Target } from "./shared"

export type BridgesSource = {
  readonly bridges: string[]
  readonly server: string | null
}

async function remoteSettings(target: Target): Promise<Record<string, unknown> | undefined> {
  const { status, body } = await fetchJson(target, "/_hrazcode/settings")
  if (status !== 200 || body.ok !== true) return undefined
  return body
}

export function bridgesFromSettings(body: Record<string, unknown> | undefined): string[] | undefined {
  if (!body) return undefined
  const settings = body.settings
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return undefined
  const raw = (settings as Record<string, unknown>).torBridges
  if (!Array.isArray(raw)) return undefined
  return raw.filter((line): line is string => typeof line === "string")
}

export async function readBridges(target: Target | undefined): Promise<BridgesSource> {
  if (target) {
    const body = await remoteSettings(target)
    const bridges = bridgesFromSettings(body)
    if (bridges) return { bridges, server: target.url }
  }
  return { bridges: [...HrazcodeSettings.resolved().torBridges], server: null }
}

export type WriteBridgesResult =
  | { readonly ok: true; readonly bridges: string[]; readonly server: string | null; readonly warning?: string }
  | { readonly ok: false; readonly error: string }

export async function writeBridges(
  target: Target | undefined,
  bridges: readonly string[],
): Promise<WriteBridgesResult> {
  const normalized = HrazcodeSettings.normalizeTorBridges(bridges)
  if (normalized.errors.length > 0) return { ok: false, error: normalized.errors[0]! }
  if (target) {
    const { status, body } = await fetchJson(target, "/_hrazcode/settings", {
      method: "POST",
      body: { torBridges: normalized.bridges },
    })
    if (status !== 200) {
      return { ok: false, error: typeof body.error === "string" ? body.error : `HTTP ${status}` }
    }
    const saved = bridgesFromSettings(body) ?? normalized.bridges
    const warning = body.ok === false && typeof body.error === "string" ? body.error : undefined
    return { ok: true, bridges: saved, server: target.url, ...(warning ? { warning } : {}) }
  }
  const current = HrazcodeSettings.resolved()
  HrazcodeSettings.set({ torBridges: [...normalized.bridges] })
  const saved = HrazcodeSettings.resolved().torBridges
  void current
  return { ok: true, bridges: saved, server: null }
}

export function renderBridges(bridges: readonly string[], server: string | null): string {
  const lines: string[] = []
  if (server) lines.push(`server ${server}`)
  if (bridges.length === 0) {
    lines.push("No Tor bridges saved. Tor connects directly.")
    return lines.join(EOL)
  }
  lines.push(`${bridges.length} bridge(s) saved:`)
  bridges.forEach((line, index) => lines.push(`  ${index + 1}. ${line}`))
  return lines.join(EOL)
}

export type BridgeCheck = {
  readonly transport: string
  readonly found: boolean
  readonly path?: string
}

export function checkTransportBinaries(bridges: readonly string[]): BridgeCheck[] {
  const transports = [...new Set(bridges.map((line) => line.trim().split(/\s+/)[0] ?? "").filter(Boolean))]
  return transports.map((transport) => {
    const path = findTorTransportBinary(transport)
    return path ? { transport, found: true, path } : { transport, found: false }
  })
}

export function torAvailable(): string | undefined {
  return findTor()
}
