# Network routes (app-scoped WARP and Tor)

HrazCode can route its own HTTP(S) traffic through a tunnel that belongs to
HrazCode. Nothing here changes system network settings, installs a TUN device,
requires admin rights, or captures other applications. Your browser, games,
shell, and other tools keep using your normal connection.

The route is chosen in **Settings → Network** or with
`hrazcode egress mode direct|warp|tor`. **Direct** is the default and means
“use your normal connection”.

## Ownership

- **The server owns the tunnel.** The HrazCode server/sidecar's
  `EgressService` is the only component that starts, stops, tests, and rotates
  `usque`/`wireproxy` (WARP) or `tor` (Tor). It runs them under a hidden supervisor
  process (`hrazcode --egress-supervisor=<base64url JSON>`) that watches the
  parent and kills the child when the server disappears. No detached tunnel
  daemons are left behind. Tunnel sidecars (`usque`, `wgcf`, `wireproxy`, `tor`)
  and the supervisor run with every `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
  and `NO_PROXY` spelling removed, so ambient proxy variables cannot reroute
  Cloudflare registration or the tunnel itself.
- **Desktop main is a client.** It polls `GET /_hrazcode/egress` every second
  (2 second timeout) and, only while WARP is ready, reads the authenticated
  loopback descriptor from `GET /_hrazcode/egress/client`. It then points the
  Electron app session at `http://127.0.0.1:<httpPort>` with the server's
  random per-start credentials via `session.defaultSession.setProxy`, bypassing
  `localhost;127.0.0.1;[::1]`. It answers Electron's `app` `login` event with
  those credentials only for the currently applied listener. When WARP is not
  ready or the sidecar is unavailable, the session is pointed at a loopback
  reject listener instead — requests fail closed and never silently fall back
  to a direct connection. On stop, mode switch, or quit, desktop main restores
  the prior session proxy configuration it captured at startup (`resolveProxy`;
  `DIRECT` becomes `{ mode: "direct" }`, anything else `{ mode: "system" }`).
  The updater and renderer use `session.defaultSession.fetch`, so they follow
  the session proxy too. Desktop main never starts a tunnel, and it does not
  install the session proxy for Tor (Tor is enforced by the sidecar's router
  for `opencode.ai` requests).
- **CLI and TUI are clients.** `hrazcode egress ...` discovers a reachable
  server and calls its `/_hrazcode/egress*` endpoints. Without a running
  server, `status` reports the saved mode and local dependencies, `mode` saves
  the choice to `hrazcode-settings.json`, and `setup` installs missing
  dependencies. They never start a tunnel themselves.
- **Shared router.** Every HrazCode request — the model/provider path, the
  server's fetch wrapper, curl-impersonate, and clients applying the server
  descriptor — makes its route decision in
  `packages/util/src/hrazcode-egress-router.ts`. Hostnames are matched before
  DNS so the proxy resolves them remotely. An opaque custom `settings.fetch`
  is rejected while WARP or Tor is selected, and a TLS-pinned/certified request
  that cannot be combined with the proxy fails closed. There is no double
  routing.

## Routing table

`decideRoute(mode, target, snapshot, { noProxy })` returns a route and a
reason. Loopback, private/LAN, and `NO_PROXY` checks run first for both tunnel
modes:

| Destination | Direct | WARP | Tor |
| --- | --- | --- | --- |
| Loopback: `localhost`, `*.localhost`, `127.0.0.0/8`, `0.0.0.0`, `::1`, `::`, `::ffff:127.x` | direct | direct (`loopback`) | direct (`loopback`) |
| Private/LAN: `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `100.64/10`, `198.18/19`, ULA `fc00::/7`, link-local `fe80::/10`, `.local`, `.internal`, `.lan`, `.home.arpa` | direct | direct (`private`) | direct (`private`) |
| `NO_PROXY` / `no_proxy` matches (host, `.suffix`, `*`, `host:port`, CIDR, scheme URLs) | direct | direct (`no_proxy`) | direct (`no_proxy`) |
| `opencode.ai` and `*.opencode.ai` | direct | WARP (`selected`) | Tor (`tor-host`) |
| Any other external host | direct (`selected`) | WARP (`selected`) | direct (`not-tor-host`) |

If the selected mode is not ready (phase is not `ready` or `active`), the
router returns `reason: "not-ready"` and throws `EgressNotReadyError` before
dispatching the request. This is the fail-closed path; it applies to the
server and to clients using the shared router.

Transport details:

- **Direct** passes requests through to the normal connection. A user's own
  proxy environment applies here; curl-impersonate leaves its environment
  proxy behavior alone in Direct.
- **WARP** uses an authenticated loopback HTTP CONNECT listener for
  native/Bun requests and passes the same HTTP proxy to curl-impersonate with
  `-x`. MASQUE (the default) runs `usque l4-http-proxy`; WireGuard runs
  `wireproxy` and also exposes a loopback SOCKS5 listener. MASQUE is
  CONNECT-only. There is no silent protocol fallback between MASQUE and
  WireGuard; a failed WARP tunnel fails closed.
- **Tor** uses the ephemeral loopback SOCKS5 listener (`socks5://` for Bun,
  `socks5h://` for curl-impersonate) for `opencode.ai` hosts only. Kilo Free
  and BYOK provider requests are direct under Tor and are never rotated by the
  auto-rotate hook. When `torBridges` are saved, Tor connects through those
  bridges with the matching pluggable transports.

## Tor bridges

Tor bridges are unlisted entry points to the Tor network used when your ISP or
network blocks direct Tor connections or fingerprints Tor traffic. HrazCode
supports bridge lines with pluggable transports: `obfs4`, `snowflake`,
`meek_lite`/`meek`, `webtunnel`, and `conjure`.

- **Where to get bridge lines:** Tor Browser's **Connection > Bridges** flow, or
  the public bridge distribution channels listed at
  <https://bridges.torproject.org>. Paste or import only lines you trust.
- **Saved lines:** `torBridges` in `hrazcode-settings.json`, or the
  `HRAZCODE_TOR_BRIDGES` (inline, newline- or comma-separated) and
  `HRAZCODE_TOR_BRIDGES_FILE` (file) environment overrides. Lines are normalized
  on save: an optional `Bridge ` prefix is stripped, comments and blank lines are
  dropped, the transport name is required, at most 64 lines of 512 characters
  are kept, and duplicates are removed. Invalid lines are rejected with a 400
  from the settings route and a non-zero exit from the CLI.
- **Pluggable transports:** Tor 16 Expert Bundles ship `lyrebird` (which
  implements obfs4, snowflake, meek_lite, and webtunnel) and `conjure-client`.
  HrazCode resolves each transport binary in this order:
  1. `HRAZCODE_OBFS4PROXY_BIN`, `HRAZCODE_SNOWFLAKE_CLIENT_BIN`,
     `HRAZCODE_MEEK_CLIENT_BIN`, `HRAZCODE_WEBTUNNEL_CLIENT_BIN`, or
     `HRAZCODE_CONJURE_CLIENT_BIN` when it names an existing file;
  2. next to the resolved `tor` binary and in its `pluggable_transports/`
     subdirectory (`lyrebird[.exe]`, legacy `obfs4proxy`/`snowflake-client`/
     `meek-client`/`webtunnel-client`, `conjure-client[.exe]`);
  3. bundled `deps/tor` and `deps/tor/pluggable_transports`;
  4. managed PT installs (`<data>/deps/lyrebird/<version>/lyrebird[.exe]`
     and `<data>/deps/conjure-client/<version>/conjure-client[.exe]`, marker and
     binary hash verified);
  5. `PATH`.

  When `setupTor` needs a transport that is missing, it downloads the pinned
  PT asset from the same Tor Expert Bundle archive (SHA-256 verified, per-PT
  install lock) and extracts only that binary into its managed directory. A
  failed PT install returns step `install-lyrebird` or `install-conjure-client`.
