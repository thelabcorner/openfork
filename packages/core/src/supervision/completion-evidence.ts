/**
 * A private terminal-evidence reader, not a stream-tail recovery adapter.
 *
 * Complete means the exact bounded visible text of this terminal assistant,
 * not its hidden reasoning, past worker steps, tool results or independent
 * proof of a claimed task outcome. No raw tool/reasoning JSON enters JS.
 */
import { and, eq, desc, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { Database } from "../database/database"
import { MessageTable, PartTable } from "../session/sql"
import { redact, utf8Bytes } from "./observation"
import type { MessageID } from "../v1/session"
import type { SessionSchema } from "../session/schema"

export const MAX_COMPLETION_TEXT_BYTES = 4096
const MAX_PARTS = 32

export interface CompletionEvidenceAddress {
  readonly workerSessionID: SessionSchema.ID
  readonly assistantMessageID: MessageID
  readonly parentMessageID: MessageID
  readonly requestSentAt: number
}

/** Durable, text-free binding used by completion claim/settlement. */
export interface CompletionEvidenceBinding extends CompletionEvidenceAddress {
  readonly digest: string
}

export type TerminalCompletionEvidence =
  | { readonly status: "unavailable"; readonly reason: string }
  | {
      readonly status: "available"
      readonly coverage: "complete_final_visible_text"
      readonly independentTaskProof: false
      readonly text: string
      readonly digest: string
      readonly ref: string
    }

const unavailable = (reason: string): TerminalCompletionEvidence => ({ status: "unavailable", reason })
const textExpr = sql<string | null>`json_extract(${PartTable.data}, '$.text')`

type Tx = Pick<Database.DatabaseShape, "select">
export const readCanonicalCompletionEvidenceFrom = Effect.fn("Supervision.readCanonicalCompletionEvidenceFrom")(function* (
  tx: Tx, address: CompletionEvidenceAddress,
) {
  // Read one consistent SQLite snapshot. Bound text at the SQL projection,
  // including individual Unicode byte length; never hydrate unbounded parts.
    const message = yield* tx.select({
      id: MessageTable.id,
      opaque: MessageTable.context_opaque,
      summary: MessageTable.context_summary,
      role: sql<string | null>`json_extract(${MessageTable.data}, '$.role')`,
      parent: sql<string | null>`json_extract(${MessageTable.data}, '$.parentID')`,
      finish: sql<string | null>`json_extract(${MessageTable.data}, '$.finish')`,
      sent: sql<number | null>`json_extract(${MessageTable.data}, '$.time.requestSentAt')`,
      completed: sql<number | null>`json_extract(${MessageTable.data}, '$.time.completed')`,
      error: sql<number>`case when json_extract(${MessageTable.data}, '$.error') is null then 0 else 1 end`,
    }).from(MessageTable).where(and(
      eq(MessageTable.session_id, address.workerSessionID),
      eq(MessageTable.id, address.assistantMessageID),
    )).get()
    if (!message || message.opaque || message.summary || message.role !== "assistant" ||
        message.parent !== address.parentMessageID || message.sent !== address.requestSentAt ||
        !Number.isSafeInteger(message.sent) || message.sent! < 1 ||
        !Number.isSafeInteger(message.completed) || message.completed! < message.sent! ||
        message.finish !== "stop" || message.error !== 0)
      return unavailable("terminal_message_unavailable")
    // A new assistant supersedes the candidate even if its old row survives.
    const latest = yield* tx.select({ id: MessageTable.id }).from(MessageTable)
      .where(and(eq(MessageTable.session_id, address.workerSessionID),
        or(sql`json_extract(${MessageTable.data}, '$.role') = 'assistant'`, eq(MessageTable.context_opaque, true))))
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id)).limit(1).get()
    if (latest?.id !== address.assistantMessageID) return unavailable("terminal_message_superseded")

    const rows = yield* tx.select({
      id: PartTable.id,
      opaque: PartTable.context_opaque,
      kind: sql<string | null>`json_extract(${PartTable.data}, '$.type')`,
      synthetic: sql<number>`coalesce(json_extract(${PartTable.data}, '$.synthetic'), 0)`,
      ignored: sql<number>`coalesce(json_extract(${PartTable.data}, '$.ignored'), 0)`,
      end: sql<number | null>`json_extract(${PartTable.data}, '$.time.end')`,
      bytes: sql<number | null>`case when json_extract(${PartTable.data}, '$.type') = 'text'
        then length(cast(${textExpr} as blob)) else null end`,
      text: sql<string | null>`case when json_extract(${PartTable.data}, '$.type') = 'text'
        and json_type(${PartTable.data}, '$.text') = 'text'
        and length(cast(${textExpr} as blob)) <= ${MAX_COMPLETION_TEXT_BYTES}
        then ${textExpr} else null end`,
    }).from(PartTable).where(and(eq(PartTable.session_id, address.workerSessionID),
      eq(PartTable.message_id, address.assistantMessageID)))
      .orderBy(PartTable.id).limit(MAX_PARTS + 1).all()
    if (!rows.length || rows.length > MAX_PARTS || rows.some(row => row.opaque || row.synthetic !== 0 || row.ignored !== 0))
      return unavailable("terminal_parts_unavailable")
    // This initial lane is deliberately narrow: unsupported tool/file/patch
    // parts are not silently discarded. Reasoning and step markers are never
    // exported; their contents do not contribute to visible-text completeness.
    if (rows.some(row => !["text", "reasoning", "step-start", "step-finish"].includes(row.kind ?? "")))
      return unavailable("unsupported_terminal_part")
    const visible = rows.filter(row => row.kind === "text")
    if (!visible.length || visible.some(row => typeof row.text !== "string" ||
        !Number.isSafeInteger(row.end) || row.end! > message.completed! ||
        row.end! < message.sent! || row.bytes !== utf8Bytes(row.text)))
      return unavailable("terminal_text_incomplete")
    const text = visible.map(row => row.text!).join("\n")
    if (!text.trim() || utf8Bytes(text) > MAX_COMPLETION_TEXT_BYTES)
      return unavailable("terminal_text_over_budget")
    // Redaction can remove material evidence. Do not substitute a shortened
    // answer and claim complete coverage. Check adjacent parts together too.
    const contiguous = visible.map(row => row.text!).join("")
    if (redact(text) !== text || redact(contiguous) !== contiguous)
      return unavailable("terminal_text_sensitive")
    const digest = createHash("sha256").update(JSON.stringify({
      session: address.workerSessionID, assistant: message.id, parent: message.parent,
      sent: message.sent, completed: message.completed, finish: message.finish,
      parts: rows.map(row => ({ id: row.id, kind: row.kind, end: row.end, text: row.text })),
    })).digest("hex")
    return {
      status: "available", coverage: "complete_final_visible_text",
      independentTaskProof: false, text, digest, ref: "csm_final_" + digest,
    } satisfies TerminalCompletionEvidence
})

export const readCanonicalCompletionEvidence = Effect.fn("Supervision.readCanonicalCompletionEvidence")(function* (address: CompletionEvidenceAddress) {
  const { readDb } = yield* Database.Service
  return yield* readDb.transaction((tx) => readCanonicalCompletionEvidenceFrom(tx, address))
    .pipe(Effect.catch(() => Effect.succeed(unavailable("terminal_history_read_failed"))))
})
