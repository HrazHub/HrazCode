import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, discover, fetchJson, write } from "./shared"
import { checkTransportBinaries, readBridges, torAvailable } from "./bridges-shared"

const handler = Effect.fn("cli.egress.bridges.test")(function* () {
  const target = yield* discover()
  if (target) {
    const { status, body } = yield* attempt(() =>
      fetchJson(target, "/_hrazcode/egress/bridges/test", { method: "POST", timeoutMs: 30_000 }),
    )
    if (status === 200 && body.ok === true) {
      const transports =
        body.transports && typeof body.transports === "object" && !Array.isArray(body.transports)
          ? Object.keys(body.transports as Record<string, unknown>)
          : []
      write(`Tor config valid (${typeof body.bridges === "number" ? body.bridges : 0} bridge(s)).`)
      write(`torrc: ${typeof body.torrcPath === "string" ? body.torrcPath : "(server)"}`)
      if (transports.length > 0) write(`transports: ${transports.join(", ")}`)
      return
    }
    const tail = Array.isArray(body.logTail) ? body.logTail.map(String) : []
    return yield* Effect.fail(
      new Error(
        [typeof body.error === "string" ? body.error : `Bridge test failed (HTTP ${status})`, ...tail].join(EOL),
      ),
    )
  }

  const source = yield* Effect.promise(() => readBridges(undefined))
  const tor = torAvailable()
  const checks = checkTransportBinaries(source.bridges)
  const missing = checks.filter((check) => !check.found)
  for (const check of checks) {
    write(`${check.found ? "ok" : "missing"}  ${check.transport}${check.path ? `  ${check.path}` : ""}`)
  }
  if (!tor) return yield* Effect.fail(new Error("Tor binary was not found (bundled, managed, or PATH)."))
  if (missing.length > 0) {
    return yield* Effect.fail(
      new Error(
        `No pluggable transport binary found for: ${missing.map((item) => item.transport).join(", ")}. ` +
          "Set the HRAZCODE_*_BIN override or put the client next to tor.",
      ),
    )
  }
  write(`Tor binary: ${tor}`)
  write(
    `Saved ${source.bridges.length} bridge(s); start HrazCode (or use the desktop Network settings) to run tor --verify-config against the generated torrc.`,
  )
})

export default Runtime.handler(Commands.commands.egress.commands.bridges.commands.test, () =>
  handler().pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
