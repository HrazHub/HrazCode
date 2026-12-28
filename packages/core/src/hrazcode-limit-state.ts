// Shared cleanup for local OpenCode / HrazCode limit markers.
//
// opencode.ai's free pool refusals can be cached locally (kv.json, the SQLite
// `kv` table, and the desktop draft store's state table). Rotating the exit IP
// without clearing those markers leaves the resumed request refused from the
// old cached state, which makes auto-rotate look like it fired again for no
// reason. This module removes only limit-related keys; chat history, sessions,
// credentials and unrelated settings are never touched.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"

export const LIMIT_KEY_TOKENS = [
  "ratelimit",
  "upsell",
  "quota",
  "freelimit",
  "usagelimit",
  "lockout",
  "exceeded",
] as const

// Exact keys the desktop draft store uses for free-limit / upsell banners.
export const DRAFT_LIMIT_KEYS = [
  "free-limit",
  "go-upsell",
  "free_usage_limit",
  "usage_limit",
  "quota_exceeded",
] as const

export type LimitCleanupSummary = {
  readonly json_keys: number
  readonly kv_keys: number
  readonly draft_keys: number
  readonly files: number
}

export type LimitStatePaths = {
  readonly json: readonly string[]
  readonly databases: readonly string[]
  readonly drafts: readonly string[]
}

function compactKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "")
}

/** True when a local state key looks like a cached free-limit/upsell marker. */
export function limitKeyMatches(key: string): boolean {
  if (!key) return false
  const compact = compactKey(key)
  if (!compact) return false
  return LIMIT_KEY_TOKENS.some((token) => compact.includes(token))
}

function envDir(name: string): string | undefined {
  const value = process.env[name]
  if (!value || !value.trim()) return undefined
  return resolve(value)
}

function opencodeRootPaths(roots: {
  readonly data?: string
  readonly state?: string
  readonly config?: string
}): { json: string[]; databases: string[]; drafts: string[] } {
  const json: string[] = []
  const databases: string[] = []
  const drafts: string[] = []
  for (const root of [roots.state, roots.data, roots.config]) {
    if (!root) continue
    const dir = join(root, "opencode")
    json.push(join(dir, "kv.json"))
    drafts.push(join(dir, "drafts.sqlite"))
  }
  for (const root of [roots.data, roots.config]) {
    if (!root) continue
    databases.push(join(root, "opencode", "opencode.db"))
  }
  if (roots.config) drafts.push(join(roots.config, "ai.opencode.desktop", "drafts.sqlite"))
  return { json, databases, drafts }
}

function fallbackHomes(): { data: string[]; state: string[]; config: string[] } {
  const data: string[] = []
  const state: string[] = []
  const config: string[] = []
  let home: string | undefined
  try {
    home = homedir() || undefined
  } catch {
    home = undefined
  }
  if (home) {
    data.push(join(home, ".local", "share"))
    state.push(join(home, ".local", "state"))
    config.push(join(home, ".config"))
  }
  // HrazCode desktop/standalone fallback on Windows: <APPDATA>/<app>/xdg.
  const appData = process.env.APPDATA ? resolve(process.env.APPDATA) : home ? join(home, "AppData", "Roaming") : undefined
  if (appData) {
    for (const appID of ["ai.hrazcode.desktop", "ai.hrazcode.desktop.dev", "ai.hrazcode.desktop.beta"]) {
      const root = join(appData, appID, "xdg")
      data.push(join(root, "data"))
      state.push(join(root, "state"))
      config.push(join(root, "config"))
    }
  }
  return { data, state, config }
}

function scanOpencodeDatabases(dataRoots: readonly string[], explicit: readonly string[]): string[] {
  const found: string[] = []
  const add = (file: string) => {
    const resolved = resolve(file)
    if (!found.some((existing) => existing.toLowerCase() === resolved.toLowerCase())) found.push(resolved)
  }
  for (const file of explicit) add(file)
  for (const root of dataRoots) {
    const dir = join(root, "opencode")
    add(join(dir, "opencode.db"))
    try {
      for (const name of readdirSync(dir)) {
        // Covers channel databases such as opencode-dev.db / opencode-beta.db.
        if (/^opencode(?:-[a-z0-9._-]+)?\.db$/i.test(name)) add(join(dir, name))
      }
    } catch {
      /* missing directory is normal */
    }
  }
  return found
}

