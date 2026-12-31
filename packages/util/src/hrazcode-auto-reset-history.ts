// Persisted auto-reset activity history.
//
// Each completed auto-reset wave records which sessions hit the limit, what
// happened to the egress rotation and probe, whether "continue" was safe to
// send, and which sessions were prompted (or failed to accept the prompt).
// The Network settings page, CLI, and diagnostic report read this file so
// users can see why a wave prompted or stayed quiet without digging through
// the raw diagnostics log. Entries live under
// `<data>/auto-reset/history.json`; writes are atomic (temp + rename).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { hrazcodeDataDir } from "./hrazcode-egress-state.js"

export const MAX_AUTO_RESET_ACTIVITY = 100
const MAX_LIST_ITEMS = 64
const MAX_TEXT = 2048

export type AutoResetEgressSummary = {
  readonly status: string
  readonly ipBefore: string | null
  readonly ipAfter: string | null
  readonly step?: string
  readonly error?: string
}

export type AutoResetActivityEntry = {
  readonly at: number
  readonly triggers: readonly string[]
  readonly rotate: string
  readonly egress?: AutoResetEgressSummary
  readonly probe?: string
  readonly rounds: number
  readonly prompt: boolean
  readonly reason: string
  readonly participants: readonly string[]
  readonly failed?: readonly string[]
}

type Store = {
  entries: AutoResetActivityEntry[]
}

export function autoResetHistoryPath(): string {
  return join(hrazcodeDataDir(), "auto-reset", "history.json")
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, MAX_TEXT)
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    const id = cleanText(item)
    if (!id || seen.has(id)) continue
    seen.add(id)
    if (seen.size >= MAX_LIST_ITEMS) break
  }
  return [...seen]
}

function sanitizeEgress(value: unknown): AutoResetEgressSummary | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  const status = cleanText(item.status)
  if (!status) return undefined
  const step = cleanText(item.step)
  const error = cleanText(item.error)
  return {
    status,
    ipBefore: cleanText(item.ipBefore) ?? null,
    ipAfter: cleanText(item.ipAfter) ?? null,
    ...(step ? { step } : {}),
    ...(error ? { error } : {}),
  }
}

function sanitizeEntry(value: unknown): AutoResetActivityEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if (typeof item.at !== "number" || !Number.isFinite(item.at)) return undefined
  const reason = cleanText(item.reason)
  if (!reason) return undefined
  const probe = cleanText(item.probe)
  const egress = sanitizeEgress(item.egress)
  const failed = cleanList(item.failed)
  const rounds =
    typeof item.rounds === "number" && Number.isFinite(item.rounds) ? Math.max(0, Math.floor(item.rounds)) : 0
  return {
    at: Math.floor(item.at),
    triggers: cleanList(item.triggers),
    rotate: cleanText(item.rotate) ?? "none",
    ...(egress ? { egress } : {}),
    ...(probe ? { probe } : {}),
    rounds,
    prompt: item.prompt === true,
    reason,
    participants: cleanList(item.participants),
    ...(failed.length > 0 ? { failed } : {}),
  }
}

function readStore(): Store {
  try {
    const raw = JSON.parse(readFileSync(autoResetHistoryPath(), "utf8")) as { entries?: unknown }
    const entries = Array.isArray(raw?.entries)
      ? raw.entries.map(sanitizeEntry).filter((item): item is AutoResetActivityEntry => item !== undefined)
      : []
    return { entries: entries.slice(0, MAX_AUTO_RESET_ACTIVITY) }
  } catch {
    return { entries: [] }
  }
}

function writeStore(store: Store): void {
  const file = autoResetHistoryPath()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(temp, JSON.stringify(store, null, 2), "utf8")
  renameSync(temp, file)
}

/** Recent auto-reset waves, newest first. */
export function autoResetActivity(limit = 50): AutoResetActivityEntry[] {
  const cap = Math.max(
    1,
    Math.min(MAX_AUTO_RESET_ACTIVITY, Number.isFinite(limit) ? Math.floor(limit) : 50),
  )
  return readStore().entries.slice(0, cap)
}

/** Prepend one completed wave to the bounded activity history. */
export function recordAutoResetActivity(
  entry: AutoResetActivityEntry,
  now = Date.now(),
): AutoResetActivityEntry[] {
  const sanitized = sanitizeEntry({ ...entry, at: Number.isFinite(entry.at) ? entry.at : now })
  const store = readStore()
  if (!sanitized) return store.entries
  store.entries = [sanitized, ...store.entries].slice(0, MAX_AUTO_RESET_ACTIVITY)
  writeStore(store)
  return store.entries
}

export function clearAutoResetActivity(): void {
  try {
    writeStore({ entries: [] })
  } catch {
    /* ignore */
  }
}
