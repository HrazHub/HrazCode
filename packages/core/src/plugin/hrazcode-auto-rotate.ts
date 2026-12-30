export * as HrazcodeAutoRotatePlugin from "./hrazcode-auto-rotate.js"

import { define, type Context as PluginContext } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import * as HrazcodeSettings from "@opencode/util/hrazcode-settings"
import { decideRoute } from "@opencode/util/hrazcode-egress-router"
import { isBurnedIp } from "@opencode/util/hrazcode-egress-history"
import { canonicalEgressIdentity } from "@opencode/util/hrazcode-egress-identity"
import {
  getEgressSnapshot,
  hrazcodeDataDir,
  writeDiag,
  type EgressMode,
  type EgressSnapshot,
} from "@opencode/util/hrazcode-egress-state"
import { TRACE_VERIFY_TIMEOUT_MS, waitForWarpTrace } from "@opencode/util/hrazcode-warp"
import { Cause, Effect, Exit } from "effect"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { burnCurrentEgressIp, burnEgressIp, rotateEgress, type RotationOutcome } from "../hrazcode-egress-service.js"
import { resetUsageAndRotate } from "../hrazcode-usage-reset.js"
import { Database } from "../database/database.js"
import { SessionExecution } from "../session/execution.js"
import { clearLocalLimitState } from "../hrazcode-limit-state.js"

// HrazCode auto-rotate on opencode.ai free-pool refusal.
//
// On a 429 or 403 from opencode.ai whose body carries `FreeUsageLimitError`,
// this plugin marks the current exit IP as burned and rotates the configured
// egress so the next request leaves on a fresh address: a new WARP
// registration/tunnel, or a new Tor circuit when the user selected Tor.
//
// Other quota errors (BudgetLimitError, GoUsageLimitError, generic usage-limit
// text) are not free-pool refusals and do not rotate: another IP does not
// change an account's budget or Go allowance.
//
// After a rotation, a normal archived OpenCode chat (reused up to 40 messages
// per UTC day, with the same model/agent/tools as the stopped chat) tests the
// new address. The verdict comes from the stored assistant message:
//   - answer content or output tokens -> the address works;
//   - `provider.free-limit` -> the address is spent (and its back-at time is
//     recorded; two different addresses reporting the same back-at time mean
//     the probe chat itself is limited, so it is dropped and a fresh one made);
//   - any other error or no answer in time -> unknown: stop rotating and let
//     the waiting chat resume directly, like sending "continue" anyway.
// A spent address that resets within 150 seconds is waited for and re-tested
// instead of burning another rotation immediately.
//
// Rotation failures are retried while chats wait, a few times at most;
// rotations are spaced, consecutive spent/transport failures are capped, and a
// long streak pauses for a few minutes before trying again. WARP failures
// pause/back off with their own status; there is no automatic fallback to Tor.
//
// When `resumeAfterRotation` is on (the default), the session retry hook waits
// for that rotation and asks the runner to retry only when the probe answered
// (or could not tell). Rotation failures (including the shared hourly cap)
// leave the original free-limit error in place.
//
// It deliberately does not touch session ids, project ids, client labels, or
// User-Agent values: opencode.ai's free gateway rejects non-official request
// shapes with a synthetic `FreeUsageLimitError`. Shape-valid identity rotation
// is a separate opt-in plugin (`egressIdentity`).
//
// Toggles (persisted in hrazcode-settings.json, environment wins):
//   autoRotate=false  disable (default ON).
//   egress=warp|tor  choose app-scoped Cloudflare WARP (all HrazCode traffic
//     except loopback/private/LAN/NO_PROXY hosts) or Tor (only opencode.ai
//     traffic). Default is direct.
//   resumeAfterRotation=false  rotate but let the refused request fail.
//   HRAZCODE_AUTO_ROTATE=0 / HRAZCODE_AUTO_ROTATE_MAX_PER_HOUR=<n>
//     environment overrides. Hitting the hourly cap lets the 429 pass through.

export const PROBE_MODEL = "opencode/deepseek-v4.1-flash-free"
export const PROBE_TITLE = "IP probe"
export const PROBE_PROMPT = "Reply with exactly the word: pong"
export const PROBE_ID_PREFIX = "ses_probe"
export const PROBE_DONE_MS = 5 * 60_000
export const PROBE_MAX_MESSAGES = 40
export const PROBE_SAME_BACK_MS = 5_000
export const SHORT_RESET_WAIT_MS = 150_000
export const SHORT_RESET_MARGIN_MS = 5_000
export const PENDING_MAX_AGE_MS = 30 * 60_000
export const READINESS_WAIT_MS = 15_000
export const READINESS_POLL_MS = 250

export const ROTATION_BUDGET = 15
export const LIMIT_RETRIES = 3
export const LIMIT_RETRY_MS = 180_000
export const ROTATION_SPACING_MS = 3_000
export const LOCKED_RETRY_MS = 2_000
export const MAX_ROTATION_STREAK = 10
export const STREAK_PAUSE_MS = 180_000
export const STREAK_RESET_MS = 180_000
export const RESUME_DELAY_MS = 250
export const AUTO_WAVE_COOLDOWN_MS = 5_000
export const AUTO_WINDOW_MS = 10 * 60_000
export const AUTO_MAX_WAVES_PER_WINDOW = 120
export const AUTO_ROTATE_MAX_ATTEMPTS = 5
export const AUTO_ROTATE_RETRY_DELAY_MS = 1_000
export const AUTO_SETTLE_WAIT_MS = 5_000
export const AUTO_SETTLE_POLL_MS = 100
export const AUTO_PARTICIPANT_CAP = 32
export const AUTO_PARENT_MAX_DEPTH = 16
export const AUTO_PROMPT_TEXT = "continue"
export const IP_COOLDOWN_MS = 10 * 60_000
export const TURN_LATCH_MS = 10 * 60_000
export const TRACE_VERIFY_WAIT_MS = TRACE_VERIFY_TIMEOUT_MS

export type ProbeState = "ok" | "limit" | "retry" | "unknown" | "failed" | "stopped"
export type ProbeMode = "none" | "pool"

export type AutoRotateOutcome = RotationOutcome & {
  readonly probe?: ProbeState
  readonly tries?: number
}

export type RotationDecision =
  | { readonly run: true }
  | { readonly run: false; readonly retryMs?: number; readonly pause?: boolean }

export type ProbeError = {
  readonly type?: unknown
  readonly message?: unknown
}

export type AutoRotateTiming = {
  readonly lockedRetryMs: number
  readonly rotationSpacingMs: number
  readonly minRetryMs: number
  readonly turnWaitChunkMs: number
  readonly maxStreak: number
  readonly streakPauseMs: number
  readonly streakResetMs: number
  readonly retryWaitMs: number
  readonly retryWaitChunkMs: number
  readonly rotationBudget: number
  readonly attemptPauseMs: number
  readonly probePollMs: number
  readonly probeMaxPolls: number
  readonly probeRetryDelayMs: number
  readonly probeSettleMs: number
  readonly probeDeleteRetryMs: number
  readonly probeDeleteAttempts: number
  readonly probeDoneMs: number
  readonly probeMaxMessages: number
  readonly probeSameBackMs: number
  readonly readinessWaitMs: number
  readonly readinessPollMs: number
  readonly shortResetWaitMs: number
  readonly shortResetMarginMs: number
  readonly pendingMaxAgeMs: number
  readonly waiterWaitMs: number
  readonly autoWaveCooldownMs: number
  readonly autoWindowMs: number
  readonly autoMaxWavesPerWindow: number
  readonly autoRotateMaxAttempts: number
  readonly autoRotateRetryDelayMs: number
  readonly autoSettleWaitMs: number
  readonly autoSettlePollMs: number
  readonly autoParticipantCap: number
  readonly autoParentMaxDepth: number
  readonly probeMode: ProbeMode
  readonly ipCooldownMs: number
  readonly turnLatchMs: number
}

const DEFAULT_TIMING: AutoRotateTiming = {
  lockedRetryMs: LOCKED_RETRY_MS,
  rotationSpacingMs: ROTATION_SPACING_MS,
  minRetryMs: 100,
  turnWaitChunkMs: 250,
  maxStreak: MAX_ROTATION_STREAK,
  streakPauseMs: STREAK_PAUSE_MS,
  streakResetMs: STREAK_RESET_MS,
  retryWaitMs: LIMIT_RETRY_MS,
  retryWaitChunkMs: 500,
  rotationBudget: ROTATION_BUDGET,
  attemptPauseMs: 1_000,
  probePollMs: 500,
  probeMaxPolls: 90,
  probeRetryDelayMs: 700,
  probeSettleMs: 800,
  probeDeleteRetryMs: 300,
  probeDeleteAttempts: 3,
  probeDoneMs: PROBE_DONE_MS,
  probeMaxMessages: PROBE_MAX_MESSAGES,
  probeSameBackMs: PROBE_SAME_BACK_MS,
  readinessWaitMs: READINESS_WAIT_MS,
  readinessPollMs: READINESS_POLL_MS,
  shortResetWaitMs: SHORT_RESET_WAIT_MS,
  shortResetMarginMs: SHORT_RESET_MARGIN_MS,
  pendingMaxAgeMs: PENDING_MAX_AGE_MS,
  waiterWaitMs: LIMIT_RETRY_MS,
  autoWaveCooldownMs: AUTO_WAVE_COOLDOWN_MS,
  autoWindowMs: AUTO_WINDOW_MS,
  autoMaxWavesPerWindow: AUTO_MAX_WAVES_PER_WINDOW,
  autoRotateMaxAttempts: AUTO_ROTATE_MAX_ATTEMPTS,
  autoRotateRetryDelayMs: AUTO_ROTATE_RETRY_DELAY_MS,
  autoSettleWaitMs: AUTO_SETTLE_WAIT_MS,
  autoSettlePollMs: AUTO_SETTLE_POLL_MS,
  autoParticipantCap: AUTO_PARTICIPANT_CAP,
  autoParentMaxDepth: AUTO_PARENT_MAX_DEPTH,
  probeMode: "none",
  ipCooldownMs: IP_COOLDOWN_MS,
  turnLatchMs: TURN_LATCH_MS,
}

function defaultProbeMode(): ProbeMode {
  const value = process.env.HRAZCODE_AUTO_ROTATE_PROBE?.trim().toLowerCase()
  return value === "1" || value === "true" || value === "yes" || value === "on" ? "pool" : "none"
}

let timing: AutoRotateTiming = { ...DEFAULT_TIMING, probeMode: defaultProbeMode() }

type ProbeContext = Pick<PluginContext, "session">

type Waiter = {
  readonly sessionID: string
  readonly mode: Exclude<EgressMode, "direct">
  readonly createdAt: number
  readonly promise: Promise<AutoRotateOutcome | undefined>
  resolve: (outcome: AutoRotateOutcome | undefined) => void
  settled: boolean
}

type ReadyOutcome = {
  readonly outcome: AutoRotateOutcome
  readonly mode: Exclude<EgressMode, "direct">
  readonly at: number
}

