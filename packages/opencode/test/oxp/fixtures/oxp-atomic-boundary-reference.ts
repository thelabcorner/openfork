/**
 * Test-only reference atomic boundary for the OXP activity + EventV2 history
 * contract. NOT production code and not imported by the application.
 *
 * One immediate SQLite transaction writes the parent/invocation/detail/link
 * rows, event_sequence/event row, and owner metadata, then returns a post-commit
 * notify callback. A projector callback runs inside the transaction and rolls
 * everything back if it fails. Duplicate begin/settle inputs are compared by
 * exact type/aggregate/seq/data/owner against the durable winner and either
 * return the existing result or fail with AtomicBoundaryConflict; the adapter
 * never overwrites a mismatch. Non-idempotent settlement effects run only after
 * the durable winner commits, so a duplicate retry cannot replay them.
 */
import { Database as NativeSQLite } from "bun:sqlite"
import { Schema } from "effect"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"

export const atomicEventType = (kind: "admitted" | "settled") =>
  EventV2.versionedType(
    kind === "admitted"
      ? OxpActivity.HistoryEvent.InvocationAdmitted.type
      : OxpActivity.HistoryEvent.InvocationSettled.type,
    1,
  )

const atomicDefinition = (kind: "admitted" | "settled") =>
  kind === "admitted" ? OxpActivity.HistoryEvent.InvocationAdmitted : OxpActivity.HistoryEvent.InvocationSettled

const admittedData = (
  activityID: string,
  invocationID: string,
  hostRunID: string,
  plane: string,
  tool: string,
  value: string,
) => ({
  activityID,
  invocationID,
  hostRunID,
  plane,
  tool,
  request: { value },
  requestProvenance: "original",
  requestPayloadState: "inline",
  startedAt: 1,
  turnKind: "attributed",
})

const settledData = (activityID: string, invocationID: string, value: string) => ({
  activityID,
  invocationID,
  status: "success",
  outcome: { value },
  outcomeProvenance: "original",
  outcomePayloadState: "inline",
  completedAt: 2,
})

export const admittedAtomicEvent = (
  id: string,
  activityID: string,
  invocationID: string,
  hostRunID: string,
  plane: string,
  tool: string,
  value: string,
  ownerID?: string,
) => ({
  id,
  type: atomicEventType("admitted"),
  aggregateID: activityID,
  data: admittedData(activityID, invocationID, hostRunID, plane, tool, value),
  ...(ownerID === undefined ? {} : { ownerID }),
})

export const settledAtomicEvent = (
  id: string,
  activityID: string,
  invocationID: string,
  value: string,
  ownerID?: string,
) => ({
  id,
  type: atomicEventType("settled"),
  aggregateID: activityID,
  data: settledData(activityID, invocationID, value),
  ...(ownerID === undefined ? {} : { ownerID }),
})

export class AtomicBoundaryConflict extends Error {
  readonly _tag = "ATOMIC_BOUNDARY_CONFLICT"
}

export type AtomicEvent = {
  readonly id: string
  readonly type: string
  readonly aggregateID: string
  readonly data: Record<string, unknown>
  readonly ownerID?: string
}

export type BeginAtomicInput = {
  readonly db: string
  readonly activityID: string
  readonly invocationID: string
  readonly hostRunID: string
  readonly plane: string
  readonly tool: string
  readonly event: AtomicEvent
  readonly detail?: Record<string, unknown>
  readonly initialLinks?: ReadonlyArray<{
    readonly kind: string
    readonly ref: string
    readonly relation: string
    readonly label?: string
  }>
  readonly projector?: () => void
}

export type AtomicResult = {
  readonly status: "committed" | "existing"
  readonly activityID: string
  readonly invocationID: string
  readonly eventID: string
  readonly seq: number
  readonly notify: () => void
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const payload = (event: AtomicEvent) => {
  const definition = event.type === atomicEventType("admitted") ? atomicDefinition("admitted") : event.type === atomicEventType("settled") ? atomicDefinition("settled") : undefined
  return JSON.stringify(definition === undefined ? event.data : Schema.encodeUnknownSync(definition.data)(event.data))
}

const open = async (filename: string) => {
  const db = new NativeSQLite(filename)
  db.exec("PRAGMA busy_timeout = 5000")
  db.exec("PRAGMA foreign_keys = ON")
  let acquired = false
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      db.exec("BEGIN IMMEDIATE")
      acquired = true
      break
    } catch (cause) {
      if (!/busy|locked/i.test(String(cause))) throw cause
      await sleep(10)
    }
  }
  if (!acquired) {
    db.close()
    throw new Error("atomic boundary could not acquire BEGIN IMMEDIATE")
  }
  return db
}

const existingEvent = (db: NativeSQLite, event: AtomicEvent) => {
  const row = db
    .query(
      "SELECT e.type, e.aggregate_id, e.seq, e.data, s.owner_id FROM event e LEFT JOIN event_sequence s ON s.aggregate_id = e.aggregate_id WHERE e.id = ?",
    )
    .get(event.id) as
    | { type: string; aggregate_id: string; seq: number; data: unknown; owner_id: string | null }
    | null
  if (row === null) return undefined
  const stored = typeof row.data === "string" ? row.data : JSON.stringify(row.data)
  return { ...row, data: stored }
}

const existingInvocation = (db: NativeSQLite, invocationID: string) =>
  db.query("SELECT id FROM oxp_invocation WHERE id = ?").get(invocationID) as { id: string } | null

