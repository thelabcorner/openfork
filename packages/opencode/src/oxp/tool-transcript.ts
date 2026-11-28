/**
 * OXP tool I/O sanitization and legacy local gzip transcript compatibility.
 *
 * New OXP invocations publish the sanitized, model-visible request and
 * outcome through EventV2 durable history, not this legacy gzip writer.
 * Legacy gzip files remain independently readable for audited migration;
 * neither live activity inspection nor migration reconstructs missing bytes.
 *
 * Keep transcript bytes OUT of compact activity SQLite rows. Redacted
 * snapshots are not a guarantee that all sensitive material is absent;
 * never export captures to MCP/OFXP or aggregate telemetry.
 */
import { randomUUID } from "node:crypto"
import { gzip, gunzip } from "node:zlib"
import { promisify } from "node:util"
import * as fs from "node:fs/promises"
import path from "node:path"
import type { CallToolResult } from "@modelcontextprotocol/server"

const compress = promisify(gzip)
const decompress = promisify(gunzip)
const ENTRY_ID = /^oxpi_[A-Za-z0-9_-]{5,128}$/
const OWNED_FILE = /^oxpi_[A-Za-z0-9_-]{5,128}\.(?:request|outcome)\.json\.gz$/
/**
 * Structural safety bounds only - not retention quotas. They keep the
 * sanitizer total (no unbounded recursion/allocation) without causing
 * silent drops of legitimate payloads; gzip handles any size.
 */
