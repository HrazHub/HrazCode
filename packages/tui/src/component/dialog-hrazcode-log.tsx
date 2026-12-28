import { type ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createSignal, For, onMount, Show } from "solid-js"
import { useClipboard } from "../context/clipboard"
import { Keymap } from "../context/keymap"
import { useHrazcode } from "../context/hrazcode"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"

export function DialogHrazcodeLog(props: { onBack: () => void }) {
  const hrazcode = useHrazcode()
  const theme = useTheme().surface("dialog")
  const clipboard = useClipboard()
  const toast = useToast()
  const dialog = useDialog()
  const [lines, setLines] = createSignal<string[]>([])
  const [path, setPath] = createSignal("")
  const [error, setError] = createSignal("")
  const [copied, setCopied] = createSignal(false)
  let scroll: ScrollBoxRenderable | undefined

  dialog.setSize("large")

  onMount(() => {
    void hrazcode.networkLog(200).then(
      (body) => {
        setLines(body.lines)
        setPath(body.path)
      },
      (cause) => setError(cause instanceof Error ? cause.message : String(cause)),
    )
  })

  const copy = () => {
    const text = lines().join("\n")
    if (!text) return
    void clipboard.write(text).then(
      () => {
        setCopied(true)
        toast.show({ message: "Network log copied to clipboard", variant: "info" })
      },
      (cause) => toast.error(cause),
    )
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "escape", title: "Back", group: "Dialog", run: props.onBack },
      { bind: "c", title: "Copy log", group: "Dialog", run: copy },
    ],
  }))

  useKeyboard((event) => {
    if (event.name === "up") return scroll?.scrollBy(-1)
    if (event.name === "down") return scroll?.scrollBy(1)
    if (event.name === "pageup") return scroll?.scrollBy(-20)
    if (event.name === "pagedown") return scroll?.scrollBy(20)
    if (event.name === "home") return scroll?.scrollTo(0)
    if (event.name === "end" && scroll) return scroll.scrollTo(scroll.scrollHeight)
  })

  return (
    <DialogLayout
      header={
        <DialogHeader
          title="Network log"
          description={path() || "HrazCode network diagnostics"}
          onClose={props.onBack}
        />
      }
      footer={{
        actions: {
          primary: [
            copied()
              ? { title: "✓ copied", color: theme.text.feedback.success.base, onTrigger: copy }
              : { title: "copy log", key: "c", onTrigger: copy },
          ],
        },
      }}
    >
      <Show
        when={!error()}
        fallback={
          <text fg={theme.text.feedback.error.base} wrapMode="word">
            Could not load the network log: {error()}
          </text>
        }
      >
        <Show
          when={lines().length > 0}
          fallback={
            <text fg={theme.text.muted}>
              {path() ? "The network log is empty." : "Loading network log..."}
            </text>
          }
        >
          <scrollbox
            ref={(element: ScrollBoxRenderable) => (scroll = element)}
            maxHeight={20}
            contentOptions={{ minHeight: 0 }}
            scrollbarOptions={{ visible: false }}
          >
            <For each={lines()}>
              {(line) => (
                <text fg={theme.text.base} wrapMode="word">
                  {line}
                </text>
              )}
            </For>
          </scrollbox>
        </Show>
      </Show>
    </DialogLayout>
  )
}
