import { createSignal } from "solid-js"
import { useHrazcode } from "../context/hrazcode"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { DialogHrazcodeSettings } from "./dialog-hrazcode-settings"

/** Cells reserved at the right end of the horizontal tab strip. */
export const HRAZCODE_BUTTON_WIDTH = 4

export function HrazcodeButton() {
  const hrazcode = useHrazcode()
  const dialog = useDialog()
  const theme = useTheme()
  const [hovered, setHovered] = createSignal(false)
  const warning = () => hrazcode.missing() > 0

  return (
    <text
      width={HRAZCODE_BUTTON_WIDTH}
      flexShrink={0}
      fg={warning() ? theme.text.feedback.warning.base : hovered() ? theme.text.base : theme.text.muted}
      bg={hovered() ? theme.background.action.primary.hovered : undefined}
      selectable={false}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseUp={(event) => {
        event.preventDefault()
        event.stopPropagation()
        dialog.replace(() => <DialogHrazcodeSettings />)
      }}
    >
      {warning() ? " ⚙! " : " ⚙  "}
    </text>
  )
}
