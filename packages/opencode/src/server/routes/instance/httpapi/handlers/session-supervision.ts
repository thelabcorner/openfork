import { Config } from "@/config/config"
import { ConfigExperimental } from "@opencode-ai/core/config/experimental"
import { Goal } from "@opencode-ai/core/goal"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { Supervision } from "@opencode-ai/schema/supervision"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { SupervisionRuntimeGraph } from "@/supervision/runtime-graph"
import { Cause, Effect, Schema } from "effect"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import { SessionSupervisionApi, SupervisionDisablePayload, SupervisionEnablePayload, SupervisionRepairPayload } from "../groups/session-supervision"
import { ApiNotFoundError, ConflictError } from "../errors"

const mapFailure = (sessionID: SessionID, error: SupervisionRepository.RepositoryError) => {
  switch (error.code) {
    case "unsupported_target":
      return new HttpApiError.BadRequest({})
    case "stale":
      return new ConflictError({ message: "Supervision revision is stale", resource: sessionID })
    case "conflict":
      return new ConflictError({ message: error.reason ?? "Supervision conflict", resource: sessionID })
    case "feature_disabled":
    case "consent_required":
      return new HttpApiError.BadRequest({})
    case "storage_unavailable":
      return new HttpApiError.ServiceUnavailable({})
    default:
      return new HttpApiError.InternalServerError({})
  }
}

const toScope = (
  location: { projectID: Session.Info["projectID"]; workspaceID?: Session.Info["workspaceID"]; directory: string },
  sessionID: SessionID,
): Supervision.Scope =>
  Schema.decodeUnknownSync(Supervision.Scope)({
    workerSessionID: sessionID,
    projectID: location.projectID,
    workspaceID: location.workspaceID ?? null,
    directory: location.directory,
  }, { onExcessProperty: "error" })

const toSummary = (pair: Supervision.Pair) => ({
  supervisionID: pair.key.supervisionID,
  workerSessionID: pair.key.workerSessionID,
  epoch: pair.key.epoch,
  enabled: pair.enabled,
  revision: pair.revision,
  objectiveRevision: pair.objectiveRevision,
  auditorSessionID: pair.auditorSessionID,
  createdAt: pair.createdAt,
  updatedAt: pair.updatedAt,
})

const toStatus = (pair: Supervision.Pair | undefined, status: Supervision.Status | undefined, sessionID: SessionID) => {
  if (!pair || !status) {
    return {
      workerSessionID: sessionID,
      enabled: false,
      phase: "disabled" as const,
      capabilities: { observe: false, softSteer: false, hardSteer: false, enforce: false, completionReview: false },
      latestDisposition: null,
      coverage: null,
      blocked: null,
      cursor: null,
      pair: null,
    }
  }
  return {
    workerSessionID: sessionID,
    enabled: pair.enabled,
    phase: status.phase,
    capabilities: status.capabilities,
    latestDisposition: status.latestDisposition,
    coverage: status.coverage,
    blocked: status.blocked,
    cursor: status.cursor,
    pair: toSummary(pair),
    ...(status.completion ? { completion: status.completion } : {}),
  }
}

