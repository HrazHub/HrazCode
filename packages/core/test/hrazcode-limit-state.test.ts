import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { clearLocalLimitState, DRAFT_LIMIT_KEYS, limitKeyMatches, resolveLimitStatePaths } from "@opencode/core/hrazcode-limit-state"

const envKeys = [
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "HRAZCODE_DESKTOP_XDG_ROOT",
  "OPENCODE_DESKTOP_TEST_ROOT",
  "HRAZCODE_OPENCODE_DB",
  "OPENCODE_DB",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>

let root = ""
let xdgData = ""
let xdgState = ""
let xdgConfig = ""
let desktopRoot = ""

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-limit-state-test-"))
  xdgData = path.join(root, "data")
  xdgState = path.join(root, "state")
  xdgConfig = path.join(root, "config")
  desktopRoot = path.join(root, "userData", "xdg")
  process.env.XDG_DATA_HOME = xdgData
  process.env.XDG_STATE_HOME = xdgState
  process.env.XDG_CONFIG_HOME = xdgConfig
  process.env.HRAZCODE_DESKTOP_XDG_ROOT = desktopRoot
  process.env.OPENCODE_DESKTOP_TEST_ROOT = path.join(root, "desktop-test")
  delete process.env.HRAZCODE_OPENCODE_DB
  delete process.env.OPENCODE_DB
})

afterEach(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  if (root) fs.rmSync(root, { recursive: true, force: true })
})

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value), "utf8")
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function createDatabase(file: string, sql: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new Database(file)
  db.exec(sql)
  db.close()
}

function readRows<T = Record<string, unknown>>(file: string, query: string): T[] {
  const db = new Database(file, { readonly: true })
  try {
    return db.query(query).all() as T[]
  } finally {
    db.close()
  }
}

describe("limitKeyMatches", () => {
  test.each([
    "free-limit",
    "rate_limit_until",
    "GoUpsellBanner",
    "quota_exceeded",
    "free_usage_limit",
    "usageLimit",
    "lockout_until",
    "limitExceeded",
    "provider:FreeUsageLimitError",
    "RATE-LIMIT:203.0.113.5",
  ])("matches %s", (key) => {
    expect(limitKeyMatches(key)).toBe(true)
  })

  test.each(["", "theme", "session:v2:ses_123", "model-usage", "sidebar-open", "free-tier"])(
    "does not match %s",
    (key) => {
      expect(limitKeyMatches(key)).toBe(false)
    },
  )
})

describe("clearLocalLimitState", () => {
  test("cleans limit keys from every kv.json store and preserves unrelated state", async () => {
    const files = [
      path.join(xdgState, "opencode", "kv.json"),
      path.join(xdgData, "opencode", "kv.json"),
      path.join(xdgConfig, "opencode", "kv.json"),
    ]
    writeJson(files[0]!, {
      "session-history": { keep: true },
      "free-limit": { until: 1 },
      "rate_limit:203.0.113.9": 123,
    })
    // Missing file is a no-op.
    writeJson(files[2]!, {
      theme: "dark",
      "go-upsell-until": 99,
      quota: "left",
      nested: { free_limit: "should stay nested" },
    })

    const summary = await clearLocalLimitState()
    expect(summary.json_keys).toBe(4)
    expect(summary.kv_keys).toBe(0)
    expect(summary.draft_keys).toBe(0)

    expect(readJson(files[0]!)).toEqual({ "session-history": { keep: true } })
    expect(readJson(files[2]!)).toEqual({
      theme: "dark",
      nested: { free_limit: "should stay nested" },
    })
    expect(fs.existsSync(files[1]!)).toBe(false)
    expect(fs.readdirSync(path.dirname(files[0]!)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("does not throw or rewrite a corrupt kv.json", async () => {
    const file = path.join(xdgState, "opencode", "kv.json")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "{ not json", "utf8")

    const summary = await clearLocalLimitState()
    expect(summary).toEqual({ json_keys: 0, kv_keys: 0, draft_keys: 0, files: 0 })
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json")
  })

  test("cleans the kv table in opencode.db and channel databases without touching sessions", async () => {
    const main = path.join(xdgData, "opencode", "opencode.db")
    const channel = path.join(xdgData, "opencode", "opencode-dev.db")
    createDatabase(
      main,
      `CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
       CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT);
       INSERT INTO kv VALUES ('free-limit:203.0.113.5', '1');
       INSERT INTO kv VALUES ('rate-limit-until', '2');
       INSERT INTO kv VALUES ('theme', 'dark');
       INSERT INTO session_v2 VALUES ('ses_keep', 'Keep me');`,
    )
    createDatabase(
      channel,
      `CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
       INSERT INTO kv VALUES ('quota_exceeded', '1');
       INSERT INTO kv VALUES ('sidebar', 'open');`,
    )

    const summary = await clearLocalLimitState()
    expect(summary.kv_keys).toBe(3)
    expect(summary.json_keys).toBe(0)
    expect(readRows<{ key: string }>(main, "SELECT key FROM kv ORDER BY key")).toEqual([{ key: "theme" }])
    expect(readRows<{ id: string; title: string }>(main, "SELECT id, title FROM session_v2")).toEqual([
      { id: "ses_keep", title: "Keep me" },
    ])
    expect(readRows<{ key: string }>(channel, "SELECT key FROM kv ORDER BY key")).toEqual([{ key: "sidebar" }])
  })

  test("ignores databases without a kv table and explicit OPENCODE_DB paths are included", async () => {
    const explicit = path.join(root, "explicit", "custom.db")
    createDatabase(explicit, `CREATE TABLE kv (key TEXT PRIMARY KEY); INSERT INTO kv VALUES ('upsell-key');`)
    const bare = path.join(xdgData, "opencode", "opencode-beta.db")
    createDatabase(bare, `CREATE TABLE session_v2 (id TEXT PRIMARY KEY);`)
    process.env.OPENCODE_DB = explicit

    expect(resolveLimitStatePaths().databases).toContain(path.resolve(explicit))
    const summary = await clearLocalLimitState()
    expect(summary.kv_keys).toBe(1)
    expect(readRows(explicit, "SELECT key FROM kv")).toEqual([])
  })

  test("cleans exact desktop draft limit keys and preserves unrelated drafts", async () => {
    const drafts = path.join(root, "userData", "drafts.sqlite")
    createDatabase(
      drafts,
      `CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
       INSERT INTO state (key, value) VALUES
         (${DRAFT_LIMIT_KEYS.map((key) => `'${key}', '{}'`).join("), (")}),
         ('draft:ses_keep', '{"text":"keep"}'),
         ('free-limit-not-exact', 'keep');`,
    )

    const summary = await clearLocalLimitState()
    expect(summary.draft_keys).toBe(DRAFT_LIMIT_KEYS.length)
    expect(summary.files).toBe(1)
    expect(readRows<{ key: string }>(drafts, "SELECT key FROM state ORDER BY key")).toEqual([
      { key: "draft:ses_keep" },
      { key: "free-limit-not-exact" },
    ])
  })

  test("missing files and empty directories return zero counts", async () => {
    const summary = await clearLocalLimitState()
    expect(summary).toEqual({ json_keys: 0, kv_keys: 0, draft_keys: 0, files: 0 })
  })
})
