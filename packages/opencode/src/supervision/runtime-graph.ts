/**
 * Authenticated, opt-in V1 Continuous Supervision host bridge.
 *
 * This is NOT a polling agent or a second worker execution owner. The real
 * SessionProcessor opens one physical-attempt scope before it pulls llm.stream.
 * A bounded in-memory relay then overlaps an independently routed, durable
 * SpecialAgentSession provider request with the original worker request.
 *
 * Only a host-held root lineage + exact execution generation can open this
 * bridge. No provider-facing tool or model verdict can create its own pair.
 */
import { Cause, Context, DateTime, Deferred, Effect, Exit, Layer, Scope } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { Supervision } from "@opencode-ai/schema/supervision"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { MessageID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { Provider } from "@/provider/provider"
import { LLM as SessionLLM } from "@/session/llm"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SpecialAgentSession } from "@opencode-ai/core/special-agent-session"
import * as Repository from "@opencode-ai/core/supervision/repository"
import type { CompletionConsent } from "@opencode-ai/core/supervision/completion-consent"
import * as Intervention from "@opencode-ai/core/supervision/intervention"
import { buildAuditorPrompt, type AuditorPrompt } from "@opencode-ai/core/supervision/auditor-prompt"
import { reviewCompletionCandidate, type CompletionResult, type HostCompletionCandidate } from "@opencode-ai/core/supervision/completion-review"
import { readCanonicalCompletionEvidenceFrom } from "@opencode-ai/core/supervision/completion-evidence"
import type { Observation } from "@opencode-ai/core/supervision/observation"
import type { ProviderRouteResolution } from "@opencode-ai/core/provider-route-resolution"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { LLMResponse, Message, type LLMEvent } from "@opencode-ai/llm"
import { observeWorkerAttempt, type WorkerAttemptIdentity } from "./processor-tap"
import { makePairRuntime, type PairRuntime } from "./runtime"
import { makeSupervisionAuditorRuntime, SupervisionAuditorRouteError } from "./auditor-runtime"
import { readCanonicalWorkerText, formatCanonicalRecovery, createLiveWorkerTextRecovery } from "./evidence-recovery"
import type { PhysicalAttemptStop } from "./attempt-interrupt"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { Goal } from "@opencode-ai/core/goal"

export interface WorkerSupervisionContext {
  /** Canonical human/worker causal root, never a fabricated audit identity. */
  readonly workerRootMessageID: SessionMessage.ID
  /** Exact objective from the host's authorized worker root. No silent truncation. */
  readonly objective: string
  readonly route?: ProviderRouteResolution.RouteAttribution
  /** Trusted SessionInput host+steer admission supplied by SessionPrompt. */
  readonly admit: (decision: Supervision.Decision) => Effect.Effect<{ readonly sessionID: string }, unknown>
}

type Window = {
  readonly through: number
  readonly events: readonly Observation[]
  readonly gap?: { readonly from: number; readonly to: number }
}

/** Private, immutable pre-provider-pull authorization witness; not a verdict. */
export interface CompletionAttemptAuthority {
  readonly scope: Supervision.Scope
  readonly pair: Supervision.PairKey
  readonly consent: CompletionConsent
  readonly attempt: WorkerAttemptIdentity
  readonly execution: Repository.InterruptExecutionFence
}

/** Host-only successful physical attempt with its frozen terminal frontier.
 * The closure retains the exact pre-resolved auditor route, not an ambient
 * fallback or a model-callable capability. */
export interface SettledCompletionAttempt extends CompletionAttemptAuthority {
  readonly sequence: number
  readonly finalize: (input: {
    readonly parentMessageID: MessageID
    readonly workerRootMessageID: SessionMessage.ID
  }) => Effect.Effect<CompletionResult>
}

export interface Attachment {
  readonly close: () => Effect.Effect<void>
  readonly status: () => ReturnType<PairRuntime["status"]>
  readonly captureCompletion?: () => SettledCompletionAttempt | undefined
}

/** Ephemeral, current-attempt evidence; never reconstruct it from durable binding. */
export interface LiveProjection {
  readonly pair: Supervision.PairKey
  readonly attemptID: string
  readonly auditorSessionID: SessionID
  readonly attached: true
  readonly phase: "observing" | "reviewing" | "degraded"
  /** Last actual reviewer-unavailable reason for this live physical attempt. */
  readonly blocked: string | null
  readonly coverage: Supervision.Coverage
}

