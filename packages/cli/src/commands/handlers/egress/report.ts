import { Effect, Option } from "effect"
import { EOL } from "node:os"
import fs from "node:fs"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, collectDebugReport, copyToClipboard, discover, write } from "./shared"

const handler = Effect.fn("cli.egress.report")(function* (
  input: Runtime.Input<typeof Commands.commands.egress.commands.report>,
) {
  const includeBridges = input.includeBridges === true
  const out = Option.getOrUndefined(input.out)
  const target = yield* discover()
  const result = yield* attempt(() => collectDebugReport(includeBridges, target))
  const report = result.report

  if (out) {
    const file = path.resolve(out)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, report + EOL, "utf8")
    write(`Wrote debug report to ${file}`)
  } else {
    write(report)
  }
  if (input.copy) {
    if (copyToClipboard(report + EOL)) {
      process.stderr.write("Copied debug report to the clipboard." + EOL)
    } else {
      process.stderr.write("Could not copy the report to the clipboard on this system." + EOL)
      process.exitCode = 1
    }
  }
})

export default Runtime.handler(Commands.commands.egress.commands.report, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
