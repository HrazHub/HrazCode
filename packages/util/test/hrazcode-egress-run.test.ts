import { afterAll, afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runEgressCommand } from "../src/hrazcode-egress-run.js"
import { isPidAlive, sleep } from "../src/hrazcode-egress-state.js"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-egress-run-test-"))
const stalePids: number[] = []

afterEach(() => {
  for (const pid of stalePids.splice(0)) {
    try {
      process.kill(pid)
    } catch {
      /* already exited */
    }
  }
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("cancellable egress command runner", () => {
  test("returns cancelled immediately without spawning when already cancelled", async () => {
    const marker = path.join(root, "should-not-exist.txt")
    const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`
    const result = await runEgressCommand(process.execPath, ["-e", script], 5_000, () => true)
    expect(result).toEqual({ code: 1, stdout: "", stderr: "", error: "cancelled", cancelled: true })
    await sleep(50)
    expect(fs.existsSync(marker)).toBe(false)
  })

  test("mid-run cancellation kills the child promptly and resolves cancelled", async () => {
    const pidFile = path.join(root, "sleeper.pid")
    const script = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`
    const began = Date.now()
    const result = await runEgressCommand(
      process.execPath,
      ["-e", script],
      15_000,
      () => fs.existsSync(pidFile) && Date.now() - began > 50,
    )
    const elapsed = Date.now() - began
    expect(result).toEqual({ code: 1, stdout: "", stderr: "", error: "cancelled", cancelled: true })
    expect(elapsed).toBeLessThan(1_500)
    expect(elapsed).toBeGreaterThanOrEqual(50)

    const pid = Number(fs.readFileSync(pidFile, "utf8"))
    expect(Number.isInteger(pid) && pid > 0).toBe(true)
    stalePids.push(pid)
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline && isPidAlive(pid)) await sleep(25)
    expect(isPidAlive(pid)).toBe(false)
  })

  test("strips proxy environment variables from the child while preserving the rest", async () => {
    const keys = [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "HRAZCODE_EGRESS_RUN_KEEP",
    ] as const
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<(typeof keys)[number], string | undefined>
    for (const key of keys.slice(0, 8)) process.env[key] = "http://127.0.0.1:9"
    process.env.HRAZCODE_EGRESS_RUN_KEEP = "keep-me"
    try {
      const script = `console.log(JSON.stringify(process.env))`
      const result = await runEgressCommand(process.execPath, ["-e", script], 5_000)
      expect(result.code).toBe(0)
      const childEnv = JSON.parse(result.stdout) as Record<string, string>
      for (const key of keys.slice(0, 8)) expect(childEnv[key]).toBeUndefined()
      expect(childEnv.HRAZCODE_EGRESS_RUN_KEEP).toBe("keep-me")
    } finally {
      for (const key of keys) {
        const value = saved[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test("captures nonzero exit code and both output streams", async () => {
    const script = `console.log("out-text"); console.error("err-text"); process.exit(3)`
    const result = await runEgressCommand(process.execPath, ["-e", script], 5_000)
    expect(result).toMatchObject({ code: 3, stdout: "out-text", stderr: "err-text" })
    expect(result.cancelled).toBeUndefined()
    expect(result.error).toBeString()
  })

  test("timeout kills the child and settles as a non-cancelled failure", async () => {
    const pidFile = path.join(root, "timeout.pid")
    const script = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`
    const began = Date.now()
    const result = await runEgressCommand(process.execPath, ["-e", script], 150)
    expect(Date.now() - began).toBeLessThan(3_000)
    expect(result.cancelled).toBeUndefined()
    expect(result.code).not.toBe(0)
    expect(result.error).toBeString()
    const pid = Number(fs.readFileSync(pidFile, "utf8"))
    stalePids.push(pid)
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline && isPidAlive(pid)) await sleep(25)
    expect(isPidAlive(pid)).toBe(false)
  })

  test("reports a spawn failure without marking it cancelled", async () => {
    const missing = path.join(root, "no-such-binary-egress-run")
    const result = await runEgressCommand(missing, [], 1_000)
    expect(result.code).toBe(1)
    expect(result.cancelled).toBeUndefined()
    expect(result.error).toBeString()
  })
})
