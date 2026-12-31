import { afterAll, afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-cli-diagnostics-test-"))
const cliEntry = path.join(import.meta.dir, "../src/index.ts")

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function cleanEnv(overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    ...isolatedEnv(root),
    HRAZCODE_EGRESS: undefined,
    HRAZCODE_FORCE_TOR: undefined,
    HRAZCODE_WARP_UPSTREAM_PROXY: undefined,
    HRAZCODE_WARP_ENDPOINTS: undefined,
    HRAZCODE_TOR_BRIDGES: undefined,
    HRAZCODE_TOR_BRIDGES_FILE: undefined,
    ...overrides,
  }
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

async function stubServer() {
  const requests: Array<{ method: string; path: string }> = []
  const entries = [
    {
      at: 1_700_000_000_000,
      triggers: ["ses_remote"],
      rotate: "warp",
      egress: { status: "rotated", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2" },
      probe: "ok",
      rounds: 1,
      prompt: true,
      reason: "probe-ok",
      participants: ["ses_remote"],
    },
    {
      at: 1_699_999_000_000,
      triggers: ["ses_other"],
      rotate: "none",
      rounds: 0,
      prompt: false,
      reason: "rotation-skipped",
      participants: [],
    },
  ]
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname.startsWith("/_hrazcode/")) requests.push({ method: request.method, path: url.pathname + url.search })
      if (url.pathname === "/api/info") {
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/opencode" } })
      }
      if (url.pathname === "/_hrazcode/egress") {
        return Response.json({ ok: true, state: { mode: "direct", phase: "off" } })
      }
      if (url.pathname === "/_hrazcode/egress/auto-reset") {
        const limit = Number(url.searchParams.get("limit"))
        const slice = Number.isFinite(limit) && limit > 0 ? entries.slice(0, limit) : entries
        return Response.json({ ok: true, entries: slice })
      }
      if (url.pathname === "/_hrazcode/egress/auto-reset/clear" && request.method === "POST") {
        return Response.json({ ok: true, entries: [] })
      }
      if (url.pathname === "/_hrazcode/egress/diagnostics") {
        return Response.json({
          ok: true,
          report:
            "HRAZCODE DEBUG REPORT\nAuthorization: Bearer super-secret-token\nproxy https://user:pass@proxy.example:8080\n",
          logPath: path.join(root, "diag.log"),
          settingsPath: path.join(root, "hrazcode-settings.json"),
        })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return { url: server.url.toString(), stop: () => server.stop(true), requests, entries }
}

describe("CLI diagnostics commands", () => {
  test("egress report uses server diagnostics and redacts credentials", async () => {
    const stub = await stubServer()
    try {
      const result = await runCli(["--server", stub.url, "egress", "report"])
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toBe("")
      expect(result.stdout).toContain("HRAZCODE DEBUG REPORT")
      expect(result.stdout).not.toContain("super-secret-token")
      expect(result.stdout).not.toContain("user:pass")
    } finally {
      await stub.stop()
    }
  })

  test("egress auto-reset reads, limits, and clears activity through a running server", async () => {
    const stub = await stubServer()
    try {
      const limited = await runCli(["--server", stub.url, "egress", "auto-reset", "--limit", "1", "--json"])
      expect(limited.exitCode).toBe(0)
      expect(limited.stderr).toBe("")
      const body = JSON.parse(limited.stdout) as { ok: boolean; server: string; entries: unknown[] }
      expect(body.ok).toBe(true)
      expect(body.server).toBe(stub.url)
      expect(body.entries).toEqual([stub.entries[0]])
      expect(stub.requests).toContainEqual({ method: "GET", path: "/_hrazcode/egress/auto-reset?limit=1" })

      const text = await runCli(["--server", stub.url, "egress", "auto-reset"])
      expect(text.exitCode).toBe(0)
      expect(text.stdout).toContain("Auto-reset activity (2 recent waves)")
      expect(text.stdout).toContain("triggers=ses_remote")
      expect(text.stdout).toContain("reason=probe-ok")

      const cleared = await runCli(["--server", stub.url, "egress", "auto-reset", "--clear", "--json"])
      expect(cleared.exitCode).toBe(0)
      expect(JSON.parse(cleared.stdout)).toEqual({ ok: true, server: stub.url, entries: [] })
      expect(stub.requests).toContainEqual({ method: "POST", path: "/_hrazcode/egress/auto-reset/clear" })
    } finally {
      await stub.stop()
    }
  })

  test("egress auto-reset and offline reports read the saved activity without a server", async () => {
    const file = path.join(root, "data", "opencode", "hrazcode", "auto-reset", "history.json")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      JSON.stringify({
        entries: [
          {
            at: 1_700_000_000_000,
            triggers: ["ses_cli"],
            rotate: "warp",
            probe: "ok",
            rounds: 1,
            prompt: true,
            reason: "probe-ok",
            participants: ["ses_cli"],
          },
        ],
      }),
      "utf8",
    )
    const listed = await runCli(["egress", "auto-reset", "--json"])
    expect(listed.exitCode).toBe(0)
    const body = JSON.parse(listed.stdout) as { ok: boolean; server: null; entries: Array<{ triggers: string[] }> }
    expect(body.ok).toBe(true)
    expect(body.server).toBeNull()
    expect(body.entries.map((entry) => entry.triggers)).toEqual([["ses_cli"]])

    const report = await runCli(["egress", "report"])
    expect(report.exitCode).toBe(0)
    expect(report.stdout).toContain("## autoResets")
    expect(report.stdout).toContain("ses_cli")

    const cleared = await runCli(["egress", "auto-reset", "--clear"])
    expect(cleared.exitCode).toBe(0)
    expect(cleared.stdout).toContain("(no auto-reset activity recorded yet)")
    expect(cleared.stdout).toContain("Auto-reset activity cleared.")
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ entries: [] })
  })

  test("doctor reports bridges, endpoints, log state, and includes the report with --report", async () => {
    const stub = await stubServer()
    try {
      const plain = await runCli(["--server", stub.url, "doctor", "--json"])
      expect(plain.exitCode).toBe(0)
      const body = JSON.parse(plain.stdout) as { checks: Array<{ name: string; detail: string; hint?: string }> }
      const names = body.checks.map((check) => check.name)
      expect(names).toContain("Tor bridges")
      expect(names).toContain("WARP endpoints")
      expect(names).toContain("WARP upstream proxy")
      expect(names).toContain("Diagnostics log")
      expect(body.checks.find((check) => check.name === "Tor bridges")?.detail).toContain("No bridges configured")
      expect(body.checks.find((check) => check.name === "WARP endpoints")?.detail).toContain("24 endpoints")

      const withReport = await runCli(["--server", stub.url, "doctor", "--json", "--report"], cleanEnv())
      expect(withReport.exitCode).toBe(0)
      const reportBody = JSON.parse(withReport.stdout) as { report: string; checks: Array<{ name: string }> }
      expect(reportBody.report).toContain("HRAZCODE DEBUG REPORT")
      expect(reportBody.report).not.toContain("super-secret-token")
      expect(reportBody.checks.some((check) => check.name === "Diagnostics log")).toBe(true)
    } finally {
      await stub.stop()
    }
  })
})