function dedupe(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const file of paths) {
    const resolved = resolve(file)
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    out.push(resolved)
  }
  return out
}

/**
 * Resolve candidate storage paths at call time (environment overrides win).
 * `HRAZCODE_DESKTOP_XDG_ROOT` mirrors the desktop layout, where drafts.sqlite
 * sits next to the xdg root in the app's userData directory.
 */
export function resolveLimitStatePaths(): LimitStatePaths {
  const desktopRoot = envDir("HRAZCODE_DESKTOP_XDG_ROOT")
  const xdgData = envDir("XDG_DATA_HOME")
  const xdgState = envDir("XDG_STATE_HOME")
  const xdgConfig = envDir("XDG_CONFIG_HOME")
  const testRoot = envDir("OPENCODE_DESKTOP_TEST_ROOT")
  const homes = fallbackHomes()

  const json: string[] = []
  const databases: string[] = []
  const drafts: string[] = []

  const pushOpencode = (roots: { data?: string; state?: string; config?: string }) => {
    const found = opencodeRootPaths(roots)
    json.push(...found.json)
    databases.push(...found.databases)
    drafts.push(...found.drafts)
  }

  if (desktopRoot) {
    pushOpencode({
      data: join(desktopRoot, "data"),
      state: join(desktopRoot, "state"),
      config: join(desktopRoot, "config"),
    })
    drafts.push(join(dirname(desktopRoot), "drafts.sqlite"))
  }
  if (testRoot) drafts.push(join(testRoot, "desktop", "drafts.sqlite"))

  // Explicit XDG roots, else the per-OS fallbacks roots("opencode") uses.
  const dataRoots = xdgData ? [xdgData] : homes.data
  const stateRoots = xdgState ? [xdgState] : homes.state
  const configRoots = xdgConfig ? [xdgConfig] : homes.config
  const maxRoots = Math.max(dataRoots.length, stateRoots.length, configRoots.length)
  for (let index = 0; index < maxRoots; index++) {
    pushOpencode({
      data: dataRoots[index],
      state: stateRoots[index],
      config: configRoots[index],
    })
  }

  // Reference OpenCode desktop / shared locations (drafts store).
  const home = homes.data[0] ? dirname(dirname(homes.data[0])) : undefined
  if (home && !xdgData) {
    drafts.push(join(home, ".local", "share", "opencode", "drafts.sqlite"))
    drafts.push(join(home, ".config", "opencode", "drafts.sqlite"))
  }

  const explicitDbs = [process.env.HRAZCODE_OPENCODE_DB, process.env.OPENCODE_DB]
    .filter((value): value is string => Boolean(value && value.trim()))
    .filter((value) => value.trim() !== ":memory:" && !value.startsWith("file::memory:"))
    .map((value) => (isAbsolute(value) ? value : resolve(value)))

  return {
    json: dedupe(json),
    databases: scanOpencodeDatabases(dataRoots, explicitDbs),
    drafts: dedupe(drafts),
  }
}

function clearKvFile(file: string): number {
  if (!existsSync(file)) return 0
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return 0
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return 0
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return 0
  const map = parsed as Record<string, unknown>
  const keys = Object.keys(map).filter(limitKeyMatches)
  if (keys.length === 0) return 0
  for (const key of keys) delete map[key]
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temp, JSON.stringify(map), { encoding: "utf8", mode: 0o600 })
    renameSync(temp, file)
    return keys.length
  } catch {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
    return 0
  }
}

type SqliteRow = Record<string, unknown>
type SqliteHandle = {
  readonly all: (query: string) => SqliteRow[]
  readonly run: (query: string, ...params: unknown[]) => number
  readonly close: () => void
}

