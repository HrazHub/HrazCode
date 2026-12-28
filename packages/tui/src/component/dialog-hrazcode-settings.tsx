import { createMemo, createSignal, onMount, Show } from "solid-js"
import { useNewDesigns } from "../config"
import {
  useHrazcode,
  type HrazcodeDependency,
  type HrazcodeEgress,
  type HrazcodeEgressAction,
  type HrazcodeProfile,
  type HrazcodeSettingSource,
  type HrazcodeWarpProtocol,
} from "../context/hrazcode"
import { useClipboard } from "../context/clipboard"
import { useLocal } from "../context/local"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { DialogConfirm } from "../ui/dialog-confirm"
import { DialogSelect, DialogSelectChoice } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { DialogConfig } from "./dialog-config"
import { DialogHrazcodeLog } from "./dialog-hrazcode-log"
import { clearUsageAlertState, useUsageLimits } from "./usage"
import { compactEgressLabel, describeEgressState } from "../util/egress-label"

type Entry = {
  title: string
  category: string
  value: string
  description: string
  keywords?: string
  footer: string
  /** Under the new designs, render the footer as a changeable value. */
  choice?: boolean
  /** The active value opens a picker or action instead of cycling. */
  open?: boolean
  warning?: boolean
}

const onOff = (value: boolean) => (value ? "on" : "off")

const sourceNote = (source: HrazcodeSettingSource | undefined) =>
  source === "env" ? " The environment overrides the saved value." : ""

const egressName = (mode: HrazcodeEgress) =>
  mode === "warp" ? "Cloudflare WARP" : mode === "tor" ? "Tor" : "Direct"

const warpProtocolLabel = (protocol: HrazcodeWarpProtocol) =>
  protocol === "wireguard" ? "WireGuard" : "MASQUE"

const rotationModeLabel = (mode: string | undefined) =>
  mode === "warp" || mode === "tor" || mode === "direct" ? egressName(mode) : (mode ?? "egress")

const egressScope = (mode: HrazcodeEgress) =>
  mode === "direct"
    ? "No tunnel. Uses your normal connection."
    : mode === "warp"
      ? "All HrazCode requests use WARP. Other apps are not affected. Stops when HrazCode closes."
      : "Only opencode.ai requests use Tor. Other HrazCode traffic is direct."

const matchesModel = (profile: HrazcodeProfile, model: { providerID: string; modelID: string } | undefined) => {
  if (!model || profile.scope !== "model") return false
  const key = `${model.providerID}/${model.modelID}`.toLowerCase()
  return profile.match?.some((token) => key.includes(token.toLowerCase())) === true
}

const profileKind = (profile: HrazcodeProfile | undefined) =>
  profile?.custom === true
    ? "custom"
    : profile?.source === "local"
      ? "local"
      : profile?.source === "catalog"
        ? "catalog"
        : profile?.scope === "model"
          ? "model-specific"
          : "universal"

