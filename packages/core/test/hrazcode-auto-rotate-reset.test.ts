import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Database } from "@opencode/core/database/database"
import { SessionExecution } from "@opencode/core/session/execution"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-auto-rotate-reset-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "HRAZCODE_EGRESS",
  "HRAZCODE_AUTO_ROTATE",
  "HRAZCODE_AUTO_RESET",
  "HRAZCODE_WARP_PROTOCOL",
  "HRAZCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "HRAZCODE_RESUME_AFTER_ROTATION",
  "NO_PROXY",
  "no_proxy",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root
for (const key of envKeys.slice(1)) delete process.env[key]

const plugin = await import("@opencode/core/plugin/hrazcode-auto-rotate")
const service = await import("@opencode/core/hrazcode-egress-service")
const state = await import("@opencode/util/hrazcode-egress-state")
const rotation = await import("@opencode/util/hrazcode-rotation-limit")
const history = await import("@opencode/util/hrazcode-egress-history")
const autoResetHistory = await import("@opencode/util/hrazcode-auto-reset-history")

type Handler = (event: unknown) => Effect.Effect<void, never, never>

const handlers = new Map<string, Handler>()
const sessions = new Map<string, { parentID?: string }>()
let activeSessions = new Set<string>()
const promptCalls: Array<{ sessionID: string; text: string }> = []
let promptFailures = new Set<string>()
let promptHook: ((sessionID: string, text: string) => Promise<void> | undefined) | undefined
const dbRuns: string[] = []
let dbFail = false
let rotateWarpCalls = 0
let rotateWarpOverride: ((options: any) => Promise<any>) | undefined
let probeReplies: Array<"ok" | "limit"> = []
let probeSeq = 0
let probeMessageSeq = 0
const probeOutcomes = new Map<string, "ok" | "limit">()
const probeMessages = new Map<string, Array<Record<string, unknown>>>()
const probeCreated: string[] = []
const probeRemoved: string[] = []

const rotatedTunnel = {
  dir: root,
  configPath: path.join(root, "wireproxy.conf"),
  pidFile: path.join(root, "wireproxy.pid"),
  logPath: path.join(root, "wireproxy.log"),
  httpPort: 41001,
  socksPort: 41002,
  healthPort: 41003,
  username: "u",
  password: "p",
  httpUrl: "http://u:p@127.0.0.1:41001",
  socksUrl: "socks5://u:p@127.0.0.1:41002",
  exitIp: "203.0.113.9",
}

function sqlText(query: any): string {
  return (query?.queryChunks ?? [])
    .map((chunk: any) => (Array.isArray(chunk?.value) ? chunk.value.join("") : String(chunk?.value ?? "")))
    .join(" ")
}

const fakeDb = {
  run: (query: any) => {
    if (dbFail) return Effect.fail(new Error("database is locked"))
    return Effect.sync(() => {
      dbRuns.push(sqlText(query))
    })
  },
}

