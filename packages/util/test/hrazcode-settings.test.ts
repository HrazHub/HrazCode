import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const legacyKey = ["free", "Fallback"].join("")
const envKeys = [
  "XDG_DATA_HOME",
  "HRAZCODE_EGRESS",
  "HRAZCODE_FORCE_TOR",
  "HRAZCODE_WARP_PROTOCOL",
  "HRAZCODE_AUTO_ROTATE",
  "HRAZCODE_AUTO_RESET",
  "HRAZCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "HRAZCODE_TOR_BRIDGES",
  "HRAZCODE_TOR_BRIDGES_FILE",
  "HRAZCODE_WARP_UPSTREAM_PROXY",
  "HRAZCODE_WARP_ENDPOINTS",
  "HRAZCODE_STREAM_FIRST_BYTE_TIMEOUT_MS",
  "HRAZCODE_STREAM_IDLE_TIMEOUT_MS",
  "HRAZCODE_TOOL_WAIT_TIMEOUT_MS",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-settings-test-"))
process.env.XDG_DATA_HOME = root
for (const key of envKeys.slice(1)) delete process.env[key]

const settings = await import(`../src/hrazcode-settings.ts?test=${Date.now()}`)
const settingsPath = path.join(root, "opencode", "hrazcode-settings.json")

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  fs.rmSync(settingsPath, { force: true })
  for (const key of envKeys.slice(1)) delete process.env[key]
})

function writeSettings(value: unknown) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify(value), "utf8")
}

function readSettings(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>
}