- **Scope:** bridges apply only to the Tor mode and only affect Tor's path to
  the Tor network. Routing of HrazCode traffic is unchanged - under Tor only
  `opencode.ai` and `*.opencode.ai` go through the SOCKS listener, everything
  else stays direct. Direct and WARP ignore `torBridges`.
- **Config generation:** `renderTorrc` adds `UseBridges 1`, one
  `ClientTransportPlugin <transports> exec <path>` line per pluggable-transport
  binary (transports sharing `lyrebird` are grouped on one line), and one
  `Bridge <line>` per saved bridge.
- **Verification:** `verifyTorConfig(options)` resolves the Tor and transport
  binaries, writes a scratch `torrc.verify`, and runs
  `tor --verify-config -f <torrc>`. It returns `{ ok: true, binary, torrcPath,
  bridges, transports }` or `{ ok: false, step, error, logTail? }`, where `step`
  is `dependency` (no Tor binary), `bridges` (invalid bridge line or missing PT
  binary), or `config` (Tor rejected the generated `torrc`). `setupTor` runs the
  same verification before spawning the supervised Tor process, so a bad bridge
  or missing transport fails setup with the matching step instead of hanging.
  With saved bridges, the bootstrap timeout extends to 180 seconds.
- **Desktop:** **Settings > Network > Tor** shows a bridge textarea, **Save
  bridges**, **Import file** (`.txt`/`.conf`, one bridge per line), the
  pluggable-transport binary status, and **Test with bridges**, which posts the
  draft lines to `POST /_hrazcode/egress/bridges/test` and displays the result
  or error (including any Tor `logTail`). Saving changed bridges while Tor is
  selected and active restarts Tor; re-saving identical lines does not.
- **CLI:** see `hrazcode egress bridges list|add|remove|import|test` below. The
  commands use a reachable server when one is running and otherwise read/write
  local settings and resolve local Tor/PT binaries.

## WARP upstream proxy, custom endpoints, and wrong-route detection

- **Upstream proxy** (`warpUpstreamProxy` in `hrazcode-settings.json`, or
  `HRAZCODE_WARP_UPSTREAM_PROXY`): optional `http:`, `https:`, `socks5:`, or
  `socks5h:` URL with a hostname. It is passed only to the registration helpers
  (`usque register` and `wgcf register`) as `HTTPS_PROXY`/`https_proxy` after
  ambient proxy variables are stripped. Tunnel sidecars and normal HrazCode
  requests never receive it, so the tunnel itself is not chained through the
  proxy. Leave empty to use no upstream proxy.
- **Custom endpoints** (`warpEndpoints` in `hrazcode-settings.json`, or
  `HRAZCODE_WARP_ENDPOINTS`): up to 16 `host:port` entries replacing the
  default anycast pool (WireGuard) and tried in order for MASQUE setup/rotation.
  Hostname entries are skipped for MASQUE because usque's config takes IP
  endpoints; IPv4 and bracketed IPv6 entries are supported. MASQUE rewrites a
  per-attempt copy of the usque config (`endpoint_v4`, `endpoint_v6`,
  `endpoint_h2_v4`, `endpoint_h2_v6`) and passes `--connect-port <port>`,
  leaving the base config untouched for restore. A wrong route is not retried
  against another endpoint.
- **Settings/UI/CLI:** **Settings → Network → WARP route** edits both fields;
  `POST /_hrazcode/settings` validates them (400 on bad URL/entry) and restarts
  an active WARP tunnel when either changes. `hrazcode settings` prints both
  rows (proxy credentials redacted) and the environment rows.
- **Wrong-route detection:** when HrazCode's WARP tunnel is active, HrazCode
  also probes `https://www.cloudflare.com/cdn-cgi/trace` directly (bypassing its
  own proxy). If the direct route reports `warp=on` (another Cloudflare One /
  WARP client is capturing the socket), or the direct exit IP equals the tunnel
  exit IP (traffic is exiting through another VPN/proxy), setup, `testEgress`,
  and the watchdog fail closed with step `route` and an actionable error naming
  the conflicting interfaces and proxy variables. The diagnostic log gets a
  `[route] wrong-exit ...` line. A direct probe that cannot reach Cloudflare is
  treated as unverifiable and logged as `[route] direct probe unavailable`. The
  watchdog runs this check at most once every 60 seconds. `hrazcode doctor`
  reports a route failure from the egress probe with the same guidance, and
  `hrazcode egress logs` shows the `[route] wrong-exit ...` line.

## Stream and tool watchdogs

- **First byte / idle stream timeouts:** `streamFirstByteTimeoutMs` (default
  90,000) and `streamIdleTimeoutMs` (default 120,000) are the fallback
  `headerTimeout` / `chunkTimeout` when a model or provider does not set its own
  `headerTimeout` / `chunkTimeout`. Provider-level settings still win; `false`
  still disables the timeout. Environment overrides:
  `HRAZCODE_STREAM_FIRST_BYTE_TIMEOUT_MS` and
  `HRAZCODE_STREAM_IDLE_TIMEOUT_MS`. A timed-out request maps to
  `provider.timeout` instead of leaving the session spinning.
- **Tool wait timeout:** `toolWaitTimeoutMs` (default 600,000; env
  `HRAZCODE_TOOL_WAIT_TIMEOUT_MS`) bounds how long a step waits for local tool
  calls to finish. On expiry the tools are stopped and the step fails with a
  `provider.timeout` error, so the session returns to idle with partial content
  kept.
- **Egress readiness:** model requests still wait for a starting/rotating
  tunnel up to the startup gate and fail closed with `egress.not-ready` when it
  cannot become ready; the background watchdog re-proves active tunnels and
  fails closed on trace or wrong-route failures.

## Direct parity and the shared free pool

Direct is the default and is meant to be indistinguishable from stock OpenCode
on the wire. No HrazCode layer adds probes, retries, or extra `opencode.ai`
requests in Direct:

- **No proxy path.** The shared router returns the direct route without a
  tunnel header or proxy attachment; Direct does not start a tunnel. In the
  desktop app, main restores the prior session proxy configuration it captured
  at startup (`resolveProxy`; `DIRECT` becomes `{ mode: "direct" }`, anything
  else `{ mode: "system" }`) on stop, mode switch, or quit, instead of leaving
  a loopback tunnel proxy installed. When the mode is already Direct, the
  session has no tunnel proxy. The CLI never sets a proxy for Direct.
- **No hidden traffic.** Auto-rotate and its resume path only run for WARP/Tor;
  a Direct refusal passes straight through with its normal error. The explicit
  diagnostics target probe and **Test connection** are user-triggered only.
  Toggling Auto JB does not add a request.
- **Same request shape.** The parity harness drives the real core request path
  (`SessionModelRequest.primary` -> `LLMClient.generate`) for one fixed prompt
  and model on both sides and captures the final wire requests. Stock and
  HrazCode Direct must match in method, path, query, body, system messages, and
  semantic headers, and each side must send exactly one request with zero
  background requests and no non-loopback violations.