type RoundResult = {
  readonly ok: boolean
  readonly outcome?: AutoRotateOutcome
  readonly probe?: ProbeState
  readonly tries: number
  readonly rateLimited?: boolean
  readonly paused?: boolean
  readonly pauseMs?: number
  readonly stopped?: boolean
}

type EffectResult<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown }

type TurnLatchEntry = {
  readonly model?: string
  readonly at: number
  rotated: boolean
}

type TraceCheck = {
  readonly ok: boolean
  readonly ip?: string
  readonly warpOn?: boolean
  readonly error?: string
}

const state = {
  generation: 0,
  last: 0,
  streak: 0,
  retries: 0,
  rotationRequested: false,
  roundActive: false,
  retryWaiting: false,
  cooldownUntil: 0,
  cooldownMode: undefined as string | undefined,
  controller: undefined as Promise<void> | undefined,
  pending: new Map<string, Waiter>(),
  ready: new Map<string, ReadyOutcome>(),
  probing: new Set<string>(),
  probeDone: new Map<string, number>(),
  probeModel: undefined as Model.Ref | undefined,
  turnLatch: new Map<string, TurnLatchEntry>(),
  ipCooldown: new Map<string, number>(),
  roundSessions: new Set<string>(),
}

type ProbeLastSpent = {
  readonly ip?: string
  readonly back_at?: number
}

type ProbeStore = {
  sid?: string
  model?: string
  day?: string
  count: number
  drop?: boolean
  last_spent?: ProbeLastSpent
  recent: string[]
}

type ProbeResult = {
  readonly state: ProbeState
  readonly backAt?: number
  readonly note?: string
  readonly sessionID?: string
}

let probeStore: ProbeStore | undefined

const sleepers = new Set<() => void>()
let rotateOverride: (() => Promise<RotationOutcome>) | undefined
let traceOverride: ((proxyHttpUrl: string) => Promise<TraceCheck>) | undefined
let controllerFailure: string | undefined

type AutoResetServices = {
  readonly db: Database.Interface["db"]
  readonly execution: SessionExecution.Interface
}

type AutoResetTrigger = {
  readonly sessionID: string
  readonly url: string
  readonly at: number
}

type AutoResetRotationResult = {
  readonly egress?: RotationOutcome
  readonly probe?: ProbeState
  readonly rounds: number
  readonly stopped?: boolean
}

// Kept separate from the legacy waiter/controller state so
// resetAutoRotateState() (called by the reset helper during a wave) never
// clears the wave's own guards or generation.
const autoState = {
  generation: 0,
  running: false,
  pending: new Map<string, AutoResetTrigger>(),
  // Last time each session was sent "continue". A trigger that arrived before
  // that prompt is stale (same failed request); any limit that arrives after it
  // is a real repeat and must schedule another wave.
  lastPromptAt: new Map<string, number>(),
  waveCooldownUntil: 0,
  waveWindow: [] as number[],
}

function clearAutoResetState(): void {
  autoState.generation += 1
  autoState.running = false
  autoState.pending.clear()
  autoState.lastPromptAt.clear()
  autoState.waveCooldownUntil = 0
  autoState.waveWindow.length = 0
}

function plainSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
}

function diag(line: string): void {
  writeDiag(`[auto-rotate] ${line}`)
}

function cancellableSleep(ms: number): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    let finished = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (cancelled: boolean) => {
      if (finished) return
      finished = true
      if (timer !== undefined) clearTimeout(timer)
      sleepers.delete(cancel)
      resolve(cancelled)
    }
    const cancel = () => finish(true)
    timer = setTimeout(() => finish(false), ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    sleepers.add(cancel)
  })
}

async function runSessionEffect<A>(effect: () => Effect.Effect<A, unknown>): Promise<EffectResult<A>> {
  try {
    const exit = await Effect.runPromiseExit(effect())
    if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
    return { ok: false, error: Cause.squash(exit.cause) }
  } catch (error) {
    return { ok: false, error }
  }
}

function probeStatePath(): string {
  return join(hrazcodeDataDir(), "ip-probe.json")
}

function sanitizeProbeStore(raw: unknown): ProbeStore {
  if (!raw || typeof raw !== "object") return { count: 0, recent: [] }
  const value = raw as Record<string, unknown>
  const recent = Array.isArray(value.recent)
    ? value.recent.filter((item): item is string => typeof item === "string" && item !== "").slice(0, 5)
    : []
  const last = value.last_spent
  const lastIp =
    last && typeof last === "object" && typeof (last as Record<string, unknown>).ip === "string"
      ? ((last as Record<string, unknown>).ip as string)
      : undefined
  const lastSpent =
    last && typeof last === "object"
      ? {
          ...(lastIp !== undefined ? { ip: canonicalEgressIdentity(lastIp) || lastIp } : {}),
          ...(typeof (last as Record<string, unknown>).back_at === "number" &&
          Number.isFinite((last as Record<string, unknown>).back_at as number)
            ? { back_at: (last as Record<string, unknown>).back_at as number }
            : {}),
        }
      : undefined
  const count = typeof value.count === "number" && Number.isFinite(value.count) ? Math.max(0, Math.floor(value.count)) : 0
  return {
    ...(typeof value.sid === "string" && value.sid ? { sid: value.sid } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.day === "string" ? { day: value.day } : {}),
    count,
    ...(value.drop === true ? { drop: true } : {}),
    ...(lastSpent && Object.keys(lastSpent).length > 0 ? { last_spent: lastSpent } : {}),
    recent,
  }
}

function loadProbeStore(): ProbeStore {
  if (probeStore) return probeStore
  try {
    probeStore = sanitizeProbeStore(JSON.parse(readFileSync(probeStatePath(), "utf8")))
  } catch {
    probeStore = { count: 0, recent: [] }
  }
  return probeStore
}

function saveProbeStore(store: ProbeStore): void {
  probeStore = store
  try {
    const file = probeStatePath()
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
    writeFileSync(temp, JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(temp, file)
  } catch {
    /* probe persistence is best effort */
  }
}

function resetProbeStore(): void {
  probeStore = undefined
  try {
    rmSync(probeStatePath(), { force: true })
  } catch {
    /* ignore */
  }
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

function modelKey(model: Model.Ref): string {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
}

function isProbeSessionID(sessionID: string): boolean {
  if (!sessionID) return false
  if (sessionID.startsWith(PROBE_ID_PREFIX)) return true
  if (state.probing.has(sessionID)) return true
  const store = loadProbeStore()
  if (store.sid === sessionID) return true
  if (store.recent.includes(sessionID)) return true
  const done = state.probeDone.get(sessionID)
  if (done === undefined) return false
  if (Date.now() - done < timing.probeDoneMs) return true
  state.probeDone.delete(sessionID)
  return false
}

function pruneProbeDone(current: number): void {
  for (const [id, at] of state.probeDone) {
    if (current - at >= timing.probeDoneMs) state.probeDone.delete(id)
  }
}

function pruneTurnLatch(current: number): void {
  for (const [id, entry] of state.turnLatch) {
    if (current - entry.at >= timing.turnLatchMs) state.turnLatch.delete(id)
  }
}

function pruneIpCooldown(current: number): void {
  for (const [key, until] of state.ipCooldown) {
    if (until <= current) state.ipCooldown.delete(key)
  }
}

function ipCooldownKey(sessionID: string, identity: string): string {
  return `${sessionID}\u0000${identity}`
}

function noteIpCooldown(sessionID: string, identity: string | undefined, current = Date.now()): void {
  if (!sessionID || !identity || timing.ipCooldownMs <= 0) return
  const key = ipCooldownKey(sessionID, identity)
  const until = current + timing.ipCooldownMs
  if ((state.ipCooldown.get(key) ?? 0) < until) state.ipCooldown.set(key, until)
}

function ipInCooldown(sessionID: string, identity: string | undefined, current = Date.now()): boolean {
  if (!sessionID || !identity || timing.ipCooldownMs <= 0) return false
  const key = ipCooldownKey(sessionID, identity)
  const until = state.ipCooldown.get(key)
  if (until === undefined) return false
  if (until <= current) {
    state.ipCooldown.delete(key)
    return false
  }
  return true
}

/** Whether a refusal type names opencode.ai's shared free pool (new or legacy wire name). */
export function isFreePoolLimit(type: string | undefined): boolean {
  return type === "provider.free-limit" || type === "provider.shared-pool-limit"
}

/** Whether a refused provider request should be retried once rotation proves a new address. */
export function resumeDecision(
  errorType: string,
  outcome: Pick<RotationOutcome, "status"> & { readonly probe?: ProbeState },
  settings: { readonly resumeAfterRotation: boolean; readonly egress: string },
): { retry: true; delay: number } | undefined {
  if (!isFreePoolLimit(errorType)) return undefined
  if (!settings.resumeAfterRotation) return undefined
  if (settings.egress === "direct") return undefined
  if (outcome.status === "failed") return undefined
  if (outcome.probe !== "ok" && outcome.probe !== "unknown") return undefined
  return { retry: true, delay: RESUME_DELAY_MS }
}

export type RotationMode = Exclude<EgressMode, "direct">

/**
 * Only rotate when the persisted selection and the live snapshot agree on a
 * usable tunnel. A Direct request (including one that routes Direct inside
 * WARP/Tor mode because of NO_PROXY or a loopback/private host) must never
 * start or rotate a tunnel. `allowRotating` lets a request piggyback on the
 * round that is already in flight.
 */
export function rotationMode(
  settings: Pick<HrazcodeSettings.Resolved, "autoRotate" | "egress">,
  snapshot: Pick<EgressSnapshot, "mode" | "phase">,
  options: { readonly allowRotating?: boolean } = {},
): RotationMode | undefined {
  if (!settings.autoRotate) return undefined
  if (settings.egress === "direct") return undefined
  if (snapshot.mode !== settings.egress) return undefined
  if (snapshot.phase === "ready" || snapshot.phase === "active") return settings.egress
  if (options.allowRotating === true && snapshot.phase === "rotating") return settings.egress
  return undefined
}

/** Rotation turn decision: one rotation at a time, spaced, and paused after a long streak. */
export function decideRotation(
  current: {
    readonly now: number
    readonly last: number
    readonly streak: number
    readonly locked: boolean
    readonly pending: boolean
  },
  options: {
    readonly lockedRetryMs?: number
    readonly spacingMs?: number
    readonly maxStreak?: number
    readonly pauseMs?: number
  } = {},
): RotationDecision {
  const lockedRetryMs = options.lockedRetryMs ?? LOCKED_RETRY_MS
  const spacingMs = options.spacingMs ?? ROTATION_SPACING_MS
  const maxStreak = options.maxStreak ?? MAX_ROTATION_STREAK
  const pauseMs = options.pauseMs ?? STREAK_PAUSE_MS
  if (current.locked) {
    return { run: false, ...(current.pending ? { retryMs: lockedRetryMs } : {}) }
  }
  const since = current.now - current.last
  if (since < spacingMs) {
    return { run: false, ...(current.pending ? { retryMs: spacingMs - since } : {}) }
  }
  if (current.streak >= maxStreak) {
    return { run: false, pause: true, ...(current.pending ? { retryMs: pauseMs } : {}) }
  }
  return { run: true }
}

/** Retry a failed rotation only while chats wait, unless it was superseded or stopped, and only a few times. */
export function shouldRetryRotation(
  result: { readonly superseded?: boolean; readonly stopped?: boolean } | undefined | null,
  waiting: boolean,
  retries: number,
): boolean {
  return waiting && result?.superseded !== true && result?.stopped !== true && retries < LIMIT_RETRIES
}

/** "limit" answers in a row before a route is spent: Auto moves on after two, a hand-picked route tries longer. */
export function limitStreakMax(autoRoute: boolean): number {
  return autoRoute ? 2 : 5
}

export function routeIsSpent(fails: number, limitStreak: number, autoRoute: boolean): boolean {
  return autoRoute && (fails >= 2 || limitStreak >= limitStreakMax(autoRoute))
}

export function classifyProbeError(error: ProbeError): "limit" | "retry" | "failed" {
  const type = typeof error?.type === "string" ? error.type : ""
  const message = typeof error?.message === "string" ? error.message.toLowerCase() : ""
  if (
    isFreePoolLimit(type) ||
    message.includes("free usage limit") ||
    message.includes("rate limit") ||
    message.includes("too many requests")
  )
    return "limit"
  if (
    type.includes("transport") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("network error")
  )
    return "retry"
  return "failed"
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error)
    return String((error as { readonly message?: unknown }).message ?? "")
  return String(error)
}

function probeErrorRetryAfter(error: unknown): number {
  if (!error || typeof error !== "object") return 0
  const value = error as { readonly retryAfterMs?: unknown; readonly error?: unknown }
  if (typeof value.retryAfterMs === "number" && Number.isFinite(value.retryAfterMs) && value.retryAfterMs > 0)
    return value.retryAfterMs
  if (value.error && typeof value.error === "object") {
    const nested = (value.error as { readonly retryAfterMs?: unknown }).retryAfterMs
    if (typeof nested === "number" && Number.isFinite(nested) && nested > 0) return nested
  }
  return 0
}

function epochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (value && typeof value === "object") {
    const object = value as { readonly epochMilliseconds?: unknown; readonly epochMillis?: unknown }
    if (typeof object.epochMilliseconds === "number" && Number.isFinite(object.epochMilliseconds))
      return object.epochMilliseconds
    if (typeof object.epochMillis === "number" && Number.isFinite(object.epochMillis)) return object.epochMillis
  }
  return undefined
}

