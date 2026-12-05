/**
 * P6 offline/source-only READ-ONLY terminal ACK reconciliation.
 *
 * Called after an uncertain terminal SQLite COMMIT, including a lost producer
 * acknowledgment or a process restart. One native SQLite read snapshot proves
 * the pinned ledger generation, invocation ownership, phase pointers, original
 * EventV2 settled body, durable outcome and dispatch claim agree.
 *
 * An observed terminal event is a record of what the prior HOST reported. It
 * does NOT independently prove that an external mutation executed or that a
 * Session/capability still exists. Every status remains dispatchPermitted=false
 * and retryPermitted=false, including absent/incomplete/running.
 *
 * No SQL writes, replay, repair, activation, queue scheduling, authority
 * substitution, or native Session database fallback is available here.
 */
export * as OxpLedgerSettlementReconcile from "./ledger-settlement-reconcile"

import { isDeepStrictEqual } from "node:util"
import { eq, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"
import type { DatabaseShape } from "../database/database"
import { EventV2 } from "../event"
import { EventTable } from "../event/sql"
import { canonicalJson, settledData, type SettleInput as OriginalSettledInput } from "./history-envelope"
import { phaseEventID } from "./history-event-id"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerMigrationPlan } from "./ledger-migration-plan"
import { OxpActivitySchema } from "./schema"
import { OxpHistoryPayloadTable, OxpInvocationTable } from "./sql"

export interface Input {
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly activityID: OxpActivitySchema.ActivityID
  readonly hostRunID: string
  /** The exact original host-sanitized durable EventV2 settlement projection.
   * Optional for after-crash inspection when the original outcome was lost.
   * Without it, the result proves internal consistency, NOT payload identity.
   */
  readonly expectedOriginal?: Omit<OriginalSettledInput, "activityID" | "invocationID"> & {
    readonly completedAt: number
  }
}
export type Result =
  | { readonly state: "absent" | "running" | "incomplete" | "conflict"; readonly dispatchPermitted: false; readonly retryPermitted: false }
  | {
      readonly state: "settled_observed" | "settled_matching_original"
      readonly invocationID: OxpActivitySchema.InvocationID
      readonly activityID: OxpActivitySchema.ActivityID
      readonly terminalStatus: Exclude<OxpActivitySchema.Status, "running">
      readonly completedAt: number
      readonly admittedSequence: number
      readonly settledSequence: number
      readonly claimState: "admitted" | "claimed"
      readonly dispatchPermitted: false
      readonly retryPermitted: false
      readonly externalResultVerified: false
    }

export class SettlementProofRejected extends Error {
  readonly _tag = "OXP_LEDGER_SETTLEMENT_PROOF_REJECTED"
  constructor(readonly reason: string) {
    super("OXP settlement proof rejected: " + reason)
    this.name = "SettlementProofRejected"
  }
}

function refused(state: "absent" | "running" | "incomplete" | "conflict"): Result {
  return { state, dispatchPermitted: false, retryPermitted: false }
}
function same(a: unknown, b: unknown) {
  return (a ?? null) === (b ?? null)
}
const ORIGINAL_FIELDS = new Set([
  "status", "errorCode", "mutationAttempted", "mutationCommitted",
  "outcome", "truncated", "redacted", "mediaOmitted", "payloadState", "completedAt",
])
function checkInput(input: Input) {
  Schema.decodeUnknownSync(OxpActivitySchema.InvocationID)(input.invocationID)
  Schema.decodeUnknownSync(OxpActivitySchema.ActivityID)(input.activityID)
  if (!input.hostRunID || Buffer.byteLength(input.hostRunID, "utf8") > 128) {
    throw new SettlementProofRejected("caller must supply original bounded host run")
  }
  if (!input.expectedOriginal) return undefined
  let value: Input["expectedOriginal"]
  try {
    value = JSON.parse(canonicalJson(input.expectedOriginal)) as NonNullable<Input["expectedOriginal"]>
  } catch {
    throw new SettlementProofRejected("expected original settled data is not canonical JSON")
  }
  if (Object.keys(value ?? {}).some((key) => !ORIGINAL_FIELDS.has(key))) {
    throw new SettlementProofRejected("unexpected original outcome field would be silently dropped")
  }
  if (
    !Number.isSafeInteger(value?.completedAt) ||
    value!.completedAt <= 0 ||
    typeof value?.status !== "string" ||
    String(value.status) === "running"
  ) throw new SettlementProofRejected("expected original completedAt or status invalid")
  return value
}

/**
 * One deferred reader transaction avoids torn status/pointer/event snapshots.
 * The domain's readDb is an existing, generation-pinned ledger reader.
 * A terminal observed from a prior host is NOT a permit to rerun a tool.
 */
