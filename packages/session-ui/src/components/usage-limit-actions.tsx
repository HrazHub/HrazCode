import { useI18n } from "@opencode/ui/context/i18n"
import { Show, type JSX } from "solid-js"
import type { SessionUserActions } from "../actions"

function Action(props: { label: string; onClick: () => void }) {
  return (
    <>
      <span aria-hidden="true">{" · "}</span>
      <button
        type="button"
        class="font-[530] text-v2-text-text-base hover:underline focus-visible:underline focus-visible:outline-none"
        onClick={props.onClick}
      >
        {props.label}
      </button>
    </>
  )
}

/** User-triggered recovery actions for usage-limit refusals. No action changes model or runs automatically. */
export function UsageLimitActions(props: {
  sessionID: string
  messageID: string
  actions?: SessionUserActions
}): JSX.Element {
  const i18n = useI18n()
  const chooseModel = () => props.actions?.chooseModel
  const retryOnce = () => props.actions?.retryOnce
  const resetAndRotate = () => {
    const mode = props.actions?.egressMode
    if (mode !== "warp" && mode !== "tor") return
    return props.actions?.resetAndRotate
  }
  const copyDebugReport = () => props.actions?.copyDebugReport

  return (
    <>
      <Show when={chooseModel()}>
        {(choose) => (
          <Action label={i18n.t("ui.sessionTurn.errorActions.switchModel")} onClick={() => choose()()} />
        )}
      </Show>
      <Show when={retryOnce()}>
        {(retry) => (
          <Action
            label={i18n.t("ui.sessionTurn.errorActions.retryOnce")}
            onClick={() => void retry()({ sessionID: props.sessionID, messageID: props.messageID })}
          />
        )}
      </Show>
      <Show when={resetAndRotate()}>
        {(reset) => (
          <Action label={i18n.t("ui.sessionTurn.errorActions.resetAndRotate")} onClick={() => void reset()()} />
        )}
      </Show>
      <Show when={copyDebugReport()}>
        {(copy) => (
          <Action label={i18n.t("ui.sessionTurn.errorActions.copyDebugReport")} onClick={() => void copy()()} />
        )}
      </Show>
    </>
  )
}
