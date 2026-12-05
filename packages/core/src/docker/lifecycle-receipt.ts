export * as DockerLifecycleReceipt from "./lifecycle-receipt"

import { createHash, randomBytes } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { DockerLifecycleReceiptTable as Table } from "./lifecycle-receipt.sql"

export const MAX_APPROVAL_MS = 5 * 60 * 1000
const HEX = /^[0-9a-f]{64}$/
export type Operation = "start" | "stop" | "restart"
export type Settlement = "verified" | "not_dispatched" | "ambiguous"
export type State = "started" | Settlement

/** Internal contract only. An approval ID must be issued by the future
 * operator-approval owner, never accepted as authority from tool arguments. */
export interface Binding {
  readonly approvalID: string
  readonly principalDigest: string
  readonly targetDigest: string
  readonly planFingerprint: string
  readonly operation: Operation
  readonly approvedAt: number
  readonly expiresAt: number
}

export interface Receipt extends Binding {
  readonly state: State
  readonly startedAt: number
  readonly settledAt?: number
  readonly evidenceDigest?: string
}

/** Only the fresh claimant receives the settlement capability. Never retain
 * it in a tool result, log, trace, transport envelope or Code value. */
export type Claim =
  | { readonly fresh: true; readonly receipt: Receipt; readonly settlementKey: string }
  | { readonly fresh: false; readonly receipt: Receipt }

export interface SettleInput {
  readonly binding: Binding
  readonly settlementKey: string
  readonly state: Settlement
  readonly evidenceDigest: string
}

export class ReceiptError extends Error {
  constructor(readonly code: "invalid" | "expired" | "collision" | "target_busy" | "transition" | "unavailable") {
    super("Docker lifecycle receipt: " + code)
    this.name = "DockerLifecycleReceiptError"
  }
}

export interface Interface {
  readonly claim: (binding: Binding) => Effect.Effect<Claim, ReceiptError>
  readonly get: (binding: Binding) => Effect.Effect<Receipt | undefined, ReceiptError>
  readonly settle: (input: SettleInput) => Effect.Effect<Receipt, ReceiptError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/core/DockerLifecycleReceipt") {}

const digest = (domain: string, ...parts: string[]) =>
  createHash("sha256").update(JSON.stringify([domain, ...parts])).digest("hex")

/** Different endpoint aliases and approved roots referring to the same
 * daemon/container must compete for the same durable reservation. */
export function targetDigest(daemonID: string, containerID: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(daemonID) || !/^[a-fA-F0-9]{64}$/.test(containerID)) {
    throw new ReceiptError("invalid")
  }
  return digest("docker-target-v1", daemonID, containerID.toLowerCase())
}

function valid(binding: Binding) {
  return [binding.approvalID, binding.principalDigest, binding.targetDigest, binding.planFingerprint].every(
    (value) => typeof value === "string" && HEX.test(value),
  ) &&
    ["start", "stop", "restart"].includes(binding.operation) &&
    Number.isSafeInteger(binding.approvedAt) && binding.approvedAt >= 0 &&
    Number.isSafeInteger(binding.expiresAt) && binding.expiresAt > binding.approvedAt &&
    binding.expiresAt - binding.approvedAt <= MAX_APPROVAL_MS
}

type Row = typeof Table.$inferSelect
function matches(row: Row, binding: Binding) {
  return row.approval_id === binding.approvalID &&
    row.principal_digest === binding.principalDigest &&
    row.target_digest === binding.targetDigest &&
    row.plan_fingerprint === binding.planFingerprint &&
    row.operation === binding.operation && row.approved_at === binding.approvedAt &&
    row.expires_at === binding.expiresAt
}

function publicReceipt(row: Row): Receipt {
  return {
    approvalID: row.approval_id, principalDigest: row.principal_digest, targetDigest: row.target_digest,
    planFingerprint: row.plan_fingerprint, operation: row.operation, approvedAt: row.approved_at,
    expiresAt: row.expires_at, state: row.state, startedAt: row.started_at,
    ...(row.settled_at === null ? {} : { settledAt: row.settled_at }),
    ...(row.evidence_digest === null ? {} : { evidenceDigest: row.evidence_digest }),
  }
}

