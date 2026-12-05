/**
 * P8.6 SOURCE-ONLY: actual host-facing OXP recorder for an independently
 * owned, generation-pinned private ledger. Unlike the disposable test fake,
 * this uses the existing production request/outcome sanitizers and stable
 * parent-correlation pseudonymization. It is deliberately NOT the installed
 * OxpActivityRecorder.node, and has NO environment activation switch.
 *
 * A trusted P5/P6 host must first supply independent signed migration /
 * old-binary exclusion, and move ALL original HTTP/ACP/Desktop/history/event
 * readers and writers to this SAME domain before mounting this Layer.
 * Missing review of a tool or missing proof of the durable claim FAILS CLOSED.
 */
export * as OxpPrivateLedgerRecorder from "./private-ledger-recorder"

import { Cause, Effect, Layer } from "effect"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerAdmissionCoordinator } from "@opencode-ai/core/oxp-activity/ledger-admission-coordinator"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { RuntimeOwner } from "@opencode-ai/core/runtime-owner"
import { OxpActivityIdentity } from "./activity-identity"
import { OxpConfig } from "./config"
import { OxpError } from "./error"
import { OxpLedgerClaimAuthority } from "./ledger-claim-authority"
import { BOUNDARY_CONTEXT_SCHEMA, requestContextChars } from "./context-footprint"
import {
  OxpActivityRecorder,
  plane,
  requestDetail,
  resilientRequestCapture,
  safeSummary,
  outcomeDetail,
  outcomeTranscriptRecord,
  failureDetail,
  inputLinks,
  resultLinks,
  errorLinks,
  status,
} from "./activity-recorder"

const MAX_ACTIVE_RECEIPTS = 4096

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>) : undefined
}
function smallString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined
}
function unavailable(reason: string) {
  return new OxpError.HistoryUnavailable({
    detail: "Private OXP ledger refused original invocation: " + reason,
    metadata: { dispatchAttempted: false },
  })
}
/** Conservative external side-effect classification, never inferred from a
 * caller's successful HTTP status or guessed replayability. */
function mayMutate(tool: string, boundArgs: unknown): boolean {
  const action = record(boundArgs)?.action
  if (tool === "write" || tool === "edit" || tool === "patch" || tool === "git") return true
  if (tool === "process") return action === "start" || action === "write" ||
    action === "kill" || action === "remove"
  if (tool === "openfork_request") return action === "reply_permission" ||
    action === "answer_question" || action === "reject_question"
  // Worker get/result/wait is the only reviewed read subset. Unknown future
  // worker operations must not silently gain a nonmutating classification.
  if (tool === "openfork_worker") return action !== "get" && action !== "result" && action !== "wait"
  if (tool === "openfork_session") {
    // P8.11 reviews ONLY exact Goal.status as a nonmutating read. P8.12
    // separately reviews exact revision-fenced Goal.block as a native write:
    // it can COMMIT before its terminal ACK. All other/malformed Goal actions
    // conservatively remain mutating even when the claim verifier denies
    // dispatch, so no future operation is assumed replayable by default.
    if (action === "goal") {
      const goal = record(record(boundArgs)?.goal)
      return !goal || goal.action !== "status" ||
        Object.keys(goal).some((key) => key !== "action")
    }
    // P8.10: todo_set is a genuine native Session mutation. Its control port
    // may commit before returning/throwing; unknown terminal ACK MUST remain
    // ambiguous and the irreversible SQL claim MUST NOT be replayed.
    // Conservatively classify unreviewed/future actions as mutating too,
    // rather than accidentally treating a new native write as a safe read.
    return !new Set([
      "list", "search", "get", "messages", "children", "selection",
      "todo_get", "context", "recall", "read",
    ]).has(typeof action === "string" ? action : "")
  }
  return false
}

/**
 * The candidate can be explicitly injected into a disposable, fully owned
 * source graph. Never substitute for the installed recorder alone: all
 * original-history readers/writers must move in one fenced generation.
 */
