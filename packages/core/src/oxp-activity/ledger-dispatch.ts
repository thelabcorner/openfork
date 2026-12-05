/**
 * Permanent OXP ledger dispatch fence (NOT enabled in the installed host).
 *
 * Admission and execution are different durable facts. A caller-reserved
 * invocation must be persisted with its ORIGINAL EventV2 admitted history AND
 * an unclaimed dispatch row in the SAME outer SQLite transaction. Only the
 * first acknowledged atomic transition from admitted -> claimed can authorize
 * one dispatch attempt. A crash after that transition leaves CLAIMED forever:
 * "running", a lost COMMIT ACK, or a completed worker without a receipt must
 * NEVER cause automatic replay of a potentially mutating tool.
 *
 * This ledger-specific protocol table is intentionally NOT a native Core
 * migration. It is installed exclusively by OxpLedgerSchema.prepareOffline
 * after the canonical 19-table EventV2/OXP schema, and required by every
 * existingLayer startup. Legacy migrated invocations have no dispatch claim
 * and are NEVER eligible for execution.
 */
export * as OxpLedgerDispatch from "./ledger-dispatch"

import { createHash } from "node:crypto"
import { sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { DatabaseShape } from "../database/database"
import type { EventV2 } from "../event"
import { OxpActivitySchema } from "./schema"
import type { BeginResult } from "./activity"
import { OxpHistoryRecorder } from "./history-recorder"
import type { AdmitInput } from "./history-envelope"
import { canonicalJson } from "./history-envelope"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerChangeSequenceDDL } from "./ledger-change-sequence-ddl"
import { OxpLedgerExecutionIntent } from "./ledger-execution-intent"
import { OxpLedgerMigrationPlan } from "./ledger-migration-plan"
import { phaseEventID } from "./history-event-id"

export const TABLE = "oxp_ledger_dispatch_claim"
/**
 * Privacy-minimal replay fence for erased OXP invocations. The ONLY surviving
 * field is the invocation ID; no separate activity/Session/root identity,
 * arguments, original request/outcome, claim token, or completedAt survives.
 *
 * IMPORTANT PRIVACY LIMITATION: current oxpi_ IDs contain a time-derived
 * prefix as well as random bytes; historical IDs are only startsWith-checked
 * and could be longer than the current format. This is a replay-prevention
 * retention exception, NOT anonymization or physical on-disk secure erasure.
 * A hash-only table would need a trusted deterministic SQL hash available to
 * BOTH the BEFORE DELETE and BEFORE INSERT triggers on every SQLite handle.
 * Bun's bundled SQLite has no sha3()/sha256() builtin. Do NOT replace this
 * exact barrier with a host-only digest check and claim deletion is safe.
 *
 * Unlike the dispatch-claim row, the tombstone has NO FK to the invocation,
 * so privacy deletion can purge canonical EventV2 and all executable evidence
 * without ever making the same call ID eligible for admission again.
 *
 * SQL triggers—not a best-effort host callback—enforce this for the legacy
 * parent-cascade path, direct delete, unreserved insert and OR REPLACE. This
 * schema is PRIVATE-LEDGER-ONLY; native Session SQLite remains unchanged.
 */
export const RETIRED_TABLE = "oxp_ledger_retired_invocation"
export const RETIRED_DDL = `CREATE TABLE "${RETIRED_TABLE}" (
  invocation_id TEXT NOT NULL PRIMARY KEY CHECK(length(invocation_id) > 0)
)`
export const RETIRE_DELETE_TRIGGER = `CREATE TRIGGER oxp_ledger_retire_deleted_invocation
  BEFORE DELETE ON oxp_invocation
  BEGIN INSERT OR IGNORE INTO "${RETIRED_TABLE}"(invocation_id) VALUES(OLD.id); END`
export const REJECT_REUSE_TRIGGER = `CREATE TRIGGER oxp_ledger_reject_retired_or_duplicate_invocation
  BEFORE INSERT ON oxp_invocation
  WHEN EXISTS(SELECT 1 FROM "${RETIRED_TABLE}" WHERE invocation_id = NEW.id)
    OR EXISTS(SELECT 1 FROM oxp_invocation WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'OXP invocation ID was retired or already used'); END`