const MAX_DEPTH = 18
const MAX_ARRAY = 512
const MAX_KEYS = 256
const SECRET_KEY = /(?:pass(?:word)?|secret|api[_-]?key|authorization|cookie|credential|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|client[_-]?secret|session[_-]?cookie)/i
const SECRET_INLINE = [
  /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9+/_=.-]+/gi,
  /(\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b)/g,
  /([?&](?:token|api_key|access_token|refresh_token|password|signature|sig|key)=)[^&\s#]+/gi,
  /((?:^|[\s,;])(?:--?(?:token|api[-_]?key|password|secret|credential))(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"';]+)/gi,
  /(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*=)(?:"[^"]*"|'[^']*'|[^\s"';]+)/g,
]

export type ToolTranscriptPart = "request" | "outcome"
export type CaptureState = {
  enabled: boolean
  storedFiles: number
  storedBytes: number
  maxFiles: number
  maxBytes: number
  /** Informs the reader that content can include private material despite redaction. */
  sensitive: true
}
export type ToolTranscript = {
  projection: "captured-request/v1" | "captured-mcp-result/v1"
  /** Tool arguments, or a copy of the exact MCP-facing response. */
  args?: unknown
  output?: string
  structured?: unknown
  metadata?: unknown
  error?: unknown
  attachments?: unknown
  /** Original MCP content-block order, with non-text media represented by descriptors. */
  content?: unknown
  /** Entire redacted MCP structuredContent, including unfamiliar fields. */
  structuredContent?: unknown
  isError?: boolean
  capture: {
    truncated: boolean
    redacted: boolean
    capturedAt: number
    /** Binary media is represented by descriptors, never base64 payloads. */
    mediaOmitted?: number
  }
}

export function captureDirectory(stateDirectory: string) {
  return path.join(stateDirectory, "oxp-tool-transcripts", "v1")
}

function validateID(id: string) {
  if (!ENTRY_ID.test(id)) throw new Error("Invalid OXP invocation transcript ID")
  return id
}
function target(dir: string, id: string, part: ToolTranscriptPart) {
  return path.join(dir, `${validateID(id)}.${part}.json.gz`)
}
/** Capture is unconditional. Legacy opt-out settings are intentionally ignored. */
export function captureEnabled(_dir: string) {
  return true
}

/** Legacy gzip reader only: count via a timestamped cache, never scan per write. */
async function usage(dir: string) {
  let files = 0
  let bytes = 0
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [] as import("node:fs").Dirent[])
  for (const entry of entries) {
    if (!entry.isFile() || !OWNED_FILE.test(entry.name)) continue
    const stat = await fs.lstat(path.join(dir, entry.name))
    if (!stat.isFile() || stat.nlink !== 1) continue
    files++
    bytes += stat.size
  }
  const result = { at: Date.now(), files, bytes }
  return result
}
export async function captureState(dir: string): Promise<CaptureState> {
  const current = await usage(dir)
  return { enabled: true, storedFiles: current.files, storedBytes: current.bytes,
    maxFiles: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER, sensitive: true }
}

function mask(text: string, state: { redacted: boolean }) {
  let result = text
  for (const pattern of SECRET_INLINE) {
    pattern.lastIndex = 0
    const replacement = pattern === SECRET_INLINE[1] ? "[redacted]" : "$1[redacted]"
    const next = result.replace(pattern, replacement)
    if (next !== result) state.redacted = true
    result = next
  }
  // Explicit HTTP header and YAML/JSON secret strings.
  const next = result.replace(/(\b(?:authorization|x-api-key|set-cookie|cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n,;]+)/gi, "$1[redacted]")
  if (next !== result) state.redacted = true
  const quoted = next.replace(/("(?:authorization|api[_-]?key|password|token|secret|cookie)"\s*:\s*")[^"]+(")/gi, "$1[redacted]$2")
  if (quoted !== next) state.redacted = true
  return quoted
}

/**
 * A structural copy; never stringify the caller's entire object.
 * No getters are invoked and secret-key values are masked before traversal.
 */
export function sanitizeCapture(value: unknown, charBudget: number) {
  const state = { remaining: charBudget, truncated: false, redacted: false }
  const seen = new WeakSet<object>()
  const spend = (length: number) => { state.remaining = Math.max(0, state.remaining - length) }
  const visit = (source: unknown, depth: number, key?: string): unknown => {
    if (key && SECRET_KEY.test(key)) {
      state.redacted = true
      spend(12)
      return "[redacted]"
    }
    if (state.remaining <= 0) {
      state.truncated = true
      return "[capture limit]"
    }
    if (source === null || typeof source === "number" || typeof source === "boolean") {
      spend(24)
      return source
    }
    if (typeof source === "string") {
      const budget = Math.max(0, state.remaining)
      const clipped = source.slice(0, budget)
      const result = mask(clipped, state)
      spend(result.length)
      if (source.length > budget) state.truncated = true
      return source.length > budget ? result + "\n[capture truncated]" : result
    }
    if (source === undefined) return undefined
    if (typeof source === "bigint") return visit(String(source), depth, key)
    if (typeof source !== "object") return "[non-JSON value]"
    if (depth >= MAX_DEPTH) { state.truncated = true; return "[max depth]" }
    if (seen.has(source)) return "[circular]"
    seen.add(source)
    if (Array.isArray(source)) {
      if (source.length > MAX_ARRAY) state.truncated = true
      let maskNext = false
      const result: unknown[] = []
      for (let index = 0; index < Math.min(source.length, MAX_ARRAY); index++) {
        // Array.slice/map would invoke a hostile index accessor. Descriptor
        // reads preserve real array positions without executing user code.
        const descriptor = Object.getOwnPropertyDescriptor(source, String(index))
        if (!descriptor || !("value" in descriptor)) {
          if (descriptor) { state.truncated = true; result.push("[accessor omitted]") }
          else result.push(null)
          continue
        }
        const item = descriptor.value
        if (maskNext) {
          maskNext = false
          state.redacted = true
          spend(12)
          result.push("[redacted]")
          continue
        }
        if (typeof item === "string" && /^-{1,2}(?:token|api[-_]?key|password|secret|credential|access[-_]?token|refresh[-_]?token)$/i.test(item)) {
          maskNext = true
        }
        result.push(visit(item, depth + 1))
      }
      return result
    }
    const result: Record<string, unknown> = {}
    const entries = Object.entries(Object.getOwnPropertyDescriptors(source))
      .filter(([, descriptor]) => "value" in descriptor)
    if (entries.length > MAX_KEYS) state.truncated = true
    for (const [name, descriptor] of entries.slice(0, MAX_KEYS)) {
      if (state.remaining <= 0) { state.truncated = true; break }
      spend(name.length + 3)
      const item = visit(descriptor.value, depth + 1, name)
      if (item !== undefined) result[name] = item
    }
    return result
  }
  const sanitized = visit(value, 0)
  return { value: sanitized, truncated: state.truncated, redacted: state.redacted }
}

export function requestTranscript(args: unknown): ToolTranscript {
  const captured = sanitizeCapture(args, Number.POSITIVE_INFINITY)
  return { projection: "captured-request/v1", args: captured.value,
    capture: { truncated: captured.truncated, redacted: captured.redacted, capturedAt: Date.now() } }
}

export function outcomeTranscript(result: CallToolResult): ToolTranscript {
  // Do not silently drop later MCP text blocks or unfamiliar structured fields:
  // those are visible to the parent model even when the specialized viewer
  // needs only output/metadata. Media bytes are never persisted.
  const content = result.content?.map((item) => {
    if (item.type === "text") return { type: "text", text: item.text }
    const record = item as unknown as Record<string, unknown>
    if (record.type === "resource_link") {
      // A resource link is metadata, not media bytes.
      return {
        type: "resource_link",
        ...Object.fromEntries(["uri", "name", "title", "description", "mimeType"].flatMap((key) =>
          typeof record[key] === "string" ? [[key, record[key]]] : [])),
      }
    }
    if (record.type === "resource") {
      const resource = record.resource && typeof record.resource === "object"
        ? record.resource as Record<string, unknown>
        : {}
      return {
        type: "resource",
        resource: {
          ...(typeof resource.uri === "string" ? { uri: resource.uri } : {}),
          ...(typeof resource.mimeType === "string" ? { mimeType: resource.mimeType } : {}),
          ...(typeof resource.text === "string" ? { text: resource.text } : {}),
          ...("blob" in resource ? { omitted: "Binary resource bytes not retained" } : {}),
        },
      }
    }
    return {
      type: typeof record.type === "string" ? record.type : "media",
      ...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}),
      ...(typeof record.uri === "string" ? { uri: record.uri } : {}),
      omitted: "Binary or embedded media not retained",
    }
  })
  // Spend the capture budget on the *actual MCP-facing payload*
  // before making convenience aliases for the human tool viewers. Otherwise
  // duplicating output+data ahead of content silently starves later text
  // blocks and unfamiliar structured fields, even though the parent saw them.
  const source = {
    ...(content?.length ? { content } : {}),
    ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
    ...(result.isError === undefined ? {} : { isError: result.isError }),
  }
  const captured = sanitizeCapture(source, Number.POSITIVE_INFINITY)
  const payload = captured.value as Record<string, unknown>
  const capturedBlocks = Array.isArray(payload.content) ? payload.content : []
  const capturedText = capturedBlocks.find((block) =>
    block && typeof block === "object" && (block as { type?: unknown }).type === "text" &&
    typeof (block as { text?: unknown }).text === "string",
  ) as { text: string } | undefined
  const capturedStructured = payload.structuredContent && typeof payload.structuredContent === "object" &&
    !Array.isArray(payload.structuredContent)
    ? payload.structuredContent as Record<string, unknown>
    : undefined
  const capturedOutput = capturedText?.text ??
    (typeof capturedStructured?.output === "string" ? capturedStructured.output : undefined)
  const mediaOmitted = result.content?.filter((item) => {
    if (item.type === "text" || item.type === "resource_link") return false
    if (item.type === "resource") {
      const record = item as unknown as { resource?: { blob?: unknown } }
      return record.resource?.blob !== undefined
    }
    return true
  }).length ?? 0
  return {
    projection: "captured-mcp-result/v1",
    ...payload,
    // UI aliases are derived from the already-sanitized MCP content. They
    // must not consume the capture budget a second time.
    ...(capturedOutput === undefined ? {} : { output: capturedOutput }),
    ...(capturedStructured?.data === undefined ? {} : { structured: capturedStructured.data }),
    ...(capturedStructured?.metadata === undefined ? {} : { metadata: capturedStructured.metadata }),
    ...(capturedStructured?.error === undefined ? {} : { error: capturedStructured.error }),
    ...(capturedStructured?.attachments === undefined ? {} : { attachments: capturedStructured.attachments }),
    capture: { truncated: captured.truncated, redacted: captured.redacted, capturedAt: Date.now(),
      ...(mediaOmitted ? { mediaOmitted } : {}) },
  }
}

/**
 * Cooperative cross-process writer lock. OXP may have multiple host processes
 * pointed at the same local state directory. Exclusive mkdir is atomic on
 * Windows and POSIX. A stale lock deliberately fails closed rather than
 * guessing that its owner is dead and risking a concurrent write collision.
 */
async function withWriteLock<T>(dir: string, task: () => Promise<T>): Promise<T | undefined> {
  const lock = path.join(dir, ".capture-write.lock")
  let acquired = false
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await fs.mkdir(lock, { mode: 0o700 })
      acquired = true
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
    }
  }
  if (!acquired) return undefined
  try {
    return await task()
  } finally {
    // Only our empty lock directory is removed; never recursively remove data.
    await fs.rmdir(lock)
  }
}

