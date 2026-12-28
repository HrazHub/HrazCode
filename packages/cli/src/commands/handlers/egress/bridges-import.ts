import * as HrazcodeSettings from "@opencode/util/hrazcode-settings"
import { Effect } from "effect"
import fs from "node:fs"
import path from "node:path"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { discover, write } from "./shared"
import { renderBridges, writeBridges } from "./bridges-shared"

const handler = Effect.fn("cli.egress.bridges.import")(function* (
  input: Runtime.Input<typeof Commands.commands.egress.commands.bridges.commands.import>,
) {
  const file = path.resolve(input.file)
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (error) {
    return yield* Effect.fail(new Error(`Could not read bridge file: ${errorMessage(error)}`))
  }
  const normalized = HrazcodeSettings.normalizeTorBridges(text)
  if (normalized.errors.length > 0) {
    return yield* Effect.fail(new Error(`Invalid bridge file: ${normalized.errors[0]}`))
  }
  if (normalized.bridges.length === 0) {
    return yield* Effect.fail(new Error(`No bridge lines found in ${file}`))
  }
  const target = yield* discover()
  const result = yield* Effect.promise(() => writeBridges(target, normalized.bridges))
  if (!result.ok) return yield* Effect.fail(new Error(result.error))
  write(renderBridges(result.bridges, result.server))
  if (result.warning) process.stderr.write(result.warning + EOL)
})

export default Runtime.handler(Commands.commands.egress.commands.bridges.commands.import, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
