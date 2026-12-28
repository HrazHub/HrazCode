// Cancellable child-process runner shared by the egress sidecars (wireproxy,
// wgcf, usque). Setup and rotation each own a short-lived child; when egress
// switches to Direct the wait must end promptly instead of holding the
// operation queue for the full timeout. Children never inherit ambient proxy
// environment variables.

import { execFile } from "node:child_process"
import { withoutProxyEnv } from "./hrazcode-egress-env.js"

export type EgressRunResult = {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly error?: string
  readonly cancelled?: boolean
}

export function runEgressCommand(
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs = 45_000,
  cancelled?: () => boolean,
  env?: Record<string, string>,
): Promise<EgressRunResult> {
  return new Promise((resolve) => {
    let settled = false
    let cancelledFlag = false
    let poll: ReturnType<typeof setInterval> | undefined
    let fallback: ReturnType<typeof setTimeout> | undefined
    const unref = (handle: unknown) => (handle as { unref?: () => void } | undefined)?.unref?.()
    const finish = (result: EgressRunResult) => {
      if (settled) return
      settled = true
      if (poll) clearInterval(poll)
      if (fallback) clearTimeout(fallback)
      resolve(result)
    }
    const cancelledResult = (): EgressRunResult => ({
      code: 1,
      stdout: "",
      stderr: "",
      error: "cancelled",
      cancelled: true,
    })
    if (cancelled?.()) {
      finish(cancelledResult())
      return
    }
    try {
      const child = execFile(
        binary,
        [...args],
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
          encoding: "utf8",
          env: env ?? withoutProxyEnv(),
        },
        (error, stdout, stderr) => {
          if (cancelledFlag) {
            finish(cancelledResult())
            return
          }
          const code =
            error === null
              ? 0
              : typeof (error as { code?: unknown }).code === "number"
                ? (error as { code: number }).code
                : 1
          finish({
            code,
            stdout: String(stdout ?? "").trim(),
            stderr: String(stderr ?? "").trim(),
            error: error?.message,
          })
        },
      )
      if (cancelled) {
        poll = setInterval(() => {
          if (settled || !cancelled()) return
          cancelledFlag = true
          if (poll) {
            clearInterval(poll)
            poll = undefined
          }
          try {
            child.kill()
          } catch {
            /* already exited */
          }
          // Never let a wedged child handle hold a cancelled setup/rotation.
          fallback = setTimeout(() => finish(cancelledResult()), 250)
          unref(fallback)
        }, 25)
        unref(poll)
      }
    } catch (error) {
      finish({
        code: 1,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : String(error),
        ...(cancelled?.() ? { cancelled: true } : {}),
      })
    }
  })
}