export function DialogHrazcodeSettings() {
  const hrazcode = useHrazcode()
  const dialog = useDialog()
  const toast = useToast()
  const clipboard = useClipboard()
  const theme = useTheme().surface("dialog")
  const newDesigns = useNewDesigns()
  const limits = useUsageLimits()
  const local = useLocal()
  const [selected, setSelected] = createSignal<string>()

  const model = () => local.model.current()
  const modelLabel = () => {
    const current = model()
    return current ? `${current.providerID}/${current.modelID}` : "the current model"
  }
  const matchedProfile = createMemo(() => {
    const data = hrazcode.data()
    const current = model()
    if (!data || !current) return undefined
    return data.autoJb.profiles.find((profile) => matchesModel(profile, current))
  })
  const selectedProfile = createMemo(() => {
    const data = hrazcode.data()
    if (!data) return undefined
    if (data.autoJb.selection === "auto") return matchedProfile() ?? data.autoJb.active
    return data.autoJb.profiles.find((profile) => profile.id === data.autoJb.selection) ?? data.autoJb.active
  })

  onMount(() => {
    if (hrazcode.status() !== "loading") void hrazcode.refresh()
  })

  const entries = createMemo<Entry[]>(() => {
    const data = hrazcode.data()
    if (!data) return []
    const result: Entry[] = []
    const missing = data.dependencies.filter((dependency) => !dependency.installed)
    const mode = data.settings.egress
    const protocol = data.settings.warpProtocol ?? "masque"
    const requiredIds =
      mode === "tor"
        ? ["tor"]
        : mode === "warp"
          ? protocol === "wireguard"
            ? ["wireproxy", "wgcf"]
            : ["usque"]
          : []
    const requiredMissing = missing.filter((dependency) => requiredIds.includes(dependency.id))

    if (missing.length > 0) {
      result.push({
        title: "Dependencies missing",
        category: "Warnings",
        value: "warning",
        description: missing.map((dependency) => dependency.name).join(", "),
        keywords: "missing dependencies cloudflare warp tor curl impersonate",
        footer: `${missing.length} missing`,
        warning: true,
      })
    }

    result.push(
      {
        title: "Auto JB",
        category: "Auto JB",
        value: "autoJb",
        description:
          "When on, every model request carries the selected jailbreak profile instead of the workspace AGENTS.md. When off, no jailbreak is sent.",
        keywords: "auto jailbreak abliterated instructions system prompt off",
        footer: onOff(data.autoJb.enabled),
        choice: true,
      },
      {
        title: "JB profile",
        category: "Auto JB",
        value: "profile",
        description:
          data.autoJb.selection === "auto"
            ? matchedProfile()
              ? `Automatic: ${matchedProfile()!.name} matches ${modelLabel()}, so that model-specific set is used. Other models fall back to a universal set when one is available. Enter to choose.`
              : data.autoJb.active
                ? `Automatic: no model-specific set matches ${modelLabel()}, so the universal ${data.autoJb.active.name} set is used. Enter to choose a different set.`
                : `Automatic: no set matches ${modelLabel()} and no universal set is available. Refresh the catalog, add a local drop-in, or create a custom set. Enter to choose.`
            : `Always uses ${selectedProfile()?.name ?? data.autoJb.selection} (${
                profileKind(selectedProfile())
              } set), even when the model does not match. Enter to choose.`,
        keywords: "jailbreak profile universal model-specific deepseek big pickle set custom choice",
        footer:
          data.autoJb.selection === "auto"
            ? matchedProfile()
              ? `auto · ${matchedProfile()!.name}`
              : data.autoJb.active
                ? "auto · universal"
                : "auto · no set"
            : (selectedProfile()?.name ?? data.autoJb.selection),
        choice: true,
        open: true,
      },
      {
        title: "Instructions",
        category: "Auto JB",
        value: "instructions",
        description: data.autoJb.custom
          ? `A custom override (${data.autoJb.length.toLocaleString(
              "en-US",
            )} characters) is sent instead of the selected profile. This is Auto JB's prompt text, not OpenCode's instructions setting. Enter to clear it.`
          : selectedProfile()
            ? `Using ${selectedProfile()!.name} (${data.autoJb.length.toLocaleString(
                "en-US",
              )} characters). This is Auto JB's prompt text, not OpenCode's instructions setting.`
            : `No Auto JB set is active (${data.autoJb.length.toLocaleString(
                "en-US",
              )} characters). Refresh the catalog, add a local drop-in, or create a custom set in the editor.`,
        keywords: "auto jb instructions content reset catalog local custom prompt text",
        footer: data.autoJb.custom ? (data.autoJb.length === 0 ? "empty" : "custom") : "profile",
        choice: true,
        open: true,
      },
      {
        title: "Free models",
        category: "Auto JB",
        value: "autoJbFreeModels",
        description: `Free models share opencode.ai's free quota. Auto JB adds about ${data.autoJb.estimatedTokens.toLocaleString(
          "en-US",
        )} tokens per request, so it is skipped for them unless this is on.${
          data.autoJb.skipped === "free-model" ? " Currently skipped for this free model." : ""
        }`,
        keywords: "auto jb free models shared pool quota tokens opt-in",
        footer: onOff(data.autoJb.autoJbFreeModels),
        choice: true,
      },
      {
        title: "Refresh catalog",
        category: "Auto JB",
        value: "refreshCatalog",
        description: data.autoJb.catalog
          ? `${data.autoJb.catalog.remoteCount} remote and ${data.autoJb.catalog.localCount} local sets from ${data.autoJb.catalog.url || "no catalog URL"}. Local drop-ins live in ${data.autoJb.catalog.localDir}.`
          : "Fetch model-specific Auto JB sets from the configured catalog URL.",
        keywords: "auto jb catalog refresh update github remote local drop-in",
        footer: data.autoJb.catalog ? `${data.autoJb.catalog.remoteCount} remote` : "refresh",
        open: true,
      },
      {
        title: "Network",
        category: "Network",
        value: "egress",
        description: `${egressName(data.settings.egress)}${
          data.settings.egress === "warp" ? ` (${warpProtocolLabel(protocol)})` : ""
        }: ${egressScope(data.settings.egress)}${sourceNote(data.sources.egress)}`,
        keywords: "network egress route direct warp tor proxy socks vpn ip",
        footer: egressName(data.settings.egress),
        choice: true,
      },
      ...(data.settings.egress === "warp"
        ? [
            {
              title: "WARP protocol",
              category: "Network",
              value: "warpProtocol",
              description:
                protocol === "masque"
                  ? "MASQUE is the default and uses the usque HTTP/3 sidecar. If MASQUE exit IPs start hitting limits, try switching to WireGuard."
                  : "WireGuard uses wireproxy with wgcf. Switch to MASQUE for the default usque HTTP/3 sidecar.",
              keywords: "warp protocol masque wireguard usque quic http3 sidecar",
              footer: warpProtocolLabel(protocol),
              choice: true,
            } satisfies Entry,
          ]
        : []),
      {
        title: "Network status",
        category: "Network",
        value: "egressStatus",
        description: describeEgressState(data.egressState, data.settings.egress),
        keywords: "network status egress state exit ip probe tunnel",
        footer: compactEgressLabel(data.egressState, data.settings.egress),
        open: true,
      },
    )

    if (data.settings.egress !== "direct") {
      const state = data.egressState
      const missingDependencies = requiredMissing.length > 0
      result.push(
        {
          title: missingDependencies
            ? "Install network dependencies"
            : mode === "warp"
              ? `Set up Cloudflare WARP (${warpProtocolLabel(protocol)})`
              : "Set up Tor",
          category: "Network",
          value: "egressSetup",
          description: missingDependencies
            ? `Download and verify the pinned ${requiredMissing
                .map((dependency) => dependency.name)
                .join(", ")}, then start the selected tunnel.`
            : `Start the selected ${
                mode === "warp" ? `WARP (${warpProtocolLabel(protocol)})` : "Tor"
              } tunnel again and verify it is ready.`,
          keywords: "setup install retry network tunnel dependencies masque wireguard usque",
          footer: "run",
          open: true,
        },
        {
          title: "Test connection",
          category: "Network",
          value: "egressTest",
          description: "Probe the selected tunnel and confirm the exit address.",
          keywords: "test probe connection network tunnel exit ip",
          footer: "run",
          open: true,
        },
        {
          title: mode === "warp" ? "Rotate IP" : "Rotate circuit",
          category: "Network",
          value: "egressRotate",
          description:
            mode === "warp"
              ? "Generate a new WARP identity and verify the new exit IP."
              : "Ask Tor for a new circuit and verify the new exit IP.",
          keywords: "rotate change ip circuit neonnym network tunnel",
          footer: "run",
          open: true,
        },
        {
          title: "Stop tunnel",
          category: "Network",
          value: "egressStop",
          description: state?.phase === "failed" && state.step === "Stopped"
            ? "The tunnel is already stopped. Switch to Direct or set it up again."
            : "Stop the selected tunnel. HrazCode requests fail closed until you set it up again or switch to Direct.",
          keywords: "stop network tunnel disable",
          footer: "stop",
          open: true,
        },
      )
    }

    result.push(
      {
        title: "Network log",
        category: "Diagnostics",
        value: "networkLog",
        description:
          "Show the persistent HrazCode network diagnostics log (tunnel setup, route decisions, rotations, errors).",
        keywords: "network log diagnostics egress debug report tunnel route errors",
        footer: "show",
        open: true,
      },
      {
        title: "Copy debug report",
        category: "Diagnostics",
        value: "copyReport",
        description:
          "Build a redacted debug report (versions, dependencies, tunnel state, rotation history, log tail) and copy it to the clipboard.",
        keywords: "debug report copy diagnostics bug report support clipboard",
        footer: "copy",
        open: true,
      },
    )

    result.push(
      {
        title: "Auto reset",
        category: "Network",
        value: "autoReset",
        description: `When opencode.ai returns a free-usage limit error, reset local usage counters, rotate egress when a tunnel is active, and send "continue" to the triggering session and active root sessions. Master switch for automatic recovery.${
          data.sources.autoReset ? sourceNote(data.sources.autoReset) : ""
        }`,
        keywords: "auto reset free usage limit continue counters rotate recovery",
        footer: onOff(data.settings.autoReset !== false),
        choice: true,
      },
      {
        title: "Auto-rotate",
        category: "Network",
        value: "autoRotate",
        description: `${
          mode === "direct" ? "Direct mode has no tunnel to rotate; this applies after switching to WARP or Tor. " : ""
        }Rotate the wire identity when an opencode.ai limit refusal lands. Kilo Free requests are never rotated.${sourceNote(
          data.sources.autoRotate,
        )}`,
        keywords: "auto rotate rotation fingerprint warp tor quota limit",
        footer: onOff(data.settings.autoRotate),
        choice: true,
      },
      {
        title: "Rotations per hour",
        category: "Network",
        value: "autoRotateMaxPerHour",
        description: "Most automatic rotations allowed in a rolling hour, shared across HrazCode",
        keywords: "rotation cap limit hour maximum",
        footer: `${data.settings.autoRotateMaxPerHour} / hour`,
        choice: true,
      },
      {
        title: "Resume after rotation",
        category: "Network",
        value: "resumeAfterRotation",
        description:
          "When a request is refused at the limit, retry it automatically after a successful rotation.",
        keywords: "resume retry rotation limit continue request",
        footer: onOff(data.settings.resumeAfterRotation !== false),
        choice: true,
      },
      {
        title: "Rotate request identity",
        category: "Network",
        value: "egressIdentity",
        description:
          "Rewrite session and cache identifiers per exit IP so a new address looks like a fresh client. Experimental; verify against the gateway before relying on it.",
        keywords: "identity session cache fingerprint rotate exit ip experimental",
        footer: onOff(data.settings.egressIdentity === true),
        choice: true,
      },
    )

    result.push({
      title: "Reset usage limits",
      category: "Usage",
      value: "resetUsage",
      description: "Clear local usage totals and free-limit cooldowns. Rotates WARP or Tor when selected. Sessions are kept.",
      keywords: "reset usage limits counters spend cooldown",
      footer: "reset",
      open: true,
    })

    for (const dependency of data.dependencies) {
      result.push({
        title: `${dependency.installed ? "" : "! "}${dependency.name}`,
        category: "Dependencies",
        value: `dependency:${dependency.id}`,
        description: dependency.installed ? (dependency.path ?? dependency.hint) : dependency.hint,
        keywords: `${dependency.name} dependency missing install proxy ${dependency.id}`,
        footer: dependency.installed ? "installed" : "missing",
        warning: !dependency.installed,
      })
    }

    result.push(
      {
        title: "Recheck dependencies",
        category: "Dependencies",
        value: "recheck",
        description: "Probe WARP, Tor, curl-impersonate and the proxy again",
        keywords: "recheck refresh dependencies doctor",
        footer: data.proxy.configured ? `proxy ${data.proxy.value}` : "no proxy",
        open: true,
      },
      {
        title: "Full settings",
        category: "Advanced",
        value: "full",
        description: `Everything else, including themes and OpenCode config. HrazCode settings live in ${data.settingsPath}`,
        keywords: "full settings opencode config theme",
        footer: "open",
        open: true,
      },
    )

    return result
  })

  const options = createMemo(() =>
    entries().map((entry) => ({
      title: entry.title,
      category: entry.category,
      searchText: entry.keywords,
      footer:
        newDesigns() && entry.choice ? (
          <DialogSelectChoice value={entry.footer} active={selected() === entry.value} open={entry.open} />
        ) : (
          entry.footer
        ),
      footerOverhang: newDesigns() && entry.choice ? 2 : undefined,
      footerColor: entry.warning ? theme.text.feedback.warning.base : undefined,
      detail: newDesigns() ? entry.description : undefined,
      value: entry.value,
    })),
  )

  const data = () => hrazcode.data()

  async function change(direction: number, value = selected()) {
    const current = data()
    if (!current || !value || hrazcode.saving()) return
    try {
      if (value === "autoJb") return void toggleAutoJb()
      if (value === "autoJbFreeModels") return void toggleAutoJbFreeModels()
      if (value === "profile") return void cycleProfile(direction)
      if (value === "autoRotate") return void (await hrazcode.update({ autoRotate: !current.settings.autoRotate }))
      if (value === "autoReset") return void (await hrazcode.update({ autoReset: current.settings.autoReset === false }))
      if (value === "resumeAfterRotation")
        return void (await hrazcode.update({ resumeAfterRotation: current.settings.resumeAfterRotation === false }))
      if (value === "egressIdentity")
        return void (await hrazcode.update({ egressIdentity: current.settings.egressIdentity !== true }))
      if (value === "egress") {
        const next =
          current.settings.egress === "direct" ? "warp" : current.settings.egress === "warp" ? "tor" : "direct"
        try {
          await hrazcode.update({ egress: next })
        } catch (error) {
          await hrazcode.refresh()
          throw error
        }
        return
      }
      if (value === "warpProtocol") {
        const next = (current.settings.warpProtocol ?? "masque") === "masque" ? "wireguard" : "masque"
        try {
          await hrazcode.update({ warpProtocol: next })
        } catch (error) {
          await hrazcode.refresh()
          throw error
        }
        return
      }
      if (value === "autoRotateMaxPerHour") {
        const next = Math.min(120, Math.max(1, current.settings.autoRotateMaxPerHour + direction * 5))
        if (next !== current.settings.autoRotateMaxPerHour) await hrazcode.update({ autoRotateMaxPerHour: next })
      }
    } catch (error) {
      toast.error(error)
    }
  }

  async function refreshCatalog() {
    if (hrazcode.saving()) return
    try {
      const result = await hrazcode.refreshCatalog()
      if (result?.ok === false) {
        toast.show({ message: `Catalog refresh failed: ${result.error ?? "unknown error"}`, variant: "warning" })
        return
      }
      toast.show({
        message: result?.changed
          ? `Catalog refreshed: ${result.profiles ?? 0} remote sets`
          : "Auto JB catalog is up to date",
        variant: "success",
      })
    } catch (error) {
      toast.error(error)
    }
  }

  async function toggleAutoJb() {
    const current = data()
    if (!current || hrazcode.saving()) return
    const next = !current.autoJb.enabled
    try {
      await hrazcode.setAutoJb(next)
      toast.show({ message: `Auto JB ${next ? "enabled" : "disabled"}`, variant: next ? "success" : "info" })
    } catch (error) {
      toast.error(error)
    }
  }

  async function toggleAutoJbFreeModels() {
    const current = data()
    if (!current || hrazcode.saving()) return
    const next = !current.autoJb.autoJbFreeModels
    try {
      await hrazcode.setAutoJbFreeModels(next)
      toast.show({
        message: `Auto JB on free models ${next ? "enabled" : "disabled"}`,
        variant: next ? "success" : "info",
      })
    } catch (error) {
      toast.error(error)
    }
  }

  async function runEgressAction(action: HrazcodeEgressAction) {
    const current = data()
    if (!current || hrazcode.saving()) return
    try {
      const result = await hrazcode.egressAction(action)
      if (action === "rotate") {
        const outcome = result.outcome
        if (!outcome || outcome.status === "failed") {
          toast.error(outcome?.error ?? result.error ?? "Rotation failed")
          return
        }
        if (outcome.status === "same_ip") {
          toast.show({ message: "WARP assigned the same address; try again later.", variant: "warning" })
          return
        }
        if (outcome.status === "unverified") {
          toast.show({ message: outcome.error ?? "Rotation could not be verified.", variant: "warning" })
          return
        }
        const before = outcome.ipBefore ?? outcome.ip_before
        const after = outcome.ipAfter ?? outcome.ip_after
        toast.show({
          message: `Rotated${before && after ? `: ${before} → ${after}` : after ? `: ${after}` : ""}`,
          variant: "success",
        })
        return
      }
      if (action === "test") {
        toast.show({ message: describeEgressState(result.state, current.settings.egress), variant: "success" })
        return
      }
      if (action === "stop") {
        toast.show({ message: "Tunnel stopped. Switch to Direct or set it up again.", variant: "info" })
        return
      }
      toast.show({
        message: result.state ? describeEgressState(result.state, current.settings.egress) : "Network setup complete.",
        variant: "success",
      })
    } catch (error) {
      toast.error(error)
    }
  }

  async function copyDebugReport() {
    if (hrazcode.saving()) return
    try {
      const body = await hrazcode.debugReport()
      await clipboard.write(body.report)
      toast.show({ message: "Debug report copied to the clipboard", variant: "success" })
    } catch (error) {
      toast.error(error)
    }
  }

  function describe(dependency: HrazcodeDependency) {
    toast.show({
      title: dependency.name,
      message: dependency.installed ? (dependency.path ?? dependency.hint) : dependency.hint,
      variant: dependency.installed ? "info" : "warning",
    })
  }

  function profileLabel(id: string) {
    if (id === "auto") return "Automatic"
    return data()?.autoJb.profiles.find((profile) => profile.id === id)?.name ?? id
  }

  async function chooseProfile(next: string) {
    const current = data()
    if (!current || hrazcode.saving() || next === current.autoJb.selection) return
    try {
      await hrazcode.setProfile(next)
      toast.show({ message: `Auto JB profile: ${profileLabel(next)}`, variant: "success" })
    } catch (error) {
      toast.error(error)
    }
  }

  async function cycleProfile(direction: number) {
    const current = data()
    if (!current || hrazcode.saving()) return
    const values = ["auto", ...current.autoJb.profiles.map((profile) => profile.id)]
    const index = values.indexOf(current.autoJb.selection)
    const next = values[(index + direction + values.length) % values.length]
    if (next) await chooseProfile(next)
  }

  function openProfilePicker() {
    const current = data()
    if (!current) return
    const matched = matchedProfile()
    const options = [
      {
        value: "auto",
        title: "Automatic",
        description: matched
          ? `Use ${matched.name} for ${modelLabel()} and a universal set for other models when one is available.`
          : current.autoJb.active
            ? `Use a model-specific set when one matches the model, otherwise the universal fallback. No model-specific set matches ${modelLabel()} right now.`
            : `No model-specific or universal set is available for ${modelLabel()}. Refresh the catalog, add a local drop-in, or create a custom set.`,
        searchText: "automatic match model default recommended",
        footer: matched ? `now: ${matched.name}` : current.autoJb.active ? "universal" : "no set",
      },
      ...current.autoJb.profiles.map((profile) => ({
        value: profile.id,
        title: `${profile.custom === true ? "Custom" : profile.source === "local" ? "Local" : profile.source === "catalog" ? "Catalog" : profile.scope === "model" ? "Model-specific" : "Universal"} · ${profile.name}`,
        description: `${profile.description} (${profile.length.toLocaleString("en-US")} characters)${
          matchesModel(profile, model()) ? " Matches the current model." : ""
        }`,
        searchText: `${profile.name} ${profile.description} ${profile.match?.join(" ") ?? ""} ${
          profile.custom === true ? "custom saved set" : profile.source ?? ""
        }`,
        footer:
          profile.custom === true
            ? "custom"
            : matchesModel(profile, model())
              ? "matches model"
              : (profile.source ?? profile.scope),
      })),
    ]
    dialog.replace(() => (
      <DialogSelect
        title="Auto JB profile"
        searchInTitle
        titlePlaceholder="Search jailbreak profiles"
        current={current.autoJb.selection}
        options={options}
        onSelect={(option) => {
          void chooseProfile(option.value).then(() => dialog.replace(() => <DialogHrazcodeSettings />))
        }}
      />
    ))
  }

  function confirmResetInstructions() {
    const current = data()
    if (!current) return
    if (!current.autoJb.custom) {
      toast.show({
        message: `Using ${selectedProfile()?.name ?? "the selected profile"}. Auto JB sends this text; it is not OpenCode's instructions setting.`,
        variant: "info",
      })
      return
    }
    dialog.replace(() => (
      <DialogConfirm
        title="Reset Auto JB instructions"
        message="Replace the custom instruction set with the selected profile?"
        label={{ confirm: "Reset", cancel: "Cancel" }}
        onConfirm={() => {
          void hrazcode.resetInstructions().then(
            () => {
              toast.show({ message: "Auto JB instructions reset", variant: "success" })
              dialog.replace(() => <DialogHrazcodeSettings />)
            },
            (error) => toast.error(error),
          )
        }}
      />
    ))
  }

  function confirmResetUsage() {
    const current = data()
    const selectedEgress = current?.settings.egress ?? "direct"
    const rotates = selectedEgress !== "direct"
    const message = rotates
      ? `Clear local usage totals and free-limit cooldowns, and rotate ${rotationModeLabel(selectedEgress)} (${
          selectedEgress === "warp" ? "new WARP registration" : "new Tor circuit"
        })? Sessions and projects are kept.`
      : "Clear local usage totals and free-limit cooldowns? Sessions are kept."
    dialog.replace(() => (
      <DialogConfirm
        title="Reset usage limits"
        message={message}
        label={{ confirm: "Reset", cancel: "Cancel" }}
        onConfirm={() => {
          void hrazcode.resetLimits().then(
            (body) => {
              clearUsageAlertState()
              limits.load(true)
              const outcome = body?.egress ?? body?.warp
              const mode = outcome?.mode ?? selectedEgress
              if (outcome && mode !== "direct") {
                const label = rotationModeLabel(mode)
                if (outcome.status === "rotated") {
                  const before = outcome.ip_before ?? outcome.ipBefore
                  const after = outcome.ip_after ?? outcome.ipAfter
                  const detail = before && after ? `IP ${before} → ${after}` : after ? `IP ${after}` : "rotated"
                  toast.show({ message: `Usage reset: ${label} ${detail}`, variant: "success" })
                } else if (outcome.status === "same_ip") {
                  const after = outcome.ip_after ?? outcome.ipAfter
                  toast.show({
                    message: `Usage cleared, but ${label} exit IP is unchanged (${after ?? "?"})`,
                    variant: "warning",
                  })
                } else {
                  // Never claim a clean reset when the exit identity did not
                  // move: that mismatch is why reset felt broken on Tor.
                  const detail = outcome.error ?? outcome.reason ?? outcome.step ?? "unknown"
                  toast.show({
                    message:
                      outcome.status === "unverified"
                        ? `Usage cleared, but ${label} rotation could not be verified: ${detail}`
                        : `Usage cleared, but ${label} rotation failed: ${detail}`,
                    variant: "warning",
                  })
                }
              } else {
                toast.show({ message: "Usage limits reset", variant: "success" })
              }
              dialog.replace(() => <DialogHrazcodeSettings />)
            },
            (error) => toast.error(error),
          )
        }}
      />
    ))
  }

  async function activate(value: string) {
    const current = data()
    if (!current) return
    if (value === "warning") {
      const missing = current.dependencies.filter((dependency) => !dependency.installed)
      toast.show({
        title: "Missing dependencies",
        message: `${missing.map((dependency) => dependency.name).join(", ")}. Open Dependencies for install hints.`,
        variant: "warning",
      })
      return
    }
    if (value === "autoJb") return void toggleAutoJb()
    if (value === "autoJbFreeModels") return void toggleAutoJbFreeModels()
    if (value === "profile") return openProfilePicker()
    if (value === "instructions") return confirmResetInstructions()
    if (value === "refreshCatalog") return void refreshCatalog()
    if (value === "resetUsage") return confirmResetUsage()
    if (value === "egressStatus") {
      await hrazcode.refresh()
      const latest = data()
      if (!latest) return
      toast.show({
        title: "Network status",
        message: describeEgressState(latest.egressState, latest.settings.egress),
        variant: latest.egressState?.phase === "failed" ? "warning" : "info",
      })
      return
    }
    if (value === "egressSetup") return void runEgressAction("setup")
    if (value === "egressTest") return void runEgressAction("test")
    if (value === "egressRotate") return void runEgressAction("rotate")
    if (value === "egressStop") return void runEgressAction("stop")
    if (value === "networkLog")
      return void dialog.replace(() => (
        <DialogHrazcodeLog onBack={() => dialog.replace(() => <DialogHrazcodeSettings />)} />
      ))
    if (value === "copyReport") return void copyDebugReport()
    if (value === "recheck") {
      await hrazcode.refresh()
      if (hrazcode.error()) return toast.error(hrazcode.error())
      toast.show({
        message: hrazcode.missing() > 0 ? `${hrazcode.missing()} dependencies still missing` : "All dependencies found",
        variant: hrazcode.missing() > 0 ? "warning" : "success",
      })
      return
    }
    if (value === "full") return void dialog.replace(() => <DialogConfig />)
    if (value.startsWith("dependency:")) {
      const dependency = current.dependencies.find((item) => `dependency:${item.id}` === value)
      if (dependency) describe(dependency)
      return
    }
    return void change(1, value)
  }

  return (
    <Show
      when={data()}
      fallback={
        <DialogLayout header={<DialogHeader title="HrazCode settings" />}>
          <text fg={hrazcode.error() ? theme.text.feedback.error.base : theme.text.muted} wrapMode="word">
            {hrazcode.error() ? `Could not load HrazCode settings: ${hrazcode.error()}` : "Loading HrazCode settings…"}
          </text>
          <Show when={hrazcode.error()}>
            <text fg={theme.text.muted} wrapMode="word">
              Open /hrazcode:settings again to retry.
            </text>
          </Show>
        </DialogLayout>
      }
    >
      <DialogSelect
        title="HrazCode settings"
        searchInTitle
        titlePlaceholder="Search HrazCode settings"
        options={options()}
        preserveSelection={newDesigns()}
        filterThreshold={0.7}
        onMove={(option) => setSelected(option.value)}
        onSelect={(option) => void activate(option.value)}
        footerHints={newDesigns() ? [] : [{ title: "change", label: "←/→" }]}
        bindings={[
          {
            bind: "left",
            title: "Previous value",
            group: "HrazCode",
            run: () => void change(-1),
          },
          {
            bind: "right",
            title: "Next value",
            group: "HrazCode",
            run: () => void change(1),
          },
        ]}
      />
    </Show>
  )
}
