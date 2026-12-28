export * as HrazcodeAbliterated from "./hrazcode-abliterated.js"

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Global } from "@opencode/util/global"
import * as HrazcodeAutoJbCatalog from "./hrazcode-auto-jb-catalog.js"

// One global switch for the abliterated project instructions. Stored in the
// opencode data dir so the CLI sidecar and the desktop read the same value.
// Missing file means off.
const FILE = path.join(Global.Path.data, "hrazcode-abliterated.json")
// Stay below the sidecar's default request-body cap after JSON escaping.
const MAX_CONTENT = 750_000
const MAX_PRESETS = 20
const MAX_NAME = 80

export type ProfileScope = "universal" | "model"

/**
 * An Auto JB instruction set. Universal profiles work with any model; model
 * profiles declare lowercase match tokens checked against
 * `<providerID>/<modelID>`. Sets come from the remote catalog, local drop-ins,
 * or the user's Custom folder.
 */
export type Profile = {
  id: string
  name: string
  description: string
  scope: ProfileScope
  match?: readonly string[]
  content: string
  /** A user-created set saved in the Custom folder. */
  custom?: true
  /** Where the set came from: the remote catalog or a local drop-in. */
  source?: "catalog" | "local"
}

/** Serialisable profile metadata. The content stays in the engine. */
export type ProfileInfo = Omit<Profile, "content"> & { length: number }

/** The model fields Auto JB can read from a request or a query string. */
export type ModelRef = {
  providerID?: string
  id?: string
  modelID?: string
  /** Explicit free-model marker from a provider catalog. */
  free?: boolean
  /** Provider cost metadata: free when every declared input price is zero. */
  cost?: unknown
}

/** Selection value meaning "model-specific when one matches, else universal". */
export const AutoProfile = "auto"

export function filePath() {
  return FILE
}

export type Preset = { id: string; name: string; content: string; description?: string }

type State = {
  enabled?: unknown
  content?: unknown
  presets?: unknown
  profile?: unknown
  autoJbFreeModels?: unknown
}

const FREE_MODEL_ENV = "HRAZCODE_AUTO_JB_FREE_MODELS"
const FREE_MODEL_IDS = new Set(["big-pickle"])

function costInputs(cost: unknown): number[] {
  const list = Array.isArray(cost) ? cost : cost && typeof cost === "object" ? [cost] : []
  return list.flatMap((item) => {
    if (!item || typeof item !== "object") return []
    const input = (item as { input?: unknown }).input
    return typeof input === "number" && Number.isFinite(input) ? [input] : []
  })
}

/**
 * Anonymous-pool free models on `opencode` and `hrazcode` share opencode.ai's
 * free quota. Auto JB adds request tokens and buys no extra protocol; callers
 * skip it for these models unless the user opts in.
 */
export function isFreeModel(model?: ModelRef) {
  if (!model) return false
  if (model.free === true) return true
  if (model.free === false) return false
  const provider = (model.providerID ?? "").toLowerCase()
  const id = (model.modelID ?? model.id ?? "").toLowerCase()
  if (!id) return false
  const inputs = costInputs(model.cost)
  if (inputs.length > 0) return inputs.every((input) => input === 0)
  if (provider !== "opencode" && provider !== "hrazcode") return false
  return FREE_MODEL_IDS.has(id) || /(?:^|[-_.])free(?:$|[-_.])/.test(id)
}

/** Rough token estimate for displaying Auto JB request overhead (~4 chars/token). */
export function estimateTokens(text: string) {
  return Math.ceil(text.length / 4)
}

function envBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined || value.trim() === "") return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") return true
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") return false
  return undefined
}

let stateMemo: { key: string; value: State } | undefined

function read(): State {
  try {
    const stat = fs.statSync(FILE)
    const key = `${stat.mtimeMs}:${stat.size}`
    if (stateMemo?.key === key) return stateMemo.value
    const value = JSON.parse(fs.readFileSync(FILE, "utf8")) as unknown
    const state = value && typeof value === "object" ? (value as State) : {}
    stateMemo = { key, value: state }
    return state
  } catch {
    stateMemo = undefined
    return {}
  }
}

