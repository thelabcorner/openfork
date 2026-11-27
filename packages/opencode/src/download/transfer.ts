import { createHash, randomUUID } from "node:crypto"
import dns from "node:dns"
import { createWriteStream } from "node:fs"
import fs from "node:fs/promises"
import http from "node:http"
import https from "node:https"
import net from "node:net"
import path from "node:path"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024
export const HARD_MAX_BYTES = 2 * 1024 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 120_000

export interface DownloadInput {
  url: string
  destination: string
  maxBytes?: number
  timeoutMs?: number
  expectedSha256?: string
}

export interface DownloadReceipt {
  url: string
  destination: string
  sizeBytes: number
  sha256: string
  verified: boolean
  httpStatus: number
}

export interface DownloadOptions {
  signal?: AbortSignal
  /** Caller-owned authorization boundary, rechecked immediately before publication. */
  beforeCommit?: () => Promise<void>
  /** Internal deterministic transport hook for executable tests; never accepted from tool arguments. */
  openResponse?: (url: URL, signal: AbortSignal) => Promise<http.IncomingMessage>
}

/** Public IPv4 only. The transport deliberately fails closed for internal and IPv6-only endpoints. */
export function isPublicIPv4(value: string): boolean {
  if (net.isIP(value) !== 4) return false
  const parts = value.split(".").map(Number)
  const [a, b, c] = parts
  if (a === undefined || b === undefined || c === undefined) return false
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) return false
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false
  if (a === 203 && b === 0 && c === 113) return false
  return true
}

function publicLookup(
  hostname: string,
  _options: unknown,
  callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void,
): void {
  dns.lookup(hostname, { family: 4, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 4)
    // Refuse mixed public/private answers; never permit a second, unsafe DNS resolution.
    if (!addresses.length || addresses.some((answer) => !isPublicIPv4(answer.address))) {
      return callback(Object.assign(new Error("Download host has no exclusively public IPv4 addresses"), { code: "EACCES" }), "", 4)
    }
    callback(null, addresses[0]!.address, 4)
  })
}

function checkedURL(value: string): URL {
  const url = new URL(value)
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP(S) downloads are supported")
  if (url.username || url.password) throw new Error("Embedded URL credentials are forbidden")
  if (url.hostname.startsWith("[") || net.isIP(url.hostname) === 6) {
    throw new Error("IPv6 destinations are not supported by the public-IPv4 download policy")
  }
  if (net.isIP(url.hostname) && !isPublicIPv4(url.hostname)) throw new Error("Private or reserved network addresses are forbidden")
  if (url.hostname.endsWith(".local") || url.hostname.endsWith(".localhost")) throw new Error("Local network hosts are forbidden")
  url.hash = ""
  return url
}

function validLimit(value: number | undefined, fallback: number, maximum: number, name: string): number {
  const selected = value ?? fallback
  if (!Number.isSafeInteger(selected) || selected <= 0 || selected > maximum) {
    throw new Error(name + " must be a positive integer no greater than " + maximum)
  }
  return selected
}

async function assertNoLinkedDirectories(directory: string): Promise<void> {
  let current = path.resolve(directory)
  for (;;) {
    if ((await fs.lstat(current)).isSymbolicLink()) {
      throw new Error("Destination directory contains a symlink or reparse point")
    }
    const parent = path.dirname(current)
    if (parent === current) return
    current = parent
  }
}