- **Documented identity headers.** Only `user-agent` and `x-opencode-client`
  are allowlisted to differ, and the harness verifies both are present and
  non-empty on both sides. In this tree both clients resolve to the same
  official wire identity: `user-agent: opencode/stable/2.3.0/cli` and
  `x-opencode-client: cli`. The product version (display `VERSION`) is mapped to
  the upstream wire protocol version in `packages/core/src/app.ts`; changing
  either client's identity is an intentional, documented divergence, not a
  silent one. Transport-only headers (`host`, `connection`, `content-length`,
  `accept*`, `sec-fetch-*`, transfer/keep-alive/upgrade headers, `origin`,
  `referer`) and per-request trace ids (`b3`, `traceparent`, `tracestate`) are
  excluded from equality but retained in the JSON report for audit.
- **Harness and CI.** `bun script/request-parity.ts` runs both sides against a
  local Bun capture endpoint that returns a valid SSE completion, prints the
  full JSON report, and exits non-zero on any parity or fixture mismatch.
  `--write-fixture` refreshes the checked-in stock snapshot at
  `script/fixtures/request-parity-stock.json`. The harness arms the real
  `HrazcodeAutoAgentsPlugin` with Auto JB content through
  `HrazcodeAbliterated.setContent` / `setEnabled(true)` and leaves the free-model
  opt-in off, asserting the snapshot
  `{ skipped: "free-model", content: "", estimatedTokens }` and that the Auto JB
  payload is absent from the request body. CI runs `bun script/request-parity.ts`
  and `packages/core/test/hrazcode-request-parity.test.ts` in the
  `request-parity` job of `.github/workflows/arch-cli.yml`.

**Shared free pool.** Free anonymous-pool models from `opencode.ai` share one
quota bucket between stock OpenCode and HrazCode Direct. A refusal from that
pool is pool/provider state, not a HrazCode cap or a sign that HrazCode sent an
extra request. HrazCode reports it as `provider.shared-pool-limit` (legacy
`provider.free-limit` remains accepted by the UI and auto-rotate), naming the
provider/model and the pool kind (`shared anonymous pool`, `account pool`, or
`Kilo Free`) plus any reset hint. `hrazcode usage` prints the last recorded
refusal with model/provider, pool type, reset hint, tunnel mode, and message
(`usage/last-refusal.json` under the app data directory, no response body).
HrazCode does not silently retry or fall back to another
provider; the refusal is shown with any reset time, and in Direct the desktop
free-limit message adds "Shared free pool with stock OpenCode"
(`ui.sessionTurn.freeLimit.sharedPool`). Usage-limit rows offer user-clicked
recovery actions only: **Switch model** (opens the model picker), **Retry once**
(resends the refused prompt with the current model), **Reset & rotate** (shown
only in WARP or Tor mode), and **Copy debug report** (copies the redacted
diagnostics report). There is no `fallbackModel`/`askOnPoolLimit` setting and
no automatic retry or model switch. The **HrazCode** provider's **Kilo
Free** model is a separate built-in provider and is only used when selected.

**Auto JB on free models.** Because injected instructions add tokens to every
request on a pool whose quota is shared, Auto JB skips free models by default
(`opencode`/`hrazcode`, explicit model `free` flag, or zero input cost) and
reports the estimated overhead (`Math.ceil(chars / 4)`) in the desktop and TUI
settings. Users can opt in with the **Free models** switch
(`autoJbFreeModels` in `hrazcode-abliterated.json`, or
`HRAZCODE_AUTO_JB_FREE_MODELS=1|true|yes|on` / `0|false|no|off`, which overrides
the stored value when valid). When opted in, per-model profile resolution still
runs first, so a matched model-specific set is used on that free model. When the
key is absent the default is off and backup summaries/restores are unchanged.

## Readiness proofs

A tunnel is only `ready` after it is actually proven to carry traffic from
HrazCode's chosen exit, not merely after a process starts.

- **WARP (MASQUE, default)** (`packages/util/src/hrazcode-masque.ts`):
  1. `usque register --accept-tos --config <dir>/usque-config.json` creates an
     app-scoped identity. Registration uses the same 15-minute rate-limit
     backoff (`registration-backoff.json`), reuses
     `usque-config.last-good.json` when available, and holds the cross-process
     `register.lock` in the WARP state directory so only one `wgcf`/`usque`
     registration runs at a time (55 s wait, stale-lock reclaim).
  2. The supervised `usque l4-http-proxy --config <dir>/usque-config.json
     --bind 127.0.0.1 --port <random> --username <random> --password <random>`
     process exposes a TCP-only HTTP CONNECT listener on loopback. The config
     and credentials are app-scoped and never touch system `warp-cli`.
  3. Readiness waits for `L4 HTTP proxy listening on` in the log and requires
     an authenticated HTTPS request through the proxy to
     `https://www.cloudflare.com/cdn-cgi/trace` reporting `warp=on` and an exit
     `ip=`, retrying transient trace failures for up to 30 seconds (8-second
     attempt timeout, 500 ms retry delay). Failures move the state to `failed`;
     there is no Tor or Direct fallback.
- **WARP (WireGuard)** (`packages/util/src/hrazcode-warp.ts`):
  1. `wgcf register --accept-tos --config <dir>/wgcf-account.toml` creates the
     identity, then `wgcf generate --config ... --profile ... --keepalive 15`
     writes the WireGuard profile. The profile is tuned with `MTU = 1280`,
     `PersistentKeepalive = 15`, and an endpoint from the WARP endpoint pool
     (`HRAZCODE_WARP_ENDPOINTS` overrides the list); legacy `CheckAlive` /
     `CheckAliveInterval` health-ping keys are stripped. A successful profile
     is cached as `wgcf-profile.last-good.conf`; if registration is rate
     limited (HTTP 429), HrazCode records a 15-minute backoff in
     `registration-backoff.json` and reuses the last good profile when one is
     available. The same cross-process `register.lock` serialises this
     registration with MASQUE registration.
  2. `wireproxy.conf` is generated with `WGConfig`, `[http]` and `[Socks5]`
     sections bound to `127.0.0.1:<random>` ports with random 18-byte
     base64url credentials.
  3. `wireproxy -c wireproxy.conf -n` validates the config, then the supervised
     process runs `wireproxy -c wireproxy.conf -i 127.0.0.1:<healthPort>`.
  4. Readiness first waits for wireproxy's log to report
     `Received handshake response` (a missed handshake fails over to the next
     endpoint candidate, up to five per setup). It then checks the loopback
     `/readyz` listener and requires a request through the HTTP proxy to
     `https://www.cloudflare.com/cdn-cgi/trace` to report `warp=on` and an exit
     `ip=`, retrying transient trace failures for up to 30 seconds (8-second
     attempt timeout, 500 ms retry delay). If every endpoint candidate fails,
     setup stops the tunnel and moves the state to `failed`; it never falls back
     to a direct connection.
