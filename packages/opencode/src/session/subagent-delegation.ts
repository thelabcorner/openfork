import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Database } from "@opencode-ai/core/database/database"
import { Provider } from "@/provider/provider"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import type { TaskFeedback } from "@opencode-ai/core/session/task-feedback"
import { renderTaskFeedbackAttention } from "./task-feedback-attention"
import type { ProviderRouteIntent } from "@opencode-ai/schema/model-select/provider-route-intent"
import { Effect, Exit, Option, Scope, Cause } from "effect"
import { Agent as AgentContract } from "@opencode-ai/schema/agent"
import { BackgroundJob } from "@/background/job"
import { Config } from "@/config/config"
import { EffectBridge } from "@/effect/bridge"
import { Agent } from "@/agent/agent"
import { deriveSubagentSessionPermission } from "@/agent/subagent-permissions"
import { sessionDepth } from "./task-availability"
import { Session } from "./session"
import { MessageV2 } from "./message-v2"
import { MessageID, SessionID } from "./schema"
import type { SessionPromptOps } from "./prompt-contract"
import { DelegatedWorkerPolicy } from "./delegated-worker-policy"
import { SupervisorRegistryTag } from "./subagent-supervision-contract"
import { TaskForegroundGroup } from "./task-foreground-group"
import { SessionAttachment } from "@opencode-ai/core/session/attachment"
import type { SessionAttachment as SessionAttachmentContract } from "@opencode-ai/schema/session-attachment"
import * as SubagentSupervisionMetadata from "./subagent-supervision-metadata"

export const ID = "task"

/**
 * Explicit Task execution mode. Kept alongside the legacy `background` alias for
 * compatibility. Supervisor maps onto detached execution while retaining parent
 * responsibility.
 */
export type TaskMode = "foreground" | "background" | "supervisor"

export const BACKGROUND_DESCRIPTION = [
  "Execution mode is chosen with `mode` (foreground | background | supervisor); the legacy `background` boolean remains a compatibility alias and must not be combined with `mode`.",
  "foreground (default) blocks until the child finishes. background detaches and returns immediately. supervisor detaches but keeps you responsible for the worker.",
  "Foreground and background use the same child session, history, tools, and permissions; only parent waiting behavior changes.",
  "A running background task can be foregrounded by calling task again with its task_id and no prompt.",
  'A running task can be re-prompted in the same session by supplying task_id and prompt; choose mode="background" to keep it detached or omit mode to wait for the queued continuation.',
  "Use background only for independent work that can run while you continue elsewhere; you will be notified automatically when it finishes.",
  "Use supervisor when you must stay responsible for the worker: inspect progress, audit evidence, and steer before integrating.",
  "When launching several independent subagents, call this tool several times in the SAME assistant message.",
].join(" ")

/**
 * Worker-side behavioral contract appended to the prompt only under supervisor
 * mode. It is deliberately compact and does not require periodic status
 * reports; the supervisor inspects the Session instead.
 */
export const SUPERVISOR_WORKER_PROTOCOL = [
  "## SUPERVISOR WORKER PROTOCOL",
  "You are an independent worker under an active supervisor.",
  "Own the assigned scope and work autonomously; do not coordinate directly with sibling workers unless explicitly instructed.",
  "Stay inside your assigned scope. Surface blockers and material discoveries clearly, and state when evidence changes your planned approach.",
  "Return concrete evidence: files, symbols, tests, findings, or artifacts - not merely a confidence statement.",
  "The supervisor owns cross-worker integration and final acceptance.",
  "Do not emit periodic status reports; complete the work and return your evidence.",
  "For a real supervisor decision dependency, use task_feedback(action=send,kind=question,requestKey,body) and state the needed choice. The question is durable, may notify your registered supervisor, and NEVER blocks this run. Continue independent work or settle; only an explicit same-Session continuation/steer applies the parent reply.",
  "After actually examining a parent answer through task_feedback(action=replies), you may explicitly acknowledge its EXACT answer receipt using task_feedback(action=acknowledge,receiptId). Merely listing replies never marks them consumed; acknowledgment proves a scoped tool invocation, not understanding or execution.",
].join("\n")
const BACKGROUND_STARTED = [
  "The task is working in the background. You will be notified automatically when it finishes.",
  "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work ΓÇö avoid working with the same files or topics it is using.",
  "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
].join("\n")
const BACKGROUND_UPDATED = [
  "Additional context sent to the running background task.",
  "The task is still working in the background. You will be notified automatically when it finishes.",
  "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work ΓÇö avoid working with the same files or topics it is using.",
  "Work on non-overlapping tasks, or briefly tell the user what you sent and end your response.",
].join("\n")

const SUPERVISOR_STARTED = [
  "The supervised workers are running detached under your supervision. You remain responsible for them until they reach terminal states.",
  "Inspect the cohort when meaningful worker state changes occur: completion, failure, cancellation, a permission or question blocker, a material status change, or a finding that invalidates a sibling worker's assumption.",
  "A worker_task_question notification is a durable Task-child question, NOT the human Question service. Inspect session(action=children) for unanswered question IDs, expand with task_feedback(action=get,receiptId), then answer with task_feedback(action=answer,questionId,body) and steer or explicitly continue the SAME worker as needed.",
  "A worker_task_revision notice means a child recorded an immutable correction to one of its own findings. It contains NO child-authored body. Inspect session(action=children) for taskFindingRevisionAttention.receiptIDs after missed notifications, then expand both the exact revision and its replyToID predecessor with task_feedback(action=get,receiptId). Check the evidence instead of promoting either assertion to trusted fact. After genuine review you may explicitly acknowledge the correction; no acknowledgment or list read proves comprehension, and a revision never automatically restarts or steers the child.",
  "After actually reviewing a child question/report, you may explicitly acknowledge its receipt using task_feedback(action=acknowledge,receiptId). Reading, inventory listing and an answer are NOT implicit acknowledgment; the original child can independently acknowledge its parent answer.",
  "Audit worker reasoning and evidence rather than trusting final responses. Steer workers that are blocked, drifting, duplicating, or out of scope; do not micromanage healthy workers or poll without a reason.",
  "Do not run a fixed-interval heartbeat or blind polling loop, and do not ask workers for periodic status reports.",
  "Do not finish the overarching task merely because workers are still running; own final synthesis and verification.",
].join("\n")

const SUPERVISOR_UPDATED = [
  "Guidance sent to the running supervised worker; it is still detached under your supervision.",
  "You remain responsible for the cohort. Inspect progress and evidence when it changes, and steer only when warranted.",
  "Do not finish the overarching task merely because workers are still running; own final synthesis and verification.",
].join("\n")

type DelegatedModelPolicy = {
  providerID: ProviderV2.ID
  modelID: ModelV2.ID
  accountID?: string
  variant?: string
  routeIntent?: ProviderRouteIntent.Info
}

