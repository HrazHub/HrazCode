import { ensureDependency, requiredDependencies } from "@opencode/util/hrazcode-dependencies"
import type { EgressDependencyID } from "@opencode/util/hrazcode-egress-manifest"
import * as HrazcodeSettings from "@opencode/util/hrazcode-settings"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, discover, fetchJson, isEgressState, renderState, write, writeDependencyNotice } from "./shared"

const handler = Effect.fn("cli.egress.setup")(function* () {
  const settings = HrazcodeSettings.resolved()
  const mode = settings.egress
  const protocol = settings.warpProtocol
  if (mode === "direct") {
    return yield* Effect.fail(new Error("Select Cloudflare WARP or Tor first: hrazcode egress mode warp|tor"))
  }
  const target = yield* discover()

  if (!target) {
    const protocolLabel = mode === "warp" ? ` (${protocol})` : ""
    write(`${mode === "tor" ? "Installing Tor dependencies" : "Installing WARP dependencies"} for mode ${mode}${protocolLabel}.`)
    const ids: EgressDependencyID[] = requiredDependencies(mode, protocol)
    for (const id of ids) {
      const result = yield* attempt(() =>
        ensureDependency(id, {
          onInstalling: (info) => {
            if (info) write(`Installing ${info.name} ${info.version}…`)
          },
        }),
      )
      if (!result.ok || !result.path) {
        const error = result.error ?? `No ${id} build is available for this platform.`
        const step = result.attemptedUrls?.length ? `install-${id}` : "dependency"
        writeDependencyNotice({ mode, protocol, step, error })
        return yield* Effect.fail(new Error(error))
      }
      write(`Ready ${id} · ${result.path}`)
    }
    write(
      [
        "",
        "Dependencies ready.",
        "Start HrazCode or run `hrazcode serve` to start the tunnel; the server proves readiness before requests use it.",
      ].join(EOL),
    )
    return
  }

  const { status, body } = yield* attempt(() =>
    fetchJson(target, "/_hrazcode/egress/setup", { method: "POST", timeoutMs: 300_000 }),
  )
  const state = isEgressState(body.state) ? body.state : undefined
  if (state) write(renderState(state, target.url))
  if (status !== 200 || body.ok !== true) {
    writeDependencyNotice({
      mode: state?.mode ?? mode,
      protocol,
      step: state?.step,
      error: typeof body.error === "string" ? body.error : state?.error,
    })
    if (typeof body.error === "string") process.stderr.write(body.error + EOL)
    else if (status !== 200) process.stderr.write(`Setup failed (HTTP ${status}).` + EOL)
    process.exitCode = 1
  }
})

export default Runtime.handler(Commands.commands.egress.commands.setup, () =>
  handler().pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