- **Tor** (`packages/core/src/hrazcode-tor.ts`):
  1. `verifyTorConfig` checks that the Tor binary exists, resolves every
     transport binary required by saved `torBridges`, writes a scratch
     `torrc.verify`, and runs `tor --verify-config` before anything starts.
     Step `"bridges"` means a bridge line or PT binary failed validation;
     step `"config"` carries Tor's output in `logTail`.
  2. An ephemeral `SocksPort 127.0.0.1:<random>` and `ControlPort
     127.0.0.1:<random>` are written to `torrc` with `CookieAuthentication 1`,
     `DataDirectory <dir>/tordata`, `ClientOnly 1`, `AvoidDiskWrites 1`, and
     GeoIP paths when found. When `torBridges` are saved it also writes
     `UseBridges 1`, `ClientTransportPlugin` lines for the resolved PT binaries,
     and one `Bridge` line per entry.
  3. The supervised Tor process must log `Bootstrapped 100%` (up to 180 seconds
     with bridges).
  4. A TLS request through the SOCKS listener to
     `https://check.torproject.org/api/ip` must return `IsTor: true` and an
     `IP`. Failure stops Tor and moves the state to `failed`.
- The phase becomes `ready` after proof and `active` only once a real model
  request receives response headers through the verified tunnel.

Phases are `off`, `starting`, `ready`, `active`, `rotating`, `failed`, and
`stopping`.

## State directories, ports, and credentials

HrazCode's data directory is:

```text
<XDG_DATA_HOME or ~/.local/share>/opencode/hrazcode
```

On the desktop app, the sidecar runs with isolated XDG roots under the app's
user data directory (`<userData>/xdg/data/opencode/hrazcode`). The desktop
service uses owner `desktop`; other servers use `cli-<pid>` unless
`HRAZCODE_EGRESS_OWNER` overrides it.

### WARP (`<data>/egress/<owner>/warp/`)

- `wgcf-account.toml`, `wgcf-profile.conf` — the WARP identity and generated
  WireGuard profile (MTU 1280, keepalive 15s, working endpoint remembered;
  legacy `CheckAlive` keys stripped).
- `wireproxy.conf` — mode `0600`; `WGConfig` plus loopback `[http]` and
  `[Socks5]` listeners with random ports and random credentials.
- `wireproxy.pid` — JSON record with supervisor/child PIDs, kind, command, and
  config path; used for safe stale-PID cleanup (only kills a process whose
  command line matches `wireproxy`/`tor` and this config path).
- `wireproxy.log` - capped child stdout/stderr.
- `usque-config.json` — active app-scoped MASQUE identity (JSON, mode `0600`).
  The live `usque l4-http-proxy` always launches from this stable path, so child
  cleanup never deletes the config a running tunnel depends on.
- `usque-config.last-good.json` — last verified fallback config and trial slot.
  Writes are atomic (temp + rename); setup tries saved, then cached, then a
  fresh registration. A fresh trial is staged in this slot only after the
  previous cached text is held for rollback.
- `usque-config.<tag>.json` — temporary registration output (`fresh`, `backup`)
  only; removed immediately after staging or promotion.
- `usque.pid`, `usque.log` - supervisor/child PID record and capped log for
  the MASQUE proxy.
- `registration-backoff.json` - 15-minute rate-limit backoff timestamp.
- `register.lock` - transient cross-process registration lock (`{pid, at,
  token}`, mode `0600`); stale locks from a dead pid, age over 90 s, or an
  unreadable file older than 90 s are reclaimed.

MASQUE rotation registers a fresh `usque` identity before stopping the live
proxy: a registration failure or cancellation leaves the live tunnel, its PID
record, and both stable configs untouched and never logs `stop current tunnel`.
The trial config is staged in the cached slot with the previous cached text
kept for rollback; if startup, trace proof, or the same-IPv6-`/64`/burned check
fails (or cancellation arrives), the trial child is stopped, the cached slot is
rolled back (restored or removed if it did not exist), saved config is restored
if touched, and verification retries within bounded limits. On success the old
tunnel is stopped and the verified config is promoted to both stable files.
Free-limit tracking is per canonical IPv6 `/64`; burned identities are skipped
until the daily reset (next UTC midnight + 65 minutes). Switching protocols
never falls back silently: choosing WireGuard or MASQUE explicitly restarts
WARP with that protocol.

