export * as HrazcodeBootstrap from "./hrazcode-bootstrap.js"

// Runs at CLI startup before any effect/http layer loads. Installs the one
// app-wide egress router and seeds the process snapshot from the persisted
// HrazCode mode so a selected tunnel fails closed until the server's
// EgressService proves readiness. Direct mode passes through untouched.
//
// No proxy environment variables are injected here: tool children inherit
// only the user's own environment, and WARP/Tor never touch Chrome or games.

import * as HrazcodeSettings from "./hrazcode-settings.js"
import { installGlobalEgressFetch, seedEgressSnapshot } from "./hrazcode-egress-router.js"

// MCP tools are exposed directly in the HrazCode CLI by default. Weaker
// free/fallback models do not reliably write Code Mode JavaScript, so a tool
// behind `execute` is a tool they cannot reach. `HRAZCODE_MCP_DIRECT=0`
// restores the upstream Code Mode-only default; a server can still opt in
// with `codemode: true`.
process.env.HRAZCODE_MCP_DIRECT ??= "1"

const seeded = HrazcodeSettings.resolved()
seedEgressSnapshot(seeded.egress)
installGlobalEgressFetch()
