export * as SpecialAgentSession from "./special-agent-session"

import { Cause, Context, DateTime, Effect, Exit, Layer, Schema } from "effect"
import { sql } from "drizzle-orm"
import { LLMEvent, LLMResponse, type ToolResultValue } from "@opencode-ai/llm"
import { makeGlobalNode } from "./effect/app-node"
import { Database } from "./database/database"
import { EventV2 } from "./event"
import { ModelV2 } from "./model"
import { SessionEvent } from "./session/event"
import { SessionHostChild } from "./session/host-child"
import { SessionMessage } from "./session/message"
import { SessionSchema } from "./session/schema"
import { SessionMetadataOwnership } from "./session/metadata-ownership"
import { SessionTelemetry } from "./session/telemetry"
import { SessionTurnProvenance } from "./session/turn-provenance"
import { SessionTable } from "./session/sql"
import { UsageClassification } from "./usage/classification"
import { UsageRecord } from "./usage/record"
import { createLLMEventPublisher } from "./session/runner/publish-llm-event"
import { Hash } from "./util/hash"

/**
 * Host-owned special agents that execute their own provider turns instead of
 * routing through the normal Session runner. They share one durable transcript
 * contract so their work is inspectable exactly like ordinary chat:
 *
 * - one durable child Session per (owner, agent) pair, created through
 *   `SessionHostChild.ensure`;
 * - every provider turn published through `createLLMEventPublisher`, the same
 *   publication seam the normal Session runner uses;
 * - mid-conversation system instructions published as `SessionEvent.ContextUpdated`;
 * - physical provider requests recorded through the shared `UsageRecord`.
 *
 * The set is deliberately closed: adding a special agent means extending this
 * union and the session-group/V1 guards that key off it, not inventing a second
 * execution contract.
 *
 * Not every host-owned special built-in belongs in this transcript union.
 * `dreamer` is a schema-classified special agent (`AgentContract
 * .isSpecialAgentID`) that executes as a resumable background worker Session
 * through the Task `BackgroundJob` lifecycle owner via
 * `packages/opencode/src/special-agent/dreamer-runtime.ts`, not as a one-per-
 * owner non-promptable transcript. Its children deliberately stay promptable
 * (resume semantics) and therefore carry no `specialAgent` transcript metadata.
 */
export const Kind = Schema.Literals([
  "goal_auditor",
  "goal_revisor",
  "prompt_revisor",
  "session_title",
  "spad_auditor",
  "supervision_auditor",
]).annotate({ identifier: "SpecialAgentSession.Kind" })
export type Kind = typeof Kind.Type

export const SourceByKind = {
  goal_auditor: SessionTurnProvenance.Source.GoalAuditor,
  goal_revisor: SessionTurnProvenance.Source.GoalRevisor,
  prompt_revisor: SessionTurnProvenance.Source.PromptRevisor,
  session_title: SessionTurnProvenance.Source.SessionTitle,
  spad_auditor: SessionTurnProvenance.Source.SpadAuditor,
  supervision_auditor: SessionTurnProvenance.Source.SupervisionAuditor,
} as const satisfies Record<Kind, SessionTurnProvenance.Source>

export const METADATA_KEY = SessionMetadataOwnership.Keys.specialAgent
export const OWNER_KIND_KEY = SessionMetadataOwnership.Keys.specialAgentOwnerKind
export const OWNER_ID_KEY = SessionMetadataOwnership.Keys.specialAgentOwnerID

export const OWNER_GOAL = "goal"
export const OWNER_SESSION = "session"

