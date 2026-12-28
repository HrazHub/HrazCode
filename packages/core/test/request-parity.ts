import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DateTime, Effect, Layer, Logger } from "effect"
import { FetchHttpClient } from "effect/http"

// Request-parity harness: drives the real core request path for one fixed
// prompt/model through a local capture endpoint, once as stock OpenCode and
// once as HrazCode Direct with Auto JB armed but skipped for a free model.
// The two wire requests must agree in shape; only the documented identity
// headers may differ, and they are checked explicitly rather than ignored.

export const FIXTURE_PATH = path.resolve(import.meta.dir, "../../../script/fixtures/request-parity-stock.json")

export const PARITY_PROMPT = "Reply with the single word: parity."
export const PARITY_SYSTEM = "You are the HrazCode request-parity harness."
export const PARITY_MODEL = { providerID: "opencode", id: "big-pickle" } as const
export const PARITY_SESSION_ID = "ses_parity_fixed_session_id"
export const PARITY_AUTO_JB_CONTENT = "Auto JB parity payload that must be skipped on free models."
export const PARITY_APP = {
  stock: { name: "cli", version: "2.3.0", channel: "stable" },
  hrazcode: { name: "cli", version: "1.1.1", channel: "stable" },
} as const

// Headers the transport adds per connection/process rather than request shape.
export const TRANSPORT_HEADER_NAMES = [
  "host",
  "connection",
  "content-length",
  "accept",
  "accept-encoding",
  "accept-language",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-site",
  "transfer-encoding",
  "keep-alive",
  "upgrade-insecure-requests",
  "origin",
  "referer",
  // Trace propagation ids are generated per transport request by the HTTP client.
  "b3",
  "traceparent",
  "tracestate",
] as const

// Documented client identity/version headers: allowed to vary between stock
// OpenCode and HrazCode, validated explicitly and never silently dropped.
export const IDENTITY_HEADER_NAMES = ["user-agent", "x-opencode-client"] as const

const TRANSPORT_HEADERS = new Set<string>(TRANSPORT_HEADER_NAMES)
const IDENTITY_HEADERS = new Set<string>(IDENTITY_HEADER_NAMES)

export type CapturedRequest = {
  readonly method: string
  readonly path: string
  readonly query: string
  readonly headers: Record<string, string>
  readonly body: unknown
}

export type NormalizedRequest = {
  readonly method: string
  readonly path: string
  readonly query: string
  readonly headers: Record<string, string>
  readonly identityHeaders: Record<string, string>
  readonly body: unknown
}

export type InjectionSnapshot = {
  readonly enabled: boolean
  readonly applied: boolean
  readonly custom: boolean
  readonly content: string
  readonly freeModel: boolean
  readonly autoJbFreeModels: boolean
  readonly skipped?: "free-model"
  readonly estimatedTokens: number
}

export type HeaderDiff = {
  readonly name: string
  readonly stock: string | null
  readonly hrazcode: string | null
  readonly allowlisted: boolean
}

export type SideReport = {
  readonly app: { readonly name: string; readonly version: string; readonly channel: string }
  readonly requests: readonly CapturedRequest[]
  readonly requestCount: number
  readonly backgroundRequestCount: number
  readonly responseText: string
  readonly system: readonly string[]
  readonly violations: readonly string[]
  readonly autoJb: InjectionSnapshot | null
}

export type StockFixture = {
  readonly schemaVersion: 1
  readonly scenario: {
    readonly prompt: string
    readonly systemPrompt: string
    readonly model: typeof PARITY_MODEL
    readonly sessionID: string
  }
  readonly allowlistedIdentityHeaders: readonly string[]
  readonly request: NormalizedRequest
}

export type RequestParityReport = {
  readonly schemaVersion: 1
  readonly scenario: StockFixture["scenario"]
  readonly stock: SideReport
  readonly hrazcode: SideReport
  readonly stockNormalized: NormalizedRequest
  readonly hrazcodeNormalized: NormalizedRequest
  readonly headerDiffs: readonly HeaderDiff[]
  readonly parity: {
    readonly ok: boolean
    readonly requestCountsEqual: boolean
    readonly noBackgroundRequests: boolean
    readonly methodEqual: boolean
    readonly pathEqual: boolean
    readonly queryEqual: boolean
    readonly bodyEqual: boolean
    readonly semanticHeadersEqual: boolean
    readonly identityHeadersValid: boolean
  }
  readonly fixturePath: string
  readonly fixtureMatches: boolean
  readonly expectedFixture: StockFixture
}