export async function downloadFile(input: DownloadInput, options: DownloadOptions = {}): Promise<DownloadReceipt> {
  const maxBytes = validLimit(input.maxBytes, DEFAULT_MAX_BYTES, HARD_MAX_BYTES, "maxBytes")
  const timeoutMs = validLimit(input.timeoutMs, DEFAULT_TIMEOUT_MS, 600_000, "timeoutMs")
  const expected = input.expectedSha256?.toLowerCase()
  if (expected && !/^[a-f0-9]{64}$/.test(expected)) throw new Error("expectedSha256 must be 64 hexadecimal characters")
  const destination = path.resolve(input.destination)
  const parent = path.dirname(destination)
  await assertNoLinkedDirectories(parent)
  const parentReal = await fs.realpath(parent)
  if (!(await fs.stat(parentReal)).isDirectory()) throw new Error("Destination parent is not a directory")
  if (options.signal?.aborted) throw new Error("Download cancelled")
  const controller = new AbortController()
  const onAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener("abort", onAbort, { once: true })
  const deadline = setTimeout(() => controller.abort(new Error("Download timeout")), timeoutMs)
  const staged = path.join(parentReal, ".openfork-download-" + randomUUID() + ".part")
  let response: http.IncomingMessage | undefined
  try {
    let remote = checkedURL(input.url)
    let redirects = 0
    for (;;) {
      response = options.openResponse ? await options.openResponse(remote, controller.signal) : await new Promise<http.IncomingMessage>((resolve, reject) => {
        const request = (remote.protocol === "https:" ? https : http).get(
          remote,
          {
            lookup: publicLookup,
            signal: controller.signal,
            headers: { "Accept-Encoding": "identity", "User-Agent": "OpenFork-download/1" },
          },
          resolve,
        )
        request.on("error", reject)
      })
      const code = response.statusCode ?? 0
      if ([301, 302, 303, 307, 308].includes(code)) {
        if (++redirects > 5) throw new Error("Too many download redirects")
        const location = response.headers.location
        if (!location) throw new Error("Redirect omitted Location header")
        const next = checkedURL(new URL(location, remote).toString())
        // HTTPS must never be downgraded by a redirect.
        if (remote.protocol === "https:" && next.protocol !== "https:") throw new Error("HTTPS redirect downgrade forbidden")
        // Redirect bodies are not artifacts and must not consume unbounded
        // bandwidth while the next request is already in flight.
        response.destroy()
        remote = next
        continue
      }
      if (code !== 200) throw new Error("Download HTTP status " + code)
      break
    }

    const lengthHeader = response.headers["content-length"]
    const length = lengthHeader === undefined ? undefined : Number(lengthHeader)
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 0 || length > maxBytes)) {
      throw new Error("Download Content-Length is invalid or exceeds maxBytes")
    }
    const hash = createHash("sha256")
    let sizeBytes = 0
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.length
        if (sizeBytes > maxBytes) return callback(new Error("Download exceeded maxBytes"))
        hash.update(chunk)
        callback(null, chunk)
      },
    })
    // Let pipeline own and close the stream. A non-auto-closing FileHandle stream
    // can stall pipeline completion while waiting for its 'close' event.
    await pipeline(response, limiter, createWriteStream(staged, { flags: "wx", mode: 0o600 }), {
      signal: controller.signal,
    })
    // Windows requires a write-capable handle for FlushFileBuffers/fsync.
    const output = await fs.open(staged, "r+")
    try {
      await output.sync()
    } finally {
      await output.close()
    }
    if (length !== undefined && sizeBytes !== length) throw new Error("Download length mismatch")
    const sha256 = hash.digest("hex")
    if (expected && sha256 !== expected) throw new Error("SHA-256 mismatch: downloaded bytes were not published")
    if (controller.signal.aborted) throw new Error("Download cancelled")
    if ((await fs.realpath(parent)) !== parentReal) throw new Error("Destination directory changed during download")
    await options.beforeCommit?.()
    if (controller.signal.aborted) throw new Error("Download cancelled")
    await assertNoLinkedDirectories(parent)
    if ((await fs.realpath(parent)) !== parentReal) throw new Error("Destination directory changed before commit")
    // Hard-link creation fails if destination exists. Unlike rename it never silently replaces.
    await fs.link(staged, destination)
    await fs.unlink(staged)
    return { url: remote.toString(), destination, sizeBytes, sha256, verified: expected !== undefined, httpStatus: 200 }
  } finally {
    clearTimeout(deadline)
    options.signal?.removeEventListener("abort", onAbort)
    response?.destroy()
    await fs.unlink(staged).catch(() => {})
  }
}