function probeMessages(messages: unknown): ReadonlyArray<Record<string, unknown>> {
  if (!Array.isArray(messages)) return []
  return messages.filter(
    (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
  )
}

type ProbeBaseline = {
  readonly count: number
  readonly ids: ReadonlySet<string>
}

function probeBaseline(messages: ReadonlyArray<Record<string, unknown>>): ProbeBaseline {
  const ids = new Set<string>()
  for (const message of messages) {
    if (typeof message.id === "string" && message.id) ids.add(message.id)
  }
  return { count: messages.length, ids }
}

function isNewProbeMessage(message: Record<string, unknown>, index: number, baseline: ProbeBaseline): boolean {
  if (baseline.ids.size > 0 && typeof message.id === "string") return !baseline.ids.has(message.id)
  return index >= baseline.count
}

function hasProbeContent(message: Record<string, unknown>): boolean {
  const content = message.content
  if (Array.isArray(content) && content.length > 0) return true
  if (typeof content === "string" && content.trim() !== "") return true
  const tokens = message.tokens
  if (tokens && typeof tokens === "object") {
    const output = (tokens as Record<string, unknown>).output
    if (typeof output === "number" && output > 0) return true
  }
  return false
}

function probeVerdict(
  messages: ReadonlyArray<Record<string, unknown>>,
  baseline: ProbeBaseline,
  sessionID: string,
): ProbeResult | undefined {
  let sawIdle = false
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (!isNewProbeMessage(message, index, baseline)) continue
    if (message.type === "idle") {
      sawIdle = true
      continue
    }
    if (message.type !== "assistant") continue
    const error = message.error
    if (error && typeof error === "object") {
      const value = error as Record<string, unknown>
      if (isFreePoolLimit(typeof value.type === "string" ? value.type : undefined)) {
        const retry =
          typeof value.retryAfterMs === "number" && value.retryAfterMs > 0
            ? value.retryAfterMs
            : typeof message.retryAfterMs === "number" && message.retryAfterMs > 0
              ? message.retryAfterMs
              : 0
        const time =
          message.time && typeof message.time === "object"
            ? (message.time as Record<string, unknown>).created
            : undefined
        const created = epochMs(time) ?? Date.now()
        return { state: "limit", backAt: retry > 0 ? created + retry : 0, sessionID }
      }
      const type = typeof value.type === "string" ? value.type : ""
      const text = typeof value.message === "string" ? value.message : ""
      return {
        state: "unknown",
        note: `${type}${type && text ? ": " : ""}${text}`.slice(0, 160) || "another error",
        sessionID,
      }
    }
    if (hasProbeContent(message)) return { state: "ok", sessionID }
  }
  if (sawIdle) return { state: "unknown", note: "probe turn ended without an answer", sessionID }
  return undefined
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const value = error as { readonly _tag?: unknown; readonly name?: unknown; readonly message?: unknown }
  if (value._tag === "NotFoundError" || value.name === "NotFoundError") return true
  return typeof value.message === "string" && /(?:not found|404)/i.test(value.message)
}

async function deleteProbeSession(ctx: ProbeContext, sessionID: string, gen: number): Promise<void> {
  for (let attempt = 0; attempt < timing.probeDeleteAttempts; attempt++) {
    if (attempt > 0) {
      const cancelled = await cancellableSleep(timing.probeDeleteRetryMs)
      if (cancelled || gen !== state.generation) return
    }
    if (gen !== state.generation) return
    const removed = await runSessionEffect(() => ctx.session.remove({ sessionID: Session.ID.make(sessionID) }))
    if (removed.ok || isNotFound(removed.error)) return
  }
  if (gen === state.generation)
    console.warn(`[hrazcode-auto-rotate] probe session ${sessionID} was not deleted; cleanup will retry`)
}

function recordProbeSpent(ip: string, backAt: number | undefined): { drop: boolean } {
  const store = loadProbeStore()
  const last = store.last_spent
  const identity = canonicalEgressIdentity(ip) || ip
  if (
    identity &&
    last?.ip &&
    last.ip !== identity &&
    backAt &&
    backAt > 0 &&
    typeof last.back_at === "number" &&
    last.back_at > 0 &&
    Math.abs(last.back_at - backAt) <= timing.probeSameBackMs
  ) {
    // Different identities reporting the same back-at time means the probe
    // chat itself is limited, not the address. Drop it and make a new one next time.
    const next = { ...store, drop: true }
    delete next.sid
    delete next.last_spent
    saveProbeStore(next)
    return { drop: true }
  }
  saveProbeStore({
    ...store,
    last_spent: { ip: identity, ...(backAt !== undefined ? { back_at: backAt } : {}) },
  })
  return { drop: false }
}

function clearProbeLastSpent(): void {
  const store = loadProbeStore()
  if (!store.last_spent) return
  const next = { ...store }
  delete next.last_spent
  saveProbeStore(next)
}

async function pollProbeAnswer(
  ctx: ProbeContext,
  sessionID: string,
  baseline: ProbeBaseline,
  gen: number,
): Promise<ProbeResult> {
  let sawContext = false
  let lastError: unknown
  for (let poll = 0; poll < timing.probeMaxPolls; poll++) {
    const cancelled = await cancellableSleep(timing.probePollMs)
    if (cancelled || gen !== state.generation) return { state: "stopped" }
    const result = await runSessionEffect(() => ctx.session.context({ sessionID: Session.ID.make(sessionID) }))
    if (!result.ok) {
      if (isNotFound(result.error)) return { state: "failed", note: "probe session not found", sessionID }
      lastError = result.error
      continue
    }
    sawContext = true
    const verdict = probeVerdict(probeMessages(result.value), baseline, sessionID)
    if (verdict) return verdict
  }
  if (!sawContext && lastError !== undefined) {
    const classified = classifyProbeError({
      type: (lastError as { readonly type?: unknown } | undefined)?.type,
      message: errorText(lastError),
    })
    if (classified === "retry") return { state: "retry", note: errorText(lastError), sessionID }
  }
  return { state: "unknown", note: "no answer in time", sessionID }
}

async function probeOnce(ctx: ProbeContext, model: Model.Ref, gen: number, ip: string): Promise<ProbeResult> {
  if (gen !== state.generation) return { state: "stopped" }
  const now = Date.now()
  const day = utcDay(now)
  const key = modelKey(model)
  const store = loadProbeStore()
  let sessionID = store.sid
  let baseline: ProbeBaseline = { count: 0, ids: new Set() }
  const reusable =
    Boolean(sessionID) &&
    store.model === key &&
    store.day === day &&
    store.count < timing.probeMaxMessages &&
    !store.drop

  if (reusable && sessionID) {
    const baselineResult = await runSessionEffect(() =>
      ctx.session.context({ sessionID: Session.ID.make(sessionID!) }),
    )
    if (gen !== state.generation) return { state: "stopped" }
    if (baselineResult.ok) {
      baseline = probeBaseline(probeMessages(baselineResult.value))
    } else if (isNotFound(baselineResult.error)) {
      const next = { ...loadProbeStore() }
      delete next.sid
      saveProbeStore(next)
      sessionID = undefined
    } else {
      return { state: "retry", note: errorText(baselineResult.error) }
    }
  } else {
    sessionID = undefined
  }

  if (!sessionID) {
    const previous = loadProbeStore().sid
    if (previous) {
      await deleteProbeSession(ctx, previous, gen)
      if (gen !== state.generation) return { state: "stopped" }
      const next = { ...loadProbeStore() }
      delete next.sid
      saveProbeStore(next)
    }
    const created = await runSessionEffect(() =>
      ctx.session.create({
        title: PROBE_TITLE,
        model,
      }),
    )
    if (!created.ok) return { state: "failed", note: errorText(created.error) }
    const createdID = (created.value as { readonly id?: unknown } | undefined)?.id
    if (typeof createdID !== "string" || !createdID) {
      return { state: "failed", note: "probe session create returned no id" }
    }
    sessionID = createdID
    if (gen !== state.generation) {
      // A reset landed while the probe chat was being created: do not write it
      // back into the probe store or leave an orphaned archived chat.
      await runSessionEffect(() => ctx.session.remove({ sessionID: Session.ID.make(createdID) }))
      return { state: "stopped" }
    }
    const current = loadProbeStore()
    saveProbeStore({
      ...current,
      sid: sessionID,
      model: key,
      day,
      count: 0,
      drop: false,
      recent: [sessionID, ...current.recent.filter((id) => id !== sessionID)].slice(0, 5),
    })
    const archived = await runSessionEffect(() =>
      ctx.session.update({ sessionID: Session.ID.make(sessionID!), archived: true }),
    )
    if (!archived.ok) {
      console.warn(`[hrazcode-auto-rotate] could not archive probe session ${sessionID}: ${errorText(archived.error)}`)
    }
    if (gen !== state.generation) return { state: "stopped" }
  }

  const activeID = sessionID!
  state.probing.add(activeID)
  let result: ProbeResult
  try {
    const prompted = await runSessionEffect(() =>
      ctx.session.prompt({ sessionID: Session.ID.make(activeID), text: PROBE_PROMPT }),
    )
    if (!prompted.ok) {
      const classified = classifyProbeError({
        type: (prompted.error as { readonly type?: unknown } | undefined)?.type,
        message: errorText(prompted.error),
      })
      const retryAfter = probeErrorRetryAfter(prompted.error)
      result =
        classified === "limit"
          ? {
              state: "limit",
              backAt: retryAfter > 0 ? Date.now() + retryAfter : 0,
              note: errorText(prompted.error),
              sessionID: activeID,
            }
          : {
              state: classified === "retry" ? "retry" : "failed",
              note: errorText(prompted.error),
              sessionID: activeID,
            }
    } else {
      result = await pollProbeAnswer(ctx, activeID, baseline, gen)
    }
  } finally {
    if (gen === state.generation) {
      state.probing.delete(activeID)
      state.probeDone.set(activeID, Date.now())
      pruneProbeDone(Date.now())
    }
  }

  if (gen !== state.generation || result.state === "stopped") return { state: "stopped" }

  const latest = loadProbeStore()
  saveProbeStore(latest.sid === activeID ? { ...latest, count: (latest.count ?? 0) + 1 } : latest)

  if (result.state === "limit") {
    const { drop } = recordProbeSpent(ip, result.backAt)
    if (drop) {
      await deleteProbeSession(ctx, activeID, gen)
      if (gen !== state.generation) return { state: "stopped" }
      return {
        state: "unknown",
        note: "the probe chat itself is limited; a new one will be made",
        sessionID: activeID,
      }
    }
    return result
  }
  if (result.state === "ok" || result.state === "unknown") clearProbeLastSpent()
  return result
}

