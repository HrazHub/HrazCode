// Runtime auto-install for HrazCode's app-scoped egress dependencies.
// Downloads pinned GitHub/Tor archive assets over HTTPS, verifies SHA256,
// extracts tar.gz safely without external tools, and installs atomically under
// <data>/opencode/hrazcode/deps/<id>/<version>/ without admin rights.

import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { gunzipSync, inflateRawSync } from "node:zlib"
import { dependencyEnv, resolveAsset, type EgressAsset, type PinnedAssetID, missingAssetMessage } from "./hrazcode-egress-manifest.js"
import { hrazcodeDataDir, rawFetch, writeDiag } from "./hrazcode-egress-state.js"

export type InstallResult =
  | {
      readonly ok: true
      readonly path: string
      readonly asset: EgressAsset
      readonly installed: boolean
      readonly attemptedUrls: readonly string[]
    }
  | {
      readonly ok: false
      readonly error: string
      readonly asset?: EgressAsset
      readonly attemptedUrls: readonly string[]
    }

export type InstallOptions = {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly root?: string
  /** Attempts per candidate URL round (default 2, clamped 1..5). */
  readonly attempts?: number
  /** First retry delay; doubles each round (default 250 ms). */
  readonly retryDelayMs?: number
  /** Alternate mirror bases: `${base}/${canonicalUrl}` or a `{url}` template. */
  readonly mirrors?: readonly string[]
  readonly lockTimeoutMs?: number
  readonly lockStaleMs?: number
  readonly lockPollMs?: number
  readonly sleep?: (ms: number) => Promise<void>
}

export const INSTALL_LOCK_FILE = ".install.lock"
export const INSTALL_LOCK_TIMEOUT_MS = 120_000
export const INSTALL_LOCK_STALE_MS = 300_000

type InstallLockRecord = {
  readonly pid?: number
  readonly at?: number
  readonly token?: string
}

type TarEntry = { readonly path: string; readonly data: Buffer }

function parseOctal(buffer: Buffer): number {
  const raw = buffer.toString("ascii").replace(/\0.*$/, "").trim()
  if (!raw) return 0
  if (/^[0-7]+$/.test(raw)) return parseInt(raw, 8)
  return Number.parseInt(raw, 8) || 0
}

function parseString(buffer: Buffer): string {
  const end = buffer.indexOf(0)
  return buffer.subarray(0, end === -1 ? buffer.length : end).toString("utf8")
}

function safeTarPath(input: string): string {
  if (!input || input.includes("\0")) throw new Error("archive entry has an empty or invalid path")
  if (input.startsWith("/") || input.startsWith("\\") || /^[A-Za-z]:/.test(input))
    throw new Error(`archive entry is absolute: ${input}`)
  const parts = input.replace(/\\/g, "/").split("/")
  const clean: string[] = []
  for (const part of parts) {
    if (!part || part === ".") continue
    if (part === "..") throw new Error(`archive entry escapes target: ${input}`)
    clean.push(part)
  }
  if (clean.length === 0) throw new Error(`archive entry has no file name: ${input}`)
  return clean.join("/")
}

function parsePaxPath(data: Buffer): string | undefined {
  const text = data.toString("utf8")
  for (const line of text.split("\n")) {
    const space = line.indexOf(" ")
    if (space <= 0) continue
    const length = Number(line.slice(0, space))
    const body = line.slice(space + 1)
    const rest = body.slice(0, length - space - 1)
    if (!rest.startsWith("path=")) continue
    return rest.slice("path=".length)
  }
  return undefined
}

