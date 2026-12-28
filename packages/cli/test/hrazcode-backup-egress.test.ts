import { afterAll, afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { dependencyNoticeText, writeDependencyNotice } from "../src/commands/handlers/egress/shared"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-cli-backup-test-"))
const cliEntry = path.join(import.meta.dir, "../src/index.ts")
const originalFetch = globalThis.fetch

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
})

afterAll(() => {
  globalThis.fetch = originalFetch
  fs.rmSync(root, { recursive: true, force: true })
})

function cleanEnv(overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = { ...isolatedEnv(root), ...overrides }
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key]
  return env as Record<string, string>
}

async function runCli(args: string[], env?: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "run", cliEntry, ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: env ?? cleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

type StubState = {
  requests: Array<{ path: string; body: unknown }>
  exportStatus: number
  exportBody: Record<string, unknown>
  restoreStatus: number
  restoreBody: Record<string, unknown>
  bridges: string[]
  bridgeTestStatus: number
  bridgeTestBody: Record<string, unknown>
}

async function stubServer(initial: Partial<StubState> = {}) {
  const state: StubState = {
    requests: [],
    exportStatus: 200,
    exportBody: {},
    restoreStatus: 200,
    restoreBody: {},
    bridges: [],
    bridgeTestStatus: 200,
    bridgeTestBody: {},
    ...initial,
  }
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") {
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/opencode" } })
      }
      if (url.pathname === "/_hrazcode/egress/client") return Response.json({ ok: false }, { status: 404 })
      if (url.pathname === "/_hrazcode/settings") {
        if (request.method === "GET") return Response.json({ ok: true, settings: { torBridges: state.bridges } })
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
        state.requests.push({ path: url.pathname, body })
        if (Array.isArray(body.torBridges)) {
          state.bridges = body.torBridges.filter((item): item is string => typeof item === "string")
        }
        return Response.json({ ok: true, settings: { torBridges: state.bridges } })
      }
      if (url.pathname === "/_hrazcode/egress/bridges/test") {
        const parsed: unknown = await request.json().catch(() => undefined)
        state.requests.push({ path: url.pathname, body: parsed ?? {} })
        return Response.json(state.bridgeTestBody, { status: state.bridgeTestStatus })
      }
      if (url.pathname === "/_hrazcode/backup/export" || url.pathname === "/_hrazcode/backup/restore") {
        const body: unknown = await request.json().catch(() => undefined)
        state.requests.push({ path: url.pathname, body })
        const exportRoute = url.pathname.endsWith("/export")
        return Response.json(exportRoute ? state.exportBody : state.restoreBody, {
          status: exportRoute ? state.exportStatus : state.restoreStatus,
        })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return { state, url: server.url.toString(), stop: () => server.stop(true) }
}

describe("CLI missing-dependency notices", () => {
  test("builds notices for tunnel dependency failures and ignores other errors", () => {
    const warp = dependencyNoticeText({ mode: "warp", step: "dependency", error: "wireproxy was not found" })
    expect(warp).toContain("Network dependency: Cloudflare WARP needs wireproxy and wgcf.")
    expect(warp).toContain("hrazcode egress setup")
    expect(warp).toContain("hrazcode egress mode direct")

    const masque = dependencyNoticeText({ mode: "warp", protocol: "masque", step: "dependency", error: "usque was not found" })
    expect(masque).toContain("Network dependency: Cloudflare WARP needs usque.")
    expect(masque).toContain("hrazcode egress setup")

    const tor = dependencyNoticeText({ mode: "tor", error: "Tor binary was not found (bundled, managed, or PATH)" })
    expect(tor).toContain("Network dependency: Tor needs Tor.")
    expect(tor).toContain("install it")

    expect(dependencyNoticeText({ mode: "warp", step: "trace", error: "warp=off" })).toBeUndefined()
    expect(dependencyNoticeText({ mode: "direct", error: "whatever" })).toBeUndefined()
  })

  test("writeDependencyNotice prints only dependency failures to stderr", () => {
    const writes: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      expect(writeDependencyNotice({ mode: "warp", step: "trace", error: "warp=off" })).toBe(false)
      expect(writes).toEqual([])
      expect(writeDependencyNotice({ mode: "tor", step: "dependency", error: "missing tor" })).toBe(true)
      expect(writes.join("")).toContain("Network dependency: Tor needs Tor.")
      expect(writes.join("")).toContain("\n")
    } finally {
      process.stderr.write = original
    }
  })
})