function write(state: State) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  const temp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(state), "utf8")
  fs.renameSync(temp, FILE)
  stateMemo = undefined
}

function info(profile: Profile): ProfileInfo {
  const { content, ...metadata } = profile
  return { ...metadata, length: content.length }
}

function customProfile(preset: Preset): Profile {
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description ?? "Custom instruction set.",
    scope: "universal",
    content: preset.content,
    custom: true,
  }
}

function catalogProfile(profile: HrazcodeAutoJbCatalog.CatalogProfile): Profile {
  return {
    id: profile.id,
    name: profile.name,
    description: profile.description,
    scope: profile.scope,
    ...(profile.match ? { match: profile.match } : {}),
    content: profile.content,
    source: profile.source,
  }
}

/**
 * Remote catalog sets, then local drop-ins, then the Custom folder. A local
 * entry with the same id as a catalog entry replaces it.
 */
function allProfiles() {
  const remote = HrazcodeAutoJbCatalog.catalogProfiles().map(catalogProfile)
  const local = HrazcodeAutoJbCatalog.localProfiles().profiles.map(catalogProfile)
  const localIds = new Set(local.map((profile) => profile.id))
  return [...remote.filter((profile) => !localIds.has(profile.id)), ...local, ...presets().map(customProfile)]
}

/** Catalog and local sets first, then user-created sets. */
export function profiles() {
  return allProfiles().map(info)
}

export function hasProfile(value: string) {
  return value === AutoProfile || allProfiles().some((profile) => profile.id === value)
}

/** The saved profile choice: `auto`, a profile id, or a custom set id. Unknown values mean auto. */
export function selection() {
  const value = read().profile
  if (typeof value === "string" && hasProfile(value)) return value
  return AutoProfile
}

function modelKey(model?: ModelRef) {
  if (!model) return ""
  return `${model.providerID ?? ""}/${model.modelID ?? model.id ?? ""}`.toLowerCase()
}

/**
 * Best model-specific profile whose match token appears in provider/model.
 * More specific tokens win: a full `provider/model` token beats a bare model
 * token, longer tokens beat shorter ones, and local drop-ins beat catalog
 * entries. Universal profiles are never considered here (the caller falls back
 * to the universal profile).
 */
export function matchProfile(model?: ModelRef) {
  const key = modelKey(model)
  if (!key) return undefined
  let best: { profile: Profile; score: number } | undefined
  for (const profile of allProfiles()) {
    if (profile.scope !== "model" || !profile.match?.length) continue
    const priority = profile.source === "local" ? 2 : 1
    let score = -1
    for (const raw of profile.match) {
      const token = raw.trim().toLowerCase()
      if (!token) continue
      let tier = 0
      if (key === token) tier = 3
      else if (token.includes("/") && key.includes(token)) tier = 2
      else if (key.includes(token)) tier = 1
      if (tier === 0) continue
      const candidate = tier * 1_000_000 + priority * 10_000 + token.length
      if (candidate > score) score = candidate
    }
    if (score < 0) continue
    if (!best || score > best.score) best = { profile, score }
  }
  return best?.profile
}

/**
 * Resolve a saved selection for one request. `auto` prefers a matching
 * model-specific profile, then the first universal profile from the catalog,
 * local drop-ins, or custom sets. There is no bundled fallback: if nothing is
 * available, no profile is returned. An explicit selection always wins so a
 * user can force a set for any model.
 */
export function resolveProfile(value: string = selection(), model?: ModelRef): Profile | undefined {
  const all = allProfiles()
  if (value !== AutoProfile) {
    const selected = all.find((profile) => profile.id === value)
    if (selected) return selected
  }
  return matchProfile(model) ?? all.find((profile) => profile.scope === "universal")
}

/** Metadata for the profile that would serve this model right now. */
export function activeProfile(model?: ModelRef) {
  const profile = resolveProfile(selection(), model)
  return profile ? info(profile) : undefined
}