export const REJECT_RETIRE_DELETE_TRIGGER = `CREATE TRIGGER oxp_ledger_retired_invocation_no_delete
  BEFORE DELETE ON "${RETIRED_TABLE}"
  BEGIN SELECT RAISE(ABORT, 'OXP retired invocation fence is immutable'); END`
export const REJECT_RETIRE_UPDATE_TRIGGER = `CREATE TRIGGER oxp_ledger_retired_invocation_no_update
  BEFORE UPDATE ON "${RETIRED_TABLE}"
  BEGIN SELECT RAISE(ABORT, 'OXP retired invocation fence is immutable'); END`
export const REJECT_ID_MUTATION_TRIGGER = `CREATE TRIGGER oxp_ledger_invocation_id_no_update
  BEFORE UPDATE OF id ON oxp_invocation
  WHEN OLD.id != NEW.id
  BEGIN SELECT RAISE(ABORT, 'OXP invocation ID is immutable'); END`
export const MIGRATION_DDL = `CREATE TABLE "${TABLE}" (
  invocation_id TEXT NOT NULL PRIMARY KEY,
  generation INTEGER NOT NULL CHECK(generation > 0),
  host_run_id TEXT NOT NULL CHECK(length(host_run_id) BETWEEN 1 AND 128),
  request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  execution_digest TEXT NOT NULL CHECK(length(execution_digest) = 64 AND execution_digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN ('admitted','claimed')),
  claim_token TEXT,
  claimed_at INTEGER,
  CONSTRAINT fk_oxp_ledger_dispatch_invocation
    FOREIGN KEY(invocation_id) REFERENCES oxp_invocation(id) ON DELETE CASCADE,
  CONSTRAINT oxp_ledger_dispatch_state_check CHECK(
    (state = 'admitted' AND claim_token IS NULL AND claimed_at IS NULL) OR
    (state = 'claimed' AND length(claim_token) = 64
      AND claim_token NOT GLOB '*[^0-9a-f]*' AND claimed_at > 0)
  )
)`
export const STATE_TRIGGER = `CREATE TRIGGER oxp_ledger_dispatch_no_claim_reset
  BEFORE UPDATE ON "${TABLE}" WHEN OLD.state = 'claimed'
  BEGIN SELECT RAISE(ABORT, 'OXP dispatch claim is irreversible'); END`
export const REVIEWED_DDL = Object.freeze([
  { kind: "table" as const, name: TABLE, sql: MIGRATION_DDL },
  { kind: "trigger" as const, name: "oxp_ledger_dispatch_no_claim_reset", sql: STATE_TRIGGER },
  { kind: "table" as const, name: RETIRED_TABLE, sql: RETIRED_DDL },
  { kind: "trigger" as const, name: "oxp_ledger_retire_deleted_invocation", sql: RETIRE_DELETE_TRIGGER },
  { kind: "trigger" as const, name: "oxp_ledger_reject_retired_or_duplicate_invocation", sql: REJECT_REUSE_TRIGGER },
  { kind: "trigger" as const, name: "oxp_ledger_retired_invocation_no_delete", sql: REJECT_RETIRE_DELETE_TRIGGER },
  { kind: "trigger" as const, name: "oxp_ledger_retired_invocation_no_update", sql: REJECT_RETIRE_UPDATE_TRIGGER },
  { kind: "trigger" as const, name: "oxp_ledger_invocation_id_no_update", sql: REJECT_ID_MUTATION_TRIGGER },
  // Private-only, physical SQLite monotonic commit watermark. All canonical
  // schema/install/offline-copy/rollback comparisons already include this
  // reviewed supplemental DDL; never extend the native Session schema.
  ...OxpLedgerChangeSequenceDDL.REVIEWED_DDL,
])

export class DispatchClaimRejected extends Error {
  readonly _tag = "OXP_LEDGER_DISPATCH_CLAIM_REJECTED"
  constructor(readonly reason: string) {
    super("OXP ledger dispatch claim refused: " + reason)
    this.name = "DispatchClaimRejected"
  }
}

