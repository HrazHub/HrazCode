// One small ledger for the most recent shared-pool refusal. The CLI `usage`
// command reads it so the explanation survives after the session timeline is
// gone. Only classification and reset metadata are stored; provider response
// bodies and credentials never are.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { hrazcodeDataDir } from "./hrazcode-egress-state.js"

export type PoolKind = "shared-anonymous" | "account" | "kilo-free"

export interface PoolRefusal {
  readonly at: number
  readonly type: string
  readonly providerID?: string
  readonly modelID?: string
  readonly pool: PoolKind
  readonly status?: number
  readonly retryAfterMs?: number
  readonly resetAt?: number
  readonly egress?: string
  readonly message: string
}

export function poolRefusalPath(root = hrazcodeDataDir()): string {
  return join(root, "usage", "last-refusal.json")
}

export function recordPoolRefusal(
  input: Omit<PoolRefusal, "at"> & { readonly at?: number },
  root = hrazcodeDataDir(),
): void {
  const file = poolRefusalPath(root)
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const value: PoolRefusal = {
    ...input,
    at: input.at ?? Date.now(),
    message: input.message.slice(0, 500),
  }
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(temp, file)
  } catch {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
  }
}

export function readPoolRefusal(root = hrazcodeDataDir()): PoolRefusal | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(poolRefusalPath(root), "utf8"))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const value = parsed as Record<string, unknown>
  const pool = value.pool
  if (pool !== "shared-anonymous" && pool !== "account" && pool !== "kilo-free") return undefined
  if (typeof value.message !== "string" || typeof value.type !== "string") return undefined
  const at = typeof value.at === "number" && Number.isFinite(value.at) ? value.at : 0
  return {
    at,
    type: value.type,
    ...(typeof value.providerID === "string" ? { providerID: value.providerID } : {}),
    ...(typeof value.modelID === "string" ? { modelID: value.modelID } : {}),
    pool,
    ...(typeof value.status === "number" ? { status: value.status } : {}),
    ...(typeof value.retryAfterMs === "number" && Number.isFinite(value.retryAfterMs) && value.retryAfterMs >= 0
      ? { retryAfterMs: value.retryAfterMs }
      : {}),
    ...(typeof value.resetAt === "number" && Number.isFinite(value.resetAt) ? { resetAt: value.resetAt } : {}),
    ...(typeof value.egress === "string" ? { egress: value.egress } : {}),
    message: value.message,
  }
}

export function poolKindLabel(pool: PoolKind): string {
  if (pool === "shared-anonymous") return "shared anonymous pool"
  if (pool === "account") return "account pool"
  return "Kilo Free"
}
