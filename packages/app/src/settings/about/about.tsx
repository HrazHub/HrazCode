import { createEffect, createMemo, createResource, createSignal, onCleanup, onMount, untrack } from "solid-js"
import { writeClipboard } from "@opencode/session-ui/copy"
import { useDialog } from "@opencode/ui/context/dialog"
import { Tooltip } from "@opencode/ui/tooltip"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { ExternalLink } from "@/runtime/platform/external-link"
import { showToast } from "@/shell/notifications/toast"
import { HrazcodeUpdateAction } from "@/hrazcode-shell"
import { HrazcodeConsoleAccount } from "@/hrazcode-console-account"
import { useSettingsSurface } from "@/settings/surface"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import DialogChangelog from "./changelog/dialog"
import legal from "./legal.svg"
import anomalyBrush from "./anomaly-brush.svg"
import { AnimatedWordmark } from "./animated-wordmark"
import { FALLBACK_OTHER_CONTRIBUTORS, loadOtherContributorCount } from "./contributors"
import {
  INITIAL_ABOUT_COPY_STATE,
  selectAboutCopyView,
  transitionAboutCopy,
  type AboutCopyEffect,
  type AboutCopyEvent,
} from "./machine"

const writers = [
  "thdxr",
  "adamdotdev",
  "rekram1-node",
  "kitlangton",
  "iamdavidhill",
  "jayair",
  "fwang",
  "brendonovich",
  "nexxeln",
  "hona",
  "kommander",
  "jlongster",
  "vimtor",
  "r44vcorp",
  "simonklee",
  "arvsrn",
] as const

const illustrators = ["usrnk1", "ludvigrask_", "arvsrn", "iamdavidhill"] as const