export function reconcile(db: DatabaseShape, expected: OxpLedgerGeneration.Expected, input: Input): Effect.Effect<Result> {
  const expectedOriginal = checkInput(input)
  return Effect.gen(function* () {
    return yield* db.transaction((reader) =>
      Effect.gen(function* () {
        yield* OxpLedgerGeneration.requireActive(reader, expected)
        const invocation = yield* reader
          .select().from(OxpInvocationTable)
          .where(eq(OxpInvocationTable.id, input.invocationID))
          .get().pipe(Effect.orDie)
        const pointer = yield* reader
          .select().from(OxpHistoryPayloadTable)
          .where(eq(OxpHistoryPayloadTable.invocation_id, input.invocationID))
          .get().pipe(Effect.orDie)
        const admitted = yield* reader
          .select().from(EventTable)
          .where(eq(EventTable.id, phaseEventID(input.invocationID, "admitted")))
          .get().pipe(Effect.orDie)
        const settled = yield* reader
          .select().from(EventTable)
          .where(eq(EventTable.id, phaseEventID(input.invocationID, "settled")))
          .get().pipe(Effect.orDie)
        const claim = yield* reader.get<{
          state: "admitted" | "claimed"
          generation: number
          host_run_id: string
        }>(sql`SELECT state,generation,host_run_id FROM oxp_ledger_dispatch_claim
                WHERE invocation_id=${input.invocationID}`).pipe(Effect.orDie)
        if (!invocation && !pointer && !admitted && !settled && !claim) return refused("absent")
        if (!invocation || !pointer || !claim) return refused("incomplete")
        if (
          invocation.activity_id !== input.activityID ||
          invocation.host_run_id !== input.hostRunID ||
          pointer.activity_id !== input.activityID ||
          claim.generation !== expected.generation ||
          claim.host_run_id !== input.hostRunID ||
          !["admitted", "claimed"].includes(claim.state)
        ) return refused("conflict")
        if (
          pointer.admitted_seq === null ||
          !admitted ||
          admitted.aggregate_id !== input.activityID ||
          admitted.seq !== pointer.admitted_seq ||
          !OxpLedgerMigrationPlan.PHASE_TYPES.admitted.includes(admitted.type)
        ) return refused("incomplete")
        // The phase ID and pointer alone are not sufficient ownership proof:
        // verify the ACTUAL original admitted body against the invocation row
        // in the same SQLite snapshot before reporting running/settled.
        const admittedBody = (yield* EventV2.rehydrateEvents(reader, String(input.activityID), [admitted]))[0]?.data
        if (!admittedBody || typeof admittedBody !== "object" || Array.isArray(admittedBody)) return refused("incomplete")
        let originalAdmission: Record<string, unknown>
        try {
          originalAdmission = Schema.decodeUnknownSync(Contract.HistoryEvent.InvocationAdmitted.data)(admittedBody) as Record<string, unknown>
        } catch {
          return refused("conflict")
        }
        if (
          originalAdmission.activityID !== input.activityID ||
          originalAdmission.invocationID !== input.invocationID ||
          originalAdmission.hostRunID !== invocation.host_run_id ||
          originalAdmission.startedAt !== invocation.time_started ||
          originalAdmission.plane !== invocation.plane ||
          originalAdmission.tool !== invocation.tool ||
          !same(originalAdmission.action, invocation.action) ||
          !same(originalAdmission.rootID, invocation.root_id) ||
          !same(originalAdmission.rootAlias, invocation.root_alias) ||
          !same(originalAdmission.observedEpoch, invocation.observed_epoch)
        ) return refused("conflict")

        const terminal = invocation.status !== "running"
        if (!terminal && pointer.settled_seq === null && !settled) return refused("running")
        if (!terminal && (pointer.settled_seq !== null || settled)) return refused("conflict")
        if (!terminal || pointer.settled_seq === null || !settled) return refused("incomplete")
        if (
          !OxpLedgerMigrationPlan.PHASE_TYPES.settled.includes(settled.type) ||
          settled.aggregate_id !== input.activityID ||
          settled.seq !== pointer.settled_seq ||
          invocation.time_completed === null ||
          !Number.isSafeInteger(invocation.time_completed) ||
          invocation.time_completed < invocation.time_started
        ) return refused("conflict")
        // The new P6 producer generates exact deterministic phase IDs.
        // EventV2's PK and unique aggregate/seq index prevent duplicate
        // writes to the same phase, even under a lost producer ACK.
        const body = (yield* EventV2.rehydrateEvents(reader, String(input.activityID), [settled]))[0]?.data
        if (!body || typeof body !== "object" || Array.isArray(body)) return refused("incomplete")
        let typed: Record<string, unknown>
        try {
          typed = Schema.decodeUnknownSync(Contract.HistoryEvent.InvocationSettled.data)(body) as Record<string, unknown>
        } catch {
          return refused("conflict")
        }
        if (
          typed.activityID !== input.activityID ||
          typed.invocationID !== input.invocationID ||
          typed.status !== invocation.status ||
          typed.completedAt !== invocation.time_completed ||
          !same(typed.errorCode, invocation.error_code) ||
          (typed.mutationAttempted ?? false) !== invocation.mutation_attempted ||
          (typed.mutationCommitted ?? false) !== invocation.mutation_committed ||
          ((typed.status === "success" || typed.status === "committed" ||
            typed.mutationAttempted === true || typed.mutationCommitted === true) &&
            claim.state !== "claimed")
        ) return refused("conflict")
        if (expectedOriginal) {
          const expectedBody = settledData({
            ...expectedOriginal,
            activityID: input.activityID,
            invocationID: input.invocationID,
          }, expectedOriginal.completedAt)
          if (!isDeepStrictEqual(typed, expectedBody)) return refused("conflict")
        }
        return {
          state: expectedOriginal ? "settled_matching_original" as const : "settled_observed" as const,
          activityID: input.activityID,
          invocationID: input.invocationID,
          terminalStatus: invocation.status as Exclude<OxpActivitySchema.Status, "running">,
          completedAt: invocation.time_completed,
          admittedSequence: pointer.admitted_seq,
          settledSequence: pointer.settled_seq,
          claimState: claim.state,
          dispatchPermitted: false as const,
          retryPermitted: false as const,
          externalResultVerified: false as const,
        }
      }),
    { behavior: "deferred" }).pipe(Effect.orDie)
  })
}
