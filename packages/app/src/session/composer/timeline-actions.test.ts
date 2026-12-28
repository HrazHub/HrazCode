import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { createTimelineActions } from "./timeline-actions"

function actionsFor(isChild: boolean) {
  const [child] = createSignal(isChild)
  let opened = 0
  let retried = 0
  let reset = 0
  let copied = 0
  const actions = createTimelineActions(
    { sessionID: () => "session", isChild: child },
    {
      revert: () => {},
      fork: () => {},
      chooseModel: () => {},
      openAttachment: () => {},
      pending: {
        status: () => undefined,
        queue: async () => {},
        remove: async () => {},
      },
      egressMode: "direct",
      openNetworkSettings: () => {
        opened++
      },
      retryOnce: () => {
        retried++
      },
      resetAndRotate: () => {
        reset++
      },
      copyDebugReport: () => {
        copied++
      },
    },
  )

  return {
    actions,
    open: () => opened,
    retried: () => retried,
    reset: () => reset,
    copied: () => copied,
  }
}

describe("timeline egress actions", () => {
  test("passes the server's egress mode and recovery actions to a top-level session", () => {
    const { actions, open, retried, reset, copied } = actionsFor(false)

    expect(actions.egressMode).toBe("direct")
    actions.openNetworkSettings?.()
    actions.retryOnce?.({ sessionID: "session", messageID: "message" })
    actions.resetAndRotate?.()
    actions.copyDebugReport?.()
    expect(open()).toBe(1)
    expect(retried()).toBe(1)
    expect(reset()).toBe(1)
    expect(copied()).toBe(1)
  })

  test("hides the egress hint and recovery actions from child sessions", () => {
    const { actions, open } = actionsFor(true)

    expect(actions.egressMode).toBeUndefined()
    expect(actions.openNetworkSettings).toBeUndefined()
    expect(actions.retryOnce).toBeUndefined()
    expect(actions.resetAndRotate).toBeUndefined()
    expect(actions.copyDebugReport).toBeUndefined()
    expect(open()).toBe(0)
  })
})
