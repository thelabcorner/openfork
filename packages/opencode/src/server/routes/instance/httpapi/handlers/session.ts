import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Permission } from "@/permission"
import { Agent } from "@/agent/agent"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { BrowserHostBroker } from "@opencode-ai/core/browser/host-broker"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Command } from "@/command"
import { Project } from "@/project/project"
import { SessionShare } from "@/share/session"
import { Session } from "@/session/session"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { titleFailureMessage } from "@/session/title-failure"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { requireResumeReady, SessionResumeBlockedError } from "@/session/resume-recovery"
import { Config } from "@/config/config"
import { ConfigExperimental } from "@opencode-ai/core/config/experimental"
import { Database } from "@opencode-ai/core/database/database"
import { Supervision } from "@opencode-ai/schema/supervision"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { SessionSummary } from "@/session/summary"
import { Provider } from "@/provider/provider"
import { canonicalT3CodeModelRef, canonicalT3CodeModelSlug } from "@/compat/t3code"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { NamedError } from "@opencode-ai/core/util/error"
import { Cause, Effect, Option, Schema, Scope } from "effect"
import * as Stream from "effect/Stream"
import { InstanceState } from "@/effect/instance-state"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError, HttpApiSchema } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import {
  CommandPayload,
  DiffQuery,
  ForkPayload,
  InitPayload,
  ModelSwitchPayload,
  ListQuery,
  PromptPayload,
  RegenerateTitlePayload,
  RevertPayload,
  ShellPayload,
  SummarizePayload,
  UpdatePayload,
  WakeReviewedTaskPayload,
} from "../groups/session"
import { ConflictError, InvalidRequestError, ServiceUnavailableError, SessionBusyError } from "../errors"
import * as SessionError from "./session-errors"

const tryParseJson = (text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => new HttpApiError.BadRequest({}),
  })

/**
 * Latest eligible worker prompt for manual compaction.
 *
 * The Session owner searches newest-first in bounded history pages; this is the
 * same predicate and ordering as the previous full-history findLast, without
 * hydrating the whole timeline.
 */
export const findLatestWorkerPrompt = (
  session: Pick<Session.Interface, "findMessage">,
  sessionID: SessionID,
) => session.findMessage(sessionID, SessionTurnProvenance.isWorkerPromptTurn)

