import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createPrivateKey, createPublicKey } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  ROTATION_ENDPOINT_ATTEMPTS,
  WARP_VERSIONS,
  WGCF_API_VERSION,
  generateWireGuardKeyPair,
  parseTrace,
  parseWgcfAccount,
  rotateWgcfAccountKey,
  updateWgcfAccountPrivateKey,
  portTaken,
  probeWarpReadyz,
  probeWarpTrace,
  randomCredential,
  renderWireproxyConfig,
  restoredWarpRotation,
  rotateWarp,
  setupWarp,
  waitForWarpTrace,
  warpHandshakeSeen,
  warpHandshakeTimedOut,
  warpHandshakeUnanswered,
  warpIdentityRejection,
  warpRotationStatus,
  wgcfRegisterFailureMessage,
  wireproxyRunArgs,
  wireproxyTestArgs,
} from "../src/hrazcode-warp.js"
import { burnIp, clearBurnedIps } from "../src/hrazcode-egress-history.js"
import { hrazcodeDataDir } from "../src/hrazcode-egress-state.js"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-warp-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "HRAZCODE_WIREPROXY_BIN",
  "HRAZCODE_WGCF_BIN",
  "HRAZCODE_EGRESS_OWNER",
  "HRAZCODE_WARP_ENDPOINTS",
  "HRAZCODE_WARP_UPSTREAM_PROXY",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  delete process.env.HRAZCODE_WIREPROXY_BIN
  delete process.env.HRAZCODE_WGCF_BIN
  delete process.env.HRAZCODE_EGRESS_OWNER
  delete process.env.HRAZCODE_WARP_ENDPOINTS
  delete process.env.HRAZCODE_WARP_UPSTREAM_PROXY
})

describe("WARP profile and wireproxy config", () => {
  test("detects the handshake response and treats a failed handshake without a response as unanswered", () => {
    expect(warpHandshakeSeen("DEBUG peer - Received handshake response\n")).toBe(true)
    expect(warpHandshakeSeen("DEBUG peer - Sending handshake initiation\n")).toBe(false)
    expect(warpHandshakeUnanswered("DEBUG peer - Handshake did not complete after 5 seconds, retrying (try 2)\n")).toBe(
      true,
    )
    expect(
      warpHandshakeUnanswered(
        "DEBUG peer - Handshake did not complete after 5 seconds\nDEBUG peer - Received handshake response\n",
      ),
    ).toBe(false)
    expect(warpHandshakeUnanswered("DEBUG peer - Sending handshake initiation\n")).toBe(false)
  })

  test("treats a missed handshake as unanswered only after the retry grace window", () => {
    const missed = "DEBUG peer - Handshake did not complete after 5 seconds, retrying (try 2)\n"
    expect(warpHandshakeTimedOut(missed, 4_900)).toBe(false)
    expect(warpHandshakeTimedOut(missed, 5_001)).toBe(true)
    expect(
      warpHandshakeTimedOut(`${missed}DEBUG peer - Received handshake response\n`, 9_000),
    ).toBe(false)
    expect(warpHandshakeTimedOut("DEBUG peer - Sending handshake initiation\n", 9_000)).toBe(false)
  })

  test("detects wireproxy listener port conflicts from Unix and Windows text", () => {
    expect(portTaken("listen tcp 127.0.0.1:40001: bind: address already in use")).toBe(true)
    expect(
      portTaken("bind: Only one usage of each socket address (protocol/network address/port) is normally permitted."),
    ).toBe(true)
    expect(portTaken("Handshake did not complete after 5 seconds")).toBe(false)
  })

  test("renders loopback-only [http] and [Socks5] listeners with distinct ports and credentials", () => {
    const config = renderWireproxyConfig({
      profilePath: "/state/wgcf-profile.conf",
      httpPort: 41001,
      socksPort: 41002,
      httpUsername: "http-user",
      httpPassword: "http-pass",
      socksUsername: "socks-user",
      socksPassword: "socks-pass",
    })
    expect(config).toBe(
      [
        "WGConfig = /state/wgcf-profile.conf",
        "[http]",
        "BindAddress = 127.0.0.1:41001",
        "Username = http-user",
        "Password = http-pass",
        "[Socks5]",
        "BindAddress = 127.0.0.1:41002",
        "Username = socks-user",
        "Password = socks-pass",
        "",
      ].join("\n"),
    )
    expect(config).not.toContain("0.0.0.0")
    expect(config).not.toContain("::")
  })

  test("config test uses -n and never starts a SOCKS-only or daemonized tunnel", () => {
    expect(wireproxyTestArgs("/state/wireproxy.conf")).toEqual(["-c", "/state/wireproxy.conf", "-n"])
    expect(wireproxyTestArgs("/state/wireproxy.conf")).not.toContain("-s")
    expect(wireproxyTestArgs("/state/wireproxy.conf")).not.toContain("-d")
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).toEqual([
      "-c",
      "/state/wireproxy.conf",
      "-i",
      "127.0.0.1:41003",
    ])
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).not.toContain("-s")
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).not.toContain("-d")
    expect(WARP_VERSIONS).toEqual({ wireproxy: "1.1.3", wgcf: "2.3.1" })
  })

  test("randomCredential produces unique 24-character base64url tokens", () => {
    const tokens = new Set(Array.from({ length: 32 }, () => randomCredential()))
    expect(tokens.size).toBe(32)
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{24}$/)
    }
  })

  test("reports wgcf HTTPS interception without mislabeling it as a Cloudflare rate limit", () => {
    const detail =
      'failed to send request: Post "https://api.cloudflareclient.com/v0a4471/reg": http: server gave HTTP response to HTTPS client'
    const message = wgcfRegisterFailureMessage(1, detail)
    expect(message).toContain("wgcf register failed (1)")
    expect(message).toContain("plain HTTP response")
    expect(message).not.toMatch(/rate-limit/i)
    expect(wgcfRegisterFailureMessage(1, "HTTP 429 Too Many Requests")).toContain(
      "Cloudflare is rate-limiting registrations",
    )
  })
})