// Minimal ustar reader. Rejects symlinks, hard links, devices, FIFOs and any
// path escaping the extraction root. Returns regular files in memory.
export function extractTarGz(data: Buffer): TarEntry[] {
  const tar = gunzipSync(data)
  const entries: TarEntry[] = []
  let offset = 0
  let longName: string | undefined
  let paxPath: string | undefined
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = parseString(header.subarray(0, 100))
    const prefix = parseString(header.subarray(345, 500))
    const size = parseOctal(header.subarray(124, 136))
    const type = String.fromCharCode(header[156] || 0x30)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) throw new Error("archive entry is truncated")
    const body = Buffer.from(tar.subarray(dataStart, dataEnd))
    offset = dataStart + Math.ceil(size / 512) * 512

    if (type === "L") {
      longName = parseString(body)
      continue
    }
    if (type === "K") continue
    if (type === "x") {
      paxPath = parsePaxPath(body) ?? paxPath
      continue
    }
    if (type === "g") continue
    if (type === "5") {
      safeTarPath(longName ?? paxPath ?? (prefix ? `${prefix}/${name}` : name))
      longName = undefined
      paxPath = undefined
      continue
    }
    if (type !== "0" && type !== "\0") throw new Error(`archive contains unsupported entry type: ${type}`)

    const rawPath = longName ?? paxPath ?? (prefix ? `${prefix}/${name}` : name)
    longName = undefined
    paxPath = undefined
    const safePath = safeTarPath(rawPath)
    if (entries.some((entry) => entry.path === safePath)) throw new Error(`archive contains duplicate entry: ${safePath}`)
    entries.push({ path: safePath, data: body })
  }
  return entries
}

const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP_CENTRAL_SIGNATURE = 0x02014b50
const ZIP_LOCAL_SIGNATURE = 0x04034b50

// Minimal zip reader (stored + deflate). Rejects encrypted entries, zip64,
// symlinks, directories with traversal, and any path escaping the root.
export function extractZip(data: Buffer): TarEntry[] {
  let eocd = -1
  const min = Math.max(0, data.length - 65_557)
  for (let offset = data.length - 22; offset >= min; offset--) {
    if (data.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      eocd = offset
      break
    }
  }
  if (eocd === -1) throw new Error("archive is not a valid zip file")
  const count = data.readUInt16LE(eocd + 10)
  const directoryOffset = data.readUInt32LE(eocd + 16)
  if (directoryOffset === 0xffffffff || count === 0xffff)
    throw new Error("zip64 archives are not supported")
  const entries: TarEntry[] = []
  const seen = new Set<string>()
  let cursor = directoryOffset
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== ZIP_CENTRAL_SIGNATURE)
      throw new Error("zip central directory is corrupt")
    const flags = data.readUInt16LE(cursor + 8)
    if ((flags & 0x1) !== 0) throw new Error("zip contains encrypted entries")
    const method = data.readUInt16LE(cursor + 10)
    const compressedSize = data.readUInt32LE(cursor + 20)
    const uncompressedSize = data.readUInt32LE(cursor + 24)
    const nameLength = data.readUInt16LE(cursor + 28)
    const extraLength = data.readUInt16LE(cursor + 30)
    const commentLength = data.readUInt16LE(cursor + 32)
    const externalAttributes = data.readUInt32LE(cursor + 38)
    const localOffset = data.readUInt32LE(cursor + 42)
    const nameStart = cursor + 46
    const nameEnd = nameStart + nameLength
    if (nameEnd > data.length) throw new Error("zip central directory is corrupt")
    const rawName = data.subarray(nameStart, nameEnd).toString("utf8")
    cursor = nameEnd + extraLength + commentLength

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff)
      throw new Error("zip64 archives are not supported")
    const unixMode = (externalAttributes >>> 16) & 0xffff
    if ((unixMode & 0xf000) === 0xa000) throw new Error(`archive contains a symlink: ${rawName}`)
    if (rawName.endsWith("/") || (unixMode & 0xf000) === 0x4000) {
      safeTarPath(rawName)
      continue
    }

    const safePath = safeTarPath(rawName)
    if (seen.has(safePath)) throw new Error(`archive contains duplicate entry: ${safePath}`)
    seen.add(safePath)

    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== ZIP_LOCAL_SIGNATURE)
      throw new Error("zip local header is corrupt")
    const localNameLength = data.readUInt16LE(localOffset + 26)
    const localExtraLength = data.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > data.length) throw new Error("archive entry is truncated")
    const compressed = data.subarray(dataStart, dataEnd)
    let body: Buffer
    if (method === 0) body = Buffer.from(compressed)
    else if (method === 8) body = inflateRawSync(compressed)
    else throw new Error(`archive uses unsupported compression method: ${method}`)
    if (body.length !== uncompressedSize) throw new Error(`archive entry size mismatch: ${rawName}`)
    entries.push({ path: safePath, data: body })
  }
  return entries
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