async function waitForProbeReadiness(gen: number): Promise<"ready" | "direct" | "not-ready" | "stopped"> {
  const deadline = Date.now() + timing.readinessWaitMs
  while (gen === state.generation) {
    if (HrazcodeSettings.resolved().egress === "direct") return "direct"
    const snapshot = getEgressSnapshot()
    if (snapshot.mode !== "direct" && (snapshot.phase === "ready" || snapshot.phase === "active")) return "ready"
    if (snapshot.phase === "failed" || snapshot.phase === "off" || snapshot.mode === "direct") return "not-ready"
    // starting / rotating / stopping: wait instead of probing mid-transition
    const remaining = deadline - Date.now()
    if (remaining <= 0) return "not-ready"
    const cancelled = await cancellableSleep(Math.min(timing.readinessPollMs, remaining))
    if (cancelled) return "stopped"
  }
  return "stopped"
}

async function probeOnceGated(
  ctx: ProbeContext,
  model: Model.Ref,
  gen: number,
  ip: string,
): Promise<ProbeResult> {
  const ready = await waitForProbeReadiness(gen)
  if (ready === "stopped") return { state: "stopped" }
  if (ready === "direct") return { state: "failed", note: "Direct mode has no tunnel to rotate." }
  if (ready === "not-ready") return { state: "retry", note: "Egress is not ready" }
  return probeOnce(ctx, model, gen, ip)
}

async function probeState(ctx: ProbeContext, model: Model.Ref, gen: number, ip: string): Promise<ProbeResult> {
  let result = await probeOnceGated(ctx, model, gen, ip)
  if (result.state === "stopped" || gen !== state.generation) return { state: "stopped" }
  if (result.state === "retry") {
    const cancelled = await cancellableSleep(timing.probeRetryDelayMs)
    if (cancelled || gen !== state.generation) return { state: "stopped" }
    result = await probeOnceGated(ctx, model, gen, ip)
    if (result.state === "stopped" || gen !== state.generation) return { state: "stopped" }
    if (result.state === "retry") result = { ...result, state: "failed" }
  }
  return result
}

type AddressVerdict =
  | { readonly ok: true; readonly ip: string }
  | { readonly ok: false; readonly reason: string; readonly stopped?: boolean }

/**
 * Wait until the live snapshot shows the selected tunnel ready, without
 * sending any provider request. Used by the default no-probe rotation path:
 * a fresh exit is verified from the rotation outcome and the WARP trace.
 */
async function waitForVerifiedReadiness(
  mode: RotationMode,
  gen: number,
): Promise<"ready" | "direct" | "mode" | "not-ready" | "stopped"> {
  const deadline = Date.now() + timing.readinessWaitMs
  while (gen === state.generation) {
    const settings = HrazcodeSettings.resolved()
    if (settings.egress === "direct") return "direct"
    if (settings.egress !== mode) return "mode"
    const snapshot = getEgressSnapshot()
    if (snapshot.mode !== mode) return "mode"
    if (snapshot.phase === "ready" || snapshot.phase === "active") return "ready"
    if (snapshot.phase === "failed" || snapshot.phase === "off") return "not-ready"
    const remaining = deadline - Date.now()
    if (remaining <= 0) return "not-ready"
    const cancelled = await cancellableSleep(Math.min(timing.readinessPollMs, remaining))
    if (cancelled) return "stopped"
  }
  return "stopped"
}

async function verifyRotatedAddress(
  mode: RotationMode,
  outcome: RotationOutcome,
  before: ReadonlySet<string>,
  gen: number,
): Promise<AddressVerdict> {
  const ready = await waitForVerifiedReadiness(mode, gen)
  if (gen !== state.generation || ready === "stopped") return { ok: false, reason: "verification stopped", stopped: true }
  if (ready === "direct") return { ok: false, reason: "Direct mode has no tunnel to verify." }
  if (ready === "mode") return { ok: false, reason: `Egress changed while verifying ${mode}.` }
  if (ready === "not-ready") return { ok: false, reason: "Egress is not ready after rotation." }

  const snapshot = getEgressSnapshot()
  const candidate = outcome.ip_after ?? snapshot.exitIp ?? ""
  let identity = canonicalEgressIdentity(candidate)
  if (!identity) return { ok: false, reason: "Rotation reported no exit address." }
  if (before.has(identity)) return { ok: false, reason: `Exit address ${identity} was already used this round.` }
  if (isBurnedIp(identity)) return { ok: false, reason: `Exit address ${identity} is burned.` }

  if (snapshot.mode === "warp" && snapshot.warp?.httpUrl) {
    let trace: TraceCheck
    try {
      trace = traceOverride
        ? await traceOverride(snapshot.warp.httpUrl)
        : await waitForWarpTrace(snapshot.warp.httpUrl, TRACE_VERIFY_WAIT_MS)
    } catch (error) {
      return { ok: false, reason: `WARP trace failed: ${errorText(error)}` }
    }
    if (gen !== state.generation) return { ok: false, reason: "verification stopped", stopped: true }
    if (!trace.ok) return { ok: false, reason: `WARP trace did not confirm the new exit: ${trace.error ?? "unknown"}` }
    if (trace.warpOn === false) return { ok: false, reason: "WARP trace reported warp=off." }
    if (trace.ip) {
      const traced = canonicalEgressIdentity(trace.ip)
      if (!traced) return { ok: false, reason: "WARP trace reported an invalid exit address." }
      if (before.has(traced) || isBurnedIp(traced)) {
        return { ok: false, reason: `WARP trace still reports spent address ${traced}.` }
      }
      identity = traced
    }
  }
  return { ok: true, ip: identity }
}

function fallbackFailure(mode: RotationMode, error: unknown): RotationOutcome {
  return {
    status: "failed",
    mode,
    ip_before: null,
    ip_after: null,
    steps: [],
    error: error instanceof Error ? error.message : String(error),
  }
}

async function safeRotate(mode: RotationMode): Promise<RotationOutcome> {
  try {
    const outcome = rotateOverride ? await rotateOverride() : await rotateEgress(mode)
    if (outcome.status === "failed" && outcome.step === "rate-limit") {
      // The hourly cap is expected; the controller settles immediately without a warning.
    } else if (outcome.status === "failed" && outcome.retryAfterMs !== undefined) {
      // WARP registration backoff (Cloudflare 429): stop the round instead of
      // burning the budget on immediate backoff failures; the live tunnel stays up.
      console.warn(`[hrazcode-auto-rotate] ${outcome.mode} rotation paused: ${outcome.error ?? "backoff"}`)
    } else if (outcome.status === "failed" && (outcome.step === "same-ip" || outcome.step === "burned")) {
      // No fresh /64 is available right now; pause instead of spinning.
      console.warn(`[hrazcode-auto-rotate] ${outcome.mode} rotation paused: ${outcome.error ?? outcome.step}`)
    } else if (outcome.status === "failed") {
      console.warn(`[hrazcode-auto-rotate] ${outcome.mode} ${outcome.status}: ${JSON.stringify(outcome)}`)
    }
    return outcome
  } catch (error) {
    console.warn(`[hrazcode-auto-rotate] rotation threw: ${String(error)}`)
    return fallbackFailure(mode, error)
  }
}

async function waitForShortReset(backAt: number | undefined, gen: number): Promise<boolean> {
  if (!backAt || !Number.isFinite(backAt)) return false
  const remaining = backAt - Date.now()
  if (remaining > timing.shortResetWaitMs) return false
  if (remaining > 0) {
    const cancelled = await cancellableSleep(remaining + timing.shortResetMarginMs)
    if (cancelled || gen !== state.generation) return false
  }
  // A reset time that has already passed should be re-tested immediately
  // instead of burning another rotation on a possibly fresh address.
  return gen === state.generation
}

