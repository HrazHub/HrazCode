import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { bundledDepsEnv } from "./bundled-deps-env"

const root = mkdtempSync(path.join(tmpdir(), "opencode-bundled-deps-env-"))

afterAll(() => rmSync(root, { recursive: true, force: true }))

function stage(base: string, files: readonly string[]) {
  for (const file of files) {
    const target = path.join(base, ...file.split("/"))
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, "")
  }
}

describe("bundled deps env", () => {
  test.each([
    {
      platform: "win32" as const,
      suffix: ".exe",
    },
    {
      platform: "linux" as const,
      suffix: "",
    },
  ])("maps every bundled binary for $platform", ({ platform, suffix }) => {
    const base = path.join(root, platform)
    stage(base, [
      `deps/impersonate/curl-impersonate${suffix}`,
      `deps/warp/wireproxy${suffix}`,
      `deps/warp/wgcf${suffix}`,
      `deps/warp/usque${suffix}`,
      `deps/tor/tor${suffix}`,
    ])

    expect(bundledDepsEnv([path.join(base, "deps")], {}, platform)).toEqual({
      HRAZCODE_CURL_IMPERSONATE: path.join(base, "deps", "impersonate", `curl-impersonate${suffix}`),
      HRAZCODE_WIREPROXY_BIN: path.join(base, "deps", "warp", `wireproxy${suffix}`),
      HRAZCODE_WGCF_BIN: path.join(base, "deps", "warp", `wgcf${suffix}`),
      HRAZCODE_USQUE_BIN: path.join(base, "deps", "warp", `usque${suffix}`),
      HRAZCODE_TOR_BIN: path.join(base, "deps", "tor", `tor${suffix}`),
    })
  })

  test("uses the first root that has the binary and skips missing ones", () => {
    const first = path.join(root, "first")
    const second = path.join(root, "second")
    stage(first, ["deps/impersonate/curl-impersonate.exe"])
    stage(second, ["deps/impersonate/curl-impersonate.exe", "deps/tor/tor.exe"])

    expect(bundledDepsEnv([path.join(first, "deps"), path.join(second, "deps")], {}, "win32")).toEqual({
      HRAZCODE_CURL_IMPERSONATE: path.join(first, "deps", "impersonate", "curl-impersonate.exe"),
      HRAZCODE_TOR_BIN: path.join(second, "deps", "tor", "tor.exe"),
    })
  })

  test("preserves inherited overrides including an empty impersonate value", () => {
    const base = path.join(root, "overrides")
    stage(base, [
      "deps/impersonate/curl-impersonate.exe",
      "deps/warp/wireproxy.exe",
      "deps/warp/wgcf.exe",
      "deps/warp/usque.exe",
      "deps/tor/tor.exe",
    ])

    expect(
      bundledDepsEnv(
        [path.join(base, "deps")],
        {
          HRAZCODE_CURL_IMPERSONATE: "",
          HRAZCODE_WIREPROXY_BIN: "custom-wireproxy.exe",
        },
        "win32",
      ),
    ).toEqual({
      HRAZCODE_WGCF_BIN: path.join(base, "deps", "warp", "wgcf.exe"),
      HRAZCODE_USQUE_BIN: path.join(base, "deps", "warp", "usque.exe"),
      HRAZCODE_TOR_BIN: path.join(base, "deps", "tor", "tor.exe"),
    })
  })
})