export const sessionSupervisionHandlers = HttpApiBuilder.group(
  SessionSupervisionApi,
  "sessionSupervision",
  (handlers) =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const repository = yield* SupervisionRepository.Service
      const runtime = yield* SupervisionRuntimeGraph.Service
      const config = yield* Config.Service
      const goals = yield* Goal.Service

      const requireScope = Effect.fn("SessionSupervisionHttpApi.requireScope")(function* (sessionID: SessionID) {
        // Durable session row is the location authority (same seam as the
        // abort control). The Core repository re-verifies the exact
        // scope fence at the owner; this projection never bootstraps.
        const info = yield* sessions.get(sessionID).pipe(
          Effect.mapError(() => new ApiNotFoundError({ name: "NotFoundError", data: { message: `Session not found: ${sessionID}` } })),
        )
        return toScope(
          { projectID: info.projectID, ...(info.workspaceID ? { workspaceID: info.workspaceID } : {}), directory: info.directory },
          sessionID,
        )
      })

      const requireGloballyEnabled = Effect.fn("SessionSupervisionHttpApi.requireGloballyEnabled")(function* (
        directory: string,
      ) {
        // Instance-free location flag owner: Config.get is instance-scoped
        // and has no InstanceState on this bootstrap-free route, while
        // getGlobal ignores the session's own directory config. The session
        // Directory config can explicitly turn availability OFF; when absent,
        // only the feature is available. Per-session consent remains mandatory.
        const info = yield* config.getForLocation({ directory })
        if (!ConfigExperimental.continuousSupervisionAvailable(info.experimental))
          return yield* new HttpApiError.BadRequest({})
      })

      const get = Effect.fn("SessionSupervisionHttpApi.get")(function* (sessionID: SessionID) {
        const scope = yield* requireScope(sessionID)
        const pair = yield* repository.current(scope).pipe(Effect.mapError((error) => mapFailure(sessionID, error)))
        if (!pair) return toStatus(undefined, undefined, sessionID)
        const status = yield* repository.status(scope).pipe(Effect.mapError((error) => mapFailure(sessionID, error)))
        // SessionPrompt deliberately suppresses CSM whenever ANY Goal is
        // focused. Distinguish "unsupported Goal" from an idle/stuck auditor;
        // this cheap durable location read never bootstraps a workspace.
        const focused = pair.enabled ? yield* goals.focusedLifecycle(sessionID).pipe(
          Effect.map((row) => row === undefined
            ? { kind: "clear" as const }
            : { kind: "focused" as const, active: row.status === "active" || row.status === "verifying" }),
          Effect.catchCause(() => Effect.succeed({ kind: "unavailable" as const })),
        ) : { kind: "clear" as const }
        // Child transcript binding is durable identity, not evidence of a live
        // reviewer. Promote phase only for an exact current process owner.
        const live = runtime.liveStatus(sessionID)
        const failed = runtime.activationFailure(sessionID)
        // An unresolved durable high-impact stop may already have been
        // signaled. Process-local observing/reviewing or focused-Goal status
        // must never hide that uncertainty or imply a safe repeat.
        const unresolvedHighImpact = status?.blocked === "interrupt_signal_outcome_unconfirmed" ||
          status?.blocked === "action_leaf_outcome_unconfirmed"
         const projected = unresolvedHighImpact ? status
           : status && pair.enabled && focused.kind !== "clear"
           ? { ...status, phase: focused.kind === "unavailable" ? "degraded" as const : "paused" as const,
               blocked: focused.kind === "unavailable" ? "goal_focus_unavailable"
                 : focused.active ? "focused_goal_active" : "focused_goal_present" }
           : status && pair.enabled && !pair.auditorSessionID
             ? { ...status, phase: "degraded" as const, blocked: "auditor_not_provisioned" }
          : status && pair.enabled && live &&
          live.pair.supervisionID === pair.key.supervisionID &&
          live.pair.epoch === pair.key.epoch &&
          live.pair.workerSessionID === pair.key.workerSessionID &&
          live.auditorSessionID === pair.auditorSessionID
            ? { ...status, phase: live.phase, blocked: live.blocked, coverage: live.coverage }
            : status && pair.enabled && failed &&
              failed.pair.workerSessionID === pair.key.workerSessionID &&
              failed.pair.supervisionID === pair.key.supervisionID &&
              failed.pair.epoch === pair.key.epoch
                ? { ...status, phase: "degraded" as const, blocked: failed.reason }
                : status
        const terminal = runtime.liveCompletion(sessionID)
        const completion = projected?.completion
        // A reservation alone is not a live reviewer. Only the matching
        // in-process dispatch, durable current claim and owner may advertise
        // a pending review; no pending state is reconstructed after restart.
        const terminalPending = !unresolvedHighImpact && focused.kind === "clear" && pair.enabled &&
          completion?.state === "outcome_unknown" && completion.reason === "completion_review_receipt_unconfirmed" &&
          terminal && terminal.pair.supervisionID === pair.key.supervisionID &&
          terminal.pair.workerSessionID === pair.key.workerSessionID && terminal.pair.epoch === pair.key.epoch &&
          terminal.pairRevision === pair.revision && terminal.decisionID === completion.decisionID &&
          terminal.assistantMessageID === completion.assistantMessageID
        return toStatus(pair, projected && completion && terminalPending
          ? { ...projected, completion: { ...completion, state: "review_pending", reason: null } }
          : projected, sessionID)
      })

      const enable = Effect.fn("SessionSupervisionHttpApi.enable")(function* (
        sessionID: SessionID,
        payload: typeof SupervisionEnablePayload.Type,
      ) {
        const scope = yield* requireScope(sessionID)
        yield* requireGloballyEnabled(scope.directory)
         // A durable opt-in is not itself an active reviewer. A focused Goal
         // owns its own verifier and physical execution; the V1 attempt hook
         // continues to suppress CSM while any Goal is focused. Do not block
         // turning the optional pairing on/off merely because a Goal exists.
        const policy = Schema.decodeUnknownSync(Supervision.Policy)({
          tier: payload.policy.tier,
          model: {
            id: payload.policy.model.modelID,
            providerID: payload.policy.model.providerID,
            ...(payload.policy.model.accountID ? { accountID: payload.policy.model.accountID } : {}),
          },
          allowCrossRoute: payload.policy.allowCrossRoute,
        }, { onExcessProperty: "error" })
        const pair = yield* repository.enable({
          scope,
          policy,
          expectedRevision: payload.expectedRevision,
          ...(payload.consent ? { consent: payload.consent } : {}),
        }).pipe(Effect.mapError((error) => mapFailure(sessionID, error)))
        // Provision identity immediately on explicit enable. The previous
        // implementation waited until the first successfully resolved model
        // route; cross-route denial then left an "enabled/degraded" pair with
        // no inspectable special-agent Session or hover-menu entry.
        //
        // Creating a transcript child is metadata only: it does not dispatch
        // a model request, imply any live observation, or waive route consent.
        // The runtime still independently resolves the exact model/account
        // and enforces sharing/owner fences on each physical worker attempt.
         // Repo.enable has already committed. A child-provisioning failure
         // must not turn that committed enable into a false 'request failed'
         // response: return the durable pairing, expose the missing child as
         // degraded in GET, and allow explicit idempotent reconciliation.
         // Never swallow a genuine caller interruption as success.
         const bound = yield* runtime.provisionAuditor(pair).pipe(
           Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
             ? Effect.interrupt
             : Effect.logWarning("Supervision auditor child setup deferred after durable enable", {
                 workerSessionID: sessionID, supervisionID: pair.key.supervisionID,
               }).pipe(Effect.as(pair))),
         )
        return toSummary(bound)
      })

      const disable = Effect.fn("SessionSupervisionHttpApi.disable")(function* (
        sessionID: SessionID,
        payload: typeof SupervisionDisablePayload.Type,
      ) {
        const scope = yield* requireScope(sessionID)
        const current = yield* repository.current(scope).pipe(Effect.mapError((error) => mapFailure(sessionID, error)))
        if (!current) return yield* new ApiNotFoundError({ name: "NotFoundError", data: { message: `Supervision pairing not found: ${sessionID}` } })
        if (payload.key && payload.key.supervisionID !== current.key.supervisionID) {
          return yield* new HttpApiError.BadRequest({})
        }
        const key = payload.key
          ? {
              workerSessionID: current.key.workerSessionID,
              supervisionID: current.key.supervisionID,
              epoch: payload.key.epoch,
            }
          : current.key
        const pair = yield* repository.disable({ scope, key, expectedRevision: payload.expectedRevision }).pipe(
          Effect.mapError((error) => mapFailure(sessionID, error)),
        )
        // Durable epoch fences every late verdict; retire its live provider
        // review fiber as well, without interrupting the worker.
        yield* runtime.stopPair(current.key).pipe(
          Effect.catchCause(() => Effect.logWarning("supervision runtime did not fully retire after durable disable", {
            workerSessionID: sessionID, supervisionID: current.key.supervisionID,
          })),
        )
        return toSummary(pair)
      })

      const repair = Effect.fn("SessionSupervisionHttpApi.repair")(function* (
        sessionID: SessionID,
        payload: typeof SupervisionRepairPayload.Type,
      ) {
        const scope = yield* requireScope(sessionID)
        yield* requireGloballyEnabled(scope.directory)
        const current = yield* repository.current(scope).pipe(Effect.mapError(error => mapFailure(sessionID, error)))
        if (!current || !current.enabled)
          return yield* new ConflictError({ message: "Supervision must be enabled before repairing the reviewer", resource: sessionID })
        if (payload.expectedRevision !== current.revision)
          return yield* new ConflictError({ message: "Supervision revision is stale; refresh before retrying setup", resource: sessionID })
        // No model call, Goal transition, permission grant, or input admission.
        // A partially provisioned child can be reconciled without another
        // disable/re-enable cycle or repeating the user's data-sharing consent.
        const bound = yield* runtime.provisionAuditor(current).pipe(
          Effect.catchCause(cause => Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.fail(new HttpApiError.ServiceUnavailable({}))),
        )
        return toSummary(bound)
      })

      return handlers
        .handle("get", (ctx) => get(ctx.params.sessionID))
        .handle("enable", (ctx) => enable(ctx.params.sessionID, ctx.payload))
        .handle("disable", (ctx) => disable(ctx.params.sessionID, ctx.payload))
        .handle("repair", (ctx) => repair(ctx.params.sessionID, ctx.payload))
    }),
)