export const sourceCandidateLayer = Layer.effect(
  OxpActivityRecorder.Service,
  Effect.gen(function* () {
    const domain = yield* OxpLedgerDomain.Service
    OxpLedgerDomain.requireLiveOwner(domain)
    const identity = yield* OxpActivityIdentity.Service
    const config = yield* OxpConfig.Service
    const runtime = yield* RuntimeOwner.Service
    const queue = yield* OxpLedgerAdmissionCoordinator.make(domain, {
      capacity: 64, maxQueuedMs: 15_000,
    })
    const receipts = new Map<string, OxpLedgerCall.Admitted>()
    const mutatingDispatchBegan = new Set<string>()

    const receipt = (handle: OxpActivityRecorder.Handle | undefined) => {
      OxpLedgerDomain.requireLiveOwner(domain)
      const ack = handle && receipts.get(handle.invocationID)
      if (!ack || !handle || ack.activityID !== handle.activityID) {
        throw unavailable("missing exact acknowledged original invocation; never dispatch or settle by forged ID")
      }
      return ack
    }

    // Terminal unknown-ACK and interrupted host boundaries must not leak
    // in-memory receipts forever, eventually denying every fresh invocation
    // at MAX_ACTIVE_RECEIPTS. This callback is deliberately IN-MEMORY ONLY.
    // The persistent CLAIM remains spent; reconcile can still inspect it,
    // but a released handle can never authorize a second external dispatch.
    // A forged/mismatched activity handle MUST NOT evict the genuine receipt.
    const release: NonNullable<OxpActivityRecorder.Interface["release"]> = (handle) => {
      if (!handle) return
      const ack = receipts.get(handle.invocationID)
      if (!ack || ack.activityID !== handle.activityID) return
      receipts.delete(ack.invocationID)
      mutatingDispatchBegan.delete(ack.invocationID)
    }

    const appendProvenLinks = (
      invocationID: OxpActivitySchema.InvocationID,
      links: ReturnType<typeof resultLinks>,
    ) => Effect.gen(function* () {
      if (links.length === 0) return
      OxpLedgerDomain.requireLiveOwner(domain)
      const guarded = domain.activity.linkManyGuarded
      if (!guarded) return yield* Effect.die(new Error("Private OXP causal links require an ACTIVE-generation writer"))
      yield* guarded(links.map((link) => ({ invocationID, ...link })), (writer) => Effect.gen(function* () {
        OxpLedgerDomain.requireLiveOwner(domain)
        yield* OxpLedgerGeneration.requireActive(writer, domain.expected)
        OxpLedgerDomain.requireLiveOwner(domain)
      }))
    })

    const begin: OxpActivityRecorder.Interface["begin"] = (input) =>
      Effect.gen(function* () {
        OxpLedgerDomain.requireLiveOwner(domain)
        if (!OxpLedgerClaimAuthority.REVIEWED_TOOLS.has(input.tool)) {
          return yield* unavailable("tool lacks reviewed one-time claim authority")
        }
        if (receipts.size >= MAX_ACTIVE_RECEIPTS) {
          return yield* unavailable("in-memory admission receipt capacity exhausted")
        }
        const args = record(input.args)
        if (!args) return yield* unavailable("transport arguments are not an object")
        const action = smallString(args.action, 256)
        const rootID = smallString(args.rootID, 128)
        const roots = rootID ? (yield* config.get()).roots : []
        const rootAlias = roots.find((root) => root.id === rootID)?.alias
        // Reuse the ORIGINAL production sanitized capture, not test placeholders
        // or a second sanitizer which may diverge on prompts/secrets/media.
        const history = resilientRequestCapture(input.args)
        const requestChars = requestContextChars(input.args)
        const beginning = {
          invocationID: OxpActivitySchema.nextInvocationID(),
          startedAt: Date.now(),
          hostRunID: runtime.id,
          plane: plane(input.tool),
          tool: input.tool,
          ...(action === undefined ? {} : { action }),
          ...(rootID === undefined ? {} : { rootID }),
          ...(rootAlias === undefined ? {} : { rootAlias }),
          ...(input.observedEpoch === undefined ? {} : { observedEpoch: input.observedEpoch }),
          ...(safeSummary(input) === undefined ? {} : { summary: safeSummary(input) }),
          ...(requestDetail(input) === undefined ? {} : { detail: requestDetail(input) }),
          ...(requestChars === undefined ? {} : { contextRequest: {
            chars: requestChars, source: "observed_boundary" as const,
            schema: BOUNDARY_CONTEXT_SCHEMA,
          } }),
          initialLinks: inputLinks(input.tool, input.args, rootAlias),
        }
        const original: OxpLedgerCall.Input = input.parentCorrelation
          ? {
              turnKind: "attributed",
              beginning: {
                ...beginning,
                correlation: yield* identity.pseudonymize(input.parentCorrelation),
              },
              historyRequest: history.request,
              executableArgs: args,
            }
          : {
              turnKind: "unattributed",
              beginning,
              historyRequest: history.request,
              executableArgs: args,
            }
        const prepared = OxpLedgerCall.prepare(original)
        const acknowledged = yield* queue.admit(prepared)
        // Even after an ACK, an externally released Flock cannot grant the
        // returned handle permission to enter external dispatch.
        OxpLedgerDomain.requireLiveOwner(domain)
        receipts.set(acknowledged.invocationID, acknowledged)
        return {
          activityID: acknowledged.activityID,
          invocationID: acknowledged.invocationID,
        }
      }).pipe(
        Effect.catchCause(() => Effect.fail(unavailable("atomic original EventV2 admission failed or unknown"))),
      )

    const executeClaimed: NonNullable<OxpActivityRecorder.Interface["executeClaimed"]> =
      (handle, input, verifyAuthority, dispatch) => Effect.suspend(() => {
        const ack = receipt(handle)
        if (!OxpLedgerClaimAuthority.REVIEWED_TOOLS.has(input.tool)) {
          return Effect.fail(unavailable("tool cannot bypass original reviewed claim"))
        }
        return OxpLedgerCall.executeOnce(
          domain, ack,
          (intent) => verifyAuthority(intent.readArgs()),
          (frozenArgs) => Effect.suspend(() => {
            // Only a host-authenticated, immutable argument snapshot reaches
            // the external dispatcher. A mutating leaf which starts and then
            // errors has an UNKNOWN external effect, never a failed replay.
            if (mayMutate(input.tool, frozenArgs)) mutatingDispatchBegan.add(ack.invocationID)
            return dispatch(frozenArgs)
          }),
        ).pipe(Effect.flatMap((executed) =>
          executed.state === "executed"
            ? Effect.succeed(executed.result)
            : Effect.fail(unavailable("durable claim refused: " + executed.state)),
        ))
      }).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          // This original invocation's irreversible claim has already
          // entered a potentially mutating external leaf. A thrown error,
          // including a typed dependency error, is not evidence that the
          // outside world did not change. Surface the SAME conservative
          // ambiguity to the MCP caller that the durable EventV2 failure
          // settlement records. The spent claim is NEVER replayed.
          if (handle && mutatingDispatchBegan.has(handle.invocationID)) {
            return Effect.fail(new OxpError.AmbiguousExternalResult({
              detail: "OXP external mutation was attempted but no conclusive result was acknowledged; irreversible claim is spent and the action must not be replayed",
              metadata: {
                dispatchAttempted: true,
                ambiguous: true,
                committed: OxpError.isError(error) && error.metadata?.committed === true,
              },
            }))
          }
          return Effect.fail(OxpError.isError(error)
            ? error
            : unavailable("claim or original dispatch outcome is unavailable or unknown"))
        }),
      )

    const success: OxpActivityRecorder.Interface["success"] = (handle, input, result, resultContextChars, mcpResponse) =>
      Effect.gen(function* () {
        const ack = receipt(handle)
        const action = smallString(record(input.args)?.action, 256)
        // Links are helpful causal audit projections, not a second terminal
        // history authority. A failure here may NOT suppress original EventV2
        // settlement after a real external mutation. All link writes that do
        // succeed are independently ACTIVE-generation fenced by their writer.
        yield* appendProvenLinks(ack.invocationID,
          resultLinks(input.tool, action, input.args, result)).pipe(
            Effect.catchCause(() => Effect.logWarning("Private OXP optional result link persistence failed")),
          )
        const outcome = outcomeTranscriptRecord(result, mcpResponse)
        const flags = record(outcome.capture)
        const committed = result.mutation?.committed === true
        const written = yield* OxpLedgerCall.settle(domain, ack, {
          status: committed ? "committed" : "success",
          mutationAttempted: result.mutation?.attempted === true || committed,
          mutationCommitted: committed,
          completedAt: Date.now(),
          ...(safeSummary(input, result) === undefined ? {} : { summary: safeSummary(input, result) }),
          ...(outcomeDetail(input, result) === undefined ? {} : { detail: outcomeDetail(input, result) }),
          ...(resultContextChars === undefined ? {} : { contextResult: {
            chars: resultContextChars, source: "observed_boundary" as const,
            schema: BOUNDARY_CONTEXT_SCHEMA,
          } }),
          outcome,
          payloadState: "inline",
          ...(flags?.truncated === true ? { truncated: true } : {}),
          ...(flags?.redacted === true ? { redacted: true } : {}),
          ...(typeof flags?.mediaOmitted === "number" && flags.mediaOmitted > 0
            ? { mediaOmitted: flags.mediaOmitted } : {}),
        })
        if (!written) return yield* Effect.die(
          new Error("Private OXP terminal history must acknowledge a new original settlement"),
        )
        release(handle)
      }).pipe(Effect.orDie)

    const failure: OxpActivityRecorder.Interface["failure"] = (handle, input, error, resultContextChars) =>
      Effect.gen(function* () {
        const ack = receipt(handle)
        yield* appendProvenLinks(ack.invocationID, errorLinks(input.tool, error)).pipe(
          Effect.catchCause(() => Effect.logWarning("Private OXP optional error link persistence failed")),
        )
        const committed = error.metadata?.committed === true
        const attempted = committed || mutatingDispatchBegan.has(ack.invocationID)
        const ambiguous = attempted || error.metadata?.ambiguous === true
        const settledStatus = ambiguous ? "ambiguous_external_result" : status(error)
        const written = yield* OxpLedgerCall.settle(domain, ack, {
          status: settledStatus,
          errorCode: error._tag,
          mutationAttempted: attempted,
          mutationCommitted: committed,
          completedAt: Date.now(),
          ...(safeSummary(input) === undefined ? {} : { summary: safeSummary(input) }),
          ...(failureDetail(error) === undefined ? {} : { detail: failureDetail(error) }),
          ...(resultContextChars === undefined ? {} : { contextResult: {
            chars: resultContextChars, source: "observed_boundary" as const,
            schema: BOUNDARY_CONTEXT_SCHEMA,
          } }),
          outcome: { error: { code: error._tag }, outcomeUnknown: ambiguous },
          redacted: true,
          payloadState: "inline",
        })
        if (!written) return yield* Effect.die(new Error("Private OXP error settlement was not acknowledged"))
        release(handle)
      }).pipe(Effect.orDie)

    // A real status handshake must retain the same pseudonymized parent and
    // title as original OXP history. Its optional registration uses the SAME
    // private ledger writer and an ACTIVE-generation check inside its SQL
    // transaction: a stale reader preflight can never authorize a later upsert.
    const registerSession: OxpActivityRecorder.Interface["registerSession"] = (input) =>
      Effect.gen(function* () {
        if (!input.parentCorrelation) return { persisted: false }
        OxpLedgerDomain.requireLiveOwner(domain)
        const guarded = domain.activity.registerSessionGuarded
        if (!guarded) return { persisted: false }
        const correlation = yield* identity.pseudonymize(input.parentCorrelation)
        const registered = yield* guarded({
          correlation,
          ...(input.title === undefined ? {} : { title: input.title }),
        }, (writer) => Effect.gen(function* () {
          OxpLedgerDomain.requireLiveOwner(domain)
          yield* OxpLedgerGeneration.requireActive(writer, domain.expected)
          OxpLedgerDomain.requireLiveOwner(domain)
        }))
        return {
          persisted: true,
          activityID: registered.activityID,
          created: registered.created,
        }
      }).pipe(Effect.catchCause(() => Effect.succeed({ persisted: false })))

    const resolveSession: OxpActivityRecorder.Interface["resolveSession"] = (input) =>
      Effect.gen(function* () {
        if (!input.parentCorrelation) return undefined
        OxpLedgerDomain.requireLiveOwner(domain)
        const correlation = yield* identity.pseudonymize(input.parentCorrelation)
        yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
        // A transient title projection failure cannot erase the already
        // authenticated stable conversation identity, exactly as the native
        // recorder preserves it. A retired generation still refuses above.
        const title = yield* domain.activity.sessionTitle(correlation).pipe(
          Effect.catchCause(() => Effect.succeed(undefined)),
        )
        return { ref: correlation.digest, ...(title ? { title } : {}) }
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))

    return OxpActivityRecorder.Service.of({
      requirePrivateLedgerOwner: (requested) => {
        OxpLedgerDomain.requireLiveOwner(domain)
        OxpLedgerDomain.requireLiveOwner(requested)
        // This is object-identity, not merely equal ledger path/manifest.
        // A second independently acquired writer/reader (or a copied service)
        // can NEVER claim that the host's actual recorder is its producer.
        if (requested !== domain) {
          throw new Error("Original OXP recorder and consumer do not share the same live private ledger owner")
        }
      },
      begin, executeClaimed, release, success, failure, registerSession, resolveSession,
    })
  }),
)
