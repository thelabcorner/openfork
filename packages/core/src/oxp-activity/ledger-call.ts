/**
 * P6 source-only adapter: atomic OXP ledger admission -> irreversible dispatch.
 *
 * This deliberately is NOT the installed OpenFork/MCP handler. It binds the
 * already-tested Core history/claim primitives to the ONE private ledger
 * domain, so no caller can accidentally obtain the native Session writer or
 * EventV2 publisher from a process-global service tag.
 *
 * A receipt exists ONLY after the complete activity + original EventV2 +
 * dispatch-reservation transaction acknowledged COMMIT. An uncertain ACK has
 * NO dispatch-authorizing receipt. reconcile() is read-only and NEVER grants
 * execution, including for an "absent" invocation (it may have been deleted).
 *
 * The host must still supply genuine capability/root/Session authorization
 * both before and after claim, dispatch the actual OXP tool through the
 * original authority-aware leaf implementation, and explicitly settle the
 * result. None of that is inferred from a digest, caller-supplied metadata,
 * or an external signed migration document.
 *
 * Do not wire this adapter to any live surface until the complete P5/P6
 * quiescence, provenance, rollback and all-reader/all-writer routing gates pass.
 */
export * as OxpLedgerCall from "./ledger-call"

import { randomBytes } from "node:crypto"
import { Effect } from "effect"
import type { OxpActivity } from "./activity"
import { OxpLedgerAdmissionReconcile } from "./ledger-admission-reconcile"
import { OxpLedgerDispatch } from "./ledger-dispatch"
import { OxpLedgerExecutionIntent } from "./ledger-execution-intent"
import { OxpHistoryRecorder } from "./history-recorder"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerSettlementReconcile } from "./ledger-settlement-reconcile"
import { OxpLedgerDomain } from "./ledger-domain"
import { canonicalJson } from "./history-envelope"
import type { OxpActivitySchema } from "./schema"

export class LedgerCallRejected extends Error {
  readonly _tag = "OXP_LEDGER_CALL_REJECTED"
  constructor(readonly reason: string) {
    super("OXP ledger call refused: " + reason)
    this.name = "LedgerCallRejected"
  }
}

type Attributed = {
  readonly turnKind: "attributed"
  readonly beginning: OxpActivity.ReservedBeginInput
}
type Unattributed = {
  readonly turnKind: "unattributed"
  readonly beginning: OxpActivity.ReservedBeginUnattributedInput
}
export type Input = (Attributed | Unattributed) & {
  /** A sanitized, bounded, original EventV2 request projection. */
  readonly historyRequest: Readonly<Record<string, unknown>>
  /** The COMPLETE original executable transport args, not redacted history. */
  readonly executableArgs: Readonly<Record<string, unknown>>
}

type Beginning = OxpActivity.ReservedBeginInput | OxpActivity.ReservedBeginUnattributedInput
type Binding = {
  readonly beginning: Beginning
  readonly turnKind: Input["turnKind"]
  readonly request: OxpLedgerDispatch.PreparedRequest
  readonly execution: OxpLedgerExecutionIntent.Prepared
}
const preparedBindings = new WeakMap<object, Binding>()
const admittedBindings = new WeakMap<object, { readonly domain: OxpLedgerDomain.Interface; readonly prepared: Prepared }>()

function binding(value: Prepared): Binding {
  const state = value && preparedBindings.get(value)
  if (!state) throw new LedgerCallRejected("missing or forged immutable invocation preparation")
  return state
}

function admittedBinding(domain: OxpLedgerDomain.Interface, value: Admitted) {
  const state = value && admittedBindings.get(value)
  if (!state || state.domain !== domain) {
    throw new LedgerCallRejected("missing acknowledgment or receipt belongs to another OXP ledger domain")
  }
  // Same typed service shape and same physical filename do NOT make a live
  // owner. The held Flock and private EventV2 bus only remain valid until
  // the candidate layer's scope is closed.
  OxpLedgerDomain.requireLiveOwner(domain)
  return binding(state.prepared)
}