Rotation in both WARP protocols refuses with step `not-running` when WARP is
not currently live ("WARP is not running. Start WARP before rotating its
identity.") before touching the cap, history, or identity. Cancellation returns
a `cancelled` result/outcome, and `stop Egress` preempts an already queued or
in-flight setup/rotation instead of waiting behind it.

For WireGuard, rotation registers a fresh `wgcf` identity and profile first so
a registration 429/outage keeps the live tunnel; it then stops the current
tunnel, swaps in the new identity with new random ports and credentials, and
proves the new tunnel with the WireGuard handshake log and the `warp=on` trace.
A failed endpoint config test moves on to the next candidate endpoint instead
of aborting the whole setup, and temporary fresh identities are removed on
failure or cancellation. Rotations report `rotated`, `same_ip`, `unverified`,
or `failed` with `ip_before`/`ip_after`. If the new exit IP equals the old one,
the result is honestly reported as `same_ip`, not success, and the previous
profile is restored/kept rather than claiming rotation.

### Tor (`<data>/egress/<owner>/tor/`)

- `torrc` — mode `0600`, ephemeral loopback SOCKS and control ports, cookie
  authentication, `ClientOnly 1`, `AvoidDiskWrites 1`.
- `tordata/` — Tor data directory, including `control_auth_cookie`.
- `tor.pid`, `tor.log` — PID record and capped log.

Rotation authenticates to the control port with the cookie, sends
`SIGNAL NEWNYM`, waits, and proves the new exit through
`check.torproject.org` (`IsTor: true`), retrying up to twice if the exit IP is
unchanged. Outcomes use the same `rotated` / `same_ip` / `unverified` /
`failed` vocabulary.

### Rotation cap and auto-rotate

- Rotation reservations are persisted at
  `<data>/egress/rotations.json` with a `rotations.json.lock` file, so the cap
  survives restarts and multiple server instances. The default is **30
  rotations per rolling hour**, shared across manual and automatic rotations.
  The cap can be lowered or raised with `autoRotateMaxPerHour` in
  `hrazcode-settings.json` or `HRAZCODE_AUTO_ROTATE_MAX_PER_HOUR`.
- **Auto reset** (`autoReset: true` by default; disable with
  `HRAZCODE_AUTO_RESET=0`, the settings API/UI boolean, or
  `hrazcode-settings.json`) is the default recovery path for the
  `opencode.ai` free pool. It triggers only on `opencode.ai` /
  `*.opencode.ai` responses with HTTP 429 or 403 whose body matches
  `FreeUsageLimitError`; probe sessions and other quota errors such as
  `BudgetLimit` are ignored. One wave:
  1. zeroes the local usage counters on `session_v2` and deletes the usage
     event rows those counters rebuild from (`session.step.ended@1|2`,
     `session.step.failed@1|2`, `session.usage.recorded@1`), clears the
     in-memory auto-rotate cooldown/probe state, and clears the burned-IP list;
  2. rotates egress only when `autoRotate` is enabled, a WARP or Tor tunnel is
     live and proven, and the routing gate says the triggering URL uses that
     mode. If Direct is selected, the snapshot and mode disagree, the tunnel is
     not ready, or rotation is unavailable, the wave completes the
     counters-only reset and stops without prompting `"continue"`. Otherwise it
     burns the current exit IP and runs a bounded disconnect/connect loop (at
     most 5 attempts, 1 second apart): each attempt registers a fresh WARP
     identity or Tor circuit, stops the current tunnel, starts the new one, and
     probes the new exit IP with a fresh archived chat. A probe answer of `ok`
     marks the wave recovered and stops the loop; `limit` burns that IP, drops
     the used probe chat, and rotates again; `same_ip` counts as still limited;
     `unknown` after a fresh exit stops the loop as recoverable without a
     confirmed limit; `failed`, `retry`, `stopped`, a rotation failure
     (including `rate-limit`/hourly cap and registration backoff), or exceeding
     the attempt limit stops the loop without recovering;
  3. prompts `"continue"` only into the sessions that actually hit the limit
     (skipping probe sessions, missing sessions, and duplicates) after waiting
     up to 5 seconds for those triggering sessions to settle, and only when
     step 2 recovered on a fresh exit (`ok`, or `unknown` after a successful
     rotation). A child session that hit the limit is prompted itself; its
     parent root and other unrelated active sessions are never prompted in its
     place. Failed, rate-limited, skipped, or still-limited rotations never
     prompt, so the wave cannot retry into the same uncompensated limit and
     feed itself new waves; the chat keeps the original limit error and a later
     request can try again.
  4. appends the completed wave to `<data>/auto-reset/history.json` (up to 100
     entries): trigger sessions, rotation mode, egress outcome, probe result,
     rounds, the prompt decision and reason, prompted participants, and any
     prompts that failed. The Network settings page, `hrazcode egress
     auto-reset`, and redacted debug reports read this history.
  Wave guards: one in-flight wave at a time, wave cooldown 5 seconds, at most
  120 waves per 10-minute rolling window, and at most 32 participants per
  wave. There is no per-session time cooldown: each queued limit carries its
  arrival time, a trigger is skipped only when it arrived at or before that
  session's last `"continue"` prompt (the same failed request), and a limit
  arriving after the prompt schedules another wave with another `"continue"`
  only when that wave also recovers on a fresh exit. Because the hook returns
  immediately, the failed request can settle before `"continue"` is sent.
  While `autoReset` is active the `retry` hook abandons legacy waiters and
  never mutates the provider retry decision; `autoReset: false` restores the
  legacy probe/waiter flow below.
- Auto-rotate (`autoRotate: true`; disable with `HRAZCODE_AUTO_ROTATE=0` or in
  settings) is the legacy path when auto reset is off, and remains the
  rotation permission switch inside auto reset. On a legacy trigger — when
  `opencode.ai` returns 429 or 403 with a known quota body (`FreeUsageLimit`,
  `BudgetLimit`, `GoUsageLimit`, `usage limit`, `limit reached`) and the
  selected mode is WARP or Tor — HrazCode burns the current exit IP, rotates in
  the background, and records the outcome. Hitting the hourly cap lets the
  refusal pass through and records a rate-limited rotation entry.
- **Resume after rotation** (`resumeAfterRotation: true` by default;
  `HRAZCODE_RESUME_AFTER_ROTATION`) is the legacy retry: it retries the refused
  model request once after a successful rotation that produced a new IP. It
  never retries when the rotation failed, returned `same_ip`, was rate limited,
  or when Direct is selected. Disable it to keep the pre-rotation behavior
  where the refused request shows its error and the next request uses the new
  exit. It is inactive while `autoReset` is on (the `"continue"` prompt drives
  recovery instead).
- **Rotate request identity** (`egressIdentity: false` by default;
  `HRAZCODE_EGRESS_IDENTITY`) rewrites session headers and cache keys into
  shape-valid identifiers derived from the current exit-IP epoch, so a rotated
  exit looks like a fresh client to the gateway. This is experimental and must
  be verified against the live gateway before relying on it; it stays off
  unless explicitly enabled.
- Direct mode has no tunnel to rotate, but its rotation controls stay visible
  with a note explaining that. A rotation request in Direct fails with `mode`
  ("Direct mode has no tunnel to rotate.").
- TUI **Reset usage limits** and auto reset share the local usage reset helper
  (`packages/core/src/hrazcode-usage-reset.ts`): zero session usage counters,
  delete usage event rows, and clear the auto-rotate in-memory state. The TUI
  route clears burned addresses and rotates the selected WARP or Tor egress via
  `POST /_hrazcode/reset-limits?mode=rotate` (manual rotation, hourly cap
  applies); sessions and drafts are kept. A bare
  `POST /_hrazcode/reset-limits` stays counters-only, and Direct mode resets
  usage without showing a rotation warning. Auto reset additionally burns the
  current exit only when it is about to rotate, and never fails the counters
  reset when rotation fails; a failed, rate-limited, or skipped rotation is
  reported and logged without sending `"continue"`.

### History, burned IPs, watchdog, and TLS fallback

- `<data>/egress/history.json` (atomic, mode `0600`) stores up to 100 rotation
  records, 200 burned IPs, and 200 per-IP usage entries. Burned IPv6 `/64`
  identities are skipped until the next UTC midnight + 65 minutes; burned IPv4
  addresses expire after 24 hours. A `same_ip` rotation or a quota refusal
  burns the current exit identity.
- The in-memory snapshot keeps the last 50 rotations and 50 per-request log
  entries, plus per-IP request/token usage. Request log entries include host,
  route, reason, status, duration, provider/model IDs, and exit IP, never
  credentials or prompt content.
- A 15-second watchdog re-proves a ready/active WARP or Tor tunnel. It captures
  the tunnel identity (mode, request sequence, active protocol, proxy URL, and
  SOCKS port) when scheduling a probe; results for a tunnel that has since
  changed are ignored, and failure counter resets when the identity or URL
  changes. A single transient probe failure is logged and tolerated; after
  three consecutive failed probes it re-checks the tunnel identity, stops that
  tunnel, marks the state `failed` with step `watchdog`, and records the
  original `WARP health check failed: ...` / `Tor health check failed: ...`
  error. Requests stay fail-closed until setup or a mode switch, and a
  successful probe resets the failure streak and refreshes the exit IP if it
  changed.
- Tunnel sidecar commands run through a shared cancellable child runner
  (`packages/util/src/hrazcode-egress-run.ts`) that strips proxy environment
  variables, bounds runtime, and kills the child promptly on cancellation.
  Supervisor PID records are written atomically (temp + rename), unreadable
  records are removed, a `childPid <= 0` record is treated as stopped, and
  stale-record cleanup never unlinks a newer replacement record. `stop Egress`
  preempts an in-flight setup or rotation instead of queueing behind it, and
  cancelled setup/rotation paths stop their partial child processes unless a
  superseding operation owns cleanup.
- Readiness checklist, route preview, and target probes are available in
  **Settings → Network** and through the server routes below. A route preview
  applies the same routing table and transport choice without sending a
  request; a target probe sends a GET through the selected route with a 15s
  timeout.
- Classical TLS fallback: on Bun, `https:` requests that stall or fail with
  connection resets/timeouts are retried once per origin with classical ECDH
  curves (`X25519:P-256:P-384`) while preserving proxy/TLS options, and the
  fallback is remembered per origin. It never disables certificate verification
  and never applies to certified/pinned fetches.

## Dependency resolution and auto-install

Pinned versions live in `packages/util/src/hrazcode-egress-manifest.ts`:

| Dependency | Version | Source | Notes |
| --- | --- | --- | --- |
| `usque` | 5.0.0 | `Diniboy1123/usque` release `v5.0.0` | WARP MASQUE (default) HTTP/3 sidecar; Windows x64, Linux x64/arm64, macOS x64/arm64; no Windows arm64 build (switch to WireGuard, Tor, or Direct) |
| `wireproxy` | 1.1.3 | `windtf/wireproxy` release `v1.1.3` | WARP WireGuard HTTP/SOCKS proxy; Windows x64, Linux x64/arm64, macOS x64/arm64; no Windows arm64 build (use MASQUE, Tor, or Direct) |
| `wgcf` | 2.3.1 | `ViRb3/wgcf` release `v2.3.1` | WARP WireGuard registration; Windows x64/arm64, Linux x64/arm64, macOS x64/arm64 |
| `tor` | 16.0.1 | Tor Expert Bundle archive | Windows x86_64, Linux x86_64/aarch64, macOS x86_64/aarch64 |
| `curl-impersonate` | 2.3.2 | `lexiforest/curl-impersonate` release `v2.3.2` | TLS-fingerprint transport for `opencode.ai`; `HRAZCODE_CURL_IMPERSONATE` overrides or disables (`""`, `0`, `none`) |

Resolution order for every dependency is:

1. Environment override: `HRAZCODE_USQUE_BIN`, `HRAZCODE_WIREPROXY_BIN`,
   `HRAZCODE_WGCF_BIN`, `HRAZCODE_TOR_BIN`, and
   `HRAZCODE_CURL_IMPERSONATE`. A non-empty override
   that does not point at an existing file fails closed (no fallback to
   bundled, managed, or PATH copies). `HRAZCODE_CURL_IMPERSONATE` also accepts
   `""`, `0`, or `none` to disable impersonation without fallback.
2. Bundled `deps/` folder next to the executable or under the app's
   resources directory (installer/desktop layout: `deps/tor`,
   `deps/impersonate`, and `deps/warp` with `usque`, `wireproxy`, `wgcf`, and
   their license files; `deps/wireproxy` and `deps/wgcf` are also accepted). The
   Windows installer, desktop packages for supported targets, and standalone
   CLI build outputs bundle these from `installer/deps`; stage them with
   `script/fetch-installer-deps.ts --target=<target>`. On Windows arm64, where
   neither `usque` nor `wireproxy` has a release, saving `masque` resolves to
   WireGuard automatically when a WireGuard build is available; otherwise
   HrazCode suggests Tor or Direct.
3. Managed user data: `<data>/deps/<id>/<version>/<binary>` with a
   `manifest.json` recording `id`, `version`, `sha256`, and the extracted
   `binarySha256`. A mismatched marker or tampered binary is ignored and
   re-downloaded. The managed Tor install keeps `tor[.exe]` together with
   `lyrebird[.exe]`, `conjure-client[.exe]`, and `pt_config.json` in the same
   version directory.
4. `PATH`.

Pluggable transport binaries are resolved per bridge transport (see Tor
bridges above): `HRAZCODE_OBFS4PROXY_BIN`, `HRAZCODE_SNOWFLAKE_CLIENT_BIN`,
`HRAZCODE_MEEK_CLIENT_BIN`, `HRAZCODE_WEBTUNNEL_CLIENT_BIN`, or
`HRAZCODE_CONJURE_CLIENT_BIN` (or `HRAZCODE_LYREBIRD_BIN` for the generic
`lyrebird` resolver); then next to `tor` and
in its `pluggable_transports/` folder; then `deps/tor` and
`deps/tor/pluggable_transports`; then managed `deps/lyrebird/<version>` /
`deps/conjure-client/<version>`; then `PATH`. Managed Tor installs still carry
the PT binaries beside `tor`; the standalone managed PT entries let a missing
transport be downloaded on its own from the pinned Tor Expert Bundle URL/SHA.

When a missing dependency has a pinned asset, HrazCode downloads it over HTTPS,
verifies its SHA-256, extracts tar.gz and zip archives safely in-process
(rejecting absolute paths, traversal, links, devices, and duplicate entries),
and installs it atomically under the managed user data directory with no admin
rights. Installs hold a per-dependency `.install.lock` so concurrent app/CLI
installs do not race, and missing downloads retry twice with exponential backoff
across up to three mirror bases from `HRAZCODE_DEPS_MIRROR_URLS` (comma- or
newline-separated; each base is either a `{url}` template or a URL prefix).
If the download or checksum fails, the error includes the attempted URLs, asset
URL, expected SHA-256, managed destination, and the matching environment
override for manual installation. Windows arm64 has no `usque` release; the
`masque` setting resolves to WireGuard there, and if WireGuard also lacks a
build the error says MASQUE is unavailable and suggests Tor or Direct.
Protocol-specific dependencies are installed on demand: `usque` for MASQUE,
`wireproxy` + `wgcf` for WireGuard, and `tor` for Tor.

## CLI, server API, and desktop IPC

```text
hrazcode egress status [--json]   # selected mode, live state, exit IP, dependencies
hrazcode egress mode <direct|warp|tor> [--protocol masque|wireguard]
hrazcode egress setup             # install missing deps; start the selected tunnel
hrazcode egress test              # probe the selected tunnel and report exit IP
hrazcode egress rotate            # rotate exit identity (cap applies)
hrazcode egress stop              # stop tunnel; mode stays saved and fails closed
hrazcode egress bridges list     # list saved Tor bridge lines
hrazcode egress bridges add <bridge...>   # add one or more Tor bridge lines
hrazcode egress bridges remove <index|all> # remove a bridge by 1-based index, or all
hrazcode egress bridges import <file>     # replace saved bridges with lines from a file
hrazcode egress bridges test     # validate bridge lines, PT binaries, and the generated torrc
hrazcode egress auto-reset [--limit N] [--json] [--clear]  # recent auto-reset activity, or clear it
hrazcode egress logs [--tail N] [--json] [--copy]  # persistent network diagnostics log
hrazcode egress report [--out <file>] [--include-bridges] [--copy]  # redacted debug report
hrazcode backup export [file]     # encrypted backup of settings, Auto JB sets, and local drop-ins
hrazcode backup restore <file>    # restore an encrypted backup and re-apply the saved egress mode
hrazcode doctor [--json] [--report] [--copy]  # server, data dir, database, deps, bridges, endpoints, log, tunnel, probe
```

`hrazcode doctor --report` prints the doctor checks followed by the same
redacted debug report as `hrazcode egress report`; `--json` returns the checks
and the report together, and `--copy` copies the report to the clipboard. The
plain doctor output includes Tor bridge transport readiness, custom WARP
endpoints or the default Anycast pool count, WARP upstream proxy state, and
the most recent diagnostics log line with an error. In the TUI, **HrazCode
settings → Diagnostics** offers **Network log** (scrollable, copy with `c`) and
**Copy debug report**; the desktop Network page has the same log viewer and
copy action.

`hrazcode egress mode` writes `hrazcode-settings.json` when no server is
running, or posts the change to a running server (which applies it
immediately). `--protocol` applies to `warp` mode, persists `warpProtocol`
(default `masque`; `wireguard` remains selectable for rollback), and restarts
an active WARP tunnel with the newly selected protocol. `setup`, `test`,
`rotate`, `stop`, and `bridges test` prefer a reachable server (posting to
`/_hrazcode/egress/bridges/test`); without one, `bridges list|add|remove|import`
read/write local settings and `bridges test` checks the local Tor and PT
binaries directly. `stop` keeps the selected mode
saved; requests fail closed until you start the tunnel again or switch to
Direct.

Server endpoints (same authentication as the rest of `/_hrazcode/*`; the
client descriptor additionally requires a loopback request):

- `GET /_hrazcode/egress` - public state (no credentials or proxy URLs)
- `GET /_hrazcode/egress/client` - loopback-only credential-bearing descriptor
- `GET /_hrazcode/egress/readiness` - readiness checklist (`{ok, ready, mode, items}`)
- `POST /_hrazcode/egress/preview` - `{url}` route preview (400 for invalid or unsupported URLs)
- `POST /_hrazcode/egress/probe` - `{url}` target probe through the selected route
- `GET /_hrazcode/egress/history` - persisted rotations, burned IPs, and per-IP usage
- `GET /_hrazcode/egress/auto-reset` - persisted auto-reset activity (newest first; optional `?limit=N`, capped at 100)
- `POST /_hrazcode/egress/auto-reset/clear` - clear the auto-reset activity history
- `GET /_hrazcode/egress/log` - recent per-request log entries
- `POST /_hrazcode/egress/burned/clear` - clear the burned-IP list
- `GET /_hrazcode/egress/diagnostics` - redacted debug report; includes `autoResets` with the recent auto-reset activity
- `POST /_hrazcode/egress/setup` - install missing deps and start the mode
- `POST /_hrazcode/egress/test` - probe the tunnel; optional `{url}` probes a target
- `POST /_hrazcode/egress/rotate` - rotate; returns `ok`, `state`, `outcome`
- `POST /_hrazcode/egress/stop` - stop the tunnel, keep the mode
- `POST /_hrazcode/egress/bridges/test` - optional `{bridges: string[]}` override (defaults to saved `torBridges`); validates lines (400 on invalid), resolves PT binaries, runs `tor --verify-config`; response includes `ok`, `binary`, `torrcPath`, `bridges`, `transports` (transport to PT binary map), `torTransports` (per-transport `{found, path?}`), or `step`/`error`/`logTail`

`GET /_hrazcode/settings` includes `torBridges` in `settings` and a
`torTransports` map with the current PT binary resolution status per transport.
`POST /_hrazcode/settings` accepts `torBridges` (array of strings, normalized,
400 on invalid) alongside the egress fields.

The desktop main process publishes proxy lifecycle state to the renderer over
the typed IPC channels `hrazcode:egress-proxy` /
`hrazcode:egress-proxy-status` and accepts retry via
`hrazcode:egress-proxy-retry`. Proxy credentials are never sent to the
renderer.

Settings are read from `hrazcode-settings.json` in the HrazCode data directory
with environment overrides: `HRAZCODE_EGRESS`, legacy `HRAZCODE_FORCE_TOR`
(`true` → Tor, `false` → WARP), `HRAZCODE_WARP_PROTOCOL` (`masque` by
default, or `wireguard`), `HRAZCODE_AUTO_ROTATE`,
`HRAZCODE_AUTO_ROTATE_MAX_PER_HOUR`, `HRAZCODE_RESUME_AFTER_ROTATION`,
`HRAZCODE_EGRESS_IDENTITY`, `HRAZCODE_TOR_BRIDGES`,
`HRAZCODE_TOR_BRIDGES_FILE`, `HRAZCODE_WARP_UPSTREAM_PROXY`, and
`HRAZCODE_WARP_ENDPOINTS`. The UI uses the exact copy:

- Direct: “No tunnel. Uses your normal connection.”
- WARP: “All HrazCode requests use WARP. Other apps are not affected. Stops
  when HrazCode closes.”
- Tor: "Only opencode.ai requests use Tor. Other HrazCode traffic is direct."

The **WARP protocol** selector defaults to MASQUE and keeps WireGuard available
for rollback. If MASQUE exit IPs start getting limited, the UI and service
errors tell you to try switching the WARP protocol to WireGuard. The switch is
explicit; HrazCode never silently falls back between protocols or to Tor.

Encrypted backups (`hrazcode backup export|restore` or **Settings → Backup**)
include HrazCode settings, Auto JB sets, and local drop-in files. They never
include tunnel identities, proxy credentials, egress history, burned IPs, or
logs.

## Troubleshooting

### Why an older install still showed my ISP IP

Older builds only asked the system `warp-cli` daemon whether WARP was
connected; they never created a proxy for HrazCode's own requests. Requests
that were not `opencode.ai` under Tor went out on the normal socket, so a
system WARP client in proxy/DNS-only mode — or any stopped client — left
HrazCode on your ISP IP. Current builds own a userspace tunnel and route
HrazCode traffic through it explicitly. The desktop session proxy applies to
Electron's own requests (including the updater), while the sidecar router
applies to model/provider requests. Other apps and shell commands are never
routed by HrazCode.

### Checking what happened

- Enable per-request route diagnostics with `HRAZCODE_DIAG=1`, then reproduce
  the request and read the log at
  `<XDG_DATA_HOME or ~/.local/share>/opencode/log/hrazcode-diag.log`
  (desktop: `<userData>/xdg/data/opencode/log/hrazcode-diag.log`).
- Route lines look like:

  ```text
  [egress] host=api.example.com route=warp reason=selected proxy=127.0.0.1:52344
  [egress] host=localhost route=direct reason=loopback
  [egress] host=api.kilo.ai route=direct reason=not-tor-host
  [egress] host=opencode.ai route=tor reason=tor-host proxy=127.0.0.1:48901
  ```

  `reason=not-ready` followed by an `EgressNotReadyError` means the selected
  tunnel was not proven ready and the request failed closed. `proxy=` is always
  a credential-stripped `host:port`. The log never contains proxy usernames,
  passwords, or prompt content.
- State changes and setup/rotation lines are always written (without needing
  `HRAZCODE_DIAG`): `[egress] state ...`, `[egress] apply mode=...`,
  `[egress] rotate start ...`, `[egress] startup failed ...`, `[warp] ...`,
  `[masque] ...`, `[trace] start|attempt|ok|failed|cancelled ...`, `[tor] ...`,
  and `[deps] installing ...`.
- HTTP 413 responses always write a redacted line (`[provider] http=413
  host=... path=... request_id=... content_length=... body_bytes=...
  model=... classification=... server=... cf_ray=...`) to the same log; it
  bypasses `HRAZCODE_DIAG`. Request bodies and prompts are never logged.
- `hrazcode egress status` shows the live phase, exit IP, last rotation, last
  routed request, installing dependency, and last error. `hrazcode egress test`
  re-proves the active tunnel. `hrazcode doctor` checks the server, data
  directory, database, dependencies, user proxy environment, saved mode,
  Tor bridge transports and PT binaries, custom WARP endpoints, the WARP
  upstream proxy, the latest diagnostics log errors, stale/live tunnel PIDs,
  live tunnel state, and (when ready) runs a probe. Use
  `hrazcode doctor --report [--copy]` or **Settings → Network → Diagnostics**
  to attach the redacted report to a bug report.
- **Real-binary smoke** - `HRAZCODE_EGRESS_SMOKE=1 bun script/egress-smoke.ts`
  resolves the helpers for the selected mode, runs each binary once, and prints
  a JSON summary. Add `HRAZCODE_EGRESS_SMOKE_CLI=1` for doctor/status checks,
  `HRAZCODE_EGRESS_SMOKE_LIVE=1` for a tunnel test, and
  `HRAZCODE_EGRESS_SMOKE_ROTATE=1` to rotate (which changes the exit identity).
  Without `HRAZCODE_EGRESS_SMOKE=1` the script skips and exits 0.

### Manual QA matrix

Run this before a release on each platform. Automated coverage exists for the
unit, CLI subprocess, TUI helper, and titlebar indicator layers; the live
helper/tunnel rows are manual.

| Target / scenario | Check |
| --- | --- |
| Windows x64, Linux x64, macOS arm64 | `doctor --json`, `egress status`, setup + `egress test` in WARP MASQUE, WARP WireGuard, Tor, and Direct |
| Windows arm64 / Linux arm64 | MASQUE unavailable path suggests WireGuard; WireGuard helpers resolve; Tor/Direct still work |
| Arch packaged build | bundled/managed helpers resolve without env overrides; PT binaries found beside `tor` |
| With and without proxy env | WARP sidecars ignore inherited proxy env; `warpUpstreamProxy` applies only to registration helpers; `NO_PROXY` hosts stay direct |
| Offline / blocked registration | clear dependency/offline error with URL/SHA/path, no infinite retry loop, last-good config preserved |
| Rate-limited registration | 15-minute backoff reported, last-good config reused, lock prevents concurrent registrations |
| ISP-block simulation (block CF API / Tor) | custom WARP endpoints and upstream proxy work; Tor bridges validate with `egress bridges test` and bootstrap |
| Rotate reliability | user-clicked rotate proves a new exit, restores on failure, does not change protocol automatically, respects hourly cap |
| Diagnostics | `egress logs`, `egress report`, `doctor --report`, TUI **Network log** / **Copy debug report**, and titlebar tooltip show phase/step/exit/error; report redacts tokens, proxy credentials, and bridges by default |

### Common fixes

- **MASQUE exit IPs start getting limited** - free-limit tracking is per
  canonical IPv6 `/64`, and MASQUE registration can land on an identity that
  is already burned. Open **Settings → Network**, switch **WARP protocol** to
  **WireGuard**, or run `hrazcode egress mode warp --protocol wireguard`.
  HrazCode never falls back to Tor automatically; an explicit switch to Tor or
  Direct remains available.
- **"WARP/Tor is not ready"** - open **Settings → Network** or run
  `hrazcode egress setup`; inspect `hrazcode egress status` for the failing
  step (`dependency`, `register`, `generate`, `config-test`, `start`, `ready`,
  `trace`, `bootstrap`, `proof`). Use `hrazcode egress test` after the server
  is up, or switch to Direct.
- **`WARP is not ready: trace: trace probe timed out`** — the tunnel process
  started but could not complete Cloudflare's readiness trace within the
  retry window. Retry setup or **Test connection**; inspect the `[trace]` and
  `[masque]`/`[warp]` lines in the diagnostics log for the attempt count and
  elapsed time. If it keeps timing out, switch the WARP protocol to WireGuard
  (or to Tor/Direct) in **Settings → Network**, or copy the diagnostics report
  for debugging. A failed egress gate now fails closed once instead of burning
  session retries with `Attempt N`.
- **Downloads fail** - the exact URL, SHA-256, managed path, and env override
  are in the error and `[deps]`/`[warp]` log lines. Download the file manually,
  place the binary under `<data>/deps/<id>/<version>/`, or set
  `HRAZCODE_USQUE_BIN` / `HRAZCODE_WIREPROXY_BIN` / `HRAZCODE_WGCF_BIN` /
  `HRAZCODE_TOR_BIN`.
- **`same_ip` after rotation** — Cloudflare WARP can assign the same exit IP
  to a new registration, and Tor can pick the same circuit; HrazCode reports
  `same_ip` instead of pretending the IP changed, burns the old IP for the
  history view, and records the attempt. Try again later (subject to the hourly
  cap), or use Tor/Direct.
- **WARP registration is rate limited (HTTP 429)** - HrazCode backs off for 15
  minutes (`registration-backoff.json`) and reuses the cached
  `usque-config.last-good.json` (MASQUE) or `wgcf-profile.last-good.conf`
  (WireGuard) when available; if no cached profile exists, setup reports the
  retry delay. For WireGuard, set `HRAZCODE_WARP_ENDPOINTS` to a comma list of
  `host:port` endpoints to rotate through a different pool. If MASQUE
  registration is being rate limited, try switching the WARP protocol to
  WireGuard.
- **`usque register failed` with `http: server gave HTTP response to HTTPS
  client`** - the HTTPS request to `api.cloudflareclient.com` received a plain
  HTTP response instead of TLS. Tunnel sidecars ignore inherited proxy
  variables, so a VPN, antivirus HTTPS scan, captive portal, or system-level
  proxy is intercepting the connection. Disable HTTPS scanning/interception or
  complete the captive-portal login, then retry or use Direct. This is not a
  Cloudflare rate limit and does not start the 15-minute registration backoff.
- **Tunnel failed with step `watchdog`** — the 15-second health check could no
  longer prove the tunnel. Requests fail closed; open **Settings → Network**,
  run setup/test, or switch to Direct.
- **Tunnel failed with step `route` (`wrong-exit`)** — HrazCode's WARP tunnel is
  up, but the normal route is owned by something else: another Cloudflare One /
  WARP client (`kind=warp-app`, direct trace reports `warp=on`) or another
  VPN/proxy exercising the same exit IP (`kind=same-exit`). The error names the
  active tunnel interfaces and proxy environment variables it found. Disconnect
  Cloudflare One / WARP (or turn off its WARP mode), stop the other VPN/proxy,
  clear the listed proxy variables, then retry setup or **Test connection**;
  the diagnostic log has a `[route] wrong-exit ...` line. This replaces the
  old behavior where requests silently hit the free usage limit on the wrong
  shared exit.
- **`WARP is not ready: ... wrong route`** — same as above; check the
  `[route]` lines in the diag log. A `[route] direct probe unavailable` line
  only means the direct probe could not verify the route (no verdict).
- **Hourly cap reached** — the error includes the used/limit counts and the
  retry-after minutes. The cap is persisted in
  `<data>/egress/rotations.json` and shared across restarts.
- **Stale tunnel processes** - `hrazcode doctor` reports live/stale PIDs. The
  next server start removes stale HrazCode-owned tunnel PIDs only after
  verifying the child command line matches the HrazCode config path; it never
  kills unrelated `usque`, `wireproxy`, or `tor` processes.
- **Tor fails with step `bridges` or `config`** - run
  `hrazcode egress bridges test` (or **Test with bridges** in **Settings >
  Network**). Step `bridges` means a bridge line is malformed (400
  `invalid torBridges`) or a pluggable-transport binary could not be found for
  a transport in use; check that `lyrebird`/`lyrebird.exe` (or
  `conjure-client`) sits next to `tor` or in its `pluggable_transports/`
  folder, or set the matching `HRAZCODE_*_BIN` override. Step `config` means
  `tor --verify-config` rejected the generated `torrc`; the response `logTail`
  contains Tor's message. If Tor bootstrap itself stalls with bridges, try a
  different bridge line, verify system time, and remember bootstrap can take up
  to 180 seconds with bridges.
- **Bridges are ignored in Direct/WARP** - by design. `torBridges` only
  configure how Tor reaches the Tor network and apply only to Tor mode; they
  never change which hosts go through the tunnel.
- **`NO_PROXY` hosts stay direct by design** - entries in `NO_PROXY` (for
  example a corporate host) always bypass WARP and Tor. Loopback, LAN, and
  private addresses also stay direct so local servers and tools keep working.