export interface ProvisionInput {
  readonly ownerKind: string
  readonly ownerID: string
  readonly agent: Kind
  /** Durable parent that supplies project/workspace/location identity. */
  readonly parentSessionID: SessionSchema.ID
  readonly title: string
  readonly model?: ModelV2.Ref
  /** Extra metadata merged into the child Session row (for example `goalID`). */
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface Interface {
  /** Idempotently provision the durable transcript for one (owner, agent) pair. */
  readonly provision: (input: ProvisionInput) => Effect.Effect<SessionSchema.ID, SessionHostChild.ParentNotFoundError>
  /** Deterministic Session id for an owner/agent pair, without touching storage. */
  readonly sessionFor: (input: {
    readonly ownerKind: string
    readonly ownerID: string
    readonly agent: Kind
  }) => SessionSchema.ID
  /** Whether a Session id is any host-owned special-agent transcript. */
  readonly is: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Publish one durable mid-conversation system instruction into the transcript. */
  readonly publishSystem: (input: {
    readonly sessionID: SessionSchema.ID
    readonly text: string
  }) => Effect.Effect<void>
  /** Publish the host-owned logical request that caused a special-agent operation. */
  readonly publishPrompt: (input: {
    readonly sessionID: SessionSchema.ID
    readonly agent: Kind
    readonly text: string
    readonly ref?: string
  }) => Effect.Effect<SessionMessage.ID>
  /** Shared provider-turn publisher for this transcript. */
  readonly publisher: (input: {
    readonly sessionID: SessionSchema.ID
    readonly agent: Kind
    readonly model: ModelV2.Ref
  }) => ReturnType<typeof createLLMEventPublisher>
  /**
   * Close one published provider turn exactly like the normal Session runner:
   * settle any local tool results, flush the publisher, start the assistant
   * message, and publish the terminal `Step.Ended` settlement. Every special
   * agent must call this once per completed provider turn.
   */
  readonly settleTurn: (input: {
    readonly sessionID: SessionSchema.ID
    readonly publisher: ReturnType<typeof createLLMEventPublisher>
    readonly response: LLMResponse
    readonly toolResults?: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly result: ToolResultValue
    }>
    readonly tokens: {
      readonly input: number
      readonly output: number
      readonly reasoning: number
      readonly cache: { readonly read: number; readonly write: number }
    }
    readonly finish?: string
    readonly cost?: number
  }) => Effect.Effect<SessionMessage.ID>
  /** Close an interrupted/failed physical provider request and all tool state. */
  readonly failTurn: (input: {
    readonly publisher: ReturnType<typeof createLLMEventPublisher>
    readonly message: string
  }) => Effect.Effect<void>
  /**
   * Own the failure boundary for one physical provider request. Any non-success
   * Cause — typed failure, defect, or interruption — closes the durable
   * assistant step exactly once before propagating the original Cause.
   */
  readonly guardProviderTurn: <A, E, R>(input: {
    readonly publisher: ReturnType<typeof createLLMEventPublisher>
    readonly label: string
    readonly effect: Effect.Effect<A, E, R>
  }) => Effect.Effect<A, E, R>
  /**
   * Close a provider response that completed successfully but was rejected or
   * abandoned before the host could interpret its tool calls. Provider-executed
   * tools keep their authoritative provider results; only host-owned calls are
   * converted into explicit error settlements.
   */
  readonly rejectTurn: (input: {
    readonly sessionID: SessionSchema.ID
    readonly publisher: ReturnType<typeof createLLMEventPublisher>
    readonly response: LLMResponse
    readonly tokens: {
      readonly input: number
      readonly output: number
      readonly reasoning: number
      readonly cache: { readonly read: number; readonly write: number }
    }
    readonly reason: string
    readonly finish?: string
    readonly cost?: number
  }) => Effect.Effect<SessionMessage.ID>
  /** Shared maintenance accounting for host-owned support-agent requests. */
  readonly recordMaintenance: (input: UsageRecord.MaintenanceRecordInput) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/core/SpecialAgentSession") {}

const shortAgent = (agent: Kind) => agent.replace(/[^a-z0-9]/g, "")

/**
 * Deterministic id keeps provisioning idempotent under concurrency without a
 * linkage table: two racing callers derive the same id, and `SessionHostChild.ensure`
 * returns the already-projected row for the loser.
 */
export const sessionIDFor = (input: { readonly ownerKind: string; readonly ownerID: string; readonly agent: Kind }) =>
  SessionSchema.ID.make(
    `ses_sa_${shortAgent(input.agent)}_${Hash.sha256(`${input.ownerKind}\u0000${input.ownerID}\u0000${input.agent}`).slice(0, 32)}`,
  )

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const children = yield* SessionHostChild.Service
    const telemetry = yield* SessionTelemetry.Service
    const usage = yield* UsageRecord.Service

    const sessionFor: Interface["sessionFor"] = (input) => sessionIDFor(input)

    const provision = Effect.fn("SpecialAgentSession.provision")(function* (input: ProvisionInput) {
      const sessionID = sessionFor(input)
      yield* children.ensure({
        id: sessionID,
        parentSessionID: input.parentSessionID,
        title: input.title,
        ...(input.model ? { model: input.model } : {}),
        metadata: SessionMetadataOwnership.specialAgent({
          agent: input.agent,
          ownerKind: input.ownerKind,
          ownerID: input.ownerID,
          metadata: input.metadata,
        }),
      })
      return sessionID
    })

