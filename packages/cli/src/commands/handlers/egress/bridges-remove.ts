import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { discover, write } from "./shared"
import { readBridges, renderBridges, writeBridges } from "./bridges-shared"

const handler = Effect.fn("cli.egress.bridges.remove")(function* (
  input: Runtime.Input<typeof Commands.commands.egress.commands.bridges.commands.remove>,
) {
  const target = yield* discover()
  const current = yield* Effect.promise(() => readBridges(target))
  const selector = input.index.trim().toLowerCase()
  let next: string[]
  if (selector === "all") {
    next = []
  } else {
    const index = Number(selector)
    if (!Number.isInteger(index) || index < 1 || index > current.bridges.length) {
      return yield* Effect.fail(
        new Error(
          current.bridges.length === 0
            ? "No Tor bridges are saved."
            : `Bridge index must be between 1 and ${current.bridges.length}, or 'all'.`,
        ),
      )
    }
    next = current.bridges.filter((_, position) => position !== index - 1)
  }
  const result = yield* Effect.promise(() => writeBridges(target, next))
  if (!result.ok) return yield* Effect.fail(new Error(result.error))
  write(renderBridges(result.bridges, result.server))
  if (result.warning) process.stderr.write(result.warning + EOL)
})

export default Runtime.handler(Commands.commands.egress.commands.bridges.commands.remove, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