/** Build a model reference from optional provider/model query values. */
export function modelRef(providerID?: string | null, modelID?: string | null): ModelRef | undefined {
  const provider = providerID?.trim() || undefined
  const model = modelID?.trim() || undefined
  if (!provider && !model) return undefined
  return { providerID: provider, modelID: model }
}

export function enabled() {
  return read().enabled === true
}

/** Whether Auto JB is allowed on free models; env overrides the stored setting. */
export function autoJbFreeModels() {
  const override = envBoolean(process.env[FREE_MODEL_ENV])
  if (override !== undefined) return override
  return read().autoJbFreeModels === true
}

export function custom() {
  // An explicit empty string is a saved custom prompt: Auto JB stays on and
  // injects nothing. Only a missing key means "use the selected profile".
  return typeof read().content === "string"
}

/** The active instruction set: custom text when present, else the resolved profile. */
export function content(model?: ModelRef) {
  const value = read().content
  if (typeof value === "string") return value
  return resolveProfile(selection(), model)?.content ?? ""
}

export type Injection = {
  readonly enabled: boolean
  readonly applied: boolean
  readonly custom: boolean
  readonly content: string
  readonly profile?: Profile
  readonly freeModel: boolean
  readonly autoJbFreeModels: boolean
  readonly skipped?: "free-model"
  readonly estimatedTokens: number
}

/**
 * One-read snapshot for the per-request hook: state file, catalog cache and
 * local drop-ins are stat-memoized, so the request path does not reparse the
 * same JSON or rescan unchanged files several times per step.
 */
export function injection(model?: ModelRef): Injection {
  const state = read()
  const freeModel = isFreeModel(model)
  const optIn = autoJbFreeModels()
  const base = { freeModel, autoJbFreeModels: optIn }
  if (state.enabled !== true) {
    return { enabled: false, applied: false, custom: false, content: "", ...base, estimatedTokens: 0 }
  }
  if (typeof state.content === "string") {
    const content = state.content
    if (freeModel && !optIn) {
      return {
        enabled: true,
        applied: false,
        custom: true,
        content: "",
        ...base,
        skipped: "free-model",
        estimatedTokens: estimateTokens(content),
      }
    }
    return {
      enabled: true,
      applied: content.trim().length > 0,
      custom: true,
      content,
      ...base,
      estimatedTokens: estimateTokens(content),
    }
  }
  const selected =
    typeof state.profile === "string" && hasProfile(state.profile) ? state.profile : AutoProfile
  const profile = resolveProfile(selected, model)
  const content = profile?.content ?? ""
  if (freeModel && !optIn) {
    return {
      enabled: true,
      applied: false,
      custom: false,
      content: "",
      ...(profile ? { profile } : {}),
      ...base,
      skipped: "free-model",
      estimatedTokens: estimateTokens(content),
    }
  }
  return {
    enabled: true,
    applied: content.trim().length > 0,
    custom: false,
    content,
    ...(profile ? { profile } : {}),
    ...base,
    estimatedTokens: estimateTokens(content),
  }
}

export function presets(): Preset[] {
  const value = read().presets
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return []
    const preset = item as Partial<Preset>
    if (typeof preset.id !== "string" || typeof preset.name !== "string" || typeof preset.content !== "string")
      return []
    return [
      {
        id: preset.id,
        name: preset.name,
        content: preset.content,
        ...(typeof preset.description === "string" ? { description: preset.description } : {}),
      },
    ]
  })
}