const TOKEN = /^[0-9a-f]{64}$/

const preparedRequests = new WeakSet<object>()
/** Immutable JSON bytes captured outside the SQLite writer. The event
 * publisher receives a copy from the same snapshot whose SHA-256 is stored
 * with the dispatch claim. No raw request content goes into the claim row. */
export function prepareRequest(request: Readonly<Record<string, unknown>>) {
  const json = JSON.stringify(request)
  if (!json || json[0] !== "{") throw new DispatchClaimRejected("request must be a JSON record")
  const digest = createHash("sha256").update("openfork:oxp-ledger-dispatch-request:v1\0").update(json).digest("hex")
  const value = Object.freeze({ digest, read: (): Readonly<Record<string, unknown>> => JSON.parse(json) })
  preparedRequests.add(value)
  return value
}
export type PreparedRequest = ReturnType<typeof prepareRequest>
function assertPrepared(value: PreparedRequest) {
  if (!value || !preparedRequests.has(value) || !TOKEN.test(value.digest)) {
    throw new DispatchClaimRejected("claim is not bound to a trusted request snapshot")
  }
}

export interface ReserveInput {
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly activityID: OxpActivitySchema.ActivityID
  readonly hostRunID: string
  readonly plane: OxpActivitySchema.Plane
  readonly tool: string
  readonly action?: string
  readonly rootID?: string
  readonly prepared: PreparedRequest
  readonly execution: OxpLedgerExecutionIntent.Prepared
}

/** ONLY call within the trusted beginReservedWithHistory precommit callback,
 * passing the exact shared transaction writer. Never call this from the
 * ordinary native OXP recorder, during cutover, or after a tool has executed.
 * A rollback of the surrounding transaction must roll back this row too. */
export function reserve(
  writer: Pick<DatabaseShape, "get" | "run">,
  expected: OxpLedgerGeneration.Expected,
  input: ReserveInput,
) {
  return Effect.gen(function* () {
    Schema.decodeUnknownSync(OxpActivitySchema.InvocationID)(input.invocationID)
    Schema.decodeUnknownSync(OxpActivitySchema.ActivityID)(input.activityID)
    if (
      Buffer.byteLength(input.invocationID, "utf8") > 128 ||
      Buffer.byteLength(input.hostRunID, "utf8") > 128 ||
      !input.hostRunID
    ) {
      return yield* Effect.fail(new DispatchClaimRejected("invalid reserved invocation or host-run identity"))
    }
    assertPrepared(input.prepared)
    const intent = OxpLedgerExecutionIntent.prove(input.execution, {
      hostRunID: input.hostRunID,
      plane: input.plane,
      tool: input.tool,
      action: input.action,
      rootID: input.rootID,
    })
    yield* OxpLedgerGeneration.requireActive(writer, expected)
    const row = yield* writer
      .get<{
        activity_id: string
        host_run_id: string
        plane: string
        tool: string
        action: string | null
        root_id: string | null
      }>(
        sql`
      SELECT activity_id, host_run_id, plane, tool, action, root_id FROM oxp_invocation
      WHERE id = ${input.invocationID}
    `,
      )
      .pipe(Effect.orDie)
    if (
      !row ||
      row.activity_id !== input.activityID ||
      row.host_run_id !== input.hostRunID ||
      row.plane !== input.plane ||
      row.tool !== input.tool ||
      (row.action ?? undefined) !== input.action ||
      (row.root_id ?? undefined) !== input.rootID
    )
      return yield* Effect.fail(
        new DispatchClaimRejected("reserved invocation does not belong to its acknowledged writer"),
      )
    yield* writer
      .run(
        sql`
      INSERT INTO oxp_ledger_dispatch_claim(invocation_id,generation,host_run_id,request_digest,execution_digest,state)
      VALUES (${input.invocationID},${expected.generation},${input.hostRunID},${input.prepared.digest},${intent.digest},'admitted')
    `,
      )
      .pipe(Effect.orDie)
    return { status: "admitted" as const, dispatchPermitted: false as const }
  })
}

/** Trusted atomic publisher: exactly one captured request supplies both
 * the content digest and the ORIGINAL admitted EventV2 body. Must be invoked
 * via beginReservedWithHistory's shared precommit writer. */
