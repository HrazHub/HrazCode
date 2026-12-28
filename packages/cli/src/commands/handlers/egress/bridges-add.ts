import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { discover, write } from "./shared"
import { readBridges, renderBridges, writeBridges } from "./bridges-shared"

const handler = Effect.fn("cli.egress.bridges.add")(function* (
  input: Runtime.Input<typeof Commands.commands.egress.commands.bridges.commands.add>,
) {
  const target = yield* discover()
  const current = yield* Effect.promise(() => readBridges(target))
  const lines = input.bridge.length === 1 ? input.bridge[0]! : input.bridge.join(" ")
  const result = yield* Effect.promise(() => writeBridges(target, [...current.bridges, lines]))
  if (!result.ok) return yield* Effect.fail(new Error(result.error))
  write(renderBridges(result.bridges, result.server))
  if (result.warning) process.stderr.write(result.warning + EOL)
})

export default Runtime.handler(Commands.commands.egress.commands.bridges.commands.add, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
