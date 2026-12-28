import { matchesNoProxy } from "./src/hrazcode-egress-router.js"
const net = require("node:net")
let connects = 0
const tcp = net.createServer((socket) => {
  let data = ""
  socket.on("data", (chunk) => {
    data += chunk.toString()
    if (data.includes("\r\n\r\n")) { connects++; socket.end("HTTP/1.1 200 Connection Established\r\n\r\n") }
  })
  socket.on("error", () => {})
})
await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", () => r()))
const port = (tcp.address() as any).port
const proxyUrl = `http://127.0.0.1:${port}`
const keys = ["NO_PROXY","no_proxy","HTTP_PROXY","http_proxy","HTTPS_PROXY","https_proxy","ALL_PROXY","all_proxy"]
const cases: Array<[string, string, string]> = [
  ["https://no-such-host.invalid/x", "no-such-host.invalid", "exact"],
  ["https://no-such-host.invalid/x", ".invalid", "dot suffix"],
  ["https://no-such-host.invalid/x", "invalid", "plain suffix"],
  ["https://no-such-host.invalid/x", "*.invalid", "wildcard dot"],
  ["https://no-such-host.invalid/x", "*", "star"],
  ["https://no-such-host.invalid/x", "no-such-host.invalid:443", "port443"],
  ["https://no-such-host.invalid/x", "no-such-host.invalid:80", "port80"],
  ["https://no-such-host.invalid/x", "http://no-such-host.invalid", "scheme"],
  ["https://no-such-host.invalid/x", "https://no-such-host.invalid", "https scheme"],
  ["http://no-such-host.invalid/x", "http://no-such-host.invalid", "http scheme http"],
  ["http://no-such-host.invalid/x", "no-such-host.invalid:80", "http port80"],
  ["https://no-such-host.invalid/x", " other.com , no-such-host.invalid ", "spaces"],
  ["https://no-such-host.invalid/x", "NO-SUCH-HOST.INVALID", "upper"],
  ["https://no-such-host.invalid/x", "no-such-host.invalid.", "trailing dot entry"],
  ["https://no-such-host.invalid/x", "*.no-such-host.invalid", "wildcard exact"],
  ["https://19.2.3.4/x", "19.2.3.0/24", "cidr24"],
  ["https://19.2.3.4/x", "19.2.3.0/33", "bad cidr"],
  ["https://19.2.3.4/x", "19.2.3.4", "ip exact"],
  ["https://19.2.3.4/x", "19.2.3.5", "ip other"],
  ["https://19.2.3.4/x", "0.0.0.0/0", "cidr0"],
  ["https://19.2.3.4/x", "19.2.3.4:443", "ip port443"],
]
for (const [url, entry, label] of cases) {
  for (const k of keys) delete (process.env as any)[k]
  process.env.NO_PROXY = entry; process.env.no_proxy = entry
  connects = 0
  let bunBypass = false
  try {
    await fetch(url, { proxy: proxyUrl, signal: AbortSignal.timeout(2500) } as any)
  } catch (e) {
    const msg = (e as Error).message
    if (connects === 0) bunBypass = true
    // console.log(label, msg)
  }
  const host = new URL(url).hostname
  const portStr = new URL(url).port || (new URL(url).protocol === "https:" ? "443" : "80")
  const ours = matchesNoProxy(host, portStr, entry)
  const dangerous = bunBypass && !ours
  console.log(`${dangerous ? "DANGER" : "     "} ${label.padEnd(20)} entry=${JSON.stringify(entry).padEnd(32)} bunBypass=${bunBypass} ours=${ours}`)
}
tcp.close()
