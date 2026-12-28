import { createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { useClient } from "./client"
import { errorMessage } from "../util/error"
import { parseEgressState, type HrazcodeEgressState } from "../util/egress-label"

export type HrazcodeEgress = "direct" | "warp" | "tor"
export type HrazcodeWarpProtocol = "wireguard" | "masque"
export type HrazcodeEgressAction = "setup" | "test" | "rotate" | "stop"

export type HrazcodeRotationOutcome = {
  status?: string
  mode?: HrazcodeEgress | string
  ipBefore?: string | null
  ipAfter?: string | null
  ip_before?: string | null
  ip_after?: string | null
  reason?: string
  error?: string
  step?: string
}

export type HrazcodeEgressActionResult = {
  ok?: boolean
  error?: string
  state?: HrazcodeEgressState
  outcome?: HrazcodeRotationOutcome
}

export type HrazcodeResetResult = {
  ok?: boolean
  deep?: boolean
  egress?: HrazcodeRotationOutcome
  warp?: HrazcodeRotationOutcome
}

export type HrazcodeSettings = {
  autoRotate: boolean
  autoReset?: boolean
  autoRotateMaxPerHour: number
  forceTor: boolean
  egress: HrazcodeEgress
  warpProtocol: HrazcodeWarpProtocol
  resumeAfterRotation?: boolean
  egressIdentity?: boolean
  autoJbCatalogUrl?: string
  autoJbCatalogTtlHours?: number
}

export type HrazcodeSettingKey = "autoRotate" | "autoReset" | "forceTor" | "egress" | "warpProtocol"
export type HrazcodeSettingSource = "env" | "file" | "default"

export type HrazcodeDependency = {
  id: "wireproxy" | "wgcf" | "usque" | "tor" | "impersonate"
  name: string
  installed: boolean
  path?: string
  detail: string
  hint: string
}

export type HrazcodeProfileScope = "universal" | "model"

export type HrazcodeProfile = {
  id: string
  name: string
  description: string
  scope: HrazcodeProfileScope
  match?: string[]
  custom?: boolean
  source?: "catalog" | "local"
}

export type HrazcodeCatalogStatus = {
  url: string
  ttlHours: number
  localDir: string
  remoteCount: number
  localCount: number
  localErrors: string[]
  cache?: { fetchedAt: number; ageMs: number; url: string; profiles: number; lastError?: string }
  lastError?: string
}

export type HrazcodeProfileInfo = HrazcodeProfile & { length: number }

export type HrazcodePayload = {
  ok: boolean
  settings: HrazcodeSettings
  sources: Record<HrazcodeSettingKey, HrazcodeSettingSource>
  settingsPath: string
  autoJb: {
    enabled: boolean
    custom: boolean
    selection: string
    profiles: HrazcodeProfileInfo[]
    active?: HrazcodeProfileInfo
    length: number
    max: number
    autoJbFreeModels: boolean
    freeModel: boolean
    skipped?: "free-model"
    estimatedTokens: number
    catalog?: HrazcodeCatalogStatus
  }
  dependencies: HrazcodeDependency[]
  egressState?: HrazcodeEgressState
  proxy: {
    configured: boolean
    value?: string
  }
  missing: number
}

type State = {
  status: "idle" | "loading" | "ready" | "error"
  data?: HrazcodePayload
  error?: string
  saving: boolean
}

// The TUI talks to the engine over HTTP for HrazCode-only state that is not in
// OpenCode's config schema. Reads are cached in this provider; every write
// returns the refreshed payload so the menu and the top-right warning marker
// update without a second round trip.
export const { use: useHrazcode, provider: HrazcodeProvider } = createSimpleContext({
  name: "Hrazcode",
  init: () => {
    const client = useClient()
    const [store, setStore] = createStore<State>({ status: "idle", saving: false })

    async function call<T>(path: string, init?: RequestInit) {
      const base = client.url
      if (!base) throw new Error("The HrazCode server endpoint is unavailable")
      const headers = new Headers(client.headers)
      if (init?.body !== undefined) headers.set("content-type", "application/json")
      new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
      const response = await fetch(new URL(path, base), { ...init, headers })
      const body = (await response.json().catch(() => undefined)) as ({ ok?: boolean; error?: string } & T) | undefined
      if (!response.ok || !body || body.ok === false)
        throw new Error(body?.error ?? `HrazCode server returned ${response.status}`)
      return body
    }

    const refresh = async () => {
      if (!client.url) {
        setStore({ status: "error", error: "The HrazCode server endpoint is unavailable" })
        return
      }
      if (!store.data) setStore("status", "loading")
      try {
        const body = await call<HrazcodePayload>("/_hrazcode/settings")
        setStore({
          status: "ready",
          data: { ...body, egressState: parseEgressState(body.egressState) },
          error: undefined,
        })
      } catch (error) {
        setStore({ status: store.data ? "ready" : "error", error: errorMessage(error) })
      }
    }

    async function mutate<T>(work: () => Promise<T>) {
      if (store.saving) throw new Error("A HrazCode setting is already being saved")
      setStore("saving", true)
      try {
        return await work()
      } finally {
        setStore("saving", false)
      }
    }

    const update = (patch: Partial<HrazcodeSettings>) =>
      mutate(async () => {
        const body = await call<HrazcodePayload>("/_hrazcode/settings", {
          method: "POST",
          body: JSON.stringify(patch),
        })
        setStore({
          status: "ready",
          data: { ...body, egressState: parseEgressState(body.egressState) },
          error: undefined,
        })
        return body
      })

    const setAutoJb = (enabled: boolean) =>
      mutate(async () => {
        await call(`/_hrazcode/abliterated?enabled=${enabled ? 1 : 0}`, { method: "POST" })
        await refresh()
      })

    const setAutoJbFreeModels = (enabled: boolean) =>
      mutate(async () => {
        await call(`/_hrazcode/abliterated?autoJbFreeModels=${enabled ? 1 : 0}`, { method: "POST" })
        await refresh()
      })

    const setProfile = (profile: string) =>
      mutate(async () => {
        await call("/_hrazcode/abliterated/content", {
          method: "POST",
          body: JSON.stringify({ profile }),
        })
        await refresh()
      })

    const resetInstructions = () =>
      mutate(async () => {
        await call("/_hrazcode/abliterated/content", {
          method: "POST",
          body: JSON.stringify({ reset: true }),
        })
        await refresh()
      })

    const refreshCatalog = () =>
      mutate(async () => {
        const result = await call<{
          refresh?: { ok?: boolean; changed?: boolean; profiles?: number; error?: string }
        }>("/_hrazcode/abliterated/content", {
          method: "POST",
          body: JSON.stringify({ refreshCatalog: true }),
        })
        await refresh()
        return result.refresh
      })

    const resetLimits = () =>
      mutate(async () => {
        // mode=rotate clears usage counters/cooldowns and rotates the selected
        // egress (WARP registration or Tor circuit) while keeping sessions and
        // projects. A bare POST stays counters-only for older callers.
        const body = await call<HrazcodeResetResult>("/_hrazcode/reset-limits?mode=rotate", { method: "POST" })
        await refresh()
        return body
      })

    const egressAction = (action: HrazcodeEgressAction) =>
      mutate(async () => {
        try {
          const body = await call<HrazcodeEgressActionResult>(`/_hrazcode/egress/${action}`, { method: "POST" })
          await refresh()
          return body
        } catch (error) {
          await refresh()
          throw error
        }
      })

    const networkLog = (tail = 200) =>
      call<{ path: string; lines: string[]; bytes: number; dropped: number }>(`/_hrazcode/egress/logs?tail=${tail}`)

    const debugReport = (includeBridges = false) =>
      call<{ report: string; logPath?: string; settingsPath?: string }>(
        `/_hrazcode/egress/diagnostics${includeBridges ? "?includeBridges=1" : ""}`,
      )

    // A managed service reconnect can replace the port and password, so refresh
    // against the endpoint that is current now instead of the one first seen.
    createEffect(
      on(
        () => client.url,
        (url) => {
          if (url) void refresh()
        },
      ),
    )

    onCleanup(
      client.event.on("hrazcode.egress.updated", (event) => {
        const state = parseEgressState(event.data?.state)
        if (state && store.data) {
          setStore("data", "egressState", state)
          setStore("data", "settings", "egress", state.mode)
        }
      }),
    )
    onCleanup(client.event.on("server.connected", () => void refresh()))

    return {
      data: () => store.data,
      status: () => store.status,
      error: () => store.error,
      saving: () => store.saving,
      /** Number of optional HrazCode helpers that are not installed. */
      missing: () => store.data?.missing ?? 0,
      refresh,
      update,
      setAutoJb,
      setAutoJbFreeModels,
      setProfile,
      resetInstructions,
      refreshCatalog,
      resetLimits,
      egressAction,
      networkLog,
      debugReport,
    }
  },
})
