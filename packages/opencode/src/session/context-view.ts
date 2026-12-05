/**
 * M3 compaction-aware context snapshot: one bounded composition over the
 * established producers - V1 compaction admission (read-side boundary),
 * the production effective-history selector, Usage session context records,
 * SessionTelemetry settled overlay, and ContextOccupancy projection.
 *
 * AC-05 semantics: `cumulativeUsage`, `lastSettledContext` and `activeContext`
 * are distinct typed fields. The settled footprint is an ESTIMATED additive
 * projection (cache counters may be inclusive per provider); in-flight
 * occupancy is never observable here and stays explicitly unavailable.
 * `effective` is a reconstruction from the production selector - it is NOT the
 * exact provider prompt (system instructions, skills, tool schemas and
 * provider formatting are outside this view).
 */
export * as SessionContextView from "./context-view"

import { Effect, Schema } from "effect"
import { sql } from "drizzle-orm"
import { ContextOccupancy } from "@opencode-ai/core/session/context-occupancy"
import { CompactionAdmission } from "@opencode-ai/core/session/compaction-admission"
import { SessionSearch } from "@opencode-ai/core/session/search"
import { SessionSourceRead } from "@opencode-ai/core/session/source-read"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import type { Database } from "@opencode-ai/core/database/database"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Usage } from "@/usage/usage"
import { MessageV2 } from "@/session/message-v2"
import type { SessionID } from "@/session/schema"

const SUMMARY_EXCERPT_BYTES = 2048
const EFFECTIVE_TAIL_LIMIT = 8

export const EffectiveLocator = Schema.Struct({
  messageID: Schema.String,
  role: Schema.String,
  createdAt: Schema.optional(Schema.Finite),
})
export type EffectiveLocator = Schema.Schema.Type<typeof EffectiveLocator>

export const ContextView = Schema.Struct({
  sessionID: Schema.String,
  retrievedAt: Schema.Finite,
  retrievedAtIso: Schema.String,
  model: Schema.optional(
    Schema.Struct({
      providerID: Schema.String,
      modelID: Schema.String,
      variant: Schema.optional(Schema.String),
    }),
  ),
  history: Schema.Struct({
    messageCount: Schema.Finite,
    coverage: Schema.Literals(["complete", "partial", "unknown"]),
    note: Schema.String,
  }),
  checkpoint: Schema.optional(
    Schema.Struct({
      markerMessageID: Schema.String,
      checkpointMessageID: Schema.String,
      summary: Schema.Struct({ text: Schema.String, excerpted: Schema.Boolean }),
    }),
  ),
  effective: Schema.Struct({
    fidelity: Schema.Literals(["reconstructed", "unavailable"]),
    tail: Schema.Array(EffectiveLocator),
    note: Schema.String,
  }),
  cumulativeUsage: Schema.NullOr(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      reasoning: Schema.Finite,
      cacheRead: Schema.Finite,
      cacheWrite: Schema.Finite,
      cost: Schema.Finite,
      source: Schema.Literals(["usage-records", "session-record"]),
    }),
  ),
  lastSettledContext: Schema.NullOr(
    Schema.Struct({
      tokens: Schema.Finite,
      limit: Schema.NullOr(Schema.Finite),
      utilizationPercent: Schema.NullOr(Schema.Finite),
      observedAt: Schema.NullOr(Schema.Finite),
      source: Schema.Literals(["latest-settled-telemetry", "latest-settled-history"]),
      confidence: Schema.Literals(["estimated"]),
    }),
  ),
  activeContext: Schema.Struct({ status: Schema.Literals(["unavailable"]) }),
})
export type ContextView = Schema.Schema.Type<typeof ContextView>

export type BuildInput = {
  readonly sessionID: SessionID
  readonly db: Database.Interface["db"]
  /** Established domain services captured by the caller (never acquired here). */
  readonly usage?: Usage.Interface
  readonly telemetry?: SessionTelemetry.Interface
  readonly model?: { readonly providerID: string; readonly modelID: string; readonly variant?: string }
  /** Durable session-record fallbacks (established cumulative scalar projection). */
  readonly sessionTokens?: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cacheRead: number
    readonly cacheWrite: number
  }
  readonly sessionCost?: number
}

