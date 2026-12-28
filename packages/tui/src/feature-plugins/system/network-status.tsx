import { Plugin } from "@opencode/plugin/tui"
import { Show } from "solid-js"
import { useHrazcode } from "../../context/hrazcode"
import { useTheme } from "../../context/theme"
import { compactEgressLabel } from "../../util/egress-label"

function NetworkStatus() {
  const hrazcode = useHrazcode()
  const theme = useTheme()
  const state = () => hrazcode.data()?.egressState
  const label = () => compactEgressLabel(state(), hrazcode.data()?.settings.egress)

  return (
    <Show when={hrazcode.data()}>
      <box flexShrink={0}>
        <text fg={state()?.phase === "failed" ? theme.text.feedback.error.base : theme.text.muted}>{label()}</text>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode.hrazcode.network",
  setup(context) {
    context.ui.slot({ append: "home.footer.status", render: () => <NetworkStatus /> })
    context.ui.slot({ append: "prompt.footer.status", render: () => <NetworkStatus /> })
  },
})