async function rotateUntilAnswer(ctx: ProbeContext, gen: number, mode: RotationMode): Promise<RoundResult> {
  const settings = HrazcodeSettings.resolved()
  if (settings.egress === "direct") {
    const outcome: AutoRotateOutcome = {
      status: "failed",
      mode: "direct",
      ip_before: null,
      ip_after: null,
      steps: [],
      step: "mode",
      error: "Direct mode has no tunnel to rotate.",
      probe: "failed",
      tries: 0,
    }
    return { ok: false, outcome, probe: "failed", tries: 0, stopped: true }
  }
  if (settings.egress !== mode || getEgressSnapshot().mode !== mode) {
    const outcome: AutoRotateOutcome = {
      status: "failed",
      mode,
      ip_before: null,
      ip_after: null,
      steps: [],
      step: "mode",
      error: `Egress changed to ${settings.egress} while rotating ${mode}.`,
      probe: "failed",
      tries: 0,
    }
    return { ok: false, outcome, probe: "failed", tries: 0, stopped: true }
  }
  const budget = Math.max(1, Math.floor(timing.rotationBudget))
  const model = state.probeModel ?? Model.Ref.parse(PROBE_MODEL)
  const autoRoute = settings.autoRotate
  let tries = 0
  let fails = 0
  let limitStreak = 0
  let lastOutcome: RotationOutcome | undefined
  let lastProbe: ProbeState | undefined
  const seen = new Set<string>()
  const initialIdentity = canonicalEgressIdentity(getEgressSnapshot().exitIp)
  if (initialIdentity) seen.add(initialIdentity)

  const stoppedWith = (outcome: RotationOutcome, probe: ProbeState | undefined): RoundResult => ({
    ok: false,
    outcome: { ...outcome, ...(probe ? { probe } : {}), tries },
    probe,
    tries,
    stopped: true,
  })

  const pauseBeforeNext = async (outcome: RotationOutcome): Promise<RoundResult | undefined> => {
    if (tries >= budget) return undefined
    const cancelled = await cancellableSleep(timing.attemptPauseMs)
    if (cancelled || gen !== state.generation) return stoppedWith(outcome, lastProbe)
    return undefined
  }

  while (tries < budget) {
    if (gen !== state.generation) {
      return {
        ok: false,
        outcome: lastOutcome ? { ...lastOutcome, ...(lastProbe ? { probe: lastProbe } : {}), tries } : undefined,
        probe: lastProbe,
        tries,
        stopped: true,
      }
    }
    const currentSettings = HrazcodeSettings.resolved()
    if (currentSettings.egress === "direct") {
      const outcome: AutoRotateOutcome = {
        status: "failed",
        mode: "direct",
        ip_before: lastOutcome?.ip_before ?? null,
        ip_after: null,
        steps: [],
        step: "mode",
        error: "Direct mode has no tunnel to rotate.",
        ...(lastProbe ? { probe: lastProbe } : {}),
        tries,
      }
      return { ok: false, outcome, probe: lastProbe, tries, stopped: true }
    }
    if (currentSettings.egress !== mode || getEgressSnapshot().mode !== mode) {
      const outcome: AutoRotateOutcome = {
        status: "failed",
        mode,
        ip_before: lastOutcome?.ip_before ?? null,
        ip_after: null,
        steps: [],
        step: "mode",
        error: `Egress changed to ${currentSettings.egress} while rotating ${mode}.`,
        ...(lastProbe ? { probe: lastProbe } : {}),
        tries,
      }
      return { ok: false, outcome, probe: lastProbe, tries, stopped: true }
    }
    tries += 1
    const outcome = await safeRotate(mode)
    if (gen !== state.generation) {
      return {
        ok: false,
        outcome: { ...outcome, ...(lastProbe ? { probe: lastProbe } : {}), tries },
        probe: lastProbe,
        tries,
        stopped: true,
      }
    }
    lastOutcome = outcome
    const beforeIdentity = canonicalEgressIdentity(outcome.ip_before)
    if (beforeIdentity) seen.add(beforeIdentity)
    if (outcome.status === "failed") {
      if (outcome.step === "rate-limit" || outcome.retryAfterMs !== undefined) {
        const result: AutoRotateOutcome = { ...outcome, ...(lastProbe ? { probe: lastProbe } : {}), tries }
        return { ok: false, outcome: result, probe: lastProbe, tries, rateLimited: true }
      }
      if (outcome.step === "mode" || outcome.step === "cancelled") {
        return stoppedWith(outcome, lastProbe)
      }
      if (outcome.step === "same-ip" || outcome.step === "burned") {
        const result: AutoRotateOutcome = { ...outcome, ...(lastProbe ? { probe: lastProbe } : {}), tries }
        return {
          ok: false,
          outcome: result,
          probe: lastProbe,
          tries,
          paused: true,
          pauseMs: timing.streakPauseMs,
        }
      }
      fails += 1
      limitStreak = 0
      if (routeIsSpent(fails, limitStreak, autoRoute)) break
      const paused = await pauseBeforeNext(outcome)
      if (paused) return paused
      continue
    }
    if (outcome.status === "same_ip") {
      // The exit address did not change, so there is nothing new to probe.
      const sameIdentity = canonicalEgressIdentity(outcome.ip_after ?? outcome.ip_before)
      if (sameIdentity) seen.add(sameIdentity)
      fails += 1
      limitStreak = 0
      if (routeIsSpent(fails, limitStreak, autoRoute)) break
      const paused = await pauseBeforeNext(outcome)
      if (paused) return paused
      continue
    }

    const ip = outcome.ip_after ?? getEgressSnapshot().exitIp ?? ""
    const identity = canonicalEgressIdentity(ip)
    if (identity && (seen.has(identity) || isBurnedIp(identity))) {
      // A fresh-looking rotation that still lands in a spent /64 (or reuses an
      // address from this round) must not be probed; move on instead.
      seen.add(identity)
      fails += 1
      limitStreak = 0
      if (routeIsSpent(fails, limitStreak, autoRoute)) break
      const paused = await pauseBeforeNext(outcome)
      if (paused) return paused
      continue
    }
    if (timing.probeMode === "none") {
      // Default path: do not spend another anonymous request on a probe chat.
      // Confirm the tunnel is ready and the exit identity changed, and let a
      // WARP trace prove the new address before the refused chat is resumed.
      const verified = await verifyRotatedAddress(mode, outcome, seen, gen)
      if ((!verified.ok && verified.stopped === true) || gen !== state.generation) return stoppedWith(outcome, "stopped")
      if (verified.ok) {
        if (identity) seen.add(identity)
        seen.add(verified.ip)
        lastProbe = "unknown"
        diag(`verified mode=${mode} ip_before=${outcome.ip_before ?? "none"} ip_after=${verified.ip}`)
        return { ok: true, outcome: { ...outcome, probe: "unknown", tries }, probe: "unknown", tries }
      }
      if (identity) seen.add(identity)
      diag(`verify-failed mode=${mode} ip=${identity ?? "unknown"} reason=${verified.reason}`)
      lastProbe = "failed"
      const failedVerify: RotationOutcome = {
        ...outcome,
        status: "failed",
        step: "verify",
        error: verified.reason,
      }
      lastOutcome = failedVerify
      fails += 1
      limitStreak = 0
      if (routeIsSpent(fails, limitStreak, autoRoute)) break
      const paused = await pauseBeforeNext(failedVerify)
      if (paused) return paused
      continue
    }
    if (identity) seen.add(identity)
    let probe = await probeState(ctx, model, gen, ip)
    if (gen !== state.generation || probe.state === "stopped") return stoppedWith(outcome, "stopped")
    if (probe.state === "limit" && (await waitForShortReset(probe.backAt, gen))) {
      if (gen !== state.generation) return stoppedWith(outcome, "stopped")
      probe = await probeState(ctx, model, gen, ip)
      if (gen !== state.generation || probe.state === "stopped") return stoppedWith(outcome, "stopped")
    }
    // Any error or missing answer from the probe is treated as unknown: resume the
    // waiting chats directly instead of rotating further.
    const verdict: ProbeState = probe.state === "failed" || probe.state === "retry" ? "unknown" : probe.state
    lastProbe = verdict
    if (verdict === "ok") {
      return { ok: true, outcome: { ...outcome, probe: "ok", tries }, probe: "ok", tries }
    }
    if (verdict === "unknown") {
      const latest = HrazcodeSettings.resolved()
      if (latest.egress !== mode || getEgressSnapshot().mode !== mode) {
        const direct: AutoRotateOutcome = {
          ...outcome,
          status: "failed",
          mode: latest.egress,
          step: "mode",
          error:
            latest.egress === "direct"
              ? "Direct mode has no tunnel to rotate."
              : `Egress changed to ${latest.egress} while rotating ${mode}.`,
          probe: "unknown",
          tries,
        }
        return { ok: false, outcome: direct, probe: "unknown", tries, stopped: true }
      }
      return { ok: true, outcome: { ...outcome, probe: "unknown", tries }, probe: "unknown", tries }
    }
    if (verdict === "limit") burnEgressIp(ip, "quota limit", mode)
    limitStreak += 1
    fails = 0
    if (routeIsSpent(fails, limitStreak, autoRoute)) break
    const paused = await pauseBeforeNext(outcome)
    if (paused) return paused
  }

  const finalProbe: ProbeState = lastProbe ?? "failed"
  const base: RotationOutcome =
    lastOutcome ??
    {
      status: "failed",
      mode,
      ip_before: null,
      ip_after: null,
      steps: [],
      error: "No rotation attempt ran.",
    }
  const result: AutoRotateOutcome = { ...base, probe: finalProbe, tries }
  return { ok: false, outcome: result, probe: finalProbe, tries }
}

function hasPending(): boolean {
  return state.pending.size > 0
}

function hasWork(): boolean {
  return hasPending() || state.rotationRequested
}

function clearStaleCooldown(now: number): void {
  if (state.cooldownUntil === 0) return
  const mode = HrazcodeSettings.resolved().egress
  if ((state.cooldownMode !== undefined && state.cooldownMode !== mode) || now >= state.cooldownUntil) {
    state.cooldownUntil = 0
    state.cooldownMode = undefined
  }
}

function inCooldown(now: number): boolean {
  clearStaleCooldown(now)
  return state.cooldownUntil > now
}

function noteCooldown(mode: string, retryAfterMs: number | undefined): void {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return
  state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + retryAfterMs)
  state.cooldownMode = mode
}

function pruneReady(current: number): void {
  for (const [sessionID, entry] of state.ready) {
    if (current - entry.at >= timing.probeDoneMs) state.ready.delete(sessionID)
  }
}

function settlePending(outcome: AutoRotateOutcome | undefined, mode?: RotationMode): void {
  const waiters = [...state.pending.values()]
  const at = Date.now()
  if (waiters.length > 0) {
    state.pending.clear()
    for (const waiter of waiters) {
      if (waiter.settled) continue
      waiter.settled = true
      // Never hand a different tunnel's outcome to a waiter: that would resume
      // the chat under the wrong egress mode.
      if (outcome && (mode === undefined || waiter.mode === mode)) {
        state.ready.set(waiter.sessionID, { outcome, mode: waiter.mode, at })
        waiter.resolve(outcome)
      } else {
        waiter.resolve(undefined)
      }
    }
    pruneReady(at)
  }
  const freshIdentity =
    outcome && outcome.status !== "failed"
      ? canonicalEgressIdentity(outcome.ip_after ?? getEgressSnapshot().exitIp)
      : undefined
  for (const sessionID of state.roundSessions) {
    const latch = state.turnLatch.get(sessionID)
    if (latch && outcome) latch.rotated = true
    if (freshIdentity) noteIpCooldown(sessionID, freshIdentity, at)
  }
  state.roundSessions.clear()
}

function abandonWaiter(sessionID: string): void {
  const waiter = state.pending.get(sessionID)
  if (waiter) {
    state.pending.delete(sessionID)
    if (!waiter.settled) {
      waiter.settled = true
      waiter.resolve(undefined)
    }
  }
  state.ready.delete(sessionID)
}

function createWaiter(sessionID: string, mode: RotationMode): Waiter {
  let resolve!: (outcome: AutoRotateOutcome | undefined) => void
  const promise = new Promise<AutoRotateOutcome | undefined>((res) => {
    resolve = res
  })
  return { sessionID, mode, createdAt: Date.now(), promise, resolve, settled: false }
}

