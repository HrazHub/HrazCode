import { beforeEach, describe, expect, test } from "bun:test"

const src = await Bun.file(new URL("../public/hc-theme-preload.js", import.meta.url)).text()

const run = () => Function(src)()

beforeEach(() => {
  document.head.innerHTML = ""
  document.documentElement.removeAttribute("data-theme")
  document.documentElement.removeAttribute("data-color-scheme")
  document.documentElement.removeAttribute("data-hraz-theme")
  document.documentElement.removeAttribute("data-hraz-appearance")
  document.documentElement.style.removeProperty("background-color")
  localStorage.clear()
})

describe("theme preload", () => {
  test.each([
    { stored: undefined, theme: "graphite", family: "dark", background: "#101214" },
    { stored: "hrazcode-slate", theme: "slate", family: "dark", background: "#0d151c" },
    { stored: "espresso", theme: "espresso", family: "dark", background: "#19120d" },
    { stored: "paper", theme: "paper", family: "light", background: "#f8f7f3" },
    { stored: "porcelain", theme: "porcelain", family: "light", background: "#fbf8f3" },
    { stored: "mist", theme: "mist", family: "light", background: "#f2f8fc" },
    { stored: "neon", theme: "slate", family: "dark", background: "#0d151c" },
    { stored: "linen", theme: "paper", family: "light", background: "#f8f7f3" },
    { stored: "sakura", theme: "porcelain", family: "light", background: "#fbf8f3" },
    { stored: "cloud", theme: "mist", family: "light", background: "#f2f8fc" },
    { stored: "clear", theme: "graphite", family: "dark", background: "#101214" },
    { stored: "tokyonight", theme: "graphite", family: "dark", background: "#101214" },
  ])("paints $stored as $theme in $family", ({ stored, theme, family, background }) => {
    if (stored) localStorage.setItem("hrazcode:theme", stored)
    run()

    expect(document.documentElement.dataset.theme).toBe(`hrazcode-${theme}`)
    expect(document.documentElement.dataset.colorScheme).toBe(family)
    expect(document.documentElement.dataset.hrazTheme).toBe(theme)
    expect(document.documentElement.dataset.hrazAppearance).toBe(family)
    expect(document.documentElement.style.backgroundColor).toBe(background)
    expect(localStorage.getItem("hrazcode:theme")).toBe(theme)
    expect(localStorage.getItem("opencode-theme-id")).toBe(`hrazcode-${theme}`)
    expect(localStorage.getItem("opencode-color-scheme")).toBe(family)
    expect(document.getElementById("hc-theme-preload")).toBeNull()
  })

  test("normalizes a legacy vendor theme id", () => {
    localStorage.setItem("opencode-theme-id", "nightowl")
    run()

    expect(document.documentElement.dataset.theme).toBe("hrazcode-graphite")
    expect(localStorage.getItem("hrazcode:theme")).toBe("graphite")
  })
})
