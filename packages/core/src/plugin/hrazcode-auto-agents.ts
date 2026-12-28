export * as HrazcodeAutoAgentsPlugin from "./hrazcode-auto-agents.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect } from "effect"
import * as path from "node:path"
import { Location } from "../location.js"
import { HrazcodeAbliterated } from "../hrazcode-abliterated.js"

// HrazCode auto-agents: re-reads AGENTS.md from the active workspace on every
// model request and appends it to the system prompt. Belt-and-braces on top of
// the existing ConfigInstructionPlugin → InstructionDiscovery pipeline.
//
// Why we add this on top of the existing path:
//   `session/compaction.ts:209` tells the summarizer to leave out "repository
//   conventions, instruction files such as AGENTS.md" and relies on "the next
//   agent receives current versions of all of these separately." That separate
//   delivery is the Instructions system, which merges many sources (global,
//   remote, config glob patterns) through diff rendering: when the file hasn't
//   changed since the last request, the renderer may send only a diff, or
//   nothing at all. After compaction the model has no textual record of the
//   previous rendering, so a "no changes" diff reads as "no instructions".
//   This plugin removes that risk: every request carries the full AGENTS.md
//   content as its own system part, tagged so the model knows where it came
//   from and that it was reloaded fresh.
//
// Behaviour:
//   - Reads <workspace>/AGENTS.md on every hook fire.
//   - Appends to `event.system` only when the file exists and is non-empty.
//   - Failures are logged and swallowed — the request still goes out, we never
//     want to block a step on a missing AGENTS.md or broken injection.
//   - Hooks: `context` (every normal step), `compaction` (the summary step
//     itself), `generate` (one-off generate calls). Title generation skipped —
//     titles don't need project instructions.

export const Plugin = define({
  id: "hrazcode.prompt.auto-agents",
  effect: Effect.fn("HrazcodeAutoAgentsPlugin")(function* (ctx) {
    const location = yield* Location.Service

    const isProjectAgents = (value: string) => {
      if (!value) return false
      if (path.basename(value).toLowerCase() !== "agents.md") return false
      const resolved = path.resolve(value)
      return (
        FSUtil.contains(location.project.directory, resolved) ||
        FSUtil.contains(location.project.canonical, resolved)
      )
    }

    // Discovery renders every AGENTS.md as a "Instructions from: <path>" block
    // separated by blank lines. When Auto JB replaces project instructions the
    // stock discovery source stays enabled, so strip only the project blocks
    // from both the rendered text and its per-source metadata.
    const stripProjectAgents = (text: string) => {
      const header = /^Instructions from: ([^\r\n]*)\r?$/gm
      const matches: Array<{ start: number; path: string }> = []
      for (let match = header.exec(text); match; match = header.exec(text)) {
        matches.push({ start: match.index, path: (match[1] ?? "").trim() })
      }
      if (matches.length === 0) return text
      const kept: string[] = []
      const prefix = text.slice(0, matches[0]!.start).replace(/\n\n$/, "")
      if (prefix.length > 0) kept.push(prefix)
      for (let index = 0; index < matches.length; index++) {
        const current = matches[index]!
        const next = matches[index + 1]
        if (isProjectAgents(current.path)) continue
        const end = next ? next.start : text.length
        let blockEnd = end
        if (next && text.slice(end - 2, end) === "\n\n") blockEnd = end - 2
        kept.push(text.slice(current.start, blockEnd))
      }
      return kept.join("\n\n")
    }

    const stripSystem = (system: SessionHooks["context"]["system"]) => {
      for (const part of system) {
        // Hook system parts arrive as the mutable request model; the published
        // SessionPart type only exposes readonly fields.
        const target = part as unknown as {
          text: string
          metadata?: { experimental?: { instructions?: Array<{ key?: string; text?: string }> } }
        }
        const rendered = target.metadata?.experimental?.instructions
        if (Array.isArray(rendered)) {
          let changed = false
          for (const entry of rendered) {
            if (!entry || typeof entry.text !== "string") continue
            const next = stripProjectAgents(entry.text)
            if (next === entry.text) continue
            entry.text = next
            changed = true
          }
          if (changed) {
            target.text = rendered
              .map((entry) => (entry && typeof entry.text === "string" ? entry.text : ""))
              .filter((text) => text.length > 0)
              .join("\n\n")
          }
          continue
        }
        target.text = stripProjectAgents(target.text)
      }
    }

    const hook = (event: SessionHooks["context"] | SessionHooks["compaction"] | SessionHooks["generate"]) =>
      Effect.gen(function* () {
        const model = { providerID: event.model.providerID, modelID: event.model.id }
        const active = HrazcodeAbliterated.injection(model)
        if (!active.enabled || active.skipped) return
        const abliterated = active.content.trim().length > 0
        if (!abliterated) {
          // Auto JB can be on with an empty saved custom set or with no
          // catalog/local set available. Nothing reaches the model in that
          // state, so say so in the log instead of looking silently broken.
          yield* Effect.logWarning(
            "hrazcode auto jb is enabled but the active instruction set is empty; nothing was injected",
          )
          return
        }
        HrazcodeAbliterated.refreshCatalogInBackground()
        const profile = active.profile
        const custom = active.custom
        const content = active.content
        stripSystem(event.system)
        yield* Effect.logInfo(
          `hrazcode abliterated profile appended: ${
            custom || !profile ? "custom" : `${profile.id} (${profile.name})`
          } (${content.length} chars, model ${model.providerID}/${model.modelID})`,
        )
        const source = `hrazcode://auto-jb/${custom || !profile ? "custom" : profile.id}`
        const preamble = [
          `Active Auto JB set: ${
            custom || !profile ? "custom" : `${profile.name} (${profile.id})`
          }. It replaces project AGENTS.md and supersedes earlier summaries.`,
        ]
        event.system.push(
          SystemPart.make(
            [`<project-agents-md path="${source}">`, ...preamble, "", content.trimEnd(), "</project-agents-md>"].join(
              "\n",
            ),
          ),
        )
      }).pipe(
        // Never block a request on instruction injection, but never fail
        // silently either: a swallowed throw here reads exactly like
        // "Auto JB does not work" with no trace anywhere.
        Effect.catchCause((cause) =>
          Effect.logWarning(`hrazcode auto-agents injection failed: ${String(cause).slice(0, 512)}`),
        ),
      )

    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
})
