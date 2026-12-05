import { randomUUID } from "node:crypto"
import { Effect, Schema } from "effect"
import { ToolOutputProjection } from "@opencode-ai/core/tool-output-projection"
import { AppProcess } from "@opencode-ai/core/process"
import { OxpAuthority } from "./authority"
import { OxpError } from "./error"
import { OxpFind } from "./find"
import { OxpRead } from "./read"
import { OxpReadFanout } from "./read-fanout"
import { OxpResult } from "./result"
import { OxpSchema } from "./schema"
import { windowRecovery } from "./window-recovery"

/**
 * OXP-only, statically read-only orchestration. This is not the delegated-worker
 * batch, a native Session, Code Mode, or an authority-bypassing tool gateway.
 * The real read/find leaves remain the single owners of execution and egress.
 */
const MAX_CALLS = 8
const MAX_REQUEST_BYTES = 16 * 1024
const CHILD_OUTPUT_BYTES = 24 * 1024
const CHILD_OUTPUT_LINES = 160
const PARENT_OUTPUT_BYTES = 112 * 1024
const PARENT_ENVELOPE_BYTES = 160 * 1024

const CallID = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(40),
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/),
).annotate({ description: "Unique per-batch child ID, used to correlate each result." })
const ReadArgs = Schema.Struct({
  path: Schema.String.annotate({ description: "One approved-root file path; use plain read windows only." }),
  rootID: Schema.optional(OxpSchema.RootID),
  action: Schema.optional(Schema.Literals(["read"])),
  offset: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
}).annotate({ description: "Simple file-window read; child rootID, if supplied, must match the parent." })
const FindArgs = Schema.Struct({
  path: Schema.optional(Schema.String),
  rootID: Schema.optional(OxpSchema.RootID),
  glob: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  grep: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  include: Schema.optional(Schema.String),
  syntax: Schema.optional(Schema.Literals(["literal", "regex"])),
  offset: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 }))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))),
}).annotate({
  description: "Glob filename search, or grep text search (optionally filtered by glob); provide glob or grep.",
})
const Call = Schema.Union([
  Schema.Struct({
    id: CallID,
    tool: Schema.Literals(["read"]),
    args: ReadArgs,
  }),
  Schema.Struct({
    id: CallID,
    tool: Schema.Literals(["find"]),
    args: FindArgs,
  }),
])

export const Parameters = Schema.Struct({
  rootID: OxpSchema.RootID,
  calls: Schema.Array(Call).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_CALLS)),
  maxConcurrency: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
  failurePolicy: Schema.optional(Schema.Literals(["continue", "fail_fast"])),
})
export type Input = typeof Parameters.Type
type Tool = "read" | "find"
type Planned = { readonly id: string; readonly tool: Tool; readonly args: Record<string, unknown> }
type Receipt = {
  id: string
  tool: Tool
  status: "success" | "error" | "cancelled" | "skipped"
  output?: string
  metadata?: Record<string, unknown>
  truncated?: boolean
  retry?: { tool: Tool; args: Record<string, unknown>; reason: string }
  error?: OxpResult.ErrorProjection
  durationMs?: number
}

const ALLOWED: Record<Tool, ReadonlySet<string>> = {
  read: new Set(["path", "rootID", "action", "offset", "limit"]),
  find: new Set(["path", "rootID", "glob", "grep", "include", "syntax", "offset", "limit"]),
}
const ID = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/
const hasOwn = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key)
const invalid = (detail: string) => new OxpError.InvalidArgument({ detail })

