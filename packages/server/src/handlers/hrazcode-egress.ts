import { Bus } from "@opencode/core/bus"
import {
  clearBurnedEgressIps,
  getBurnedIps,
  getClientDescriptor,
  getEgressState,
  getIpUsage,
  getRotationHistory,
  previewEgressRoute,
  readinessEgress,
  rotateEgress,
  setupEgress,
  shutdownEgressService,
  startEgressService,
  stopEgress,
  testEgress,
} from "@opencode/core/hrazcode-egress"
import { verifyTorConfig } from "@opencode/core/hrazcode-tor"
import { HrazcodeEvent } from "@opencode/schema/hrazcode-event"
import { autoResetActivity, clearAutoResetActivity } from "@opencode/util/hrazcode-auto-reset-history"
import {
  buildEgressDebugReport,
  diagLogPath,
  publicEgressState,
  readDiagTail,
  redactDiagnosticText,
  subscribeEgress,
  type EgressSnapshot,
} from "@opencode/util/hrazcode-egress-state"
import { inspect, torTransportBinaryStatus } from "@opencode/util/hrazcode-dependencies"
import * as HrazcodeSettings from "@opencode/util/hrazcode-settings"
import { Effect, Option, Queue, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "../auth"
import { authorizedRequest, unauthorizedResponse } from "../middleware/authorization"
import { hrazcodePreflight } from "./hrazcode-reset"

function json(body: unknown, status?: number) {
  return HttpServerResponse.jsonUnsafe(body, status === undefined ? undefined : { status })
}

function loopbackRequest(request: HttpServerRequest.HttpServerRequest): boolean {
  return Option.match(request.remoteAddress, {
    onNone: () => true,
    onSome: (address) => {
      const host = address.replace(/^::ffff:/i, "").toLowerCase()
      return host === "::1" || host === "127.0.0.1" || host.startsWith("127.")
    },
  })
}

function authorize(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info) {
  if (!ServerAuth.required(config)) return Effect.succeed(true)
  return authorizedRequest(request, config)
}

function eventState(snapshot: EgressSnapshot): Schema.Json {
  return JSON.parse(JSON.stringify(publicEgressState(snapshot))) as Schema.Json
}

export const HrazcodeEgressLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const auth = yield* ServerAuth.Config

    const queue = yield* Queue.unbounded<EgressSnapshot>()
    const unsubscribe = subscribeEgress((snapshot) => Queue.offerUnsafe(queue, snapshot))
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          const snapshot = yield* Queue.take(queue)
          yield* bus.publish(HrazcodeEvent.EgressUpdated, { state: eventState(snapshot) })
        }
      }).pipe(
        Effect.catchCause((cause) => Effect.logError("hrazcode egress event publish failed", { cause })),
      ),
    )

    yield* Effect.promise(() => startEgressService())
    yield* Effect.addFinalizer(() => Effect.promise(() => shutdownEgressService()))

    const guard = (request: HttpServerRequest.HttpServerRequest, options: { readonly loopback?: boolean } = {}) =>
      Effect.gen(function* () {
        if (!(yield* authorize(request, auth))) return unauthorizedResponse(request)
        if (options.loopback && !loopbackRequest(request))
          return json({ ok: false, error: "The egress client descriptor is only available on loopback." }, 403)
        return undefined
      })

    yield* router.add("OPTIONS", "/_hrazcode/egress", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/client", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/setup", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/test", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/rotate", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/stop", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/readiness", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/preview", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/probe", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/history", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/auto-reset", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/auto-reset/clear", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/log", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/logs", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/diagnostics", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/burned/clear", hrazcodePreflight)
    yield* router.add("OPTIONS", "/_hrazcode/egress/bridges/test", hrazcodePreflight)

    yield* router.add(
      "GET",
      "/_hrazcode/egress",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        return json({ ok: true, state: getEgressState() })
      }),
    )

    yield* router.add(
      "GET",
      "/_hrazcode/egress/client",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request, { loopback: true })
        if (rejected) return rejected
        return json({ ok: true, ...getClientDescriptor() })
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/setup",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const result = yield* Effect.promise(() => setupEgress())
        return json(result)
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/test",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        const target = typeof input.url === "string" && input.url.trim() ? input.url.trim() : undefined
        const result = yield* Effect.promise(() => testEgress(target))
        return json(result)
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/rotate",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const outcome = yield* Effect.promise(() => rotateEgress(undefined, { manual: true }))
        return json({
          ok: outcome.status !== "failed",
          state: getEgressState(),
          outcome,
          error: outcome.error,
        })
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/stop",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const result = yield* Effect.promise(() => stopEgress())
        return json(result)
      }),
    )

    yield* router.add(
      "GET",
      "/_hrazcode/egress/readiness",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        return json({ ok: true, ...readinessEgress() })
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/preview",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        if (typeof input.url !== "string" || !input.url.trim())
          return json({ ok: false, error: "url is required" }, 400)
        const preview = previewEgressRoute(input.url.trim())
        return json(preview, preview.ok ? 200 : 400)
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/probe",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        const target = typeof input.url === "string" ? input.url.trim() : ""
        if (!target) return json({ ok: false, error: "url is required" }, 400)
        const result = yield* Effect.promise(() => testEgress(target))
        return json({ ok: result.ok, state: result.state, probe: result.probe, error: result.error })
      }),
    )

    yield* router.add(
      "GET",
      "/_hrazcode/egress/history",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        return json({
          ok: true,
          rotations: getRotationHistory(50),
          burned: getBurnedIps(),
          usage: getIpUsage(),
        })
      }),
    )

    yield* router.add(
      "GET",
      "/_hrazcode/egress/auto-reset",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const url = new URL(request.url, "http://localhost")
        const raw = Number(url.searchParams.get("limit"))
        const limit = Number.isFinite(raw) && raw > 0 ? Math.min(100, Math.floor(raw)) : 50
        return json({ ok: true, entries: autoResetActivity(limit) })
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/auto-reset/clear",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        clearAutoResetActivity()
        return json({ ok: true, entries: [] })
      }),
    )

    yield* router.add(
      "GET",
      "/_hrazcode/egress/log",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        return json({ ok: true, entries: getEgressState().requestLog ?? [] })
      }),
    )

    yield* router.add(
      "GET",
      "/_hrazcode/egress/logs",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const url = new URL(request.url, "http://localhost")
        const raw = Number(url.searchParams.get("tail"))
        const limit = Number.isFinite(raw) && raw > 0 ? Math.min(2000, Math.floor(raw)) : 200
        const tail = readDiagTail(limit)
        return json({
          ok: true,
          path: tail.path,
          lines: tail.lines,
          bytes: tail.bytes,
          dropped: tail.dropped,
        })
      }),
    )

    yield* router.add(
      "GET",
      "/_hrazcode/egress/diagnostics",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const url = new URL(request.url, "http://localhost")
        const report = inspect()
        const settings = HrazcodeSettings.resolved()
        const snapshot = getEgressState()
        const safeSettings = {
          ...settings,
          torBridges: settings.torBridges.map((line) => {
            const transport = line.trim().split(/\s+/)[0] ?? "bridge"
            return `${transport} [redacted]`
          }),
        }
        const includeBridges = url.searchParams.get("includeBridges") === "1"
        const reportText = buildEgressDebugReport({
          app: {
            platform: process.platform,
            arch: process.arch,
            node: process.version,
            pid: process.pid,
            dataDir: diagLogPath(),
          },
          settings: includeBridges ? settings : safeSettings,
          dependencies: report.dependencies,
          snapshot,
          rotations: getRotationHistory(50),
          autoResets: autoResetActivity(50),
          burned: getBurnedIps(),
          requestLog: snapshot.requestLog ?? [],
          ipUsage: snapshot.ipUsage ?? [],
          extra: { logPath: diagLogPath(), settingsPath: HrazcodeSettings.filePath() },
        })
        if (url.searchParams.get("format") === "json") {
          return json({
            ok: true,
            report: redactDiagnosticText(reportText),
            logPath: diagLogPath(),
            settingsPath: HrazcodeSettings.filePath(),
          })
        }
        return json({
          ok: true,
          report: reportText,
          logPath: diagLogPath(),
          settingsPath: HrazcodeSettings.filePath(),
        })
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/bridges/test",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        let bridges: string[] | undefined
        if ("bridges" in input && input.bridges !== undefined) {
          if (!Array.isArray(input.bridges) || input.bridges.some((item) => typeof item !== "string"))
            return json({ ok: false, error: "bridges must be an array of bridge lines" }, 400)
          const normalized = HrazcodeSettings.normalizeTorBridges(input.bridges as string[])
          if (normalized.errors.length > 0)
            return json({ ok: false, error: `invalid torBridges: ${normalized.errors[0]}` }, 400)
          bridges = normalized.bridges
        }
        const result = yield* Effect.promise(() => verifyTorConfig(bridges ? { bridges } : {}))
        return json({ ...result, torTransports: torTransportBinaryStatus() })
      }),
    )

    yield* router.add(
      "POST",
      "/_hrazcode/egress/burned/clear",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        clearBurnedEgressIps()
        return json({ ok: true, state: getEgressState(), burned: getBurnedIps() })
      }),
    )

  }),
)
