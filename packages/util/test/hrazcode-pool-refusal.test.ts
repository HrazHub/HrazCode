import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { poolKindLabel, poolRefusalPath, readPoolRefusal, recordPoolRefusal } from "@opencode/util/hrazcode-pool-refusal"

let root = ""

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-pool-refusal-test-"))
})

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true })
})

describe("pool refusal ledger", () => {
  test("round-trips the latest refusal without storing a response body", () => {
    recordPoolRefusal(
      {
        at: 1_700_000_000_000,
        type: "provider.shared-pool-limit",
        providerID: "opencode",
        modelID: "big-pickle",
        pool: "shared-anonymous",
        status: 429,
        retryAfterMs: 3_600_000,
        resetAt: 1_700_003_600_000,
        egress: "direct",
        message: "Free pool for opencode/big-pickle refused this request",
      },
      root,
    )

    expect(readPoolRefusal(root)).toEqual({
      at: 1_700_000_000_000,
      type: "provider.shared-pool-limit",
      providerID: "opencode",
      modelID: "big-pickle",
      pool: "shared-anonymous",
      status: 429,
      retryAfterMs: 3_600_000,
      resetAt: 1_700_003_600_000,
      egress: "direct",
      message: "Free pool for opencode/big-pickle refused this request",
    })
    const stored = fs.readFileSync(poolRefusalPath(root), "utf8")
    expect(stored).not.toContain("body")
  })

  test("ignores missing, corrupt, and unknown pool entries", () => {
    expect(readPoolRefusal(root)).toBeUndefined()
    fs.mkdirSync(path.dirname(poolRefusalPath(root)), { recursive: true })
    fs.writeFileSync(poolRefusalPath(root), "{ nope", "utf8")
    expect(readPoolRefusal(root)).toBeUndefined()
    fs.writeFileSync(
      poolRefusalPath(root),
      JSON.stringify({ at: 1, type: "provider.shared-pool-limit", pool: "other", message: "x" }),
      "utf8",
    )
    expect(readPoolRefusal(root)).toBeUndefined()
  })

  test("labels every pool kind distinctly", () => {
    expect(poolKindLabel("shared-anonymous")).toBe("shared anonymous pool")
    expect(poolKindLabel("account")).toBe("account pool")
    expect(poolKindLabel("kilo-free")).toBe("Kilo Free")
  })
})