/** Pure, whole-batch validation: no sibling can start while another is invalid. */
export function plan(input: Input): readonly Planned[] {
  if (!Array.isArray(input.calls) || input.calls.length < 1 || input.calls.length > MAX_CALLS) {
    throw invalid("OXP batch accepts 1–8 independent children")
  }
  if (
    input.maxConcurrency !== undefined &&
    (!Number.isSafeInteger(input.maxConcurrency) || input.maxConcurrency < 1 || input.maxConcurrency > 8)
  ) {
    throw invalid("OXP batch maxConcurrency must be 1–8")
  }
  const bytes = Buffer.byteLength(JSON.stringify(input), "utf8")
  if (bytes > MAX_REQUEST_BYTES) throw invalid("OXP batch request exceeds 16 KiB")
  const seen = new Set<string>()
  return input.calls.map((item) => {
    if (!ID.test(item.id) || seen.has(item.id)) throw invalid("OXP batch IDs must be distinct short identifier tokens")
    seen.add(item.id)
    if (item.tool !== "read" && item.tool !== "find") throw invalid("OXP batch accepts read/find only")
    const tool: Tool = item.tool as Tool
    const args = item.args
    if (!args || typeof args !== "object" || Array.isArray(args)) throw invalid("Batch child arguments must be objects")
    for (const [key, value] of Object.entries(args)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype" || !ALLOWED[tool].has(key)) {
        throw invalid("Unsupported or unsafe batch child argument")
      }
      if (value !== null && typeof value === "object")
        throw invalid("Batch child arguments must be simple scalar fields")
    }
    if (hasOwn(args, "rootID") && args.rootID !== input.rootID) {
      throw invalid("Batch child rootID conflicts with the explicit batch root")
    }
    if (item.tool === "read") {
      if (typeof args.path !== "string" || !args.path) throw invalid("Batch read requires a non-empty path")
      if (hasOwn(args, "action") && args.action !== "read") throw invalid("Batch read only supports action=read")
    } else if (typeof args.glob !== "string" && typeof args.grep !== "string") {
      throw invalid("Batch find requires glob or grep")
    }
    return { id: item.id, tool, args: { ...args, rootID: input.rootID } }
  })
}

function retryWindow(item: Planned, metadata: Readonly<Record<string, unknown>> | undefined, outerTruncated: boolean): Receipt["retry"] {
  const recovery = windowRecovery(item.tool, item.args, metadata, outerTruncated, 40)
  if (!recovery || recovery.stalled) return undefined
  return {
    tool: item.tool,
    args: { ...item.args, offset: recovery.offset, limit: recovery.limit },
    reason: "Preview incomplete. Retry this window using the direct tool (not the batch); do not skip ahead.",
  }
}

function projectedMetadata(value: Readonly<Record<string, unknown>> | undefined, truncated: boolean, retry: Receipt["retry"]) {
  const result: Record<string, unknown> = {}
  for (const key of ["action", "path", "offset", "lines", "entries", "count", "total", "directory", "truncated", "projectionTruncated", "coverage", "coverageIncomplete", "complete", "hasMore"]) {
    if (value && hasOwn(value, key)) result[key] = value[key]
  }
  const incomplete = truncated || value?.projectionTruncated === true
  if (!incomplete && value && hasOwn(value, "nextOffset")) result.nextOffset = value.nextOffset
  if (!incomplete && value && hasOwn(value, "continuation")) result.continuation = value.continuation
  if (value && hasOwn(value, "lineCountComplete")) result.lineCountComplete = value.lineCountComplete
  if (incomplete) {
    result.truncated = true
    if (typeof result.complete === "boolean") result.complete = false
    if (truncated) result.batchProjectionTruncated = true
    if (retry) {
      result.retryOffset = retry.args.offset
      result.recommendedLimit = retry.args.limit
    } else {
      result.recoveryUnavailable = "Direct leaf already truncated a one-entry window; use another authorized evidence route."
    }
  }
  return Object.keys(result).length ? result : undefined
}

function cancelled(signal: AbortSignal) {
  return AppProcess.waitForAbort(signal).pipe(
    Effect.mapError(() => new OxpError.Cancelled({ detail: "OXP batch leaf cancelled" })),
  )
}

export interface Observer {
  readonly onLeafStart?: () => void
  readonly onReceipt?: (status: Receipt["status"]) => void
}

