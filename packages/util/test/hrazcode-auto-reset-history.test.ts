import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  MAX_AUTO_RESET_ACTIVITY,
  autoResetActivity,
  autoResetHistoryPath,
  clearAutoResetActivity,
  recordAutoResetActivity,
} from "../src/hrazcode-auto-reset-history.js"

const savedData = process.env.XDG_DATA_HOME
const tempDirs: string[] = []

function isolate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-auto-reset-history-test-"))
  tempDirs.push(dir)
  process.env.XDG_DATA_HOME = dir
  return dir
}

afterEach(() => {
  if (savedData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedData
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("persisted auto-reset activity", () => {
  test("records waves newest-first and caps the file at 100 entries", () => {
    const dir = isolate()
    expect(autoResetHistoryPath()).toBe(path.join(dir, "opencode", "hrazcode", "auto-reset", "history.json"))
    expect(autoResetActivity()).toEqual([])

    const now = 1_700_000_000_000
    for (let i = 0; i < MAX_AUTO_RESET_ACTIVITY + 5; i++) {
      recordAutoResetActivity(
        {
          at: now + i,
          triggers: [`ses_${i}`],
          rotate: "warp",
          egress: { status: "rotated", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2" },
          probe: "ok",
          rounds: 1,
          prompt: true,
          reason: "probe-ok",
          participants: [`ses_${i}`],
        },
        now + i,
      )
    }
    const all = autoResetActivity(200)
    expect(all).toHaveLength(MAX_AUTO_RESET_ACTIVITY)
    expect(all[0]?.at).toBe(now + MAX_AUTO_RESET_ACTIVITY + 4)
    expect(all.at(-1)?.at).toBe(now + 5)
    expect(autoResetActivity(3).map((entry) => entry.at)).toEqual([
      now + MAX_AUTO_RESET_ACTIVITY + 4,
      now + MAX_AUTO_RESET_ACTIVITY + 3,
      now + MAX_AUTO_RESET_ACTIVITY + 2,
    ])
    expect(autoResetActivity(0)).toHaveLength(1)
    expect(autoResetActivity(Number.NaN)).toHaveLength(50)
  })

  test("sanitizes corrupt, oversized, and malformed entries and survives an unreadable file", () => {
    isolate()
    const file = autoResetHistoryPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "not json", "utf8")
    expect(autoResetActivity()).toEqual([])

    fs.writeFileSync(
      file,
      JSON.stringify({
        entries: [
          {
            at: 10.9,
            triggers: ["ses_a", "ses_a", "  ", 42, "ses_b"],
            rotate: "warp",
            egress: { status: "failed", ipBefore: null, ipAfter: null, step: "rate-limit", error: "x".repeat(5000) },
            probe: "none",
            rounds: 2.7,
            prompt: false,
            reason: "rotation-failed:rate-limit",
            participants: [],
            failed: ["ses_b", "ses_b"],
          },
          { at: "bad", reason: "probe-ok" },
          { at: 5, reason: "   " },
          { at: 4, triggers: "not-an-array", reason: "rotation-skipped", rounds: -3 },
          null,
          "entry",
        ],
      }),
      "utf8",
    )
    const entries = autoResetActivity()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      at: 10,
      triggers: ["ses_a", "ses_b"],
      rotate: "warp",
      egress: { status: "failed", step: "rate-limit" },
      rounds: 2,
      prompt: false,
      reason: "rotation-failed:rate-limit",
      participants: [],
      failed: ["ses_b"],
    })
    expect(entries[0]!.egress!.error!.length).toBe(2048)
    expect(entries[1]).toEqual({
      at: 4,
      triggers: [],
      rotate: "none",
      rounds: 0,
      prompt: false,
      reason: "rotation-skipped",
      participants: [],
    })
  })

  test("clear removes saved activity and write failures leave existing entries intact", () => {
    isolate()
    const now = 1_700_000_000_000
    recordAutoResetActivity(
      {
        at: now,
        triggers: ["ses_1"],
        rotate: "none",
        rounds: 0,
        prompt: false,
        reason: "rotation-skipped",
        participants: [],
      },
      now,
    )
    expect(autoResetActivity()).toHaveLength(1)
    clearAutoResetActivity()
    expect(autoResetActivity()).toEqual([])
    expect(JSON.parse(fs.readFileSync(autoResetHistoryPath(), "utf8"))).toEqual({ entries: [] })
  })
})
