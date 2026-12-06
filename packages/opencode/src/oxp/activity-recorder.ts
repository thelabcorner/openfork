import { Cause, Context, Effect, Exit, Layer, Option } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import type { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { capabilityOperation, knownCapabilityID } from "@opencode-ai/core/oxp-activity/capability-operation"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTrace } from "@opencode-ai/core/event-trace"
import { RuntimeOwner } from "@opencode-ai/core/runtime-owner"
import { Global } from "@opencode-ai/core/global"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { isSqliteBusy } from "@opencode-ai/core/database/sqlite-busy"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { OxpActivityIdentity } from "./activity-identity"
import { OxpAdmissionDiagnostics } from "./admission-diagnostics"
import { OxpDiagnostics } from "./diagnostics"
import { OxpSurface } from "./surface"
import { OxpConfig } from "./config"
import { OxpError } from "./error"
import type { OxpResult } from "./result"
import type { ParentCorrelation } from "./parent-tool-epoch"
import { BOUNDARY_CONTEXT_SCHEMA, requestContextChars } from "./context-footprint"
import { OxpToolTranscript } from "./tool-transcript"
import { historyInput, historyOutcome, isClipboardCall } from "./clipboard-history"

export interface Handle {
  readonly activityID: OxpActivitySchema.ActivityID
  readonly invocationID: OxpActivitySchema.InvocationID
}

export interface BeginInput {
  readonly parentCorrelation?: ParentCorrelation
  readonly observedEpoch?: number
  readonly continuityMarker?: OxpActivitySchema.ContinuityMarker
  readonly tool: string
  readonly args: unknown
}

export interface Interface {
  /** P6.2 SOURCE-ONLY capability proof that the REAL recorder instance bound
   * into a host graph holds the identical private ledger owner as consumers.
   * The installed native recorder does not implement this optional method.
   * Never infer identity from a filename, an Effect tag, or a copied object. */
  readonly requirePrivateLedgerOwner?: (owner: OxpLedgerDomain.Interface) => void
  readonly begin: (input: BeginInput) => Effect.Effect<Handle | undefined, OxpError.HistoryUnavailable>
  /**
   * P8 SOURCE-ONLY execution seam for a separately proven private-ledger
   * owner. If supplied, the host MUST enter it for every admitted tool,
   * allowing the recorder to verify real host authority, durably CLAIM the
   * immutable invocation exactly once, and only THEN call the real dispatch.
   *
   * Existing installed native recorder intentionally does not provide this
   * capability. A one-surface substitution is NOT a valid P6 cutover:
   * HTTP/ACP/Session readers and producer ownership must also be migrated.
   */
  readonly executeClaimed?: (
    handle: Handle | undefined,
    input: BeginInput,
    /** Real OxpServer-owned root/capability authority, called twice around CAS. */
    verifyAuthority: (boundArgs: unknown) => Effect.Effect<boolean, OxpError.Error>,
    dispatch: (boundArgs: unknown) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>,
  ) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>
  /**
   * Optional P8 SOURCE-ONLY idempotent IN-MEMORY admission receipt release.
   * Called by the real host once every original tool boundary exits, including
   * interruption or unknown terminal ACK. It MUST NOT delete, unlock or reset
   * the immutable durable admission/CLAIM/settlement or mint replay authority.
   * The installed native recorder intentionally has no release hook.
   */
  readonly release?: (handle: Handle | undefined) => void
  readonly success: (
    handle: Handle | undefined,
    input: BeginInput,
    result: OxpResult.CapabilityResult,
    resultContextChars?: number,
    mcpResponse?: CallToolResult,
  ) => Effect.Effect<void>
  readonly failure: (
    handle: Handle | undefined,
    input: BeginInput,
    error: OxpError.Error,
    resultContextChars?: number,
    mcpResponse?: CallToolResult,
  ) => Effect.Effect<void>
  /**
   * Register the logical session behind one conversation: resolves the
   * pseudonymized correlation, ensures the parent activity row exists, and
   * stamps the human-readable title. Always total — persistence failures
   * degrade to a diagnostic and a `persisted: false` result so the status
   * handshake never fails because attribution failed.
   */
  readonly registerSession: (input: RegisterSessionInput) => Effect.Effect<RegisterSessionOutcome>
  /** Resolve stable pseudonymized OXP session ownership and the stored handshake title. */
  readonly resolveSession: (input: { readonly parentCorrelation?: ParentCorrelation }) =>
    Effect.Effect<{ readonly ref: string; readonly title?: string } | undefined>
}

export interface RegisterSessionInput {
  readonly parentCorrelation?: ParentCorrelation
  readonly title?: string
}