/** Save a new custom set, or update one by id. Does not change the active selection. */
export function savePreset(name: string, value: string, id?: string, description?: string): Preset {
  const trimmed = name.trim()
  if (!trimmed) throw new Error("preset name is required")
  if (trimmed.length > MAX_NAME) throw new Error(`preset name exceeds ${MAX_NAME} characters`)
  if (value.length > MAX_CONTENT) throw new Error(`preset content exceeds ${MAX_CONTENT} characters`)
  const current = presets()
  const duplicate = current.find((preset) => preset.name.toLowerCase() === trimmed.toLowerCase())
  const nextDescription = description?.trim() || undefined
  if (id !== undefined) {
    const existing = current.find((preset) => preset.id === id)
    if (!existing) throw new Error(`unknown preset: ${id}`)
    if (duplicate && duplicate.id !== id) throw new Error(`a custom set named "${trimmed}" already exists`)
    const mergedDescription = nextDescription ?? existing.description
    const preset: Preset = {
      id,
      name: trimmed,
      content: value,
      ...(mergedDescription ? { description: mergedDescription } : {}),
    }
    write({ ...read(), presets: current.map((item) => (item.id === id ? preset : item)) })
    return preset
  }
  if (duplicate) throw new Error(`a custom set named "${trimmed}" already exists`)
  if (current.length >= MAX_PRESETS) throw new Error(`preset limit is ${MAX_PRESETS}`)
  const preset: Preset = {
    id: randomUUID(),
    name: trimmed,
    content: value,
    ...(nextDescription ? { description: nextDescription } : {}),
  }
  write({ ...read(), presets: [...current, preset] })
  return preset
}

export function deletePreset(id: string) {
  const current = presets()
  const next = current.filter((preset) => preset.id !== id)
  if (next.length === current.length) return false
  const state = read()
  if (state.profile === id) delete state.profile
  write({ ...state, presets: next })
  return true
}

/** Preset id matching the active custom content, the profile selection, or a sentinel. */
export function activePreset() {
  if (!custom()) return selection()
  const current = content()
  const match = presets().find((preset) => preset.content === current)
  return match ? match.id : "custom"
}

export function setEnabled(value: boolean) {
  write({ ...read(), enabled: value })
}

export function setAutoJbFreeModels(value: boolean) {
  if (value) {
    write({ ...read(), autoJbFreeModels: true })
    return
  }
  const { autoJbFreeModels: _removed, ...rest } = read()
  write(rest)
}

/**
 * Pick an available profile. This is an explicit choice, so any custom content
 * is discarded; otherwise the old custom text would keep overriding the pick.
 */
export function setProfile(value: string) {
  const next = value.trim()
  if (!hasProfile(next)) throw new Error(`unknown profile: ${value}`)
  const current = read()
  delete current.content
  write({ ...current, profile: next })
}

export function setContent(value: string) {
  if (value.length > MAX_CONTENT) throw new Error(`auto jb content exceeds ${MAX_CONTENT} characters`)
  const current = read()
  // Persist the empty string. It means "Auto JB on, inject nothing"; a missing
  // `content` key is what restores the selected profile.
  write({ ...current, content: value })
}

export function resetContent() {
  const current = read()
  delete current.content
  write(current)
}

export const MaxContentLength = MAX_CONTENT
export const MaxNameLength = MAX_NAME
export const MaxPresets = MAX_PRESETS

/** Catalog status for settings/UI: configured URL, cache age, local drop-in counts. */
export function catalogStatus() {
  return HrazcodeAutoJbCatalog.status()
}

/** Force-refresh the remote catalog, keeping the last known good copy on failure. */
export function refreshCatalog() {
  return HrazcodeAutoJbCatalog.refreshCatalog({ force: true })
}

/** Refresh the remote catalog when its TTL has expired; never throws. */
export function ensureCatalogFresh() {
  return HrazcodeAutoJbCatalog.ensureFresh()
}

/** Kick off a background refresh when stale; safe to call from request hooks. */
export function refreshCatalogInBackground() {
  HrazcodeAutoJbCatalog.refreshInBackground()
}

/** Force a background refresh when a server process starts. */
export function refreshCatalogOnStartup() {
  HrazcodeAutoJbCatalog.startupRefresh()
}

export function localProfilesDir() {
  return HrazcodeAutoJbCatalog.localDir()
}

export function catalogCachePath() {
  return HrazcodeAutoJbCatalog.cachePath()
}