describe("WARP readiness and trace probes", () => {
  test("parseTrace reads ip and warp from CRLF or LF trace output", () => {
    expect(parseTrace("fl=1\nh=www.cloudflare.com\nip=203.0.113.7\nwarp=on\n")).toEqual({
      ip: "203.0.113.7",
      warp: "on",
    })
    expect(parseTrace("ip=198.51.100.2\r\nwarp=off\r\n")).toEqual({ ip: "198.51.100.2", warp: "off" })
    expect(parseTrace("")).toEqual({ ip: undefined, warp: undefined })
  })

  test("probeWarpReadyz requires HTTP 200 on loopback with proxy disabled", async () => {
    const calls: Array<{ url: string; init: Record<string, unknown> }> = []
    const ok = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init as Record<string, unknown> })
      return new Response("ok", { status: 200 })
    }) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, ok)).toBe(true)
    expect(calls[0]?.url).toBe("http://127.0.0.1:41003/readyz")
    expect(calls[0]?.init).toMatchObject({ proxy: false })

    const notReady = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, notReady)).toBe(false)

    const offline = (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, offline)).toBe(false)
  })

  test("probeWarpTrace requires warp=on and an exit IP through the HTTP proxy", async () => {
    const calls: Array<{ url: string; init: Record<string, unknown> }> = []
    const respond = (body: string, status = 200) =>
      (async (url: string, init?: RequestInit) => {
        calls.push({ url, init: init as Record<string, unknown> })
        return new Response(body, { status })
      }) as unknown as typeof fetch

    const proxy = "http://user:pass@127.0.0.1:41001"
    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=on\n"))).toEqual({
      ok: true,
      ip: "203.0.113.9",
      warpOn: true,
    })
    expect(calls[0]?.url).toBe("https://www.cloudflare.com/cdn-cgi/trace")
    expect(calls[0]?.init).toMatchObject({ proxy, redirect: "follow" })

    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=off\n"))).toEqual({
      ok: false,
      error: "Tunnel is up but Cloudflare reports warp=off",
      warp: "off",
      ip: "203.0.113.9",
    })
    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=plus\n"))).toMatchObject({
      ok: false,
      warp: "plus",
      ip: "203.0.113.9",
    })
    expect(await probeWarpTrace(proxy, 500, respond("warp=on\n"))).toEqual({
      ok: false,
      error: "Tunnel trace did not report an exit IP",
      warp: "on",
    })
    expect(await probeWarpTrace(proxy, 500, respond("error", 502))).toEqual({
      ok: false,
      error: "trace returned HTTP 502",
    })
    const offline = (async () => {
      throw new Error("proxy refused")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, offline)).toEqual({
      ok: false,
      error: "trace probe failed: proxy refused",
    })
    const timedOut = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, timedOut)).toEqual({
      ok: false,
      error: "trace probe timed out",
    })
    const timedOutMessage = (async () => {
      throw new Error("The operation timed out.")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, timedOutMessage)).toEqual({
      ok: false,
      error: "trace probe timed out",
    })
  })

  test("waitForWarpTrace retries transient failures until the tunnel carries warp=on traffic", async () => {
    let attempts = 0
    const flaky = (async () => {
      attempts += 1
      if (attempts < 3) return new Response("error", { status: 502 })
      return new Response("ip=203.0.113.12\nwarp=on\n", { status: 200 })
    }) as unknown as typeof fetch
    expect(
      await waitForWarpTrace("http://127.0.0.1:41001", 1_000, flaky, { retryDelayMs: 5, attemptTimeoutMs: 100 }),
    ).toEqual({ ok: true, ip: "203.0.113.12", warpOn: true })
    expect(attempts).toBe(3)

    const failing = (async () => new Response("error", { status: 502 })) as unknown as typeof fetch
    expect(
      await waitForWarpTrace("http://127.0.0.1:41001", 40, failing, { retryDelayMs: 5, attemptTimeoutMs: 20 }),
    ).toEqual({ ok: false, error: "trace returned HTTP 502" })
  })

  test("waitForWarpTrace logs attempts and stops promptly when cancelled", async () => {
    let attempts = 0
    const log: string[] = []
    const failing = (async () => {
      attempts += 1
      return new Response("error", { status: 502 })
    }) as unknown as typeof fetch
    expect(
      await waitForWarpTrace("http://127.0.0.1:41001", 500, failing, {
        retryDelayMs: 5,
        attemptTimeoutMs: 20,
        log: (line) => log.push(line),
        cancelled: () => attempts >= 2,
      }),
    ).toEqual({ ok: false, error: "trace probe cancelled" })
    expect(attempts).toBe(2)
    expect(log.some((line) => line.includes("[trace] start"))).toBeTrue()
    expect(log.some((line) => line.includes("[trace] attempt=2 failed error=trace returned HTTP 502"))).toBeTrue()
    expect(log.some((line) => line.includes("[trace] cancelled attempts=2"))).toBeTrue()
  })
})