export const build = Effect.fn("SessionContextView.build")(function* (input: BuildInput) {
  const usage = input.usage
  const telemetry = input.telemetry
  const sessionID = String(input.sessionID)
  const retrievedAt = Date.now()

  const counts = yield* input.db
    .all<{ readonly v1: number; readonly v2: number }>(sql`
      SELECT
        (SELECT count(*) FROM message WHERE session_id = ${sessionID}) AS v1,
        (SELECT count(*) FROM session_message WHERE session_id = ${sessionID}) AS v2
    `)
    .pipe(Effect.orDie)
  const messageCount = (counts[0]?.v1 ?? 0) + (counts[0]?.v2 ?? 0)
  const coverage = yield* SessionSearch.indexCoverage(input.db).pipe(Effect.catch(() => Effect.succeed(undefined)))
  const historyCoverage: ContextView["history"]["coverage"] = coverage
    ? coverage.v1PartIndexReady && coverage.v2MessageIndexReady && coverage.v2ToolIndexReady
      ? "complete"
      : "partial"
    : "unknown"

  // Checkpoint: newest ADMITTED boundary from producer evidence; the summary
  // text is read as original source with a bounded excerpt.
  const boundary = yield* CompactionAdmission.latestAdmittedBoundary(input.db, input.sessionID as never).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  )
  const summaryRead = boundary
    ? yield* SessionSourceRead.read(input.db, {
        sessionID: input.sessionID as never,
        messageID: boundary.checkpointMessageID,
        maxBytes: SUMMARY_EXCERPT_BYTES,
      }).pipe(Effect.catch(() => Effect.succeed(undefined)))
    : undefined
  const checkpoint: ContextView["checkpoint"] | undefined = boundary
    ? {
        markerMessageID: boundary.messageID,
        checkpointMessageID: boundary.checkpointMessageID,
        summary: {
          text: summaryRead?.text ?? "",
          excerpted: summaryRead?.hasMore ?? false,
        },
      }
    : undefined

  // Effective context tail: resolved through the PRODUCTION compaction selector
  // semantics with a bounded newest-window read. This never materializes the
  // full effective history merely to keep the newest tail locators.
  const effectiveTail = yield* MessageV2.readEffectiveTail(input.db, input.sessionID, EFFECTIVE_TAIL_LIMIT).pipe(
    Effect.catch(() => Effect.succeed([] as MessageV2.EffectiveTailEntry[])),
  )
  const tail = effectiveTail.map((item) => ({
    messageID: String(item.id),
    role: String(item.role ?? "unknown"),
    ...(item.time_created !== undefined ? { createdAt: item.time_created } : {}),
  }))

  const history = usage ? yield* usage.sessionContext(sessionID).pipe(Effect.catch(() => Effect.succeed(undefined))) : undefined
  const snapshot = history && telemetry ? (yield* telemetry.snapshot([sessionID]))[sessionID] : undefined
  const footprint = history
    ? ContextOccupancy.project({ history: { latest: history.latest }, telemetry: snapshot })
    : undefined

  const cumulativeUsage: ContextView["cumulativeUsage"] = history
    ? {
        input: history.totals.tokens.input,
        output: history.totals.tokens.output,
        reasoning: history.totals.tokens.reasoning,
        cacheRead: history.totals.tokens.cacheRead,
        cacheWrite: history.totals.tokens.cacheWrite,
        cost: history.totals.cost,
        source: "usage-records",
      }
    : input.sessionTokens
      ? { ...input.sessionTokens, cost: input.sessionCost ?? 0, source: "session-record" }
      : null

  return {
    sessionID,
    retrievedAt,
    retrievedAtIso: new Date(retrievedAt).toISOString(),
    ...(input.model ? { model: input.model } : {}),
    history: {
      messageCount,
      coverage: historyCoverage,
      note: "Stored durable records; search coverage flags whether historical indexes are fully projected.",
    },
    ...(checkpoint ? { checkpoint } : {}),
    effective: {
      fidelity: tail.length > 0 ? "reconstructed" : "unavailable",
      tail,
      note:
        "Reconstructed from the production compaction selector (checkpoint summary + retained tail). " +
        "This is not the exact provider prompt: system instructions, skills, tool schemas and provider formatting are outside this view.",
    },
    cumulativeUsage,
    lastSettledContext: footprint
      ? {
          tokens: footprint.total,
          limit: footprint.limit ?? null,
          utilizationPercent: footprint.usage,
          observedAt: footprint.updatedAt,
          source: snapshot?.context ? "latest-settled-telemetry" : "latest-settled-history",
          confidence: "estimated",
        }
      : null,
    activeContext: { status: "unavailable" },
  } satisfies ContextView
})