export const sessionHandlers = HttpApiBuilder.group(InstanceHttpApi, "session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const shareSvc = yield* SessionShare.Service
    const promptSvc = yield* SessionPrompt.Service
    const revertSvc = yield* SessionRevert.Service
    const compactSvc = yield* SessionCompaction.Service
    const runState = yield* SessionRunState.Service
    const agentSvc = yield* Agent.Service
    const providerSvc = yield* Provider.Service
    const statusSvc = yield* SessionStatus.Service
    const broker = yield* BrowserHostBroker.Service
    const summary = yield* SessionSummary.Service
    const events = yield* EventV2Bridge.Service
    const project = yield* Project.Service
    const config = yield* Config.Service
    const { readDb } = yield* Database.Service
    const scope = yield* Scope.Scope

    const list = Effect.fn("SessionHttpApi.list")(function* (ctx: { query: typeof ListQuery.Type }) {
      const directory = ctx.query.directory ? yield* InstanceState.directory : undefined
      return yield* session.list({
        directory: ctx.query.scope === "project" ? undefined : directory,
        scope: ctx.query.scope,
        path: ctx.query.path,
        roots: ctx.query.roots,
        start: ctx.query.start,
        search: ctx.query.search,
        limit: ctx.query.limit,
      })
    })

    const requireSession = Effect.fn("SessionHttpApi.requireSession")(function* (sessionID: SessionID) {
      return yield* SessionError.mapStorageNotFound(session.get(sessionID))
    })

    const authorizePublicMutableSession = Effect.fn("SessionHttpApi.authorizePublicMutableSession")(function* (
      current: Session.Info,
    ) {
      if (SessionMetadataOwnership.isProducerOwned(current.metadata ?? undefined)) {
        return yield* new HttpApiError.BadRequest({})
      }
      return current
    })

    const requirePublicMutableSession = Effect.fn("SessionHttpApi.requirePublicMutableSession")(function* (
      sessionID: SessionID,
    ) {
      const current = yield* requireSession(sessionID)
      return yield* authorizePublicMutableSession(current)
    })

    const requireInteractiveSession = Effect.fn("SessionHttpApi.requireInteractiveSession")(function* (
      sessionID: SessionID,
    ) {
      const current = yield* requirePublicMutableSession(sessionID)
      if (current.parentID) return yield* new HttpApiError.BadRequest({})
      return current
    })

    const requirePromptableSession = Effect.fn("SessionHttpApi.requirePromptableSession")(function* (
      sessionID: SessionID,
    ) {
      // Keep aggregate mutation ownership separate from conversational
      // authority. Scheduled run roots are producer-owned (so update/delete/
      // fork/etc remain fenced) but are intentionally user-drivable through the
      // ordinary Session conversation surface.
      const current = yield* requireSession(sessionID)
      yield* promptSvc.assertUserPromptable(sessionID).pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return current
    })

    const requireInteractivePromptableSession = Effect.fn("SessionHttpApi.requireInteractivePromptableSession")(
      function* (sessionID: SessionID) {
        const current = yield* requireSession(sessionID)
        yield* promptSvc.assertInteractiveUserPromptable(sessionID).pipe(
          Effect.mapError(
            (error) =>
              new InvalidRequestError({
                kind: error.kind,
                message:
                  error.kind === "delegated_worker"
                    ? "This worker's delegation record is invalid or conflicted. The follow-up was not admitted; refresh its state before retrying."
                    : `This ${error.kind} session does not accept interactive prompts.`,
              }),
          ),
        )
        return current
      },
    )

    // V2 donor f8fc24ea5c: only a successfully admitted human input reopens
    // an archived session. Internal agents, automations and synthetic
    // continuations call SessionPrompt directly and must not do so.
    const unarchiveOnUserInput = Effect.fn("SessionHttpApi.unarchiveOnUserInput")(function* (sessionID: SessionID) {
      const current = yield* requireSession(sessionID)
      if (current.time.archived === undefined) return
      yield* session.setArchived({ sessionID, time: null })
    })

    const diff = Effect.fn("SessionHttpApi.diff")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof DiffQuery.Type
    }) {
      return yield* summary.diff({ sessionID: ctx.params.sessionID, messageID: ctx.query.messageID })
    })

    const remove = Effect.fn("SessionHttpApi.remove")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      yield* SessionError.mapStorageNotFound(session.remove(ctx.params.sessionID))
      // Browser lifecycle (D10): the session's browser tabs are ORPHANED — owner
      // flips to `user`, content kept for the human. Best-effort after the row
      // is gone; the broker mints set_tab_owner control ops per tab.
      yield* Effect.ignore(broker.orphanSession(ctx.params.sessionID))
      return true
    })

    const update = Effect.fn("SessionHttpApi.update")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof UpdatePayload.Type
    }) {
      const current = yield* requirePublicMutableSession(ctx.params.sessionID)
      if (ctx.payload.title !== undefined) {
        yield* session.setTitle({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
      }
      if (ctx.payload.metadata !== undefined) {
        yield* session.setMetadata({ sessionID: ctx.params.sessionID, metadata: ctx.payload.metadata })
      }
      if (ctx.payload.permission !== undefined) {
        yield* session.setPermission({
          sessionID: ctx.params.sessionID,
          permission: Permission.merge(current.permission ?? [], ctx.payload.permission),
        })
      }
      if (ctx.payload.agent !== undefined || ctx.payload.model !== undefined) {
        const nextAgent = ctx.payload.agent ?? current.agent ?? (yield* agentSvc.defaultAgent())
        const knownAgents = yield* agentSvc.list()
        if (!knownAgents.some((agent) => agent.name === nextAgent)) {
          return yield* new HttpApiError.BadRequest({})
        }

        const requestedModel = ctx.payload.model ?? current.model
        const nextModel = requestedModel
          ? {
              providerID: requestedModel.providerID,
              id: requestedModel.id,
              variant: requestedModel.variant ?? "default",
            }
          : yield* providerSvc.defaultModel().pipe(
              Effect.map((model) => ({ ...model, id: model.modelID, variant: "default" })),
              Effect.mapError(() => new HttpApiError.BadRequest({})),
            )

        const model = yield* providerSvc
          .getModel(nextModel.providerID, nextModel.id)
          .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
        const variant = nextModel.variant === "default" ? "default" : nextModel.variant
        const published = Object.keys(model.variants ?? {})
        if (variant !== "default" && published.length > 0 && !published.includes(variant)) {
          return yield* new HttpApiError.BadRequest({})
        }
        yield* session.setAgentModel({
          sessionID: ctx.params.sessionID,
          agent: nextAgent,
          model: { providerID: nextModel.providerID, id: nextModel.id, variant },
          time: Date.now(),
        })
      }
      if (ctx.payload.time?.archived !== undefined) {
        yield* session.setArchived({ sessionID: ctx.params.sessionID, time: ctx.payload.time.archived })
      }
      return yield* requireSession(ctx.params.sessionID)
    })

    const fork = Effect.fn("SessionHttpApi.fork")(function* (ctx: {
      params: { sessionID: SessionID }
      payload?: typeof ForkPayload.Type
    }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      return yield* SessionError.mapStorageNotFound(
        session.fork({
          sessionID: ctx.params.sessionID,
          messageID: (ctx.payload as any)?.messageID,
          edge: (ctx.payload as any)?.edge,
          kind: (ctx.payload as any)?.kind,
          workspaceMode: (ctx.payload as any)?.workspaceMode,
        } as any),
      )
    })

    const forkRaw = Effect.fn("SessionHttpApi.forkRaw")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* fork({ params: ctx.params })

      const json = yield* tryParseJson(body)
      const payload = yield* Schema.decodeUnknownEffect(ForkPayload)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      return yield* fork({ params: ctx.params, payload })
    })

    // V1 pause is stored on the legacy session row and propagated through the
    // existing session.updated event. V1 runs bypass the V2 drain, so pause also
    // cancels the in-flight V1 run and resume drains admitted-but-not-run input.
    const pause = Effect.fn("SessionHttpApi.pause")(function* (ctx: { params: { sessionID: SessionID } }) {
      const current = yield* SessionError.mapStorageNotFoundSession(
        ctx.params.sessionID,
        session.get(ctx.params.sessionID),
      )
      if (!SessionMetadataOwnership.isHumanControllableWorker(current.metadata ?? undefined)) {
        yield* authorizePublicMutableSession(current)
      }
      yield* session.setPaused({ sessionID: ctx.params.sessionID, pausedAt: current.pausedAt ?? Date.now() })
      // Persist the hard gate before interrupting execution so no concurrent wake
      // can reclaim the Goal continuation in the cancellation window. Pause then
      // requeues the exact claimed reservation for the explicit resume wake.
      yield* promptSvc.pause(ctx.params.sessionID)
      return HttpApiSchema.NoContent.make()
    })

    // Unlike ordinary Resume this is a conditional wake, never an unpause.
    // An old backend does not implement this distinct endpoint and cannot
    // silently reinterpret it as Resume.
    const wakeReviewedTask = Effect.fn("SessionHttpApi.wakeReviewedTask")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof WakeReviewedTaskPayload.Type
    }) {
      const id = ctx.params.sessionID
      const current = yield* SessionError.mapStorageNotFoundSession(id, session.get(id))
      yield* authorizePublicMutableSession(current)
      const target = Schema.decodeUnknownSync(Supervision.Scope)({
        workerSessionID: id, projectID: current.projectID, workspaceID: current.workspaceID ?? null,
        directory: current.directory,
      })
      const input = { scope: target, key: { workerSessionID: id,
        supervisionID: ctx.payload.supervisionID, epoch: ctx.payload.epoch },
        expectedRevision: ctx.payload.expectedRevision, rootMessageID: ctx.payload.rootMessageID }
      const preflight = readDb.transaction(tx =>
        SupervisionRepository.assertQueuedCompletionWakeFrom(tx, input)).pipe(
           Effect.mapError(() => new HttpApiError.BadRequest({})),
         )
       if (!ConfigExperimental.continuousSupervisionAvailable(
         (yield* config.getForLocation({ directory: current.directory })).experimental,
       ))
         return yield* new HttpApiError.BadRequest({})
      yield* preflight
      yield* requireResumeReady(id).pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      yield* preflight
      yield* preflight.pipe(
        Effect.andThen(promptSvc.loop({ sessionID: id })),
        Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause)
          : Effect.logInfo("reviewed task wake did not acquire/run", { sessionID: id })),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return HttpApiSchema.NoContent.make()
    })

    const resume = Effect.fn("SessionHttpApi.resume")(function* (ctx: { params: { sessionID: SessionID } }) {
      const current = yield* SessionError.mapStorageNotFoundSession(
        ctx.params.sessionID,
        session.get(ctx.params.sessionID),
      )
      if (!SessionMetadataOwnership.isHumanControllableWorker(current.metadata ?? undefined)) {
        yield* authorizePublicMutableSession(current)
      }
      yield* requireResumeReady(ctx.params.sessionID).pipe(
        Effect.catch((error) => Effect.logWarning(error.message, { sessionID: ctx.params.sessionID }).pipe(
          Effect.andThen(Effect.fail(new ConflictError({
            message: error.message,
            resource: "session",
            code: error instanceof SessionResumeBlockedError
              ? error.reason === "uncontained" ? "SESSION_RECOVERY_UNCONTAINED"
                : error.reason === "ownership_race" ? "SESSION_RECOVERY_RACE"
                : "SESSION_RECOVERY_OWNED_ELSEWHERE"
              : "SESSION_RECOVERY_BLOCKED",
          }))),
        )),
      )
      yield* session.setPaused({ sessionID: ctx.params.sessionID, pausedAt: undefined })
      // Unpausing is a durable control change, not permission to replay a
      // terminal/failed assistant. Only wake the executor for real pending work.
      if (!(yield* promptSvc.resumeWakeNeeded(ctx.params.sessionID))) return HttpApiSchema.NoContent.make()
      // Drain messages admitted while paused (each loop invocation answers the
      // latest pending user message; never auto-retries an interrupted turn).
      // A busy Session is benign contention: its current generation promotes
      // pending inbox work (or releaseIfDrained observes it atomically), so a
      // failed local acquire must not surface as a resume error.
      yield* promptSvc.loop({ sessionID: ctx.params.sessionID }).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          if (
            error instanceof Session.BusyError ||
            (typeof error === "object" && error !== null && "_tag" in error && error._tag === "SessionBusyError")
          ) {
            return Effect.logInfo("resume wake coalesced with existing Session owner", {
              sessionID: ctx.params.sessionID,
            })
          }
          return Effect.logError("resume drain failed", {
            sessionID: ctx.params.sessionID,
            cause: Cause.pretty(cause),
          })
        }),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return HttpApiSchema.NoContent.make()
    })

    // Manual regeneration is synchronous from the API client's perspective:
    // return success only after a new title was generated and applied. The
    // caller's pending state stays visible during the model request, and a
    // no-op can no longer show a false "updated" toast.
    const regenerateTitle = Effect.fn("SessionHttpApi.regenerateTitle")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof RegenerateTitlePayload.Type
    }) {
      const baseline = yield* SessionError.mapStorageNotFoundSession(
        ctx.params.sessionID,
        session.get(ctx.params.sessionID),
      )
      yield* authorizePublicMutableSession(baseline)
      yield* Effect.logInfo("regenerate title request", {
        sessionID: ctx.params.sessionID,
        baselineTitle: baseline.title,
        explicitProviderID: ctx.payload.model?.providerID,
        explicitModelID: ctx.payload.model?.id,
        hasPrompt: ctx.payload.prompt !== undefined && ctx.payload.prompt.trim().length > 0,
      })
      const title = yield* promptSvc
        .regenerateTitle({
          sessionID: ctx.params.sessionID,
          model: ctx.payload.model,
          prompt: ctx.payload.prompt,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logError("regenerate title failed", {
                sessionID: ctx.params.sessionID,
                error: String(Cause.squash(cause)),
                cause: Cause.pretty(cause),
              })
              return yield* new ServiceUnavailableError({
                 message: titleFailureMessage(Cause.squash(cause)),
                service: "session-title",
              })
            }),
          ),
        )
      if (title === undefined) {
        yield* Effect.logWarning("regenerate title produced no title", {
          sessionID: ctx.params.sessionID,
          baselineTitle: baseline.title,
        })
        return yield* new ServiceUnavailableError({
            message: "Title model could not generate a title. Choose a different model and retry.",
          service: "session-title",
        })
      }
      const current = yield* SessionError.mapStorageNotFoundSession(
        ctx.params.sessionID,
        session.get(ctx.params.sessionID),
      )
      if (current.title !== baseline.title) {
        yield* Effect.logInfo("regenerate title skipped because title changed", {
          sessionID: ctx.params.sessionID,
          baselineTitle: baseline.title,
          currentTitle: current.title,
          generatedTitle: title,
        })
        return HttpApiSchema.NoContent.make()
      }
      if (title === baseline.title) {
        yield* Effect.logWarning("regenerate title produced unchanged title", {
          sessionID: ctx.params.sessionID,
          title,
        })
        return yield* new ServiceUnavailableError({
          message: "Title generation produced the same title",
          service: "session-title",
        })
      }
      yield* session.setTitle({ sessionID: ctx.params.sessionID, title })
      yield* Effect.logInfo("regenerate title applied", {
        sessionID: ctx.params.sessionID,
        previousTitle: baseline.title,
        title,
      })
      return HttpApiSchema.NoContent.make()
    })

    const init = Effect.fn("SessionHttpApi.init")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof InitPayload.Type
    }) {
      yield* requireInteractiveSession(ctx.params.sessionID)
      // Project marks the worktree initialized by listening for the INIT
      // command's Executed event — a subscription registered inside lazy
      // instance state. Since F1 split bootstrap, requests can run before
      // warmup registers it, so materialize it here: this is the only dispatch
      // site of Command.Default.INIT, and after the first call this is a
      // cached no-op.
      yield* project.init()
      yield* promptSvc
        .command({
          sessionID: ctx.params.sessionID,
          messageID: ctx.payload.messageID,
          model: `${ctx.payload.providerID}/${ctx.payload.modelID}`,
          command: Command.Default.INIT,
          arguments: "",
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return true
    })

    // share/unshare errors aren't all client-induced — storage and network
    // failures from SessionShare are real possibilities. Map to a typed 500
    // (matches the legacy route behavior which routed any failure through
    // ErrorMiddleware → NamedError.Unknown 500) instead of blanket-mapping
    // every failure to a 400 BadRequest.
    const share = Effect.fn("SessionHttpApi.share")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      yield* shareSvc.share(ctx.params.sessionID).pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const unshare = Effect.fn("SessionHttpApi.unshare")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      yield* shareSvc
        .unshare(ctx.params.sessionID)
        .pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const summarize = Effect.fn("SessionHttpApi.summarize")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SummarizePayload.Type
    }) {
      const current = yield* requirePublicMutableSession(ctx.params.sessionID)
      const wasRunning = (yield* statusSvc.get(ctx.params.sessionID)).type !== "idle"
      yield* revertSvc.cleanup(current)
      const currentPrompt = yield* SessionError.mapStorageNotFound(
        findLatestWorkerPrompt(session, ctx.params.sessionID),
      )
      const defaultAgent = yield* agentSvc.defaultAgent()
      if (Option.isNone(currentPrompt) || currentPrompt.value.info.role !== "user") {
        return yield* new HttpApiError.BadRequest({})
      }
      const currentAgent = currentPrompt.value.info.agent || defaultAgent
      const selectedModel = canonicalT3CodeModelRef({
        providerID: ctx.payload.providerID,
        modelID: ctx.payload.modelID,
        ...(ctx.payload.accountID ? { accountID: ctx.payload.accountID } : {}),
      })

      yield* compactSvc.create({
        sessionID: ctx.params.sessionID,
        agent: currentAgent,
        sourceMessageID: currentPrompt.value.info.id,
        model: selectedModel,
        auto: ctx.payload.auto ?? false,
        continueAfter: wasRunning,
      })
      // A concurrent owner already drains pending inbox/compaction work. The
      // compaction row is durable, so a busy wake is benign coalescing rather
      // than an endpoint failure.
      yield* promptSvc.loop({ sessionID: ctx.params.sessionID }).pipe(
        Effect.catchTag("SessionBusyError", (error) =>
          Effect.logInfo("summarize wake coalesced with existing Session owner", {
            sessionID: ctx.params.sessionID,
            message: error.message,
          }),
        ),
      )
      return true
    })

    const mapPromptAdmissionError =
      (sessionID: SessionID) =>
      <A, E, R>(self: Effect.Effect<A, E, R>) =>
        self.pipe(
          Effect.tapError((error) =>
            Effect.logWarning("interactive prompt admission rejected", {
              sessionID,
              error: error instanceof Error ? error.message : String(error),
              kind: error instanceof SessionPrompt.HostOwnedSessionError ? error.kind : "admission",
            }),
          ),
          Effect.mapError(
            (error) =>
              new InvalidRequestError({
                kind: error instanceof SessionPrompt.HostOwnedSessionError ? error.kind : "admission",
                message:
                  error instanceof SessionPrompt.HostOwnedSessionError
                     ? "The worker's delegation changed, is invalid, or this prompt attempted a protected permission override. No follow-up was queued."
                    : error instanceof Error
                      ? error.message
                      : "Unable to admit this prompt.",
              }),
          ),
        )

    const prompt = Effect.fn("SessionHttpApi.prompt")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* requireInteractivePromptableSession(ctx.params.sessionID)
      const payload = ctx.payload.model
        ? { ...ctx.payload, model: canonicalT3CodeModelRef(ctx.payload.model) }
        : ctx.payload
      const message = yield* promptSvc
        .interactivePrompt({
          ...payload,
          sessionID: ctx.params.sessionID,
        })
        .pipe(mapPromptAdmissionError(ctx.params.sessionID))
      yield* unarchiveOnUserInput(ctx.params.sessionID)
      return HttpServerResponse.stream(Stream.make(JSON.stringify(message)).pipe(Stream.encodeText), {
        contentType: "application/json",
      })
    })

    const switchModel = Effect.fn("SessionHttpApi.switchModel")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ModelSwitchPayload.Type
    }) {
      // Native human supervision can switch an exact in-flight provider attempt
      // on a delegated worker, without rewriting the controller-owned default
      // agent/model/account or immutable delegation metadata. Child transcripts
      // and special-agent internals retain their separate conversational fence.
      yield* requireSession(ctx.params.sessionID)
      yield* promptSvc.assertInteractiveUserPromptable(ctx.params.sessionID).pipe(
        Effect.mapError(
          (error) =>
            new InvalidRequestError({
              kind: error.kind,
              message: `This ${error.kind} session does not allow interactive model switching.`,
            }),
        ),
      )
      const model = yield* providerSvc
        .getModel(ctx.payload.providerID, ctx.payload.modelID, ctx.payload.accountID)
        .pipe(
          Effect.mapError((error) =>
            new InvalidRequestError({
              kind: "model",
              field: "modelID",
              message: Provider.ModelNotFoundError.isInstance(error)
                ? `The selected model ${error.providerID}/${error.modelID} is no longer available.${
                    error.suggestions?.length ? ` Available alternatives: ${error.suggestions.join(", ")}.` : ""
                  }`
                : "The selected model or account could not be resolved. Refresh the model list and select an available model.",
            }),
          ),
        )
      const variant = ctx.payload.variant
      const published = Object.keys(model.variants ?? {})
      if (variant && variant !== "default" && published.length > 0 && !published.includes(variant)) {
        return yield* new InvalidRequestError({
          kind: "model",
          field: "variant",
          message: `The ${variant} reasoning variant is not supported by ${model.providerID}/${model.id}. Select a supported variant or Default.`,
        })
      }
      const accepted = yield* promptSvc.switchModel({
        sessionID: ctx.params.sessionID,
        assistantMessageID: ctx.payload.assistantMessageID,
        requestSentAt: ctx.payload.requestSentAt,
        model: {
          providerID: ctx.payload.providerID,
          modelID: ctx.payload.modelID,
          ...(ctx.payload.accountID ? { accountID: ctx.payload.accountID } : {}),
          ...(variant ? { variant } : {}),
        },
      })
      if (!accepted) return yield* new HttpApiError.Conflict({})
      return true
    })

    const promptAsync = Effect.fn("SessionHttpApi.promptAsync")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      // Async prompt acknowledges before its execution fiber settles. Reject any
      // non-user-promptable Session synchronously here so callers can never
      // receive a false 204-success for work the service boundary will refuse.
      yield* requireInteractivePromptableSession(ctx.params.sessionID)
      // `prompt_async` acknowledges with 204 before the fork settles, so
      // deterministic admission errors must be rejected BEFORE forking. An
      // invalid agent used to return success and only fail asynchronously,
      // which made automated callers believe the kickoff succeeded and could
      // feed a retry loop. Session creation has the same invariant above; keep
      // per-prompt overrides aligned with it.
      if (ctx.payload.agent && !(yield* agentSvc.get(ctx.payload.agent))) {
        return yield* new InvalidRequestError({
          kind: "agent",
          field: "agent",
          message: `Agent not found: ${ctx.payload.agent}`,
        })
      }
      const payload = ctx.payload.model
        ? { ...ctx.payload, model: canonicalT3CodeModelRef(ctx.payload.model) }
        : ctx.payload
      // Admission must be durable before the 204 acknowledgement. Execution is
      // a separate best-effort wake: if another process/instance already owns
      // this Session, the pending SessionInput row is the wake signal and that
      // owner's release-if-drained transaction will continue it. A busy wake is
      // therefore successful coalescing, not a user-visible Session error.
      yield* promptSvc
        .interactivePrompt({ ...payload, sessionID: ctx.params.sessionID, noReply: true })
        .pipe(mapPromptAdmissionError(ctx.params.sessionID))
      yield* unarchiveOnUserInput(ctx.params.sessionID)
      if (ctx.payload.noReply !== true) {
        yield* promptSvc.loop({ sessionID: ctx.params.sessionID }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const error = Cause.squash(cause)
              if (
                error instanceof Session.BusyError ||
                (typeof error === "object" && error !== null && "_tag" in error && error._tag === "SessionBusyError")
              ) {
                yield* Effect.logInfo("prompt_async wake coalesced with existing Session owner", {
                  sessionID: ctx.params.sessionID,
                })
                return
              }
              // SessionPrompt already published a concise Session.Error when
              // route resolution failed. Do not publish a second UnknownError
              // containing Cause.pretty's stack trace for that same failure.
              // Other wake failures retain the existing diagnostic path.
              if (error instanceof Provider.RouteResolutionError) {
                yield* Effect.logWarning("prompt_async provider route unavailable", {
                  sessionID: ctx.params.sessionID,
                  error: error.message,
                })
                return
              }
              yield* Effect.logError("prompt_async failed", {
                sessionID: ctx.params.sessionID,
                error: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : undefined,
                cause: Cause.pretty(cause),
              })
              yield* events.publish(Session.Event.Error, {
                sessionID: ctx.params.sessionID,
                error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
              })
            }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        )
      }
      return HttpApiSchema.NoContent.make()
    })

    const command = Effect.fn("SessionHttpApi.command")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof CommandPayload.Type
    }) {
      yield* requirePromptableSession(ctx.params.sessionID)
      const selected = ctx.payload.model ? canonicalT3CodeModelSlug(ctx.payload.model) : undefined
      const result = yield* promptSvc
        .command({
          ...ctx.payload,
          ...(selected
            ? {
                model: selected.slug,
                ...(selected.accountID ? { accountID: selected.accountID } : {}),
              }
            : {}),
          sessionID: ctx.params.sessionID,
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      yield* unarchiveOnUserInput(ctx.params.sessionID)
      return result
    })

    const shell = Effect.fn("SessionHttpApi.shell")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ShellPayload.Type
    }) {
      yield* requirePromptableSession(ctx.params.sessionID)
      const result = yield* promptSvc.shell({ ...ctx.payload, sessionID: ctx.params.sessionID }).pipe(
        Effect.catchTag("SessionPrompt.HostOwnedSessionError", () => Effect.fail(new HttpApiError.BadRequest({}))),
        Effect.catchTag("SessionBusyError", (error) =>
          Effect.fail(
            new SessionBusyError({
              sessionID: error.sessionID,
              message: `Session is busy: ${error.sessionID}`,
            }),
          ),
        ),
      )
      yield* unarchiveOnUserInput(ctx.params.sessionID)
      return result
    })

    const revert = Effect.fn("SessionHttpApi.revert")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof RevertPayload.Type
    }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(revertSvc.revert({ sessionID: ctx.params.sessionID, ...ctx.payload }))
    })

    const unrevert = Effect.fn("SessionHttpApi.unrevert")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(revertSvc.unrevert({ sessionID: ctx.params.sessionID }))
    })

    const authorizePublicMessageMutation = Effect.fn("SessionHttpApi.authorizePublicMessageMutation")(function* (
      input: {
        sessionID: SessionID
        messageID: MessageID
      },
      options?: { stabilizeLegacyParts?: boolean },
    ) {
      const current = yield* SessionError.mapStorageNotFound(
        MessageV2.get({ sessionID: input.sessionID, messageID: input.messageID }),
      )
      if (current.info.role !== "user") return current

      const resolved = SessionTurnProvenance.resolve(current)
      // Provider role=user is not mutation authority. Host-owned STATE,
      // compaction/continuation, scheduled-task, special-agent, and other
      // orchestration turns may be rendered through that wire role but cannot
      // be rewritten through the public message-part endpoint.
      if (!resolved || resolved.owner !== "user") return yield* new HttpApiError.BadRequest({})

      if (!current.info.provenance && options?.stabilizeLegacyParts) {
        // Public mutation is the first durable rewrite boundary for this old
        // row. Resolve legacy shape once *before* changing parts, then freeze an
        // equivalent canonical user provenance so deleting/editing the shape
        // cannot later change worker/Goal authority by inference.
        const source =
          SessionTurnProvenance.semanticKind(current) === "shell"
            ? SessionTurnProvenance.Source.Shell
            : SessionTurnProvenance.Source.Prompt
        yield* session.updateMessage({
          ...current.info,
          provenance: SessionTurnProvenance.user(source),
        })
      }
      return current
    })

    const deleteMessage = Effect.fn("SessionHttpApi.deleteMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      yield* SessionError.mapBusy(runState.assertNotBusy(ctx.params.sessionID))
      yield* authorizePublicMessageMutation(ctx.params)
      yield* session.removeMessage(ctx.params)
      return true
    })

    const deletePart = Effect.fn("SessionHttpApi.deletePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
    }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      yield* SessionError.mapBusy(runState.assertNotBusy(ctx.params.sessionID))
      yield* authorizePublicMessageMutation(ctx.params, { stabilizeLegacyParts: true })
      yield* session.removePart(ctx.params)
      return true
    })

    const updatePart = Effect.fn("SessionHttpApi.updatePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
      payload: typeof SessionV1.Part.Type
    }) {
      yield* requirePublicMutableSession(ctx.params.sessionID)
      yield* SessionError.mapBusy(runState.assertNotBusy(ctx.params.sessionID))
      const payload = ctx.payload as SessionV1.Part
      if (
        payload.id !== ctx.params.partID ||
        payload.messageID !== ctx.params.messageID ||
        payload.sessionID !== ctx.params.sessionID
      ) {
        return yield* new HttpApiError.BadRequest({})
      }
      yield* authorizePublicMessageMutation(ctx.params, { stabilizeLegacyParts: true })
      return yield* session.updatePart(payload)
    })

    return handlers
      .handle("list", list)
      .handle("diff", diff)
      .handle("remove", remove)
      .handle("update", update)
      .handleRaw("fork", forkRaw)
      .handle("pause", pause)
      .handle("resume", resume)
      .handle("wakeReviewedTask", wakeReviewedTask)
      .handle("regenerateTitle", regenerateTitle)
      .handle("init", init)
      .handle("share", share)
      .handle("unshare", unshare)
      .handle("summarize", summarize)
      .handle("prompt", prompt)
      .handle("switchModel", switchModel)
      .handle("promptAsync", promptAsync)
      .handle("command", command)
      .handle("shell", shell)
      .handle("revert", revert)
      .handle("unrevert", unrevert)
      .handle("deleteMessage", deleteMessage)
      .handle("deletePart", deletePart)
      .handle("updatePart", updatePart)
  }),
)
