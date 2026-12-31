import {
  autoResetActivity,
  clearAutoResetActivity,
  type AutoResetActivityEntry,
} from "@opencode/util/hrazcode-auto-reset-history"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, discover, fetchJson, write, type Target } from "./shared"

function isActivityEntry(value: unknown): value is AutoResetActivityEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.at === "number" &&
    typeof entry.rotate === "string" &&
    typeof entry.reason === "string" &&
    typeof entry.rounds === "number" &&
    typeof entry.prompt === "boolean" &&
    Array.isArray(entry.triggers) &&
    Array.isArray(entry.participants)
  )
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

export function renderAutoResetActivity(entries: readonly AutoResetActivityEntry[]): string {
  if (entries.length === 0) return "(no auto-reset activity recorded yet)"
  const lines = [
    `Auto-reset activity (${entries.length} recent ${entries.length === 1 ? "wave" : "waves"})`,
  ]
  for (const entry of entries) {
    const parts = [
      new Date(entry.at).toLocaleString(),
      entry.prompt ? "prompted" : "skipped",
      `triggers=${entry.triggers.join(",") || "none"}`,
      `participants=${entry.participants.join(",") || "none"}`,
      `rotate=${entry.rotate}`,
      `egress=${entry.egress?.status ?? "skipped"}`,
      `probe=${entry.probe ?? "none"}`,
      `rounds=${entry.rounds}`,
      `reason=${entry.reason}`,
    ]
    if (entry.egress?.step) parts.push(`step=${oneLine(entry.egress.step)}`)
    if (entry.egress?.error) parts.push(`error=${oneLine(entry.egress.error)}`)
    if (entry.failed && entry.failed.length > 0) parts.push(`failed=${entry.failed.join(",")}`)
    lines.push("  " + parts.join(" · "))
  }
  return lines.join(EOL)
}

async function remoteActivity(target: Target, path: string, method: "GET" | "POST"): Promise<AutoResetActivityEntry[]> {
  const { status, body } = await fetchJson(target, path, { method })
  if (status !== 200 || body.ok !== true || !Array.isArray(body.entries)) {
    throw new Error(`Auto-reset request failed (HTTP ${status})`)
  }
  const entries = body.entries.filter(isActivityEntry)
  return entries
}

const handler = Effect.fn("cli.egress.autoReset")(function* (
  input: Runtime.Input<typeof Commands.commands.egress.commands["auto-reset"]>,
) {
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit)))
  const target = yield* discover()
  const entries = target
    ? yield* attempt(() =>
        input.clear
          ? remoteActivity(target, "/_hrazcode/egress/auto-reset/clear", "POST")
          : remoteActivity(target, `/_hrazcode/egress/auto-reset?limit=${limit}`, "GET"),
      )
    : (() => {
        if (input.clear) clearAutoResetActivity()
        return autoResetActivity(limit)
      })()

  if (input.json) {
    write(JSON.stringify({ ok: true, server: target?.url ?? null, entries }, null, 2))
    return
  }
  write(renderAutoResetActivity(entries))
  if (input.clear) write("Auto-reset activity cleared.")
})

export default Runtime.handler(Commands.commands.egress.commands["auto-reset"], (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