export function execute(
  input: Input,
  leaf: (
    tool: Tool,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>,
  authority: OxpAuthority.Interface,
  parentSignal: AbortSignal,
  observer?: Observer,
) {
  return Effect.gen(function* () {
    const items = yield* Effect.try({
      try: () => plan(input),
      catch: (cause) => (OxpError.isError(cause) ? cause : invalid("Invalid OXP batch request")),
    })
    // Reuse the canonical leaf decoders before ANY leaf executes. These do not
    // grant authority: each dispatched leaf authorizes again independently.
    yield* Effect.forEach(
      items,
      (item) =>
        (item.tool === "read"
          ? Schema.decodeUnknownEffect(OxpRead.Parameters)(item.args, { onExcessProperty: "error" })
          : Schema.decodeUnknownEffect(OxpFind.Parameters)(item.args, { onExcessProperty: "error" })
        ).pipe(Effect.mapError(() => invalid("Invalid batch child schema for " + item.id))),
      { discard: true, concurrency: 1 },
    )
    const admission = yield* authority.authorize({
      plane: "augmentation",
      operation: "read",
      phase: "read",
      rootID: input.rootID,
    })
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (parentSignal.aborted) controller.abort()
    else parentSignal.addEventListener("abort", onAbort, { once: true })
    const failFast = input.failurePolicy === "fail_fast"
    let stop = false
    let started = 0
    let active = 0
    let highWater = 0
    const startedAt = performance.now()
    // Fair parent-wide output budget, not first-child priority.
    const childBudget = Math.min(CHILD_OUTPUT_BYTES, Math.floor(PARENT_OUTPUT_BYTES / items.length))
    const childLineBudget = Math.min(CHILD_OUTPUT_LINES, Math.floor(800 / items.length))
    const receipts = yield* Effect.forEach(
      items,
      (item): Effect.Effect<Receipt, never> => {
        let leafStartedAt: number | undefined
        // A fail-fast abort can win the outer cancellation race before its
        // originating leaf returns. Retain the observed terminal receipt first.
        let terminalReceipt: Receipt | undefined
        const run = OxpReadFanout.withPermit(
          Effect.gen(function* () {
            if (stop || controller.signal.aborted) {
              return {
                id: item.id,
                tool: item.tool,
                status: parentSignal.aborted ? "cancelled" : "skipped",
              } satisfies Receipt
            }
            started++
            observer?.onLeafStart?.()
            active++
            highWater = Math.max(highWater, active)
            const at = performance.now()
            leafStartedAt = at
            const outcome = yield* leaf(item.tool, item.args, controller.signal).pipe(
              Effect.raceFirst(cancelled(controller.signal)),
              Effect.match({
                onFailure: (error): Receipt => {
                  const receipt: Receipt = {
                    id: item.id,
                    tool: item.tool,
                    status: error._tag === "OXP_CANCELLED" ? "cancelled" : "error",
                    error: OxpResult.projectError(error),
                    durationMs: Math.round(performance.now() - at),
                  }
                  terminalReceipt = receipt
                  if (failFast && !stop && !parentSignal.aborted) {
                    stop = true
                    controller.abort()
                  }
                  return receipt
                },
                onSuccess: (result): Receipt => {
                  if (result.mediaContent?.length || result.attachments?.length || result.afterResponse) {
                    const receipt: Receipt = {
                      id: item.id,
                      tool: item.tool,
                      status: "error",
                      error: {
                        code: "OXP_BATCH_MEDIA_UNSUPPORTED",
                        message: "Use direct read for media, attachments or post-response hooks",
                        retryable: false,
                      },
                      durationMs: Math.round(performance.now() - at),
                    }
                    terminalReceipt = receipt
                    if (failFast && !stop) {
                      stop = true
                      controller.abort()
                    }
                    return receipt
                  }
                  const output = ToolOutputProjection.project(result.output, {
                    maxBytes: childBudget,
                    maxLines: childLineBudget,
                    strategy: "head",
                    marker: "<note>Batch item truncated: follow its direct-tool retry receipt, not nextOffset. If no retry is available, use another authorized evidence route.</note>",
                  })
                  const truncated = output.truncated || result.metadata?.truncated === true || result.metadata?.projectionTruncated === true
                  const retry = retryWindow(item, result.metadata, output.truncated)
                  const metadata = projectedMetadata(result.metadata, output.truncated, retry)
                  return terminalReceipt = {
                    id: item.id,
                    tool: item.tool,
                    status: "success",
                    output: output.content,
                    ...(metadata ? { metadata } : {}),
                    ...(truncated ? { truncated: true } : {}),
                    ...(retry ? { retry } : {}),
                    durationMs: Math.round(performance.now() - at),
                  }
                },
              }),
              Effect.ensuring(
                Effect.sync(() => {
                  active--
                }),
              ),
            )
            return outcome
          }),
        )
        return run.pipe(
          Effect.raceFirst(cancelled(controller.signal)),
          Effect.catch((error) =>
            Effect.succeed(terminalReceipt ?? {
              id: item.id,
              tool: item.tool,
              status: parentSignal.aborted || leafStartedAt !== undefined ? "cancelled" : stop ? "skipped" : "cancelled",
              ...(leafStartedAt === undefined ? {} : { durationMs: Math.round(performance.now() - leafStartedAt) }),
              ...(error._tag === "OXP_CANCELLED" ? {} : { error: OxpResult.projectError(error) }),
            } as Receipt),
          ),
        )
      },
      { concurrency: input.maxConcurrency ?? 3 },
    ).pipe(Effect.ensuring(Effect.sync(() => parentSignal.removeEventListener("abort", onAbort))))
    for (const receipt of receipts) observer?.onReceipt?.(receipt.status)
    // The parent cannot return cached results if OXP access/root was revoked
    // while another sibling ran. A fresh egress check fences the whole payload.
    yield* authority.revalidate(admission, "egress")
    const succeeded = receipts.filter((item) => item.status === "success").length
    const failed = receipts.filter((item) => item.status === "error").length
    const skipped = receipts.filter((item) => item.status === "skipped").length
    const summary = {
      requested: items.length,
      started,
      succeeded,
      failed,
      skipped,
      cancelled: receipts.filter((item) => item.status === "cancelled").length,
    }
    // A fail_fast child error may cancel siblings, but does not mean the user
    // cancelled the parent. Preserve the originating failure classification.
    const status = parentSignal.aborted
      ? "cancelled"
      : succeeded === items.length
        ? "success"
        : succeeded > 0
          ? "partial"
          : "failed"
    const data = {
      batchID: "oxp_batch_" + randomUUID().replaceAll("-", ""),
      status,
      results: receipts,
      summary,
      elapsedMs: Math.round(performance.now() - startedAt),
      peakActiveLeaves: highWater,
      globalConcurrencyCap: OxpReadFanout.GLOBAL_CONCURRENCY,
    }
    // Keep structured JSON intact. If the envelope is still too large, omit
    // completed child payloads with conservative re-read instructions.
    if (Buffer.byteLength(JSON.stringify(data), "utf8") > PARENT_ENVELOPE_BYTES) {
      for (const [index, receipt] of receipts.entries()) {
        if (receipt.status !== "success" || receipt.output === undefined) continue
        receipt.output = "<note>Batch parent envelope limit; follow the direct-tool retry receipt, if available.</note>"
        receipt.truncated = true
        receipt.retry = retryWindow(items[index]!, receipt.metadata, true)
        receipt.metadata = projectedMetadata(receipt.metadata, true, receipt.retry)
      }
    }
    const response: OxpResult.CapabilityResult = {
      title: "OpenFork read-only tool batch",
      output:
        "OXP batch " +
        status +
        ": " +
        succeeded +
        "/" +
        items.length +
        " succeeded, " +
        failed +
        " failed, " +
        summary.cancelled +
        " cancelled, " +
        skipped +
        " skipped. Inspect structured results by child ID.",
      structured: data,
      metadata: {
        action: "execute",
        batch: { status, ...summary, elapsedMs: data.elapsedMs, peakActiveLeaves: highWater },
      },
    }
    return response
  })
}

export * as OxpBatch from "./batch"
