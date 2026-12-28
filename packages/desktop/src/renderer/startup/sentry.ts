import pkg from "../../../package.json"
import rootVersion from "../../../../../VERSION?raw"

export function desktopVersion() {
  const root = rootVersion.trim()
  const stamped = import.meta.env.OPENCODE_VERSION?.trim()
  // Development runs may inherit a stale OPENCODE_VERSION from an earlier
  // launcher; the repo-root VERSION is still the display source of truth.
  if (import.meta.env.DEV) return root || stamped || pkg.version
  return stamped || root || pkg.version
}

export async function initializeSentry(version: string) {
  if (!import.meta.env.VITE_SENTRY_DSN) return
  const { init } = await import("@sentry/solid")
  init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT ?? import.meta.env.MODE,
    release: import.meta.env.VITE_SENTRY_RELEASE ?? `desktop@${version}`,
    initialScope: {
      tags: {
        platform: "desktop",
      },
    },
    integrations: (integrations) =>
      integrations.filter(
        (integration) =>
          integration.name !== "Breadcrumbs" &&
          !(
            import.meta.env.OPENCODE_CHANNEL === "prod" &&
            (integration.name === "GlobalHandlers" || integration.name === "BrowserApiErrors")
          ),
      ),
  })
}
