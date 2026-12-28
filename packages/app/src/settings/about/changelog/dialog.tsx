import { For } from "solid-js"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { useLanguage } from "@/runtime/i18n/language"
import { HRAZCODE_CHANGELOG } from "@/hrazcode-changelog"

export default function DialogChangelog() {
  const language = useLanguage()

  return (
    <Dialog size="large">
      <DialogHeader>
        <DialogTitleGroup
          title={language.t("hrazcode.changelog.title")}
          description={language.t("hrazcode.changelog.description")}
        />
      </DialogHeader>
      <DialogBody>
        <div class="settings-notices-scroll" data-scrollable>
          <div class="settings-notices hrazcode-changelog">
            <For each={HRAZCODE_CHANGELOG}>
              {(entry) => (
                <section class="hrazcode-changelog-entry" data-slot="changelog-entry" data-version={entry.version}>
                  <header class="hrazcode-changelog-entry-header">
                    <h3>{language.t("hrazcode.version.label", { version: entry.version })}</h3>
                    <span>{entry.date}</span>
                  </header>
                  <ul class="hrazcode-changelog-entry-list">
                    <For each={entry.highlights}>{(key) => <li>{language.t(key)}</li>}</For>
                  </ul>
                </section>
              )}
            </For>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  )
}
