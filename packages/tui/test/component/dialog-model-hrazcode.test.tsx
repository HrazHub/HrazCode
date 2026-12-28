import { expect, test } from "bun:test"
import { DialogFreeModels } from "../../src/component/dialog-model-free"
import { DialogModel } from "../../src/component/dialog-model"
import { isFreeModel, HRAZCODE_GROUP_LABEL, sortModelOptions } from "../../src/component/model-options"
import { missingModelCredentials } from "../../src/util/model-credentials"
import { json, directory } from "../fixture/tui-client"
import { model, renderLocal } from "../fixture/local"

const hrazcodeModel = {
  ...model("free"),
  modelID: "kilo-auto/free",
  providerID: "hrazcode",
  name: "Kilo Free",
  cost: [],
}

function fetchProviders(url: URL) {
  const location = { directory }
  if (url.pathname === "/api/provider") {
    return json({
      location,
      data: [{ id: "hrazcode", name: "HrazCode", activation: "enabled", settings: { apiKey: false } }],
    })
  }
  if (url.pathname === "/api/integration") return json({ location, data: [] })
  return undefined
}

test("hrazcode free model is recognized without credentials", () => {
  expect(isFreeModel({ providerID: "hrazcode", cost: [] })).toBe(true)
  expect(isFreeModel({ providerID: "hrazcode", cost: [{ input: 0 }] })).toBe(true)
  expect(isFreeModel({ providerID: "hrazcode", cost: [{ input: 1 }] })).toBe(false)
  expect(isFreeModel({ providerID: "openai", cost: [] })).toBe(false)
  expect(missingModelCredentials({ model: hrazcodeModel, provider: undefined, integration: undefined })).toBe(false)
})

test("hrazcode sorts first among model groups", () => {
  const sorted = sortModelOptions(
    [
      { providerID: "openai", providerName: "OpenAI", title: "GPT", free: false },
      { providerID: "opencode", providerName: "OpenCode", title: "Free Zen", free: true },
      { providerID: "hrazcode", providerName: "HrazCode", title: "Kilo Free", free: true },
    ],
    true,
  )
  expect(sorted.map((item) => item.providerID)).toEqual(["hrazcode", "opencode", "openai"])
})

test("free model picker lists HrazCode Kilo Free with the no-key disclosure", async () => {
  await using setup = await renderLocal({
    models: [{ ...model("free"), modelID: "kilo-auto/free", providerID: "hrazcode", name: "Kilo Free" }],
    fetch: fetchProviders,
  })
  setup.dialog.replace(() => <DialogFreeModels onSelect={() => undefined} onConnect={() => undefined} />)
  const frame = await setup.waitForFrame((value) => value.includes("Kilo Free"))
  expect(frame).toContain("Kilo Free")
  expect(frame).toContain(HRAZCODE_GROUP_LABEL)
})

test("model dialog shows HrazCode without credentials and can select it explicitly", async () => {
  await using setup = await renderLocal({
    models: [{ ...model("free"), modelID: "kilo-auto/free", providerID: "hrazcode", name: "Kilo Free" }],
    fetch: fetchProviders,
  })
  setup.dialog.replace(() => <DialogModel />)
  const frame = await setup.waitForFrame((value) => value.includes("Kilo Free"))
  expect(frame).toContain("HrazCode")
  expect(frame).toContain("No account")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.local.model.current()?.providerID === "hrazcode")
  expect(setup.local.model.current()).toMatchObject({ providerID: "hrazcode", modelID: "free" })
})