export function managedRoot(root = hrazcodeDataDir()): string {
  return join(root, "deps")
}

export function managedPath(id: PinnedAssetID, version: string, root = hrazcodeDataDir()): string {
  return join(managedRoot(root), id, version)
}

function readMarker(
  dir: string,
): { id?: string; version?: string; sha256?: string; binarySha256?: string } | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
      id?: string
      version?: string
      sha256?: string
      binarySha256?: string
    }
  } catch {
    return undefined
  }
}

export function installedAsset(id: PinnedAssetID, asset: EgressAsset, root = hrazcodeDataDir()): string | undefined {
  const dir = managedPath(id, asset.version, root)
  const binary = join(dir, asset.binary)
  if (!existsSync(binary)) return undefined
  const marker = readMarker(dir)
  if (!marker || marker.id !== id || marker.version !== asset.version || marker.sha256 !== asset.sha256) return undefined
  // Newer markers pin the extracted binary too. A tampered or truncated binary
  // is treated as not installed so the next install replaces it. Legacy markers
  // without binarySha256 remain readable for upgrades.
  if (marker.binarySha256 !== undefined) {
    try {
      if (sha256(readFileSync(binary)) !== marker.binarySha256) return undefined
    } catch {
      return undefined
    }
  }
  return binary
}

function manualHint(asset: EgressAsset): string {
  return (
    `Download ${asset.url} (SHA256 ${asset.sha256}), place ${asset.binary} under ` +
    `${managedPath(asset.id, asset.version)}, or set ${dependencyEnv[asset.id]} to an existing binary.`
  )
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function readLockRecord(file: string): InstallLockRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as InstallLockRecord
    if (!value || typeof value !== "object") return undefined
    return {
      ...(typeof value.pid === "number" ? { pid: value.pid } : {}),
      ...(typeof value.at === "number" ? { at: value.at } : {}),
      ...(typeof value.token === "string" ? { token: value.token } : {}),
    }
  } catch {
    return undefined
  }
}

function lockIsStale(file: string, now: number, staleMs: number): boolean {
  const record = readLockRecord(file)
  if (record?.pid !== undefined && !pidAlive(record.pid)) return true
  if (record?.at !== undefined && now - record.at > staleMs) return true
  if (record) return false
  try {
    return now - statSync(file).mtimeMs > staleMs
  } catch {
    return true
  }
}

async function acquireInstallLock(
  parent: string,
  options: InstallOptions,
): Promise<{ ok: true; release: () => void } | { ok: false; error: string }> {
  const file = join(parent, INSTALL_LOCK_FILE)
  const timeoutMs = options.lockTimeoutMs ?? INSTALL_LOCK_TIMEOUT_MS
  const staleMs = options.lockStaleMs ?? INSTALL_LOCK_STALE_MS
  const pollMs = Math.max(1, options.lockPollMs ?? 100)
  const sleeper = options.sleep ?? sleepMs
  const started = Date.now()
  for (;;) {
    try {
      mkdirSync(parent, { recursive: true })
      const fd = openSync(file, "wx", 0o600)
      const token = randomBytes(8).toString("hex")
      try {
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }), "utf8")
        } finally {
          closeSync(fd)
        }
      } catch (error) {
        rmSync(file, { force: true })
        throw error
      }
      let released = false
      return {
        ok: true,
        release: () => {
          if (released) return
          released = true
          try {
            if (readLockRecord(file)?.token === token) rmSync(file, { force: true })
          } catch {
            /* already gone or unreadable */
          }
        },
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "EEXIST")
        return {
          ok: false,
          error: `Could not create the dependency install lock: ${error instanceof Error ? error.message : String(error)}`,
        }
    }
    if (lockIsStale(file, Date.now(), staleMs)) {
      rmSync(file, { force: true })
      continue
    }
    if (Date.now() - started >= timeoutMs) {
      const holder = readLockRecord(file)
      return {
        ok: false,
        error: `Another dependency install is already running${holder?.pid !== undefined ? ` (pid ${holder.pid})` : ""}. Wait for it to finish and try again.`,
      }
    }
    await sleeper(pollMs)
  }
}