describe("WARP rotation classification", () => {
  test.each([
    ["rotated", "203.0.113.10", "203.0.113.20"],
    ["same_ip", "203.0.113.10", "203.0.113.10"],
    ["rotated", "2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:6"],
    ["same_ip", "2a09:bac5:509:2e6::4a:6f", "2a09:bac5:509:2e6::4a:8e"],
    ["unverified", null, "203.0.113.20"],
    ["unverified", "203.0.113.10", null],
    ["unverified", undefined, undefined],
  ] as const)("classifies %s for %s -> %s", (expected, before, after) => {
    expect(warpRotationStatus(before, after)).toBe(expected)
  })

  test("rejects the same IPv6 /64, burned /64 prefixes, and burned IPv4 addresses", () => {
    const now = Date.UTC(2026, 11, 22, 10, 0, 0)
    try {
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:509:2e6::4a:8e", { now }),
      ).toMatchObject({ step: "same-ip" })
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:6", { now }),
      ).toBeUndefined()

      burnIp("2a09:bac5:50a:36e6::578:6", "quota limit", "warp", now)
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:99", { now }),
      ).toMatchObject({ step: "burned" })
      expect(
        warpIdentityRejection(null, "2a09:bac5:50a:36e6::578:99", { now }),
      ).toMatchObject({ step: "burned" })

      burnIp("203.0.113.9", "quota limit", "warp", now)
      expect(warpIdentityRejection("203.0.113.5", "203.0.113.9", { now })).toMatchObject({ step: "burned" })
    } finally {
      clearBurnedIps()
    }
  })
})