// `ctx.session.prompt` is typed with the branded Session.ID / session input
// shapes; the fake records both fields the plugin passes.
const fakeContext = {
  session: {
    hook: (name: string, fn: Handler) => {
      handlers.set(name, fn)
      return Effect.void
    },
    get: (input: { sessionID: string }) => {
      const sessionID = String(input.sessionID)
      const info = sessions.get(sessionID)
      if (!info) return Effect.fail(new Error(`session not found: ${sessionID}`))
      return Effect.succeed({ id: sessionID, ...(info.parentID ? { parentID: info.parentID } : {}) })
    },
    create: (_input: unknown) => {
      const id = `ses_probe_${++probeSeq}`
      probeOutcomes.set(id, probeReplies.shift() ?? "ok")
      probeMessages.set(id, [])
      probeCreated.push(id)
      return Effect.succeed({ id })
    },
    prompt: (input: { sessionID: string; text: string }) => {
      const sessionID = String(input.sessionID)
      if (probeOutcomes.has(sessionID) || sessionID.startsWith("ses_probe")) {
        if (probeOutcomes.has(sessionID)) {
          const outcome = probeOutcomes.get(sessionID)
          const message =
            outcome === "limit"
              ? {
                  id: `msg_probe_${++probeMessageSeq}`,
                  type: "assistant",
                  error: { type: "provider.free-limit", retryAfterMs: 60_000 },
                  time: { created: Date.now() },
                }
              : {
                  id: `msg_probe_${++probeMessageSeq}`,
                  type: "assistant",
                  content: [{ type: "text", text: "pong" }],
                  time: { created: Date.now() },
                }
          probeMessages.get(sessionID)?.push(message)
        }
        return Effect.succeed({})
      }
      promptCalls.push({ sessionID, text: input.text })
      const gate = promptHook?.(sessionID, input.text)
      if (gate) return Effect.promise(() => gate).pipe(Effect.as({}))
      if (promptFailures.has(sessionID)) return Effect.fail(new Error(`prompt refused: ${sessionID}`))
      return Effect.succeed({})
    },
    context: (input: { sessionID: string }) => Effect.succeed(probeMessages.get(String(input.sessionID)) ?? []),
    update: (_input: unknown) => Effect.succeed(undefined),
    remove: (input: { sessionID: string }) => {
      const sessionID = String(input.sessionID)
      probeRemoved.push(sessionID)
      probeOutcomes.delete(sessionID)
      probeMessages.delete(sessionID)
      return Effect.succeed(undefined)
    },
  },
}

function responseEvent(url: string, status: number, body: string, sessionID = "ses_chat") {
  return {
    sessionID,
    request: new Request(url, { method: "POST" }),
    response: new Response(body, { status }),
  }
}

async function runResponse(url: string, status: number, body: string, sessionID = "ses_chat") {
  await Effect.runPromise(handlers.get("http.response")!(responseEvent(url, status, body, sessionID)))
}

async function runRetry(event: Record<string, any>) {
  await Effect.runPromise(handlers.get("retry")!(event))
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, label = "condition", timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(5)
  }
  if (check()) return
  throw new Error(`timed out waiting for ${label}`)
}

function warpReady(exitIp = "203.0.113.5") {
  process.env.HRAZCODE_EGRESS = "warp"
  process.env.HRAZCODE_WARP_PROTOCOL = "wireguard"
  state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp })
}

function rotateToFreshIps(start = 5) {
  let last = start
  rotateWarpOverride = async (options: any) => {
    last += 1
    const ip = `203.0.113.${last}`
    return {
      status: "rotated",
      ip_before: options?.ipBefore ?? null,
      ip_after: ip,
      steps: ["register fresh wgcf identity"],
      tunnel: { ...rotatedTunnel, exitIp: ip },
    }
  }
}

const QUOTA = '{"error":"FreeUsageLimitError"}'

const FAST_RESET = {
  autoWaveCooldownMs: 0,
  autoSettleWaitMs: 0,
  autoSettlePollMs: 1,
  autoWindowMs: 600_000,
  autoMaxWavesPerWindow: 120,
  autoRotateMaxAttempts: 3,
  autoRotateRetryDelayMs: 0,
  probePollMs: 1,
  probeMaxPolls: 5,
  probeRetryDelayMs: 0,
  probeDeleteRetryMs: 1,
  autoParticipantCap: 32,
} as const