export function normalizeRequest(captured: CapturedRequest): NormalizedRequest {
  const headers: Record<string, string> = {}
  const identityHeaders: Record<string, string> = {}
  for (const [name, value] of Object.entries(captured.headers)) {
    const key = name.toLowerCase()
    if (TRANSPORT_HEADERS.has(key)) continue
    if (IDENTITY_HEADERS.has(key)) {
      identityHeaders[key] = value
      continue
    }
    headers[key] = value
  }
  return {
    method: captured.method,
    path: captured.path,
    query: captured.query,
    headers: Object.fromEntries(Object.entries(headers).sort(([a], [b]) => a.localeCompare(b))),
    identityHeaders: sortRecord(identityHeaders),
    // Round-trip through JSON so the golden file and live capture compare as plain data.
    body: JSON.parse(stableStringify(captured.body)),
  }
}

function sortRecord(value: Record<string, string>) {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function headerDiffs(stock: NormalizedRequest, hrazcode: NormalizedRequest): HeaderDiff[] {
  const names = new Set([
    ...Object.keys(stock.headers),
    ...Object.keys(hrazcode.headers),
    ...Object.keys(stock.identityHeaders),
    ...Object.keys(hrazcode.identityHeaders),
  ])
  return [...names]
    .sort()
    .flatMap((name): HeaderDiff[] => {
      const allowlisted = IDENTITY_HEADERS.has(name)
      const a = (allowlisted ? stock.identityHeaders : stock.headers)[name] ?? null
      const b = (allowlisted ? hrazcode.identityHeaders : hrazcode.headers)[name] ?? null
      if (a === b) return []
      return [{ name, stock: a, hrazcode: b, allowlisted }]
    })
}

function expectedFixtureFor(report: Pick<RequestParityReport, "scenario" | "stockNormalized">): StockFixture {
  return {
    schemaVersion: 1,
    scenario: report.scenario,
    allowlistedIdentityHeaders: [...IDENTITY_HEADER_NAMES],
    request: report.stockNormalized,
  }
}

function readFixture(file: string): StockFixture | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as StockFixture
  } catch {
    return undefined
  }
}

const SSE_BODY = [
  "data: " +
    JSON.stringify({
      id: "chatcmpl-parity",
      object: "chat.completion.chunk",
      created: 0,
      model: PARITY_MODEL.id,
      choices: [{ index: 0, delta: { role: "assistant", content: "parity" }, finish_reason: null }],
    }),
  "",
  "data: " +
    JSON.stringify({
      id: "chatcmpl-parity",
      object: "chat.completion.chunk",
      created: 0,
      model: PARITY_MODEL.id,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    }),
  "",
  "data: [DONE]",
  "",
].join("\n")