function sqliteChanges(result: unknown): number {
  if (!result || typeof result !== "object") return 0
  const changes = (result as { readonly changes?: unknown }).changes
  if (typeof changes === "number" && Number.isFinite(changes)) return changes
  if (typeof changes === "bigint") return Number(changes)
  return 0
}

async function openSqlite(file: string): Promise<SqliteHandle | undefined> {
  try {
    const sqlite = (await import("node:sqlite")) as {
      readonly DatabaseSync: new (path: string) => {
        exec: (sql: string) => void
        prepare: (sql: string) => {
          all: () => SqliteRow[]
          run: (...params: unknown[]) => unknown
        }
        close: () => void
      }
    }
    const db = new sqlite.DatabaseSync(file)
    try {
      db.exec("PRAGMA busy_timeout=5000")
    } catch {
      /* older builds may not expose exec results; ignore */
    }
    return {
      all: (query) => db.prepare(query).all() as SqliteRow[],
      run: (query, ...params) => sqliteChanges(db.prepare(query).run(...params)),
      close: () => db.close(),
    }
  } catch {
    /* node:sqlite is unavailable under workerd/browser builds */
  }
  try {
    const bun = (await import("bun:sqlite")) as {
      readonly Database: new (path: string) => {
        run: (sql: string, ...params: unknown[]) => unknown
        query: (sql: string) => {
          all: () => SqliteRow[]
          run: (...params: unknown[]) => unknown
        }
        close: () => void
      }
    }
    const db = new bun.Database(file)
    try {
      db.run("PRAGMA busy_timeout=5000")
    } catch {
      /* ignore */
    }
    return {
      all: (query) => db.query(query).all() as SqliteRow[],
      run: (query, ...params) => sqliteChanges(db.query(query).run(...params)),
      close: () => db.close(),
    }
  } catch {
    return undefined
  }
}

async function withSqlite<T>(file: string, fallback: T, work: (db: SqliteHandle) => T): Promise<T> {
  if (!existsSync(file)) return fallback
  const db = await openSqlite(file)
  if (!db) return fallback
  try {
    return work(db)
  } catch {
    return fallback
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}

async function clearKvTable(file: string): Promise<number> {
  return withSqlite(file, 0, (db) => {
    let rows: SqliteRow[]
    try {
      rows = db.all("SELECT key FROM kv")
    } catch {
      return 0
    }
    let deleted = 0
    for (const row of rows) {
      const key = typeof row.key === "string" ? row.key : ""
      if (!limitKeyMatches(key)) continue
      deleted += db.run("DELETE FROM kv WHERE key = ?", key)
    }
    return deleted
  })
}

async function clearDraftsTable(file: string): Promise<number> {
  const placeholders = DRAFT_LIMIT_KEYS.map(() => "?").join(", ")
  return withSqlite(file, 0, (db) =>
    db.run(`DELETE FROM state WHERE key IN (${placeholders})`, ...DRAFT_LIMIT_KEYS),
  )
}

/**
 * Remove cached free-limit markers from JSON kv stores, SQLite `kv` tables and
 * the desktop draft store. Never throws; returns how many rows were cleared.
 */
export async function clearLocalLimitState(): Promise<LimitCleanupSummary> {
  const paths = resolveLimitStatePaths()
  let jsonKeys = 0
  let kvKeys = 0
  let draftKeys = 0
  let files = 0

  for (const file of paths.json) {
    const removed = clearKvFile(file)
    if (removed > 0) {
      jsonKeys += removed
      files += 1
    }
  }
  for (const file of paths.databases) {
    const removed = await clearKvTable(file)
    if (removed > 0) {
      kvKeys += removed
      files += 1
    }
  }
  for (const file of paths.drafts) {
    const removed = await clearDraftsTable(file)
    if (removed > 0) {
      draftKeys += removed
      files += 1
    }
  }
  return { json_keys: jsonKeys, kv_keys: kvKeys, draft_keys: draftKeys, files }
}