type DelegatedTaskPolicy = {
  strict: true
  allowed: boolean
  model?: DelegatedModelPolicy
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function delegatedModel(value: unknown): DelegatedModelPolicy | undefined {
  const row = asRecord(value)
  const providerID = typeof row.providerID === "string" ? row.providerID.trim() : ""
  const modelID = typeof row.modelID === "string" ? row.modelID.trim() : ""
  if (!providerID || !modelID) return
  const accountID = typeof row.accountID === "string" && row.accountID.trim() ? row.accountID.trim() : undefined
  const variant = typeof row.variant === "string" && row.variant && row.variant !== "default" ? row.variant : undefined
  return {
    providerID: ProviderV2.ID.make(providerID),
    modelID: ModelV2.ID.make(modelID),
    ...(accountID ? { accountID } : {}),
    ...(variant ? { variant } : {}),
  }
}

function policyFromLocalMcp(value: unknown): DelegatedTaskPolicy | undefined {
  const local = asRecord(value)
  if (local.strictSubagentModelPolicy !== true) return
  const model = delegatedModel(local.subagentModelPolicy) ?? delegatedModel(local.modelSelection)
  return {
    strict: true,
    allowed: local.nestedSubagentsAllowed === true,
    ...(model ? { model } : {}),
  }
}

function policyFromWorkerDelegation(
  metadata: Readonly<Record<string, unknown>> | undefined,
): DelegatedTaskPolicy | undefined {
  const origin = SessionMetadataOwnership.workerDelegation(metadata)
  if (!origin) return
  return {
    strict: true,
    allowed: origin.nestedDelegation,
    model: {
      providerID: ProviderV2.ID.make(origin.model.providerID),
      modelID: ModelV2.ID.make(origin.model.modelID),
      ...(origin.model.accountID ? { accountID: origin.model.accountID } : {}),
      ...(origin.model.variant && origin.model.variant !== "default" ? { variant: origin.model.variant } : {}),
      routeIntent: origin.model.routeIntent,
    },
  }
}

function sameModel(
  left: {
    providerID: string
    modelID?: string
    id?: string
    accountID?: string
    variant?: string
    routeIntent?: ProviderRouteIntent.Info
  },
  right: DelegatedModelPolicy,
) {
  const leftID = left.modelID ?? left.id
  if (!leftID) return false
  return SessionMetadataOwnership.sameWorkerDelegationModel(
    {
      providerID: left.providerID,
      modelID: leftID,
      ...(left.accountID ? { accountID: left.accountID } : {}),
      ...(left.variant ? { variant: left.variant } : {}),
      ...(left.routeIntent ? { routeIntent: left.routeIntent } : {}),
    },
    {
      providerID: right.providerID,
      modelID: right.modelID,
      ...(right.accountID ? { accountID: right.accountID } : {}),
      ...(right.variant ? { variant: right.variant } : {}),
      ...(right.routeIntent ? { routeIntent: right.routeIntent } : {}),
    },
  )
}

export interface Input {
  readonly description: string
  readonly prompt?: string
  readonly subagentType: string
  readonly taskID?: string
  readonly command?: string
  /**
   * Optional explicit agent Goal instruction to deliver into the child through
   * the trusted `agentGoalInstruction` host seam. The child sees it as
   * delegated `agent.goal-instruction` authority, never as a human turn.
   */
  readonly goalInstruction?: string
  readonly model?: {
    readonly providerID: string
    readonly modelID: string
    readonly accountID?: string
    readonly variant?: string
  }
  readonly background?: boolean
  readonly mode?: TaskMode
  /**
   * Optional symbolic attachment handles to deliver to the child's initial
   * model request. Empty/omitted means zero attachment bytes are transferred.
   */
  readonly attachments?: ReadonlyArray<string>
}

export interface ExecutionContext {
  readonly parentSessionID: SessionID
  readonly assistantMessageID: MessageID
  /** Durable tool call identity of this Task invocation; disambiguates parallel Task calls. */
  readonly toolCallID?: string
  readonly parentAgent: string
  readonly abort: AbortSignal
  readonly messages: SessionV1.WithParts[]
  readonly authorizedAgentNames?: ReadonlySet<string>
  readonly promptOps: SessionPromptOps
  readonly metadata: (input: { title?: string; metadata?: Record<string, any> }) => Effect.Effect<void>
  readonly ask: (input: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">) => Effect.Effect<void>
  /** Optional trusted Task adapter. Special-agent/external consumers never fabricate a Task-child identity. */
  readonly taskFeedbackAttention?: (childSessionID: SessionID) => Effect.Effect<TaskFeedback.Attention, TaskFeedback.Rejected>
}

export interface Result {
  readonly title: string
  readonly metadata: Record<string, any>
  readonly output: string
  readonly attachments?: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[]
}

export interface Interface {
  readonly execute: (input: Input, context: ExecutionContext) => Effect.Effect<Result, Error>
  /**
   * Host-only entry point for one detached background worker Session owned by
   * a built-in of the host-owned special-agent class (today: `dreamer` via the
   * `dream` tool). It reuses the same Task `BackgroundJob`/child Session
   * lifecycle owner and the same admission gates (depth, model policy, the
   * `task` permission ask), but applies the special-agent class fence instead
   * of the delegatable-subagent capability gate: the worker always runs
   * detached, and no generic `subagent_type` Task surface can reach it.
   */
  readonly executeSpecialAgent: (input: SpecialAgentInput, context: ExecutionContext) => Effect.Effect<Result, Error>
}

/**
 * Input shape for the special-agent background worker entry point. There is
 * deliberately no `mode`/`background` field: special-agent workers are always
 * detached, and this seam is host-code-only, not a provider-callable input.
 */
export interface SpecialAgentInput {
  readonly description: string
  readonly prompt?: string
  /** Built-in id of a host-owned special agent (see `AgentContract.isSpecialAgentID`). */
  readonly agent: string
  readonly taskID?: string
}

type DelegationEntry = "task" | "special-agent"

function renderOutput(input: {
  sessionID: SessionID
  state: "running" | "completed" | "error"
  summary?: string
  text: string
}) {
  const tag = input.state === "error" ? "task_error" : "task_result"
  const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  const safeText = input.text.replace(/<\/?(?:task|task_result|task_error|task_feedback_attention)(?:\s|>)/gi, (match) =>
    match.replace("<", "&lt;").replace(">", "&gt;"),
  )
  return [
    `<task id="${escapeXml(input.sessionID)}" state="${input.state}">`,
    ...(input.summary ? [`<summary>${escapeXml(input.summary)}</summary>`] : []),
    `<${tag}>`,
    safeText,
    `</${tag}>`,
    "</task>",
  ].join("\n")
}

const MAX_PARTIAL_CHARS = 600

function truncatePartial(text: string) {
  const clean = text.trim()
  if (clean.length <= MAX_PARTIAL_CHARS) return clean
  return `${clean.slice(0, MAX_PARTIAL_CHARS)}… [truncated]`
}

function lastTextPart(parts: SessionV1.WithParts["parts"]) {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]
    if (part?.type === "text" && part.text.trim() !== "") return part.text
  }
  return undefined
}

/**
 * Exact child-tail predicate: the newest message whose last non-empty Text part
 * carries text. Exported only as the semantic seam for the focused equivalence
 * tests/bench; the authoritative bounded reader remains Session.findMessage.
 */
export function hasChildTailText(message: Pick<SessionV1.WithParts, "parts">) {
  return lastTextPart(message.parts) !== undefined
}

/**
 * Latest non-empty text tail of a child Session, searched newest-first by the
 * canonical bounded history owner. The previous implementation hydrated the
 * whole child transcript on cancellation; this reads only the pages up to the
 * first message with text (no-match still exhausts history, exactly like the
 * original scan). A missing Session or a typed history failure means no tail,
 * which is the previous fallback. Message/Part order, whitespace skipping and
 * truncation are unchanged.
 */
export function childTailText(
  session: Pick<Session.Interface, "findMessage">,
  sessionID: SessionID,
): Effect.Effect<string | undefined> {
  return Effect.gen(function* () {
    const found = yield* session
      .findMessage(sessionID, hasChildTailText)
      .pipe(Effect.catch(() => Effect.succeed(Option.none<SessionV1.WithParts>())))
    if (Option.isNone(found)) return undefined
    const text = lastTextPart(found.value.parts)
    return text ? truncatePartial(text) : undefined
  })
}

function resumeHint(sessionID: SessionID, entry: DelegationEntry) {
  const resume =
    entry === "special-agent"
      ? `Resume that session by calling dream with action "resume" and task_id "${sessionID}"`
      : `Resume that session with full context by calling task again with task_id "${sessionID}" and a continuation prompt`
  return [
    `Work completed so far is preserved in session ${sessionID}; do not redo it from scratch.`,
    `${resume}, or inspect it with the session tool (action "messages", sessionId "${sessionID}").`,
  ].join(" ")
}

function failRecoverable(
  sessionID: SessionID,
  error: string,
  parts: SessionV1.WithParts["parts"],
  entry: DelegationEntry,
) {
  const text = lastTextPart(parts)
  const partial = text ? `\n\nPartial progress before failure:\n${truncatePartial(text)}` : ""
  return Effect.fail(
    new Error(`Subagent failed (task_id: ${sessionID}): ${error}${partial}\n\n${resumeHint(sessionID, entry)}`),
  )
}

