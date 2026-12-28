import { readDiagTail } from "@opencode/util/hrazcode-egress-state"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, copyToClipboard, discover, fetchJson, write, type Target } from "./shared"

type LogPayload = {
  readonly server: string | null
  readonly path: string
  readonly lines: string[]
  readonly bytes: number
  readonly dropped: boolean
}

async function remoteTail(target: Target | undefined, limit: number): Promise<LogPayload | undefined> {
  if (!target) return undefined
  const { status, body } = await fetchJson(target, `/_hrazcode/egress/logs?tail=${limit}`)
  if (status !== 200 || body.ok !== true || !Array.isArray(body.lines)) return undefined
  return {
    server: target.url,
    path: typeof body.path === "string" ? body.path : "",
    lines: body.lines.map(String),
    bytes: typeof body.bytes === "number" ? body.bytes : 0,
    dropped: body.dropped === true,
  }
}

const handler = Effect.fn("cli.egress.logs")(function* (
  input: Runtime.Input<typeof Commands.commands.egress.commands.logs>,
) {
  const limit = Math.max(1, Math.min(2000, Math.floor(input.tail)))
  const target = yield* discover()
  const remote = target
    ? yield* attempt(() => remoteTail(target, limit).catch(() => undefined))
    : undefined
  const payload: LogPayload =
    remote ??
    (() => {
      const tail = readDiagTail(limit)
      return {
        server: null,
        path: tail.path,
        lines: tail.lines,
        bytes: tail.bytes,
        dropped: tail.dropped,
      }
    })()
  const text = payload.lines.join(EOL)
  if (input.json) {
    write(JSON.stringify({ ok: true, ...payload }, null, 2))
  } else {
    write(text || "(no diagnostic log entries yet)")
  }
  if (input.copy) {
    if (copyToClipboard(payload.lines.length > 0 ? text + EOL : "")) {
      process.stderr.write(`Copied ${payload.lines.length} log line(s) to the clipboard.` + EOL)
    } else {
      process.stderr.write("Could not copy the log to the clipboard on this system." + EOL)
      process.exitCode = 1
    }
  }
})

export default Runtime.handler(Commands.commands.egress.commands.logs, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
