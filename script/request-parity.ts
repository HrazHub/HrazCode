#!/usr/bin/env bun
// Request-parity harness entry point.
//
// Runs one identical prompt/model through the real core request path for stock
// OpenCode and HrazCode Direct, captures both final wire requests at a local
// loopback endpoint, and prints the parity report as JSON. The checked-in
// golden snapshot lives at script/fixtures/request-parity-stock.json.
import { runRequestParity, writeStockFixture } from "../packages/core/test/request-parity"

const args = new Set(process.argv.slice(2))
const report = await runRequestParity()

if (args.has("--write-fixture")) writeStockFixture(report)
if (!report.fixtureMatches && !args.has("--write-fixture")) {
  report.parity && process.stderr.write(`request-parity: fixture mismatch at ${report.fixturePath}\n`)
}

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)

if (!report.parity.ok) {
  process.stderr.write("request-parity: stock and HrazCode Direct requests diverged\n")
  process.exitCode = 1
} else if (!report.fixtureMatches && !args.has("--write-fixture")) {
  process.stderr.write("request-parity: stock request no longer matches the checked-in fixture\n")
  process.exitCode = 1
}