async function registerPlugin() {
  await Effect.runPromise(
    Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
      Effect.provideService(Database.Service, { db: fakeDb as never }),
      Effect.provideService(SessionExecution.Service, {
        active: Effect.sync(() => new Set(activeSessions)),
      } as never),
    ),
  )
}

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(async () => {
  handlers.clear()
  sessions.clear()
  activeSessions = new Set()
  promptCalls.length = 0
  promptFailures = new Set()
  promptHook = undefined
  dbRuns.length = 0
  dbFail = false
  rotateWarpCalls = 0
  rotateWarpOverride = undefined
  probeReplies = []
  probeSeq = 0
  probeMessageSeq = 0
  probeOutcomes.clear()
  probeMessages.clear()
  probeCreated.length = 0
  probeRemoved.length = 0
  plugin._resetAutoRotateForTests({ timing: FAST_RESET })
  for (const key of envKeys.slice(1)) delete process.env[key]
  process.env.XDG_DATA_HOME = root
  rotation.resetRotationLimit()
  history.resetEgressHistory()
  autoResetHistory.clearAutoResetActivity()
  state.resetEgressSnapshot()
  service._resetEgressServiceForTests({
    rotateWarp: async (options: any) => {
      rotateWarpCalls += 1
      if (rotateWarpOverride) return await rotateWarpOverride(options)
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: "203.0.113.9",
        steps: ["register fresh wgcf identity"],
        tunnel: rotatedTunnel,
      }
    },
  })
  await registerPlugin()
})

afterEach(async () => {
  plugin._resetAutoRotateForTests()
  await service.shutdownEgressService()
  service._resetEgressServiceForTests()
  history.resetEgressHistory()
  state.resetEgressSnapshot()
  rotation.resetRotationLimit()
  await sleep(10)
})