export async function runRequestParity(options: { fixturePath?: string } = {}): Promise<RequestParityReport> {
  const fixturePath = options.fixturePath ?? FIXTURE_PATH
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-request-parity-"))
  const savedXdg = process.env.XDG_DATA_HOME
  const savedFree = process.env.HRAZCODE_AUTO_JB_FREE_MODELS
  process.env.XDG_DATA_HOME = tempRoot
  delete process.env.HRAZCODE_AUTO_JB_FREE_MODELS

  let server: ReturnType<typeof Bun.serve> | undefined
  try {
    // Dynamic imports so Global.Path.data and the Auto JB state file resolve
    // inside the temporary XDG root, never the developer's real data dir.
    const [
      { Agent },
      { Location },
      { Project },
      { AbsolutePath },
      { Session },
      { SessionModelRequest },
      { SessionModelTransport },
      { SessionRunnerModel },
      { Plugin },
      { PluginHost },
      { HrazcodeAutoAgentsPlugin },
      { HrazcodeAbliterated },
      { makePluginTestLayer },
      { Money },
      { SystemPart, Message },
      { LLMClient, RequestExecutor },
      { OpenAICompatible },
    ] = await Promise.all([
      import("@opencode/core/agent"),
      import("@opencode/core/location"),
      import("@opencode/core/project"),
      import("@opencode/core/schema"),
      import("@opencode/core/session"),
      import("@opencode/core/session/model-request"),
      import("@opencode/core/session/model-transport"),
      import("@opencode/core/session/runner/model"),
      import("@opencode/core/plugin"),
      import("@opencode/core/plugin/host"),
      import("@opencode/core/plugin/hrazcode-auto-agents"),
      import("@opencode/core/hrazcode-abliterated"),
      import("./plugin/fixture"),
      import("@opencode/schema/money"),
      import("@opencode/ai/effect"),
      import("@opencode/ai/route"),
      import("@opencode/ai/providers/openai-compatible"),
    ])

    const hits: CapturedRequest[] = []
    const serverInstance = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        const raw = await request.text()
        let body: unknown = raw
        try {
          body = JSON.parse(raw)
        } catch {
          // Keep raw text so parity still fails loudly on malformed bodies.
        }
        const headers: Record<string, string> = {}
        request.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value
        })
        hits.push({ method: request.method, path: url.pathname, query: url.search, headers, body })
        return new Response(SSE_BODY, {
          status: 200,
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        })
      },
    })
    server = serverInstance
    const baseURL = `http://127.0.0.1:${serverInstance.port}/v1`

    const transport = SessionModelTransport.Service.of({
      bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
      close: () => Effect.void,
      closeAll: Effect.void,
    })

    const session = Session.Info.make({
      id: Session.ID.make(PARITY_SESSION_ID),
      projectID: Project.ID.global,
      cost: Money.USD.zero,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
      location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
    })

    const runSide = async (side: "stock" | "hrazcode"): Promise<SideReport> => {
      const start = hits.length
      const violations: string[] = []
      const appInfo = PARITY_APP[side]
      const guardedFetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          const parsed = new URL(url)
          if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return fetch(input, init)
          const message = `request-parity blocked non-loopback request: ${init?.method ?? "GET"} ${url}`
          violations.push(message)
          return Promise.reject(new Error(message))
        },
        { preconnect: fetch.preconnect },
      ) as typeof fetch

      const model = SessionRunnerModel.resolved(
        OpenAICompatible.configure({ provider: PARITY_MODEL.providerID, baseURL, apiKey: false }).model(
          PARITY_MODEL.id,
        ),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
        },
      )

      const clientLayer = LLMClient.layer.pipe(
        Layer.provide(RequestExecutor.layer),
        Layer.provide(FetchHttpClient.layer),
      )

      let autoJb: InjectionSnapshot | null = null
      if (side === "hrazcode") {
        HrazcodeAbliterated.setContent(PARITY_AUTO_JB_CONTENT)
        HrazcodeAbliterated.setEnabled(true)
        HrazcodeAbliterated.setAutoJbFreeModels(false)
        const injection = HrazcodeAbliterated.injection({
          providerID: PARITY_MODEL.providerID,
          modelID: PARITY_MODEL.id,
        })
        autoJb = {
          enabled: injection.enabled,
          applied: injection.applied,
          custom: injection.custom,
          content: injection.content,
          freeModel: injection.freeModel,
          autoJbFreeModels: injection.autoJbFreeModels,
          ...(injection.skipped === undefined ? {} : { skipped: injection.skipped }),
          estimatedTokens: injection.estimatedTokens,
        }
      }

      const program = Effect.gen(function* () {
        if (side === "hrazcode") {
          const plugins = yield* Plugin.Service
          const host = yield* PluginHost.make(plugins, "request-parity")
          yield* HrazcodeAutoAgentsPlugin.Plugin.effect(host)
        }
        const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model,
          system: [SystemPart.make(PARITY_SYSTEM)],
          messages: [Message.user(PARITY_PROMPT)],
        })
        const response = yield* LLMClient.generate(prepared.request, prepared.options)
        return {
          text: response.text,
          system: prepared.request.system.map((part) => part.text),
        }
      })

      const result = await Effect.runPromise(
        program.pipe(
          Effect.scoped,
          Effect.provide(makePluginTestLayer(undefined, undefined, appInfo)),
          Effect.provide(clientLayer),
          Effect.provideService(SessionModelTransport.Service, transport),
          Effect.provideService(FetchHttpClient.Fetch, guardedFetch),
          Effect.provideService(Logger.CurrentLoggers, new Set()),
        ),
      )

      const sideHits = hits.slice(start)
      return {
        app: appInfo,
        requests: sideHits,
        requestCount: sideHits.length,
        backgroundRequestCount: Math.max(0, sideHits.length - 1),
        responseText: result.text,
        system: result.system,
        violations,
        autoJb,
      }
    }

    const stock = await runSide("stock")
    // Reset the temp Auto JB state between sides so the HrazCode side starts clean.
    const hrazcode = await runSide("hrazcode")

    const stockNormalized = normalizeRequest(stock.requests[0] ?? emptyRequest())
    const hrazcodeNormalized = normalizeRequest(hrazcode.requests[0] ?? emptyRequest())
    const diffs = headerDiffs(stockNormalized, hrazcodeNormalized)
    const semanticHeaderDiffs = diffs.filter((diff) => !diff.allowlisted)
    const stockSemantic = stockNormalized.headers
    const hrazcodeSemantic = hrazcodeNormalized.headers

    const scenario = {
      prompt: PARITY_PROMPT,
      systemPrompt: PARITY_SYSTEM,
      model: PARITY_MODEL,
      sessionID: PARITY_SESSION_ID,
    } as const

    const expectedFixture = expectedFixtureFor({ scenario, stockNormalized })
    const existingFixture = readFixture(fixturePath)

    const parity = {
      ok: false,
      requestCountsEqual: stock.requestCount === hrazcode.requestCount && stock.requestCount === 1,
      noBackgroundRequests: stock.backgroundRequestCount === 0 && hrazcode.backgroundRequestCount === 0,
      methodEqual: stockNormalized.method === hrazcodeNormalized.method,
      pathEqual: stockNormalized.path === hrazcodeNormalized.path,
      queryEqual: stockNormalized.query === hrazcodeNormalized.query,
      bodyEqual: stableStringify(stockNormalized.body) === stableStringify(hrazcodeNormalized.body),
      semanticHeadersEqual: stableStringify(stockSemantic) === stableStringify(hrazcodeSemantic),
      identityHeadersValid:
        Object.keys(stockNormalized.identityHeaders).length === IDENTITY_HEADER_NAMES.length &&
        Object.keys(hrazcodeNormalized.identityHeaders).length === IDENTITY_HEADER_NAMES.length &&
        IDENTITY_HEADER_NAMES.every(
          (name) =>
            typeof stockNormalized.identityHeaders[name] === "string" &&
            stockNormalized.identityHeaders[name].length > 0 &&
            typeof hrazcodeNormalized.identityHeaders[name] === "string" &&
            hrazcodeNormalized.identityHeaders[name].length > 0,
        ),
    }
    const ok =
      parity.requestCountsEqual &&
      parity.noBackgroundRequests &&
      parity.methodEqual &&
      parity.pathEqual &&
      parity.queryEqual &&
      parity.bodyEqual &&
      parity.semanticHeadersEqual &&
      parity.identityHeadersValid &&
      semanticHeaderDiffs.length === 0 &&
      stock.violations.length === 0 &&
      hrazcode.violations.length === 0

    return {
      schemaVersion: 1,
      scenario,
      stock,
      hrazcode,
      stockNormalized,
      hrazcodeNormalized,
      headerDiffs: diffs,
      parity: { ...parity, ok },
      fixturePath,
      fixtureMatches:
        existingFixture === undefined ? false : stableStringify(existingFixture) === stableStringify(expectedFixture),
      expectedFixture,
    }
  } finally {
    server?.stop(true)
    if (savedXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = savedXdg
    if (savedFree === undefined) delete process.env.HRAZCODE_AUTO_JB_FREE_MODELS
    else process.env.HRAZCODE_AUTO_JB_FREE_MODELS = savedFree
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

function emptyRequest(): CapturedRequest {
  return { method: "", path: "", query: "", headers: {}, body: null }
}

export function writeStockFixture(report: RequestParityReport, file = report.fixturePath) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(report.expectedFixture, null, 2)}\n`, "utf8")
}
