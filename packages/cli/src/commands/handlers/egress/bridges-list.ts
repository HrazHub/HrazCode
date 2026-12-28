import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { discover, write } from "./shared"
import { readBridges, renderBridges } from "./bridges-shared"

const handler = Effect.fn("cli.egress.bridges.list")(function* () {
  const target = yield* discover()
  const source = yield* Effect.promise(() => readBridges(target))
  write(renderBridges(source.bridges, source.server))
})

export default Runtime.handler(Commands.commands.egress.commands.bridges.commands.list, () =>
  handler().pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