export interface Interface {
  /** Durable auditor transcript provisioning only; never dispatches a model.
   * Explicit enable can call this before the first worker attempt, allowing
   * normal SessionGroup special-agent discovery even when routing later fails. */
  readonly provisionAuditor: (pair: Supervision.Pair) => Effect.Effect<Supervision.Pair, unknown>
  /** Read-only O(1) live projection, no instance/session/model bootstrap. */
  readonly liveStatus: (workerSessionID: string) => LiveProjection | undefined
  /** Pending terminal review is distinct from the closed streaming attachment. */
  readonly liveCompletion: (workerSessionID: string) => {
    readonly pair: Supervision.PairKey
    readonly pairRevision: number
    readonly rootMessageID: SessionMessage.ID
    readonly decisionID: Supervision.DecisionID
    readonly assistantMessageID: string
  } | undefined
  /** Last scoped preflight failure; no live attachment or model call is implied. */
  readonly activationFailure: (workerSessionID: string) => {
    readonly pair: Supervision.PairKey
    readonly reason: "auditor_route_unavailable" | "cross_route_consent_required" | "focused_goal_active" | "goal_focus_unavailable"
  } | undefined
  /** Revoke the exact currently attached epoch; does not stop a worker. */
  readonly stopPair: (pair: Supervision.PairKey) => Effect.Effect<void>
  /** Signal only a retired terminal reviewer after durable withdrawal. */
  readonly cancelCompletionReview: (input: { readonly pair: Supervision.PairKey;
    readonly rootMessageID: SessionMessage.ID; readonly throughRevision: number }) => Effect.Effect<void>
  readonly startAttempt: (input: {
    readonly attempt: WorkerAttemptIdentity
    readonly source: WorkerSupervisionContext
    /** Private physical-owner stop request; cannot be used until T09 host verdict authorization is implemented. */
    readonly requestInterrupt?: PhysicalAttemptStop["request"]
  }) => Effect.Effect<Attachment | undefined, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SupervisionRuntimeGraph") {}

const sameKey = (left: Supervision.PairKey, right: Supervision.PairKey) =>
  left.workerSessionID === right.workerSessionID &&
  left.supervisionID === right.supervisionID &&
  left.epoch === right.epoch

const usageTokens = (response: LLMResponse) => {
  const reported = LLMResponse.usage(response)
  const cacheRead = Math.max(0, reported?.cacheReadInputTokens ?? 0)
  const cacheWrite = Math.max(0, reported?.cacheWriteInputTokens ?? 0)
  const reasoning = Math.max(0, reported?.reasoningTokens ?? 0)
  return {
    input: Math.max(0, (reported?.inputTokens ?? 0) - cacheRead - cacheWrite),
    output: Math.max(0, (reported?.outputTokens ?? 0) - reasoning),
    reasoning,
    cache: { read: cacheRead, write: cacheWrite },
  }
}

const layer = Layer.effect(Service, Effect.gen(function* () {
  const sessions = yield* Session.Service
  const owners = yield* SessionExecutionOwner.Service
  const repository = yield* Repository.Service
  const interventions = yield* Intervention.Service
  const special = yield* SpecialAgentSession.Service
  const provider = yield* Provider.Service
  const llm = yield* SessionLLM.Service
  const database = yield* Database.Service
  const goals = yield* Goal.Service
  const events = yield* EventV2.Service

  type Active = {
    readonly pair: Supervision.PairKey
    readonly attemptID: string
    readonly auditorSessionID: SessionID
    readonly holder: PairRuntime
    readonly health: { reason?: string }
    readonly close: () => Effect.Effect<void>
  }
  const active = new Map<string, Active>()
  const terminalReviews = new Map<string, NonNullable<ReturnType<Interface["liveCompletion"]>> & {
    readonly cancel: Deferred.Deferred<void>
  }>()
  const liveCompletion: Interface["liveCompletion"] = (workerSessionID) => terminalReviews.get(workerSessionID)
  type FailureReason = "auditor_route_unavailable" | "cross_route_consent_required" | "focused_goal_active" | "goal_focus_unavailable"
  const failures = new Map<string, { pair: Supervision.PairKey; reason: FailureReason }>()
  const activationFailure: Interface["activationFailure"] = (workerSessionID) => failures.get(workerSessionID)
  const provisionAuditor: Interface["provisionAuditor"] = (pair) => Effect.gen(function* () {
    if (!pair.enabled || pair.policy.tier !== "guidance") return pair
    const childID = yield* special.provision({
      ownerKind: SpecialAgentSession.OWNER_SESSION,
      ownerID: pair.scope.workerSessionID,
      parentSessionID: pair.scope.workerSessionID,
      title: "Continuous supervisor",
      agent: "supervision_auditor",
      model: ModelV2.Ref.make({
        id: ModelV2.ID.make(pair.policy.model.id),
        providerID: ProviderV2.ID.make(pair.policy.model.providerID),
        ...(pair.policy.model.accountID ? { accountID: pair.policy.model.accountID } : {}),
      }),
    })
    if (childID === pair.scope.workerSessionID) return yield* Effect.die("Auditor child identity equals worker")
    return yield* repository.bindAuditor({
      scope: pair.scope, key: pair.key, expectedRevision: pair.revision,
      auditorSessionID: childID,
    })
  })
  const liveStatus: Interface["liveStatus"] = (workerSessionID) => {
    const current = active.get(workerSessionID)
    if (!current) return undefined
    const state = current.holder.status()
    if (state.closed) return undefined
    const observed = current.holder.relay().coverage(current.pair)
    const coverage: Supervision.Coverage = {
      producedThrough: observed.producedThrough,
      relayedThrough: observed.relayedThrough,
      observedThrough: observed.observedThrough,
      reviewedThrough: observed.reviewedThrough,
      ...(observed.gap ? { gap: observed.gap } : {}),
      availableReasoning: observed.availableReasoning,
      bytes: observed.bytes,
    }
    return {
      pair: current.pair,
      attemptID: current.attemptID,
      auditorSessionID: current.auditorSessionID,
      attached: true,
      phase: state.reviewing ? "reviewing" : current.health.reason ? "degraded" : "observing",
      blocked: current.health.reason ?? null,
      coverage,
    }
  }
  const stopPair: Interface["stopPair"] = (pair) => Effect.gen(function* () {
    const terminal = terminalReviews.get(pair.workerSessionID)
    if (terminal && sameKey(terminal.pair, pair)) yield* Deferred.succeed(terminal.cancel, undefined)
    const failure = failures.get(pair.workerSessionID)
    if (failure && sameKey(failure.pair, pair)) failures.delete(pair.workerSessionID)
    const current = active.get(pair.workerSessionID)
    if (current && sameKey(current.pair, pair)) yield* current.close()
  })
  const cancelCompletionReview: Interface["cancelCompletionReview"] = (input) => Effect.gen(function* () {
    const terminal = terminalReviews.get(input.pair.workerSessionID)
    if (terminal && sameKey(terminal.pair, input.pair) &&
      terminal.rootMessageID === input.rootMessageID && terminal.pairRevision <= input.throughRevision)
      yield* Deferred.succeed(terminal.cancel, undefined)
  })

  // No pairing with an active focused Goal. Goal Mode owns its own independent
  // terminal auditor and autonomous continuation. Missing Goal DB facts cannot
  // safely be treated as "no Goal" by this optional reviewer.
  const focusedGoal = (sessionID: SessionID) =>
    goals.focusedLifecycle(sessionID).pipe(
      Effect.map((focused) => focused?.status === "active" || focused?.status === "verifying"
        ? { kind: "active" as const, goalID: focused.goalID }
        : { kind: "clear" as const }),
      Effect.catchCause(() => Effect.succeed({ kind: "unavailable" as const })),
    )

  const suspendForGoal = (sessionID: string, expectedGoalID?: Goal.ID) => Effect.gen(function* () {
    const terminal = terminalReviews.get(sessionID)
    if (terminal) {
      const focused = yield* goals.focusedLifecycle(SessionID.make(sessionID)).pipe(
        Effect.map(value => value ? "focused" as const : "clear" as const),
        Effect.catchCause(() => Effect.succeed("unavailable" as const)),
      )
      if (focused !== "clear" && terminalReviews.get(sessionID) === terminal)
        yield* Deferred.succeed(terminal.cancel, undefined)
    }
    const attached = active.get(sessionID)
    if (!attached) return
    const focused = yield* focusedGoal(SessionID.make(sessionID))
    if (focused.kind === "clear" ||
      (focused.kind === "active" && expectedGoalID && focused.goalID !== expectedGoalID) ||
      active.get(sessionID) !== attached) return
    // Set the visible reason BEFORE detaching. Closing the auditor never
    // aborts the worker or changes the durable Goal/CSM policy epoch.
    failures.set(sessionID, {
      pair: attached.pair,
      reason: focused.kind === "active" ? "focused_goal_active" : "goal_focus_unavailable",
    })
    yield* attached.close()
  })

  // Focus and later start are distinct Goal operations. Watch both, without
  // touching Goal's own scheduler, auditor or persisted lifecycle. Process
  // scope owns subscriptions; no per-Session polling loop is introduced.
  const unsubscribeGoalFocus = yield* events.listenType(Goal.Event.Focused, (event) =>
    suspendForGoal(event.data.sessionID, event.data.goalID))
  const unsubscribeGoalUpdates = yield* events.listenType(Goal.Event.Updated, (event) =>
    Effect.gen(function* () {
      if (!active.size || (event.data.info.status !== "active" && event.data.info.status !== "verifying")) return
      const focused = yield* goals.focuses(event.data.goalID).pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      if (!focused) {
        // Source history could not be read; fail closed for optional auditing.
        for (const sessionID of [...active.keys()]) yield* suspendForGoal(sessionID)
        return
      }
      for (const item of focused) {
        if (active.has(item.sessionID)) yield* suspendForGoal(item.sessionID, event.data.goalID)
      }
    }))
  const unsubscribeGoalUnfocused = yield* events.listenType(Goal.Event.Unfocused, (event) =>
    Effect.gen(function* () {
      const prior = failures.get(event.data.sessionID)
      if (!prior || prior.reason !== "focused_goal_active") return
      const current = yield* focusedGoal(event.data.sessionID)
      // Unfocus clears the transient diagnostic only after proving no other
      // Goal replaced it. Never auto-restart a reviewer inside a held attempt.
      if (current.kind === "clear" && failures.get(event.data.sessionID) === prior) {
        failures.delete(event.data.sessionID)
      }
    }))
  yield* Effect.addFinalizer(() => Effect.all([
    unsubscribeGoalFocus, unsubscribeGoalUpdates, unsubscribeGoalUnfocused,
  ], { discard: true }))

  const startAttempt: Interface["startAttempt"] = (input) => Effect.gen(function* () {
    const { attempt, source } = input
    if (attempt.summary || !source.objective.trim() || !source.workerRootMessageID) return
    // Establish user-visible ownership from authoritative Host Session metadata.
    // An auditor child cannot be its own worker and no ambient lookup/route is
    // allowed to authorize a new pair.
    const session = yield* sessions.get(SessionID.make(attempt.sessionID))
    if (session.parentID !== undefined || session.pausedAt !== undefined || session.time.archived !== undefined) return
    const scope: Supervision.Scope = {
      workerSessionID: SessionID.make(attempt.sessionID),
      projectID: ProjectID.make(session.projectID),
      workspaceID: session.workspaceID ? WorkspaceID.make(session.workspaceID) : null,
      directory: session.directory,
    }
    const pair = yield* repository.current(scope)
    if (!pair?.enabled || pair.policy.tier !== "guidance") return
    const goalAtStart = yield* focusedGoal(scope.workerSessionID)
    if (goalAtStart.kind !== "clear") {
      const previous = active.get(attempt.sessionID)
      if (previous) yield* previous.close()
      failures.set(attempt.sessionID, {
        pair: pair.key,
        reason: goalAtStart.kind === "active" ? "focused_goal_active" : "goal_focus_unavailable",
      })
      return
    }
    const previous = active.get(attempt.sessionID)
    if (previous && previous.attemptID !== attempt.attemptID) yield* previous.close()
    const liveOwner = yield* owners.snapshot(SessionID.make(attempt.sessionID))
    if (!liveOwner.ownerID || !Number.isSafeInteger(liveOwner.generation) || liveOwner.generation < 1) return
    // Reconcile pairings enabled by an older installer that never provisioned
    // their auditor. This is a metadata-only operation, so it must happen
    // before reviewer-route resolution: a declined cross-route request must
    // not leave an enabled Session without an inspectable special-agent child.
    const bound = yield* provisionAuditor(pair)
    if (!bound.enabled || !sameKey(bound.key, pair.key)) return
    const childID = bound.auditorSessionID
    if (!childID) return yield* Effect.die("Provisioned auditor Session identity missing")

    const routeRuntime = makeSupervisionAuditorRuntime(
      provider,
      source.route ? { sessionID: scope.workerSessionID, route: source.route } : undefined,
    )
    // Cross-route sharing must be explicit at pair admission. No fallback to
    // another ambient account if the configured route cannot be resolved.
    const resolution = yield* routeRuntime.resolveModel({
      model: ModelV2.Ref.make({
        providerID: ProviderV2.ID.make(pair.policy.model.providerID),
        id: ModelV2.ID.make(pair.policy.model.id),
        ...(pair.policy.model.accountID ? { accountID: pair.policy.model.accountID } : {}),
      }),
      crossRouteConsented: pair.policy.allowCrossRoute,
    }).pipe(Effect.catch((error) => Effect.sync(() => {
      // Unavailable reviewer routing is not an eternally "starting" pair.
      // Preserve the durable consent/epoch, report a sanitized reason,
      // and let the original worker continue unchanged.
      const reason = error instanceof SupervisionAuditorRouteError &&
         error.message.startsWith("Cross-route supervision review requires")
          ? "cross_route_consent_required" as const
          : "auditor_route_unavailable" as const
      failures.set(attempt.sessionID, { pair: pair.key, reason })
      return undefined
    })))
    if (!resolution) return
    const modelRef = ModelV2.Ref.make({
      providerID: resolution.model.providerID,
      id: resolution.model.id,
      ...(resolution.route?.routeKind === "account" ? { accountID: resolution.route.accountID } : {}),
    })
    const frontier = {
      ...pair.key,
      objectiveRevision: bound.objectiveRevision,
      workerRootMessageID: source.workerRootMessageID,
      executionGeneration: liveOwner.generation,
      attemptID: attempt.attemptID,
    }
    const holderScope = yield* Scope.make()
    const health: { reason?: string } = {}
    const liveText = createLiveWorkerTextRecovery({
      workerSessionID: scope.workerSessionID, attemptID: attempt.attemptID,
    })
    let holder: PairRuntime | undefined
    const snapshot = (after: number): Window | undefined => {
      const first = holder?.relay().snapshot(pair.key, after, { maxBytes: 16 * 1024, maxEvents: 128 })
      if (!first?.events.length || first.throughSequence <= after) return undefined
      // The auditor's entire input is capped at 16 KiB, including objective,
      // system, and an honest partial-gap summary. A loss-recovery window must
      // reserve real room for that summary rather than silently dropping it.
      // Healthy windows retain their normal richer 128-event budget.
      const result = first.gap
        ? holder?.relay().snapshot(pair.key, after, { maxBytes: 8 * 1024, maxEvents: 64 })
        : first
      if (!result?.events.length || result.throughSequence <= after) return undefined
      return { through: result.throughSequence, events: result.events, ...(result.gap ? { gap: result.gap } : {}) }
    }
    // Live and final reviews use the same resolved route and independent child.
    const dispatchReview = (compiled: AuditorPrompt, ref: string) => Effect.gen(function* () {
      const publisher = special.publisher({ sessionID: childID, agent: "supervision_auditor", model: modelRef })
      publisher.setRequestSentAt(yield* DateTime.now)
      const startedAt = Date.now()
      yield* special.publishPrompt({
        sessionID: childID, agent: "supervision_auditor",
        text: compiled.user, ref,
      })
      let accepted: LLMResponse | undefined
      const decision = yield* special.guardProviderTurn({
        publisher, label: "Continuous supervisor",
        effect: routeRuntime.generate({
          sessionID: SessionID.make(childID),
          model: resolution,
          system: compiled.system,
          prompt: compiled.user,
          messages: [Message.user(compiled.user)],
          context: compiled.context,
          publish: (event) => publisher.publish(event as LLMEvent),
          onAcceptedResponse: (response) => Effect.sync(() => { accepted = response }),
          llm,
        }),
      })
      if (!accepted) return yield* Effect.die("Validated supervision decision has no provider response")
      const response: LLMResponse = accepted
      const tokens = usageTokens(response)
      const acceptedCall = response.toolCalls.find((call) => call.name === "supervision_decision")
      yield* special.settleTurn({
        sessionID: childID,
        publisher,
        response,
        tokens,
        toolResults: acceptedCall && acceptedCall.providerExecuted !== true ? [{
          id: acceptedCall.id, name: acceptedCall.name,
          result: { type: "text" as const, value: "Continuous supervisor verdict accepted by host." },
        }] : [],
      })
      yield* special.recordMaintenance({
        agent: "supervision_auditor",
        providerID: modelRef.providerID,
        modelID: modelRef.id,
        ...(resolution.route ? { route: resolution.route } : {}),
        sessionID: childID,
        costEstimated: LLMResponse.usage(response) === undefined,
        tokens: {
          input: tokens.input,
          cacheRead: tokens.cache.read,
          cacheWrite: tokens.cache.write,
          output: tokens.output,
          reasoning: tokens.reasoning,
        },
        totalTokens: LLMResponse.usage(response)?.totalTokens ??
          tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning,
        startedAt, completedAt: Date.now(),
      })
      return { decision, report: acceptedCall?.input }
    })
    const review = (window: Window) => Effect.gen(function* () {
      // Goal's independent auditor must never be joined by this experimental
      // reviewer, including on a mid-stream focus or Goal start.
      const goalBefore = yield* focusedGoal(scope.workerSessionID)
      if (goalBefore.kind !== "clear") {
        return { kind: "unavailable", retryable: false,
          reason: goalBefore.kind === "active" ? "focused_goal_active" : "goal_focus_unavailable" } as const
      }
      // Recheck both the durable policy epoch AND the current physical
      // generation. The review can outlive the partial output that inspired it.
      const current = yield* repository.current(scope)
      const owner = yield* owners.snapshot(SessionID.make(attempt.sessionID))
      if (!current?.enabled || !sameKey(current.key, pair.key) ||
        current.objectiveRevision !== frontier.objectiveRevision ||
        owner.ownerID !== liveOwner.ownerID || owner.generation !== liveOwner.generation) {
        return { kind: "unavailable", retryable: false, reason: "stale_worker_or_policy" } as const
      }
      const last = window.events.at(-1)
      if (!last) return { kind: "unavailable", retryable: false, reason: "empty_observation_window" } as const
      const observations = window.events.map((event) => ({
        ref: "csm_ev_" + event.frontier.sequence,
        sequence: event.frontier.sequence,
        kind: event.kind,
        text: event.text ?? event.reasoning ?? event.detail ?? event.kind,
      }))
      // T08: a dropped stream event is never reconstructed from old history.
      // A bounded, exact-message canonical V1 TEXT-ONLY suffix may help the
      // independent reviewer orient, but keeps completeEvidence=false and
      // does not become an invented model-citable csm_ev_* evidence ref.
      const activeText = liveText.snapshot({
        workerSessionID: scope.workerSessionID, attemptID: attempt.attemptID,
      })
      const evidence = !window.gap || activeText.status === "available"
        ? activeText
        : yield* readCanonicalWorkerText({
            workerSessionID: scope.workerSessionID,
            assistantMessageID: MessageID.make(attempt.assistantMessageID),
          }).pipe(
            Effect.provideService(Database.Service, database),
            Effect.catchCause(() => Effect.succeed({
              status: "unavailable" as const, reason: "history_read_failed" as const,
            })),
          )
      const recoverySummary = window.gap ? formatCanonicalRecovery(window.gap, evidence) : undefined
      const compile = (withRecovery: boolean) => buildAuditorPrompt({
        anchor: { ...last.frontier, sequence: window.through },
        objective: source.objective,
        constraints: [],
        observations,
        allowed: ["observe", "steer"],
        actions: [],
        completeEvidence: !window.gap,
        ...(withRecovery && recoverySummary ? { priorSummary: recoverySummary } : {}),
        maxBytes: 16 * 1024,
      })
      const first = compile(true)
      // Budget pressure may omit recovery context; never silently drop the
      // real stream window or authorize a decision from a fabricated prefix.
      const compiled = !first.ok && first.reason === "prompt_budget_exceeded" && recoverySummary
        ? compile(false)
        : first
      if (!compiled.ok) {
        return { kind: "unavailable", retryable: false, reason: "prompt_" + compiled.reason } as const
      }

      const { decision } = yield* dispatchReview(compiled.value,
        "csm:" + pair.key.supervisionID + ":" + pair.key.epoch + ":" + window.through)

      // A validated model report is not authority. Recheck freshness again
      // before any trusted host input is admitted. The Core receipt CAS is the
      // final idempotent authority; it cannot be fabricated by the model.
      const recheck = yield* repository.current(scope)
      const latestOwner = yield* owners.snapshot(SessionID.make(attempt.sessionID))
      const goalAtDecision = yield* focusedGoal(scope.workerSessionID)
      if (goalAtDecision.kind !== "clear") {
        return { kind: "unavailable", retryable: false,
          reason: goalAtDecision.kind === "active" ? "focused_goal_active" : "goal_focus_unavailable" } as const
      }
      if (!recheck?.enabled || !sameKey(recheck.key, pair.key) ||
        recheck.objectiveRevision !== frontier.objectiveRevision ||
        latestOwner.generation !== liveOwner.generation ||
        latestOwner.ownerID !== liveOwner.ownerID) {
        return { kind: "unavailable", retryable: false, reason: "review_superseded" } as const
      }
      if (decision.kind === "observe") {
        yield* repository.recordDecision(scope, decision)
        health.reason = undefined
        return { kind: "reviewed", noop: true } as const
      }
      if (decision.kind === "steer" && decision.guidance) {
        yield* interventions.apply({
          scope, decision,
          admit: () => source.admit(decision),
        })
        health.reason = undefined
        return { kind: "reviewed", noop: false } as const
      }
      return { kind: "unavailable", retryable: false, reason: "unsupported_verdict" } as const
    }).pipe(
      Effect.catch((error) => {
        // Emit a stable diagnostic category, never the raw provider/worker
        // message or potentially credential-bearing error text.
        const reason = error instanceof SupervisionAuditorRouteError
          ? error.message.startsWith("Invalid supervision verdict:")
            ? "auditor_invalid_verdict"
            : error.message.startsWith("Supervision review protocol violation:")
              ? "auditor_protocol_violation"
              : "auditor_provider_unavailable"
          : "review_failed"
        return Effect.logWarning("continuous supervisor review failed", {
          sessionID: attempt.sessionID, supervisionID: pair.key.supervisionID, reason,
        }).pipe(Effect.as({ kind: "unavailable", retryable: false, reason } as const))
      }),
      Effect.catchDefect(() => Effect.logWarning("continuous supervisor review defect", {
        sessionID: attempt.sessionID, supervisionID: pair.key.supervisionID,
      }).pipe(Effect.as({ kind: "unavailable", retryable: false, reason: "review_defect" } as const))),
    )

    holder = yield* makePairRuntime<Window>({
      pair: pair.key,
      snapshot,
      review,
      // Review failure is an observable degraded state, not a silent log.
      // Only this live attempt owns the health pointer. Success clears it
      // after durable settlement; missing/failed evidence never advances review.
      onUnavailable: (reason) => Effect.sync(() => { health.reason = reason }).pipe(
        Effect.andThen(Effect.logWarning("continuous supervisor review unavailable", {
          sessionID: attempt.sessionID, supervisionID: pair.key.supervisionID, reason,
        })),
      ),
    }).pipe(
      Effect.provideService(Scope.Scope, holderScope),
      Effect.onError(() => Scope.close(holderScope, Exit.void)),
    )
    const relay = holder.relay()
    const attached = relay.attach({
      frontier,
      originSessionID: scope.workerSessionID,
      auditorSessionID: SessionID.make(childID),
    })
    if (!attached.ok) {
      yield* Scope.close(holderScope, Exit.void)
      return
    }
    const stopObservation = observeWorkerAttempt(attempt.sessionID, (signal) => {
      if (signal.kind !== "event" || signal.attempt.attemptID !== attempt.attemptID) return
      liveText.offer(signal)
      relay.offer(attached.handle, { ...signal.event, capturedAt: Date.now() })
    })
    let closed = false
    let closeSettled = false
    const close = () => Effect.gen(function* () {
      if (closed) return
      closed = true
      stopObservation()
      liveText.close()
      relay.detach(attached.handle)
      if (active.get(attempt.sessionID)?.attemptID === attempt.attemptID) active.delete(attempt.sessionID)
      yield* Scope.close(holderScope, Exit.void)
      closeSettled = true
    })
    failures.delete(attempt.sessionID)
    active.set(attempt.sessionID, {
      pair: pair.key,
      attemptID: attempt.attemptID,
      auditorSessionID: SessionID.make(childID),
      holder,
      health,
      close,
    })
    // Pair activation may race with a user who focuses a Goal between the
    // preflight and subscription. This second check occurs before the worker
    // provider stream is first pulled; no overlapping auditor is permitted.
    const goalAfterAttach = yield* focusedGoal(scope.workerSessionID)
    if (goalAfterAttach.kind !== "clear") {
      failures.set(attempt.sessionID, {
        pair: pair.key,
        reason: goalAfterAttach.kind === "active" ? "focused_goal_active" : "goal_focus_unavailable",
      })
      yield* close()
      return
    }
    // Capture the durable grant BEFORE the first provider pull. An absent
    // grant, storage failure, or a newer grant than the bound pair snapshot
    // cannot be repaired retrospectively when the worker finishes.
    const consent = yield* repository.currentCompletionConsent(scope, source.workerRootMessageID).pipe(
      Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause) : Effect.succeed(undefined)),
      Effect.onInterrupt(close),
    )
    const completionAuthority: CompletionAttemptAuthority | undefined =
      consent && consent.epoch === bound.key.epoch &&
      consent.objectiveRevision === bound.objectiveRevision &&
      consent.grantRevision <= bound.revision &&
      liveOwner.interruptGeneration === undefined && liveOwner.recoveryOwnerID === undefined
        ? Object.freeze({
            scope: Object.freeze({ ...scope }),
            pair: Object.freeze({ ...bound.key }),
            consent: Object.freeze({ ...consent, acceptanceCriteria: Object.freeze([...consent.acceptanceCriteria]) }),
            attempt: Object.freeze({ ...attempt }),
            execution: Object.freeze({ ownerID: liveOwner.ownerID, generation: liveOwner.generation }),
          })
        : undefined
    const captureCompletion = (): SettledCompletionAttempt | undefined => {
      if (!completionAuthority || closed) return
      const authority = completionAuthority
      const sequence = relay.coverage(pair.key).producedThrough
      if (!Number.isSafeInteger(sequence) || sequence < 1) return
      const finalize: SettledCompletionAttempt["finalize"] = (input) => Effect.gen(function* () {
        if (!closeSettled || input.workerRootMessageID !== authority.consent.rootMessageID)
          return { kind: "blocked", reason: "completion_attempt_not_settled" } as const
        const address = {
          workerSessionID: scope.workerSessionID,
          assistantMessageID: MessageID.make(attempt.assistantMessageID),
          parentMessageID: input.parentMessageID,
          requestSentAt: attempt.requestSentAt,
        }
        const snapshot = () => database.readDb.transaction(tx => Effect.gen(function* () {
          const conflict = yield* Repository.completionConflictFrom(tx, scope)
          if (conflict) return { ok: false as const, reason: conflict }
          const evidence = yield* readCanonicalCompletionEvidenceFrom(tx, address)
          if (evidence.status !== "available") return { ok: false as const, reason: evidence.reason }
          return { ok: true as const, evidence }
        }))
        const readHost = () => Effect.gen(function* () {
          const current = yield* repository.current(scope)
          if (!current?.enabled || !sameKey(current.key, authority.pair) ||
            current.auditorSessionID !== childID)
            return yield* Effect.fail(new Error("completion_pair_changed"))
          const latest = yield* snapshot()
          if (!latest.ok) return yield* Effect.fail(new Error(latest.reason))
          const c: HostCompletionCandidate = {
            explicitReviewOptIn: true, objective: authority.consent.objective,
            acceptanceCriteria: authority.consent.acceptanceCriteria,
            userState: "running", goalFocus: "clear", goalAuditReserved: false,
            epochAtAttemptStart: authority.pair.epoch,
            objectiveRevisionAtAttemptStart: authority.consent.objectiveRevision,
            consentRevisionAtAttemptStart: authority.consent.grantRevision,
            workerRootMessageID: authority.consent.rootMessageID,
            assistantMessageID: attempt.assistantMessageID, attemptID: attempt.attemptID,
            execution: authority.execution, sequence,
            expectedLatestHumanSeq: authority.consent.humanAdmittedSeq,
            finishReason: "stop", processorResult: "continue", hasError: false,
            hasPendingHostToolCalls: false, finalContentDigest: latest.evidence.digest,
            evidenceRefs: [latest.evidence.ref], completeEvidence: true,
          }
          return c
        })
        const initial = yield* snapshot()
        if (!initial.ok) return { kind: "blocked", reason: initial.reason } as const
        return yield* reviewCompletionCandidate({
          scope, repository, executionOwner: owners, readHost, canonicalAddress: address,
          review: (offer) => Effect.gen(function* () {
            // Never substitute a changed answer, route, pair, or consent at
            // the final dispatch boundary, even after claiming the candidate.
            const current = yield* repository.current(scope)
            const consent = yield* repository.currentCompletionConsent(scope, authority.consent.rootMessageID)
            const owner = yield* owners.snapshot(scope.workerSessionID)
            const latest = yield* snapshot()
            if (!latest.ok || latest.evidence.digest !== offer.finalContentDigest ||
              !current?.enabled || !sameKey(current.key, authority.pair) || current.auditorSessionID !== childID ||
              current.objectiveRevision !== authority.consent.objectiveRevision ||
              consent?.grantRevision !== authority.consent.grantRevision ||
              owner.ownerID !== authority.execution.ownerID || owner.generation !== authority.execution.generation ||
              owner.interruptGeneration !== undefined || owner.recoveryOwnerID !== undefined)
              return yield* Effect.fail(new Error("completion_dispatch_superseded"))
            const compiled = buildAuditorPrompt({
              anchor: offer.frontier, objective: offer.objective,
              constraints: [...offer.acceptanceCriteria,
                "Review only the complete visible final response. It is not independent proof of task success or tool effects. Do not infer success or failure from hidden or missing evidence."],
              observations: [{ ref: latest.evidence.ref, sequence,
                kind: "final_visible_response", text: latest.evidence.text }],
              allowed: ["observe", "object_completion"], actions: [], completeEvidence: true,
              maxBytes: 16 * 1024,
            })
            if (!compiled.ok) return yield* Effect.fail(new Error("completion_prompt_" + compiled.reason))
             const cancel = yield* Deferred.make<void>()
              const pending = {
                pair: authority.pair, pairRevision: current.revision,
                rootMessageID: authority.consent.rootMessageID,
               decisionID: Supervision.DecisionID.make("csd_" + offer.candidateID.slice("csm_completion_".length)),
               assistantMessageID: offer.assistantMessageID, cancel,
             }
             const result = yield* Effect.acquireUseRelease(
               Effect.gen(function* () {
                 if (terminalReviews.has(scope.workerSessionID))
                   return yield* Effect.fail(new Error("completion_review_already_live"))
                 terminalReviews.set(scope.workerSessionID, pending)
                 return pending
               }),
               () => Effect.gen(function* () {
                 // Registration precedes the final durable read so an
                 // intervening disable cannot miss both cancellation lanes.
                 const fresh = yield* repository.current(scope)
                 const freshConsent = yield* repository.currentCompletionConsent(scope, authority.consent.rootMessageID)
                 const freshOwner = yield* owners.snapshot(scope.workerSessionID)
                 const freshEvidence = yield* snapshot()
                 if (!fresh?.enabled || !sameKey(fresh.key, pending.pair) ||
                   fresh.revision !== pending.pairRevision || fresh.auditorSessionID !== childID ||
                   freshConsent?.grantRevision !== authority.consent.grantRevision ||
                   freshOwner.ownerID !== authority.execution.ownerID || freshOwner.generation !== authority.execution.generation ||
                   freshOwner.interruptGeneration !== undefined || freshOwner.recoveryOwnerID !== undefined ||
                   !freshEvidence.ok || freshEvidence.evidence.digest !== offer.finalContentDigest)
                   return yield* Effect.fail(new Error("completion_dispatch_superseded"))
                 return yield* dispatchReview(compiled.value, "csm:completion:" + offer.candidateID)
               }).pipe(Effect.raceFirst(Deferred.await(cancel).pipe(Effect.andThen(Effect.fail(new Error("completion_review_cancelled")))))),
               () => Effect.sync(() => {
                 if (terminalReviews.get(scope.workerSessionID) === pending) terminalReviews.delete(scope.workerSessionID)
               }),
             )
            return result.report
          }),
        })
      }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({ kind: "unavailable", reason: "completion_host_unavailable" } as const)))
      return Object.freeze({ ...authority, sequence, finalize })
    }
    return { close, status: holder.status, ...(completionAuthority ? { captureCompletion } : {}) } satisfies Attachment
  })

  return Service.of({ provisionAuditor, startAttempt, liveStatus, liveCompletion, activationFailure, stopPair, cancelCompletionReview })
}))

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    Session.node,
    SessionExecutionOwner.node,
    Repository.node,
    Intervention.node,
    SpecialAgentSession.node,
    Provider.node,
    SessionLLM.node,
    Database.node,
    Goal.node,
    EventV2.node,
  ],
})

export * as SupervisionRuntimeGraph from "./runtime-graph"