/** Bound how long a retry hook can block on a rotation so a session never stays WORKING forever. */
function waitForWaiter(waiter: Waiter): Promise<AutoRotateOutcome | undefined> {
  const max = Math.max(1, timing.waiterWaitMs)
  return new Promise((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: AutoRotateOutcome | undefined) => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      // A timed-out retry hook must not leave its waiter pending: the session
      // has already failed and gone idle, so a stale waiter would keep the
      // controller rotating and retrying with nobody left to resume.
      if (state.pending.get(waiter.sessionID) === waiter) {
        state.pending.delete(waiter.sessionID)
        if (!waiter.settled) {
          waiter.settled = true
          waiter.resolve(undefined)
        }
      }
      resolve(outcome)
    }
    timer = setTimeout(() => finish(undefined), max)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    waiter.promise.then(finish)
  })
}

function prunePending(current: number): void {
  for (const [sessionID, waiter] of state.pending) {
    if (current - waiter.createdAt < timing.pendingMaxAgeMs) continue
    state.pending.delete(sessionID)
    if (!waiter.settled) {
      waiter.settled = true
      waiter.resolve(undefined)
    }
  }
}

async function waitForTurn(gen: number, waitMs: number): Promise<boolean> {
  let elapsed = 0
  while (elapsed < waitMs) {
    if (gen !== state.generation) return false
    if (!hasWork()) return false
    const chunk = Math.min(waitMs - elapsed, Math.max(1, timing.turnWaitChunkMs))
    const cancelled = await cancellableSleep(chunk)
    if (cancelled || gen !== state.generation) return false
    elapsed += chunk
  }
  return gen === state.generation && hasWork()
}

async function waitForRetry(gen: number): Promise<"done" | "empty" | "cancelled"> {
  let waited = 0
  while (waited < timing.retryWaitMs) {
    if (gen !== state.generation) return "cancelled"
    if (!hasPending()) return "empty"
    const step = Math.min(timing.retryWaitMs - waited, Math.max(1, timing.retryWaitChunkMs))
    const cancelled = await cancellableSleep(step)
    if (cancelled || gen !== state.generation) return "cancelled"
    waited += step
  }
  if (gen !== state.generation) return "cancelled"
  if (!hasPending()) return "empty"
  return "done"
}

async function runController(ctx: ProbeContext, gen: number): Promise<void> {
  if (controllerFailure) {
    const message = controllerFailure
    controllerFailure = undefined
    throw new Error(message)
  }
  while (gen === state.generation && hasWork()) {
    let shouldRun = false
    while (gen === state.generation && hasWork()) {
      const current = Date.now()
      if (inCooldown(current)) {
        // A rate limit or WARP registration backoff is still active. Release
        // waiting chats immediately instead of leaving them paused or
        // retrying into the same cooldown.
        state.rotationRequested = false
        settlePending(undefined)
        return
      }
      if (current - state.last > timing.streakResetMs) state.streak = 0
      const decision = decideRotation(
        {
          now: current,
          last: state.last,
          streak: state.streak,
          locked: false,
          pending: hasWork(),
        },
        {
          lockedRetryMs: timing.lockedRetryMs,
          spacingMs: timing.rotationSpacingMs,
          maxStreak: timing.maxStreak,
          pauseMs: timing.streakPauseMs,
        },
      )
      if (decision.run) {
        shouldRun = true
        break
      }
      if (decision.pause) {
        console.warn("[hrazcode-auto-rotate] auto-rotate paused: 10 rotations in a row, it tries again in 3 minutes")
      }
      if (decision.retryMs === undefined) return
      const waitMs = Math.max(timing.minRetryMs, Math.ceil(decision.retryMs))
      const ok = await waitForTurn(gen, waitMs)
      if (!ok) return
    }
    if (!shouldRun || gen !== state.generation) return

    // Re-check at round start: a Direct or mismatched snapshot must never
    // start or rotate a tunnel, and waiters must not stay unresolved.
    const mode = rotationMode(HrazcodeSettings.resolved(), getEgressSnapshot())
    if (!mode) {
      state.rotationRequested = false
      settlePending(undefined)
      return
    }

    state.rotationRequested = false
    state.last = Date.now()
    state.streak += 1
    state.roundActive = true
    diag(`rotate-start mode=${mode} streak=${state.streak} pending=${state.pending.size}`)
    let result: RoundResult
    try {
      result = await rotateUntilAnswer(ctx, gen, mode)
    } finally {
      state.roundActive = false
    }
    if (gen !== state.generation) return
    if (result.ok) {
      state.retries = 0
      diag(
        `rotate-outcome ok=true status=${result.outcome?.status ?? "unknown"} mode=${mode} ` +
          `probe=${result.probe ?? result.outcome?.probe ?? "unknown"} tries=${result.tries} ` +
          `ip_before=${result.outcome?.ip_before ?? "none"} ip_after=${result.outcome?.ip_after ?? "none"}`,
      )
      try {
        const cleared = await clearLocalLimitState()
        diag(
          `limits-cleared json=${cleared.json_keys} kv=${cleared.kv_keys} ` +
            `drafts=${cleared.draft_keys} files=${cleared.files}`,
        )
      } catch (error) {
        diag(`limits-clear-failed error=${errorText(error)}`)
      }
      if (gen !== state.generation) return
      settlePending(result.outcome, mode)
      return
    }
    diag(
      `rotate-outcome ok=false status=${result.outcome?.status ?? "none"} mode=${mode} ` +
        `probe=${result.probe ?? result.outcome?.probe ?? "unknown"} tries=${result.tries} ` +
        `step=${result.outcome?.step ?? "none"} rateLimited=${result.rateLimited === true} ` +
        `paused=${result.paused === true} error=${result.outcome?.error ?? "none"}`,
    )
    if (result.rateLimited || result.paused) {
      state.rotationRequested = false
      state.retries = 0
      noteCooldown(result.outcome?.mode ?? mode, result.outcome?.retryAfterMs ?? result.pauseMs)
    }
    const retry = !result.rateLimited && !result.paused && shouldRetryRotation(result, hasPending(), state.retries)
    if (retry) {
      state.retries += 1
      console.warn("[hrazcode-auto-rotate] no working address yet; waiting chats stay paused, trying again in 3 minutes")
      state.retryWaiting = true
      let waited: "done" | "empty" | "cancelled"
      try {
        waited = await waitForRetry(gen)
      } finally {
        state.retryWaiting = false
      }
      if (waited === "cancelled") return
      if (waited === "empty") {
        settlePending(result.outcome, mode)
        return
      }
      continue
    }
    settlePending(result.outcome, mode)
    return
  }
}

function ensureController(ctx: ProbeContext): void {
  if (state.controller) return
  const gen = state.generation
  const run = runController(ctx, gen)
    .catch((error: unknown) => {
      console.warn(`[hrazcode-auto-rotate] controller failed: ${String(error)}`)
      if (gen !== state.generation) return
      // Never leave chats waiting on a controller that is gone: release them
      // so their retry hooks fall through to the original provider error.
      state.rotationRequested = false
      state.retries = 0
      settlePending(undefined)
    })
    .finally(() => {
      if (state.controller === run) state.controller = undefined
      if (gen === state.generation && hasWork() && !state.controller) ensureController(ctx)
    })
  state.controller = run
}

function requestRotation(
  ctx: ProbeContext,
  sessionID: string,
  model: Model.Ref | undefined,
  resume: boolean,
  mode: RotationMode,
): void {
  const current = Date.now()
  pruneReady(current)
  pruneProbeDone(current)
  prunePending(current)
  pruneTurnLatch(current)
  pruneIpCooldown(current)
  if (model) state.probeModel = model
  const live = rotationMode(HrazcodeSettings.resolved(), getEgressSnapshot(), {
    allowRotating: state.roundActive,
  })
  if (live !== mode) {
    // A Direct request, a settings/snapshot mismatch, or a non-ready tunnel
    // must not start or rotate anything, and must not leave a stale waiter
    // that a retry hook could resume from.
    abandonWaiter(sessionID)
    return
  }
  if (inCooldown(current)) {
    // Do not queue another doomed rotation or leave chats waiting while a
    // WARP registration backoff or hourly cap is active.
    state.rotationRequested = false
    settlePending(undefined)
    return
  }
  if (resume && sessionID) {
    const existing = state.pending.get(sessionID)
    if (existing && existing.mode !== mode) abandonWaiter(sessionID)
    if (!state.pending.has(sessionID)) {
      state.ready.delete(sessionID)
      state.pending.set(sessionID, createWaiter(sessionID, mode))
    }
  }
  // Coalesce triggers that arrive while a rotation round or retry wait is
  // already running: waiting chats share the outcome and retries are not
  // reset. Without resume, queue at most one follow-up round.
  if (state.controller) {
    if (state.roundActive || state.retryWaiting) {
      if (!resume || !sessionID) state.rotationRequested = true
      return
    }
    state.rotationRequested = true
    return
  }
  state.rotationRequested = true
  state.retries = 0
  ensureController(ctx)
}

function isOpencodeURL(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase()
    return h === "opencode.ai" || h.endsWith(".opencode.ai")
  } catch {
    return false
  }
}

async function readBody(response: Response): Promise<string> {
  try {
    const clone = response.clone()
    return await clone.text()
  } catch {
    return ""
  }
}

const QUOTA_BODY = /FreeUsageLimitError/

function autoResetRotationMode(url: string): RotationMode | undefined {
  const settings = HrazcodeSettings.resolved()
  if (!settings.autoRotate) return undefined
  const snapshot = getEgressSnapshot()
  const mode = rotationMode(settings, snapshot)
  if (!mode) return undefined
  const decision = decideRoute(snapshot.mode, url, snapshot)
  if (decision.route !== mode || decision.reason === "not-ready") return undefined
  return mode
}

function pruneAutoResetState(now: number): void {
  const cutoff = now - Math.max(0, timing.autoWindowMs)
  for (const [id, at] of autoState.lastPromptAt) {
    if (at <= cutoff) autoState.lastPromptAt.delete(id)
  }
  while (autoState.waveWindow.length > 0 && autoState.waveWindow[0]! <= cutoff) autoState.waveWindow.shift()
}

function autoResetWindowExhausted(now: number): boolean {
  pruneAutoResetState(now)
  return autoState.waveWindow.length >= Math.max(1, timing.autoMaxWavesPerWindow)
}

/**
 * Entry point from the http.response hook. Admission is deliberately cheap:
 * a spent rolling window is logged and ignored; anything else is queued with
 * its arrival time and picked up by the single in-flight wave loop. A limit
 * that arrives after this session's last "continue" prompt is a real repeat
 * and always schedules another wave.
 */
function scheduleAutoReset(
  ctx: ProbeContext,
  services: AutoResetServices,
  sessionID: string,
  url: string,
): void {
  const now = Date.now()
  pruneAutoResetState(now)
  if (autoResetWindowExhausted(now)) {
    writeDiag(
      `[auto-reset] wave window exhausted max=${Math.max(1, timing.autoMaxWavesPerWindow)} window_ms=${Math.max(0, timing.autoWindowMs)} session=${sessionID}`,
    )
    return
  }
  const existing = autoState.pending.get(sessionID)
  if (!existing || now >= existing.at) {
    autoState.pending.set(sessionID, { sessionID, url, at: now })
  }
  if (autoState.running) return
  autoState.running = true
  const gen = autoState.generation
  void runAutoResetLoop(ctx, services, gen).catch((error: unknown) => {
    console.warn(`[hrazcode-auto-rotate] auto reset wave failed: ${String(error)}`)
  })
}

