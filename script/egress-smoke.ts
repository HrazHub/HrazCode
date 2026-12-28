#!/usr/bin/env bun
// Gated real-binary smoke for the network helpers.
//
// Nothing runs unless HRAZCODE_EGRESS_SMOKE=1. It resolves the helpers for the
// selected egress mode, executes each binary's version/help probe, and reports
// JSON so release checks can archive the result. Optional stages:
//   HRAZCODE_EGRESS_SMOKE_CLI=1     run `hrazcode doctor --json` and `egress status --json`
//   HRAZCODE_EGRESS_SMOKE_LIVE=1    also run `egress test` (prints the tunnel exit IP)
//   HRAZCODE_EGRESS_SMOKE_ROTATE=1  also run `egress rotate` (changes the tunnel identity)
import { spawnSync } from "node:child_process"
import path from "node:path"
import { inspect, torTransportBinaryStatus } from "../packages/util/src/hrazcode-dependencies"
import * as HrazcodeSettings from "../packages/util/src/hrazcode-settings"

const enabled = process.env.HRAZCODE_EGRESS_SMOKE === "1"
if (!enabled) {
  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        skipped: true,
        reason: "Set HRAZCODE_EGRESS_SMOKE=1 to run the real-binary egress smoke.",
      },
      null,
      2,
    ) + "\n",
  )
  process.exit(0)
}

const settings = HrazcodeSettings.resolved()
const mode = settings.egress
const protocol = settings.warpProtocol
const required =
  mode === "tor"
    ? ["tor"]
    : mode === "warp"
      ? protocol === "wireguard"
        ? ["wireproxy", "wgcf"]
        : ["usque"]
      : []
const dependencyReport = inspect().dependencies
const byName = new Map(dependencyReport.map((dependency) => [dependency.name.toLowerCase(), dependency]))

const probes: Array<{ name: string; path?: string; ok: boolean; output?: string }> = []
for (const id of required) {
  const dependency = byName.get(id === "tor" ? "tor" : id)
  if (!dependency?.installed || !dependency.path) {
    probes.push({ name: id, ok: false, output: dependency?.detail ?? "not installed" })
    continue
  }
  const result = spawnSync(dependency.path, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  })
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? ""
  const ok = result.error === undefined && (result.status === 0 || output.length > 0)
  probes.push({ name: id, path: dependency.path, ok, output: output || result.error?.message })
}

const bridges = mode === "tor" ? settings.torBridges : []
const bridgeTransports = [
  ...new Set(bridges.map((line) => line.trim().split(/\s+/)[0] ?? "").filter((value) => value.length > 0)),
]
const transportStatus = torTransportBinaryStatus()
const bridgeProbes = bridgeTransports.map((transport) => ({
  transport,
  ok: transportStatus[transport]?.found === true,
  path: transportStatus[transport]?.path,
}))

type CliCheck = { command: string; ok: boolean; exitCode: number | null; output: string }
const cliChecks: CliCheck[] = []
const cliEntry = path.resolve(import.meta.dir, "../packages/cli/src/index.ts")
const runCli = (args: string[]) => {
  const result = spawnSync(process.execPath, ["run", cliEntry, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    env: { ...process.env, OPENCODE_CLI_NO_TELEMETRY: "1" },
  })
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
  cliChecks.push({
    command: `hrazcode ${args.join(" ")}`,
    ok: result.error === undefined && result.status === 0,
    exitCode: result.status,
    output: output.slice(-2000),
  })
}

if (process.env.HRAZCODE_EGRESS_SMOKE_CLI === "1") {
  runCli(["doctor", "--json"])
  runCli(["egress", "status", "--json"])
}
if (process.env.HRAZCODE_EGRESS_SMOKE_LIVE === "1") runCli(["egress", "test"])
if (process.env.HRAZCODE_EGRESS_SMOKE_ROTATE === "1") runCli(["egress", "rotate"])

const ok =
  probes.every((probe) => probe.ok) &&
  bridgeProbes.every((probe) => probe.ok) &&
  cliChecks.every((check) => check.ok)

process.stdout.write(
  JSON.stringify(
    {
      ok,
      skipped: false,
      platform: process.platform,
      arch: process.arch,
      mode,
      protocol: mode === "warp" ? protocol : undefined,
      required,
      probes,
      bridges: { count: bridges.length, transports: bridgeProbes },
      cli: cliChecks,
    },
    null,
    2,
  ) + "\n",
)
if (!ok) process.exitCode = 1