function envMirrorUrls(): string[] {
  return (process.env.HRAZCODE_DEPS_MIRROR_URLS ?? "")
    .split(/[\n,]/)
    .map((value) => value.trim())
    .filter(Boolean)
}

function candidateUrls(asset: EgressAsset, options: InstallOptions): string[] {
  const urls: string[] = [asset.url]
  const mirrors = [...(options.mirrors ?? envMirrorUrls())].slice(0, 3)
  for (const raw of mirrors) {
    const base = raw.trim()
    if (!base) continue
    const expanded = base.includes("{url}")
      ? base.replaceAll("{url}", asset.url)
      : `${base.replace(/\/+$/, "")}/${asset.url}`
    if (!/^https?:\/\//i.test(expanded)) continue
    if (!urls.includes(expanded)) urls.push(expanded)
  }
  return urls
}

async function downloadFrom(asset: EgressAsset, url: string, options: InstallOptions): Promise<Buffer> {
  const fetcher = options.fetch ?? rawFetch()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 120_000)
  try {
    const response = await fetcher(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": "HrazCode" },
    })
    if (!response.ok) throw new Error(`download failed with HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const actual = sha256(bytes)
    if (actual !== asset.sha256) {
      throw new Error(`SHA256 mismatch (expected ${asset.sha256}, got ${actual})`)
    }
    return bytes
  } finally {
    clearTimeout(timeout)
  }
}

function findEntry(entries: ReadonlyArray<TarEntry>, basename: string): TarEntry | undefined {
  return entries.find((entry) => entry.path.split("/").at(-1) === basename)
}

export async function installDependency(
  id: PinnedAssetID,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const asset = resolveAsset(id, platform, arch)
  if (!asset) return { ok: false, error: missingAssetMessage(id, platform, arch), attemptedUrls: [] }
  const root = options.root ?? hrazcodeDataDir()

  const existing = installedAsset(id, asset, root)
  if (existing) return { ok: true, path: existing, asset, installed: false, attemptedUrls: [] }

  const parent = join(managedRoot(root), id)
  const target = managedPath(id, asset.version, root)
  const attemptedUrls: string[] = []
  const fail = (message: string): InstallResult => {
    const text = `Could not install ${asset.name} ${asset.version}: ${message}. ${manualHint(asset)}`
    writeDiag(`[deps] install failed id=${id}: ${text}`)
    return { ok: false, error: text, asset, attemptedUrls }
  }

  const lock = await acquireInstallLock(parent, options)
  if (!lock.ok) return fail(lock.error)
  try {
    // Another process may have finished while this one waited for the lock.
    const raced = installedAsset(id, asset, root)
    if (raced) return { ok: true, path: raced, asset, installed: false, attemptedUrls: [] }

    writeDiag(`[deps] installing ${asset.name} ${asset.version} from ${asset.url}`)
    const urls = candidateUrls(asset, options)
    const attempts = Math.max(1, Math.min(5, Math.floor(options.attempts ?? 2)))
    const retryDelay = Math.max(0, options.retryDelayMs ?? 250)
    const sleeper = options.sleep ?? sleepMs
    let bytes: Buffer | undefined
    let lastError: unknown
    for (let round = 0; round < attempts && !bytes; round++) {
      for (const url of urls) {
        if (!attemptedUrls.includes(url)) attemptedUrls.push(url)
        try {
          bytes = await downloadFrom(asset, url, options)
          break
        } catch (error) {
          lastError = error
          const message = error instanceof Error ? error.message : String(error)
          writeDiag(`[deps] download failed id=${id} attempt=${round + 1}/${attempts} url=${url}: ${message}`)
        }
      }
      if (!bytes && round < attempts - 1 && retryDelay > 0) await sleeper(retryDelay * 2 ** round)
    }
    if (!bytes) throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "download failed"))

    const staging = join(parent, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`)
    try {
      mkdirSync(staging, { recursive: true })
      const binaryName = asset.binary

      if (asset.archive === "tar.gz" || asset.archive === "zip") {
        const entries = asset.archive === "tar.gz" ? extractTarGz(bytes) : extractZip(bytes)
        const binary = findEntry(entries, binaryName)
        if (!binary) throw new Error(`${binaryName} not found in ${asset.url}`)
        const wantsTor = id === "tor"
        // Tor Expert Bundle: keep the daemon, geoip, and pluggable transports
        // (lyrebird + conjure-client + pt_config) flattened beside the binary so
        // the resolver finds them without an extra path convention.
        const torTransportFiles = new Set([
          "lyrebird.exe",
          "lyrebird",
          "conjure-client.exe",
          "conjure-client",
          "pt_config.json",
        ])
        for (const entry of entries) {
          const base = entry.path.split("/").at(-1) ?? ""
          const inTorTransports = wantsTor && entry.path.split("/").includes("pluggable_transports")
          const keep =
            base === binaryName ||
            (wantsTor && (base === "geoip" || base === "geoip6" || torTransportFiles.has(base))) ||
            (inTorTransports && torTransportFiles.has(base)) ||
            ((id === "wireproxy" || id === "usque") && /^(LICENSE|README)/i.test(base)) ||
            (id === "impersonate" && base === "LICENSE")
          if (!keep) continue
          writeFileSync(join(staging, base), entry.data)
          if (
            base === binaryName ||
            (wantsTor && (base === "lyrebird" || base === "lyrebird.exe" || base === "conjure-client" || base === "conjure-client.exe"))
          )
            chmodSync(join(staging, base), 0o755)
        }
      } else {
        writeFileSync(join(staging, binaryName), bytes)
        chmodSync(join(staging, binaryName), 0o755)
      }

      if (!existsSync(join(staging, binaryName))) throw new Error(`${binaryName} missing after extraction`)
      const binarySha256 = sha256(readFileSync(join(staging, binaryName)))
      writeFileSync(
        join(staging, "manifest.json"),
        JSON.stringify(
          {
            id: asset.id,
            name: asset.name,
            version: asset.version,
            sha256: asset.sha256,
            binarySha256,
            url: asset.url,
            installedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        "utf8",
      )

      mkdirSync(parent, { recursive: true })
      rmSync(target, { recursive: true, force: true })
      renameSync(staging, target)
      writeDiag(`[deps] installed ${asset.name} ${asset.version} at ${join(target, binaryName)}`)
      return { ok: true, path: join(target, binaryName), asset, installed: true, attemptedUrls }
    } catch (error) {
      try {
        rmSync(staging, { recursive: true, force: true })
      } catch {
        /* ignore cleanup failures */
      }
      throw error
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  } finally {
    lock.release()
  }
}

export function verifyInstalled(id: PinnedAssetID, root = hrazcodeDataDir()): boolean {
  const asset = resolveAsset(id)
  if (!asset) return false
  return installedAsset(id, asset, root) !== undefined
}

export function managedBinaryExists(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function removeManagedStaging(root = hrazcodeDataDir()): void {
  // Best-effort stale staging cleanup for a failed prior install.
  try {
    const base = managedRoot(root)
    if (!existsSync(base)) return
    const { readdirSync } = require("node:fs") as typeof import("node:fs")
    for (const id of readdirSync(base)) {
      const dir = join(base, id)
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(".tmp-")) continue
        rmSync(join(dir, name), { recursive: true, force: true })
      }
    }
  } catch {
    /* ignore */
  }
}

export { dirname as _dirname }
