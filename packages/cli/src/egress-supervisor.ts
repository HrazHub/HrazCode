// Lightweight entry for the hidden `--egress-supervisor=` mode used when HrazCode
// runs from source under Bun. The full CLI entry imports Effect, commands, and
// the TUI before reaching the supervisor branch, which can take longer than the
// tunnel readiness timeout. Keep this entry dependency-free apart from the
// supervisor module so the watchdog starts immediately.
import { runSupervisor, supervisorSpecFromArgv } from "@opencode/util/hrazcode-egress-supervisor"

const spec = supervisorSpecFromArgv(process.argv)
process.exit(spec ? await runSupervisor(spec) : 1)