/** Snapshot all mutable metadata BEFORE acquiring a SQLite writer permit. */
export function prepare(input: Input) {
  if (
    (input?.turnKind !== "attributed" && input?.turnKind !== "unattributed") ||
    !input.beginning ||
    typeof input.beginning !== "object"
  ) throw new LedgerCallRejected("invalid attributed/unattributed OXP beginning")
  let beginning: Beginning
  let request: Readonly<Record<string, unknown>>
  try {
    beginning = JSON.parse(canonicalJson(input.beginning)) as Beginning
    request = JSON.parse(canonicalJson(input.historyRequest)) as Readonly<Record<string, unknown>>
  } catch {
    throw new LedgerCallRejected("beginning or history request is not immutable canonical JSON")
  }
  if (
    !request || typeof request !== "object" || Array.isArray(request) ||
    !Number.isSafeInteger(beginning.startedAt) || beginning.startedAt <= 0 ||
    typeof beginning.invocationID !== "string" || !beginning.invocationID ||
    (input.turnKind === "attributed" && !(beginning as OxpActivity.ReservedBeginInput).correlation) ||
    (input.turnKind === "unattributed" && "correlation" in beginning)
  ) throw new LedgerCallRejected("invalid caller-reserved admission identity or correlation")
  const intent = OxpLedgerExecutionIntent.prepare({
    hostRunID: beginning.hostRunID,
    plane: beginning.plane,
    tool: beginning.tool,
    action: beginning.action,
    rootID: beginning.rootID,
    args: input.executableArgs,
  })
  const history = OxpLedgerDispatch.prepareRequest(request)
  // This outward-facing receipt contains no raw execution args and cannot be
  // fabricated by a lookalike object or mutated to change the durable scope.
  const handle = Object.freeze({
    invocationID: beginning.invocationID,
    startedAt: beginning.startedAt,
    dispatchPermitted: false as const,
    phase: "prepared-not-admitted" as const,
  })
  preparedBindings.set(handle, {
    beginning,
    turnKind: input.turnKind,
    request: history,
    execution: intent,
  })
  return handle
}
export type Prepared = ReturnType<typeof prepare>

function historyFields(state: Binding) {
  return {
    ...state.beginning,
    turnKind: state.turnKind,
    request: state.request.read(),
  } as const
}
function admittedRequest(state: Binding, activityID: OxpActivitySchema.ActivityID) {
  return { ...historyFields(state), activityID }
}

/**
 * Exactly one BEGIN IMMEDIATE transaction persists the invocation, original
 * admitted event/pointer and unclaimed execution row. The adapter never
 * falls back to native EventV2 or repeats an uncertain commit.
 */
export function admit(domain: OxpLedgerDomain.Interface, prepared: Prepared) {
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    const state = binding(prepared)
    const publish = (handle: OxpActivity.BeginResult, writer: Parameters<OxpActivity.AtomicHistoryPublisher>[1]) =>
      OxpLedgerDispatch.admitReserved(
        writer,
        domain.expected,
        domain.events,
        admittedRequest(state, handle.activityID),
        state.request,
        state.execution,
      )
    const result = state.turnKind === "attributed"
      ? yield* domain.activity.beginReservedWithHistory(state.beginning as OxpActivity.ReservedBeginInput, publish)
      : yield* domain.activity.beginReservedUnattributedWithHistory(
          state.beginning as OxpActivity.ReservedBeginUnattributedInput,
          publish,
        )
    if (result.invocationID !== prepared.invocationID) {
      return yield* Effect.die(new LedgerCallRejected("acknowledged invocation identity diverges from reserved ID"))
    }
    const acknowledged = Object.freeze({
      activityID: result.activityID,
      invocationID: result.invocationID,
      phase: "atomic-admission-acknowledged" as const,
      dispatchPermitted: false as const,
    })
    admittedBindings.set(acknowledged, { domain, prepared })
    return acknowledged
  })
}
export type Admitted = Readonly<{
  readonly activityID: OxpActivitySchema.ActivityID
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly phase: "atomic-admission-acknowledged"
  readonly dispatchPermitted: false
}>

/**
 * Read-only, typed original history verification after an unknown COMMIT ACK.
 * Even "admitted" does not prove that a prior attempt never dispatched.
 * This API returns no Admitted receipt and cannot authorize automatic replay.
 */