function autoResetReset(services: AutoResetServices) {
  return resetUsageAndRotate({
    db: services.db,
    afterCounters: resetAutoRotateState,
    burnCurrent: false,
    rotate: false,
    manual: false,
  })
}

async function runAutoResetLoop(ctx: ProbeContext, services: AutoResetServices, gen: number): Promise<void> {
  try {
    while (gen === autoState.generation) {
      if (autoState.pending.size === 0) return
      // One wave at a time: triggers that land during a pass are drained by a
      // follow-up pass once the wave cooldown elapses, never concurrently.
      const wait = autoState.waveCooldownUntil - Date.now()
      if (wait > 0) {
        await plainSleep(wait)
        if (gen !== autoState.generation) return
      }
      const at = Date.now()
      if (autoResetWindowExhausted(at)) {
        writeDiag(
          `[auto-reset] wave window exhausted max=${Math.max(1, timing.autoMaxWavesPerWindow)} window_ms=${Math.max(0, timing.autoWindowMs)}`,
        )
        autoState.pending.clear()
        return
      }
      const batch: AutoResetTrigger[] = []
      for (const [sessionID, trigger] of [...autoState.pending.entries()]) {
        autoState.pending.delete(sessionID)
        // A trigger that arrived before this session's last "continue" prompt
        // belongs to the same failed request; any newer arrival is a repeat
        // limit and must schedule another wave.
        if (trigger.at <= (autoState.lastPromptAt.get(sessionID) ?? 0)) continue
        batch.push(trigger)
      }
      if (batch.length === 0) continue
      autoState.waveCooldownUntil = at + Math.max(0, timing.autoWaveCooldownMs)
      autoState.waveWindow.push(at)
      await runAutoResetPass(ctx, services, gen, batch)
    }
  } finally {
    // clearAutoResetState()/gen change resets `running` itself; only the
    // owning generation may touch it here.
    if (gen === autoState.generation) autoState.running = false
  }
}

async function autoResetRotateUntilClear(
  ctx: ProbeContext,
  url: string,
  mode: RotationMode,
  gen: number,
): Promise<AutoResetRotationResult> {
  const maxAttempts = Math.max(1, Math.floor(timing.autoRotateMaxAttempts))
  const model = state.probeModel ?? Model.Ref.parse(PROBE_MODEL)
  const retryDelayMs = Math.max(0, timing.autoRotateRetryDelayMs)
  let egress: RotationOutcome | undefined
  let probe: ProbeState | undefined
  let rounds = 0
  const seen = new Set<string>()
  const initial = canonicalEgressIdentity(getEgressSnapshot().exitIp)
  if (initial) seen.add(initial)

  // The address that hit the limit is spent before the first disconnect/connect.
  burnCurrentEgressIp("quota limit")

  const waitRetry = async (): Promise<boolean> => {
    if (retryDelayMs <= 0) return gen === autoState.generation
    const cancelled = await cancellableSleep(retryDelayMs)
    return !cancelled && gen === autoState.generation
  }

  while (rounds < maxAttempts) {
    if (gen !== autoState.generation) return { egress, probe, rounds, stopped: true }
    const settings = HrazcodeSettings.resolved()
    const live = getEgressSnapshot()
    if (settings.egress !== mode || live.mode !== mode || autoResetRotationMode(url) !== mode) {
      return { egress, probe, rounds, stopped: true }
    }
    rounds += 1
    // rotateEgress registers a fresh identity, stops the current WARP/Tor
    // tunnel, then starts the new one: one disconnect/connect cycle per round.
    const outcome = await safeRotate(mode)
    if (gen !== autoState.generation) return { egress: outcome, probe, rounds, stopped: true }
    egress = outcome
    if (outcome.status === "failed") {
      if (outcome.step === "rate-limit" || outcome.retryAfterMs !== undefined) {
        return { egress, probe, rounds }
      }
      if (outcome.step === "mode" || outcome.step === "cancelled") {
        return { egress, probe, rounds, stopped: true }
      }
      probe = "failed"
      return { egress, probe, rounds }
    }
    if (outcome.status === "same_ip") {
      // No new address to test; the exit IP is still the spent one, so treat
      // this round as still limited and rotate again when budget remains.
      probe = "limit"
      if (rounds >= maxAttempts) return { egress, probe, rounds }
      if (!(await waitRetry())) return { egress, probe, rounds, stopped: true }
      continue
    }
    const ip = outcome.ip_after ?? getEgressSnapshot().exitIp ?? ""
    const identity = canonicalEgressIdentity(ip)
    if (!identity) {
      // Without a new exit address there is nothing verified to continue on.
      probe = "failed"
      return { egress, probe, rounds }
    }
    if (seen.has(identity) || isBurnedIp(identity)) {
      probe = "limit"
      if (rounds >= maxAttempts) return { egress, probe, rounds }
      if (!(await waitRetry())) return { egress, probe, rounds, stopped: true }
      continue
    }
    seen.add(identity)
    const result = await probeState(ctx, model, state.generation, ip)
    if (gen !== autoState.generation) return { egress, probe: result.state, rounds, stopped: true }
    if (result.state === "stopped") return { egress, probe: "stopped", rounds, stopped: true }
    probe = result.state
    if (result.state === "ok") return { egress, probe: "ok", rounds }
    if (result.state !== "limit") return { egress, probe: result.state, rounds }

    // Still limited on the fresh address: burn it and retest on a clean probe
    // chat after the next disconnect/connect cycle.
    burnEgressIp(ip, "quota limit", mode)
    if (rounds >= maxAttempts) return { egress, probe: "limit", rounds }
    const previousProbe = loadProbeStore().sid
    resetProbeStore()
    if (previousProbe) await deleteProbeSession(ctx, previousProbe, state.generation)
    if (gen !== autoState.generation) return { egress, probe: "limit", rounds, stopped: true }
    if (!(await waitRetry())) return { egress, probe: "limit", rounds, stopped: true }
  }
  return { egress, probe, rounds }
}

type AutoResetPromptDecision = {
  readonly prompt: boolean
  readonly reason: string
}

/**
 * A wave only sends "continue" when rotation actually moved the session to a
 * fresh exit and the probe did not see the limit there. Prompting after a
 * failed, rate-limited, skipped or still-limited rotation would retry into the
 * same uncompensated limit, trigger another wave, and repeat indefinitely.
 */
function autoResetPromptDecision(
  rotate: boolean,
  egress: RotationOutcome | undefined,
  probe: ProbeState | undefined,
): AutoResetPromptDecision {
  if (!rotate) return { prompt: false, reason: "rotation-skipped" }
  if (!egress) return { prompt: false, reason: "rotation-missing" }
  if (egress.status === "failed") return { prompt: false, reason: `rotation-failed:${egress.step ?? "unknown"}` }
  if (egress.status === "same_ip") return { prompt: false, reason: "rotation-same-ip" }
  if (probe === "ok") return { prompt: true, reason: "probe-ok" }
  if (probe === "unknown") return { prompt: true, reason: "probe-unknown" }
  return { prompt: false, reason: `probe-${probe ?? "none"}` }
}

async function runAutoResetPass(
  ctx: ProbeContext,
  services: AutoResetServices,
  gen: number,
  triggers: ReadonlyArray<AutoResetTrigger>,
): Promise<void> {
  if (gen !== autoState.generation) return
  const url = triggers[0]?.url ?? ""
  const mode = autoResetRotationMode(url)
  const rotate = mode !== undefined
  let egress: RotationOutcome | undefined
  let probe: ProbeState | undefined
  let rounds = 0
  try {
    const result = await Effect.runPromise(autoResetReset(services))
    egress = result.egress
  } catch (error) {
    // A failed local reset is logged; rotation (when eligible) and the
    // prompt gate below still decide whether "continue" is safe to send.
    console.warn(`[hrazcode-auto-rotate] auto reset failed: ${String(error)}`)
  }
  if (gen !== autoState.generation) return

  if (rotate) {
    const rotated = await autoResetRotateUntilClear(ctx, url, mode, gen)
    egress = rotated.egress ?? egress
    probe = rotated.probe
    rounds = rotated.rounds
    if (gen !== autoState.generation) return
  }

  const triggerIDs = triggers.map((trigger) => trigger.sessionID)
  const decision = autoResetPromptDecision(rotate, egress, probe)
  const baseLog =
    `[auto-reset] triggers=${triggerIDs.join(",")} rotate=${rotate ? mode : "none"} ` +
    `egress=${egress?.status ?? "skipped"} probe=${probe ?? "none"} rounds=${rounds} ` +
    `prompt=${decision.prompt ? "yes" : "no"} reason=${decision.reason}`
  if (!decision.prompt) {
    writeDiag(baseLog)
    return
  }

  const active = await waitForAutoResetSettle(services, gen, triggerIDs)
  if (gen !== autoState.generation) return
  const participants = await collectAutoResetParticipants(ctx, gen, triggers, active)
  if (gen !== autoState.generation) return
  writeDiag(`${baseLog} participants=${participants.join(",") || "none"}`)

  for (const sessionID of participants) {
    if (gen !== autoState.generation) return
    // Mark at prompt time (not admission): a limit that arrives after this
    // prompt is a real repeat and will schedule the next wave.
    const now = Date.now()
    autoState.lastPromptAt.set(sessionID, now)
    try {
      await Effect.runPromise(ctx.session.prompt({ sessionID: Session.ID.make(sessionID), text: AUTO_PROMPT_TEXT }))
    } catch (error) {
      // One chat refusing the prompt must not stop the rest of the wave.
      console.warn(`[hrazcode-auto-rotate] auto reset prompt failed for ${sessionID}: ${String(error)}`)
    }
  }
}

async function readActiveSessions(services: AutoResetServices): Promise<ReadonlySet<string>> {
  try {
    const active = await Effect.runPromise(services.execution.active)
    return new Set(Array.from(active, (id) => String(id)))
  } catch {
    return new Set()
  }
}