export function SettingsAbout(props: { active: boolean }) {
  const language = useLanguage()
  const platform = usePlatform()
  const dialog = useDialog()
  const [copyState, setCopyState] = createSignal(INITIAL_ABOUT_COPY_STATE)
  const copy = createMemo(() => selectAboutCopyView(copyState()))
  const [bridgeVersion, setBridgeVersion] = createSignal<string>()
  const surface = useSettingsSurface()
  const servers = useServers()
  const validVersion = (value: string | undefined) =>
    value && value.length > 0 && !value.startsWith("0.0.0") ? value : undefined
  const rawVersion = () => validVersion(platform.version) ?? validVersion(bridgeVersion())
  const displayVersion = () => {
    const value = rawVersion()
    return value ? language.t("hrazcode.version.label", { version: value }) : language.t("settings.about.devVersion")
  }
  const versionLabel = () => language.t("settings.about.version", { version: displayVersion() })
  let copyTimer: ReturnType<typeof setTimeout> | undefined

  const accountServer = createMemo(() => {
    const selected = surface.server()?.connection
    if (selected) return selected
    return (
      servers.list.find((item) => servers.current(item)) ??
      servers.list.find((item) => ServerConnection.http(item)?.url) ??
      servers.list[0]
    )
  })

  onMount(() => {
    void platform.hrazcode
      ?.appVersion()
      .then((value) => {
        if (typeof value === "string" && value.length > 0) setBridgeVersion(value)
      })
      .catch(() => undefined)
  })

  const openWebsite = () => {
    if (platform.hrazcode) {
      void platform.hrazcode.openWebsite()
      return
    }
    platform.openExternal("https://github.com/HrazHub/HrazCode")
  }

  const [otherContributors] = createResource(
    () => props.active || undefined,
    () => loadOtherContributorCount(platform.fetch ?? fetch),
    { initialValue: FALLBACK_OTHER_CONTRIBUTORS },
  )

  const dispatchCopy = (event: AboutCopyEvent) =>
    untrack(() => {
      const previous = copyState()
      const next = transitionAboutCopy(previous, event)

      if (next.state !== previous) setCopyState(next.state)
      next.effects.forEach(runCopyEffect)
    })

  function runCopyEffect(effect: AboutCopyEffect) {
    if (effect.type === "timer.clear") return clearTimeout(copyTimer)

    if (effect.type === "timer.schedule") {
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => dispatchCopy({ type: effect.event, attempt: effect.attempt }), effect.delayMs)

      return
    }

    if (effect.type === "toast.failed")
      return showToast({ variant: "error", title: language.t("settings.about.copyVersionFailed") })

    const attempt = effect.attempt
    // Plain-HTTP LAN origins have no `navigator.clipboard`; `writeClipboard` falls back to a selected textarea there.
    void Promise.try(() =>
      platform.writeClipboardText ? platform.writeClipboardText(effect.text).then(() => true) : writeClipboard(effect.text),
    ).then(
      (written) => dispatchCopy({ type: written ? "copy.succeeded" : "copy.failed", attempt }),
      () => dispatchCopy({ type: "copy.failed", attempt }),
    )
  }

  createEffect(() => {
    if (!props.active) dispatchCopy({ type: "hidden" })
  })
  onCleanup(() => dispatchCopy({ type: "disposed" }))

  const credit = (name: string) => (
    <bdi dir="ltr">
      <ExternalLink href={profile(name)}>{name}</ExternalLink>
    </bdi>
  )

  const writerCredits = () => [
    ...writers.map(credit),
    <ExternalLink href="https://github.com/anomalyco/opencode/graphs/contributors">
      {language.plural("settings.about.otherContributor", otherContributors.latest, {
        count: otherContributors.latest,
      })}
    </ExternalLink>,
  ]

  const showNotices = async () => {
    // The license texts load only when someone reads them.
    const loaded = await import("./notices/dialog").catch(() => undefined)

    if (!loaded) {
      showToast({ variant: "error", title: language.t("settings.about.notices.loadFailed") })

      return
    }

    void dialog.show(() => <loaded.default />)
  }

  return (
    <div class="settings-about-content">
      <div class="settings-about-intro">
        <div class="settings-about-version-line">
          <Tooltip
            value={language.t(copy().copied ? "common.copied" : "ui.message.copy")}
            placement="top"
            forceOpen={copy().forceOpen}
          >
            <button
              type="button"
              class="settings-about-version"
              disabled={copy().disabled}
              aria-label={language.t(copy().copied ? "common.copied" : "ui.message.copy")}
              onClick={() => dispatchCopy({ type: "copy.requested", text: versionLabel() })}
            >
              <span>
                {language.rich("settings.about.version", {
                  version: <bdi dir="ltr">{displayVersion()}</bdi>,
                })}
              </span>
            </button>
          </Tooltip>
        </div>
        <p>{language.t("settings.about.license")}</p>
      </div>

      <div class="settings-about-hrazcode" data-slot="about-hrazcode">
        <h2 class="settings-about-hrazcode-title">{language.t("shell.about.title")}</h2>
        <dl class="settings-about-hrazcode-rows">
          <div class="settings-about-hrazcode-row">
            <dt>{language.t("shell.about.versionLabel")}</dt>
            <dd data-slot="about-version">{displayVersion()}</dd>
          </div>
          <div class="settings-about-hrazcode-row">
            <dt>{language.t("shell.about.changelog")}</dt>
            <dd>
              <button
                type="button"
                class="settings-about-link"
                data-action="about-changelog"
                onClick={() => void dialog.show(() => <DialogChangelog />)}
              >
                {language.t("shell.about.changelogOpen")}
              </button>
            </dd>
          </div>
          <div class="settings-about-hrazcode-row">
            <dt>{language.t("shell.about.update")}</dt>
            <dd>
              <HrazcodeUpdateAction variant="row" />
            </dd>
          </div>
          <div class="settings-about-hrazcode-row">
            <dt>{language.t("shell.about.website")}</dt>
            <dd>
              <button type="button" class="settings-about-link" data-action="about-website" onClick={openWebsite}>
                {language.t("settings.about.website")}
              </button>
            </dd>
          </div>
          <div class="settings-about-hrazcode-row">
            <dt>{language.t("shell.about.console")}</dt>
            <HrazcodeConsoleAccount variant="about" conn={accountServer()} />
          </div>
        </dl>
      </div>

      <AnimatedWordmark active={props.active} />

      <div class="settings-about-credits">
        <p>{language.rich("settings.about.writtenByNames", { names: language.list(writerCredits()) })}</p>
        <p>
          {language.rich("settings.about.illustratedByNames", {
            names: language.list(illustrators.map(credit)),
          })}
        </p>
      </div>

      <div class="settings-about-publication">
        <p>{language.t("settings.about.firstPublished")}</p>
        <p>{language.t("settings.about.firstIllustrated")}</p>
      </div>

      <p class="settings-about-faint">
        <ExternalLink href="https://github.com/HrazHub/HrazCode">
          <bdi dir="ltr">{language.t("settings.about.website")}</bdi>
        </ExternalLink>
      </p>

      <div class="settings-about-details">
        <p>{language.t("settings.about.description")}</p>
        <p>{language.t("settings.about.typeset")}</p>
        <p>
          <button type="button" class="settings-about-link" onClick={() => void showNotices()}>
            {language.t("settings.about.notices.title")}
          </button>
        </p>
      </div>

      <p>{language.t("settings.about.tagline")}</p>
      <img class="settings-about-legal" src={legal} alt="" />
      <div class="settings-about-copyright">
        <p>{language.t("settings.about.copyright")}</p>
        <img class="settings-about-anomaly-brush" src={anomalyBrush} alt="" />
      </div>
    </div>
  )
}

function profile(name: string) {
  if (name === "r44vcorp") return "https://github.com/R44VC0RP"

  if (name === "ludvigrask_") return "https://x.com/ludvigrask_"

  return `https://github.com/${name}`
}
