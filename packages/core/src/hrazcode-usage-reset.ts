import { Effect } from "effect"
import { sql } from "drizzle-orm"
import {
  burnCurrentEgressIp,
  clearBurnedEgressIps,
  rotateEgress,
  type RotationOutcome,
} from "./hrazcode-egress-service.js"

// Shared local usage reset used by the server reset route and the automatic
// opencode.ai free-pool recovery path. It zeroes the aggregate usage columns
// on session_v2 and removes the usage event rows those counters are rebuilt
// from, then clears the in-memory rotation cooldown/probe state through the
// caller's afterCounters hook.
export const USAGE_EVENT_TYPES = [
  "session.step.ended@1",
  "session.step.ended@2",
  "session.step.failed@1",
  "session.step.failed@2",
  "session.usage.recorded@1",
] as const

export type UsageResetDb = {
  readonly run: (query: ReturnType<typeof sql>) => Effect.Effect<unknown, unknown>
}

export type ResetUsageAndRotateOptions = {
  readonly db: UsageResetDb
  readonly afterCounters?: () => void
  readonly burnCurrent?: boolean
  readonly rotate?: boolean
  readonly manual?: boolean
}

export const resetUsageCounters = Effect.fn("HrazcodeUsageReset.resetUsageCounters")(function* (
  db: UsageResetDb,
) {
  yield* db.run(
    sql`UPDATE session_v2
           SET cost = 0,
               tokens_input = 0,
               tokens_output = 0,
               tokens_reasoning = 0,
               tokens_cache_read = 0,
               tokens_cache_write = 0`,
  )
  yield* db.run(
    sql`DELETE FROM event
           WHERE type IN (
             'session.step.ended@1', 'session.step.ended@2',
             'session.step.failed@1', 'session.step.failed@2',
             'session.usage.recorded@1'
           )`,
  )
})

export const resetUsageAndRotate = Effect.fn("HrazcodeUsageReset.resetUsageAndRotate")(function* (
  options: ResetUsageAndRotateOptions,
) {
  yield* resetUsageCounters(options.db)
  options.afterCounters?.()
  clearBurnedEgressIps()
  if (options.burnCurrent) burnCurrentEgressIp("quota limit")
  if (!options.rotate) return {} as { readonly egress?: RotationOutcome }
  const egress = yield* Effect.promise(() =>
    rotateEgress(undefined, { manual: options.manual === true }),
  )
  return { egress }
})