export function reconcile(domain: OxpLedgerDomain.Interface, prepared: Prepared) {
  // Keep malformed prepared objects synchronously rejected as before. The
  // owner's live-lease check must instead occur when the Effect is actually
  // EXECUTED: constructing an Effect inside a live scope does not authorize
  // running it after that scope (and its Flock) closes.
  const state = binding(prepared)
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    return yield* OxpLedgerAdmissionReconcile.reconcile(domain.database.readDb, {
      ...historyFields(state),
      ...(state.turnKind === "attributed"
        ? { correlation: (state.beginning as OxpActivity.ReservedBeginInput).correlation }
        : {}),
    })
  })
}

/** Restart-safe, READ-ONLY original terminal history inspection. Unlike
 * atomic admission and irreversible claim, this needs no in-memory ACK.
 * A matching settlement never becomes tool execution/retry authority.
 * Caller must still pin the ledger domain to an externally trusted generation.
 */
export function reconcileSettlement(
  domain: OxpLedgerDomain.Interface,
  input: OxpLedgerSettlementReconcile.Input,
) {
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    return yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, input)
  })
}

/** Host-sanitized ORIGINAL EventV2 outcome is separate from bounded SQLite
 * detail. Keep the opaque ACK from the same domain and an explicitly pinned
 * completion timestamp; an uncertain admission COMMIT cannot call this API. */
export type SettlementInput = Omit<OxpActivity.SettleInput, "invocationID"> & {
  readonly completedAt: number
  readonly outcome?: Readonly<Record<string, unknown>>
  readonly truncated?: boolean
  readonly redacted?: boolean
  readonly mediaOmitted?: number | boolean
  readonly payloadState?: "inline" | "unavailable"
}
const TERMINAL = new Set([
  "success", "committed", "failed", "denied", "interrupted",
  "conflict", "ambiguous_external_result", "cancelled_after_commit", "cancelled_before_commit",
])

/**
 * Opt-in atomic settlement. This does NOT decide what a tool really did:
 * the trusted OXP host must classify the external result and redact the
 * original outcome. Successful/attempted mutations require a durable CLAIM.
 * Caller-controlled metadata cannot forge admission or re-use another domain.
 *
 * No callback is invoked after a terminal row has already been committed;
 * the original event and pointer either share that terminal COMMIT or both
 * roll back. Unknown ACK must be examined read-only, never retried blindly.
 */
export function settle(
  domain: OxpLedgerDomain.Interface,
  acknowledged: Admitted,
  input: SettlementInput,
) {
  admittedBinding(domain, acknowledged)
  if (!domain.activity.settleWithHistory) {
    throw new LedgerCallRejected("ledger-only atomic settlement capability is unavailable")
  }
  let snapshot: SettlementInput
  try {
    snapshot = JSON.parse(canonicalJson(input)) as SettlementInput
  } catch {
    throw new LedgerCallRejected("invalid or ambiguous original settlement JSON")
  }
  if (
    !snapshot ||
    !Number.isSafeInteger(snapshot.completedAt) ||
    snapshot.completedAt <= 0 ||
    !TERMINAL.has(String(snapshot.status)) ||
    (snapshot.mutationAttempted !== undefined && typeof snapshot.mutationAttempted !== "boolean") ||
    (snapshot.mutationCommitted !== undefined && typeof snapshot.mutationCommitted !== "boolean") ||
    (snapshot.errorCode !== undefined && typeof snapshot.errorCode !== "string") ||
    (snapshot.truncated !== undefined && typeof snapshot.truncated !== "boolean") ||
    (snapshot.redacted !== undefined && typeof snapshot.redacted !== "boolean") ||
    (snapshot.mediaOmitted !== undefined && typeof snapshot.mediaOmitted !== "boolean" &&
      (typeof snapshot.mediaOmitted !== "number" || !Number.isSafeInteger(snapshot.mediaOmitted) || snapshot.mediaOmitted < 0)) ||
    (snapshot.payloadState !== undefined && snapshot.payloadState !== "inline" &&
      snapshot.payloadState !== "unavailable") ||
    (snapshot.mutationCommitted && !snapshot.mutationAttempted)
  ) throw new LedgerCallRejected("invalid immutable terminal settlement facts")
  if (
    snapshot.outcome !== undefined &&
    (snapshot.outcome === null || typeof snapshot.outcome !== "object" || Array.isArray(snapshot.outcome))
  ) throw new LedgerCallRejected("original settled outcome must be a plain JSON object")
  const { outcome, truncated, redacted, mediaOmitted, payloadState, ...activityInput } = snapshot
  return Effect.gen(function* () {
    // Constructing a settlement Effect while the owner is live must not
    // permit execution after the ledger's Flock and SQL workers close.
    OxpLedgerDomain.requireLiveOwner(domain)
    if (
      snapshot.status === "success" ||
      snapshot.status === "committed" ||
      snapshot.mutationAttempted ||
      snapshot.mutationCommitted
    ) {
      const dispatch = yield* OxpLedgerDispatch.inspect(
        domain.database.db,
        domain.expected,
        acknowledged.invocationID,
      )
      if (dispatch.state !== "claimed") {
        return yield* Effect.die(
          new LedgerCallRejected("terminal success/mutation cannot be claimed before an irreversible dispatch claim"),
        )
      }
    }
    return yield* domain.activity.settleWithHistory!({
      ...activityInput,
      invocationID: acknowledged.invocationID,
    }, (handle, writer) => Effect.gen(function* () {
      // Revalidate the pinned ACTIVE generation on the exact terminal SQL
      // writer, not an earlier reader snapshot or a mutable host flag.
      yield* OxpLedgerGeneration.requireActive(writer, domain.expected)
      return yield* OxpHistoryRecorder.settleDeferred(domain.events, {
        ...handle,
        status: snapshot.status,
        errorCode: snapshot.errorCode,
        mutationAttempted: snapshot.mutationAttempted,
        mutationCommitted: snapshot.mutationCommitted,
        outcome,
        truncated,
        redacted,
        mediaOmitted,
        payloadState,
      })
    }))
  })
}