export function admitReserved(
  writer: Pick<DatabaseShape, "get" | "run">,
  expected: OxpLedgerGeneration.Expected,
  events: EventV2.Interface,
  input: Omit<AdmitInput, "request">,
  prepared: PreparedRequest,
  execution: OxpLedgerExecutionIntent.Prepared,
) {
  return Effect.gen(function* () {
    yield* reserve(writer, expected, { ...input, prepared, execution })
    return yield* OxpHistoryRecorder.admitDeferred(events, { ...input, request: prepared.read() })
  })
}

export interface ClaimInput {
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly hostRunID: string
  readonly plane: OxpActivitySchema.Plane
  readonly tool: string
  readonly action?: string
  readonly rootID?: string
  /** Caller-retained unpredictable token. Never expose in OXP results. */
  readonly token: string
  readonly claimedAt: number
  readonly prepared: PreparedRequest
  readonly execution: OxpLedgerExecutionIntent.Prepared
}

export type ClaimResult =
  | {
      readonly state: "claimed"
      readonly dispatchPermitted: true
      readonly invocationID: OxpActivitySchema.InvocationID
    }
  | { readonly state: "missing" | "already_claimed" | "unverified"; readonly dispatchPermitted: false }

/** The ONLY claim path that can return dispatchPermitted=true. Must be called
 * by the authorized host immediately before dispatch, under an active pinned
 * single-owner ledger. On any exception/unknown ACK, do NOT run the tool:
 * inspect the durable row, and never grant a second first-claim receipt.
 */
