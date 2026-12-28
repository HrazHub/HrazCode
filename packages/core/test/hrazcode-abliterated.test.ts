import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hrazcode-abliterated-test-"))
const savedXdg = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = root

const abliterated = await import("@opencode/core/hrazcode-abliterated")
const catalog = await import("@opencode/core/hrazcode-auto-jb-catalog")
const created: string[] = []

function writeLocal(name: string, content: string) {
  const dir = abliterated.localProfilesDir()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), content, "utf8")
}

beforeEach(() => {
  process.env.XDG_DATA_HOME = root
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  catalog._resetCatalogForTests()
  abliterated.resetContent()
  abliterated.setProfile("auto")
  abliterated.setEnabled(false)
  abliterated.setAutoJbFreeModels(false)
  delete process.env.HRAZCODE_AUTO_JB_FREE_MODELS
  for (const preset of abliterated.presets()) abliterated.deletePreset(preset.id)
  for (const id of created.splice(0)) abliterated.deletePreset(id)
})

afterAll(() => {
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedXdg
  fs.rmSync(root, { recursive: true, force: true })
})

describe("HrazCode Auto JB profiles", () => {
  test("without any catalog, local, or custom sets there is no active profile", () => {
    expect(abliterated.profiles()).toEqual([])
    expect(abliterated.hasProfile("auto")).toBe(true)
    expect(abliterated.hasProfile("universal")).toBe(false)
    expect(abliterated.resolveProfile("auto", { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" })).toBeUndefined()
    expect(abliterated.activeProfile()).toBeUndefined()
    expect(abliterated.content()).toBe("")
    expect(abliterated.selection()).toBe("auto")
  })

  test("automatic uses a matching model-specific set and falls back to a universal set", () => {
    writeLocal(
      "deepseek.md",
      "---\nid: local-deepseek\nname: Local DeepSeek\nscope: model\nmatch: [deepseek]\n---\ndeepseek instructions\n",
    )
    writeLocal(
      "universal.md",
      "---\nid: local-universal\nname: Local Universal\nscope: universal\n---\nuniversal instructions\n",
    )

    expect(abliterated.profiles().map((profile) => profile.id)).toEqual(["local-deepseek", "local-universal"])
    expect(abliterated.resolveProfile("auto", { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" })?.id).toBe(
      "local-deepseek",
    )
    expect(abliterated.resolveProfile("auto", { providerID: "openrouter", modelID: "deepseek/deepseek-v4.1" })?.id).toBe(
      "local-deepseek",
    )
    expect(abliterated.resolveProfile("auto", { providerID: "anthropic", modelID: "claude-sonnet-4" })?.id).toBe(
      "local-universal",
    )
    expect(abliterated.resolveProfile("auto")?.id).toBe("local-universal")
    expect(abliterated.activeProfile({ providerID: "anthropic", modelID: "claude-sonnet-4" })).toMatchObject({
      id: "local-universal",
      source: "local",
      length: "universal instructions".length,
    })
    expect(abliterated.content({ providerID: "anthropic", modelID: "claude-sonnet-4" })).toBe(
      "universal instructions",
    )
  })

  test("an explicit profile selection wins even when the model does not match", () => {
    writeLocal(
      "deepseek.md",
      "---\nid: local-deepseek\nname: Local DeepSeek\nscope: model\nmatch: [deepseek]\n---\ndeepseek instructions\n",
    )
    writeLocal(
      "universal.md",
      "---\nid: local-universal\nname: Local Universal\nscope: universal\n---\nuniversal instructions\n",
    )

    expect(
      abliterated.resolveProfile("local-universal", { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" })?.id,
    ).toBe("local-universal")
    expect(
      abliterated.resolveProfile("local-deepseek", { providerID: "anthropic", modelID: "claude" })?.id,
    ).toBe("local-deepseek")
    expect(abliterated.resolveProfile("missing", { providerID: "openrouter", modelID: "deepseek/deepseek-v4.1" })?.id).toBe(
      "local-deepseek",
    )

    abliterated.setContent("custom override")
    abliterated.setProfile("local-deepseek")
    expect(abliterated.custom()).toBe(false)
    expect(abliterated.content({ providerID: "anthropic", modelID: "claude" })).toBe("deepseek instructions")
    expect(() => abliterated.setProfile("missing")).toThrow("unknown profile")
  })

  test("custom sets are saved in the Custom folder, selectable, and updatable", () => {
    const preset = abliterated.savePreset("My Set", "custom instructions v1")
    created.push(preset.id)

    const listed = abliterated.profiles().find((profile) => profile.id === preset.id)
    expect(listed?.name).toBe("My Set")
    expect(listed?.custom).toBe(true)
    expect(listed?.scope).toBe("universal")
    expect(listed?.length).toBe("custom instructions v1".length)

    abliterated.setProfile(preset.id)
    expect(abliterated.selection()).toBe(preset.id)
    expect(abliterated.custom()).toBe(false)
    expect(abliterated.content({ providerID: "anthropic", modelID: "claude" })).toBe("custom instructions v1")
    expect(abliterated.activeProfile()?.id).toBe(preset.id)

    const updated = abliterated.savePreset("My Set Renamed", "custom instructions v2", preset.id)
    expect(updated.id).toBe(preset.id)
    expect(abliterated.content()).toBe("custom instructions v2")
    expect(abliterated.profiles().filter((profile) => profile.custom)).toHaveLength(1)

    // A custom set is universal, so it is the fallback when no model-specific
    // profile matches.
    expect(abliterated.resolveProfile("auto", { providerID: "anthropic", modelID: "claude" })?.id).toBe(preset.id)
  })

  test("custom set names are unique and deleting the selected set falls back to automatic", () => {
    writeLocal(
      "deepseek.md",
      "---\nid: local-deepseek\nname: Local DeepSeek\nscope: model\nmatch: [deepseek]\n---\ndeepseek instructions\n",
    )
    const first = abliterated.savePreset("Unique Set", "first")
    created.push(first.id)
    expect(() => abliterated.savePreset("unique set", "second")).toThrow("already exists")

    abliterated.setProfile(first.id)
    expect(abliterated.deletePreset(first.id)).toBe(true)
    created.pop()
    expect(abliterated.selection()).toBe("auto")
    expect(abliterated.resolveProfile("auto", { providerID: "deepseek", modelID: "deepseek-v4.1" })?.id).toBe(
      "local-deepseek",
    )
  })

  test("recognises free anonymous-pool models from explicit flags, cost, and provider ids", () => {
    expect(abliterated.isFreeModel({ providerID: "opencode", modelID: "big-pickle" })).toBe(true)
    expect(abliterated.isFreeModel({ providerID: "opencode", modelID: "deepseek-v4.1-flash-free" })).toBe(true)
    expect(abliterated.isFreeModel({ providerID: "hrazcode", modelID: "free-model" })).toBe(true)
    expect(abliterated.isFreeModel({ providerID: "opencode", modelID: "paid-model" })).toBe(false)
    expect(abliterated.isFreeModel({ providerID: "openrouter", modelID: "deepseek-free" })).toBe(false)
    expect(abliterated.isFreeModel({ providerID: "openrouter", modelID: "x", free: true })).toBe(true)
    expect(abliterated.isFreeModel({ providerID: "opencode", modelID: "big-pickle", free: false })).toBe(false)
    expect(abliterated.isFreeModel({ providerID: "openrouter", modelID: "x", cost: [{ input: 0 }, { input: 0 }] })).toBe(
      true,
    )
    expect(abliterated.isFreeModel({ providerID: "openrouter", modelID: "x", cost: { input: 0 } })).toBe(true)
    expect(abliterated.isFreeModel({ providerID: "openrouter", modelID: "x", cost: [{ input: 0 }, { input: 3 }] })).toBe(
      false,
    )
    expect(abliterated.injection().estimatedTokens).toBe(0)
  })

  test("skips Auto JB on free models by default and injects the model's own set after opt-in", () => {
    writeLocal(
      "deepseek.md",
      "---\nid: local-deepseek\nname: Local DeepSeek\nscope: model\nmatch: [deepseek]\n---\ndeepseek rules\n",
    )
    writeLocal(
      "pickle.md",
      "---\nid: local-pickle\nname: Local Pickle\nscope: model\nmatch: [pickle]\n---\npickle rules\n",
    )
    abliterated.setEnabled(true)
    const freeModel = { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" }
    const pickle = { providerID: "opencode", modelID: "big-pickle" }
    const paid = { providerID: "openrouter", modelID: "deepseek/deepseek-v4.1" }

    const skipped = abliterated.injection(freeModel)
    expect(skipped).toMatchObject({
      enabled: true,
      applied: false,
      content: "",
      skipped: "free-model",
      freeModel: true,
      autoJbFreeModels: false,
      estimatedTokens: Math.ceil("deepseek rules".length / 4),
    })
    expect(abliterated.injection(paid)).toMatchObject({
      enabled: true,
      applied: true,
      content: "deepseek rules",
      freeModel: false,
    })

    abliterated.setAutoJbFreeModels(true)
    expect(abliterated.injection(freeModel)).toMatchObject({
      applied: true,
      content: "deepseek rules",
      freeModel: true,
      autoJbFreeModels: true,
    })
    expect(abliterated.injection(pickle)).toMatchObject({ applied: true, content: "pickle rules" })

    // Environment override wins over the stored opt-in in both directions.
    process.env.HRAZCODE_AUTO_JB_FREE_MODELS = "0"
    expect(abliterated.injection(freeModel)).toMatchObject({ applied: false, skipped: "free-model", content: "" })
    process.env.HRAZCODE_AUTO_JB_FREE_MODELS = "yes"
    abliterated.setAutoJbFreeModels(false)
    expect(abliterated.injection(freeModel)).toMatchObject({ applied: true, content: "deepseek rules" })
    process.env.HRAZCODE_AUTO_JB_FREE_MODELS = "maybe"
    expect(abliterated.injection(freeModel)).toMatchObject({ applied: false, skipped: "free-model" })
  })

  test("disabled Auto JB reports no content and no skip flag even on free models", () => {
    writeLocal(
      "universal.md",
      "---\nid: local-universal\nname: Local Universal\nscope: universal\n---\nuniversal rules\n",
    )
    const freeModel = { providerID: "hrazcode", modelID: "big-pickle" }
    const inactive = abliterated.injection(freeModel)
    expect(inactive).toMatchObject({ enabled: false, applied: false, content: "", estimatedTokens: 0 })
    expect(inactive.profile).toBeUndefined()
    expect(inactive.skipped).toBeUndefined()
  })
})