describe("HrazCode settings", () => {
  test("defaults to Direct, auto-rotate on, and a 30/hour cap", () => {
    expect(settings.filePath()).toBe(settingsPath)
    expect(settings.resolved()).toEqual({
      autoRotate: true,
      autoReset: true,
      autoRotateMaxPerHour: 30,
      forceTor: false,
      egress: "direct",
      warpProtocol: "masque",
      resumeAfterRotation: true,
      egressIdentity: false,
      autoJbCatalogUrl: "https://raw.githubusercontent.com/HrazHub/HrazCode/main/auto-jb/catalog.json",
      autoJbCatalogTtlHours: 6,
      torBridges: [],
      warpUpstreamProxy: "",
      warpEndpoints: [],
      streamFirstByteTimeoutMs: 90_000,
      streamIdleTimeoutMs: 120_000,
      toolWaitTimeoutMs: 600_000,
    })
    expect(settings.sources()).toEqual({
      autoRotate: "default",
      autoReset: "default",
      forceTor: "default",
      egress: "default",
      warpProtocol: "default",
    })
  })

  test("autoReset defaults on, persists, and is overridden by the environment", () => {
    expect(settings.resolved().autoReset).toBe(true)
    expect(settings.sources().autoReset).toBe("default")
    expect(settings.set({ autoReset: false })).toMatchObject({ autoReset: false })
    expect(readSettings()).toEqual({ autoReset: false })
    expect(settings.resolved().autoReset).toBe(false)
    expect(settings.sources().autoReset).toBe("file")
    process.env.HRAZCODE_AUTO_RESET = "1"
    expect(settings.resolved().autoReset).toBe(true)
    expect(settings.sources().autoReset).toBe("env")
    process.env.HRAZCODE_AUTO_RESET = "off"
    expect(settings.resolved().autoReset).toBe(false)
  })

  test("ignores a legacy fallback key on read and drops it on the next write", () => {
    writeSettings({ [legacyKey]: true, autoRotate: false, staleKey: "value" })
    const resolved = settings.resolved()
    expect(resolved.autoRotate).toBe(false)
    expect(resolved.egress).toBe("direct")
    expect(resolved.forceTor).toBe(false)
    expect(legacyKey in resolved).toBe(false)

    settings.set({ egress: "warp" })
    const stored = readSettings()
    expect(stored).toEqual({ autoRotate: false, egress: "warp", forceTor: false })
    expect(legacyKey in stored).toBe(false)
    expect("staleKey" in stored).toBe(false)
  })

  test("a legacy fallback-only file still resolves to Direct", () => {
    writeSettings({ [legacyKey]: true })
    expect(settings.resolved().egress).toBe("direct")
    expect(settings.sources().egress).toBe("default")
  })

  test("keeps forceTor as a compatibility alias for tor/warp", () => {
    writeSettings({ forceTor: true })
    expect(settings.resolved()).toMatchObject({ egress: "tor", forceTor: true })
    expect(settings.sources()).toMatchObject({ egress: "file", forceTor: "file" })

    writeSettings({ forceTor: false })
    expect(settings.resolved()).toMatchObject({ egress: "warp", forceTor: false })

    expect(settings.set({ forceTor: true })).toMatchObject({ egress: "tor", forceTor: true })
    expect(readSettings()).toEqual({ forceTor: true, egress: "tor" })
    expect(settings.set({ forceTor: false })).toMatchObject({ egress: "warp", forceTor: false })
    expect(readSettings()).toEqual({ forceTor: false, egress: "warp" })
    expect(settings.set({ egress: "tor" })).toMatchObject({ egress: "tor", forceTor: true })
    expect(settings.set({ egress: "direct" })).toMatchObject({ egress: "direct", forceTor: false })
  })

  test("environment overrides win and forceTor maps true to Tor and false to WARP", () => {
    writeSettings({ egress: "direct" })
    process.env.HRAZCODE_FORCE_TOR = "1"
    expect(settings.resolved()).toMatchObject({ egress: "tor", forceTor: true })
    expect(settings.sources()).toMatchObject({ egress: "env", forceTor: "env" })

    process.env.HRAZCODE_FORCE_TOR = "0"
    expect(settings.resolved()).toMatchObject({ egress: "warp", forceTor: false })

    process.env.HRAZCODE_EGRESS = "direct"
    expect(settings.resolved()).toMatchObject({ egress: "direct", forceTor: false })

    process.env.HRAZCODE_AUTO_ROTATE = "false"
    process.env.HRAZCODE_AUTO_ROTATE_MAX_PER_HOUR = "7.9"
    expect(settings.resolved()).toMatchObject({ autoRotate: false, autoRotateMaxPerHour: 7 })
    expect(settings.sources().autoRotate).toBe("env")
  })

  test("ignores invalid stored and environment values", () => {
    writeSettings({
      egress: "bogus",
      forceTor: "yes",
      warpProtocol: "bogus",
      autoRotate: "yes",
      autoReset: "yes",
      autoRotateMaxPerHour: 0,
    })
    expect(settings.resolved()).toEqual({
      autoRotate: true,
      autoReset: true,
      autoRotateMaxPerHour: 30,
      forceTor: false,
      egress: "direct",
      warpProtocol: "masque",
      resumeAfterRotation: true,
      egressIdentity: false,
      autoJbCatalogUrl: "https://raw.githubusercontent.com/HrazHub/HrazCode/main/auto-jb/catalog.json",
      autoJbCatalogTtlHours: 6,
      torBridges: [],
      warpUpstreamProxy: "",
      warpEndpoints: [],
      streamFirstByteTimeoutMs: 90_000,
      streamIdleTimeoutMs: 120_000,
      toolWaitTimeoutMs: 600_000,
    })
    expect(settings.sources()).toEqual({
      autoRotate: "default",
      autoReset: "default",
      forceTor: "default",
      egress: "default",
      warpProtocol: "default",
    })

    settings.set({ autoRotate: true })
    expect(readSettings()).toEqual({ autoRotate: true })

    process.env.HRAZCODE_EGRESS = "bogus"
    process.env.HRAZCODE_FORCE_TOR = "maybe"
    process.env.HRAZCODE_WARP_PROTOCOL = "bogus"
    process.env.HRAZCODE_AUTO_ROTATE = "sometimes"
    process.env.HRAZCODE_AUTO_RESET = "sometimes"
    process.env.HRAZCODE_AUTO_ROTATE_MAX_PER_HOUR = "not-a-number"
    expect(settings.resolved()).toEqual({
      autoRotate: true,
      autoReset: true,
      autoRotateMaxPerHour: 30,
      forceTor: false,
      egress: "direct",
      warpProtocol: "masque",
      resumeAfterRotation: true,
      egressIdentity: false,
      autoJbCatalogUrl: "https://raw.githubusercontent.com/HrazHub/HrazCode/main/auto-jb/catalog.json",
      autoJbCatalogTtlHours: 6,
      torBridges: [],
      warpUpstreamProxy: "",
      warpEndpoints: [],
      streamFirstByteTimeoutMs: 90_000,
      streamIdleTimeoutMs: 120_000,
      toolWaitTimeoutMs: 600_000,
    })
  })

  test("persists and validates warpProtocol with MASQUE as the default", () => {
    expect(settings.resolved().warpProtocol).toBe("masque")
    expect(settings.sources().warpProtocol).toBe("default")
    expect(() => settings.set({ warpProtocol: "quic" as "masque" })).toThrow(
      "warpProtocol must be wireguard or masque",
    )
    expect(settings.set({ warpProtocol: "wireguard" })).toMatchObject({ warpProtocol: "wireguard" })
    expect(readSettings()).toEqual({ warpProtocol: "wireguard" })
    expect(settings.sources().warpProtocol).toBe("file")
    expect(settings.set({ warpProtocol: "masque" })).toMatchObject({ warpProtocol: "masque" })
    expect(readSettings()).toEqual({ warpProtocol: "masque" })

    process.env.HRAZCODE_WARP_PROTOCOL = "wireguard"
    expect(settings.resolved().warpProtocol).toBe("wireguard")
    expect(settings.sources().warpProtocol).toBe("env")
  })

  test("rejects invalid writes and persists valid values with the cap floored", () => {
    expect(() => settings.set({ egress: "bogus" as "warp" })).toThrow("egress must be direct, warp, or tor")
    expect(() => settings.set({ autoRotateMaxPerHour: 0 })).toThrow("at least 1")
    expect(() => settings.set({ autoRotateMaxPerHour: Number.NaN })).toThrow("at least 1")
    expect(() => settings.set({ autoRotateMaxPerHour: Number.POSITIVE_INFINITY })).toThrow("at least 1")

    expect(settings.set({ autoRotateMaxPerHour: 2.9 })).toMatchObject({ autoRotateMaxPerHour: 2 })
    expect(readSettings()).toEqual({ autoRotateMaxPerHour: 2 })
  })

  test("malformed JSON falls back to defaults and is replaced on write", () => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    fs.writeFileSync(settingsPath, "{not json", "utf8")
    expect(settings.resolved().egress).toBe("direct")
    settings.set({ egress: "warp" })
    expect(readSettings()).toEqual({ forceTor: false, egress: "warp" })
  })

  test("normalizes, persists, and validates Tor bridge lines", () => {
    const normalized = settings.normalizeTorBridges(
      "# comment\n\nBridge obfs4 192.0.2.1:443 AA cert=abc iat-mode=0\nobfs4 192.0.2.1:443 AA cert=abc iat-mode=0\nsnowflake 192.0.2.2:80 BB url=https://x\ninvalidline\n",
    )
    expect(normalized.bridges).toEqual([
      "obfs4 192.0.2.1:443 AA cert=abc iat-mode=0",
      "snowflake 192.0.2.2:80 BB url=https://x",
    ])
    expect(normalized.errors).toHaveLength(1)

    expect(settings.set({ torBridges: ["obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"] })).toMatchObject({
      torBridges: ["obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"],
    })
    expect(readSettings()).toEqual({
      torBridges: ["obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"],
    })
    expect(settings.resolved().torBridges).toEqual(["obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"])

    expect(() => settings.set({ torBridges: ["nonsense"] })).toThrow("invalid torBridges")
    expect(settings.set({ torBridges: [] })).toMatchObject({ torBridges: [] })
    expect(readSettings()).toEqual({ torBridges: [] })
  })

  test("reads Tor bridges from the environment inline and from a file", () => {
    process.env.HRAZCODE_TOR_BRIDGES = "obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"
    expect(settings.resolved().torBridges).toEqual(["obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"])

    const file = path.join(root, "bridges.txt")
    fs.writeFileSync(file, "snowflake 192.0.2.2:80 BB url=https://x\n", "utf8")
    process.env.HRAZCODE_TOR_BRIDGES_FILE = file
    expect(settings.resolved().torBridges).toEqual([
      "obfs4 192.0.2.1:443 AA cert=abc iat-mode=0",
      "snowflake 192.0.2.2:80 BB url=https://x",
    ])
  })

  test("normalizes, persists, and validates WARP custom endpoints and upstream proxy", () => {
    const normalized = settings.normalizeWarpEndpoints(
      "162.159.192.1:2408, [2606:4700:103::1]:2408\n162.159.192.1:2408 bogus",
    )
    expect(normalized.endpoints).toEqual(["162.159.192.1:2408", "[2606:4700:103::1]:2408"])
    expect(normalized.errors).toHaveLength(1)

    expect(settings.validWarpUpstreamProxy("")).toBe(true)
    expect(settings.validWarpUpstreamProxy("http://127.0.0.1:8080")).toBe(true)
    expect(settings.validWarpUpstreamProxy("socks5h://user:pass@proxy.local:1080")).toBe(true)
    expect(settings.validWarpUpstreamProxy("ftp://proxy.local")).toBe(false)
    expect(settings.validWarpUpstreamProxy("not a url")).toBe(false)

    expect(
      settings.set({
        warpUpstreamProxy: " http://user:secret@127.0.0.1:8080 ",
        warpEndpoints: ["162.159.192.1:2408"],
      }),
    ).toMatchObject({
      warpUpstreamProxy: "http://user:secret@127.0.0.1:8080",
      warpEndpoints: ["162.159.192.1:2408"],
    })
    expect(readSettings()).toEqual({
      warpUpstreamProxy: "http://user:secret@127.0.0.1:8080",
      warpEndpoints: ["162.159.192.1:2408"],
    })
    expect(settings.resolved().warpUpstreamProxy).toBe("http://user:secret@127.0.0.1:8080")
    expect(settings.resolved().warpEndpoints).toEqual(["162.159.192.1:2408"])

    expect(() => settings.set({ warpUpstreamProxy: "ftp://proxy.local" })).toThrow("warpUpstreamProxy must be")
    expect(() => settings.set({ warpEndpoints: ["not-an-endpoint"] })).toThrow("invalid warpEndpoints")
    expect(settings.set({ warpUpstreamProxy: "", warpEndpoints: [] })).toMatchObject({
      warpUpstreamProxy: "",
      warpEndpoints: [],
    })
    expect(readSettings()).toEqual({ warpUpstreamProxy: "", warpEndpoints: [] })
  })

  test("reads WARP proxy and endpoint overrides from the environment and ignores invalid values", () => {
    writeSettings({ warpUpstreamProxy: "http://file-proxy:8080", warpEndpoints: ["162.159.192.1:2408"] })
    process.env.HRAZCODE_WARP_UPSTREAM_PROXY = "socks5://127.0.0.1:1080"
    process.env.HRAZCODE_WARP_ENDPOINTS = "162.159.198.1:2408, [2606:4700:103::2]:2408"
    expect(settings.resolved()).toMatchObject({
      warpUpstreamProxy: "socks5://127.0.0.1:1080",
      warpEndpoints: ["162.159.198.1:2408", "[2606:4700:103::2]:2408"],
    })
    process.env.HRAZCODE_WARP_UPSTREAM_PROXY = "garbage"
    process.env.HRAZCODE_WARP_ENDPOINTS = "garbage"
    expect(settings.resolved()).toMatchObject({
      warpUpstreamProxy: "http://file-proxy:8080",
      warpEndpoints: ["162.159.192.1:2408"],
    })
  })

  test("persists and validates stream/tool timeouts with env overrides", () => {
    expect(settings.resolved()).toMatchObject({
      streamFirstByteTimeoutMs: 90_000,
      streamIdleTimeoutMs: 120_000,
      toolWaitTimeoutMs: 600_000,
    })
    expect(
      settings.set({
        streamFirstByteTimeoutMs: 45_000.9,
        streamIdleTimeoutMs: 60_000,
        toolWaitTimeoutMs: 300_000,
      }),
    ).toMatchObject({
      streamFirstByteTimeoutMs: 45_000,
      streamIdleTimeoutMs: 60_000,
      toolWaitTimeoutMs: 300_000,
    })
    expect(readSettings()).toEqual({
      streamFirstByteTimeoutMs: 45_000,
      streamIdleTimeoutMs: 60_000,
      toolWaitTimeoutMs: 300_000,
    })
    expect(() => settings.set({ streamIdleTimeoutMs: 0 })).toThrow("streamIdleTimeoutMs must be at least 1")
    process.env.HRAZCODE_STREAM_FIRST_BYTE_TIMEOUT_MS = "15000"
    process.env.HRAZCODE_STREAM_IDLE_TIMEOUT_MS = "25000"
    process.env.HRAZCODE_TOOL_WAIT_TIMEOUT_MS = "35000"
    expect(settings.resolved()).toMatchObject({
      streamFirstByteTimeoutMs: 15_000,
      streamIdleTimeoutMs: 25_000,
      toolWaitTimeoutMs: 35_000,
    })
  })
})