async function waitForAutoResetSettle(
  services: AutoResetServices,
  gen: number,
  triggerIDs: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> {
  const waitMs = Math.max(0, timing.autoSettleWaitMs)
  const pollMs = Math.max(1, timing.autoSettlePollMs)
  const deadline = Date.now() + waitMs
  const waiting = new Set(triggerIDs)
  let active = await readActiveSessions(services)
  while (gen === autoState.generation) {
    let busy = false
    for (const id of waiting) {
      if (active.has(id)) {
        busy = true
        break
      }
    }
    if (!busy) return active
    const remaining = deadline - Date.now()
    if (remaining <= 0) return active
    await plainSleep(Math.min(pollMs, remaining))
    if (gen !== autoState.generation) return active
    active = await readActiveSessions(services)
  }
  return active
}

/** Walk parentID up to the root; skip probes, missing sessions and cycles. */
async function resolveAutoResetRoot(ctx: ProbeContext, sessionID: string): Promise<string | undefined> {
  if (isProbeSessionID(sessionID)) return undefined
  const maxDepth = Math.max(0, timing.autoParentMaxDepth)
  let current = sessionID
  for (let depth = 0; ; depth += 1) {
    const result = await runSessionEffect(() => ctx.session.get({ sessionID: Session.ID.make(current) }))
    if (!result.ok) return undefined
    const info = result.value as { readonly parentID?: unknown } | undefined
    const parentID = info?.parentID
    if (parentID === undefined || parentID === null) return current
    if (depth >= maxDepth) return undefined
    const parent = String(parentID)
    if (parent === current || isProbeSessionID(parent)) return undefined
    current = parent
  }
}

async function collectAutoResetParticipants(
  ctx: ProbeContext,
  gen: number,
  triggers: ReadonlyArray<AutoResetTrigger>,
  active: ReadonlySet<string>,
): Promise<string[]> {
  const cap = Math.max(1, timing.autoParticipantCap)
  const participants: string[] = []
  const seen = new Set<string>()
  const add = (id: string): void => {
    if (participants.length >= cap || seen.has(id)) return
    seen.add(id)
    participants.push(id)
  }

  // The chats that actually hit the limit are prompted as they are (a child
  // subagent session gets its own "continue"; only the active sweep roots).
  for (const trigger of triggers) {
    if (participants.length >= cap) break
    const sessionID = trigger.sessionID
    if (isProbeSessionID(sessionID) || seen.has(sessionID)) continue
    const existing = await runSessionEffect(() => ctx.session.get({ sessionID: Session.ID.make(sessionID) }))
    if (gen !== autoState.generation) return participants
    if (!existing.ok) continue
    add(sessionID)
  }

  // Every other executing chat is represented by its root session so a
  // subagent is never prompted in place of the chat the user sees.
  for (const id of active) {
    if (participants.length >= cap) break
    const root = await resolveAutoResetRoot(ctx, id)
    if (gen !== autoState.generation) return participants
    if (root === undefined) continue
    add(root)
  }
  return participants
}

export type AutoRotateTestOverrides = {
  readonly timing?: Partial<AutoRotateTiming>
  readonly rotate?: () => Promise<RotationOutcome>
  readonly traceOverride?: (proxyHttpUrl: string) => Promise<TraceCheck>
  readonly failController?: string
}

function clearAutoRotateState(): void {
  for (const cancel of [...sleepers]) cancel()
  sleepers.clear()
  state.generation += 1
  state.last = 0
  state.streak = 0
  state.retries = 0
  state.rotationRequested = false
  state.roundActive = false
  state.retryWaiting = false
  state.cooldownUntil = 0
  state.cooldownMode = undefined
  state.controller = undefined
  state.probeModel = undefined
  controllerFailure = undefined
  const waiters = [...state.pending.values()]
  state.pending.clear()
  for (const waiter of waiters) {
    if (!waiter.settled) {
      waiter.settled = true
      waiter.resolve(undefined)
    }
  }
  state.ready.clear()
  state.probing.clear()
  state.probeDone.clear()
  state.turnLatch.clear()
  state.ipCooldown.clear()
  state.roundSessions.clear()
  resetProbeStore()
}

/**
 * Clear auto-rotate cooldown, probe and waiting-chat state after a usage-limit
 * reset. Waiting chats resume directly, the persisted probe store (including
 * its reused session and last spent address) is removed, and any controller
 * still running is invalidated without touching tunnels or sessions.
 */
export function resetAutoRotateState(): void {
  clearAutoRotateState()
}

/** Test seam: clear module state and pending waits without touching processes. */
export function _resetAutoRotateForTests(overrides: AutoRotateTestOverrides = {}): void {
  clearAutoRotateState()
  clearAutoResetState()
  timing = { ...DEFAULT_TIMING, probeMode: defaultProbeMode(), ...overrides.timing }
  rotateOverride = overrides.rotate
  traceOverride = overrides.traceOverride
  controllerFailure = overrides.failController
}

export const Plugin = define({
  id: "hrazcode.auto-rotate",
  effect: Effect.fn("HrazcodeAutoRotatePlugin")(function* (ctx) {
    const database = yield* Database.Service
    const execution = yield* SessionExecution.Service
    const autoServices: AutoResetServices = { db: database.db, execution }

    const hook = (event: SessionHooks["http.response"]) =>
      Effect.gen(function* () {
        const sessionID = String(event.sessionID)
        if (isProbeSessionID(sessionID)) return
        if (!isOpencodeURL(event.request.url)) return
        const status = event.response.status
        if (status !== 429 && status !== 403) return

        const body = yield* Effect.promise(() => readBody(event.response))
        if (!QUOTA_BODY.test(body)) return

        const settings = HrazcodeSettings.resolved()
        if (settings.autoReset) {
          // Default path: reset usage counters (+ rotate egress when the live
          // gate allows it), then send "continue" to the triggering chat and
          // active roots. The hook returns immediately so the failed request
          // can settle before the wave prompts those sessions.
          scheduleAutoReset(ctx, autoServices, sessionID, event.request.url)
          return
        }
        if (!settings.autoRotate) return
        const snapshot = getEgressSnapshot()
        const mode = rotationMode(settings, snapshot, { allowRotating: state.roundActive })
        if (!mode) {
          // Direct mode, a settings/snapshot mismatch, or a failed/off tunnel:
          // never burn the current IP or start/rotate a tunnel from here.
          abandonWaiter(sessionID)
          return
        }
        const decision = decideRoute(snapshot.mode, event.request.url, snapshot)
        if (decision.route !== mode || decision.reason === "not-ready") {
          // The request actually left Direct (NO_PROXY, loopback/private, or
          // a non-Tor host), so rotating the tunnel would burn the wrong mode.
          abandonWaiter(sessionID)
          return
        }

        const current = Date.now()
        pruneTurnLatch(current)
        pruneIpCooldown(current)
        const eventModel = (event as { readonly model?: Model.Ref }).model
        const modelName = eventModel ? modelKey(eventModel) : undefined

        const latched = state.turnLatch.get(sessionID)
        if (latched && current - latched.at < timing.turnLatchMs) {
          if (!latched.model || !modelName || latched.model === modelName) {
            diag(
              `suppress session=${sessionID} reason=turn-latch model=${modelName ?? "unknown"} ` +
                `rotated=${latched.rotated}`,
            )
            return
          }
          // A different model in the same turn is a separate refusal event.
          state.turnLatch.delete(sessionID)
        } else if (latched) {
          state.turnLatch.delete(sessionID)
        }

        const triggerIdentity = canonicalEgressIdentity(snapshot.exitIp)
        if (ipInCooldown(sessionID, triggerIdentity, current)) {
          diag(`suppress session=${sessionID} reason=ip-cooldown ip=${triggerIdentity} mode=${mode}`)
          abandonWaiter(sessionID)
          return
        }

        state.turnLatch.set(sessionID, {
          ...(modelName ? { model: modelName } : {}),
          at: current,
          rotated: false,
        })
        if (triggerIdentity) noteIpCooldown(sessionID, triggerIdentity, current)
        state.roundSessions.add(sessionID)
        diag(`trigger session=${sessionID} mode=${mode} ip=${triggerIdentity ?? "unknown"} model=${modelName ?? "unknown"}`)

        burnCurrentEgressIp("quota limit")
        requestRotation(ctx, sessionID, eventModel, settings.resumeAfterRotation, mode)
      }).pipe(Effect.catch(() => Effect.void))

    const retry = (event: SessionHooks["retry"]) =>
      Effect.gen(function* () {
        const sessionID = String(event.sessionID)
        if (isProbeSessionID(sessionID)) return
        if (HrazcodeSettings.resolved().autoReset) {
          // Auto reset drives recovery by prompting "continue" after the wave
          // settles; the retry hook only drops any legacy waiter and never
          // touches the provider retry decision.
          abandonWaiter(sessionID)
          return
        }
        if (!isFreePoolLimit(event.error.type)) {
          abandonWaiter(sessionID)
          return
        }
        const settings = HrazcodeSettings.resolved()
        if (!settings.resumeAfterRotation || settings.egress === "direct") {
          abandonWaiter(sessionID)
          return
        }
        const snapshot = getEgressSnapshot()
        if (snapshot.mode !== settings.egress) {
          abandonWaiter(sessionID)
          return
        }
        const waiter = state.pending.get(sessionID)
        if (waiter) {
          if (waiter.mode !== settings.egress) {
            abandonWaiter(sessionID)
            return
          }
          const outcome = yield* Effect.promise(() => waitForWaiter(waiter))
          const ready = state.ready.get(sessionID)
          if (ready && ready.outcome === outcome) state.ready.delete(sessionID)
          if (!outcome) {
            diag(`resume-skipped session=${sessionID} mode=${waiter.mode} reason=no-outcome source=waiter`)
            return
          }
          const latest = HrazcodeSettings.resolved()
          const live = getEgressSnapshot()
          if (!latest.resumeAfterRotation || latest.egress !== waiter.mode || live.mode !== waiter.mode) {
            diag(`resume-skipped session=${sessionID} mode=${waiter.mode} reason=mode-changed source=waiter`)
            abandonWaiter(sessionID)
            return
          }
          const decision = resumeDecision(event.error.type, outcome, latest)
          if (decision) {
            event.decision = decision
            diag(
              `resume session=${sessionID} mode=${waiter.mode} status=${outcome.status} ` +
                `probe=${outcome.probe ?? "unknown"} source=waiter`,
            )
          } else {
            diag(
              `resume-skipped session=${sessionID} mode=${waiter.mode} status=${outcome.status} ` +
                `probe=${outcome.probe ?? "unknown"} source=waiter`,
            )
          }
          return
        }
        const mode = rotationMode(settings, snapshot)
        if (!mode) {
          abandonWaiter(sessionID)
          return
        }
        const ready = state.ready.get(sessionID)
        if (!ready) return
        if (ready.mode !== mode) {
          state.ready.delete(sessionID)
          return
        }
        state.ready.delete(sessionID)
        const decision = resumeDecision(event.error.type, ready.outcome, settings)
        if (decision) {
          event.decision = decision
          diag(
            `resume session=${sessionID} mode=${ready.mode} status=${ready.outcome.status} ` +
              `probe=${ready.outcome.probe ?? "unknown"} source=ready`,
          )
        } else {
          diag(
            `resume-skipped session=${sessionID} mode=${ready.mode} status=${ready.outcome.status} ` +
              `probe=${ready.outcome.probe ?? "unknown"} source=ready`,
          )
        }
      }).pipe(Effect.catch(() => Effect.void))

    const prompt = (event: SessionHooks["prompt"]) =>
      Effect.sync(() => {
        const sessionID = String(event.sessionID)
        state.turnLatch.delete(sessionID)
        state.ready.delete(sessionID)
        diag(`reset session=${sessionID} reason=prompt`)
      }).pipe(Effect.catch(() => Effect.void))

    const idle = (event: SessionHooks["experimental.idle"]) =>
      Effect.sync(() => {
        const sessionID = String(event.sessionID)
        state.turnLatch.delete(sessionID)
        diag(`reset session=${sessionID} reason=idle`)
      }).pipe(Effect.catch(() => Effect.void))

    yield* ctx.session.hook("http.response", hook)
    yield* ctx.session.hook("retry", retry)
    yield* ctx.session.hook("prompt", prompt)
    yield* ctx.session.hook("experimental.idle", idle)
  }),
})