/**
 * Immutable, single-invocation-part file. Permanent history: writes succeed for any payload size (gzip anyway).
 *
 * @deprecated Legacy gzip writing is unreachable from the recorder
 * (ChunkDB events are primary); kept only for legacy-gzip fixture generation
 * and read-after-migrate verification. Do NOT call from product paths.
 */
export async function writeTranscript(dir: string, invocationID: string, part: ToolTranscriptPart, value: ToolTranscript) {
  validateID(invocationID)
  const payload = Buffer.from(JSON.stringify(value), "utf8")
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const data = await compress(payload)
  const stored = await withWriteLock(dir, async () => {
    const final = target(dir, invocationID, part)
    const temp = path.join(dir, `.${invocationID}.${part}.${randomUUID()}.tmp`)
    try {
      await fs.writeFile(temp, data, { flag: "wx", mode: 0o600 })
      // link(...), unlike rename(...), refuses another host's immutable file.
      try {
        await fs.link(temp, final)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
        throw error
      }
    } finally {
      await fs.unlink(temp).catch(() => {})
    }
    return true
  })
  return stored === true
}

export async function readTranscript(dir: string, invocationID: string, part: ToolTranscriptPart): Promise<ToolTranscript | undefined> {
  const file = target(dir, invocationID, part)
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return
    const compressed = await fs.readFile(file)
    const content = await decompress(compressed)
    const result = JSON.parse(content.toString("utf8"))
    if (!result || typeof result !== "object" || result.projection !==
      (part === "request" ? "captured-request/v1" : "captured-mcp-result/v1")) return
    return result as ToolTranscript
  } catch {
    // Missing / corrupted / inaccessible capture never substitutes a fabricated result.
    return
  }
}

export async function deleteForActivity(dir: string, invocationIDs: readonly string[]) {
  for (const id of invocationIDs) {
    for (const part of ["request", "outcome"] as const) {
      if (!ENTRY_ID.test(id)) throw new Error("Invalid OXP invocation transcript ID")
      const file = target(dir, id, part)
      try {
        const stat = await fs.lstat(file)
        if (stat.isFile() && stat.nlink === 1) await fs.unlink(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
  }
}

export function listLegacyTranscriptsForActivity(dir: string, invocationIDs: readonly string[]) {
  return (async () => {
    const ids: string[] = []
    for (const id of invocationIDs) {
      for (const part of ["request", "outcome"] as const) {
        try {
          const stat = await fs.lstat(target(dir, id, part))
          if (stat.isFile() && stat.nlink === 1) ids.push(id)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
      }
    }
    return ids
  })()
}

export const OxpToolTranscript = {
  captureDirectory, captureEnabled, captureState,
  requestTranscript, outcomeTranscript, writeTranscript, readTranscript,
  deleteForActivity, listLegacyTranscriptsForActivity,
}