export interface RegisterSessionOutcome {
  readonly persisted: boolean
  readonly activityID?: OxpActivitySchema.ActivityID
  readonly created?: boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/OxpActivityRecorder") {}

function boundHistoryDetail(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : cause == null ? "" : String(cause)
  const text = raw.length > 0 ? raw : "OXP history unavailable; identity admission failed"
  if (text.length <= 1024) return text
  return text.slice(0, 1021) + "..."
}
function reportFailure(cause: Cause.Cause<unknown>, input: BeginInput, activityOperation: "begin" | "settle") {
  try {
    const tool = OxpSurface.TOOLS.some((definition) => definition.name === input.tool) ? input.tool : undefined
    const action = record(input.args)?.action
    OxpDiagnostics.record({
      cause: Cause.squash(cause),
      phase: "activity_recording",
      activityOperation,
      tool,
      action: typeof action === "string" ? action : undefined,
      surfaceFingerprint: OxpSurface.FINGERPRINT,
    })
  } catch {
    // Activity diagnostics are deliberately unable to replace tool execution.
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function text(source: Record<string, unknown> | undefined, key: string, max = 512) {
  const value = source?.[key]
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= max ? value : undefined
}

function finite(source: Record<string, unknown> | undefined, key: string) {
  const value = source?.[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function flag(source: Record<string, unknown> | undefined, key: string) {
  const value = source?.[key]
  return typeof value === "boolean" ? value : undefined
}

function diffCounts(value: unknown) {
  if (typeof value !== "string" || !value) return {}
  let additions = 0
  let deletions = 0
  for (const line of value.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue
    if (line.startsWith("+")) additions += 1
    else if (line.startsWith("-")) deletions += 1
  }
  return { additions, deletions }
}

function safePatchFiles(value: unknown) {
  if (!Array.isArray(value)) return undefined
  const files = value.slice(0, 32).flatMap((entry) => {
    const row = record(entry)
    const path = text(row, "path", 4096)
    if (!path) return []
    const type = text(row, "type", 32)
    const movePath = text(row, "movePath", 4096)
    return [
      {
        path,
        ...(type ? { type } : {}),
        ...(movePath ? { movePath } : {}),
        ...(finite(row, "additions") === undefined ? {} : { additions: finite(row, "additions") }),
        ...(finite(row, "deletions") === undefined ? {} : { deletions: finite(row, "deletions") }),
      },
    ]
  })
  return files.length ? files : undefined
}

const SAFE_SUMMARY_TARGET_BYTES = 7 * 1024
const DETAIL_TARGET_BYTES = 3 * 1024
const DETAIL_MAX_STRING_BYTES = 2 * 1024
const DETAIL_MAX_DEPTH = 6
const DETAIL_MAX_ARRAY_ITEMS = 32
const DETAIL_MAX_OBJECT_KEYS = 64
// Invocation admission is mandatory; subsequent attribution is optional.
// Neither is the user-visible tool execution itself.
// The SQLite adapter owns the ONLY safe retry: a rejected native BEGIN before
// any user statement executes. Never replay the whole activity transaction:
// its body, counters and COMMIT may already have run, and a lost COMMIT
// acknowledgement is an unknown outcome, not evidence of rollback. The Core
// activity service serializes each writer on an interruptible FIFO gate, so
// its deadline can preempt queue wait. A native statement or a
// blocked JavaScript event loop can still delay timer enforcement; the typed
// deadline below remains an UNKNOWN attribution outcome, never permission to
// replay non-idempotent user mutations or a possibly committed activity row.
class ActivityDeadlineExceeded extends Error {
  readonly code = "OXP_ACTIVITY_TIMEOUT"
  constructor(mandatory: boolean) {
    super(mandatory
      ? "OXP history admission deadline exceeded; history commit may be unknown"
      : "Optional OXP activity recording deadline exceeded; durable outcome may be unknown")
  }
}
const recordWrite = <A, E, R>(attempt: () => Effect.Effect<A, E, R>, mandatory = false) =>
  attempt().pipe(
    Effect.timeoutOption(mandatory ? OxpAdmissionDiagnostics.ADMISSION_DEADLINE_MS : OxpAdmissionDiagnostics.OPTIONAL_WRITE_DEADLINE_MS),
    Effect.flatMap((outcome) => Option.isSome(outcome)
      ? Effect.succeed(outcome.value)
      : Effect.fail(new ActivityDeadlineExceeded(mandatory))),
  )
const isDeadlineFailure = (squash: unknown) =>
  squash instanceof ActivityDeadlineExceeded ||
  (squash !== null && typeof squash === "object" && (squash as { code?: unknown }).code === "OXP_ACTIVITY_TIMEOUT")
/**
 * Measure one fixed admission phase. The exit is re-raised unchanged so this
 * wrapper cannot change fail-closed behaviour, retries or cancellation.
 */
const timedPhase = <A, E, R>(phase: OxpAdmissionDiagnostics.Phase, effect: () => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const startedAt = performance.now()
    const outcome = yield* Effect.exit(effect())
    const elapsed = performance.now() - startedAt
    OxpAdmissionDiagnostics.observe(phase, elapsed)
    if (Exit.isFailure(outcome)) {
      OxpAdmissionDiagnostics.noteFailure(phase)
    } else if (phase === "activityTransaction" && elapsed > OxpAdmissionDiagnostics.ADMISSION_DEADLINE_MS) {
      // Effect's admission timer cannot preempt an uninterruptible native statement
      // or a blocked JavaScript event loop. A successful late return is real
      // evidence that the nominal bound did not hold; never report it as a
      // timeout because the durable outcome is known.
      OxpAdmissionDiagnostics.increment("lateSuccess")
    }
    if (Exit.isSuccess(outcome)) return outcome.value
    return yield* Effect.failCause(outcome.cause)
  })
const SECRET_KEY =
  /(?:pass(?:word)?|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|access[_-]?key|refresh[_-]?token)/i

function truncateUtf8(value: string, maxBytes: number) {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { value, truncated: false }
  const suffix = "\n… [truncated]"
  const suffixBytes = Buffer.byteLength(suffix, "utf8")
  const body = Buffer.from(value, "utf8")
    .subarray(0, Math.max(0, maxBytes - suffixBytes))
    .toString("utf8")
  return { value: body + suffix, truncated: true }
}

function redactInlineSecrets(value: string) {
  return value
    .replace(/(authorization\s*:\s*bearer\s+)(?:"[^"]*"|'[^']*'|[^\s"';]+)/gi, "$1[redacted]")
    .replace(/(^|\s)((?:--?)(?:token|api[-_]?key|password|secret|credential)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"';]+)/gi, "$1$2[redacted]")
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*=)(?:"[^"]*"|'[^']*'|[^\s"';]+)/g,
      "$1[redacted]",
    )
}

function sanitizedArgv(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  let maskNext = false
  return value.map((entry) => {
    if (typeof entry !== "string") return entry
    if (maskNext) {
      maskNext = false
      return "[redacted]"
    }
    const assignment = /^--?([^=\s]+)(?:=(.*))?$/.exec(entry)
    if (assignment && SECRET_KEY.test(assignment[1]!)) {
      if (assignment[2] === undefined) maskNext = true
      return assignment[2] === undefined ? entry : `${entry.slice(0, entry.indexOf("=") + 1)}[redacted]`
    }
    return redactInlineSecrets(entry)
  })
}

function invocationDetail(value: unknown): OxpActivitySchema.InvocationDetail | undefined {
  if (value === undefined) return
  const seen = new WeakSet<object>()
  let remaining = DETAIL_TARGET_BYTES
  let truncated = false

  const spend = (bytes: number) => {
    remaining = Math.max(0, remaining - bytes)
  }

  const visit = (input: unknown, depth: number, key?: string): unknown => {
    if (remaining <= 0) {
      truncated = true
      return "[truncated]"
    }
    if (input === null || typeof input === "boolean" || typeof input === "number") {
      spend(16)
      return input
    }
    if (typeof input === "bigint") {
      const next = String(input)
      spend(Buffer.byteLength(next, "utf8"))
      return next
    }
    if (typeof input === "string") {
      if (key && SECRET_KEY.test(key)) {
        spend(10)
        return "[redacted]"
      }
      const redacted = redactInlineSecrets(input)
      const limit = Math.max(32, Math.min(DETAIL_MAX_STRING_BYTES, remaining))
      const next = truncateUtf8(redacted, limit)
      truncated ||= next.truncated
      spend(Buffer.byteLength(next.value, "utf8"))
      return next.value
    }
    if (typeof input === "undefined") return undefined
    if (typeof input !== "object") {
      const next = String(input)
      spend(Buffer.byteLength(next, "utf8"))
      return next
    }
    if (depth >= DETAIL_MAX_DEPTH) {
      truncated = true
      spend(16)
      return "[max depth]"
    }
    if (seen.has(input as object)) {
      spend(12)
      return "[circular]"
    }
    seen.add(input as object)

    if (Array.isArray(input)) {
      const source = input.slice(0, DETAIL_MAX_ARRAY_ITEMS)
      if (source.length !== input.length) truncated = true
      return source.map((entry) => visit(entry, depth + 1))
    }

    const result: Record<string, unknown> = {}
    const entries = Object.entries(input as Record<string, unknown>)
    if (entries.length > DETAIL_MAX_OBJECT_KEYS) truncated = true
    for (const [childKey, child] of entries.slice(0, DETAIL_MAX_OBJECT_KEYS)) {
      spend(Buffer.byteLength(childKey, "utf8"))
      const next = SECRET_KEY.test(childKey) ? "[redacted]" : visit(child, depth + 1, childKey)
      if (next !== undefined) result[childKey] = next
      if (remaining <= 0) break
    }
    return result
  }

  const sanitized = visit(value, 0)
  const detail = record(sanitized)
  if (!detail) return
  return truncated ? { ...detail, detailTruncated: true } : detail
}

const REQUEST_DETAIL_KEYS: Readonly<Record<string, readonly string[]>> = {
  read: ["action", "rootID", "path", "offset", "limit", "reads"],
  find: ["action", "rootID", "path", "glob", "grep", "include", "syntax", "maxResults"],
  edit: ["action", "rootID", "path"],
  write: ["action", "rootID", "path"],
  patch: ["action", "rootID", "format", "apply", "showDiff"],
  process: [
    "action",
    "rootID",
    "workdir",
    "command",
    "argv",
    "mode",
    "handle",
    "yieldMs",
    "timeoutMs",
    "offset",
    "maxBytes",
  ],
  git: [
    "action",
    "rootID",
    "workdir",
    "mode",
    "paths",
    "ref",
    "staged",
    "maxBytes",
    "maxCount",
    "contextLines",
    "dryRun",
  ],
  openfork_worker: [
    "action",
    "rootID",
    "workerID",
    "batchID",
    "title",
    "agent",
    "model",
    "expectedModel",
    "timeoutMs",
    "limit",
    "includeArchived",
    "nestedDelegation",
  ],
  openfork_session: [
    "action",
    "sessionID",
    "rootID",
    "parentID",
    "limit",
    "search",
    "roots",
    "includeArchived",
    "beforeMessageID",
    "model",
  ],
  openfork_request: ["action", "sessionID", "rootID", "requestID", "reply"],
  capability: ["action", "namespace", "rootID", "capability"],
  openfork_info: ["action"],
  openfork_batch: ["rootID", "maxConcurrency", "failurePolicy"],
  openai_files: ["action", "rootID", "path", "fileID", "purpose", "limit"],
}

/**
 * Rich activity detail is a tiny presentation projection, never a generic copy
 * of tool arguments. Large/sensitive fields such as prompts, message text,
 * patch/write bodies, capability args and Goal payloads are intentionally absent.
 */
export function requestDetail(input: BeginInput): OxpActivitySchema.InvocationDetail | undefined {
  const args = record(input.args)
  const keys = REQUEST_DETAIL_KEYS[input.tool]
  if (!args || !keys) return
  const projected: Record<string, unknown> = {}
  for (const key of keys) {
    const value = args[key]
    if (value !== undefined) projected[key] = input.tool === "process" && key === "argv" ? sanitizedArgv(value) : value
  }
  if (input.tool === "capability") {
    const operation = capabilityOperation(args)
    if (operation) projected.capabilityOperation = operation
  }
  // The canonical history already retains sanitized submitted child arguments.
  // Keep this compact SQLite fallback content-free.
  if (input.tool === "openfork_batch" && Array.isArray(args.calls)) {
    projected.calls = args.calls.slice(0, 8).flatMap((entry) => {
      const row = record(entry)
      const id = text(row, "id", 40)
      const tool = text(row, "tool", 16)
      if (!id || (tool !== "read" && tool !== "find")) return []
      return [{ id, tool }]
    })
  }
  // Batch worker names are useful for an explicit activity-title refresh, but
  // worker prompts are private conversation content and never enter this
  // detail projection.
  if (input.tool === "openfork_worker" && Array.isArray(args.workers)) {
    const titles = args.workers.slice(0, 16).flatMap((entry) => {
      const title = text(record(entry), "title", 256)
      if (!title || /^oxp delegated worker$/i.test(title)) return []
      return [redactInlineSecrets(title)]
    })
    if (titles.length > 0) projected.workerTitles = titles
  }
  if (Object.keys(projected).length === 0) return
  return invocationDetail({ projection: "safe-request/v1", args: projected })
}

/**
 * Successful OXP calls retain a small, typed receipt alongside the compact
 * timeline summary. This is intentionally NOT a transcript of tool output:
 * output text, source bodies, prompts, diff contents, arbitrary MCP payloads
 * and unknown structured values can contain private data. Keep this projection
 * independent of the full response size and of the UI's current parser.
 */
export function outcomeDetail(input: BeginInput, result: OxpResult.CapabilityResult): OxpActivitySchema.InvocationDetail | undefined {
  const source = record(result.structured)
  const meta = record(result.metadata)
  const metadata: Record<string, unknown> = {}
  const structured: Record<string, unknown> = {}

  const strings = (target: Record<string, unknown>, from: Record<string, unknown> | undefined, keys: readonly string[]) => {
    for (const key of keys) {
      const value = text(from, key, 512)
      if (value !== undefined) target[key] = value
    }
  }
  const numbers = (target: Record<string, unknown>, from: Record<string, unknown> | undefined, keys: readonly string[]) => {
    for (const key of keys) {
      const value = finite(from, key)
      if (value !== undefined) target[key] = value
    }
  }
  const flags = (target: Record<string, unknown>, from: Record<string, unknown> | undefined, keys: readonly string[]) => {
    for (const key of keys) {
      const value = flag(from, key)
      if (value !== undefined) target[key] = value
    }
  }

  switch (input.tool) {
    case "process": {
      const state = meta ?? source
      strings(metadata, state, ["handle", "workdir", "mode", "path"])
      numbers(metadata, state, ["exitCode", "outputBytes", "retainedBytes", "startedAt", "endedAt"])
      flags(metadata, state, ["running", "truncated", "pageTruncated"])
      if (Array.isArray(source?.processes)) {
        structured.processes = source.processes.slice(0, 16).flatMap((entry) => {
          const row = record(entry)
          const handle = text(row, "handle", 256)
          if (!handle) return []
          return [{
            handle,
            ...(text(row, "workdir", 512) ? { workdir: text(row, "workdir", 512) } : {}),
            ...(finite(row, "exitCode") === undefined ? {} : { exitCode: finite(row, "exitCode") }),
            ...(flag(row, "running") === undefined ? {} : { running: flag(row, "running") }),
          }]
        })
      }
      break
    }
    case "find":
      strings(metadata, meta, ["action", "root"])
      numbers(metadata, meta, ["count"])
      flags(metadata, meta, ["truncated"])
      break
    case "read":
      strings(metadata, meta, ["action", "path"])
      numbers(metadata, meta, ["lines", "offset", "entries", "targets"])
      flags(metadata, meta, ["directory", "attachment", "truncated"])
      break
    case "openfork_batch": {
      strings(structured, source, ["batchID", "status"])
      numbers(structured, source, ["elapsedMs", "peakActiveLeaves", "globalConcurrencyCap"])
      const counts: Record<string, unknown> = {}
      numbers(counts, record(source?.summary), ["requested", "started", "succeeded", "failed", "cancelled", "skipped"])
      if (Object.keys(counts).length) structured.summary = counts
      if (Array.isArray(source?.results)) {
        structured.results = source.results.slice(0, 8).flatMap((entry) => {
          const row = record(entry)
          const id = text(row, "id", 40)
          const tool = text(row, "tool", 16)
          const status = text(row, "status", 16)
          if (!id || (tool !== "read" && tool !== "find") || !status) return []
          const receipt: Record<string, unknown> = { id, tool, status }
          numbers(receipt, row, ["durationMs"])
          flags(receipt, row, ["truncated"])
          const errorCode = text(record(row?.error), "code", 128)
          if (errorCode) receipt.errorCode = errorCode
          return [receipt]
        })
      }
      break
    }
    case "edit":
    case "write":
      strings(metadata, meta, ["path", "strategy"])
      numbers(metadata, meta, ["applied"])
      flags(metadata, meta, ["exists", "changed", "diffTruncated"])
      break
    case "patch": {
      strings(metadata, meta, ["format"])
      numbers(metadata, meta, ["fileCount"])
      flags(metadata, meta, ["applied"])
      const files = safePatchFiles(meta?.files)
      if (files) metadata.files = files
      break
    }
    case "git":
      strings(metadata, meta, ["mode", "root", "workdir", "branch", "ref"])
      numbers(metadata, meta, ["exitCode", "files", "additions", "deletions"])
      break
    case "openfork_worker":
    case "openfork_session":
    case "openfork_request": {
      strings(structured, source, ["workerID", "batchID", "sessionID", "requestID", "agent", "title", "status"])
      const model = record(source?.model)
      if (model) {
        const providerID = text(model, "providerID", 256)
        const modelID = text(model, "modelID", 256)
        if (providerID && modelID)
          structured.model = { providerID, modelID, ...(text(model, "variant", 128) ? { variant: text(model, "variant", 128) } : {}) }
      }
      if (input.tool === "openfork_worker" && Array.isArray(source?.workers)) {
        structured.workers = source.workers.slice(0, 12).flatMap((entry) => {
          const row = record(entry)
          const workerID = text(row, "workerID", 256) ?? text(row, "id", 256)
          if (!workerID) return []
          const execution = record(row?.execution)
          return [{
            workerID,
            ...(text(row, "title", 256) ? { title: text(row, "title", 256) } : {}),
            ...(text(row, "agent", 128) ? { agent: text(row, "agent", 128) } : {}),
            ...(flag(row, "archived") === undefined ? {} : { archived: flag(row, "archived") }),
            ...(execution ? {
              execution: {
                ...(flag(execution, "running") === undefined ? {} : { running: flag(execution, "running") }),
                ...(flag(execution, "owned") === undefined ? {} : { owned: flag(execution, "owned") }),
              },
            } : {}),
          }]
        })
      }
      if (input.tool === "openfork_worker" && Array.isArray(source?.batches)) {
        structured.batches = source.batches.slice(0, 12).flatMap((entry) => {
          const row = record(entry)
          const batchID = text(row, "batchID", 256) ?? text(row, "id", 256)
          if (!batchID) return []
          const memberCount = Array.isArray(row?.memberIDs) ? row.memberIDs.length : finite(row, "memberCount")
          return [{
            batchID,
            ...(text(row, "name", 256) ? { name: text(row, "name", 256) } : {}),
            ...(memberCount === undefined ? {} : { memberCount }),
          }]
        })
      }
      // Never snapshot native Session message history or worker prompts.
      break
    }
    case "capability": {
      const namespace = text(meta, "namespace", 64)
      const capability = text(meta, "capability", 512)
      if (namespace === "mcp" && capability && /^[^/\s]{1,255}\/[^/\s]{1,255}$/.test(capability)) {
        metadata.namespace = namespace
        metadata.capability = capability
      } else if (namespace === "openfork" && capability && /^[A-Za-z0-9_.-]{1,128}$/.test(capability)) {
        metadata.namespace = namespace
        metadata.capability = capability
      }
      break
    }
    case "openai_files":
      strings(structured, source, ["action"])
      numbers(structured, source, ["bytes"])
      break
    default:
      // Unknown tools have no vetted persisted output contract.
      break
  }
  if (Object.keys(metadata).length === 0 && Object.keys(structured).length === 0) return
  return invocationDetail({
    projection: "safe-receipt/v1",
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(Object.keys(structured).length > 0 ? { structured } : {}),
  })
}

export function failureDetail(error: OxpError.Error): OxpActivitySchema.InvocationDetail | undefined {
  return invocationDetail({
    error: {
      code: error._tag,
      message: truncateUtf8(redactInlineSecrets(error.message), 1024).value,
      committed: error.metadata?.committed === true,
    },
  })
}

function finishSummary(value: Record<string, unknown>): OxpActivitySchema.SafeSummary | undefined {
  if (Object.keys(value).length === 0) return undefined
  const bytes = (candidate: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(candidate), "utf8")
  if (bytes(value) <= SAFE_SUMMARY_TARGET_BYTES) return value

  // Large multi-file operations can naturally exceed the durable 8 KiB
  // ceiling. Degrade presentation detail deterministically rather than
  // allowing observability to make the real operation look failed.
  const compact = { ...value }
  if (Array.isArray(compact.files)) {
    const files = [...compact.files]
    while (files.length > 1) {
      files.pop()
      compact.files = files
      compact.filesTruncated = true
      if (bytes(compact) <= SAFE_SUMMARY_TARGET_BYTES) return compact
    }
  }

  for (const key of ["path", "pattern", "include", "workdir", "root", "ref"] as const) {
    if (!(key in compact)) continue
    delete compact[key]
    compact.summaryTruncated = true
    if (bytes(compact) <= SAFE_SUMMARY_TARGET_BYTES) return compact
  }

  const minimal: Record<string, unknown> = { summaryTruncated: true }
  for (const key of [
    "continuityMarker",
    "action",
    "kind",
    "format",
    "fileCount",
    "count",
    "workerCount",
    "applied",
    "changed",
    "running",
    "exitCode",
    "outputBytes",
  ] as const) {
    if (value[key] !== undefined) minimal[key] = value[key]
  }
  return minimal
}

/**
 * Persist only the operation-specific, bounded projection the durable activity
 * UI is allowed to render. Raw args/results, prompts, file contents, patch
 * bodies, process output and credentials never cross this boundary.
 */
function losslessRecord(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value === "object" && !Array.isArray(value)) {
    try {
      const roundTripped = JSON.parse(JSON.stringify(value)) as unknown
      if (roundTripped && typeof roundTripped === "object" && !Array.isArray(roundTripped)) return roundTripped as Record<string, unknown>
    } catch { /* fall through */ }
    return { value: String(value) }
  }
  try {
    return { args: JSON.parse(JSON.stringify(value)) as unknown }
  } catch {
    return { args: String(value) }
  }
}

/** Capture the MCP request only once per admission. A previous implementation
 * re-ran the full recursive sanitizer for the request body and separately for
 * each of its two flags; under jumbo OXP calls that tripled synchronous CPU
 * and allocation on the shared sidecar event loop. */
export function resilientRequestCapture(args: unknown) {
  const tracing = EventTrace.active()
  const captureStarted = tracing ? performance.now() : 0
  const transcript = OxpToolTranscript.requestTranscript(args)
  if (tracing) EventTrace.timing("oxp.history.request.sanitize", performance.now() - captureStarted)
  // requestTranscript.args is the sanitized object; lossless JSON round-trip
  // guarantees no getters/cycles escape into the event payload.
  const cloneStarted = tracing ? performance.now() : 0
  const serialized = JSON.stringify(transcript)
  const parsed = JSON.parse(serialized) as Record<string, unknown>
  const innerArgs = record(parsed.args)
  if (tracing) {
    EventTrace.timing("oxp.history.request.clone", performance.now() - cloneStarted)
    EventTrace.sum("oxp.history.request.serializedChars", serialized.length)
  }
  return {
    request: innerArgs ?? losslessRecord(parsed),
    truncated: transcript.capture.truncated,
    redacted: transcript.capture.redacted,
  }
}

export function outcomeTranscriptRecord(
  result: OxpResult.CapabilityResult,
  mcpResponse?: CallToolResult,
): Record<string, unknown> {
  // Capture the result actually delivered to the parent, not just a summary
  // assembled before OXP adds MCP content, metadata or continuation text.
  // The transcript sanitizer retains ordered text and unfamiliar structured
  // fields but replaces binary media with descriptors (never raw base64).
  const response: CallToolResult = mcpResponse ?? {
    content: [{ type: "text", text: result.output }, ...(result.mediaContent ?? [])],
    structuredContent: {
      output: result.output,
      ...(result.structured === undefined ? {} : { data: result.structured }),
      ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
      ...(result.mutation === undefined ? {} : { mutation: result.mutation }),
      ...(result.attachments?.length ? { attachments: result.attachments } : {}),
    },
  }
  return OxpToolTranscript.outcomeTranscript(response) as unknown as Record<string, unknown>
}
export function safeSummary(
  input: BeginInput,
  result?: OxpResult.CapabilityResult,
): OxpActivitySchema.SafeSummary | undefined {
  const args = record(input.args)
  const metadata = record(result?.metadata)
  const structured = record(result?.structured)
  const base: Record<string, unknown> = input.continuityMarker ? { continuityMarker: input.continuityMarker } : {}
  const action = text(args, "action", 256)
  if (action) base.action = action

  if (input.tool === "openfork_batch") {
    // No child content or search terms in the eager timeline projection.
    const calls = Array.isArray(args?.calls) ? args.calls.slice(0, 8) : []
    if (calls.length) {
      base.batchRequested = calls.length
      base.batchChildren = calls.flatMap((entry) => {
        const row = record(entry)
        const id = text(row, "id", 40)
        const tool = text(row, "tool", 16)
        return id && (tool === "read" || tool === "find") ? [{ id, tool }] : []
      })
    }
    const status = text(structured, "status", 16)
    if (status) base.batchStatus = status
    const counts = record(structured?.summary)
    for (const key of ["requested", "started", "succeeded", "failed", "cancelled", "skipped"] as const) {
      const value = finite(counts, key)
      if (value !== undefined) base["batch" + key.charAt(0).toUpperCase() + key.slice(1)] = value
    }
  } else if (input.tool === "read") {
    const path = text(metadata, "path", 4096)
    if (path) base.path = path
    for (const key of ["lines", "offset", "entries", "targets"] as const) {
      const value = finite(metadata, key)
      if (value !== undefined) base[key] = value
    }
    for (const key of ["directory", "attachment", "truncated"] as const) {
      const value = flag(metadata, key)
      if (value !== undefined) base[key] = value
    }
  } else if (input.tool === "find") {
    const kind = text(metadata, "action", 32)
    const pattern = kind === "glob" ? text(args, "glob", 2048) : text(args, "grep", 2048)
    const include = text(args, "include", 2048)
    const root = text(metadata, "root", 128)
    if (kind) base.kind = kind
    if (pattern) base.pattern = pattern
    if (include) base.include = include
    if (root) base.root = root
    const count = finite(metadata, "count")
    if (count !== undefined) base.count = count
    const truncated = flag(metadata, "truncated")
    if (truncated !== undefined) base.truncated = truncated
  } else if (input.tool === "edit" || input.tool === "write") {
    const path = text(metadata, "path", 4096)
    if (path) {
      const counts = diffCounts(metadata?.diff)
      base.files = [
        {
          path,
          type: input.tool === "write" && flag(metadata, "exists") === false ? "add" : "update",
          ...counts,
        },
      ]
    }
    const strategy = text(metadata, "strategy", 64)
    if (strategy) base.strategy = strategy
    const applied = finite(metadata, "applied")
    if (applied !== undefined) base.applied = applied
    const changed = flag(metadata, "changed")
    if (changed !== undefined) base.changed = changed
  } else if (input.tool === "patch") {
    const files = safePatchFiles(metadata?.files)
    if (files) base.files = files
    const format = text(metadata, "format", 32)
    if (format) base.format = format
    const fileCount = finite(metadata, "fileCount")
    if (fileCount !== undefined) base.fileCount = fileCount
    const applied = flag(metadata, "applied")
    if (applied !== undefined) base.applied = applied
  } else if (input.tool === "process") {
    for (const key of ["handle", "workdir", "mode"] as const) {
      const value = text(metadata ?? structured, key, key === "workdir" ? 4096 : 128)
      if (value) base[key] = value
    }
    for (const key of ["exitCode", "outputBytes", "retainedBytes"] as const) {
      const value = finite(metadata ?? structured, key)
      if (value !== undefined) base[key] = value
    }
    for (const key of ["running", "truncated", "pageTruncated"] as const) {
      const value = flag(metadata ?? structured, key)
      if (value !== undefined) base[key] = value
    }
  } else if (input.tool === "git") {
    for (const key of ["root", "workdir", "mode", "branch", "ref"] as const) {
      const value = text(metadata, key, 4096)
      if (value) base[key] = value
    }
    for (const key of ["files", "additions", "deletions"] as const) {
      const value = finite(metadata, key)
      if (value !== undefined) base[key] = value
    }
  } else if (input.tool === "openfork_worker") {
    for (const key of ["workerID", "batchID", "agent"] as const) {
      const value = text(args, key, 512) ?? text(structured, key, 512)
      if (value) base[key] = value
    }
    const model = record(args?.model) ?? record(structured?.model)
    if (model) {
      const providerID = text(model, "providerID", 256)
      const modelID = text(model, "modelID", 256)
      const variant = text(model, "variant", 256)
      if (providerID && modelID) base.model = { providerID, modelID, ...(variant ? { variant } : {}) }
    }
    if (Array.isArray(args?.workers)) base.workerCount = Math.min(args.workers.length, 16)
    if (Array.isArray(structured?.workerIDs)) base.workerCount = Math.min(structured.workerIDs.length, 100)
  } else if (input.tool === "openfork_session" || input.tool === "openfork_request") {
    for (const key of ["sessionID", "requestID"] as const) {
      const value = text(args, key, 512) ?? text(structured, key, 512)
      if (value) base[key] = value
    }
    const agent = text(args, "agent", 256) ?? text(structured, "agent", 256)
    if (agent) base.agent = agent
    const model = record(args?.model) ?? record(structured?.model)
    if (model) {
      const providerID = text(model, "providerID", 256)
      const modelID = text(model, "modelID", 256)
      const variant = text(model, "variant", 256)
      if (providerID && modelID) base.model = { providerID, modelID, ...(variant ? { variant } : {}) }
    }
  } else if (input.tool === "capability") {
    const namespace = text(args, "namespace", 64) ?? (args?.namespace === undefined ? "openfork" : undefined)
    const capability = text(args, "capability", 512)
    const canonicalNamespace = text(metadata, "namespace", 64)
    const canonicalCapability = text(metadata, "capability", 512)
    if (
      canonicalNamespace === "mcp" &&
      canonicalCapability &&
      /^[^/\s]{1,255}\/[^/\s]{1,255}$/.test(canonicalCapability)
    ) {
      // External MCP selectors are caller-controlled. Persist only the
      // capability broker's canonical server/tool identity after execution.
      base.namespace = canonicalNamespace
      base.capability = canonicalCapability
    } else if (namespace === "openfork" && knownCapabilityID(capability)) {
      // OpenFork capability identifiers are a closed structural namespace;
      // arguments/results remain excluded from the durable activity record.
      base.namespace = namespace
      base.capability = capability
    }
    // Describes the submitted operation, not whether it executed.
    const operation = capabilityOperation(args)
    if (operation) base.capabilityOperation = operation
    if (action === "list" && (namespace === "openfork" || namespace === "mcp")) {
      base.namespace = namespace
      const count = finite(metadata, "count")
      if (count !== undefined && Number.isSafeInteger(count) && count >= 0) base.capabilityCount = count
    }
  } else if (input.tool === "openfork_info") {
    // action is already included in base
  } else if (input.tool === "openai_files") {
    const resultAction = text(structured, "action", 64) ?? text(metadata, "action", 64)
    if (resultAction) base.action = resultAction
    const bytes = finite(structured, "bytes") ?? finite(metadata, "bytes")
    if (bytes !== undefined) base.bytes = bytes
  }

  return finishSummary(base)
}

export function plane(tool: string): OxpActivitySchema.Plane {
  if (tool === "openfork_session" || tool === "openfork_request") return "supervision"
  if (tool === "openfork_worker") return "delegation"
  return "augmentation"
}

export function status(error: OxpError.Error): Exclude<OxpActivitySchema.Status, "running"> {
  if (error._tag === "OXP_CANCELLED") {
    return error.metadata?.committed === true ? "cancelled_after_commit" : "cancelled_before_commit"
  }
  if (error._tag === "OXP_AUTH_DENIED" || error._tag === "OXP_AUTH_REVOKED" || error._tag === "OXP_PATH_ESCAPE")
    return "denied"
  if (error._tag === "OXP_CONFLICT" || error._tag === "OXP_ROOT_CHANGED") return "conflict"
  if (error._tag === "OXP_AMBIGUOUS_EXTERNAL_RESULT") return "ambiguous_external_result"
  return "failed"
}

type Link = {
  readonly kind: OxpActivitySchema.LinkKind
  readonly ref: string
  readonly relation: string
  readonly label?: string
}

export function inputLinks(tool: string, args: unknown, rootAlias?: string): Link[] {
  const source = record(args)
  if (!source) return []
  const links: Link[] = []
  const rootID = text(source, "rootID", 128)
  if (rootID)
    links.push({
      kind: "root",
      ref: rootID,
      relation: "target",
      ...(rootAlias ? { label: rootAlias } : {}),
    })
  const sessionID = text(source, "sessionID")
  if (sessionID && (tool === "openfork_session" || tool === "openfork_request")) {
    links.push({ kind: "session", ref: sessionID, relation: "target" })
  }
  if (tool === "openfork_worker") {
    const workerID = text(source, "workerID")
    if (workerID)
      links.push({
        kind: "worker_session",
        ref: workerID,
        relation: "target",
      })
    const batchID = text(source, "batchID")
    if (batchID)
      links.push({
        kind: "worker_group",
        ref: batchID,
        relation: "target",
      })
  }
  if (tool === "process") {
    const handle = text(source, "handle")
    if (handle) links.push({ kind: "process", ref: handle, relation: "target" })
  }
  return links
}

export function resultLinks(
  tool: string,
  action: string | undefined,
  args: unknown,
  result: OxpResult.CapabilityResult,
): Link[] {
  const source = record(result.structured)
  const metadata = record(result.metadata)
  const links: Link[] = []
  const input = record(args)
  const namespace = text(input, "namespace", 64) ?? "openfork"
  const capability = text(input, "capability", 512)

  if (tool === "capability" && action === "call" && namespace === "mcp" && metadata?.namespace === "mcp") {
    const canonical = text(metadata, "capability", 512)
    if (canonical && /^[^/\s]{1,255}\/[^/\s]{1,255}$/.test(canonical))
      links.push({
        kind: "external_mcp",
        ref: canonical,
        relation: "called",
      })
  }

  if (
    source &&
    tool === "capability" &&
    action === "call" &&
    namespace === "openfork" &&
    capability === "schedule.create"
  ) {
    const taskID = text(source, "taskID", 512)
    if (taskID)
      links.push({
        kind: "scheduled_task",
        ref: taskID,
        relation: source.created === true ? "created" : "observed",
      })
  }

  if (
    source &&
    (tool === "openai_files" ||
      (tool === "capability" && action === "call" && namespace === "openfork" && capability === "file.transfer"))
  ) {
    const transferAction = text(source, "action", 64)
    const file = record(source.file)
    const fileRef = text(source, "source_file_id", 512) ?? text(file, "id", 512)
    if (fileRef && transferAction && transferAction !== "list_openai_files") {
      const relation =
        transferAction === "upload_openai_file"
          ? "created"
          : transferAction === "get_openai_file"
            ? "observed"
            : "transferred"
      links.push({
        kind: "file_transfer",
        ref: fileRef,
        relation,
      })
    }
  }

  if (source && tool === "openfork_session") {
    const sessionID = text(source, "sessionID")
    if (sessionID) links.push({ kind: "session", ref: sessionID, relation: "observed" })
  }
  if (source && tool === "openfork_worker") {
    const workerID = text(source, "workerID")
    if (workerID) {
      links.push({
        kind: "worker_session",
        ref: workerID,
        relation: action === "start" ? "created" : "observed",
      })
    }
    const batchID = text(source, "batchID")
    if (batchID)
      links.push({
        kind: "worker_group",
        ref: batchID,
        relation: action === "batch_start" ? "created" : "observed",
      })
    const workerIDs = source.workerIDs
    if (Array.isArray(workerIDs)) {
      for (const value of workerIDs) {
        if (typeof value !== "string" || Buffer.byteLength(value) > 512) continue
        links.push({
          kind: "worker_session",
          ref: value,
          relation: action === "batch_start" ? "created" : "observed",
        })
      }
    }
  }
  if (source && tool === "process") {
    const handle = text(source, "handle")
    if (handle)
      links.push({
        kind: "process",
        ref: handle,
        relation: action === "start" ? "created" : "observed",
      })
  }
  return links
}

export function errorLinks(tool: string, error: OxpError.Error): Link[] {
  const metadata = error.metadata
  if (!metadata) return []
  const source = metadata as Readonly<Record<string, unknown>>
  const links: Link[] = []
  if (tool === "openfork_worker") {
    const workerID = text(source as Record<string, unknown>, "workerID")
    if (workerID)
      links.push({
        kind: "worker_session",
        ref: workerID,
        relation: error.metadata?.committed === true ? "created" : "observed",
      })
    const batchID = text(source as Record<string, unknown>, "batchID")
    if (batchID)
      links.push({
        kind: "worker_group",
        ref: batchID,
        relation: error.metadata?.committed === true ? "created" : "observed",
      })
  }
  return links
}

function recoverableHostRun(value: string): RuntimeOwner.ID | undefined {
  return value.startsWith("runtime-owner:") ? (value as RuntimeOwner.ID) : undefined
}

  const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const events = yield* EventV2.Service
    const scope = yield* Effect.scope
    const identity = yield* OxpActivityIdentity.Service
    const config = yield* OxpConfig.Service
    const _global = yield* Global.Service
    void _global
    const runtime = yield* RuntimeOwner.Service
    const retention = yield* runtime.retain.pipe(
      Effect.map((value) => value as RuntimeOwner.Retention | undefined),
      Effect.catchCause((cause) =>
        Effect.logWarning("OXP activity host liveness retention failed", {
          hostRunID: runtime.id,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    )
    const hostRunID = runtime.id

    // Recovery is conservative by construction. A different host generation is
    // never sufficient evidence by itself: only RuntimeOwner's local ESRCH proof
    // permits us to declare that generation unable to observe a terminal result.
    // Legacy/random host ids and remote/unknown owners remain running rather than
    // being rewritten from insufficient evidence.
    yield* Effect.gen(function* () {
      const candidates = yield* activity.runningHostRuns()
      const proven = yield* Effect.forEach(
        candidates,
        (candidate) =>
          Effect.gen(function* () {
            if (candidate === hostRunID) return undefined
            const ownerID = recoverableHostRun(candidate)
            if (!ownerID) return undefined
            return (yield* runtime.proveLocalDeath(ownerID)) === "dead" ? candidate : undefined
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("OXP activity host death proof failed", { cause }).pipe(Effect.as(undefined)),
            ),
          ),
        // RuntimeOwner proofs are read-only and independent. Keep database
        // interruption writes serialized so historical recovery does not create
        // its own SQLite writer contention during OXP activation.
        { concurrency: 4 },
      )
      for (const candidate of proven) {
        if (candidate !== undefined) yield* activity.interruptHostRun(candidate)
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("OXP activity dead-host recovery failed", { cause })))

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        // On graceful host teardown, any span that is still running has no
        // terminal observation from this host. Marking it interrupted is
        // intentionally weaker than rollback and preserves mutation flags.
        yield* activity.interruptHostRun(hostRunID)
      }).pipe(
        retention ? Effect.ensuring(retention.release) : (effect) => effect,
        Effect.catchCause((cause) =>
          Effect.logWarning("OXP activity graceful host settlement failed", {
            hostRunID,
            cause,
          }),
        ),
      ),
    )

    const linkAll = (invocationID: OxpActivitySchema.InvocationID, links: readonly Link[]) => {
      if (links.length === 0) return Effect.void
      // Production Core inserts an invocation's links in one atomic statement.
      // Retain the legacy per-link fallback for partial mocked Core services in
      // integration tests and transitional runtimes.
      if (typeof activity.linkMany === "function") {
        // The Core statement is capped at 64 rows to bound SQL parameters and
        // writer hold time. Large worker batches must not silently lose all
        // lineage because the recorder forwarded >64 links in one call.
        // Isolate each atomic page: one busy page cannot suppress later pages.
        return Effect.gen(function* () {
          for (let offset = 0; offset < links.length; offset += 64) {
            const page = links.slice(offset, offset + 64).map((link) => ({ invocationID, ...link }))
            yield* recordWrite(() => activity.linkMany(page)).pipe(
              Effect.catchCause((cause) => Effect.sync(() => {
                try {
                  OxpDiagnostics.record({
                    cause: Cause.squash(cause),
                    phase: "activity_recording",
                    activityOperation: "link",
                    surfaceFingerprint: OxpSurface.FINGERPRINT,
                  })
                } catch {
                  // Optional diagnostics never replace execution or settlement.
                }
              })),
            )
          }
        })
      }
      return Effect.forEach(
        links,
        (link) => recordWrite(() => activity.link({ invocationID, ...link })).pipe(
          Effect.catchCause((cause) => Effect.sync(() => {
            // Optional attribution failures never replace a tool outcome.
            // Record only the fixed operation enum, never link refs or SQL.
            OxpDiagnostics.record({
              cause: Cause.squash(cause),
              phase: "activity_recording",
              activityOperation: "link",
              surfaceFingerprint: OxpSurface.FINGERPRINT,
            })
          })),
        ),
        // SQLite has one writer. A single invocation's unbounded concurrent
        // activity links only compete for that lock; ordered writes also make
        // partial link admission predictable and avoid internal busy storms.
        // Link failures remain optional attribution, never a tool failure.
        { discard: true, concurrency: 1 },
      )
    }

    const settleFailedBeginOnce = (handle: Handle) =>
      recordWrite(() =>
        activity.settle({
          invocationID: handle.invocationID,
          status: "failed",
          errorCode: "OXP_HISTORY_UNAVAILABLE",
          mutationAttempted: false,
          mutationCommitted: false,
        }),
      )

    // A held writer can make the immediate compensation fail even though the
    // exact invocation was committed and no tool was dispatched. Keep retrying
    // only that exact invocation while this host remains alive. The retry is
    // scoped to the recorder service and is interrupted on shutdown; crash
    // recovery remains the dead-host path. Never sweep by age or status alone.
    const retryFailedBegin = (handle: Handle, input: BeginInput) =>
      Effect.gen(function* () {
        let delay = 250
        // Cover a 15s+ writer hold without turning this into an unbounded
        // background workload. A longer hold falls back to dead-host recovery
        // after restart; this host never guesses that a live tool is dead.
        for (let attempt = 0; attempt < 8; attempt++) {
          yield* Effect.sleep(delay)
          const settled = yield* settleFailedBeginOnce(handle).pipe(
            Effect.catchCause((cause) => {
              reportFailure(cause, input, "settle")
              return Effect.succeed(false)
            }),
          )
          if (settled) return
          delay = Math.min(delay * 2, 8_000)
        }
      })

    const settleFailedBegin = (handle: Handle, input: BeginInput) =>
      settleFailedBeginOnce(handle).pipe(
        // Compensation is best-effort. The original history failure remains the
        // caller-visible result; a failed immediate compensation schedules a
        // scoped exact-invocation retry.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            reportFailure(cause, input, "settle")
            yield* retryFailedBegin(handle, input).pipe(Effect.forkIn(scope, { startImmediately: true }))
          }),
        ),
      )

    const beginRaw = Effect.fn("OxpActivityRecorder.beginRaw")(function* (rawInput: BeginInput) {
      const input = historyInput(rawInput)
      const prepareAt = performance.now()
      const args = record(input.args)
      const rootID = text(args, "rootID", 128)
      const action = text(args, "action", 256)
      const rootAlias = rootID ? (yield* config.get()).roots.find((root) => root.id === rootID)?.alias : undefined
      const summary = safeSummary(input)
      const detail = requestDetail(input)
      const requestChars = requestContextChars(input.args)
      const initialLinks = inputLinks(input.tool, input.args, rootAlias)
      const contextRequest =
        requestChars === undefined
          ? {}
          : {
              contextRequest: {
                chars: requestChars,
                source: "observed_boundary" as const,
                schema: BOUNDARY_CONTEXT_SCHEMA,
              },
            }
      OxpAdmissionDiagnostics.observe("prepare", performance.now() - prepareAt)
      const admitHistory = (handle: Handle, turnKind: "attributed" | "unattributed") =>
        timedPhase("historyAdmission", () => {
          const captured = resilientRequestCapture(input.args)
          return OxpHistoryRecorder.admit(events, {
            activityID: handle.activityID,
            invocationID: handle.invocationID,
            hostRunID,
            ...(input.observedEpoch === undefined ? {} : { observedEpoch: input.observedEpoch }),
            plane: plane(input.tool),
            tool: input.tool,
            ...(action === undefined ? {} : { action }),
            ...(rootID === undefined ? {} : { rootID }),
            ...(rootAlias === undefined ? {} : { rootAlias }),
            request: captured.request,
            turnKind,
            ...(captured.truncated ? { truncated: true } : {}),
            ...(captured.redacted ? { redacted: true } : {}),
          })
        },
        ).pipe(
          // The invocation row is committed before history admission. If the
          // mandatory history write fails, no tool will be dispatched; settle
          // the already-created invocation so it cannot remain `running`
          // forever. Preserve the original failure even if compensation fails.
          Effect.catchCause((cause) =>
            settleFailedBegin(handle, input).pipe(
              Effect.andThen(Effect.failCause(cause)),
            ),
          ),
        )
      if (!input.parentCorrelation) {
        const started = yield* timedPhase("activityTransaction", () =>
          recordWrite(() =>
            activity.beginUnattributed({
              hostRunID,
              observedEpoch: input.observedEpoch,
              plane: plane(input.tool),
              tool: input.tool,
              action,
              rootID,
              rootAlias,
              ...(summary ? { summary } : {}),
              ...(detail ? { detail } : {}),
              ...contextRequest,
              ...(activity.atomicInitialLinks === true && initialLinks.length <= 64 ? { initialLinks } : {}),
            }), true,
          ),
        )
        if (activity.atomicInitialLinks !== true || initialLinks.length > 64)
          yield* timedPhase("links", () => linkAll(started.invocationID, initialLinks))
        yield* admitHistory(started, "unattributed")
        return {
          activityID: started.activityID,
          invocationID: started.invocationID,
        } satisfies Handle
      }
      const correlation = yield* identity.pseudonymize(input.parentCorrelation).pipe(
        Effect.catchIf(
          (error) => error._tag === "OXP_DEPENDENCY_UNAVAILABLE",
          () =>
            timedPhase("activityTransaction", () =>
              recordWrite(() =>
                activity.beginUnattributed({
                  hostRunID,
                  observedEpoch: input.observedEpoch,
                  plane: plane(input.tool),
                  tool: input.tool,
                  action,
                  rootID,
                  rootAlias,
                  ...(summary ? { summary } : {}),
                  ...(detail ? { detail } : {}),
                  ...contextRequest,
                  ...(activity.atomicInitialLinks === true && initialLinks.length <= 64 ? { initialLinks } : {}),
                }), true,
              ),
            )
              .pipe(
                Effect.flatMap((started) =>
                  Effect.gen(function* () {
                    if (activity.atomicInitialLinks !== true || initialLinks.length > 64)
                      yield* timedPhase("links", () => linkAll(started.invocationID, initialLinks))
                    yield* admitHistory(started, "unattributed")
                    return {
                      activityID: started.activityID,
                      invocationID: started.invocationID,
                    } satisfies Handle
                  }),
                ),
              ),
        ),
      )
      if ("activityID" in correlation) {
        return correlation
      }
      // The production Core owner can insert initial lineage in the same
      // transaction as the invocation. Older/mocked services retain the
      // per-link compatibility path rather than silently losing links.
      const inlineLinks =
        initialLinks.length <= 64 && activity.atomicInitialLinks === true && typeof activity.beginWithLinks === "function"
      const beginInput = {
        correlation,
        hostRunID,
        observedEpoch: input.observedEpoch,
        plane: plane(input.tool),
        tool: input.tool,
        action,
        rootID,
        rootAlias,
        ...(summary ? { summary } : {}),
        ...(detail ? { detail } : {}),
        ...contextRequest,
      }
      const started = yield* timedPhase("activityTransaction", () =>
        recordWrite(() =>
          inlineLinks
            ? activity.beginWithLinks({ ...beginInput, initialLinks })
            : activity.begin(beginInput), true,
        ),
      )
      if (!inlineLinks) yield* timedPhase("links", () => linkAll(started.invocationID, initialLinks))
      yield* admitHistory(started, "attributed")
      return {
        activityID: started.activityID,
        invocationID: started.invocationID,
      } satisfies Handle
    })

    const begin: Interface["begin"] = (input) => {
      const startedAt = performance.now()
      OxpAdmissionDiagnostics.increment("beginCalls")
      return beginRaw(input).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            // This is the exact caller-visible begin span the OXP server
            // observes. Sub-phase histograms explain it without changing it.
            OxpAdmissionDiagnostics.observe("beginTotal", performance.now() - startedAt)
            if (Exit.isSuccess(exit)) {
              OxpAdmissionDiagnostics.increment("beginSuccess")
              return
            }
            OxpAdmissionDiagnostics.increment("beginFailure")
            if (isDeadlineFailure(Cause.squash(exit.cause))) {
              OxpAdmissionDiagnostics.increment("deadlineExceeded")
            }
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const squash = Cause.squash(cause)
            reportFailure(cause, input, "begin")
            return yield* new OxpError.HistoryUnavailable({
              detail: `OXP tool was not dispatched: ${boundHistoryDetail(squash)}`.slice(0, 1024),
              metadata: {
                dispatchAttempted: false,
                transientContention: isDeadlineFailure(squash) || isSqliteBusy(squash),
              },
            })
          }),
        ),
      )
    }

    const success = (handle: Handle | undefined, input: BeginInput, result: OxpResult.CapabilityResult, resultContextChars?: number, mcpResponse?: CallToolResult) => {
      if (!handle) return Effect.void
      const sensitive = isClipboardCall(input.tool, input.args)
      const safeInput = historyInput(input)
      const args = record(safeInput.args)
      const action = text(args, "action", 256)
      const startedAt = performance.now()
      OxpAdmissionDiagnostics.increment("settleCalls")
      return Effect.suspend(() => {
        let optionalSettlementFailed = false
        return Effect.gen(function* () {
          if (!sensitive) yield* linkAll(handle.invocationID, resultLinks(input.tool, action, input.args, result))
          yield* recordWrite(() => activity.settle({
            invocationID: handle.invocationID,
            status: result.mutation?.committed ? "committed" : "success",
            mutationAttempted: result.mutation?.attempted ?? false,
            mutationCommitted: result.mutation?.committed ?? false,
            summary: sensitive ? undefined : safeSummary(safeInput, result),
            detail: sensitive ? undefined : outcomeDetail(safeInput, result),
            ...(resultContextChars === undefined
              ? {}
              : {
                  contextResult: {
                    chars: resultContextChars,
                    source: "observed_boundary" as const,
                    schema: BOUNDARY_CONTEXT_SCHEMA,
                  },
                }),
          })).pipe(
            // Optional attribution must not gate canonical history settlement.
            // Interruption still stops this flow instead of forcing another write.
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.sync(() => {
                optionalSettlementFailed = true
                reportFailure(cause, input, "settle")
              }),
            ),
          )
          const outcomeRecord = sensitive ? historyOutcome() : outcomeTranscriptRecord(result, mcpResponse)
          const captured = record(outcomeRecord.capture)
          let payloadAvailable = !sensitive
          if (payloadAvailable) {
            try {
              if (JSON.stringify(outcomeRecord).length === 0) payloadAvailable = false
            } catch {
              payloadAvailable = false
            }
          }
          yield* OxpHistoryRecorder.settle(events, {
            activityID: handle.activityID,
            invocationID: handle.invocationID,
            status: result.mutation?.committed ? "committed" : "success",
            ...(result.mutation ? { mutationAttempted: result.mutation.attempted, mutationCommitted: result.mutation.committed } : {}),
            ...(payloadAvailable ? { outcome: outcomeRecord } : {}),
            payloadState: payloadAvailable ? "inline" : "unavailable",
            ...(captured?.truncated === true ? { truncated: true } : {}),
            ...(captured?.redacted === true ? { redacted: true } : {}),
            ...(typeof captured?.mediaOmitted === "number" && captured.mediaOmitted > 0
              ? { mediaOmitted: captured.mediaOmitted }
              : {}),
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => reportFailure(cause, input, "settle")).pipe(
                Effect.andThen(
                  OxpHistoryRecorder.settle(events, {
                    activityID: handle.activityID,
                    invocationID: handle.invocationID,
                    status: result.mutation?.committed ? "committed" : "success",
                    ...(result.mutation ? { mutationAttempted: result.mutation.attempted, mutationCommitted: result.mutation.committed } : {}),
                    outcome: {},
                    payloadState: "unavailable",
                  }).pipe(Effect.catchCause(() => Effect.void)),
                ),
              ),
            ),
          )
        }).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              OxpAdmissionDiagnostics.observe("settleTotal", performance.now() - startedAt)
              if (optionalSettlementFailed || Exit.isFailure(exit)) OxpAdmissionDiagnostics.increment("settleFailure")
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.sync(() => reportFailure(cause, input, "settle")),
          ),
        )
      })
    }

    const failure = (handle: Handle | undefined, input: BeginInput, error: OxpError.Error, resultContextChars?: number, mcpResponse?: CallToolResult) => {
      if (!handle) return Effect.void
      const sensitive = isClipboardCall(input.tool, input.args)
      const startedAt = performance.now()
      OxpAdmissionDiagnostics.increment("settleCalls")
      return Effect.suspend(() => {
        let optionalSettlementFailed = false
        return Effect.gen(function* () {
          void mcpResponse
          if (!sensitive) yield* linkAll(handle.invocationID, errorLinks(input.tool, error))
          const committed = error.metadata?.committed === true
          const settledStatus = status(error)
          yield* recordWrite(() => activity.settle({
            invocationID: handle.invocationID,
            status: settledStatus,
            errorCode: error._tag,
            mutationAttempted: committed,
            mutationCommitted: committed,
            summary: sensitive ? undefined : safeSummary(input),
            detail: sensitive ? undefined : failureDetail(error),
            ...(resultContextChars === undefined
              ? {}
              : {
                  contextResult: {
                    chars: resultContextChars,
                    source: "observed_boundary" as const,
                    schema: BOUNDARY_CONTEXT_SCHEMA,
                  },
                }),
          })).pipe(
            // Optional attribution must not gate canonical history settlement.
            // Interruption still stops this flow instead of forcing another write.
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.sync(() => {
                optionalSettlementFailed = true
                reportFailure(cause, input, "settle")
              }),
            ),
          )
          const failureOutcome = sensitive ? historyOutcome() : losslessRecord({ error: { code: error._tag, message: error.message } })
          yield* OxpHistoryRecorder.settle(events, {
            activityID: handle.activityID,
            invocationID: handle.invocationID,
            status: settledStatus as "success" | "committed" | "cancelled_before_commit" | "cancelled_after_commit" | "denied" | "conflict" | "failed" | "ambiguous_external_result" | "interrupted",
            errorCode: error._tag,
            mutationAttempted: committed,
            mutationCommitted: committed,
            ...(sensitive ? {} : { outcome: failureOutcome }),
            payloadState: sensitive ? "unavailable" : "inline",
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => reportFailure(cause, input, "settle")).pipe(
                Effect.andThen(
                  OxpHistoryRecorder.settle(events, {
                    activityID: handle.activityID,
                    invocationID: handle.invocationID,
                    status: settledStatus as "success" | "committed" | "cancelled_before_commit" | "cancelled_after_commit" | "denied" | "conflict" | "failed" | "ambiguous_external_result" | "interrupted",
                    errorCode: error._tag,
                    mutationAttempted: committed,
                    mutationCommitted: committed,
                    outcome: {},
                    payloadState: "unavailable",
                  }).pipe(Effect.catchCause(() => Effect.void)),
                ),
              ),
            ),
          )
        }).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              OxpAdmissionDiagnostics.observe("settleTotal", performance.now() - startedAt)
              if (optionalSettlementFailed || Exit.isFailure(exit)) OxpAdmissionDiagnostics.increment("settleFailure")
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.sync(() => reportFailure(cause, input, "settle")),
          ),
        )
      })
    }

    const registerSession: Interface["registerSession"] = (input) => {
      if (!input.parentCorrelation) return Effect.succeed({ persisted: false })
      return identity.pseudonymize(input.parentCorrelation).pipe(
        Effect.flatMap((correlation) =>
          recordWrite(() => activity.registerSession({ correlation, ...(input.title !== undefined ? { title: input.title } : {}) })),
        ),
        Effect.map((result) => ({ persisted: true, activityID: result.activityID, created: result.created })),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            try {
              OxpDiagnostics.record({
                cause: Cause.squash(cause),
                phase: "activity_recording",
                activityOperation: "registerSession",
                tool: "openfork_info",
                action: "status",
                surfaceFingerprint: OxpSurface.FINGERPRINT,
              })
            } catch {
              // Attribution persistence is observability; never fail the call.
            }
            return { persisted: false }
          }),
        ),
      )
    }

    const resolveSession: Interface["resolveSession"] = (input) => {
      if (!input.parentCorrelation) return Effect.succeed(undefined)
      return identity.pseudonymize(input.parentCorrelation).pipe(
        Effect.flatMap((correlation) =>
          activity.sessionTitle(correlation).pipe(
            // A transient title-read failure must not erase the session identity
            // and accidentally merge workers into the legacy shared group.
            Effect.catchCause(() => Effect.succeed(undefined)),
            Effect.map((title) => ({ ref: correlation.digest, ...(title ? { title } : {}) })),
          ),
        ),
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
    }

    return Service.of({ begin, success, failure, registerSession, resolveSession })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [OxpActivity.node, OxpActivityIdentity.node, OxpConfig.node, RuntimeOwner.node, Global.node, EventV2.node],
})

export * as OxpActivityRecorder from "./activity-recorder"