export function claim(writer: DatabaseShape, expected: OxpLedgerGeneration.Expected, input: ClaimInput) {
  return Effect.gen(function* () {
    Schema.decodeUnknownSync(OxpActivitySchema.InvocationID)(input.invocationID)
    assertPrepared(input.prepared)
    const intent = OxpLedgerExecutionIntent.prove(input.execution)
    if (
      input.execution.hostRunID !== input.hostRunID ||
      input.execution.plane !== input.plane ||
      input.execution.tool !== input.tool ||
      input.execution.action !== input.action ||
      input.execution.rootID !== input.rootID
    )
      return { state: "unverified" as const, dispatchPermitted: false as const }
    if (
      !TOKEN.test(input.token) ||
      !Number.isSafeInteger(input.claimedAt) ||
      input.claimedAt <= 0 ||
      !input.hostRunID ||
      !input.tool ||
      Buffer.byteLength(input.hostRunID, "utf8") > 128
    ) {
      return yield* Effect.fail(new DispatchClaimRejected("invalid caller-owned token, timestamp or host identity"))
    }
    return yield* writer
      .transaction(
        (tx) =>
          Effect.gen(function* () {
            yield* OxpLedgerGeneration.requireActive(tx, expected)
            const row = yield* tx
              .get<{
                state: "admitted" | "claimed"
                generation: number
                host_run_id: string
                request_digest: string
                execution_digest: string
                activity_id: string
                pointer_activity_id: string | null
                invocation_host_run_id: string
                invocation_status: string
                plane: string
                tool: string
                action: string | null
                root_id: string | null
                admitted_seq: number | null
                event_id: string | null
                event_type: string | null
              }>(
                sql`
        SELECT c.state,c.generation,c.host_run_id,c.request_digest,c.execution_digest,
          i.activity_id,i.host_run_id AS invocation_host_run_id,
          i.status AS invocation_status,i.plane,i.tool,i.action,i.root_id,
          p.activity_id AS pointer_activity_id,p.admitted_seq,e.id AS event_id,e.type AS event_type
        FROM oxp_ledger_dispatch_claim c
        JOIN oxp_invocation i ON i.id = c.invocation_id
        LEFT JOIN oxp_history_payload p ON p.invocation_id = i.id
        LEFT JOIN event e ON e.aggregate_id = i.activity_id AND e.seq = p.admitted_seq
        WHERE c.invocation_id = ${input.invocationID}
      `,
              )
              .pipe(Effect.orDie)
            if (!row) return { state: "missing" as const, dispatchPermitted: false as const }
            if (row.state === "claimed") return { state: "already_claimed" as const, dispatchPermitted: false as const }
            if (
              row.generation !== expected.generation ||
              row.host_run_id !== input.hostRunID ||
              row.request_digest !== input.prepared.digest ||
              row.execution_digest !== intent.digest ||
              row.pointer_activity_id !== row.activity_id ||
              row.invocation_host_run_id !== input.hostRunID ||
              row.invocation_status !== "running" ||
              row.plane !== input.plane ||
              row.tool !== input.tool ||
              (row.action ?? undefined) !== input.action ||
              (row.root_id ?? undefined) !== input.rootID ||
              row.admitted_seq === null ||
              row.event_id !== String(phaseEventID(input.invocationID, "admitted")) ||
              !OxpLedgerMigrationPlan.PHASE_TYPES.admitted.includes(row.event_type ?? "")
            ) {
              return { state: "unverified" as const, dispatchPermitted: false as const }
            }
            const changed = yield* tx
              .get<{ invocation_id: string }>(
                sql`
        UPDATE oxp_ledger_dispatch_claim
        SET state = 'claimed',claim_token = ${input.token},claimed_at = ${input.claimedAt}
        WHERE invocation_id = ${input.invocationID} AND generation = ${expected.generation}
          AND host_run_id = ${input.hostRunID} AND state = 'admitted'
        RETURNING invocation_id
      `,
              )
              .pipe(Effect.orDie)
            if (!changed) return { state: "already_claimed" as const, dispatchPermitted: false as const }
            return { state: "claimed" as const, dispatchPermitted: true as const, invocationID: input.invocationID }
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.orDie)
  })
}

/** Source-level host adapter seam. The executor receives ONLY the immutable
 * original argument snapshot, never mutable caller args or redacted history.
 * Both permission checks are owned by the real host; a revoked permission
 * after the one-time claim consumes that claim without executing anything.
 *
 * A thrown execution effect leaves CLAIMED, so an uncertain external mutation
 * cannot be replayed. This is NOT wired into the installed OXP dispatcher.
 */
export function executeOnce<A, E1, R1, E2, R2>(
  writer: DatabaseShape,
  expected: OxpLedgerGeneration.Expected,
  input: ClaimInput,
  verifyAuthority: (intent: OxpLedgerExecutionIntent.Prepared) => Effect.Effect<boolean, E1, R1>,
  execute: (args: Readonly<Record<string, unknown>>) => Effect.Effect<A, E2, R2>,
) {
  return Effect.gen(function* () {
    OxpLedgerExecutionIntent.prove(input.execution)
    if (!(yield* verifyAuthority(input.execution)))
      return { state: "denied" as const, dispatchPermitted: false as const }
    const claimResult = yield* claim(writer, expected, input)
    if (!claimResult.dispatchPermitted) return claimResult
    if (!(yield* verifyAuthority(input.execution)))
      return { state: "revoked_after_claim" as const, dispatchPermitted: false as const }
    const result = yield* execute(input.execution.readArgs())
    return { state: "executed" as const, dispatchPermitted: false as const, result }
  })
}

/** Recovery can report a committed CLAIM, but it never authorizes automatic
 * replay—even when a caller provides the original token or the operation
 * remains "running". Deleted history can make an old claim disappear. */
export function inspect(
  writer: DatabaseShape,
  expected: OxpLedgerGeneration.Expected,
  invocationID: OxpActivitySchema.InvocationID,
) {
  return Effect.gen(function* () {
    yield* OxpLedgerGeneration.requireActive(writer, expected)
    const row = yield* writer
      .get<{ state: "admitted" | "claimed"; generation: number }>(
        sql`
      SELECT state,generation FROM oxp_ledger_dispatch_claim WHERE invocation_id = ${invocationID}
    `,
      )
      .pipe(Effect.orDie)
    if (!row) return { state: "missing" as const, dispatchPermitted: false as const }
    if (row.generation !== expected.generation)
      return { state: "unverified" as const, dispatchPermitted: false as const }
    return { state: row.state, dispatchPermitted: false as const }
  })
}