describe("CLI backup commands", () => {
  test("export writes the returned backup file and accepts the passphrase from a flag or environment", async () => {
    const stub = await stubServer()
    const content = JSON.stringify({ format: "hrazcode-backup", data: "ciphertext" })
    stub.state.exportBody = {
      ok: true,
      filename: "hrazcode-backup-2026-01-02.lcbak",
      content,
      bytes: content.length,
      created: "2026-01-02T03:04:05.000Z",
      settings: { egress: "warp", keys: 4 },
      autoJb: { enabled: true, presets: 2, localFiles: 1 },
    }
    try {
      const outFile = path.join(root, "flag.lcbak")
      const pass = "correct horse battery"
      const result = await runCli([
        "--server",
        stub.url,
        "backup",
        "export",
        outFile,
        "--passphrase",
        pass,
      ])
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toBe("")
      expect(result.stdout).toContain("HrazCode backup exported")
      expect(result.stdout).toContain(`file        ${outFile}`)
      expect(result.stdout).toContain("settings    egress=warp keys=4")
      expect(result.stdout).toContain("auto jb     enabled=yes sets=2 local=1")
      expect(fs.readFileSync(outFile, "utf8")).toBe(content)
      expect(stub.state.requests).toEqual([{ path: "/_hrazcode/backup/export", body: { passphrase: pass } }])

      const envFile = path.join(root, "env.lcbak")
      const envResult = await runCli(["--server", stub.url, "backup", "export", envFile], cleanEnv({ HRAZCODE_BACKUP_PASSPHRASE: "env passphrase" }))
      expect(envResult.exitCode).toBe(0)
      expect(envResult.stderr).toBe("")
      expect(fs.readFileSync(envFile, "utf8")).toBe(content)
      expect(stub.state.requests[1]).toEqual({ path: "/_hrazcode/backup/export", body: { passphrase: "env passphrase" } })
    } finally {
      await stub.stop()
    }
  })

  test("export reports a missing passphrase and server-side export errors", async () => {
    const stub = await stubServer({ exportStatus: 400, exportBody: { ok: false, error: "Passphrase must be at least 8 characters" } })
    try {
      const noPass = await runCli(["--server", stub.url, "backup", "export", path.join(root, "x.lcbak")], cleanEnv({ HRAZCODE_BACKUP_PASSPHRASE: undefined }))
      expect(noPass.exitCode).toBe(1)
      expect(noPass.stderr).toContain("A backup passphrase is required. Pass --passphrase or set HRAZCODE_BACKUP_PASSPHRASE.")
      expect(stub.state.requests).toHaveLength(0)

      const rejected = await runCli(["--server", stub.url, "backup", "export", path.join(root, "y.lcbak"), "--passphrase", "short"])
      expect(rejected.exitCode).toBe(1)
      expect(rejected.stderr).toContain("Passphrase must be at least 8 characters")
      expect(fs.existsSync(path.join(root, "y.lcbak"))).toBe(false)
    } finally {
      await stub.stop()
    }
  })

  test("restore reports restored settings, egress status, and missing-dependency notices", async () => {
    const stub = await stubServer({
      restoreBody: {
        ok: true,
        restored: {
          settings: { egress: "direct", keys: 2 },
          autoJb: { enabled: true, presets: 1, localFiles: 2 },
          kept: ["hrazcode-settings.json.before-restore-1", "hrazcode-abliterated.json.before-restore-1"],
        },
        egress: { ok: true, state: { mode: "direct", phase: "off" } },
      },
    })
    try {
      const file = path.join(root, "backup.lcbak")
      fs.writeFileSync(file, "encrypted backup body", "utf8")
      const result = await runCli([
        "--server",
        stub.url,
        "backup",
        "restore",
        file,
        "--passphrase",
        "correct horse battery",
      ])
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toBe("")
      expect(result.stdout).toContain("HrazCode backup restored")
      expect(result.stdout).toContain("settings    egress=direct keys=2")
      expect(result.stdout).toContain("auto jb     enabled=yes sets=1 local=2")
      expect(result.stdout).toContain(
        "kept        hrazcode-settings.json.before-restore-1, hrazcode-abliterated.json.before-restore-1",
      )
      expect(result.stdout).toContain("egress      direct")
      expect(stub.state.requests[0]).toEqual({
        path: "/_hrazcode/backup/restore",
        body: { passphrase: "correct horse battery", content: "encrypted backup body" },
      })

      stub.state.restoreBody = {
        ok: true,
        restored: {
          settings: { egress: "warp", keys: 4 },
          autoJb: { enabled: false, presets: 0, localFiles: 0 },
        },
        egress: { ok: false, error: "Missing WARP dependency: wireproxy=missing wgcf=missing" },
      }
      const failedEgress = await runCli([
        "--server",
        stub.url,
        "backup",
        "restore",
        file,
        "--passphrase",
        "correct horse battery",
      ])
      expect(failedEgress.exitCode).toBe(1)
      expect(failedEgress.stderr).toBe("")
      expect(failedEgress.stdout).toContain("egress      not applied: Missing WARP dependency")
      expect(failedEgress.stdout).toContain("Network dependency: Cloudflare WARP needs wireproxy and wgcf.")
      expect(failedEgress.stdout).toContain("hrazcode egress mode direct")

      stub.state.restoreBody = { ok: false, error: "Wrong passphrase, or the backup file is damaged" }
      stub.state.restoreStatus = 400
      const wrongPass = await runCli([
        "--server",
        stub.url,
        "backup",
        "restore",
        file,
        "--passphrase",
        "wrong passphrase",
      ])
      expect(wrongPass.exitCode).toBe(1)
      expect(wrongPass.stderr).toContain("Wrong passphrase, or the backup file is damaged")

      const missing = await runCli([
        "--server",
        stub.url,
        "backup",
        "restore",
        path.join(root, "absent.lcbak"),
        "--passphrase",
        "correct horse battery",
      ])
      expect(missing.exitCode).toBe(1)
      expect(missing.stderr).toContain("Could not read backup file")
    } finally {
      await stub.stop()
    }
  })

  test("egress status reports local settings and dependencies without a server", async () => {
    const result = await runCli(["egress", "status", "--json"])
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    const body = JSON.parse(result.stdout) as {
      ok: boolean
      server: null
      state: null
      settings: { mode: string; source: string; protocol: string; protocolSource: string; path: string }
      dependencies: Array<{ id: string }>
    }
    expect(body.ok).toBe(true)
    expect(body.server).toBeNull()
    expect(body.state).toBeNull()
    expect(body.settings.mode).toBe("direct")
    expect(body.settings.source).toBe("default")
    expect(body.settings.protocol).toBe("masque")
    expect(body.settings.protocolSource).toBe("default")
    expect(body.dependencies.map((dependency) => dependency.id)).toEqual([
      "wireproxy",
      "wgcf",
      "usque",
      "tor",
      "impersonate",
    ])
  })

  test("egress mode persists the WARP protocol offline and rejects --protocol for non-warp modes", async () => {
    const env = cleanEnv({ HRAZCODE_WARP_PROTOCOL: undefined })
    const invalid = await runCli(["egress", "mode", "direct", "--protocol", "masque"], env)
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stderr).toContain("--protocol applies only to warp mode.")
    expect(fs.existsSync(path.join(root, "data", "opencode", "hrazcode-settings.json"))).toBe(false)

    const wireguard = await runCli(["egress", "mode", "warp", "--protocol", "wireguard"], env)
    expect(wireguard.exitCode).toBe(0)
    expect(wireguard.stderr).toBe("")
    expect(wireguard.stdout).toContain("mode           warp (file)")
    expect(wireguard.stdout).toContain("protocol       wireguard")
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", "opencode", "hrazcode-settings.json"), "utf8"))).toEqual({
      egress: "warp",
      forceTor: false,
      warpProtocol: "wireguard",
    })

    const status = await runCli(["egress", "status", "--json"], env)
    expect(status.exitCode).toBe(0)
    const body = JSON.parse(status.stdout) as {
      settings: { mode: string; source: string; protocol: string; protocolSource: string }
    }
    expect(body.settings).toMatchObject({
      mode: "warp",
      source: "file",
      protocol: "wireguard",
      protocolSource: "file",
    })

    const masque = await runCli(["egress", "mode", "warp", "--protocol", "masque"], env)
    expect(masque.exitCode).toBe(0)
    expect(masque.stdout).toContain("protocol       masque")
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", "opencode", "hrazcode-settings.json"), "utf8"))).toEqual({
      egress: "warp",
      forceTor: false,
      warpProtocol: "masque",
    })

    const defaultProtocol = await runCli(["egress", "mode", "warp"], env)
    expect(defaultProtocol.exitCode).toBe(0)
    expect(defaultProtocol.stdout).toContain("protocol       masque")
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", "opencode", "hrazcode-settings.json"), "utf8"))).toEqual({
      egress: "warp",
      forceTor: false,
      warpProtocol: "masque",
    })

    const envOverride = await runCli(["egress", "mode", "warp"], cleanEnv({ HRAZCODE_WARP_PROTOCOL: "wireguard" }))
    expect(envOverride.exitCode).toBe(0)
    expect(envOverride.stdout).toContain("protocol       wireguard")
  })

  test("egress mode posts --protocol to a running server and reports its protocol failure notice", async () => {
    const state = {
      requests: [] as Array<{ path: string; body: unknown }>,
      response: {
        ok: true,
        egressState: { mode: "warp", phase: "ready", step: "trace", exitIp: "2a09:bac5:50c:1937::283:17" },
      } as Record<string, unknown>,
      status: 200,
    }
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/info") {
          return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/opencode" } })
        }
        if (url.pathname === "/_hrazcode/settings" && request.method === "POST") {
          const body: unknown = await request.json().catch(() => undefined)
          state.requests.push({ path: url.pathname, body })
          return Response.json(state.response, { status: state.status })
        }
        if (url.pathname === "/_hrazcode/egress/client") return Response.json({ ok: false }, { status: 404 })
        return new Response("not found", { status: 404 })
      },
    })
    try {
      const ok = await runCli([
        "--server",
        server.url.toString(),
        "egress",
        "mode",
        "warp",
        "--protocol",
        "wireguard",
      ])
      expect(ok.exitCode).toBe(0)
      expect(state.requests).toEqual([
        { path: "/_hrazcode/settings", body: { egress: "warp", warpProtocol: "wireguard" } },
      ])
      expect(ok.stdout).toContain("net:warp 2a09:bac5:50c:1937::283:17")

      state.status = 500
      state.response = {
        ok: false,
        error: "usque was not found (bundled, managed install, or PATH).",
        egressState: {
          mode: "warp",
          phase: "failed",
          step: "dependency",
          error: "usque was not found (bundled, managed install, or PATH).",
        },
      }
      const failed = await runCli([
        "--server",
        server.url.toString(),
        "egress",
        "mode",
        "warp",
        "--protocol",
        "masque",
      ])
      expect(failed.exitCode).toBe(1)
      expect(state.requests[1]).toEqual({
        path: "/_hrazcode/settings",
        body: { egress: "warp", warpProtocol: "masque" },
      })
      expect(failed.stderr).toContain("Network dependency: Cloudflare WARP needs usque.")
    } finally {
      await server.stop(true)
    }
  })
})

