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
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") {
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/opencode" } })
      }
      if (url.pathname === "/_hrazcode/egress") {
        return Response.json({ ok: true, state: { mode: "direct", phase: "off" } })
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
  return { url: server.url.toString(), stop: () => server.stop(true) }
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
