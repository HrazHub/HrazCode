import { Effect } from "effect"
import { EOL } from "node:os"
import * as HrazcodeSettings from "@opencode/util/hrazcode-settings"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, discover, fetchJson, isEgressState, renderRotation, renderState, write, writeDependencyNotice } from "./shared"

const handler = Effect.fn("cli.egress.rotate")(function* () {
  const target = yield* discover()
  if (!target) return yield* Effect.fail(new Error("No HrazCode server is running. Start HrazCode first."))
  const { status, body } = yield* attempt(() =>
    fetchJson(target, "/_hrazcode/egress/rotate", { method: "POST", timeoutMs: 120_000 }),
  )
  const state = isEgressState(body.state) ? body.state : undefined
  if (state) write([renderState(state, target.url), ...renderRotation(body.outcome)].join(EOL))
  if (status !== 200 || body.ok !== true) {
    const outcome =
      body.outcome && typeof body.outcome === "object" ? (body.outcome as Record<string, unknown>) : undefined
    writeDependencyNotice({
      mode: state?.mode,
      protocol: HrazcodeSettings.resolved().warpProtocol,
      step: state?.step ?? (typeof outcome?.step === "string" ? outcome.step : undefined),
      error:
        (typeof body.error === "string" ? body.error : undefined) ??
        state?.error ??
        (typeof outcome?.error === "string" ? outcome.error : undefined),
    })
    if (typeof body.error === "string") process.stderr.write(body.error + EOL)
    else if (status !== 200) process.stderr.write(`Rotation failed (HTTP ${status}).` + EOL)
    process.exitCode = 1
  }
})

export default Runtime.handler(Commands.commands.egress.commands.rotate, () =>
  handler().pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
