export * as HrazcodeUASpoofPlugin from "./hrazcode-ua-spoof.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { startEgressService } from "../hrazcode-egress-service.js"

// HrazCode wire-identity guard for opencode.ai.
//
// Earlier builds rewrote the session / project / client / User-Agent headers on
// every opencode.ai request to values the server had never seen, hoping to
// escape a per-identity quota bucket. opencode.ai's free gateway now validates
// that shape: it rejects `ses_<64 hex>` session ids, browser User-Agents, and
// OpenCode client versions older than 1.18.0 with a synthetic
// `FreeUsageLimitError`. The rewrite was therefore the cause of the refusals,
// not the cure.
//
// Core already emits the official shape (`x-opencode-session*` carrying the
// real session id, `x-opencode-project` carrying the real project id,
// `x-opencode-client: cli`, and `App.useragent` advertising a compatible
// OpenCode version). This plugin deliberately leaves those values alone.
//
// It also starts the server-owned egress service: WARP/Tor readiness is
// proven asynchronously and the shared router fails closed until then.
export const Plugin = define({
  id: "hrazcode.spoof.user-agent",
  effect: Effect.fn("HrazcodeUASpoofPlugin")(function* () {
    void startEgressService().catch(() => {
      /* startup errors are published through the shared egress snapshot */
    })
    yield* Effect.logInfo(
      "hrazcode-ua-spoof: official wire identity preserved (no header rewriting); egress ensure started",
    )
  }),
})