    const is = Effect.fn("SpecialAgentSession.is")(function* (sessionID: SessionSchema.ID) {
      const row = yield* database.readDb
        .select({ sessionID: SessionTable.id })
        .from(SessionTable)
        .where(
          sql`${SessionTable.id} = ${sessionID} AND json_type(${SessionTable.metadata}, '$.specialAgent') = 'text'`,
        )
        .get()
        .pipe(Effect.orDie)
      return row !== undefined
    })

    const publishSystem = Effect.fn("SpecialAgentSession.publishSystem")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly text: string
    }) {
      yield* events.publish(SessionEvent.ContextUpdated, {
        sessionID: input.sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        text: input.text,
      })
    })

    const publishPrompt = Effect.fn("SpecialAgentSession.publishPrompt")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly agent: Kind
      readonly text: string
      readonly ref?: string
    }) {
      const messageID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID: input.sessionID,
        messageID,
        timestamp: yield* DateTime.now,
        text: input.text,
        provenance: SessionTurnProvenance.host(SourceByKind[input.agent], input.ref ? { ref: input.ref } : undefined),
      })
      return messageID
    })

    type Publisher = ReturnType<typeof createLLMEventPublisher>
    type PublisherState = {
      readonly sessionID: SessionSchema.ID
      readonly agent: Kind
      readonly model: ModelV2.Ref
      requestSentAt?: number
      firstTokenAt?: number
      streamedAt?: number
    }
    const publisherStates = new WeakMap<Publisher, PublisherState>()

    // Special agents bypass the normal Session runner, so the shared transcript
    // publisher must also be their single telemetry seam. Tee already-produced
    // provider events into SessionTelemetry here instead of teaching every title,
    // revisor, auditor, and future special agent a second observability protocol.
    const publisher: Interface["publisher"] = (input) => {
      const raw = createLLMEventPublisher(events, {
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
      })
      const state: PublisherState = {
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
      }
      const wrapped: Publisher = {
        ...raw,
        publish: (event, outputPaths = []) => {
          const at = Date.now()
          if (
            state.firstTokenAt === undefined &&
            (event.type === "text-start" ||
              event.type === "text-delta" ||
              event.type === "reasoning-start" ||
              event.type === "reasoning-delta")
          )
            state.firstTokenAt = at
          return raw
            .publish(event, outputPaths)
            .pipe(Effect.tap(() => telemetry.observe({ sessionID: state.sessionID, event, at })))
        },
        streamed: () => {
          const at = Date.now()
          state.streamedAt ??= at
          return raw.streamed().pipe(Effect.tap(() => telemetry.streamed(state.sessionID, at)))
        },
        setRequestSentAt: (value) => {
          raw.setRequestSentAt(value)
          state.requestSentAt = DateTime.toEpochMillis(value)
        },
      }
      publisherStates.set(wrapped, state)
      return wrapped
    }

    const closedTurns = new WeakMap<
      Publisher,
      { readonly type: "ended"; readonly id: SessionMessage.ID } | { readonly type: "failed" }
    >()

    const failTurn = Effect.fn("SpecialAgentSession.failTurn")(function* (input: {
      readonly publisher: Publisher
      readonly message: string
    }) {
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (closedTurns.has(input.publisher)) return
          yield* input.publisher.failUnsettledTools(input.message)
          yield* input.publisher.failAssistant(input.message)
          const state = publisherStates.get(input.publisher)
          if (state) yield* telemetry.fail(state.sessionID)
          closedTurns.set(input.publisher, { type: "failed" })
        }),
      )
    })

    const guardProviderTurn: Interface["guardProviderTurn"] = (input) =>
      Effect.gen(function* () {
        const state = publisherStates.get(input.publisher)
        if (state) {
          state.requestSentAt ??= Date.now()
          yield* telemetry.begin({
            sessionID: state.sessionID,
            requestSentAt: state.requestSentAt,
            model: {
              ...SessionTelemetry.telemetryModelIdentity({
                providerID: state.model.providerID,
                modelID: state.model.id,
                ...(state.model.accountID === undefined ? {} : { accountID: state.model.accountID }),
              }),
              ...(state.model.variant === undefined ? {} : { variant: state.model.variant }),
            },
          })
        }

        const exit = yield* Effect.exit(input.effect)
        if (Exit.isFailure(exit)) {
          yield* failTurn({
            publisher: input.publisher,
            message: `${input.label} provider turn ${Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed"}`,
          })
          return yield* Effect.failCause(exit.cause)
        }

        // Provider-body completion is known here for every special-agent caller.
        // Centralizing it prevents titles/revisors/auditors from drifting on TPS
        // and generated-vs-tool timing semantics.
        if (input.publisher.hasAssistantStarted() && !input.publisher.hasProviderError())
          yield* input.publisher.streamed()
        return exit.value
      })

    const settleTurn = Effect.fn("SpecialAgentSession.settleTurn")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly publisher: ReturnType<typeof createLLMEventPublisher>
      readonly response: LLMResponse
      readonly toolResults?: ReadonlyArray<{
        readonly id: string
        readonly name: string
        readonly result: ToolResultValue
      }>
      readonly tokens: {
        readonly input: number
        readonly output: number
        readonly reasoning: number
        readonly cache: { readonly read: number; readonly write: number }
      }
      readonly finish?: string
      readonly cost?: number
    }) {
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const closed = closedTurns.get(input.publisher)
          if (closed?.type === "ended") return closed.id
          if (closed?.type === "failed") return yield* Effect.die("Cannot settle a failed special-agent provider turn")
          for (const result of input.toolResults ?? []) {
            yield* input.publisher.publish(
              LLMEvent.toolResult({ id: result.id, name: result.name, result: result.result }),
            )
          }
          // A special-agent turn is not durably complete while any provider tool
          // call remains unresolved. Producers should settle accepted/rejected tools
          // explicitly so replay reflects the real host decision; this shared
          // fail-safe catches omissions and future agents without scanning history
          // or duplicating tool state outside the publisher that already owns it.
          yield* input.publisher.failUnsettledTools("Special-agent provider turn ended without a host tool settlement.")
          yield* input.publisher.flush()
          const assistantMessageID = yield* input.publisher.startAssistant()
          const settlement = input.publisher.stepSettlement()
          // Tool-only/empty responses may not have started an assistant until
          // settlement. Stamp the response-body boundary now so timing remains
          // durable even for those turns.
          yield* input.publisher.streamed()
          const completedAt = yield* DateTime.now
          const completedAtMs = DateTime.toEpochMillis(completedAt)
          const settledTokens = settlement?.tokens ?? input.tokens
          yield* events.publish(SessionEvent.Step.Ended, {
            sessionID: input.sessionID,
            timestamp: completedAt,
            assistantMessageID,
            finish: settlement?.finish ?? input.finish ?? input.response.finishReason,
            cost: input.cost ?? 0,
            tokens: settledTokens,
          })

          const state = publisherStates.get(input.publisher)
          if (state) {
            yield* telemetry.settle({
              sessionID: input.sessionID,
              assistantMessageID,
              completedAt: completedAtMs,
              cost: input.cost ?? 0,
              tokens: settledTokens,
            })
            yield* telemetry.idle(input.sessionID, completedAtMs)

            // `usage_record` is the Session-local settlement ledger consumed by
            // the Context pane. Mark these rows as maintenance so global work
            // analytics/yield statistics can exclude them while the dedicated
            // maintenance_usage ledger remains the accounting authority.
            yield* usage.record({
              messageID: assistantMessageID,
              sessionID: input.sessionID,
              providerID: state.model.providerID,
              modelID: state.model.id,
              variant: state.model.variant,
              agent: state.agent,
              mode: UsageClassification.MAINTENANCE_MODE,
              createdAt: state.requestSentAt,
              requestSentAt: state.requestSentAt,
              firstTokenAt: state.firstTokenAt,
              streamedAt: state.streamedAt,
              completedAt: completedAtMs,
              cost: input.cost ?? 0,
              tokens: {
                input: settledTokens.input,
                cacheRead: settledTokens.cache.read,
                cacheWrite: settledTokens.cache.write,
                output: settledTokens.output,
                reasoning: settledTokens.reasoning,
              },
            })
          }
          closedTurns.set(input.publisher, { type: "ended", id: assistantMessageID })
          return assistantMessageID
        }),
      )
    })

    const rejectTurn: Interface["rejectTurn"] = (input) =>
      settleTurn({
        sessionID: input.sessionID,
        publisher: input.publisher,
        response: input.response,
        tokens: input.tokens,
        ...(input.finish === undefined ? {} : { finish: input.finish }),
        ...(input.cost === undefined ? {} : { cost: input.cost }),
        toolResults: input.response.toolCalls
          .filter((call) => call.providerExecuted !== true)
          .map((call) => ({
            id: call.id,
            name: call.name,
            result: { type: "error" as const, value: input.reason } satisfies ToolResultValue,
          })),
      })

    return Service.of({
      provision,
      sessionFor,
      is,
      publishSystem,
      publishPrompt,
      publisher,
      settleTurn,
      failTurn,
      guardProviderTurn,
      rejectTurn,
      recordMaintenance: usage.recordMaintenance,
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, EventV2.node, SessionHostChild.node, SessionTelemetry.node, UsageRecord.node],
})
