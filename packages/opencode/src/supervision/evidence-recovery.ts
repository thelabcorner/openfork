/**
 * Bounded, read-only L1 evidence recovery from the canonical V1 worker message.
 *
 * This DOES NOT reconstruct dropped raw provider deltas or invisible reasoning.
 * It samples only materialized visible assistant text at an exact host-supplied
 * (worker Session, assistant message) identity. Tool output, reasoning, files,
 * user prompts and neighboring Sessions cannot be read through this adapter.
 * There is deliberately no provider-callable tool and no path/search argument.
 */
import { and, desc, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { redact, utf8Bytes } from "@opencode-ai/core/supervision/observation"
import type { Gap } from "@opencode-ai/core/supervision/observation"
import type { MessageID, SessionID } from "@/session/schema"
import type { WorkerAttemptSignal } from "./processor-tap"

const READ_PARTS = 3
const READ_CHARS_PER_PART = 4096
export const MAX_RECOVERED_UTF8_BYTES = 3072
export const MAX_RECOVERY_SUMMARY_BYTES = 4096

export type CanonicalEvidence =
  | { readonly status: "available"; readonly source: "v1_assistant_visible_text" | "host_observed_text_tail";
      readonly text: string; readonly truncated: boolean; readonly complete: false }
  | { readonly status: "unavailable"; readonly reason:
      "message_missing" | "not_assistant" | "opaque_message" | "visible_text_unavailable" |
      "history_read_failed" | "stale_attempt" }

/** Keep a complete valid UTF-8 suffix, even for astral Unicode characters. */
function utf8Suffix(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (utf8Bytes(text) <= maxBytes) return { text, truncated: false }
  const chars = Array.from(text)
  let used = 0
  let start = chars.length
  while (start > 0) {
    const next = chars[start - 1]!
    const size = utf8Bytes(next)
    if (used + size > maxBytes) break
    used += size
    start--
  }
  return { text: chars.slice(start).join(""), truncated: true }
}

/**
 * The host constructs both IDs from the active worker attempt. They are never
 * accepted from model text, tool arguments, or UI. DB verifies the pair again.
 * Project/workspace authorization has already been established by the runtime.
 */
export const readCanonicalWorkerText = Effect.fn("Supervision.readCanonicalWorkerText")(function* (input: {
  readonly workerSessionID: SessionID
  readonly assistantMessageID: MessageID
}) {
  const { readDb } = yield* Database.Service
  const message = yield* readDb.select({
    role: sql<string | null>`json_extract(${MessageTable.data}, '$.role')`,
    opaque: MessageTable.context_opaque,
  }).from(MessageTable).where(and(
    eq(MessageTable.session_id, input.workerSessionID),
    eq(MessageTable.id, input.assistantMessageID),
  )).get()
  if (!message) return { status: "unavailable", reason: "message_missing" } as const
  if (message.opaque) return { status: "unavailable", reason: "opaque_message" } as const
  if (message.role !== "assistant") return { status: "unavailable", reason: "not_assistant" } as const

  // Projection stays within 3 materialized text parts x 4,096 Unicode code
  // points. SQLite limits the returned JSON text rather than hydrating every
  // part's entire blob into JS. No tool input/output/reasoning/file projection.
  const rows = yield* readDb.select({
    text: sql<string | null>`substr(json_extract(${PartTable.data}, '$.text'), -${READ_CHARS_PER_PART})`,
    length: sql<number>`length(json_extract(${PartTable.data}, '$.text'))`,
    opaque: PartTable.context_opaque,
  }).from(PartTable).where(and(
    eq(PartTable.session_id, input.workerSessionID),
    eq(PartTable.message_id, input.assistantMessageID),
    sql`json_extract(${PartTable.data}, '$.type') = 'text'`,
    sql`coalesce(json_extract(${PartTable.data}, '$.synthetic'), 0) <> 1`,
    sql`coalesce(json_extract(${PartTable.data}, '$.ignored'), 0) <> 1`,
  )).orderBy(desc(PartTable.id)).limit(READ_PARTS).all()

  if (!rows.length || rows.some(row => row.opaque)) {
    return { status: "unavailable", reason: "visible_text_unavailable" } as const
  }
  const visible = rows.toReversed().map(row => row.text ?? "").filter(Boolean).join("\n")
  if (!visible.trim()) return { status: "unavailable", reason: "visible_text_unavailable" } as const
  const sanitized = redact(visible)
  const result = utf8Suffix(sanitized, MAX_RECOVERED_UTF8_BYTES)
  return {
    status: "available", source: "v1_assistant_visible_text",
    text: result.text,
    truncated: result.truncated || rows.some(row => row.length > READ_CHARS_PER_PART),
    complete: false,
  } as const
})

/**
 * Gap-recovery continuation for an ACTIVE attempt, populated only by the
 * authoritative provider stream. V1 writes may retain an empty text part until
 * text-end; use a separately bounded, sanitized in-memory suffix instead of
 * lying that a durable raw replay exists. Neither storage nor provider calls
 * occur on offer/snapshot; the data is zeroed on closing this attempt.
 */
export function createLiveWorkerTextRecovery(identity: { readonly workerSessionID: SessionID; readonly attemptID: string }) {
  let closed = false
  let text = ""
  let truncated = false
  const matches = (attempt: WorkerAttemptSignal["attempt"]) =>
    attempt.sessionID === identity.workerSessionID && attempt.attemptID === identity.attemptID
  const offer = (signal: WorkerAttemptSignal): boolean => {
    if (closed || !matches(signal.attempt) || signal.kind !== "event" || signal.event.kind !== "text_delta") return false
    // Redact AFTER concatenation too: secrets can straddle stream chunks.
    // This is best-effort redaction, not a substitute for route consent.
    const tail = utf8Suffix(redact(text + signal.event.text), MAX_RECOVERED_UTF8_BYTES)
    truncated ||= tail.truncated
    text = tail.text
    return true
  }
  const snapshot = (attempt: { readonly workerSessionID: SessionID; readonly attemptID: string }): CanonicalEvidence => {
    if (closed || attempt.workerSessionID !== identity.workerSessionID || attempt.attemptID !== identity.attemptID) {
      return { status: "unavailable", reason: "stale_attempt" }
    }
    if (!text.trim()) return { status: "unavailable", reason: "visible_text_unavailable" }
    return { status: "available", source: "host_observed_text_tail", text, truncated, complete: false }
  }
  const close = () => { closed = true; text = "" }
  return { offer, snapshot, close }
}

export function formatCanonicalRecovery(gap: Gap, evidence: CanonicalEvidence): string {
  // priorSummary is untrusted at the auditor protocol boundary. This text is
  // an explicitly incomplete repair aid, never a newly authored evidence ref.
  const prefix = `Stream evidence missing for sequence ${gap.from}-${gap.to}. This gap is NOT repaired by a text snapshot. `
  const text = evidence.status === "available"
    ? `${evidence.source === "host_observed_text_tail" ? "Host-observed active V1 provider visible-text tail" : "Canonical persisted V1 assistant visible-text suffix"} (untrusted; no tools/reasoning, historical chunks or completeness proof; ${evidence.truncated ? "text shortened" : "snapshot partial"}): ${evidence.text}`
    : `Canonical text unavailable (${evidence.reason}); do not infer the missing events or claim complete review.`
  const summary = utf8Suffix(prefix + text, MAX_RECOVERY_SUMMARY_BYTES)
  return summary.text
}