/**
 * Host-owned, pre- and post-CAS capability/root/Session authority is mandatory.
 * A once-claimed tool is NEVER replayed, including if execute throws or
 * settlement is delayed. Raw arguments come only from the immutable snapshot.
 */
export function executeOnce<A, E1, R1, E2, R2>(
  domain: OxpLedgerDomain.Interface,
  acknowledged: Admitted,
  verifyAuthority: (intent: OxpLedgerExecutionIntent.Prepared) => Effect.Effect<boolean, E1, R1>,
  dispatch: (args: Readonly<Record<string, unknown>>) => Effect.Effect<A, E2, R2>,
) {
  const state = admittedBinding(domain, acknowledged)
  if (typeof verifyAuthority !== "function" || typeof dispatch !== "function") {
    throw new LedgerCallRejected("explicit host authority and executable callbacks are required")
  }
  return Effect.gen(function* () {
    // The synchronously checked ACK can remain in memory after its Flock
    // owner closes. Revalidate the exact owner at EFFECT execution-time,
    // before even creating a dispatch token or touching the SQLite CAS.
    OxpLedgerDomain.requireLiveOwner(domain)
    // A host-owned permission check is an asynchronous Effect. The Flock and
    // scoped SQL/EventV2 owner may close WHILE that check is suspended, both
    // before the irreversible claim and after it. Checking only at Effect
    // entry permits a former owner to dispatch a real external mutation
    // after its lease has already been released. Revalidate around BOTH
    // authority calls, and again at the lazy external executor boundary.
    const verifyWhileOwned = (intent: OxpLedgerExecutionIntent.Prepared) =>
      Effect.gen(function* () {
        OxpLedgerDomain.requireLiveOwner(domain)
        const allowed = yield* verifyAuthority(intent)
        OxpLedgerDomain.requireLiveOwner(domain)
        return allowed
      })
    const dispatchWhileOwned = (args: Readonly<Record<string, unknown>>) =>
      Effect.suspend(() => {
        OxpLedgerDomain.requireLiveOwner(domain)
        return dispatch(args)
      })
    return yield* OxpLedgerDispatch.executeOnce(
      domain.database.db,
      domain.expected,
      {
        invocationID: acknowledged.invocationID,
        hostRunID: state.beginning.hostRunID,
        plane: state.beginning.plane,
        tool: state.beginning.tool,
        action: state.beginning.action,
        rootID: state.beginning.rootID,
        prepared: state.request,
        execution: state.execution,
        token: randomBytes(32).toString("hex"),
        claimedAt: Date.now(),
      },
      verifyWhileOwned,
      dispatchWhileOwned,
    )
  })
}