describe("autoReset on opencode.ai free-pool refusal", () => {
  test.each([
    ["429", 429],
    ["403", 403],
  ])("resets counters, rotates WARP, then prompts continue on status %s", async (_, status) => {
    warpReady()
    sessions.set("ses_chat", {})
    const order: Array<{ dbRuns: number; exitIp: string | undefined; phase: string }> = []
    promptHook = () => {
      order.push({
        dbRuns: dbRuns.length,
        exitIp: state.getEgressSnapshot().exitIp,
        phase: state.getEgressSnapshot().phase,
      })
      return undefined
    }

    await runResponse("https://opencode.ai/v1/messages", status, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "auto reset prompt")

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    expect(dbRuns[0]).toContain("UPDATE session_v2")
    expect(dbRuns[0]).toContain("cost = 0")
    expect(dbRuns[1]).toContain("DELETE FROM event")
    expect(dbRuns[1]).toContain("session.usage.recorded@1")
    expect(rotateWarpCalls).toBe(1)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.9" })
    expect(rotation.rotationTimestamps()).toHaveLength(1)
    // Reset and rotation both finished before the prompt was sent.
    expect(order).toEqual([{ dbRuns: 2, exitIp: "203.0.113.9", phase: "ready" }])
  })

  test.each([
    ["Direct", () => {
      process.env.HRAZCODE_EGRESS = "direct"
      state.setEgressSnapshot({ mode: "direct", phase: "off" })
    }],
    ["a settings/snapshot mismatch", () => {
      process.env.HRAZCODE_EGRESS = "tor"
      process.env.HRAZCODE_WARP_PROTOCOL = "wireguard"
      state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    }],
    ["NO_PROXY covering the host", () => {
      warpReady()
      process.env.NO_PROXY = "opencode.ai"
    }],
    ["autoRotate off", () => {
      warpReady()
      process.env.HRAZCODE_AUTO_ROTATE = "0"
    }],
    ["a failed tunnel", () => {
      process.env.HRAZCODE_EGRESS = "warp"
      process.env.HRAZCODE_WARP_PROTOCOL = "wireguard"
      state.setEgressSnapshot({ mode: "warp", phase: "failed", exitIp: "203.0.113.5" })
    }],
  ])("with %s does a counters-only reset and does not prompt continue", async (_name, arrange) => {
    arrange()
    sessions.set("ses_chat", {})
    rotateWarpOverride = async () => {
      throw new Error("must not rotate WARP when the gate fails")
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => dbRuns.length === 2, "auto reset counters")
    await sleep(40)

    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(2)
    expect(dbRuns[0]).toContain("UPDATE session_v2")
    expect(dbRuns[1]).toContain("DELETE FROM event")
    expect(rotateWarpCalls).toBe(0)
    expect(history.burnedIps()).toHaveLength(0)
    expect(rotation.rotationTimestamps()).toHaveLength(0)
  })

  test("repeated limits with rotation skipped never prompt continue", async () => {
    process.env.HRAZCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => dbRuns.length === 2, "first counters-only reset")
    await sleep(20)
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => dbRuns.length === 4, "second counters-only reset")
    await sleep(40)

    expect(promptCalls).toHaveLength(0)
    expect(rotateWarpCalls).toBe(0)
  })

  test("rotation respects the shared hourly cap and does not prompt continue", async () => {
    warpReady()
    process.env.HRAZCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    const rotationsFile = path.join(root, "opencode", "hrazcode", "egress", "rotations.json")
    fs.mkdirSync(path.dirname(rotationsFile), { recursive: true })
    fs.writeFileSync(rotationsFile, JSON.stringify({ timestamps: [Date.now()] }), "utf8")
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(
      () => state.getEgressSnapshot().history?.[0]?.step === "rate-limit",
      "rate-limited rotation",
    )
    await sleep(40)

    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(2)
    expect(rotateWarpCalls).toBe(0)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(state.getEgressSnapshot().lastRotation).toMatchObject({
      status: "failed",
      ipBefore: "203.0.113.5",
      ipAfter: null,
    })
    expect(state.getEgressSnapshot().history?.[0]).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "rate-limit",
    })
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
  })

  test.each([
    ["failed tunnel rotation", { status: "failed", step: "start", error: "tunnel did not start" }],
    ["registration backoff", { status: "failed", step: "register", error: "backoff", retryAfterMs: 60_000 }],
  ])("does not prompt continue after %s", async (_name, failure) => {
    warpReady()
    sessions.set("ses_chat", {})
    rotateWarpOverride = async (options: any) => ({
      ...failure,
      mode: "warp",
      ip_before: options?.ipBefore ?? null,
      ip_after: null,
      steps: [],
    })

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => state.getEgressSnapshot().lastRotation?.status === "failed", "failed rotation")
    await sleep(40)

    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(2)
    expect(rotateWarpCalls).toBe(1)
  })

  test("rotates again when the probe still sees the limit, then stops once the new IP answers ok", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    probeReplies = ["limit", "ok"]
    const ips = ["203.0.113.9", "203.0.113.10", "203.0.113.11"]
    rotateWarpOverride = async (options: any) => {
      const ip = ips[rotateWarpCalls - 1]!
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: ip },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "auto reset prompt after retry")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(history.isBurnedIp("203.0.113.9")).toBe(true)
    expect(history.isBurnedIp("203.0.113.10")).toBe(false)
    expect(probeCreated).toHaveLength(2)
    expect(probeRemoved).toEqual(["ses_probe_1"])
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
    expect(rotation.rotationTimestamps()).toHaveLength(2)
  })

  test("stops after the max rotation attempts if the limit never clears without prompting continue", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoRotateMaxAttempts: 3 } })
    await registerPlugin()
    probeReplies = ["limit", "limit", "limit"]
    const ips = ["203.0.113.9", "203.0.113.10", "203.0.113.11", "203.0.113.12"]
    rotateWarpOverride = async (options: any) => {
      const ip = ips[rotateWarpCalls - 1]!
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: ip },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => probeRemoved.length === 2 && history.isBurnedIp("203.0.113.11"), "limit loop exhausted")
    await sleep(40)

    expect(rotateWarpCalls).toBe(3)
    expect(probeCreated).toHaveLength(3)
    expect(probeRemoved).toEqual(["ses_probe_1", "ses_probe_2"])
    expect(promptCalls).toHaveLength(0)
    expect(history.isBurnedIp("203.0.113.11")).toBe(true)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.11" })
    expect(rotation.rotationTimestamps()).toHaveLength(3)
  })

  test("treats a same_ip rotation as still limited and rotates again", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    rotateWarpOverride = async (options: any) => {
      if (rotateWarpCalls === 1) {
        return {
          status: "same_ip",
          ip_before: "203.0.113.5",
          ip_after: "203.0.113.5",
          steps: ["register fresh wgcf identity"],
          tunnel: { ...rotatedTunnel, exitIp: "203.0.113.5" },
        }
      }
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: "203.0.113.10",
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: "203.0.113.10" },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "prompt after same_ip retry")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(probeCreated).toHaveLength(1)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
  })

  test("autoReset=false leaves the auto path off", async () => {
    warpReady()
    process.env.HRAZCODE_AUTO_RESET = "0"
    process.env.HRAZCODE_AUTO_ROTATE = "0"
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await sleep(40)

    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
    expect(rotateWarpCalls).toBe(0)
    expect(history.burnedIps()).toHaveLength(0)
  })

  test("autoReset=false still uses the legacy waiter/rotation flow when autoRotate is on", async () => {
    warpReady()
    process.env.HRAZCODE_AUTO_RESET = "0"
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => rotateWarpCalls === 1, "legacy rotation attempt")

    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    // The legacy path never sends the auto-reset "continue" prompt; it resumes
    // through the retry hook instead.
    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
  })

  test("the retry hook leaves the retry decision untouched under autoReset", async () => {
    const decision = { retry: false as const }
    const event = {
      sessionID: "ses_chat",
      agent: "build",
      model: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" },
      error: { type: "provider.free-limit", message: "free limit" },
      attempt: 1,
      decision,
    }
    await runRetry(event)
    expect(event.decision).toBe(decision)
    expect(event.decision).toEqual({ retry: false })

    const retryDecision = { retry: true as const, delay: 12 }
    const retryEvent = { ...event, decision: retryDecision }
    await runRetry(retryEvent)
    expect(retryEvent.decision).toBe(retryDecision)
    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
  })

  test("ignores probes, other quota errors, other statuses, and other hosts", async () => {
    process.env.HRAZCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    sessions.set("ses_probe_abc", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_probe_abc")
    await runResponse("https://opencode.ai/v1/messages", 429, '{"error":"BudgetLimitError"}', "ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 429, '{"error":"GoUsageLimitError"}', "ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 429, "rate limit exceeded", "ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 500, QUOTA, "ses_chat")
    await runResponse("https://notopencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await runResponse("https://api.example.com/v1/messages", 429, QUOTA, "ses_chat")
    await sleep(40)

    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
  })
})

describe("autoReset participants", () => {
  test("when only session 2 hits the limit, only session 2 is prompted and unrelated active session 1 stays silent", async () => {
    warpReady()
    rotateToFreshIps()
    sessions.set("ses_1", {})
    sessions.set("ses_2", {})
    sessions.set("ses_other_child", { parentID: "ses_1" })
    activeSessions = new Set(["ses_1", "ses_2", "ses_other_child"])

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_2")
    await waitFor(() => promptCalls.length === 1, "trigger prompt")
    await sleep(40)

    expect(promptCalls).toEqual([{ sessionID: "ses_2", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    expect(autoResetHistory.autoResetActivity()[0]).toMatchObject({
      triggers: ["ses_2"],
      prompt: true,
      participants: ["ses_2"],
    })
  })

  test("a child session that triggered the limit is prompted itself, never its active parent root", async () => {
    warpReady()
    sessions.set("ses_sub", { parentID: "ses_root9" })
    sessions.set("ses_root9", {})
    activeSessions = new Set(["ses_sub", "ses_root9"])

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_sub")
    await waitFor(() => promptCalls.length === 1, "child trigger prompt")
    await sleep(40)

    expect(promptCalls).toEqual([{ sessionID: "ses_sub", text: "continue" }])
  })

  test("skips missing trigger sessions and records the empty participant list", async () => {
    warpReady()
    rotateToFreshIps()
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "first trigger prompt")
    await waitFor(() => autoResetHistory.autoResetActivity().length === 1, "first activity entry")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_missing")
    await waitFor(() => autoResetHistory.autoResetActivity().length === 2, "missing trigger activity")
    await sleep(30)

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(autoResetHistory.autoResetActivity()[0]).toMatchObject({
      triggers: ["ses_missing"],
      prompt: true,
      reason: "probe-ok",
      participants: [],
    })
  })

  test("waits for the triggering session to settle and does not prompt sessions that become active meanwhile", async () => {
    warpReady()
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoSettleWaitMs: 400, autoSettlePollMs: 10 },
    })
    await registerPlugin()
    sessions.set("ses_chat", {})
    sessions.set("ses_late", {})
    activeSessions = new Set(["ses_chat"])
    setTimeout(() => {
      activeSessions = new Set(["ses_late"])
    }, 40)

    const began = Date.now()
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "settled trigger prompt")
    const elapsed = Date.now() - began
    await sleep(30)

    expect(elapsed).toBeGreaterThanOrEqual(30)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("bounds the settle wait when the triggering session never leaves the active set", async () => {
    warpReady()
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoSettleWaitMs: 120, autoSettlePollMs: 10 },
    })
    await registerPlugin()
    sessions.set("ses_chat", {})
    activeSessions = new Set(["ses_chat"])
    const began = Date.now()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "bounded settle prompt")
    const elapsed = Date.now() - began

    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(1_500)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("caps the number of triggered participants prompted in one wave", async () => {
    warpReady()
    rotateToFreshIps()
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoParticipantCap: 2, autoWaveCooldownMs: 0 },
    })
    await registerPlugin()
    for (const id of ["ses_a", "ses_b", "ses_c", "ses_d"]) sessions.set(id, {})
    let releaseA!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    promptHook = (sessionID) => (sessionID === "ses_a" ? gateA : undefined)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_a")
    await waitFor(() => promptCalls.length === 1, "first wave prompt (blocked)")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_c")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_d")
    await sleep(20)
    releaseA()
    await waitFor(() => promptCalls.length >= 3, "capped follow-up prompts")
    await sleep(40)

    expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_a", "ses_b", "ses_c"])
  })

  test("one failing prompt does not stop the other triggered prompts or the reset", async () => {
    warpReady()
    rotateToFreshIps()
    await registerPlugin()
    for (const id of ["ses_a", "ses_b", "ses_c"]) sessions.set(id, {})
    promptFailures.add("ses_b")
    let releaseA!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    promptHook = (sessionID) => (sessionID === "ses_a" ? gateA : undefined)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_a")
    await waitFor(() => promptCalls.length === 1, "first wave prompt (blocked)")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_c")
    releaseA()
    await waitFor(() => promptCalls.length >= 3, "resilient follow-up prompts")
    await sleep(40)

    expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_a", "ses_b", "ses_c"])
    expect(dbRuns).toHaveLength(4)
    expect(autoResetHistory.autoResetActivity()[0]).toMatchObject({
      triggers: ["ses_b", "ses_c"],
      prompt: true,
      reason: "probe-ok",
      participants: ["ses_b", "ses_c"],
      failed: ["ses_b"],
    })
  })

  test("a failed local reset is logged and a successful rotation still prompts", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    dbFail = true

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "prompt after reset failure")

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(0)
    expect(rotateWarpCalls).toBe(1)
  })
})

describe("autoReset activity history", () => {
  test("records rotation, probe, decision, and participants for a prompted wave", async () => {
    warpReady()
    rotateToFreshIps()
    sessions.set("ses_2", {})
    const began = Date.now()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_2")
    await waitFor(() => promptCalls.length === 1, "prompted wave")
    await waitFor(() => autoResetHistory.autoResetActivity().length === 1, "activity entry")

    const entry = autoResetHistory.autoResetActivity()[0]!
    expect(entry.at).toBeGreaterThanOrEqual(began)
    expect(entry).toMatchObject({
      triggers: ["ses_2"],
      rotate: "warp",
      egress: { status: "rotated", ipAfter: "203.0.113.6" },
      probe: "ok",
      rounds: 1,
      prompt: true,
      reason: "probe-ok",
      participants: ["ses_2"],
    })
    expect(entry.failed).toBeUndefined()
  })

  test("records skipped waves with no participants and the decision reason", async () => {
    process.env.HRAZCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => autoResetHistory.autoResetActivity().length === 1, "skipped activity entry")

    expect(promptCalls).toHaveLength(0)
    expect(autoResetHistory.autoResetActivity()[0]).toMatchObject({
      triggers: ["ses_chat"],
      rotate: "none",
      rounds: 0,
      prompt: false,
      reason: "rotation-skipped",
      participants: [],
    })
  })

  test("records failed rotations without prompting participants", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    rotateWarpOverride = async (options: any) => ({
      status: "failed",
      mode: "warp",
      step: "start",
      error: "tunnel did not start",
      ip_before: options?.ipBefore ?? null,
      ip_after: null,
      steps: [],
    })

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => autoResetHistory.autoResetActivity().length === 1, "failed rotation activity")

    expect(promptCalls).toHaveLength(0)
    expect(autoResetHistory.autoResetActivity()[0]).toMatchObject({
      triggers: ["ses_chat"],
      rotate: "warp",
      egress: { status: "failed", step: "start", error: "tunnel did not start" },
      prompt: false,
      reason: "rotation-failed:start",
      participants: [],
    })
  })
})

