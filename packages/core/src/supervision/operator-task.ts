/** Bounded canonical operator task witness. V1 intentionally uses a blank
 * SessionInput compatibility row; its text lives in durable Message/Part rows.
 * Never use a caller-provided objective or legacy display mirror in its place. */
import { and, eq, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { UserExecution, sameUserExecution, userExecutionFromV1 } from "@opencode-ai/schema/session-input"
import { createHash } from "node:crypto"
import { Database } from "../database/database"
import { MessageTable, PartTable, SessionInputTable } from "../session/sql"
import { MessageID } from "../v1/session"
import { redact, utf8Bytes } from "./observation"

type Tx = Pick<Database.DatabaseShape, "select">
type Human = typeof SessionInputTable.$inferSelect
const max = 1200
const encodeUserExecution = Schema.encodeSync(UserExecution)
const text = sql<string | null>`json_extract(${PartTable.data}, '$.text')`
export const displayableOperatorTask = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && utf8Bytes(value) <= max &&
  !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\r\n\t]/g, "")) && redact(value) === value
/** Same canonical digest before and after promotion of a new queued input. */
export function queuedOperatorTaskDigest(session: string, root: string, admittedSeq: number, task: string, execution?: UserExecution) {
  return createHash("sha256").update(JSON.stringify({
    session, root, admittedSeq, provenance: { owner: "user", source: "prompt" },
    witness: { source: "current_input", input: { type: "user", prompt: { text: task },
      ...(execution === undefined ? {} : { execution: encodeUserExecution(execution) }) } },
  })).digest("hex")
}
export const readOperatorTaskFrom = Effect.fn("Supervision.readOperatorTaskFrom")(function* (tx: Tx, human: Human, strictQueued = false) {
  if (human.input?.type !== "user" || human.input.prompt.files?.length || human.input.prompt.agents?.length)
    return undefined
  const execution = human.input.execution
  strictQueued ||= execution !== undefined
  if (strictQueued && (human.delivery !== "queue" || human.provenance?.owner !== "user" ||
    human.provenance.source !== "prompt" || human.provenance.lifetime !== undefined))
    return undefined
  const inputText = human.input.prompt.text
  let task: string
  let witness: unknown
  // The V1 promotion materializes the previously empty inbox prompt. The
  // transcript remains the stable source of truth on either side of promotion.
  const message = human.delivery === "steer" || strictQueued ? yield* tx.select({
    id: MessageTable.id, opaque: MessageTable.context_opaque, summary: MessageTable.context_summary,
    role: sql<string | null>`json_extract(${MessageTable.data}, '$.role')`,
    owner: sql<string | null>`json_extract(${MessageTable.data}, '$.provenance.owner')`,
    source: sql<string | null>`json_extract(${MessageTable.data}, '$.provenance.source')`,
    lifetime: sql<string | null>`json_extract(${MessageTable.data}, '$.provenance.lifetime')`,
  }).from(MessageTable).where(and(eq(MessageTable.id, MessageID.make(human.id)),
    eq(MessageTable.session_id, human.session_id))).get() : undefined
  if (message) {
    const messageID = MessageID.make(human.id)
    if (message.opaque || message.summary || message.role !== "user" ||
      message.owner !== "user" || message.source !== "prompt" || message.lifetime !== null) return undefined
    const parts = yield* tx.select({
      id: PartTable.id, opaque: PartTable.context_opaque, compaction: PartTable.context_compaction,
      kind: sql<string | null>`json_extract(${PartTable.data}, '$.type')`,
      ignored: sql<number>`coalesce(json_extract(${PartTable.data}, '$.ignored'), 0)`,
      synthetic: sql<number>`coalesce(json_extract(${PartTable.data}, '$.synthetic'), 0)`,
      text: sql<string | null>`case when json_extract(${PartTable.data}, '$.type') = 'text'
        and json_type(${PartTable.data}, '$.text') = 'text' and length(cast(${text} as blob)) <= ${max}
        then ${text} else null end`,
    }).from(PartTable).where(and(eq(PartTable.message_id, messageID), eq(PartTable.session_id, human.session_id)))
      .orderBy(PartTable.id).limit(9).all()
    if (!parts.length || parts.length > 8 || parts.some(p => p.opaque || p.compaction || p.kind !== "text" ||
      p.ignored !== 0 || p.synthetic !== 0 || typeof p.text !== "string")) return undefined
    task = parts.map(p => p.text!).join("\n")
    if (!displayableOperatorTask(task) || redact(parts.map(p => p.text!).join("")) !== parts.map(p => p.text!).join("")) return undefined
    if (inputText !== "" && inputText !== task) return undefined
    if (strictQueued) {
      if (human.delivery !== "queue" || inputText !== task) return undefined
      if (execution) {
        const selection = yield* tx.select({
          agent: sql<string | null>`json_extract(${MessageTable.data}, '$.agent')`,
          model: sql<string | null>`case when length(cast(json_extract(${MessageTable.data}, '$.model') as blob)) <= 4096
            then json_extract(${MessageTable.data}, '$.model') else null end`,
        }).from(MessageTable).where(and(eq(MessageTable.id, messageID), eq(MessageTable.session_id, human.session_id))).get()
        let projected: UserExecution | undefined
        try { projected = selection?.model ? userExecutionFromV1(selection.agent, JSON.parse(selection.model)) : undefined }
        catch { return undefined }
        if (!sameUserExecution(execution, projected)) return undefined
      }
      return { text: task, digest: queuedOperatorTaskDigest(human.session_id, human.id, human.admitted_seq, task, execution) }
    }
    witness = { source: "v1_transcript", message, parts }
  } else {
    if (!displayableOperatorTask(inputText) || (strictQueued && (human.delivery !== "queue" || human.promoted_seq !== null))) return undefined
    task = inputText
    if (strictQueued) return { text: task, digest: queuedOperatorTaskDigest(human.session_id, human.id, human.admitted_seq, task, execution) }
    witness = { source: "current_input", input: human.input }
  }
  return { text: task, digest: createHash("sha256").update(JSON.stringify({
    session: human.session_id, root: human.id, admittedSeq: human.admitted_seq,
    provenance: human.provenance, witness,
  })).digest("hex") }
})