export const make = Effect.gen(function* () {
  const agent = yield* Agent.Service
  const background = yield* BackgroundJob.Service
  const config = yield* Config.Service
  const sessions = yield* Session.Service
  const scope = yield* Scope.Scope
  const database = yield* Database.Service

  const run = Effect.fn("SubagentDelegation.run")(function* (
    input: Input,
    context: ExecutionContext,
    entry: DelegationEntry,
  ) {
    const cfg = yield* config.get()
    const promptText = input.prompt?.trim() ? input.prompt : undefined

    // Mode resolution is frozen for compatibility:
    //   mode ?? (background === true ? "background" : "foreground")
    // Combining both explicit signals is ambiguous and must fail loudly
    // rather than silently reconciling conflicting intent.
    if (input.mode !== undefined && input.background !== undefined) {
      return yield* Effect.fail(
        new Error(
          'Task accepts either explicit `mode` or the legacy `background` boolean, not both. Provide a single "mode" of "foreground", "background", or "supervisor" (or omit both for foreground).',
        ),
      )
    }
    const resolvedMode: TaskMode = input.mode ?? (input.background === true ? "background" : "foreground")
    const isSupervisor = resolvedMode === "supervisor"
    // Supervisor maps to detached execution; background boolean stays present
    // for compatibility. Foreground => false; background/supervisor => true.
    const runInBackground = resolvedMode !== "foreground"
    // Deterministic cohort identity: every supervisor call emitted in one
    // assistant turn shares the same group ID.
    const supervisionGroupID = `sup:${context.assistantMessageID}`

    const parent = yield* sessions.get(context.parentSessionID)
    const depth = yield* sessionDepth(sessions, parent)
    if (depth >= (cfg.subagent_depth ?? 1)) {
      return yield* Effect.fail(
        new Error(
          `Subagent depth limit reached (${cfg.subagent_depth ?? 1}). Increase "subagent_depth" to allow nested subagents.`,
        ),
      )
    }

    // Resolve the requested agent and enforce its delegation capability
    // BEFORE asking for Task permission. A prompt for an agent that can never
    // be delegated is a permission the user can approve that changes nothing,
    // so the ordering here is a correctness property, not a style choice.
    const next = yield* agent.get(input.subagentType)
    if (!next) {
      return yield* Effect.fail(new Error(`Unknown agent type: ${input.subagentType} is not a valid agent type`))
    }
    // Special-agent class fence. Host-owned special agents are not delegated
    // subagents: the generic Task surface refuses them by built-in id even if
    // a misconfiguration changed their exposure fields, and the
    // special-agent entry point admits nothing but that class. Dreamer always
    // runs detached through it, so foreground/supervisor intent fails closed
    // before any child Session exists.
    const specialAgent = AgentContract.isSpecialAgentID(next.name)
    if (entry === "task" && specialAgent) {
      return yield* Effect.fail(
        new Error(
          `Agent "${next.name}" is a host-owned special agent and cannot be delegated through Task. ` +
            `Use its dedicated host entry point (for example, the dream tool for dreamer).`,
        ),
      )
    }
    if (entry === "special-agent" && !specialAgent) {
      return yield* Effect.fail(
        new Error(
          `Agent "${next.name}" is not a host-owned special agent; the special-agent entry point admits only the built-in special class.`,
        ),
      )
    }
    if (entry === "special-agent" && resolvedMode !== "background") {
      return yield* Effect.fail(
        new Error("Dreamer must run in background mode; the special-agent entry point never attaches or supervises."),
      )
    }

    // `mode` is the canonical delegation capability for ordinary catalog
    // agents. The Task tool description already advertises only
    // `mode !== "primary"` agents (ToolRegistry.describeTask), so enforcing the
    // same rule here — the single owner every delegated path flows through,
    // whether the model called the Task tool or a `task` prompt input spawned
    // the child — is what stops a model from bypassing its own tool
    // description by naming a primary agent. Host-owned special agents were
    // already separated by the class fence above, so this gate does not apply
    // to the special-agent entry point's own validated class.
    //
    // `hidden` is deliberately not consulted: it is a chooser-discoverability
    // flag, not a capability.
    //
    // Resume fails closed as well. A child session whose agent was switched to
    // `primary` after it started is refused instead of being silently
    // continued, so a capability change can never quietly re-grant
    // delegation for a task that began under the old mode. The user-facing
    // remedy is explicit in the error.
    if (entry === "task" && next.mode === "primary") {
      return yield* Effect.fail(
        new Error(
          `Agent "${next.name}" is configured as a primary agent and cannot be used as a subagent. ` +
            `Set its "mode" to "subagent" or "all" in OpenFork configuration to delegate work to it.`,
        ),
      )
    }

    const authorizedAgentNames = context.authorizedAgentNames
    if (!authorizedAgentNames?.has(input.subagentType)) {
      yield* context.ask({
        permission: ID,
        patterns: [input.subagentType],
        always: ["*"],
        metadata: {
          description: input.description,
          subagent_type: input.subagentType,
        },
      })
    }

    const session = input.taskID
      ? yield* sessions.get(SessionID.make(input.taskID)).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
      : undefined
    if (input.taskID && !session) {
      return yield* Effect.fail(
        new Error(
          `Unknown task_id "${input.taskID}". Recover existing children with session(action="children", order="created") and follow nextCursor before deciding to start genuinely new work; never invent an ID.`,
        ),
      )
    }
    if (session && session.parentID !== context.parentSessionID) {
      return yield* Effect.fail(
        new Error(`Task ${session.id} does not belong to parent session ${context.parentSessionID}.`),
      )
    }
    if (session?.agent && session.agent !== next.name) {
      return yield* Effect.fail(
        new Error(
          `Task ${session.id} belongs to @${session.agent}; resume it with subagent_type "${session.agent}" instead of "${next.name}".`,
        ),
      )
    }
    if (!session && !promptText) {
      return yield* Effect.fail(new Error("prompt is required when starting a new subagent task."))
    }

    const ops = context.promptOps
    if (!ops) return yield* Effect.fail(new Error("Subagent delegation requires Session prompt control"))

    const msg = yield* MessageV2.get({
      sessionID: context.parentSessionID,
      messageID: context.assistantMessageID,
    }).pipe(Effect.provideService(Database.Service, database), Effect.orDie)
    if (msg.info.role !== "assistant") return yield* Effect.fail(new Error("Not an assistant message"))
    const parentMessageID =
      "parentID" in msg.info && typeof msg.info.parentID === "string" ? MessageID.make(msg.info.parentID) : undefined
    if (!parentMessageID) return yield* Effect.fail(new Error("Assistant message has no parent user turn"))
    const parentTurn =
      context.messages.find((message) => message.info.id === parentMessageID) ??
      (yield* MessageV2.get({ sessionID: context.parentSessionID, messageID: parentMessageID }).pipe(
        Effect.provideService(Database.Service, database),
        Effect.catchCause(() => Effect.succeed(undefined)),
      ))
    if (!parentTurn || parentTurn.info.role !== "user") {
      return yield* Effect.fail(
        new Error(
          `Task authorization parent ${parentMessageID} is unavailable or is not a user-role turn; refusing to infer delegated authority.`,
        ),
      )
    }
    let policyTurn = parentTurn
    const causalRootID = SessionTurnProvenance.causalRootMessageID(parentTurn)
    if (causalRootID && causalRootID !== parentTurn.info.id) {
      const resolvedPolicyTurn =
        context.messages.find((message) => message.info.id === causalRootID) ??
        (yield* MessageV2.get({ sessionID: context.parentSessionID, messageID: causalRootID }).pipe(
          Effect.provideService(Database.Service, database),
          Effect.catchCause(() => Effect.succeed(undefined)),
        ))
      if (!resolvedPolicyTurn || !SessionTurnProvenance.isWorkerPromptTurn(resolvedPolicyTurn)) {
        return yield* Effect.fail(
          new Error(
            `Task authorization root ${causalRootID} is unavailable or is not a worker prompt; refusing to infer authority from a host continuation.`,
          ),
        )
      }
      policyTurn = resolvedPolicyTurn
    }
    if (policyTurn && !SessionTurnProvenance.isWorkerPromptTurn(policyTurn)) {
      return yield* Effect.fail(
        new Error(
          `Task authorization parent ${policyTurn.info.id} is not a provenance-qualified worker prompt; refusing to infer delegated authority from provider role=user.`,
        ),
      )
    }
    // Turn-scoped delegated authority belongs to the causal worker root,
    // never to a host-authored continuation that merely lowers as
    // provider role=user. This prevents synthetic metadata from widening
    // nested-subagent permissions or changing the user-authorized model.
    const turnPolicy =
      policyTurn?.info.role === "user"
        ? policyTurn.parts
            .filter((part): part is SessionV1.TextPart => part.type === "text")
            .map((part) => policyFromLocalMcp(asRecord(part.metadata).localMcp))
            .find((policy): policy is DelegatedTaskPolicy => policy !== undefined)
        : undefined
    const oxpTurnPolicy =
      policyTurn?.info.role === "user" &&
      ((policyTurn.info.provenance?.owner === "host" &&
        policyTurn.info.provenance.source === SessionTurnProvenance.Source.OxpDelegation) ||
        (policyTurn.info.provenance?.owner === "user" &&
          SessionMetadataOwnership.hasWorkerDelegationOrigin(parent.metadata)))
        ? policyTurn.parts
            .filter((part): part is SessionV1.TextPart => part.type === "text")
            .map((part) => DelegatedWorkerPolicy.turnPolicy(asRecord(part.metadata)))
            .find((policy): policy is DelegatedWorkerPolicy.TurnPolicy => policy !== undefined)
        : undefined
    const protectedDelegation = SessionMetadataOwnership.hasWorkerDelegationOrigin(parent.metadata)
    const protectedPolicy = policyFromWorkerDelegation(parent.metadata)
    if (protectedDelegation && !protectedPolicy) {
      return yield* Effect.fail(new Error("Delegated worker policy is malformed; refusing nested subagent execution."))
    }
    const legacySessionPolicy = policyFromLocalMcp(asRecord(parent.metadata).localMcp)
    // Protected producer-owned delegation policy is authoritative for an OXP
    // worker. Legacy LocalMCP turn/session metadata remains a compatibility
    // path only and can never widen or replace the protected envelope.
    if (protectedPolicy && !oxpTurnPolicy) {
      return yield* Effect.fail(
        new Error("Delegated worker turn is missing its protected nested-delegation policy snapshot."),
      )
    }
    const delegatedPolicy = protectedPolicy
      ? {
          ...protectedPolicy,
          allowed: protectedPolicy.allowed && oxpTurnPolicy!.nestedDelegation,
        }
      : (turnPolicy ?? legacySessionPolicy)
    if (delegatedPolicy && !delegatedPolicy.allowed) {
      return yield* Effect.fail(new Error("Nested subagent spawning is not authorized for this delegated worker."))
    }
    if (delegatedPolicy && !delegatedPolicy.model) {
      return yield* Effect.fail(
        new Error(
          "Strict subagent model policy requires a user-authorized model. The agent may not choose, infer, or inherit a model for this task.",
        ),
      )
    }
    const strictModel = delegatedPolicy?.model
    if (session && strictModel) {
      const existingLocalMcp = asRecord(asRecord(session.metadata).localMcp)
      const protectedChild = SessionMetadataOwnership.workerDelegation(session.metadata)
      if (protectedPolicy && !protectedChild) {
        return yield* Effect.fail(
          new Error(
            "Task " +
              session.id +
              " is not part of the current protected delegation lineage. Spawn a new task instead of adopting an existing child.",
          ),
        )
      }
      const recorded =
        (protectedChild
          ? {
              providerID: ProviderV2.ID.make(protectedChild.model.providerID),
              modelID: ModelV2.ID.make(protectedChild.model.modelID),
              ...(protectedChild.model.accountID ? { accountID: protectedChild.model.accountID } : {}),
              ...(protectedChild.model.variant && protectedChild.model.variant !== "default"
                ? { variant: protectedChild.model.variant }
                : {}),
              routeIntent: protectedChild.model.routeIntent,
            }
          : undefined) ?? delegatedModel(existingLocalMcp.modelSelection)
      const sessionModel = session.model
        ? {
            providerID: session.model.providerID,
            id: session.model.id,
            accountID: session.model.accountID,
            variant: session.model.variant,
          }
        : undefined
      const bound = recorded ?? (sessionModel && sameModel(sessionModel, strictModel) ? strictModel : undefined)
      if (!bound || !sameModel(bound, strictModel)) {
        return yield* Effect.fail(
          new Error(
            `Task ${session.id} is not bound to the current user-authorized subagent model ${strictModel.providerID}/${strictModel.modelID}. Spawn a new task instead of changing a resumed task model.`,
          ),
        )
      }
      if (!recorded) {
        // A legacy child whose durable model already matches may be resumed,
        // but upgrade it to the strict recursive policy before any new prompt
        // so its own descendants cannot fall back to agent/parent selection.
        yield* sessions.setMetadata({
          sessionID: session.id,
          metadata: {
            ...asRecord(session.metadata),
            localMcp: {
              ...existingLocalMcp,
              delegatedSubagent: true,
              strictSubagentModelPolicy: true,
              nestedSubagentsAllowed: true,
              modelSelection: {
                providerID: strictModel.providerID,
                modelID: strictModel.modelID,
                ...(strictModel.accountID ? { accountID: strictModel.accountID } : {}),
                variant: strictModel.variant ?? "default",
                source: "inherited_user_policy",
              },
            },
          },
        })
      }
    }
    const parentVariant = msg.info.variant
    // A Task's default is the model that actually produced the parent turn.
    // Agent configuration is a role default, not a model override for a
    // delegated child. Explicit task selection is checked against this
    // workspace's provider catalog before a child Session is created.
    const requestedModel = input.model
      ? {
          providerID: ProviderV2.ID.make(input.model.providerID.trim()),
          modelID: ModelV2.ID.make(input.model.modelID.trim()),
          ...(input.model.accountID?.trim() ? { accountID: input.model.accountID.trim() } : {}),
          ...(input.model.variant?.trim() && input.model.variant !== "default"
            ? { variant: input.model.variant.trim() }
            : {}),
        }
      : undefined
    if (requestedModel && (!requestedModel.providerID || !requestedModel.modelID)) {
      return yield* Effect.fail(new Error("Subagent model selection requires both providerID and modelID."))
    }
    const selectedModel = strictModel ?? requestedModel ?? {
      providerID: msg.info.providerID,
      modelID: msg.info.modelID,
      ...(parent.model?.accountID && parent.model.providerID === msg.info.providerID && parent.model.id === msg.info.modelID
        ? { accountID: parent.model.accountID }
        : {}),
    }
    if (requestedModel && strictModel && !sameModel(requestedModel, strictModel)) {
      return yield* Effect.fail(
        new Error(
          `This delegated worker is bound to ${strictModel.providerID}/${strictModel.modelID}; it cannot select ${requestedModel.providerID}/${requestedModel.modelID}.`,
        ),
      )
    }
    const selectedVariant = strictModel ? strictModel.variant : requestedModel?.variant ?? (requestedModel ? undefined : parentVariant)
    if (requestedModel && !strictModel) {
      const providers = yield* Effect.serviceOption(Provider.Service)
      if (Option.isNone(providers)) {
        return yield* Effect.fail(new Error("Cannot resolve the requested subagent model without the workspace provider catalog."))
      }
      const resolved = yield* providers.value
        .getModel(requestedModel.providerID, requestedModel.modelID, requestedModel.accountID)
        .pipe(
          Effect.mapError(
            (error) =>
              new Error(
                `Requested subagent model ${requestedModel.providerID}/${requestedModel.modelID}` +
                  (requestedModel.accountID ? ` (account ${requestedModel.accountID})` : "") +
                  ` is unavailable: ${error.message}`,
              ),
          ),
        )
      if (requestedModel.variant && !resolved.variants?.[requestedModel.variant]) {
        return yield* Effect.fail(
          new Error(
            `Requested subagent model ${requestedModel.providerID}/${requestedModel.modelID} does not provide variant ${requestedModel.variant}.`,
          ),
        )
      }
    }
    const model = {
      providerID: selectedModel.providerID,
      modelID: selectedModel.modelID,
      ...(selectedModel.accountID ? { accountID: selectedModel.accountID } : {}),
    }
    const taskVariant = selectedVariant
    const workerOrigin = SessionMetadataOwnership.workerDelegation(parent.metadata)
    const childPermission = deriveSubagentSessionPermission({
      parentSessionPermission: parent.permission ?? [],
      subagent: next,
      autoApproveAsks: parent.agent === "yolo" || context.parentAgent === "yolo",
    })
    const childToolDenies = [
      ...(cfg.experimental?.primary_tools?.map((permission) => ({
        permission,
        pattern: "*" as const,
        action: "deny" as const,
      })) ?? []),
    ]
    const nextSession =
      session ??
      (yield* sessions.create({
        parentID: context.parentSessionID,
        title: input.description + ` (@${next.name} ${entry === "special-agent" ? "special agent" : "subagent"})`,
        agent: next.name,
        model: {
          providerID: selectedModel.providerID,
          id: selectedModel.modelID,
          ...(selectedModel.accountID ? { accountID: selectedModel.accountID } : {}),
          ...(selectedVariant ? { variant: selectedVariant } : {}),
        },
        ...(entry === "task" && !session
          ? {
              metadata: SessionMetadataOwnership.taskChild({
                parentSessionID: context.parentSessionID,
                agent: next.name,
                model: {
                  providerID: selectedModel.providerID,
                  modelID: selectedModel.modelID,
                  ...(selectedModel.accountID ? { accountID: selectedModel.accountID } : {}),
                  ...(selectedVariant ? { variant: selectedVariant } : {}),
                },
                supervised: isSupervisor,
                metadata: strictModel
                  ? workerOrigin
                    ? SessionMetadataOwnership.delegatedWorker({
                        ...workerOrigin,
                        agent: next.name,
                        parentWorkerID: parent.id,
                        model: {
                          providerID: strictModel.providerID,
                          modelID: strictModel.modelID,
                          ...(strictModel.accountID ? { accountID: strictModel.accountID } : {}),
                          ...(strictModel.variant ? { variant: strictModel.variant } : {}),
                          ...(strictModel.routeIntent ? { routeIntent: strictModel.routeIntent } : {}),
                        },
                      })
                    : {
                        localMcp: {
                          delegatedSubagent: true,
                          strictSubagentModelPolicy: true,
                          nestedSubagentsAllowed: true,
                          modelSelection: {
                            providerID: strictModel.providerID,
                            modelID: strictModel.modelID,
                            ...(strictModel.accountID ? { accountID: strictModel.accountID } : {}),
                            variant: strictModel.variant ?? "default",
                            source: "inherited_user_policy",
                          },
                        },
                      }
                  : undefined,
              }),
            }
          : strictModel
          ? {
              metadata: workerOrigin
                ? SessionMetadataOwnership.delegatedWorker({
                    ...workerOrigin,
                    agent: next.name,
                    parentWorkerID: parent.id,
                    model: {
                      providerID: strictModel.providerID,
                      modelID: strictModel.modelID,
                      ...(strictModel.accountID ? { accountID: strictModel.accountID } : {}),
                      ...(strictModel.variant ? { variant: strictModel.variant } : {}),
                      ...(strictModel.routeIntent ? { routeIntent: strictModel.routeIntent } : {}),
                    },
                  })
                : {
                    localMcp: {
                      delegatedSubagent: true,
                      strictSubagentModelPolicy: true,
                      nestedSubagentsAllowed: true,
                      modelSelection: {
                        providerID: strictModel.providerID,
                        modelID: strictModel.modelID,
                        ...(strictModel.accountID ? { accountID: strictModel.accountID } : {}),
                        variant: strictModel.variant ?? "default",
                        source: "inherited_user_policy",
                      },
                    },
                  },
            }
          : {}),
        permission: [
          ...childPermission,
          ...childToolDenies.filter(
            (deny) =>
              !childPermission.some(
                (rule) =>
                  rule.permission === deny.permission && rule.pattern === deny.pattern && rule.action === deny.action,
              ),
          ),
        ],
      }))

    const metadata = {
      parentSessionId: context.parentSessionID,
      sessionId: nextSession.id,
      model,
      ...(taskVariant ? { variant: taskVariant } : {}),
      mode: resolvedMode,
      background: runInBackground,
      ...(isSupervisor
        ? {
            supervisorSessionId: context.parentSessionID,
            supervisionGroupId: supervisionGroupID,
          }
        : {}),
    }

    yield* context.metadata({
      title: input.description,
      metadata,
    })

    // Agent-originated Goal delegation: when the subagent's task is an explicit
    // Goal-instruction carrier, additionally deliver the sender's instruction
    // through the trusted host seam so the child sees it as delegated
    // `agent.goal-instruction` authority, never as a human turn.
    //
    // The child's initial *task* prompt is already the host-admitted worker
    // root. The `agent.goal-instruction` provenance is a second synthetic host
    // admission, so Goal authorization state stays delegated and the worker
    // root's ordinary delivery lane is unaffected. Absence is no-op.
    if (input.goalInstruction) {
      const instruction = input.goalInstruction.trim()
      if (instruction && ops.agentGoalInstruction) {
        yield* ops.agentGoalInstruction?.({
          sessionInputID: MessageID.ascending(),
          targetSessionID: nextSession.id,
          senderSessionID: context.parentSessionID,
          instruction,
        })
          .pipe(Effect.exit)
          .pipe(
            Effect.flatMap((exit) =>
              exit._tag === "Success"
                ? Effect.void
                : Effect.logWarning("Goal delegation: agentGoalInstruction admission failed", { cause: exit.cause }),
            ),
          )
      }
    }

    // --- Attachment handoff -------------------------------------------------
    // Selection is explicit and empty by default. Handles resolve only against
    // the exact triggering user turn, an explicit index, or a grant this child
    // already holds. Grants are snapshotted before scheduling and are idempotent
    // on the delegation invocation identity, so retries never duplicate bytes or
    // grant edges. Selected bytes are injected into the child's initial provider
    // request; unsupported MIME/model fails visibly rather than silently dropping.
    const requestedHandles = input.attachments ?? []
    const taskIdempotencyKey = (attachmentKey: string) =>
      [context.parentSessionID, context.assistantMessageID, context.toolCallID ?? "no-call", nextSession.id, attachmentKey].join(":")

    const attachmentSnapshot = yield* Effect.gen(function* () {
      if (requestedHandles.length === 0) return { parts: [] as SessionV1.FilePartInput[], granted: [] as string[] }
      const scope: SessionAttachment.SelectionScope = session
        ? { kind: "active-grant", sessionID: context.parentSessionID, workerSessionID: nextSession.id }
        : { kind: "current-turn", sessionID: context.parentSessionID, messageID: parentMessageID }

      // A resumed child may only add attachments from its own active grants or
      // the current turn; a new child resolves from its exact triggering turn.
      const selected = yield* SessionAttachment.resolveSelection(database.db, {
        handles: requestedHandles,
        scope,
      }).pipe(Effect.orDie)

      const parts: SessionV1.FilePartInput[] = []
      const granted: string[] = []
      for (const item of selected) {
        const upload = item.upload
        const eligibility = SessionAttachment.classifyMime(upload.mime)
        if (!SessionAttachment.isEligibleOrigin(upload.origin) || eligibility !== "eligible") {
          yield* Effect.logWarning("attachment handoff skipped: ineligible", {
            handle: upload.handle,
            origin: upload.origin,
            mime: upload.mime,
          })
          continue
        }
        if (upload.byteLength > SessionAttachment.Policy.maxPerFileBytes) {
          yield* Effect.logWarning("attachment handoff skipped: over per-file budget", {
            handle: upload.handle,
            byteLength: upload.byteLength,
          })
          continue
        }
        const grant = yield* SessionAttachment.createGrant(database.db, {
          attachment: item,
          target: {
            kind: "task",
            sourceSessionID: context.parentSessionID,
            assistantMessageID: context.assistantMessageID,
            toolCallID: context.toolCallID ?? "no-call",
            toolPartID: `prt_task_${context.toolCallID ?? "no-call"}`,
            childSessionID: nextSession.id,
          },
          idempotencyKey: taskIdempotencyKey(upload.handle),
        }).pipe(Effect.orDie)
        const [resolvedUpload] = yield* SessionAttachment.resolveBytes(database.db, [grant.id]).pipe(Effect.orDie)
        if (!resolvedUpload) continue
        parts.push({
          type: "file",
          mime: resolvedUpload.mime,
          ...(resolvedUpload.filename ? { filename: resolvedUpload.filename } : {}),
          url: resolvedUpload.url,
        })
        yield* SessionAttachment.recordInclusion(database.db, {
          grantID: grant.id,
          resolved: true,
          includedInProviderRequest: false,
          providerID: model.providerID,
          modelID: model.modelID,
        }).pipe(Effect.orDie)
        granted.push(grant.id)
      }
      return { parts, granted }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          // Attachment resolution failure must not silently drop selected bytes.
          yield* Effect.logError("attachment handoff resolution failed", { cause: Cause.pretty(cause) })
          return { parts: [] as SessionV1.FilePartInput[], granted: [] as string[] }
        }),
      ),
    )

    // Worker 4's supervision service is optional: consume it via serviceOption
    // so Task delegation compiles and works before/without the service.
    const supervisorRegistry = Option.getOrUndefined(yield* Effect.serviceOption(SupervisorRegistryTag))
    const foregroundGroup = entry === "task" && !runInBackground
      ? Option.getOrUndefined(yield* Effect.serviceOption(TaskForegroundGroup.Service))
      : undefined

    const delegationEnvelope: SubagentSupervisionMetadata.TaskDelegation | undefined = isSupervisor
      ? {
          mode: "supervisor",
          supervisorSessionID: context.parentSessionID,
          supervisionGroupID,
          description: input.description,
          createdFromMessageID: context.assistantMessageID,
        }
      : undefined

    // Durable supervision ownership lives on the child Session and is written
    // through the fork-local metadata helper (mutable/caller-replaceable, not
    // producer-owned identity). Non-supervisor modes strip/ignore it.
    const establishSupervision = Effect.fnUntraced(function* () {
      if (!delegationEnvelope) return
      const current = yield* sessions.get(nextSession.id)
      yield* sessions.setMetadata({
        sessionID: nextSession.id,
        metadata: SubagentSupervisionMetadata.withTaskDelegation(delegationEnvelope, current.metadata),
      })
        if (supervisorRegistry) {
          yield* supervisorRegistry.register({
            supervisorSessionID: context.parentSessionID,
            childSessionID: nextSession.id,
            supervisionGroupID,
            mode: "supervisor",
            description: input.description,
            createdFromMessageID: context.assistantMessageID,
          })
           // A background worker may have recorded a durable Task question
           // OR finding revision BEFORE adoption (or while registration raced
           // the tool call). One bounded host-owned Core read closes the
           // missed-notice window without new polling, execution or mail.
           // Failure of this auxiliary inspection must NEVER abort adoption.
           if ((supervisorRegistry.notifyTaskQuestion || supervisorRegistry.notifyTaskRevision) &&
             context.taskFeedbackAttention) {
            const pending = yield* context.taskFeedbackAttention(nextSession.id).pipe(
              Effect.catchCause((cause) => Effect.logWarning(
                "Task supervisor catch-up inspection unavailable",
                { childSessionID: nextSession.id, reason: String(cause) },
              ).pipe(Effect.as(undefined))),
            )
            if (pending?.questionIDs.length && supervisorRegistry.notifyTaskQuestion) {
              yield* supervisorRegistry.notifyTaskQuestion({
                parentSessionID: context.parentSessionID,
                childSessionID: nextSession.id,
              }).pipe(Effect.catchCause((cause) => Effect.logWarning(
                "Task supervisor catch-up notice unavailable",
                { childSessionID: nextSession.id, reason: String(cause) },
              )))
            }
            if (pending?.findingRevisionIDs?.length && supervisorRegistry.notifyTaskRevision) {
              yield* supervisorRegistry.notifyTaskRevision({
                parentSessionID: context.parentSessionID,
                childSessionID: nextSession.id,
              }).pipe(Effect.catchCause((cause) => Effect.logWarning(
                "Task supervisor pre-adoption finding revision notice unavailable",
                { childSessionID: nextSession.id, reason: String(cause) },
              )))
            }
          }
        }
    })

    // Relinquishing supervision keeps the child detached and running; it only
    // drops the active supervisory relationship.
    //
    // It is a strict no-op when the child carries no durable supervision
    // envelope and no supervision registry is present, so a plain foreground
    // task on a never-supervised child never mutates child metadata. The
    // durable `taskDelegation` strip is gated on `hasTaskDelegationOrigin`;
    // the live unregister is gated on an actual registry being installed.
    const relinquishSupervision = Effect.fnUntraced(function* () {
      if (!supervisorRegistry) {
        // No live registry: the only thing that can be relinquished is the
        // durable envelope. Skip the read entirely for a brand-new child that
        // cannot carry one.
        if (!input.taskID) return
      }
      const current = yield* sessions.get(nextSession.id)
      const supervised = SubagentSupervisionMetadata.hasTaskDelegationOrigin(current.metadata)
      if (supervisorRegistry) yield* supervisorRegistry.unregister(nextSession.id)
      if (supervised) {
        yield* sessions.setMetadata({
          sessionID: nextSession.id,
          metadata: SubagentSupervisionMetadata.withoutTaskDelegation(current.metadata),
        })
      }
    })

    const runTask = Effect.fn("SubagentDelegation.runTask")(function* (prompt: string) {
      const resolved = yield* ops.resolvePromptParts(prompt)
      // Selected attachment bytes precede the task text so the child's initial
      // provider request carries them; supervisor workers also receive the
      // compact worker protocol. Other modes are otherwise unchanged.
      const withAttachments = [...attachmentSnapshot.parts, ...resolved]
      const parts = isSupervisor
        ? [...withAttachments, { type: "text" as const, text: SUPERVISOR_WORKER_PROTOCOL }]
        : withAttachments
      const result = yield* ops.prompt(
        {
          messageID: MessageID.ascending(),
          sessionID: nextSession.id,
          model: {
            modelID: model.modelID,
            providerID: model.providerID,
            ...("accountID" in model && model.accountID ? { accountID: model.accountID } : {}),
          },
          variant: taskVariant,
          agent: next.name,
          parts,
        },
        workerOrigin
          ? {
              source: SessionTurnProvenance.Source.OxpDelegation,
              ref: workerOrigin.invocationRef,
              principalRef: workerOrigin.principalRef,
            }
          : undefined,
      )
      if (result.info.role === "assistant" && result.info.error) {
        const message =
          "message" in result.info.error.data && typeof result.info.error.data.message === "string"
            ? result.info.error.data.message
            : result.info.error.name
        return yield* failRecoverable(nextSession.id, message, result.parts, entry)
      }
      const failed = result.parts.findLast((item) => item.type === "tool" && item.state.status === "error")
      if (failed?.type === "tool" && failed.state.status === "error") {
        return yield* failRecoverable(nextSession.id, failed.state.error ?? "unknown tool error", result.parts, entry)
      }
      return result.parts.findLast((item) => item.type === "text")?.text ?? ""
    })

    // Safe-boundary supervisory steering. This is materially different from
    // `background.extend`, which only queues a continuation behind the
    // child's whole turn: `ops.steer` durably admits trusted host input to
    // the child's SessionInput inbox in the host `steer` lane, so the worker
    // reorients at its next safe provider-cycle boundary instead of waiting
    // for a post-completion continuation cycle. It never creates a second
    // child Session or a duplicate execution generation.
    const steerChild = Effect.fn("SubagentDelegation.steerChild")(function* (prompt: string) {
      const steer = ops.steer
      if (typeof steer !== "function") {
        // Fail loudly: silently downgrading supervisor steering to a queued
        // background continuation would re-create "renamed Background" and
        // violate the architectural invariant.
        return yield* Effect.die(
          new Error(
            "Supervisor steering requires SessionPromptOps.steer, but the prompt control surface did not provide it. Refusing to downgrade supervisor steering to a queued background continuation.",
          ),
        )
      }
      const resolved = yield* ops.resolvePromptParts(prompt)
      const parts = [
        ...attachmentSnapshot.parts,
        ...resolved,
        { type: "text" as const, text: SUPERVISOR_WORKER_PROTOCOL },
      ]
      const steered = yield* steer.call(
        ops,
        {
          sessionID: nextSession.id,
          agent: next.name,
          model: {
            modelID: model.modelID,
            providerID: model.providerID,
            ...("accountID" in model && model.accountID ? { accountID: model.accountID } : {}),
          },
          variant: taskVariant,
          parts,
        },
        workerOrigin
          ? {
              source: SessionTurnProvenance.Source.OxpDelegation,
              ref: workerOrigin.invocationRef,
              principalRef: workerOrigin.principalRef,
            }
          : undefined,
      )
      if (steered.info.role === "assistant" && steered.info.error) {
        const message =
          "message" in steered.info.error.data && typeof steered.info.error.data.message === "string"
            ? steered.info.error.data.message
            : steered.info.error.name
        return yield* failRecoverable(nextSession.id, message, steered.parts, entry)
      }
      return steered.parts.findLast((item) => item.type === "text")?.text ?? ""
    })

    const childTail = Effect.fn("SubagentDelegation.childTail")(function* (sessionID: SessionID) {
      return yield* childTailText(sessions, sessionID)
    })

    const inject = Effect.fn("SubagentDelegation.injectBackgroundResult")(function* (
      state: "completed" | "error",
      text: string,
    ) {
      const currentParent = yield* sessions.get(context.parentSessionID)
      const currentRoot = yield* sessions
        .findMessage(context.parentSessionID, SessionTurnProvenance.isWorkerPromptTurn)
        .pipe(Effect.orDie)
      if (Option.isNone(currentRoot) || currentRoot.value.info.role !== "user") {
        yield* Effect.logWarning("dropping background task notification without a live worker root", {
          parentSessionID: context.parentSessionID,
          childSessionID: nextSession.id,
        })
        return
      }
      // Enrich the EXISTING completion/failure notification, not a second
      // model turn or an independent wake. The adapter derives the target from
      // our owned child and exact parent, then Core rechecks lineage.
      const feedbackNotice = entry === "task" && context.taskFeedbackAttention
        ? yield* context.taskFeedbackAttention(nextSession.id).pipe(
            Effect.map((attention) => renderTaskFeedbackAttention(String(nextSession.id), attention)),
            Effect.catch((error) => Effect.logWarning("Task feedback background attention unavailable", {
              childSessionID: nextSession.id,
              reason: String(error),
            }).pipe(Effect.as(""))),
            // The already-owned completion notification must survive a broken
            // optional SQL attention read. Do NOT convert interrupted work
            // into a success/empty notice.
            Effect.catchDefect((defect) => Effect.logWarning("Task feedback background attention defect", {
              childSessionID: nextSession.id,
              reason: String(defect),
            }).pipe(Effect.as(""))),
          )
        : ""
      yield* ops
        .prompt(
          {
            sessionID: context.parentSessionID,
            agent: currentParent.agent ?? context.parentAgent,
            variant: parentVariant,
            parts: [
              {
                type: "text",
                synthetic: true,
                text: renderOutput({
                  sessionID: nextSession.id,
                  state,
                  summary:
                    state === "completed"
                      ? `Background task completed: ${input.description}`
                      : `Background task failed: ${input.description}`,
                   text,
                 }) + feedbackNotice,
               },
            ],
          },
          {
            source: SessionTurnProvenance.Source.TaskSummary,
            sourceMessageID: currentRoot.value.info.id,
            ref: nextSession.id,
          },
        )
        .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
    })

    const notify = Effect.fn("SubagentDelegation.notifyBackgroundResult")(function* (jobID: string) {
      yield* background.wait({ id: jobID }).pipe(
        Effect.flatMap((result) =>
          Effect.gen(function* () {
            const completed = result.info
            if (!completed) return
            const latest = yield* background.get(jobID)
            const stillSameGeneration =
              completed.generation !== undefined && latest?.generation === completed.generation
            const backgroundAtDelivery = stillSameGeneration
              ? latest?.metadata?.background === true
              : completed.metadata?.background === true
            if (!backgroundAtDelivery) return
            if (completed.status === "completed") return yield* inject("completed", completed.output ?? "")
            if (completed.status === "error") return yield* inject("error", completed.error ?? "")
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
    })

    function backgroundResult(summary: string, text: string) {
      return {
        title: input.description,
        metadata: {
          ...metadata,
          background: true,
          jobId: nextSession.id,
        },
        output: renderOutput({
          sessionID: nextSession.id,
          state: "running",
          summary,
          text,
        }),
      }
    }

    const promotionMetadata = context.metadata({
      title: input.description,
      metadata: { ...metadata, background: true, jobId: nextSession.id },
    })

    let foregroundGroupRegistered = false
    // Host-authored, content-free result. A parent decision has NOT been
    // observed or answered; the same child generation remains alive detached.
    function parentDecisionYieldResult(signal: TaskForegroundGroup.Signal) {
      return {
        title: input.description,
        metadata: {
          ...metadata,
          background: true,
          jobId: nextSession.id,
          taskYield: "needs_parent",
          requestingChildSessionID: signal.childSessionID,
          questionReceiptID: signal.questionID,
        },
        output: renderOutput({
          sessionID: nextSession.id,
          state: "running",
          summary: "Foreground Task group cooperatively yielded for a parent decision",
          text: [
            "This is not a completed Task. The original child remains running in the background.",
            "A member of this same assistant tool-call group needs its parent to decide:",
            `task_id=${signal.childSessionID}, questionReceiptID=${signal.questionID}.`,
            "Read it with task_feedback(action=get,receiptId=<questionReceiptID>) and answer via task_feedback(action=answer,questionId,body).",
            'For an active running child, use task(task_id=<child-session-id>,mode="supervisor",prompt="Read task_feedback(action=replies) and continue") for safe-boundary steering, or reattach using task(task_id) without a prompt.',
            "Original foreground Task siblings in this group were cooperatively promoted when possible, not cancelled or restarted. Unrelated provider tool calls retain their own settlement behavior.",
          ].join("\n"),
        }),
      }
    }

    const waitForeground = Effect.fn("SubagentDelegation.waitForeground")(function* () {
      // Close the launch-vs-question race: a child might request a parent
      // decision before BackgroundJob.tryStart hands control to this wait.
      // waitForPromotion also observes an already-promoted job atomically.
      const groupSignal = foregroundGroup && foregroundGroupRegistered ? yield* foregroundGroup.current({
        parentSessionID: context.parentSessionID,
        assistantMessageID: context.assistantMessageID,
      }) : undefined
      if (groupSignal) {
        const running = yield* background.get(nextSession.id)
        if (running?.status === "running") {
          const promoted = yield* background.promote(nextSession.id)
          if (promoted?.metadata?.background === true) return parentDecisionYieldResult(groupSignal)
        }
      }
      const runCancel = yield* EffectBridge.make()
      // Once foreground Task cancellation begins, quiescing the owned child
      // Session is cleanup, not optional follow-up work. A parent runner
      // interruption may race the BackgroundJob cancelled notification; make
      // the child barrier uninterruptible so authority cannot return to the
      // parent while the child remains live.
      const cancel = ops.cancel(nextSession.id).pipe(Effect.uninterruptible)

      function onAbort() {
        runCancel.fork(cancel)
      }

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          context.abort.addEventListener("abort", onAbort)
          if (context.abort.aborted) onAbort()
        }),
        () =>
          Effect.gen(function* () {
            const result = yield* Effect.raceFirst(
              background.wait({ id: nextSession.id }).pipe(Effect.map((waited) => waited.info)),
              background.waitForPromotion(nextSession.id),
            )
            if (!result) return yield* Effect.fail(new Error(`Subagent job disappeared (task_id: ${nextSession.id}).`))
            if (result.metadata?.background === true) {
              const signal = foregroundGroup && foregroundGroupRegistered ? yield* foregroundGroup.current({
                parentSessionID: context.parentSessionID,
                assistantMessageID: context.assistantMessageID,
              }) : undefined
              return signal ? parentDecisionYieldResult(signal)
                : backgroundResult("Task moved to background", BACKGROUND_STARTED)
            }
            if (result.status === "error") return yield* Effect.fail(new Error(result.error ?? "Task failed"))
            if (result.status === "cancelled") {
              // Foreground Task cancellation owns child execution cancellation.
              // Do not rely on a model-tool AbortSignal side channel: callers
              // such as SessionPrompt may cancel the parent-owned BackgroundJob
              // directly, which wakes this wait as an ordinary cancelled state
              // rather than an Effect interruption. The delegation backend must
              // establish child Session quiescence before reporting settlement.
              yield* cancel
              const tail = yield* childTail(nextSession.id)
              const partial = tail ? `\n\nPartial progress before cancellation:\n${tail}` : ""
              return yield* Effect.fail(
                new Error(`Task cancelled (task_id: ${nextSession.id}).${partial}\n\n${resumeHint(nextSession.id, entry)}`),
              )
            }
            return {
              title: input.description,
              metadata: { ...metadata, background: false },
              output: renderOutput({ sessionID: nextSession.id, state: "completed", text: result.output ?? "" }),
            }
          }),
        (_, exit) =>
          Effect.gen(function* () {
            if (Exit.hasInterrupts(exit))
              yield* Effect.all([cancel, background.cancel(nextSession.id)], { discard: true })
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                context.abort.removeEventListener("abort", onAbort)
              }),
            ),
          ),
      )
    })

    const runOwnedTask = Effect.gen(function* () {
    const existingJob = yield* background.get(nextSession.id)
    if (existingJob?.status === "running") {
      if (existingJob.type !== ID) {
        return yield* Effect.fail(
          new Error(`Task session ${nextSession.id} is owned by running ${existingJob.type} job.`),
        )
      }

      if (runInBackground) {
        const detached =
          existingJob.metadata?.background === true ? existingJob : yield* background.promote(nextSession.id)
        if (detached?.status === "running") {
          if (isSupervisor) {
            // Adopt (or re-affirm) supervision of the running worker without
            // restarting it. A prompt-bearing supervisor call is genuine
            // safe-boundary steering (ops.steer), NOT a queued continuation,
            // and never starts a new execution generation.
            yield* establishSupervision()
            if (!promptText) return backgroundResult("Worker adopted into supervision", SUPERVISOR_STARTED)
            yield* steerChild(promptText)
            return backgroundResult("Supervised worker steered", SUPERVISOR_UPDATED)
          } else {
            // mode:"background" on an existing running worker relinquishes
            // supervision (if any) while leaving the worker detached. Its
            // queued-continuation semantics stay EXACTLY as they were.
            yield* relinquishSupervision()
            if (!promptText) return backgroundResult("Task running in background", BACKGROUND_STARTED)
            const extended = yield* background.extend({
              id: nextSession.id,
              run: runTask(promptText).pipe(Effect.onInterrupt(() => ops.cancel(nextSession.id))),
            })
            if (extended) return backgroundResult("Background task updated", BACKGROUND_UPDATED)
          }
        }
      } else {
        const attached = yield* background.foreground(nextSession.id, promotionMetadata)
        if (attached?.status === "running") {
          // Supervisor -> foreground attaches without restart and drops the
          // active supervisory relationship.
          yield* relinquishSupervision()
          if (!promptText) return yield* waitForeground()
          const extended = yield* background.extend({
            id: nextSession.id,
            run: runTask(promptText).pipe(Effect.onInterrupt(() => ops.cancel(nextSession.id))),
          })
          if (extended) return yield* waitForeground()
        }
      }
    }

    if (!promptText) {
      const previous = yield* background.get(nextSession.id)
      if (previous?.status === "completed") {
        if (previous.metadata?.background === true) yield* background.foreground(nextSession.id)
        if (isSupervisor) yield* establishSupervision()
        else yield* relinquishSupervision()
        return {
          title: input.description,
          metadata: { ...metadata, background: false },
          output: renderOutput({ sessionID: nextSession.id, state: "completed", text: previous.output ?? "" }),
        }
      }
      if (previous?.status === "error") {
        if (previous.metadata?.background === true) yield* background.foreground(nextSession.id)
        if (!isSupervisor) yield* relinquishSupervision()
        return yield* Effect.fail(new Error(previous.error ?? "Task failed"))
      }
      return yield* Effect.fail(
        new Error(
          input.taskID
            ? `Task ${nextSession.id} is not currently running; provide prompt to continue that child session.`
            : "prompt is required when starting a new subagent task.",
        ),
      )
    }

    const runPrompt = () => runTask(promptText).pipe(Effect.onInterrupt(() => ops.cancel(nextSession.id)))
    while (true) {
      const attempt = yield* background.tryStart({
        id: nextSession.id,
        type: ID,
        title: input.description,
        metadata,
        onPromote: promotionMetadata,
        continueOnFailure: true,
        run: runPrompt(),
      })
      if (attempt.started) {
        yield* notify(attempt.info.id)
        if (isSupervisor) {
          yield* establishSupervision()
          return backgroundResult("Supervised worker started", SUPERVISOR_STARTED)
        }
        if (runInBackground) {
          yield* relinquishSupervision()
          return backgroundResult("Background task started", BACKGROUND_STARTED)
        }
        return yield* waitForeground()
      }
      if (attempt.info.type !== ID) {
        return yield* Effect.fail(
          new Error(`Task session ${nextSession.id} is owned by running ${attempt.info.type} job.`),
        )
      }

      if (runInBackground) {
        const detached =
          attempt.info.metadata?.background === true ? attempt.info : yield* background.promote(nextSession.id)
        if (detached?.status !== "running") continue
        if (isSupervisor) {
          // The child is already running, so a prompt-bearing supervisor call
          // is safe-boundary steering, not a queued continuation.
          yield* establishSupervision()
          yield* steerChild(promptText)
          return backgroundResult("Supervised worker steered", SUPERVISOR_UPDATED)
        }
        yield* relinquishSupervision()
        if (yield* background.extend({ id: nextSession.id, run: runPrompt() })) {
          return backgroundResult("Background task updated", BACKGROUND_UPDATED)
        }
        continue
      }

      const attached = yield* background.foreground(nextSession.id, promotionMetadata)
      if (attached?.status !== "running") continue
      if (yield* background.extend({ id: nextSession.id, run: runPrompt() })) {
        return yield* waitForeground()
      }
    }
    })
    if (!foregroundGroup) return yield* runOwnedTask
    // Register BEFORE launching the child to close the question-before-wait
    // race. Release registration with structured Effect finalization, not a
    // Promise finally; provider-cancellation still owns child quiescence.
    return yield* Effect.acquireUseRelease(
      foregroundGroup.register({
        parentSessionID: context.parentSessionID,
        assistantMessageID: context.assistantMessageID,
        childSessionID: nextSession.id,
        promote: () => background.promote(nextSession.id).pipe(
          Effect.map((job) => job?.status === "running" && job.metadata?.background === true),
        ),
      }),
      (token) => Effect.gen(function* () {
        if (token === undefined) {
          return yield* Effect.fail(new Error(
            "Foreground Task could not acquire its parent tool-call group membership; the child was NOT started. Retry after the competing Task settles or explicitly choose background/supervisor mode.",
          ))
        }
        foregroundGroupRegistered = true
        return yield* runOwnedTask
      }),
      (token) => token === undefined ? Effect.void : foregroundGroup.unregister(token),
    )
  })

  const execute: Interface["execute"] = (input, context) => run(input, context, "task")

  const executeSpecialAgent: Interface["executeSpecialAgent"] = (input, context) =>
    run(
      {
        description: input.description,
        prompt: input.prompt,
        subagentType: input.agent,
        taskID: input.taskID,
        mode: "background",
      },
      context,
      "special-agent",
    )

  return { execute, executeSpecialAgent } satisfies Interface
})

export * as SubagentDelegation from "./subagent-delegation"