describe("autoReset loop guards", () => {
  test("sends another continue when a limit repeats after the previous prompt", async () => {
    warpReady()
    rotateToFreshIps()
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "first prompt")
    await sleep(20)
    expect(dbRuns).toHaveLength(2)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 2, "repeat prompt")
    await sleep(20)

    expect(promptCalls).toEqual([
      { sessionID: "ses_chat", text: "continue" },
      { sessionID: "ses_chat", text: "continue" },
    ])
    expect(dbRuns).toHaveLength(4)
  })

  test("a trigger during an in-flight wave is drained by one follow-up pass after the wave cooldown", async () => {
    warpReady()
    rotateToFreshIps()
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoWaveCooldownMs: 90 } })
    await Effect.runPromise(
      Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
        Effect.provideService(Database.Service, { db: fakeDb as never }),
        Effect.provideService(SessionExecution.Service, {
          active: Effect.sync(() => new Set(activeSessions)),
        } as never),
      ),
    )
    sessions.set("ses_a", {})
    sessions.set("ses_b", {})
    let releaseA!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    promptHook = (sessionID) => (sessionID === "ses_a" ? gateA : undefined)
    const dbRunTimes: number[] = []
    const originalRun = fakeDb.run
    fakeDb.run = (query: any) => {
      dbRunTimes.push(Date.now())
      return originalRun(query)
    }

    try {
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_a")
      await waitFor(() => promptCalls.length === 1, "wave A prompt (blocked)")
      // Wave A is still in flight waiting on its prompt; this trigger must
      // queue on the pending map rather than start a second concurrent wave.
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
      await sleep(20)
      expect(dbRuns).toHaveLength(2)
      expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_a"])

      releaseA()
      await waitFor(() => promptCalls.length >= 2, "wave B prompt")
      await sleep(40)

      expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_a", "ses_b"])
      expect(dbRuns).toHaveLength(4)
      // The follow-up pass waited for the wave cooldown before running.
      expect(dbRunTimes[2]! - dbRunTimes[0]!).toBeGreaterThanOrEqual(70)
    } finally {
      fakeDb.run = originalRun
    }
  })

  test("the rolling window cap stops further waves", async () => {
    warpReady()
    rotateToFreshIps()
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoMaxWavesPerWindow: 2 } })
    await Effect.runPromise(
      Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
        Effect.provideService(Database.Service, { db: fakeDb as never }),
        Effect.provideService(SessionExecution.Service, {
          active: Effect.sync(() => new Set(activeSessions)),
        } as never),
      ),
    )
    sessions.set("ses_a", {})
    sessions.set("ses_b", {})
    sessions.set("ses_c", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_a")
    await waitFor(() => promptCalls.length === 1, "wave A")
    await sleep(20)
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
    await waitFor(() => promptCalls.length === 2, "wave B")
    await sleep(20)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_c")
    await sleep(60)

    expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_a", "ses_b"])
    expect(dbRuns).toHaveLength(4)
  })
})
