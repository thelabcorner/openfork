export * as TaskFeedback from "./task-feedback"

import { randomUUID } from "node:crypto"
import { and, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { Context, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { SessionMetadataOwnership } from "./metadata-ownership"
import { SessionSchema } from "./schema"
import { SessionTable } from "./sql"
import { TaskFeedbackTable } from "./task-feedback.sql"
import { TaskFeedbackAcknowledgmentTable } from "./task-feedback-acknowledgment.sql"

/**
 * Session/Task-owned, durable, nonblocking parent-child feedback. No Swarm
 * service, roster, task DAG, lease, mail delivery, or wake loop is involved.
 *
 * The caller Session is supplied ONLY by an authenticated host Tool.Context.
 * No model-facing input can pick a parent or a recipient.
 */
export type Kind = "progress" | "question" | "answer" | "finding_revision"
export interface Signal {
  readonly id: string
  readonly parentSessionID: string
  readonly childSessionID: string
  readonly kind: Kind
  readonly body: string
  readonly sourceMessageID?: string
  readonly sourceCallID?: string
  readonly replyToID?: string
  /** Exact next immutable child-authored revision, if any; this never rewrites the original. */
  readonly supersededByReceiptID?: string
  /** An answer was recorded; NOT proof the child has observed it. */
  readonly answerReceiptID?: string
  readonly answerRecordedAt?: number
  /** Set ONLY by the recipient explicitly calling acknowledge; a read does not set it. */
  readonly acknowledgedAt?: number
  /** The original child explicitly acknowledged the correlated parent answer. */
  readonly answerAcknowledgedAt?: number
  readonly createdAt: number
  /** An explicit tool acknowledgment is an authenticated assertion, never proof of comprehension. */
  readonly state: "recorded_unobserved" | "recipient_acknowledged"
  readonly contentTrust: "untrusted-child-data" | "untrusted-parent-data"
}

export interface AppendInput {
  /** Trusted caller Session ID from the host, never from model input. */
  readonly callerSessionID: SessionSchema.ID
  readonly requestKey: string
  readonly kind: "progress" | "question"
  readonly body: string
  /** Trusted Tool.Context provenance, NOT fields provided by the model. */
  readonly sourceMessageID?: string
  readonly sourceCallID?: string
}

export interface ReviseInput {
  /** Original protected Task child, derived only from the authenticated host. */
  readonly callerSessionID: SessionSchema.ID
  /** Exact previous progress/finding-revision receipt; enforces one linear next version. */
  readonly priorReceiptID: string
  readonly body: string
  readonly sourceMessageID?: string
  readonly sourceCallID?: string
}

export interface ReplyInput {
  /** Trusted caller Session of the question's exact parent. */
  readonly callerSessionID: SessionSchema.ID
  readonly questionID: string
  readonly body: string
  readonly sourceMessageID?: string
  readonly sourceCallID?: string
}

export interface AcknowledgeInput {
  /** Native host Tool.Context, not a model-provided recipient or parent. */
  readonly callerSessionID: SessionSchema.ID
  /** Exact immutable Task receipt, used only to locate the intended recipient. */
  readonly receiptID: string
  /** Required host-captured invocation provenance; no caller supplies this in tool arguments. */
  readonly sourceMessageID: string
  readonly sourceCallID?: string
}

export interface Acknowledgment {
  readonly receiptID: string
  readonly observerSessionID: string
  readonly acknowledgedAt: number
  readonly sourceMessageID?: string
  readonly sourceCallID?: string
  readonly state: "recipient_acknowledged"
  readonly basis: "authenticated_explicit_tool_invocation"
}

export interface GetInput {
  /** Native Tool.Context identity: only the exact parent of this receipt. */
  readonly callerSessionID: SessionSchema.ID
  readonly receiptID: string
}

export interface ListInput {
  /** Trusted caller Session ID: owner of this parent view or child reading replies. */
  readonly callerSessionID: SessionSchema.ID
  readonly limit?: number
  readonly cursor?: string
}
export interface Page {
  readonly items: readonly Signal[]
  readonly complete: boolean
  readonly nextCursor?: string
}

/** Bounded, content-free attention hint for exactly one completed Task child. */
export interface Attention {
  readonly questionIDs: readonly string[]
  readonly more: boolean
  /** Most recent exact child correction IDs with no explicit parent acknowledgment.
   * This is NOT proof the parent never read them, nor proof the child is correct. */
  readonly findingRevisionIDs?: readonly string[]
  readonly moreFindingRevisions?: boolean
  readonly contentTrust: "untrusted-child-data"
}

/** One durable parent-owned, bounded snapshot across multiple direct Task children. */
export interface AttentionMany {
  readonly items: ReadonlyArray<{ readonly childSessionID: string; readonly attention: Attention }>
  /** Total direct child IDs inspected, including invalid protected Task bindings. */
  readonly inspectedTaskChildren: number
  /** Invalid/archived Task capabilities; no messages or IDs are returned for them. */
  readonly unavailable: number
}

export class Rejected extends Schema.TaggedErrorClass<Rejected>()("TaskFeedback.Rejected", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}
export class Conflict extends Schema.TaggedErrorClass<Conflict>()("TaskFeedback.Conflict", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export interface Interface {
  readonly append: (input: AppendInput) => Effect.Effect<{ signal: Signal; replayed: boolean }, Rejected | Conflict>
  readonly revise: (input: ReviseInput) => Effect.Effect<{ signal: Signal; replayed: boolean }, Rejected | Conflict>
  readonly reply: (input: ReplyInput) => Effect.Effect<{ signal: Signal; replayed: boolean }, Rejected | Conflict>
  readonly get: (input: GetInput) => Effect.Effect<Signal, Rejected>
  readonly acknowledge: (input: AcknowledgeInput) => Effect.Effect<{ acknowledgment: Acknowledgment; replayed: boolean }, Rejected>
  readonly list: (input: ListInput) => Effect.Effect<Page, Rejected>
  readonly replies: (input: ListInput) => Effect.Effect<Page, Rejected>
  readonly attention: (input: {
    readonly callerSessionID: SessionSchema.ID
    readonly childSessionID: SessionSchema.ID
    readonly limit?: number
  }) => Effect.Effect<Attention, Rejected>
  /** Batch direct-child question attention; one bounded query per page, not per worker. */
  readonly attentionMany: (input: {
    readonly callerSessionID: SessionSchema.ID
    readonly childSessionIDs: ReadonlyArray<SessionSchema.ID>
    readonly limit?: number
  }) => Effect.Effect<AttentionMany, Rejected>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/TaskFeedback") {}

const MAX_BODY_BYTES = 4_096
const MAX_PAGE = 50
const CURSOR_PREFIX = "task-feedback-v2:"
const MAX_CURSOR_LENGTH = 1_024
const DENIED = "Task feedback requires an authenticated, active ordinary Task child and its exact parent"
const INVALID_CURSOR = "Invalid or out-of-scope Task feedback cursor"

type Cursor = {
  version: 2
  scope: "parent" | "child"
  sessionID: string
  createdAt: number
  id: string
}
function encodeCursor(value: Cursor) {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
}
function decodeCursor(cursor: string, scope: "parent" | "child", sessionID: string): Cursor {
  if (!cursor.startsWith(CURSOR_PREFIX) || cursor.length > MAX_CURSOR_LENGTH)
    throw new Rejected({ reason: INVALID_CURSOR })
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"))
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(INVALID_CURSOR)
    const row = value as Record<string, unknown>
    if (
      row.version !== 2 ||
      row.scope !== scope ||
      row.sessionID !== sessionID ||
      typeof row.createdAt !== "number" ||
      !Number.isSafeInteger(row.createdAt) ||
      row.createdAt < 0 ||
      typeof row.id !== "string" ||
      !/^tfs_[0-9a-f-]{36}$/.test(row.id)
    ) throw Error(INVALID_CURSOR)
    return row as Cursor
  } catch {
    throw new Rejected({ reason: INVALID_CURSOR })
  }
}

const projectAcknowledgment = (row: typeof TaskFeedbackAcknowledgmentTable.$inferSelect): Acknowledgment => ({
  receiptID: row.receipt_id,
  observerSessionID: row.observer_session_id,
  acknowledgedAt: row.time_acknowledged,
  ...(row.source_message_id ? { sourceMessageID: row.source_message_id } : {}),
  ...(row.source_call_id ? { sourceCallID: row.source_call_id } : {}),
  state: "recipient_acknowledged",
  basis: "authenticated_explicit_tool_invocation",
})

/** Immutable message content plus explicit, separately recorded recipient acknowledgment. */
const withAcknowledgment = (signal: Signal, acknowledgedAt?: number, answerAcknowledgedAt?: number): Signal => ({
  ...signal,
  ...(acknowledgedAt !== undefined ? { state: "recipient_acknowledged" as const, acknowledgedAt } : {}),
  ...(answerAcknowledgedAt !== undefined ? { answerAcknowledgedAt } : {}),
})

const project = (row: typeof TaskFeedbackTable.$inferSelect): Signal => ({
  id: row.id,
  parentSessionID: String(row.parent_session_id),
  childSessionID: String(row.child_session_id),
  kind: row.kind,
  body: row.body,
  ...(row.source_message_id ? { sourceMessageID: row.source_message_id } : {}),
  ...(row.source_call_id ? { sourceCallID: row.source_call_id } : {}),
  ...(row.reply_to_id ? { replyToID: row.reply_to_id } : {}),
  createdAt: row.time_created,
  state: "recorded_unobserved",
  contentTrust: row.kind === "answer" ? "untrusted-parent-data" : "untrusted-child-data",
})

/**
 * The receipt's stored parent_session_id is correlation, NOT permanent read
 * authority. Check the live parent/child relationship at every content egress.
 * Completed children remain inspectable; archived, rebound or producer-owned
 * children do not. No Swarm membership participates in this decision.
 */
function activeTaskLineage(
  parent: typeof SessionTable.$inferSelect | null | undefined,
  child: typeof SessionTable.$inferSelect | null | undefined,
): boolean {
  if (!parent || !child || parent.time_archived !== null || child.time_archived !== null) return false
  if (child.parent_id !== parent.id ||
    child.project_id !== parent.project_id ||
    child.directory !== parent.directory) return false
  const capability = SessionMetadataOwnership.taskChildCapability(child.metadata ?? undefined)
  if (!capability || !SessionMetadataOwnership.isHumanControllableTaskChild(child.metadata ?? undefined) ||
    capability.parentSessionID !== String(parent.id) ||
    capability.agent !== child.agent || !child.model ||
    capability.model.providerID !== child.model.providerID ||
    capability.model.modelID !== child.model.id ||
    (capability.model.accountID ?? undefined) !== (child.model.accountID ?? undefined) ||
    (capability.model.variant === "default" ? undefined : capability.model.variant) !==
      (child.model.variant === "default" ? undefined : child.model.variant)) return false
  return true
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db, readDb } = yield* Database.Service

    const append: Interface["append"] = Effect.fn("TaskFeedback.append")(function* (input) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.requestKey) ||
        input.requestKey.startsWith("answer:") || input.requestKey.startsWith("revision:")) {
        return yield* new Rejected({ reason: "requestKey must be a stable 1-128 character letter/digit-prefixed replay key" })
      }
      if (input.kind !== "progress" && input.kind !== "question") {
        return yield* new Rejected({ reason: "Only nonblocking progress and question feedback is currently supported" })
      }
      if (!input.body.trim() || Buffer.byteLength(input.body, "utf8") > MAX_BODY_BYTES) {
        return yield* new Rejected({ reason: "Task feedback requires nonempty text of at most 4096 UTF-8 bytes" })
      }
      // Atomic lineage validation + idempotent admission. A stale recipient,
      // removed child, or parent reassignment never admits new feedback.
      return yield* db.transaction((tx) => Effect.gen(function* () {
        const child = yield* tx.select().from(SessionTable)
          .where(eq(SessionTable.id, input.callerSessionID)).get().pipe(Effect.orDie)
        if (!child || !child.parent_id) return yield* new Rejected({ reason: DENIED })
        const parent = yield* tx.select().from(SessionTable)
          .where(eq(SessionTable.id, child.parent_id)).get().pipe(Effect.orDie)
        if (!activeTaskLineage(parent, child)) return yield* new Rejected({ reason: DENIED })

        const exact = () => tx.select().from(TaskFeedbackTable)
          .where(and(
            eq(TaskFeedbackTable.child_session_id, child.id),
            eq(TaskFeedbackTable.request_key, input.requestKey),
          )).get().pipe(Effect.orDie)
        const existing = yield* exact()
        if (existing) {
          if (existing.kind !== input.kind || existing.body !== input.body) {
            return yield* new Conflict({ reason: "requestKey already represents a different Task feedback intent; use the original key only to replay the same request" })
          }
          const observed = yield* tx.select({ time: TaskFeedbackAcknowledgmentTable.time_acknowledged })
            .from(TaskFeedbackAcknowledgmentTable)
            .where(eq(TaskFeedbackAcknowledgmentTable.receipt_id, existing.id)).get().pipe(Effect.orDie)
          return { signal: withAcknowledgment(project(existing), observed?.time), replayed: true }
        }
        const row = {
          id: "tfs_" + randomUUID(),
          parent_session_id: child.parent_id,
          child_session_id: child.id,
          request_key: input.requestKey,
          kind: input.kind,
          body: input.body,
          reply_to_id: null,
          source_message_id: input.sourceMessageID ?? null,
          source_call_id: input.sourceCallID ?? null,
          time_created: Date.now(),
        }
        yield* tx.insert(TaskFeedbackTable).values(row).onConflictDoNothing().run().pipe(Effect.orDie)
        const persisted = yield* exact()
        if (!persisted) return yield* new Rejected({ reason: "Task feedback was not durably recorded" })
        if (persisted.kind !== input.kind || persisted.body !== input.body) {
          return yield* new Conflict({ reason: "requestKey was concurrently used for different Task feedback" })
        }
        if (persisted.id !== row.id) {
          const observed = yield* tx.select({ time: TaskFeedbackAcknowledgmentTable.time_acknowledged })
            .from(TaskFeedbackAcknowledgmentTable)
            .where(eq(TaskFeedbackAcknowledgmentTable.receipt_id, persisted.id)).get().pipe(Effect.orDie)
          return { signal: withAcknowledgment(project(persisted), observed?.time), replayed: true }
        }
        return { signal: project(persisted), replayed: false }
      })).pipe(Effect.mapError((error) =>
        error instanceof Rejected || error instanceof Conflict
          ? error
          : new Rejected({ reason: "Task feedback writer outcome is unknown; inspect the parent view before retrying with the SAME requestKey" }),
      ))
    })

    /**
     * Revise a child-authored progress finding without rewriting its source.
     * The existing (child_session_id, request_key) unique index serializes
     * one immutable successor per predecessor as "revision:<prior-id>".
     * Following revisions must point at the newest receipt; stale divergent
     * revisions conflict rather than silently forking the evidence chain.
     */
    const revise: Interface["revise"] = Effect.fn("TaskFeedback.revise")(function* (input) {
      const unavailable = new Rejected({ reason: "Task finding revision unavailable for this Session" })
      if (!/^tfs_[0-9a-f-]{36}$/.test(input.priorReceiptID)) return yield* unavailable
      if (!input.body.trim() || Buffer.byteLength(input.body, "utf8") > MAX_BODY_BYTES) {
        return yield* new Rejected({ reason: "Task finding revision requires nonempty text of at most 4096 UTF-8 bytes" })
      }
      return yield* db.transaction((tx) => Effect.gen(function* () {
        const child = yield* tx.select().from(SessionTable)
          .where(eq(SessionTable.id, input.callerSessionID)).get().pipe(Effect.orDie)
        if (!child || !child.parent_id) return yield* unavailable
        const parent = yield* tx.select().from(SessionTable)
          .where(eq(SessionTable.id, child.parent_id)).get().pipe(Effect.orDie)
        if (!activeTaskLineage(parent, child)) return yield* unavailable
        const prior = yield* tx.select().from(TaskFeedbackTable)
          .where(eq(TaskFeedbackTable.id, input.priorReceiptID)).get().pipe(Effect.orDie)
        if (!prior || prior.parent_session_id !== parent!.id || prior.child_session_id !== child.id ||
          (prior.kind !== "progress" && prior.kind !== "finding_revision")) return yield* unavailable
        const key = "revision:" + prior.id
        const exact = () => tx.select().from(TaskFeedbackTable)
          .where(and(
            eq(TaskFeedbackTable.child_session_id, child.id),
            eq(TaskFeedbackTable.request_key, key),
          )).get().pipe(Effect.orDie)
        const existing = yield* exact()
        if (existing) {
          if (existing.kind !== "finding_revision" || existing.reply_to_id !== prior.id || existing.body !== input.body) {
            return yield* new Conflict({ reason: "Finding already has a different immutable revision; follow its successor receipt instead of overwriting history" })
          }
          const ack = yield* tx.select({ time: TaskFeedbackAcknowledgmentTable.time_acknowledged })
            .from(TaskFeedbackAcknowledgmentTable)
            .where(eq(TaskFeedbackAcknowledgmentTable.receipt_id, existing.id)).get().pipe(Effect.orDie)
          return { signal: withAcknowledgment(project(existing), ack?.time), replayed: true }
        }
        const row = {
          id: "tfs_" + randomUUID(),
          parent_session_id: parent!.id,
          child_session_id: child.id,
          request_key: key,
          kind: "finding_revision" as const,
          body: input.body,
          reply_to_id: prior.id,
          source_message_id: input.sourceMessageID ?? null,
          source_call_id: input.sourceCallID ?? null,
          time_created: Date.now(),
        }
        yield* tx.insert(TaskFeedbackTable).values(row).onConflictDoNothing().run().pipe(Effect.orDie)
        const persisted = yield* exact()
        if (!persisted) return yield* new Rejected({ reason: "Task finding revision was not durably recorded" })
        if (persisted.kind !== "finding_revision" || persisted.reply_to_id !== prior.id || persisted.body !== input.body) {
          return yield* new Conflict({ reason: "Finding was concurrently revised with different content; inspect its immutable successor" })
        }
        if (persisted.id !== row.id) {
          const ack = yield* tx.select({ time: TaskFeedbackAcknowledgmentTable.time_acknowledged })
            .from(TaskFeedbackAcknowledgmentTable)
            .where(eq(TaskFeedbackAcknowledgmentTable.receipt_id, persisted.id)).get().pipe(Effect.orDie)
          return { signal: withAcknowledgment(project(persisted), ack?.time), replayed: true }
        }
        return { signal: project(persisted), replayed: false }
      })).pipe(Effect.mapError((error) =>
        error instanceof Rejected || error instanceof Conflict
          ? error
          : new Rejected({ reason: "Task revision writer outcome unknown; inspect the parent before retrying with the SAME predecessor and body" }),
      ))
    })

    const reply: Interface["reply"] = Effect.fn("TaskFeedback.reply")(function* (input) {
      if (!/^tfs_[0-9a-f-]{36}$/.test(input.questionID)) {
        return yield* new Rejected({ reason: "questionID must be an exact Task question receipt ID" })
      }
      if (!input.body.trim() || Buffer.byteLength(input.body, "utf8") > MAX_BODY_BYTES) {
        return yield* new Rejected({ reason: "Task answer requires nonempty text of at most 4096 UTF-8 bytes" })
      }
      // No dispatch or SessionInput admission here. Parent answers are durable
      // unobserved data until the original child Session is explicitly resumed.
      // The questionID selects a pending relation, NEVER parent authority.
      return yield* db.transaction((tx) => Effect.gen(function* () {
        const parent = yield* tx.select().from(SessionTable)
          .where(eq(SessionTable.id, input.callerSessionID)).get().pipe(Effect.orDie)
        const question = yield* tx.select().from(TaskFeedbackTable)
          .where(eq(TaskFeedbackTable.id, input.questionID)).get().pipe(Effect.orDie)
        if (
          !parent || parent.time_archived !== null ||
          !question || question.kind !== "question" ||
          question.parent_session_id !== input.callerSessionID
        ) return yield* new Rejected({ reason: "Task answer is not authorized for this question and exact parent" })
        const child = yield* tx.select().from(SessionTable)
          .where(eq(SessionTable.id, SessionSchema.ID.make(question.child_session_id))).get().pipe(Effect.orDie)
        if (!child || !activeTaskLineage(parent, child))
          return yield* new Rejected({ reason: "Task answer is not authorized for this question and exact parent" })
        const key = "answer:" + question.id
        const exact = () => tx.select().from(TaskFeedbackTable)
          .where(and(
            eq(TaskFeedbackTable.child_session_id, child.id),
            eq(TaskFeedbackTable.request_key, key),
          )).get().pipe(Effect.orDie)
        const existing = yield* exact()
        if (existing) {
          if (existing.kind !== "answer" || existing.reply_to_id !== question.id || existing.body !== input.body) {
            return yield* new Conflict({ reason: "Question already has a different durable answer; do not silently overwrite it" })
          }
          const observed = yield* tx.select({ time: TaskFeedbackAcknowledgmentTable.time_acknowledged })
            .from(TaskFeedbackAcknowledgmentTable)
            .where(eq(TaskFeedbackAcknowledgmentTable.receipt_id, existing.id)).get().pipe(Effect.orDie)
          return { signal: withAcknowledgment(project(existing), observed?.time), replayed: true }
        }
        const row = {
          id: "tfs_" + randomUUID(),
          parent_session_id: parent.id,
          child_session_id: child.id,
          request_key: key,
          kind: "answer" as const,
          reply_to_id: question.id,
          body: input.body,
          source_message_id: input.sourceMessageID ?? null,
          source_call_id: input.sourceCallID ?? null,
          time_created: Date.now(),
        }
        yield* tx.insert(TaskFeedbackTable).values(row).onConflictDoNothing().run().pipe(Effect.orDie)
        const persisted = yield* exact()
        if (!persisted) return yield* new Rejected({ reason: "Task answer was not durably recorded" })
        if (persisted.kind !== "answer" || persisted.reply_to_id !== question.id || persisted.body !== input.body) {
          return yield* new Conflict({ reason: "Question was answered concurrently with different content" })
        }
        if (persisted.id !== row.id) {
          const observed = yield* tx.select({ time: TaskFeedbackAcknowledgmentTable.time_acknowledged })
            .from(TaskFeedbackAcknowledgmentTable)
            .where(eq(TaskFeedbackAcknowledgmentTable.receipt_id, persisted.id)).get().pipe(Effect.orDie)
          return { signal: withAcknowledgment(project(persisted), observed?.time), replayed: true }
        }
        return { signal: project(persisted), replayed: false }
      })).pipe(Effect.mapError((error) =>
        error instanceof Rejected || error instanceof Conflict
          ? error
          : new Rejected({ reason: "Task answer writer outcome unknown; inspect before retrying the SAME questionID and body" }),
      ))
    })

    /**
     * Durable recipient acknowledgment of one immutable Task receipt.
     * This is an explicit first-party Tool invocation, NOT an automatic read
     * receipt and NOT proof of internal model comprehension or execution.
     * Receipt IDs locate records but never grant recipient authority.
     */
    const acknowledge: Interface["acknowledge"] = Effect.fn("TaskFeedback.acknowledge")(function* (input) {
      const unavailable = new Rejected({ reason: "Task feedback acknowledgment unavailable for this Session" })
      if (!/^tfs_[0-9a-f-]{36}$/.test(input.receiptID) ||
        !input.sourceMessageID || input.sourceMessageID.length > 128 ||
        (input.sourceCallID !== undefined && input.sourceCallID.length > 128)) {
        return yield* unavailable
      }
      // One writer transaction orders revocation checks, original receipt
      // ownership and idempotent acknowledgment admission. Never let a saved
      // receipt bypass live Task-child capability validation.
      return yield* db.transaction((tx) => Effect.gen(function* () {
        const item = yield* tx.select().from(TaskFeedbackTable)
          .where(eq(TaskFeedbackTable.id, input.receiptID)).get().pipe(Effect.orDie)
        if (!item) return yield* unavailable
        const [parent, child] = yield* Effect.all([
          tx.select().from(SessionTable)
            .where(eq(SessionTable.id, SessionSchema.ID.make(item.parent_session_id))).get().pipe(Effect.orDie),
          tx.select().from(SessionTable)
            .where(eq(SessionTable.id, SessionSchema.ID.make(item.child_session_id))).get().pipe(Effect.orDie),
        ])
        if (!activeTaskLineage(parent, child)) return yield* unavailable
        // Only the receiver, not the sender, may acknowledge. A parent's
        // question/read receipt belongs to the parent; a parent's answer
        // belongs to the original child. No siblings, Swarm, or new principals.
        const recipientID = item.kind === "answer" ? child!.id : parent!.id
        if (String(recipientID) !== String(input.callerSessionID)) return yield* unavailable
        const exact = () => tx.select().from(TaskFeedbackAcknowledgmentTable)
          .where(eq(TaskFeedbackAcknowledgmentTable.receipt_id, item.id)).get().pipe(Effect.orDie)
        const existing = yield* exact()
        if (existing) {
          if (existing.observer_session_id !== recipientID) return yield* unavailable
          return { acknowledgment: projectAcknowledgment(existing), replayed: true }
        }
        const row = {
          receipt_id: item.id,
          observer_session_id: recipientID,
          source_message_id: input.sourceMessageID,
          source_call_id: input.sourceCallID ?? null,
          time_acknowledged: Date.now(),
        }
        const admitted = yield* tx.insert(TaskFeedbackAcknowledgmentTable).values(row)
          .onConflictDoNothing().returning({ receiptID: TaskFeedbackAcknowledgmentTable.receipt_id })
          .all().pipe(Effect.orDie)
        const persisted = yield* exact()
        if (!persisted || persisted.observer_session_id !== recipientID) return yield* unavailable
        // A timestamp can collide in the same millisecond; only the actual
        // database INSERT RETURNING row proves this invocation was first.
        return { acknowledgment: projectAcknowledgment(persisted), replayed: admitted.length === 0 }
      })).pipe(Effect.mapError((error) => error instanceof Rejected
        ? error : new Rejected({ reason: "Task acknowledgment writer outcome unknown; retry the SAME receiptID using the same authenticated recipient Session" })))
    })

    /** Exact, parent-scoped receipt expansion for attention hints. */
    const get: Interface["get"] = Effect.fn("TaskFeedback.get")(function* (input) {
      if (!/^tfs_[0-9a-f-]{36}$/.test(input.receiptID)) {
        return yield* new Rejected({ reason: "receiptID must be an exact Task feedback receipt ID" })
      }
      // The receipt is a locator, not a capability or Session selector.
      // Do NOT expose parent-authored answer bodies through the parent view.
      const parent = yield* readDb.select().from(SessionTable)
        .where(eq(SessionTable.id, input.callerSessionID)).get().pipe(Effect.orDie)
      const unavailable = new Rejected({ reason: "Task feedback receipt unavailable for this Session" })
      if (!parent || parent.time_archived !== null) return yield* unavailable
      const item = yield* readDb.select().from(TaskFeedbackTable)
        .where(and(
          eq(TaskFeedbackTable.id, input.receiptID),
          eq(TaskFeedbackTable.parent_session_id, input.callerSessionID),
          ne(TaskFeedbackTable.kind, "answer"),
        )).get().pipe(Effect.orDie)
      if (!item) return yield* unavailable
      // Stored receipt scope alone is insufficient after a child is archived,
      // rebound to another parent, made special, or switched to another model.
      const child = yield* readDb.select().from(SessionTable)
        .where(eq(SessionTable.id, SessionSchema.ID.make(item.child_session_id))).get().pipe(Effect.orDie)
      if (!activeTaskLineage(parent, child)) return yield* unavailable
      const answer = item.kind === "question" ? yield* readDb.select({
        id: TaskFeedbackTable.id,
        createdAt: TaskFeedbackTable.time_created,
      }).from(TaskFeedbackTable)
        .where(and(
          eq(TaskFeedbackTable.parent_session_id, input.callerSessionID),
          eq(TaskFeedbackTable.child_session_id, SessionSchema.ID.make(item.child_session_id)),
          eq(TaskFeedbackTable.request_key, "answer:" + item.id),
          eq(TaskFeedbackTable.kind, "answer"),
          eq(TaskFeedbackTable.reply_to_id, item.id),
        )).get().pipe(Effect.orDie) : undefined
      // A revision never replaces an earlier source receipt. Resolve its
      // one successor through the EXISTING child/request_key unique index.
      const successor = item.kind === "progress" || item.kind === "finding_revision"
        ? yield* readDb.select({ id: TaskFeedbackTable.id })
            .from(TaskFeedbackTable)
            .where(and(
              eq(TaskFeedbackTable.parent_session_id, input.callerSessionID),
              eq(TaskFeedbackTable.child_session_id, SessionSchema.ID.make(item.child_session_id)),
              eq(TaskFeedbackTable.request_key, "revision:" + item.id),
              eq(TaskFeedbackTable.kind, "finding_revision"),
              eq(TaskFeedbackTable.reply_to_id, item.id),
            )).get().pipe(Effect.orDie)
        : undefined
      const observedIDs = answer ? [item.id, answer.id] : [item.id]
      const acknowledgments = yield* readDb.select({
        receiptID: TaskFeedbackAcknowledgmentTable.receipt_id,
        time: TaskFeedbackAcknowledgmentTable.time_acknowledged,
      }).from(TaskFeedbackAcknowledgmentTable)
        .where(inArray(TaskFeedbackAcknowledgmentTable.receipt_id, observedIDs))
        .all().pipe(Effect.orDie)
      const ack = new Map(acknowledgments.map((row) => [row.receiptID, row.time]))
      return withAcknowledgment({
        ...project(item),
        ...(successor ? { supersededByReceiptID: successor.id } : {}),
        ...(answer ? { answerReceiptID: answer.id, answerRecordedAt: answer.createdAt } : {}),
      }, ack.get(item.id), answer ? ack.get(answer.id) : undefined)
    })

    const list: Interface["list"] = Effect.fn("TaskFeedback.list")(function* (input) {
      const requested = input.limit ?? 20
      if (!Number.isSafeInteger(requested) || requested < 1 || requested > MAX_PAGE) {
        return yield* new Rejected({ reason: "Task feedback page limit must be between 1 and 50" })
      }
      // The cursor is a position hint, not an authority token. Each page still
      // derives its parent from the trusted caller and checks it in storage.
      const after = input.cursor
        ? yield* Effect.try({
            try: () => decodeCursor(input.cursor!, "parent", String(input.callerSessionID)),
            catch: () => new Rejected({ reason: INVALID_CURSOR }),
          })
        : undefined
      const parent = yield* readDb.select().from(SessionTable)
        .where(eq(SessionTable.id, input.callerSessionID)).get().pipe(Effect.orDie)
      if (!parent || parent.time_archived !== null)
        return yield* new Rejected({ reason: "Task feedback parent Session is unavailable" })
      const before = after ? or(
        lt(TaskFeedbackTable.time_created, after.createdAt),
        and(eq(TaskFeedbackTable.time_created, after.createdAt), lt(TaskFeedbackTable.id, after.id)),
      ) : undefined
      // Bounded over-scan protects content egress when a child capability was
      // revoked AFTER its feedback was written. A short/empty page with a
      // nextCursor means "more to inspect", never "no authorized feedback".
      // Cursor advances over scanned rows, but not past unreturned valid rows.
      const scanLimit = Math.min(100, Math.max(10, requested * 2))
      const rows = yield* readDb.select().from(TaskFeedbackTable)
        .where(and(
          eq(TaskFeedbackTable.parent_session_id, input.callerSessionID),
          ne(TaskFeedbackTable.kind, "answer"),
          ...(before ? [before] : []),
        ))
        .orderBy(desc(TaskFeedbackTable.time_created), desc(TaskFeedbackTable.id))
        .limit(scanLimit + 1).all().pipe(Effect.orDie)
      const scanned = rows.slice(0, scanLimit)
      const childIDs = [...new Set(scanned.map((item) => SessionSchema.ID.make(item.child_session_id)))]
      const children = childIDs.length > 0
        ? yield* readDb.select().from(SessionTable)
            .where(inArray(SessionTable.id, childIDs)).all().pipe(Effect.orDie)
        : []
      const childrenByID = new Map(children.map((child) => [String(child.id), child]))
      const page: typeof scanned = []
      let consumed = 0
      for (const item of scanned) {
        consumed++
        if (!activeTaskLineage(parent, childrenByID.get(item.child_session_id))) continue
        page.push(item)
        if (page.length >= requested) break
      }
      const questions = page.filter((item) => item.kind === "question").map((item) => item.id)
      const answers = questions.length > 0
        ? yield* readDb.select({
            replyToID: TaskFeedbackTable.reply_to_id,
            id: TaskFeedbackTable.id,
            createdAt: TaskFeedbackTable.time_created,
          }).from(TaskFeedbackTable)
          .where(and(
            eq(TaskFeedbackTable.parent_session_id, input.callerSessionID),
            eq(TaskFeedbackTable.kind, "answer"),
            inArray(TaskFeedbackTable.reply_to_id, questions),
          )).all().pipe(Effect.orDie)
        : []
      const answerByQuestion = new Map(answers.flatMap((row) => row.replyToID
        ? [[row.replyToID, { id: row.id, at: row.createdAt }] as const]
        : []))
      // Resolve successor links in ONE bounded page query, not N+1.
      // Match child + parent + exact predecessor so another child's
      // identically named key can never mark a finding superseded.
      const revisable = page.filter((item) => item.kind === "progress" || item.kind === "finding_revision")
      const successors = revisable.length > 0
        ? yield* readDb.select({
            id: TaskFeedbackTable.id,
            childSessionID: TaskFeedbackTable.child_session_id,
            replyToID: TaskFeedbackTable.reply_to_id,
          }).from(TaskFeedbackTable).where(and(
            eq(TaskFeedbackTable.parent_session_id, input.callerSessionID),
            eq(TaskFeedbackTable.kind, "finding_revision"),
            inArray(TaskFeedbackTable.request_key, revisable.map((item) => "revision:" + item.id)),
          )).all().pipe(Effect.orDie)
        : []
      const successorByPrior = new Map(successors.flatMap((item) =>
        item.replyToID ? [[item.childSessionID + ":" + item.replyToID, item.id] as const] : [],
      ))
      // O(1) additional indexed batch query for the visible page AND its
      // correlated parent answers. Never fetch answer body in a parent view.
      const ackIDs = [...page.map((row) => row.id), ...answers.map((row) => row.id)]
      const acknowledgments = ackIDs.length > 0
        ? yield* readDb.select({
            receiptID: TaskFeedbackAcknowledgmentTable.receipt_id,
            time: TaskFeedbackAcknowledgmentTable.time_acknowledged,
          }).from(TaskFeedbackAcknowledgmentTable)
            .where(inArray(TaskFeedbackAcknowledgmentTable.receipt_id, ackIDs)).all().pipe(Effect.orDie)
        : []
      const acknowledgmentByReceipt = new Map(acknowledgments.map((row) => [row.receiptID, row.time]))
      // The cursor is the last *scanned* receipt (or the last returned
      // visible receipt if we reached requested). Do not jump over evidence.
      const complete = rows.length <= consumed
      const last = scanned.at(consumed - 1)
      return {
        items: page.map((item) => {
          const answer = answerByQuestion.get(item.id)
          return withAcknowledgment({
            ...project(item),
            ...(successorByPrior.has(item.child_session_id + ":" + item.id)
              ? { supersededByReceiptID: successorByPrior.get(item.child_session_id + ":" + item.id) } : {}),
            ...(answer ? { answerReceiptID: answer.id, answerRecordedAt: answer.at } : {}),
          }, acknowledgmentByReceipt.get(item.id), answer ? acknowledgmentByReceipt.get(answer.id) : undefined)
        }),
        complete,
        ...(!complete && last ? { nextCursor: encodeCursor({
          version: 2, scope: "parent", sessionID: String(input.callerSessionID), createdAt: last.time_created, id: last.id,
        }) } : {}),
      }
    })
    const replies: Interface["replies"] = Effect.fn("TaskFeedback.replies")(function* (input) {
      const requested = input.limit ?? 20
      if (!Number.isSafeInteger(requested) || requested < 1 || requested > MAX_PAGE) {
        return yield* new Rejected({ reason: "Task reply page limit must be between 1 and 50" })
      }
      // Reading answers cannot manufacture a Task-child identity merely from
      // knowledge of a question ID or a cursor returned to a different caller.
      const child = yield* readDb.select().from(SessionTable)
        .where(eq(SessionTable.id, input.callerSessionID)).get().pipe(Effect.orDie)
      if (!child || !child.parent_id) return yield* new Rejected({ reason: DENIED })
      const parent = yield* readDb.select().from(SessionTable)
        .where(eq(SessionTable.id, child.parent_id)).get().pipe(Effect.orDie)
      if (!parent || !activeTaskLineage(parent, child)) return yield* new Rejected({ reason: DENIED })
      const after = input.cursor
        ? yield* Effect.try({
            try: () => decodeCursor(input.cursor!, "child", String(input.callerSessionID)),
            catch: () => new Rejected({ reason: INVALID_CURSOR }),
          })
        : undefined
      const before = after ? or(
        lt(TaskFeedbackTable.time_created, after.createdAt),
        and(eq(TaskFeedbackTable.time_created, after.createdAt), lt(TaskFeedbackTable.id, after.id)),
      ) : undefined
      const rows = yield* readDb.select().from(TaskFeedbackTable)
        .where(and(
          eq(TaskFeedbackTable.child_session_id, child.id),
          eq(TaskFeedbackTable.parent_session_id, parent.id),
          eq(TaskFeedbackTable.kind, "answer"),
          ...(before ? [before] : []),
        ))
        .orderBy(desc(TaskFeedbackTable.time_created), desc(TaskFeedbackTable.id))
        .limit(requested + 1).all().pipe(Effect.orDie)
      const page = rows.slice(0, requested)
      const complete = rows.length <= requested
      const last = page.at(-1)
      const acknowledgments = page.length > 0
        ? yield* readDb.select({
            receiptID: TaskFeedbackAcknowledgmentTable.receipt_id,
            time: TaskFeedbackAcknowledgmentTable.time_acknowledged,
          }).from(TaskFeedbackAcknowledgmentTable)
            .where(inArray(TaskFeedbackAcknowledgmentTable.receipt_id, page.map((row) => row.id)))
            .all().pipe(Effect.orDie)
        : []
      const ackByReceipt = new Map(acknowledgments.map((row) => [row.receiptID, row.time]))
      return {
        items: page.map((item) => withAcknowledgment(project(item), ackByReceipt.get(item.id))),
        complete,
        ...(!complete && last ? { nextCursor: encodeCursor({
          version: 2, scope: "child", sessionID: String(input.callerSessionID),
          createdAt: last.time_created, id: last.id,
        }) } : {}),
      }
    })

    const attention: Interface["attention"] = Effect.fn("TaskFeedback.attention")(function* (input) {
      // One identical authority owner and indexed unanswered-question query
      // across the direct child and bounded cohort views. A missing/archived/
      // forged child remains a denial, NEVER a misleading empty list.
      const batch = yield* attentionMany({
        callerSessionID: input.callerSessionID,
        childSessionIDs: [input.childSessionID],
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      })
      const found = batch.items[0]?.attention
      if (!found || batch.unavailable > 0) return yield* new Rejected({ reason: DENIED })
      return found
    })

    const attentionMany: Interface["attentionMany"] = Effect.fn("TaskFeedback.attentionMany")(function* (input) {
      const limit = input.limit ?? 3
      const requested = [...new Set(input.childSessionIDs)]
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10 || requested.length > MAX_PAGE) {
        return yield* new Rejected({ reason: "Task attention batch requires at most 50 distinct children and a per-child limit of 1-10" })
      }
      // Parent identity comes from the native Tool.Context. The model cannot
      // choose a different sender, and a child ID is NOT a capability token.
      const parent = yield* readDb.select().from(SessionTable)
        .where(eq(SessionTable.id, input.callerSessionID)).get().pipe(Effect.orDie)
      if (!parent || parent.time_archived !== null) return yield* new Rejected({ reason: DENIED })
      if (requested.length === 0) {
        return { items: [], inspectedTaskChildren: 0, unavailable: 0 }
      }
      const children = yield* readDb.select().from(SessionTable)
        .where(inArray(SessionTable.id, requested)).all().pipe(Effect.orDie)
      const byID = new Map(children.map((child) => [String(child.id), child]))
      const valid: typeof children = []
      for (const id of requested) {
        const child = byID.get(String(id))
        // Mixed-parent requests fail as ONE operation; never partially expose
        // another parent's question receipts just because its IDs were guessed.
        if (!child || child.parent_id !== parent.id ||
          child.project_id !== parent.project_id || child.directory !== parent.directory) {
          return yield* new Rejected({ reason: DENIED })
        }
        if (!activeTaskLineage(parent, child)) continue
        valid.push(child)
      }
      const eligible = valid.map((child) => child.id)
      const buckets = new Map<string, string[]>()
      const revisionBuckets = new Map<string, string[]>()
      for (const child of valid) {
        buckets.set(String(child.id), [])
        revisionBuckets.set(String(child.id), [])
      }
      if (eligible.length > 0) {
        const answer = alias(TaskFeedbackTable, "task_feedback_attention_batch_answer")
        // The child/request-key unique index lets the left join resolve
        // answer:<question-id> without scanning all parent answer rows.
        // A window rank bounds projection to limit+1 IDs PER child, even if
        // an earlier sibling authored thousands of questions.
        const ranked = readDb.select({
          childSessionID: TaskFeedbackTable.child_session_id,
          id: TaskFeedbackTable.id,
          ordinal: sql<number>`row_number() over (partition by ${TaskFeedbackTable.child_session_id} order by ${TaskFeedbackTable.time_created} desc, ${TaskFeedbackTable.id} desc)`.as("ordinal"),
        }).from(TaskFeedbackTable).leftJoin(answer, and(
          eq(answer.child_session_id, TaskFeedbackTable.child_session_id),
          eq(answer.request_key, sql<string>`'answer:' || ${TaskFeedbackTable.id}`),
          eq(answer.kind, "answer"),
          eq(answer.reply_to_id, TaskFeedbackTable.id),
        )).where(and(
          eq(TaskFeedbackTable.parent_session_id, input.callerSessionID),
          inArray(TaskFeedbackTable.child_session_id, eligible),
          eq(TaskFeedbackTable.kind, "question"),
          isNull(answer.id),
        )).as("task_feedback_ranked_pending")
        const pending = yield* readDb.select().from(ranked)
          .where(lte(ranked.ordinal, limit + 1))
          .orderBy(ranked.childSessionID, ranked.ordinal).all().pipe(Effect.orDie)
        for (const row of pending) buckets.get(String(row.childSessionID))?.push(row.id)

        // One indexed, bounded-by-child query for revision receipts that the
        // parent has NOT explicitly acknowledged. The acknowledgment join is
        // not a read receipt: get/list never write it, and absence does NOT
        // prove that a model has not consumed the revised evidence.
        const rankedRevisions = readDb.select({
          childSessionID: TaskFeedbackTable.child_session_id,
          id: TaskFeedbackTable.id,
          ordinal: sql<number>`row_number() over (partition by ${TaskFeedbackTable.child_session_id} order by ${TaskFeedbackTable.time_created} desc, ${TaskFeedbackTable.id} desc)`.as("ordinal"),
        }).from(TaskFeedbackTable).leftJoin(TaskFeedbackAcknowledgmentTable,
          eq(TaskFeedbackAcknowledgmentTable.receipt_id, TaskFeedbackTable.id),
        ).where(and(
          eq(TaskFeedbackTable.parent_session_id, input.callerSessionID),
          inArray(TaskFeedbackTable.child_session_id, eligible),
          eq(TaskFeedbackTable.kind, "finding_revision"),
          isNull(TaskFeedbackAcknowledgmentTable.receipt_id),
        )).as("task_feedback_ranked_unacknowledged_revision")
        const revisions = yield* readDb.select().from(rankedRevisions)
          .where(lte(rankedRevisions.ordinal, limit + 1))
          .orderBy(rankedRevisions.childSessionID, rankedRevisions.ordinal).all().pipe(Effect.orDie)
        for (const row of revisions) revisionBuckets.get(String(row.childSessionID))?.push(row.id)
      }
      return {
        items: valid.map((child) => {
          const ids = buckets.get(String(child.id)) ?? []
          const revisions = revisionBuckets.get(String(child.id)) ?? []
          return {
            childSessionID: String(child.id),
            attention: {
              questionIDs: ids.slice(0, limit),
              more: ids.length > limit,
              ...(revisions.length > 0 ? {
                findingRevisionIDs: revisions.slice(0, limit),
                moreFindingRevisions: revisions.length > limit,
              } : {}),
              contentTrust: "untrusted-child-data" as const,
            },
          }
        }),
        inspectedTaskChildren: requested.length,
        unavailable: requested.length - valid.length,
      }
    })

    return Service.of({ append, revise, reply, get, acknowledge, list, replies, attention, attentionMany })
  }),
)
export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