const assertSameWinner = (event: AtomicEvent, existing: ReturnType<typeof existingEvent>) => {
  if (existing === undefined || existing.type !== event.type || existing.aggregate_id !== event.aggregateID) {
    throw new AtomicBoundaryConflict("duplicate invocation has a different event identity")
  }
  if ((existing.owner_id ?? undefined) !== event.ownerID) {
    throw new AtomicBoundaryConflict("duplicate invocation has a different owner")
  }
  if (existing.data !== payload(event)) {
    throw new AtomicBoundaryConflict("duplicate invocation has different event data")
  }
}

const nextSeq = (db: NativeSQLite, aggregateID: string, ownerID?: string) => {
  const row = db.query("SELECT seq FROM event_sequence WHERE aggregate_id = ?").get(aggregateID) as { seq: number } | null
  const seq = row === null ? 0 : Number(row.seq) + 1
  if (row === null) {
    db.query("INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (?, ?, ?)").run(
      aggregateID,
      seq,
      ownerID ?? null,
    )
  } else {
    db.query("UPDATE event_sequence SET seq = ?, owner_id = ? WHERE aggregate_id = ?").run(
      seq,
      ownerID ?? null,
      aggregateID,
    )
  }
  return seq
}

export const beginAtomic = async (input: BeginAtomicInput): Promise<AtomicResult> => {
  const db = await open(input.db)
  try {
    const invocation = existingInvocation(db, input.invocationID)
    const event = existingEvent(db, input.event)
    if (invocation !== null || event !== undefined) {
      if (invocation === null || event === undefined) {
        throw new AtomicBoundaryConflict("partial atomic boundary state")
      }
      assertSameWinner(input.event, event)
      db.exec("ROLLBACK")
      return {
        status: "existing",
        activityID: input.activityID,
        invocationID: input.invocationID,
        eventID: input.event.id,
        seq: Number(event.seq),
        notify: () => undefined,
      }
    }

    db.query(
      "INSERT OR IGNORE INTO oxp_parent_activity (id, first_seen_at, last_seen_at) VALUES (?, 1, 1)",
    ).run(input.activityID)
    db.query(
      "INSERT INTO oxp_invocation (id, activity_id, host_run_id, plane, tool, status, time_started) VALUES (?, ?, ?, ?, ?, 'running', 1)",
    ).run(input.invocationID, input.activityID, input.hostRunID, input.plane, input.tool)
    if (input.detail !== undefined) {
      db.query("INSERT INTO oxp_invocation_detail (invocation_id, request) VALUES (?, ?)").run(
        input.invocationID,
        JSON.stringify(input.detail),
      )
    }
    for (const link of input.initialLinks ?? []) {
      db.query(
        "INSERT OR IGNORE INTO oxp_invocation_link (invocation_id, kind, ref, label, relation) VALUES (?, ?, ?, ?, ?)",
      ).run(input.invocationID, link.kind, link.ref, link.label ?? null, link.relation)
    }
    const seq = nextSeq(db, input.event.aggregateID, input.event.ownerID)
    db.query("INSERT INTO event (id, aggregate_id, seq, type, data) VALUES (?, ?, ?, ?, ?)").run(
      input.event.id,
      input.event.aggregateID,
      seq,
      input.event.type,
      payload(input.event),
    )
    input.projector?.()
    db.exec("COMMIT")
    let notified = false
    return {
      status: "committed",
      activityID: input.activityID,
      invocationID: input.invocationID,
      eventID: input.event.id,
      seq,
      notify: () => {
        if (notified) return
        notified = true
      },
    }
  } catch (cause) {
    try {
      db.exec("ROLLBACK")
    } catch {}
    throw cause
  } finally {
    db.close()
  }
}

export type SettleAtomicInput = {
  readonly db: string
  readonly activityID: string
  readonly invocationID: string
  readonly event: AtomicEvent
  /** Non-idempotent tool effect: only the winning settlement may execute it. */
  readonly tool?: () => void
}

export const settleAtomic = async (input: SettleAtomicInput): Promise<AtomicResult> => {
  const db = await open(input.db)
  try {
    const invocation = existingInvocation(db, input.invocationID)
    if (invocation === null) throw new AtomicBoundaryConflict("cannot settle missing invocation")
    const event = existingEvent(db, input.event)
    if (event !== undefined) {
      assertSameWinner(input.event, event)
      db.exec("ROLLBACK")
      return {
        status: "existing",
        activityID: input.activityID,
        invocationID: input.invocationID,
        eventID: input.event.id,
        seq: Number(event.seq),
        notify: () => undefined,
      }
    }
    // The conditional status update is the durable settlement fence. A second
    // settlement with a different event ID must not run the tool or insert an
    // event, even if the first event row was already observed.
    const settled = db
      .query("UPDATE oxp_invocation SET status = 'success', time_completed = 2 WHERE id = ? AND status = 'running' RETURNING id")
      .get(input.invocationID) as { id: string } | null
    if (settled === null) throw new AtomicBoundaryConflict("invocation already settled by a different event")
    const seq = nextSeq(db, input.event.aggregateID, input.event.ownerID)
    db.query("INSERT INTO event (id, aggregate_id, seq, type, data) VALUES (?, ?, ?, ?, ?)").run(
      input.event.id,
      input.event.aggregateID,
      seq,
      input.event.type,
      payload(input.event),
    )
    db.exec("COMMIT")
    // A non-idempotent tool effect belongs to the caller only after the durable
    // winner exists. If it fails now, the settlement remains committed and a
    // retry with the same event ID observes the existing winner instead of
    // replaying the tool.
    input.tool?.()
    return {
      status: "committed",
      activityID: input.activityID,
      invocationID: input.invocationID,
      eventID: input.event.id,
      seq,
      notify: () => undefined,
    }
  } catch (cause) {
    try {
      db.exec("ROLLBACK")
    } catch {}
    throw cause
  } finally {
    db.close()
  }
}