describe("WARP rotation failure honesty", () => {
  test("reports failed registration without claiming a new IP and keeps ip_before", async () => {
    const dir = path.join(hrazcodeDataDir(), "egress", "owner-fail", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy.exe")
    const fakeWgcf = path.join(root, "wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.HRAZCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.HRAZCODE_WGCF_BIN = fakeWgcf

    const outcome = await rotateWarp({
      owner: "owner-fail",
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      log: () => undefined,
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.step).toBe("register")
    expect(outcome.ip_before).toBe("203.0.113.55")
    expect(outcome.steps[0]).toBe("ip_before=203.0.113.55")
    expect(outcome.steps).toContain("register fresh wgcf identity")
    expect(outcome.steps).not.toContain("stop current tunnel")
    expect(outcome.steps.some((line) => line.startsWith("register failed step=register"))).toBe(true)
    expect(outcome.steps.some((line) => line.startsWith("ip_after="))).toBe(false)
    expect(outcome.error).toContain("wgcf register failed")
    expect(outcome.keptPrevious).toBeUndefined()
  })

  test("keeps the live tunnel running when fresh registration fails before rotation stops it", async () => {
    const dir = path.join(hrazcodeDataDir(), "egress", "owner-live", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy-live.exe")
    const fakeWgcf = path.join(root, "wgcf-live.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.HRAZCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.HRAZCODE_WGCF_BIN = fakeWgcf
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    })
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve())
        child.once("error", reject)
      })
      fs.writeFileSync(
        path.join(dir, "wireproxy.pid"),
        JSON.stringify({
          childPid: child.pid,
          command: fakeWireproxy,
          configPath: path.join(dir, "wireproxy.conf"),
        }),
      )
      const outcome = await rotateWarp({
        owner: "owner-live",
        ipBefore: "203.0.113.55",
        skipDependencies: true,
        log: () => undefined,
        readyTimeoutMs: 500,
        traceTimeoutMs: 500,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.keptPrevious).toBe(true)
      expect(outcome.tunnel).toBeUndefined()
      expect(outcome.steps).not.toContain("stop current tunnel")
      expect(() => process.kill(child.pid!, 0)).not.toThrow()
    } finally {
      try {
        child.kill()
      } catch {
        /* already exited */
      }
    }
  })

  test("rotation cancelled before registering stops immediately", async () => {
    const dir = path.join(hrazcodeDataDir(), "egress", "owner-cancel", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy-cancel.exe")
    const fakeWgcf = path.join(root, "wgcf-cancel.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.HRAZCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.HRAZCODE_WGCF_BIN = fakeWgcf

    const outcome = await rotateWarp({
      owner: "owner-cancel",
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      log: () => undefined,
      cancelled: () => true,
    })
    expect(outcome).toMatchObject({
      status: "failed",
      step: "cancelled",
      error: "WARP rotation was cancelled",
      ip_before: "203.0.113.55",
    })
    expect(outcome.steps).toEqual(["ip_before=203.0.113.55"])
  })
})

describe("WARP same-registration key rotation", () => {
  const accountToml = [
    "# saved account",
    'device_id = "device-123"',
    'access_token = "token-abc"',
    'private_key = "old-private-key"',
    "",
  ].join("\r\n")

  const savedAccountToml = accountToml

  const fakeResponse = (body: string, status = 200) =>
    new Response(body, { status, headers: { "content-type": "application/json" } })

  test("parses wgcf account fields from quoted and bare TOML values", () => {
    expect(parseWgcfAccount(accountToml)).toEqual({
      deviceId: "device-123",
      accessToken: "token-abc",
      privateKey: "old-private-key",
    })
    expect(
      parseWgcfAccount("device_id = bare-id\naccess_token = 'single-token'\nprivate_key = bare-key\n"),
    ).toEqual({
      deviceId: "bare-id",
      accessToken: "single-token",
      privateKey: "bare-key",
    })
    expect(parseWgcfAccount("device_id = \"only-device\"\n")).toBeUndefined()
    expect(parseWgcfAccount("")).toBeUndefined()
  })

  test("replaces only private_key while preserving CRLF, comments, and other values", () => {
    const updated = updateWgcfAccountPrivateKey(accountToml, "new-private-key")
    expect(updated).toBe(accountToml.replace('"old-private-key"', '"new-private-key"'))
    expect(updated).toContain("\r\n")
    expect(updated).toContain("# saved account")
    expect(parseWgcfAccount(updated!)?.deviceId).toBe("device-123")
    expect(updateWgcfAccountPrivateKey("device_id = \"x\"\r\n", "key")).toBeUndefined()
  })

  test("generates a valid X25519 key pair", () => {
    const pair = generateWireGuardKeyPair()
    const decode = (value: string) =>
      Buffer.from(value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), "base64url")
    expect(decode(pair.privateKey)).toHaveLength(32)
    expect(decode(pair.publicKey)).toHaveLength(32)
    const toBase64Url = (value: string) => value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
    const priv = createPrivateKey({
      key: {
        kty: "OKP",
        crv: "X25519",
        d: toBase64Url(pair.privateKey),
        x: toBase64Url(pair.publicKey),
      },
      format: "jwk",
    })
    const pub = createPublicKey(priv).export({ format: "jwk" }) as { x?: string }
    expect(Buffer.from(pub.x ?? "", "base64url").toString("base64")).toBe(pair.publicKey)
    expect(generateWireGuardKeyPair().privateKey).not.toBe(pair.privateKey)
  })

  test("PATCHes the existing device registration and updates the saved account", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return fakeResponse(JSON.stringify({ success: true, result: {} }))
    }) as unknown as typeof fetch
    const logs: string[] = []
    const result = await rotateWgcfAccountKey(accountToml, {
      fetchImpl,
      log: (line) => logs.push(line),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected rotation to succeed")
    expect(result.privateKey).not.toBe("old-private-key")
    expect(result.accountText).toBe(accountToml.replace('"old-private-key"', `"${result.privateKey}"`))
    expect(result.accountText).toContain("\r\n")
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://api.cloudflareclient.com/${WGCF_API_VERSION}/reg/device-123`)
    expect(calls[0]!.init?.method).toBe("PATCH")
    const headers = new Headers(calls[0]!.init?.headers)
    expect(headers.get("authorization")).toBe("Bearer token-abc")
    expect(headers.get("user-agent")).toBe("1.1.1.1/6.38.9-5641 (Android 16.0.0)")
    expect(headers.get("cf-client-version")).toBe("a-6.38.9-5641")
    expect(headers.get("content-type")).toBe("application/json")
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      key: result.publicKey,
      key_type: "curve25519",
      tunnel_type: "wireguard",
    })
    expect(logs.some((line) => line.includes("PATCH device key"))).toBe(true)
  })

  test("leaves the account unchanged and reports the failure on HTTP errors or rejections", async () => {
    const httpFailure = (async () => fakeResponse("device not found", 404)) as unknown as typeof fetch
    const failed = await rotateWgcfAccountKey(accountToml, { fetchImpl: httpFailure })
    expect(failed).toMatchObject({ ok: false, step: "key-rotate" })
    if (failed.ok) throw new Error("expected failure")
    expect(failed.error).toContain("HTTP 404")
    expect("accountText" in failed).toBe(false)

    const rejected = (async () =>
      fakeResponse(JSON.stringify({ success: false, errors: [{ message: "bad key" }] }), 200)) as unknown as typeof fetch
    const rejectedResult = await rotateWgcfAccountKey(accountToml, { fetchImpl: rejected })
    expect(rejectedResult).toMatchObject({ ok: false, step: "key-rotate" })
    if (!rejectedResult.ok) expect(rejectedResult.error).toContain("rejected")
  })

  test("rejects malformed accounts and pre-cancelled calls without issuing a request", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return fakeResponse("{}")
    }) as unknown as typeof fetch

    const missing = await rotateWgcfAccountKey("device_id = \"only\"\r\n", { fetchImpl })
    expect(missing).toMatchObject({ ok: false, step: "key-rotate" })
    const cancelled = await rotateWgcfAccountKey(accountToml, {
      fetchImpl,
      cancelled: () => true,
    })
    expect(cancelled).toMatchObject({ ok: false, step: "cancelled", retryable: true })
    expect(calls).toBe(0)
  })

  test("tries more rotation endpoints than the normal setup budget", () => {
    expect(ROTATION_ENDPOINT_ATTEMPTS).toBe(8)
  })

  const writeFakeBinaries = (dir: string, tag: string) => {
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, `wireproxy-${tag}.exe`)
    const fakeWgcf = path.join(root, `wgcf-${tag}.exe`)
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.HRAZCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.HRAZCODE_WGCF_BIN = fakeWgcf
    return { fakeWireproxy, fakeWgcf }
  }

  test("falls back to fresh registration when key rotation fails without stopping or mutating state", async () => {
    const owner = "owner-rekey-api-fail"
    const dir = path.join(hrazcodeDataDir(), "egress", owner, "warp")
    fs.rmSync(dir, { recursive: true, force: true })
    writeFakeBinaries(dir, "rekey-api-fail")
    const profile = "[Interface]\nPrivateKey = old-private-key\n\n[Peer]\nEndpoint = 162.159.192.1:2408\n"
    fs.writeFileSync(path.join(dir, "wgcf-account.toml"), savedAccountToml)
    fs.writeFileSync(path.join(dir, "wgcf-profile.conf"), profile)
    let fetchCalls = 0
    const keyRotateFetch = (async () => {
      fetchCalls += 1
      return fakeResponse("keep out", 403)
    }) as unknown as typeof fetch

    const outcome = await rotateWarp({
      owner,
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      keyRotateFetch,
      log: () => undefined,
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(fetchCalls).toBe(1)
    expect(outcome.steps).toContain("rotate wgcf device key")
    expect(outcome.steps.some((line) => line.includes("device key rotation failed step=key-rotate"))).toBe(true)
    expect(outcome.steps).toContain("register fresh wgcf identity")
    expect(outcome.steps).not.toContain("stop current tunnel")
    expect(outcome.keptPrevious).toBeUndefined()
    expect(fs.readFileSync(path.join(dir, "wgcf-account.toml"), "utf8")).toBe(savedAccountToml)
    expect(fs.readFileSync(path.join(dir, "wgcf-profile.conf"), "utf8")).toBe(profile)
    for (const name of [
      "wgcf-account.rotate.toml",
      "wgcf-profile.rotate.conf",
      "wgcf-account.fresh.toml",
      "wgcf-profile.fresh.conf",
    ]) {
      expect(fs.existsSync(path.join(dir, name)), name).toBe(false)
    }
  })

  test("does not promote a rotated key when the generated profile cannot be verified", async () => {
    const owner = "owner-rekey-generate-fail"
    const dir = path.join(hrazcodeDataDir(), "egress", owner, "warp")
    fs.rmSync(dir, { recursive: true, force: true })
    writeFakeBinaries(dir, "rekey-generate-fail")
    const profile = "[Interface]\nPrivateKey = old-private-key\n\n[Peer]\nEndpoint = 162.159.192.1:2408\n"
    fs.writeFileSync(path.join(dir, "wgcf-account.toml"), savedAccountToml)
    fs.writeFileSync(path.join(dir, "wgcf-profile.conf"), profile)
    let fetchCalls = 0
    const keyRotateFetch = (async () => {
      fetchCalls += 1
      return fakeResponse(JSON.stringify({ success: true }))
    }) as unknown as typeof fetch

    const outcome = await rotateWarp({
      owner,
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      keyRotateFetch,
      log: () => undefined,
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(fetchCalls).toBe(1)
    expect(outcome.steps).toContain("rotate wgcf device key")
    expect(outcome.steps.some((line) => line.includes("rotated profile generation failed"))).toBe(true)
    expect(outcome.steps).not.toContain("stop current tunnel")
    expect(fs.readFileSync(path.join(dir, "wgcf-account.toml"), "utf8")).toBe(savedAccountToml)
    expect(fs.readFileSync(path.join(dir, "wgcf-profile.conf"), "utf8")).toBe(profile)
    expect(fs.existsSync(path.join(dir, "wgcf-account.rotate.toml"))).toBe(false)
    expect(fs.existsSync(path.join(dir, "wgcf-profile.rotate.conf"))).toBe(false)
  })

  test("skips native key rotation when an upstream proxy is configured", async () => {
    const owner = "owner-rekey-upstream-proxy"
    const dir = path.join(hrazcodeDataDir(), "egress", owner, "warp")
    fs.rmSync(dir, { recursive: true, force: true })
    writeFakeBinaries(dir, "rekey-upstream-proxy")
    process.env.HRAZCODE_WARP_UPSTREAM_PROXY = "http://127.0.0.1:8080"
    fs.writeFileSync(path.join(dir, "wgcf-account.toml"), savedAccountToml)
    fs.writeFileSync(path.join(dir, "wgcf-profile.conf"), "[Interface]\n[Peer]\nEndpoint = 162.159.192.1:2408\n")
    let fetchCalls = 0
    const keyRotateFetch = (async () => {
      fetchCalls += 1
      return fakeResponse(JSON.stringify({ success: true }))
    }) as unknown as typeof fetch
    const logs: string[] = []

    const outcome = await rotateWarp({
      owner,
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      keyRotateFetch,
      log: (line) => logs.push(line),
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    expect(fetchCalls).toBe(0)
    expect(outcome.steps).not.toContain("rotate wgcf device key")
    expect(outcome.steps).toContain("register fresh wgcf identity")
    expect(logs.some((line) => line.includes("skipping in-place key rotation"))).toBe(true)
  })
})

describe("restored WARP rotation outcome", () => {
  const tunnel = (exitIp: string) =>
    ({
      dir: "/state",
      configPath: "/state/wireproxy.conf",
      pidFile: "/state/wireproxy.pid",
      logPath: "/state/wireproxy.log",
      httpPort: 41001,
      socksPort: 41002,
      healthPort: 41003,
      username: "u:p",
      password: "p",
      httpUrl: "http://u:p@127.0.0.1:41001",
      socksUrl: "socks5://u:p@127.0.0.1:41002",
      exitIp,
    }) as const

  test("a restored previous profile on a fresh identity counts as a successful rotation", () => {
    const outcome = restoredWarpRotation(
      "2a09:bac5:509:2e6::4a:6f",
      tunnel("2a09:bac5:50c:1937::283:17") as never,
      { step: "burned", error: "fresh profile landed on a burned prefix" },
      undefined,
      [],
      undefined,
    )
    expect(outcome).toMatchObject({
      status: "rotated",
      ip_before: "2a09:bac5:509:2e6::4a:6f",
      ip_after: "2a09:bac5:50c:1937::283:17",
    })
    expect(outcome.steps).toContain("previous restored ip=2a09:bac5:50c:1937::283:17")
    expect(outcome.steps).toContain("previous profile has a fresh identity")
    expect(outcome.steps).toContain("ip_after=2a09:bac5:50c:1937::283:17")
  })

  test("a restored previous profile on the same or a burned identity keeps the tunnel and reports failure", () => {
    const rejection = {
      step: "same-ip" as const,
      error: "WARP returned the same egress IPv6 /64 prefix (2a09:bac5:509:2e6::) as before rotation.",
    }
    const outcome = restoredWarpRotation(
      "2a09:bac5:509:2e6::4a:6f",
      tunnel("2a09:bac5:509:2e6::4a:8e") as never,
      { step: "burned", error: "fresh profile landed on a burned prefix" },
      120_000,
      [],
      rejection,
    )
    expect(outcome).toMatchObject({
      status: "failed",
      step: "burned",
      keptPrevious: true,
      retryAfterMs: 120_000,
      ip_before: "2a09:bac5:509:2e6::4a:6f",
      tunnel: { exitIp: "2a09:bac5:509:2e6::4a:8e" },
    })
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.error).toContain("previous WARP connection is still on")
    expect(outcome.steps).toContain("previous restored ip=2a09:bac5:509:2e6::4a:8e")
    expect(outcome.steps).not.toContain("previous profile has a fresh identity")
  })
})

describe("WARP cancellation and endpoint continuity", () => {
  test("waitForWarpTrace stops before probing when already cancelled", async () => {
    let fetchCalls = 0
    const fetchImpl = (async () => {
      fetchCalls += 1
      return new Response("ip=203.0.113.12\nwarp=on\n", { status: 200 })
    }) as unknown as typeof fetch
    const result = await waitForWarpTrace("http://127.0.0.1:41001", 1_000, fetchImpl, {
      retryDelayMs: 5,
      attemptTimeoutMs: 100,
      cancelled: () => true,
    })
    expect(result).toEqual({ ok: false, error: "trace probe was cancelled" })
    expect(fetchCalls).toBe(0)
  })

  test("waitForWarpTrace reports cancellation when cancelled during an in-flight probe", async () => {
    let cancelled = false
    let attempts = 0
    let releaseProbe!: (response: Response) => void
    let probeStarted!: () => void
    const started = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    const fetchImpl = (async () => {
      attempts += 1
      probeStarted()
      return await new Promise<Response>((resolve) => {
        releaseProbe = resolve
      })
    }) as unknown as typeof fetch

    const pending = waitForWarpTrace("http://127.0.0.1:41001", 5_000, fetchImpl, {
      retryDelayMs: 5,
      attemptTimeoutMs: 2_000,
      cancelled: () => cancelled,
    })
    await started
    cancelled = true
    releaseProbe(new Response("error", { status: 502 }))
    expect(await pending).toEqual({ ok: false, error: "trace probe was cancelled" })
    expect(attempts).toBe(1)
  })

  test("setupWarp returns cancelled before spawning wgcf when cancelled up front", async () => {
    const dir = path.join(root, "early-cancel")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(dir, "wireproxy.exe")
    const fakeWgcf = path.join(dir, "wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.HRAZCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.HRAZCODE_WGCF_BIN = fakeWgcf
    const logs: string[] = []

    const result = await setupWarp({
      owner: "cancel-early",
      skipDependencies: true,
      cancelled: () => true,
      log: (line) => logs.push(line),
    })
    expect(result).toEqual({ ok: false, step: "cancelled", error: "WARP setup was cancelled" })
    expect(logs.some((line) => line.includes("wgcf"))).toBe(false)
  })

  test("setupWarp tries every remaining endpoint when the wireproxy config test fails", async () => {
    const owner = "owner-config-test"
    const dir = path.join(hrazcodeDataDir(), "egress", owner, "warp")
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(dir, "wireproxy.exe")
    const fakeWgcf = path.join(dir, "wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    const savedProfile = "[Interface]\nEndpoint = 198.51.100.7:2408\n"
    const savedAccount = 'device_id = "saved"\n'
    fs.writeFileSync(path.join(dir, "wgcf-profile.conf"), savedProfile)
    fs.writeFileSync(path.join(dir, "wgcf-account.toml"), savedAccount)
    process.env.HRAZCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.HRAZCODE_WGCF_BIN = fakeWgcf
    process.env.HRAZCODE_WARP_ENDPOINTS = "198.51.100.8:2408"
    const logs: string[] = []

    const result = await setupWarp({
      owner,
      skipDependencies: true,
      endpoint: "198.51.100.6:2408",
      log: (line) => logs.push(line),
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected setup failure")
    expect(result.step).toBe("config-test")
    expect(result.error).toContain("wireproxy config test failed")
    expect(logs.some((line) => line.includes("endpoint=198.51.100.6:2408 attempt=1/3"))).toBe(true)
    expect(logs.some((line) => line.includes("endpoint=198.51.100.7:2408 attempt=2/3"))).toBe(true)
    expect(logs.some((line) => line.includes("endpoint=198.51.100.8:2408 attempt=3/3"))).toBe(true)
    expect(fs.existsSync(path.join(dir, "wgcf-account.fresh.toml"))).toBe(false)
    expect(fs.existsSync(path.join(dir, "wgcf-profile.fresh.conf"))).toBe(false)
    expect(fs.readFileSync(path.join(dir, "wgcf-profile.conf"), "utf8")).toBe(savedProfile)
    expect(fs.readFileSync(path.join(dir, "wgcf-account.toml"), "utf8")).toBe(savedAccount)
  })
})