describe("CLI Tor bridge commands", () => {
  test("list/add/remove/import/test use the running server and honor bridge validation", async () => {
    const seed = "snowflake 192.0.2.2:80 BB url=https://x"
    const first = "obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"
    const second = "webtunnel 192.0.2.3:443 CC url=https://y"
    const stub = await stubServer({ bridges: [seed] })
    try {
      const listed = await runCli(["--server", stub.url, "egress", "bridges", "list"])
      expect(listed.exitCode).toBe(0)
      expect(listed.stdout).toContain(`server ${stub.url}`)
      expect(listed.stdout).toContain(seed)

      const added = await runCli([
        "--server",
        stub.url,
        "egress",
        "bridges",
        "add",
        "obfs4",
        "192.0.2.1:443",
        "AA",
        "cert=abc",
        "iat-mode=0",
      ])
      expect(added.exitCode).toBe(0)
      expect(added.stdout).toContain("2 bridge(s) saved:")
      expect(added.stdout).toContain(first)
      expect(stub.state.requests[0]).toEqual({ path: "/_hrazcode/settings", body: { torBridges: [seed, first] } })

      const removed = await runCli(["--server", stub.url, "egress", "bridges", "remove", "1"])
      expect(removed.exitCode).toBe(0)
      expect(removed.stdout).toContain("1 bridge(s) saved:")
      expect(stub.state.requests[1]).toEqual({ path: "/_hrazcode/settings", body: { torBridges: [first] } })

      const outOfRange = await runCli(["--server", stub.url, "egress", "bridges", "remove", "9"])
      expect(outOfRange.exitCode).toBe(1)
      expect(outOfRange.stderr).toContain("Bridge index must be between 1 and 1, or 'all'.")
      expect(stub.state.requests).toHaveLength(2)

      const invalidAdd = await runCli(["--server", stub.url, "egress", "bridges", "add", "nonsense"])
      expect(invalidAdd.exitCode).toBe(1)
      expect(stub.state.requests).toHaveLength(2)

      const file = path.join(root, "bridges.txt")
      fs.writeFileSync(file, `${first}\n\n${second}\n`, "utf8")
      const imported = await runCli(["--server", stub.url, "egress", "bridges", "import", file])
      expect(imported.exitCode).toBe(0)
      expect(imported.stdout).toContain("2 bridge(s) saved:")
      expect(stub.state.requests[2]).toEqual({ path: "/_hrazcode/settings", body: { torBridges: [first, second] } })

      const cleared = await runCli(["--server", stub.url, "egress", "bridges", "remove", "all"])
      expect(cleared.exitCode).toBe(0)
      expect(cleared.stdout).toContain("No Tor bridges saved.")
      expect(stub.state.requests[3]).toEqual({ path: "/_hrazcode/settings", body: { torBridges: [] } })

      stub.state.bridgeTestBody = {
        ok: true,
        bridges: 2,
        torrcPath: "/tmp/torrc",
        transports: { obfs4: "/deps/tor/lyrebird", webtunnel: "/deps/tor/lyrebird" },
      }
      const tested = await runCli(["--server", stub.url, "egress", "bridges", "test"])
      expect(tested.exitCode).toBe(0)
      expect(tested.stdout).toContain("Tor config valid (2 bridge(s)).")
      expect(tested.stdout).toContain("torrc: /tmp/torrc")
      expect(tested.stdout).toContain("transports: obfs4, webtunnel")
      expect(stub.state.requests[4]).toEqual({ path: "/_hrazcode/egress/bridges/test", body: {} })

      stub.state.bridgeTestStatus = 400
      stub.state.bridgeTestBody = { ok: false, error: "invalid torBridges: bad line", logTail: ["[err] torrc rejected"] }
      const failed = await runCli(["--server", stub.url, "egress", "bridges", "test"])
      expect(failed.exitCode).toBe(1)
      expect(failed.stderr).toContain("invalid torBridges: bad line")
      expect(failed.stderr).toContain("[err] torrc rejected")
    } finally {
      await stub.stop()
    }
  }, 120_000)

  test("local fallback saves bridges to settings and checks PT binaries next to tor", async () => {
    const first = "obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"
    const second = "snowflake 192.0.2.2:80 BB url=https://x"
    const env = cleanEnv()

    const addOne = await runCli(["egress", "bridges", "add", first], env)
    expect(addOne.exitCode).toBe(0)
    expect(addOne.stdout).toContain("1 bridge(s) saved:")
    const settingsFile = path.join(root, "data", "opencode", "hrazcode-settings.json")
    expect(JSON.parse(fs.readFileSync(settingsFile, "utf8")).torBridges).toEqual([first])

    const addTwo = await runCli(["egress", "bridges", "add", second], env)
    expect(addTwo.exitCode).toBe(0)
    expect(addTwo.stdout).toContain("2 bridge(s) saved:")
    const listed = await runCli(["egress", "bridges", "list"], env)
    expect(listed.exitCode).toBe(0)
    expect(listed.stdout).toContain(first)
    expect(listed.stdout).toContain(second)

    const fakeDir = path.join(root, "fake-tor")
    fs.mkdirSync(fakeDir, { recursive: true })
    const tor = path.join(fakeDir, process.platform === "win32" ? "tor.exe" : "tor")
    const lyrebird = path.join(fakeDir, process.platform === "win32" ? "lyrebird.exe" : "lyrebird")
    fs.writeFileSync(tor, "")
    fs.writeFileSync(lyrebird, "")
    const torEnv = cleanEnv({ HRAZCODE_TOR_BIN: tor, PATH: fakeDir })

    const tested = await runCli(["egress", "bridges", "test"], torEnv)
    expect(tested.exitCode).toBe(0)
    expect(tested.stdout).toContain(`ok  obfs4  ${lyrebird}`)
    expect(tested.stdout).toContain(`ok  snowflake  ${lyrebird}`)
    expect(tested.stdout).toContain("Saved 2 bridge(s)")

    const removed = await runCli(["egress", "bridges", "remove", "1"], env)
    expect(removed.exitCode).toBe(0)
    expect(JSON.parse(fs.readFileSync(settingsFile, "utf8")).torBridges).toEqual([second])

    const emptyBin = path.join(root, "empty-bin")
    fs.mkdirSync(emptyBin, { recursive: true })
    const noTor = await runCli(
      ["egress", "bridges", "test"],
      cleanEnv({ HRAZCODE_TOR_BIN: path.join(root, "absent-tor"), PATH: emptyBin }),
    )
    expect(noTor.exitCode).toBe(1)
    expect(noTor.stderr).toContain("Tor binary was not found")

    fs.rmSync(lyrebird, { force: true })
    const missingPt = await runCli(["egress", "bridges", "test"], torEnv)
    expect(missingPt.exitCode).toBe(1)
    expect(missingPt.stderr).toContain("No pluggable transport binary found for: snowflake")
    expect(missingPt.stdout).toContain("missing  snowflake")
  }, 120_000)
})