const layer = Layer.effect(Service, Effect.gen(function* () {
  const { db } = yield* Database.Service

  const get: Interface["get"] = Effect.fn("DockerLifecycleReceipt.get")(function* (binding) {
    if (!valid(binding)) return yield* Effect.fail(new ReceiptError("invalid"))
    // Read the primary writer: a separate reader might see an older snapshot.
    const row = yield* db.select().from(Table).where(eq(Table.approval_id, binding.approvalID)).get()
      .pipe(Effect.mapError(() => new ReceiptError("unavailable")))
    if (!row) return undefined
    if (!matches(row, binding)) return yield* Effect.fail(new ReceiptError("collision"))
    return publicReceipt(row)
  })

  const claim: Interface["claim"] = Effect.fn("DockerLifecycleReceipt.claim")(function* (binding) {
    if (!valid(binding)) return yield* Effect.fail(new ReceiptError("invalid"))
    const settlementKey = randomBytes(32).toString("hex")
    // IMMEDIATE reserves the writer before reading; never retry the whole
    // callback after a lost COMMIT acknowledgement. Fresh is returned only
    // after the database transaction has completed.
    return yield* db.transaction((tx) => Effect.gen(function* () {
      const existing = yield* tx.select().from(Table).where(eq(Table.approval_id, binding.approvalID)).get()
      if (existing) {
        if (!matches(existing, binding)) return yield* Effect.fail(new ReceiptError("collision"))
        return { fresh: false as const, receipt: publicReceipt(existing) }
      }
      const now = Date.now()
      if (now < binding.approvedAt || now >= binding.expiresAt) return yield* Effect.fail(new ReceiptError("expired"))
      const inserted = yield* tx.insert(Table).values({
        approval_id: binding.approvalID, principal_digest: binding.principalDigest,
        target_digest: binding.targetDigest, plan_fingerprint: binding.planFingerprint,
        operation: binding.operation, claim_digest: digest("docker-settlement-v1", settlementKey),
        state: "started", approved_at: binding.approvedAt, expires_at: binding.expiresAt,
        started_at: now, settled_at: null, evidence_digest: null,
      }).onConflictDoNothing().returning().get()
      if (!inserted) return yield* Effect.fail(new ReceiptError("target_busy"))
      return { fresh: true as const, receipt: publicReceipt(inserted), settlementKey }
    }), { behavior: "immediate" }).pipe(
      Effect.mapError((error) => error instanceof ReceiptError ? error : new ReceiptError("unavailable")),
    )
  })

  const settle: Interface["settle"] = Effect.fn("DockerLifecycleReceipt.settle")(function* (input) {
    const { binding, settlementKey, state, evidenceDigest } = input
    if (!valid(binding) || !HEX.test(settlementKey) || !HEX.test(evidenceDigest) ||
        !["verified", "not_dispatched", "ambiguous"].includes(state)) {
      return yield* Effect.fail(new ReceiptError("invalid"))
    }
    return yield* db.transaction((tx) => Effect.gen(function* () {
      const existing = yield* tx.select().from(Table).where(eq(Table.approval_id, binding.approvalID)).get()
      if (!existing || !matches(existing, binding) ||
          existing.claim_digest !== digest("docker-settlement-v1", settlementKey)) {
        return yield* Effect.fail(new ReceiptError("collision"))
      }
      if (existing.state !== "started") {
        // Exact duplicate settlement is safe; nothing can clear an uncertain
        // target through this API. Operator reconciliation is a separate gate.
        if (existing.state === state && existing.evidence_digest === evidenceDigest) return publicReceipt(existing)
        return yield* Effect.fail(new ReceiptError("transition"))
      }
      const now = Date.now()
      if (now < existing.started_at) return yield* Effect.fail(new ReceiptError("transition"))
      const updated = yield* tx.update(Table)
        .set({ state, settled_at: now, evidence_digest: evidenceDigest })
        .where(and(eq(Table.approval_id, binding.approvalID), eq(Table.state, "started")))
        .returning().get()
      if (!updated) return yield* Effect.fail(new ReceiptError("transition"))
      return publicReceipt(updated)
    }), { behavior: "immediate" }).pipe(
      Effect.mapError((error) => error instanceof ReceiptError ? error : new ReceiptError("unavailable")),
    )
  })

  return Service.of({ get, claim, settle })
}))

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })