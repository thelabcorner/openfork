import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { SessionTurnProvenance as SharedTurnProvenance } from "@opencode-ai/schema/session-turn-provenance"
import { ProviderRouteIntent } from "@opencode-ai/schema/model-select/provider-route-intent"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { titleBaseModel } from "./title-base-model"
import {
  ModelRef,
  PromptInput,
  type HostPromptProvenance,
  type SessionPromptOps,
  type UserActionPromptProvenance,
} from "./prompt-contract"
export {
  ModelRef,
  PromptInput,
  type HostPromptProvenance,
  type SessionPromptOps,
  type UserActionPromptProvenance,
} from "./prompt-contract"
import { MessageV2 } from "./message-v2"
import { SessionRevert } from "./revert"
import { TurnCheckpoint } from "./checkpoint"
import { Session } from "./session"
import { resumeHasUnfinishedTurn } from "./resume-recovery"
import { SwarmV2 } from "@opencode-ai/core/swarm"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"

import { type ModelMessage, type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import { MAX_STEPS_PROMPT } from "@opencode-ai/core/session/runner/max-steps"
import { ToolRegistry } from "@/tool/registry"
import { ToolInterrupt } from "@/tool/interrupt"
import { Snapshot } from "@/snapshot"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigExperimental } from "@opencode-ai/core/config/experimental"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionProcessor } from "./processor"
import type { WorkerSupervisionContext } from "@/supervision/runtime-graph"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { makeSupervisionDispatchFence, type SupervisionDispatchRefused } from "@/supervision/dispatch-fence"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import * as TaskAvailability from "./task-availability"
import { BackgroundJob } from "@/background/job"
import { SessionStatus } from "./status"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { LLM } from "./llm"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "@/tool/shell/id"
import { ShellLaunch } from "@/tool/shell/launch"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { SessionIngress, formatMonitorEvents, interactionGate } from "./ingress"
import { Question } from "@/question"
import { decodeDataUrl } from "@/util/data-url"
import { isAmbiguousTsPath, resolveAttachmentMime } from "@/util/media"
import { remuxMpegTransportStream } from "@/exchange/media-preview"
import {
  Cause,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Option,
  Scope,
  Context,
  Schema,
  Types,
} from "effect"
import { InstanceState } from "@/effect/instance-state"
import * as SubagentDelegation from "./subagent-delegation"
import { SessionRunState } from "./run-state"
import { SessionOperatorRecovery } from "./operator-stop"
import { requireResumeReady } from "./resume-recovery"
import { DelegatedWorkerPolicy } from "./delegated-worker-policy"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { userChildEnvironment } from "@/util/javascript-runtime"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventV2 } from "@opencode-ai/core/event"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { ProviderRouteResolution } from "@opencode-ai/core/provider-route-resolution"
import { ProviderRoute } from "@opencode-ai/core/provider-route"
import { MaintenanceRoute } from "./maintenance-route"
import type { UsageRouteAttribution } from "@opencode-ai/core/usage/route-attribution"
import { eq } from "drizzle-orm"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionInput } from "@opencode-ai/core/session/input"
import { SessionLimitRecovery } from "@opencode-ai/core/session/limit-recovery"
import { retireSpecificRecoveryContinuation } from "./limit-recovery-retirement"
import { SessionAttachment } from "@opencode-ai/core/session/attachment"
import type { SessionAttachment as SessionAttachmentContract } from "@opencode-ai/schema/session-attachment"
type SessionAttachmentOrigin = SessionAttachmentContract.Origin
import { SessionLimitRecovery as SessionLimitRecoveryContract } from "@opencode-ai/schema/session-limit-recovery"
import { SessionMessage as CurrentSessionMessage } from "@opencode-ai/core/session/message"
import { SessionSchema as CoreSessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTitle } from "@opencode-ai/core/session/title"
import { SessionReminders } from "./reminders"
import { SessionTools } from "./tools"
import { TaskForegroundGroup } from "./task-foreground-group"
import { LLMEvent, LLMResponse, type ToolResultValue } from "@opencode-ai/llm"
import { SpadSupervisor } from "./spad/supervisor"
import { makeTurnPolicy } from "./spad/intent"
import { GoalContext } from "@opencode-ai/core/goal/context"
import { Goal } from "@opencode-ai/core/goal"
import { GoalProjection } from "@opencode-ai/core/goal/projection"
import { SessionTodoProjection } from "@opencode-ai/core/session/todo-projection"
import { SessionTodoRepository } from "@opencode-ai/core/session/todo-repository"
import { GoalAutomation } from "@opencode-ai/core/goal/automation"
import { GoalAuditor } from "@opencode-ai/core/goal/auditor"
import { makeRuntime as makeGoalAuditorRuntime } from "@/goal/auditor-runtime"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import {
  collectUntilTerminalTool,
  generateAdaptive,
  runTerminalCompletionWithTranscript,
  terminalCompletionAccepted,
  withSpecialAgentTimeout,
} from "@opencode-ai/core/special-agent-completion"
import { type ToolChoiceCapabilityIdentity } from "@opencode-ai/core/tool-choice-compatibility"
import { appendModelCompletionRepair } from "@/special-agent/model-message-bridge"
import { Usage as UsageAnalytics } from "@/usage/usage"
import * as MaintenanceUsage from "@/usage/maintenance"
import { SpadAuditor } from "@opencode-ai/core/spad-auditor"
import { SpecialAgentSession } from "@opencode-ai/core/special-agent-session"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { ScheduledTaskProvenance } from "@opencode-ai/core/scheduled-task/provenance"
import { makeV1SpecialAgentAnchor } from "@/special-agent/v1-anchor"
import { requiresAccountBackedHostedRoute } from "@/special-agent/hosted-route-policy"
import * as GoalAuditContext from "./goal-audit-context"
import {
  nextProviderTimeoutContinuationAttempt,
  PROVIDER_TIMEOUT_CONTINUATION_PROMPT,
} from "./provider-timeout-continuation"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const decodeMessageInfo = Schema.decodeUnknownExit(SessionV1.Info)
const decodeMessagePart = Schema.decodeUnknownExit(SessionV1.Part)
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024

const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

// Persisted as a host-owned synthetic turn when a generation is an automatic
// continuation of one that ended with finish "unknown" — the provider stream
// dropped before a stop reason. Without this the model is asked to produce
// another assistant turn with no new input, which it experiences as a
// blank/phantom user message.
const UNKNOWN_FINISH_CONTINUATION_PROMPT = `[AUTOMATIC CONTINUATION ΓÇö system, not the user] Your previous response was cut off mid-stream: the provider connection dropped before a completion signal arrived (finish reason "unknown"). Nothing new was asked and there is no new user request. Resume exactly where you stopped: continue the same task or sentence WITHOUT repeating output you already produced, without apologizing, and without asking the user anything. If you genuinely cannot continue, state in one short line what you were doing, then immediately proceed with the next concrete step.`

// Goal reservation ids are globally unique durable cursors. Deriving V1 ids
// from that cursor gives continuation publication a stable identity across
// process crashes without pushing V1-specific identifiers into GoalAutomation.
function goalContinuationMessageID(reservationID: string, resetBoundaryID?: MessageID) {
  return MessageID.make(
    resetBoundaryID
      ? `msg_goal_continuation_${reservationID}_after_${resetBoundaryID}`
      : `msg_goal_continuation_${reservationID}`,
  )
}

function goalContinuationPartID(reservationID: string, resetBoundaryID?: MessageID) {
  return PartID.make(
    resetBoundaryID
      ? `prt_goal_continuation_${reservationID}_after_${resetBoundaryID}`
      : `prt_goal_continuation_${reservationID}`,
  )
}

function visibleWorkerPromptText(message: SessionV1.WithParts | undefined) {
  if (!message || !SessionTurnProvenance.isWorkerPromptTurn(message)) return ""
  return visiblePromptText(message)
}

function visiblePromptText(message: SessionV1.WithParts) {
  return message.parts
    .filter((part): part is SessionV1.TextPart => part.type === "text" && part.synthetic !== true)
    .map((part) => part.text)
    .join("\n")
}

function truncateTitleContext(value: string, maxChars: number) {
  if (value.length <= maxChars) return value
  if (maxChars <= 64) return value.slice(0, maxChars)
  const marker = "\n...[truncated]...\n"
  const remaining = Math.max(0, maxChars - marker.length)
  const head = Math.ceil(remaining * 0.55)
  return `${value.slice(0, head)}${marker}${value.slice(value.length - (remaining - head))}`
}

/**
 * V1 adapter for the shared title-context semantics used by Core: compacted
 * history wins over raw replay, only semantic conversational content is
 * rendered, and the opening worker root is pinned only when no compaction
 * summary supersedes it. The provider receives this bounded transcript as data,
 * never the session's raw tool/protocol history.
 */
export function assembleV1TitleContext(messages: readonly SessionV1.WithParts[]) {
  const maxChars = SessionTitle.MAX_TITLE_CONTEXT_CHARS
  const maxBlockChars = maxChars
  const latestCompaction = messages.findLastIndex((message) => message.parts.some((part) => part.type === "compaction"))
  const floor = latestCompaction >= 0 ? latestCompaction : 0
  const blocks: Array<{ index: number; text: string }> = []

  for (let index = floor; index < messages.length; index++) {
    const message = messages[index]!
    let text = ""
    if (message.info.role === "assistant") {
      const body = message.parts
        .filter((part): part is SessionV1.TextPart => part.type === "text" && part.text.trim().length > 0)
        .map((part) => part.text)
        .join("\n")
      if (body) text = `<assistant>\n${body}\n</assistant>`
    } else {
      const kind = SessionTurnProvenance.semanticKind(message)
      if (kind === "compaction") {
        text =
          "<conversation-summary>\nPrevious conversation compacted; the following assistant summary is authoritative.\n</conversation-summary>"
      } else if (kind === "user" || kind === "shell") {
        const body = message.parts
          .flatMap((part) => {
            if (part.type === "text" && part.ignored !== true && (kind === "shell" || part.synthetic !== true))
              return [part.text]
            if (part.type === "subtask") return [part.prompt]
            return []
          })
          .filter((part) => part.trim().length > 0)
          .join("\n")
        if (body) text = `<${kind}>\n${body}\n</${kind}>`
      }
    }
    if (text) blocks.push({ index, text: truncateTitleContext(text, maxBlockChars) })
  }

  const selected = new Map<number, string>()
  let chars = 0
  const add = (block: { index: number; text: string } | undefined) => {
    if (!block || selected.has(block.index)) return
    const separator = selected.size > 0 ? 2 : 0
    const remaining = maxChars - chars - separator
    if (remaining <= 0) return
    const text = truncateTitleContext(block.text, remaining)
    if (!text) return
    selected.set(block.index, text)
    chars += text.length + separator
  }

  if (latestCompaction >= 0) add(blocks.find((block) => block.index === latestCompaction))
  else {
    const opening = messages.findIndex(SessionTurnProvenance.isWorkerPromptTurn)
    add(blocks.find((block) => block.index === opening))
  }
  for (let index = blocks.length - 1; index >= 0; index--) add(blocks[index])
  return [...selected.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, text]) => text)
    .join("\n\n")
}

function mcpResourceBase64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatMcpResourceBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

/**
 * Classify the semantic origin of a durable V1 file part at the trusted
 * admission boundary. Only an inline `data:` payload with a non-resource source
 * is a genuine user upload; `file://` references, MCP resources, and
 * Read-tool-derived output are never handoff-eligible.
 */
function classifyUploadOrigin(part: SessionV1.FilePartInput): SessionAttachmentOrigin {
  if (part.source?.type === "resource") return "mcp-resource"
  if (part.source?.type === "file" || part.source?.type === "symbol") return "workspace-file"
  if (part.url.startsWith("data:")) return "user-upload"
  if (part.url.startsWith("file:")) return "workspace-file"
  return "legacy-unknown"
}

/** Extract raw bytes from an inline data URL, or undefined when not inline bytes. */
function inlineUploadBytes(url: string): Uint8Array | undefined {
  if (!url.startsWith("data:")) return undefined
  const idx = url.indexOf(",")
  if (idx === -1) return undefined
  const head = url.slice(0, idx)
  const body = url.slice(idx + 1)
  if (head.includes(";base64")) return Uint8Array.from(Buffer.from(body, "base64"))
  return Uint8Array.from(Buffer.from(decodeURIComponent(body), "utf8"))
}

function isOrphanedInterruptedTool(part: SessionV1.ToolPart) {
  // cleanup() marks abandoned tool_use blocks this way after retries/aborts.
  // They are not pending work and must not trigger an assistant-prefill request.
  return part.state.status === "error" && part.state.metadata?.interrupted === true
}

export interface Interface {
  /**
   * Explicit execution abort. Any autonomous Goal cursor is invalidated so an
   * operator stop cannot be resurrected by an unrelated later wake.
   */
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * Suspend execution while preserving Goal intent. The exact claimed
   * continuation is requeued after the runner reaches quiescence so resume can
   * reclaim it without inventing a new Goal cycle.
   */
  readonly pause: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * Explicit Resume only starts a runner if durable work is actually pending.
   * The pause bit is a distinct durable control decision; unpausing an empty
   * or already-settled conversation must not manufacture another provider turn.
   */
  readonly resumeWakeNeeded: (sessionID: SessionID) => Effect.Effect<boolean>
  /**
   * Strict preflight for operations such as command expansion and shell input
   * that have authority beyond admitting a conversational turn.
   */
  readonly assertUserPromptable: (sessionID: SessionID) => Effect.Effect<Session.Info, HostOwnedSessionError>
  /**
   * Ordinary interactive prompt preflight. Unlike assertUserPromptable, this
   * admits well-formed root and nested delegated workers for conversational user turns
   * while preserving the producer-owned aggregate boundary.
   */
  readonly assertInteractiveUserPromptable: (sessionID: SessionID) => Effect.Effect<Session.Info, HostOwnedSessionError>
  /**
   * Canonical Goal verification ingress. Durably records the audit request,
   * interrupts active worker/tool execution to a finalized idle state, then
   * launches the independent auditor immediately.
   */
  readonly requestGoalAudit: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * Startup/periodic recovery of an already-durable audit request. Unlike
   * explicit user verification, this MUST NOT reset its reservation/lineage.
   */
  readonly recoverGoalAudit: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (
    input: PromptInput,
  ) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError>
  /** Alias of canonical prompt ingress; delegated workers retain their protected selection. */
  readonly interactivePrompt: (
    input: PromptInput,
  ) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError>
  /**
   * Trusted first-party user action. Public clients cannot choose provenance;
   * domain handlers use this seam for durable user-owned actions whose semantic
   * source is more precise than an ordinary typed prompt.
   */
  readonly userActionPrompt: (
    input: PromptInput,
    provenance: UserActionPromptProvenance,
  ) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError>
  /**
   * Host-origin prompt used by host-driven runners (Goal continuation, scheduled
   * tasks). It is not a synthetic user keystroke: it must not supersede
   * autonomous reservations, and host-owned child Sessions are rejected.
   */
  readonly hostPrompt: (
    input: PromptInput,
    provenance?: HostPromptProvenance,
  ) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError>
  /**
   * Admit an agent-sent Goal instruction into a target Session as a trusted
   * `agent.goal-instruction` host turn. The sender is durable correlation
   * `ref` and `actor`; the recipient's worker sees it as a delegated agent
   * authority, never as a human turn.
   */
  readonly agentGoalInstruction: (input: {
    readonly sessionInputID: string
    readonly targetSessionID: SessionID
    readonly senderSessionID: SessionID
    readonly instruction: string
  }) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError>
  /**
   * Trusted current-model Synthetic ingress for first-party host producers.
   * This is deliberately not exposed through the public prompt payload: typed
   * origin/delegation remains host-owned and the durable SessionInput row is the
   * sole wake source consumed by the mature V1 runtime adapter.
   */
  readonly admitSynthetic: (
    input: SessionInput.SyntheticAdmission & { readonly resume?: boolean },
  ) => Effect.Effect<SessionInput.Entry, HostOwnedSessionError>
  /**
   * Safe-boundary supervisory steering for a running host-owned worker Session.
   * Durably admits trusted host input into the child's `host`+`steer`
   * SessionInput lane. Healthy in-flight work consumes it at the next provider
   * cycle; unproven retry recovery is execution-only preempted and replaced.
   * Never creates a second Session and never aborts an ordinary first attempt.
   */
  readonly steer: (
    input: {
      sessionID: SessionID
      agent?: string
      model?: ModelRef
      variant?: string
      parts: PromptInput["parts"]
    },
    provenance?: HostPromptProvenance,
  ) => Effect.Effect<SessionV1.WithParts, HostOwnedSessionError>
  /**
   * Switch an exact live provider attempt to a new model. This admits a durable
   * host Synthetic continuation before generation-fenced cancellation; tools
   * and compaction are rejected by the telemetry owner.
   */
  readonly switchModel: (input: {
    sessionID: SessionID
    assistantMessageID: string
    requestSentAt: number
    model: { providerID: string; modelID: string; accountID?: string; variant?: string }
  }) => Effect.Effect<boolean>
  readonly loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
  readonly retireLimitRecoveryContinuations: (sessionID: SessionID) => Effect.Effect<void>
  readonly shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError | HostOwnedSessionError>
  readonly command: (
    input: CommandInput,
  ) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
  /** Generates a fresh title from the session's conversation; returns the title or undefined when nothing usable is produced. */
  readonly regenerateTitle: (input: {
    sessionID: SessionID
    model?: ModelV2.Ref
    prompt?: string
  }) => Effect.Effect<string | undefined>
}

export class HostOwnedSessionError extends Schema.TaggedErrorClass<HostOwnedSessionError>()(
  "SessionPrompt.HostOwnedSessionError",
  {
    sessionID: SessionID,
    parentID: SessionID,
    kind: Schema.Union([
      Schema.Literal("child"),
      Schema.Literal("scheduled_task"),
      Schema.Literal("delegated_worker"),
      Schema.Literal("special_agent"),
      SpecialAgentSession.Kind,
    ]),
  },
) {}

type DrainHistory = Effect.Success<ReturnType<typeof MessageV2.makeDrainHistory>>
type DrainHistoryError =
  ReturnType<DrainHistory["history"]> extends Effect.Effect<any, infer E, any> ? E : never
type RunLoopError = DrainHistoryError | SupervisionRepository.RepositoryError | SupervisionDispatchRefused

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const telemetry = yield* SessionTelemetry.Service
    const sessions = yield* Session.Service
    const swarms = yield* SwarmV2.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const providerRoutes = yield* ProviderRoute.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const fsys = yield* FSUtil.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    // Bridge captures for SessionTools.resolve. That function runs with its
    // *caller's* context, and LayerNode.compile wires node deps with
    // Layer.provide — provided, never merged into the compiled output. A service
    // that is only listed in a node's deps therefore resolves during layer
    // construction and then fails at method-call time with "Service not found".
    // Every service resolve() yields must be captured here and re-provided at the
    // resolve() call site below.
    const interrupt = yield* ToolInterrupt.Service
    const snapshot = yield* Snapshot.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const executionOwner = yield* SessionExecutionOwner.Service
    const supervisionRepository = yield* SupervisionRepository.Service
    const operatorRecovery = yield* SessionOperatorRecovery.Service
    const revert = yield* SessionRevert.Service
    const turnCheckpoint = yield* TurnCheckpoint.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const usageAnalytics = yield* UsageAnalytics.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const ingress = yield* SessionIngress.Service
    const question = yield* Question.Service
    const goalContext = yield* GoalContext.Service
    const goals = yield* Goal.Service
    const goalAutomation = yield* GoalAutomation.Service
    const locations = yield* LocationServiceMap.Service
    const database = yield* Database.Service
    const subagentDelegation = yield* SubagentDelegation.make
    const specialAgents = yield* SpecialAgentSession.Service
    const { db } = database
    const titleLocks = KeyedMutex.makeUnsafe<SessionID>()
    const clearLimitRecovery = Effect.fn("SessionPrompt.clearLimitRecovery")(function* (
      sessionID: SessionID,
      generation: number,
    ) {
      const cleared = yield* SessionLimitRecovery.cancel(db, { sessionID, generation })
      if (cleared) yield* events.publish(SessionLimitRecoveryContract.Cleared, { sessionID, generation })
      return cleared
    })

    const retireLimitRecoveryContinuations = Effect.fn("SessionPrompt.retireLimitRecoveryContinuations")(function* (
      messages: readonly SessionV1.WithParts[],
    ) {
      yield* Effect.forEach(
        messages,
        (message) => {
          if (message.info.role !== "user") return Effect.void
          const provenance = message.info.provenance
          if (
            provenance?.owner !== "host" ||
            provenance.source !== SessionTurnProvenance.Source.RecoveryContinuation ||
            provenance.lifetime === "historical"
          )
            return Effect.void
          // Recovery continuations are structural provider-user boundaries only
          // while their retry chain is active. Once the chain settles, keeping
          // them active would permanently outrank user messages that were
          // already queued before the original limit stop (their timestamps are
          // necessarily older). Historical lifetime preserves transcript/model
          // context while removing those turns from active-user selection.
          return sessions.updateMessage({
            ...message.info,
            provenance: { ...provenance, lifetime: "historical" as const },
          })
        },
        { concurrency: 4, discard: true },
      )
    })

    const retireCurrentLimitRecoveryContinuations = Effect.fn("SessionPrompt.retireCurrentLimitRecoveryContinuations")(
      function* (sessionID: SessionID) {
        yield* retireLimitRecoveryContinuations(yield* sessions.messages({ sessionID }).pipe(Effect.orDie))
      },
    )

    const clearCurrentLimitRecovery = Effect.fn("SessionPrompt.clearCurrentLimitRecovery")(function* (
      sessionID: SessionID,
    ) {
      const recovery = yield* SessionLimitRecovery.get(db, sessionID)
      if (!recovery) return false
      // A concurrent replacement can advance the recovery generation after
      // our read. Retire only the exact old continuation and only after the
      // generation-fenced cancel succeeds; otherwise leave the newer chain.
      const cleared = yield* clearLimitRecovery(sessionID, recovery.generation)
      if (!cleared) return false
      yield* retireSpecificRecoveryContinuation(sessions, sessionID, recovery.continuationID).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("cleared recovery but structural continuation retirement needs repair", {
            sessionID, generation: recovery.generation, cause,
          }).pipe(Effect.as(false)),
        ),
      )
      return true
    })

    const usageRoute = (
      route?: ProviderRouteResolution.RouteAttribution,
    ): UsageRouteAttribution.Committed | undefined => {
      if (!route) return undefined
      return route.routeKind === "account"
        ? { routeKind: "account", accountID: route.accountID! }
        : { routeKind: "public" }
    }

    type MaintenanceModelResolution = {
      readonly model: Provider.Model
      readonly route?: UsageRouteAttribution.Committed
    }

    /**
     * Recover the parent Session's committed route attribution for one provider.
     *
     * Maintenance and recovery entry points (manual retitle, Goal audit
     * recovery) restart outside the primary turn and therefore have no in-flight
     * routed result. They must inherit the exact committed route generation
     * rather than resolving a transient route or falling back to ambient
     * provider auth, which is how a hosted Session ends up on the Public free
     * tier it does not own.
     */
    const committedRouteAttribution = (input: {
      sessionID: CoreSessionSchema.ID
      providerID: ProviderV2.ID
    }) => MaintenanceRoute.accountAttributionFromBinding(providerRoutes, input)

    const resolveMaintenanceModel = Effect.fn("SessionPrompt.resolveMaintenanceModel")(function* (input: {
      sessionID: SessionID
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
      accountID?: string
      routeIntent?: ProviderRouteIntent.Info
      explicitAccount?: boolean
      /**
       * Explicitly configured maintenance models may own a distinct provider
       * route. Automatic/same-policy fallbacks must inherit the parent route.
       */
      explicitOverride?: boolean
      route?: ProviderRouteResolution.RouteAttribution
    }) {
      return yield* MaintenanceRoute.resolveMaintenanceModel(provider, Provider.isHostedZenProvider, {
        sessionID: CoreSessionSchema.ID.make(input.sessionID),
        providerID: input.providerID,
        modelID: input.modelID,
        ...(input.accountID ? { accountID: input.accountID } : {}),
        ...(input.routeIntent ? { routeIntent: input.routeIntent } : {}),
        ...(input.explicitAccount ? { explicitAccount: true } : {}),
        ...(input.explicitOverride ? { explicitOverride: true } : {}),
        ...(input.route ? { route: input.route } : {}),
      })
    })
    // Throttle for the end-of-turn compaction.prune maintenance fork below.
    // prune re-scans the session's full message history on every turn; with
    // several concurrent sessions on long histories that is a repeated
    // synchronous-DB tax on the shared connection. prune is idempotent
    // maintenance (it only marks already-completed tool parts), so running it
    // at most once per minute per session loses nothing — the next turn's
    // prune observes whatever this one would have.
    const PRUNE_MIN_INTERVAL_MS = 60_000
    const lastPruneAt = new Map<string, number>()
    const maybePrune = (sessionID: SessionID) => {
      const now = Date.now()
      if (now - (lastPruneAt.get(sessionID) ?? 0) < PRUNE_MIN_INTERVAL_MS) return Effect.void
      lastPruneAt.set(sessionID, now)
      if (lastPruneAt.size > 1000) {
        for (const [key, at] of lastPruneAt) {
          if (now - at > PRUNE_MIN_INTERVAL_MS * 2) lastPruneAt.delete(key)
        }
      }
      return compaction.prune({ sessionID })
    }
    let dispatchFn: SessionPromptOps["dispatch"] | undefined
    let steerFn: SessionPromptOps["steer"] | undefined
    const ops: () => Effect.Effect<SessionPromptOps> = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        // Task/subagent dispatch is a trusted host capability. It may drive an
        // ordinary child Session, but the dedicated Goal Auditor runtime remains
        // the sole execution owner of goal_auditor children.
        // Errors are part of the contract: image normalization, host admission,
        // and execution-ownership contention are recoverable domain outcomes.
        prompt: hostPrompt,
        dispatch: ((input: PromptInput, options?: { wait?: boolean; provenance?: HostPromptProvenance }) =>
          dispatchFn
            ? dispatchFn(input, options)
            : Effect.die(new Error("dispatch not initialized"))),
        // Safe-boundary supervisory steering. Unlike dispatch's `prompt` lane,
        // this admits into the durable trusted host+steer SessionInput lane so a
        // running child promotes it at its next provider-cycle boundary instead
        // of waiting for the whole child turn to terminate.
        steer: ((
          input: {
            sessionID: SessionID
            agent?: string
            model?: ModelRef
            variant?: string
            parts: PromptInput["parts"]
          },
          provenance?: HostPromptProvenance,
        ) =>
          steerFn
            ? steerFn(input, provenance)
            : Effect.die(new Error("steer not initialized"))),
        agentGoalInstruction,
      } satisfies SessionPromptOps
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel", { "session.id": sessionID })
      yield* compaction.cancelBackground({ sessionID })
      yield* state.cancel(sessionID)
      yield* goalAutomation.cancel(sessionID)
      yield* clearCurrentLimitRecovery(sessionID)
    })

    const pause = Effect.fn("SessionPrompt.pause")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("pause", { "session.id": sessionID })
      yield* compaction.cancelBackground({ sessionID })
      yield* state.cancel(sessionID)
      yield* goalAutomation.requeueClaim(sessionID)
      // Pause disarms autonomous and already-requested manual recovery without
      // throwing away the stopped turn. The user can later unpause and use
      // Resume Now; pausing must not silently destroy that option.
      const recovery = yield* SessionLimitRecovery.get(db, sessionID)
      if (recovery) {
        const suspended = yield* SessionLimitRecovery.suspendForPause(db, {
          sessionID, generation: recovery.generation,
        })
        if (suspended) yield* events.publish(SessionLimitRecoveryContract.Updated, { recovery: suspended })
      }
    })

    const resumeWakeNeeded = Effect.fn("SessionPrompt.resumeWakeNeeded")(function* (sessionID: SessionID) {
      // A pending lane was admitted durably while the Session was paused.
      // Checking its producer-owned index prevents a Resume button from
      // manufacturing a new turn in an otherwise settled conversation.
      if (yield* SessionInput.nextPendingLane(db, sessionID)) return true

      const recovery = yield* SessionLimitRecovery.get(db, sessionID)
      if (recovery) {
        const resetAt = recovery.resetAt === undefined ? undefined : DateTime.toEpochMillis(recovery.resetAt)
        const trusted = recovery.resetSource === "retry-after" || recovery.resetSource === "provider"
        if (recovery.manualResume ||
          (recovery.autoResume && trusted && resetAt !== undefined && resetAt <= Date.now())) return true
      }

      const goal = yield* goals.focusedLifecycle(sessionID)
      if (goal?.status === "active" || goal?.status === "verifying") return true

      // Manual Resume of an empty or fully answered Session changes the pause
      // state, but must not start another attempt (or trigger a bogus "No user
      // message found" failure). Limit the detail read to the latest message.
      const recent = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      const latest = recent[0]?.info
      return resumeHasUnfinishedTurn(latest)
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      const resolved = yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return []
          if (seen.has(name)) return []
          seen.add(name)

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            return found ? [{ type: "agent" as const, name: found.name }] : []
          }
          const stat = info.value
          return [
            {
              type: "file" as const,
              url: pathToFileURL(filepath).href,
              filename: name,
              mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
            },
          ]
        }),
        // Prompt templates are user-controlled; a generated template can
        // reference hundreds of paths. Preserve template order while bounding
        // filesystem/agent lookups per prompt.
        { concurrency: 8 },
      )
      parts.push(...resolved.flat())
      return parts
    })

    // Shared title-generation body, used by auto-title (ensureTitle) and the V1
    // regenerateTitle endpoint. Title style comes from a user-editable policy;
    // the host-owned protocol and generated_title tool remain authoritative.
    // Returns `undefined` when no valid structured artifact is committed, so the
    // caller keeps the existing title untouched.
    const generateTitleUnlocked = Effect.fn("SessionPrompt.generateTitleUnlocked")(function* (input: {
      sessionID: SessionID
      firstUser: SessionV1.WithParts
      context: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
      accountID?: string
      route?: ProviderRouteResolution.RouteAttribution
      model?: ModelV2.Ref
      previousTitle: string
      prompt?: string
      purpose: "initial" | "regenerate"
    }) {
      const firstInfo = input.firstUser.info
      if (firstInfo.role !== "user") return
      const ag = yield* agents.get("title")
      if (!ag) return
      const cfg = yield* config.get()
      const policySource =
        input.prompt?.trim() || cfg.title_prompt?.trim() || ag.prompt?.trim() || SessionTitle.DEFAULT_TITLE_PROMPT
      const toolChoiceIdentity = (model: Provider.Model): ToolChoiceCapabilityIdentity => ({
        providerID: model.providerID,
        modelID: model.id,
        apiNpm: model.api?.npm,
        apiURL: model.api?.url,
        apiID: model.api?.id,
      })
      // Model selection is user-owned. Choose one configured preference, or
      // exactly the model explicitly requested by the user for this operation.
      // Do not silently try another model after a failure or invalid capability.
      const resolve = (
        providerID: ProviderV2.ID,
        modelID: ModelV2.ID,
        accountID?: string,
        explicitAccount = false,
        explicitOverride = false,
        routeIntent?: ProviderRouteIntent.Info,
      ) =>
        resolveMaintenanceModel({
          sessionID: input.sessionID,
          providerID,
          modelID,
          ...(accountID ? { accountID } : {}),
          ...(routeIntent ? { routeIntent } : {}),
          ...(explicitAccount ? { explicitAccount: true } : {}),
          ...(explicitOverride ? { explicitOverride: true } : {}),
          ...(input.route ? { route: input.route } : {}),
        })
      // A configured `small_model` (Settings → Title model) is an explicit
      // user preference, not an automatic same-provider fallback: it may name
      // a different provider than the chat and must resolve through a
      // transient one-call route. Without `explicitOverride` the shared
      // maintenance owner skips any cross-provider candidate against the
      // parent's committed route and manual retitle always fails with
      // "unavailable" even though the model itself is fine.
      const configuredSmallRef =
        !input.model && !ag.model && cfg.small_model?.trim() && cfg.small_model.includes("/")
          ? Provider.parseModel(cfg.small_model.trim())
          : undefined
      const small =
        input.model || ag.model || configuredSmallRef
          ? undefined
          : yield* provider.getSmallModel(input.providerID)
      const chosen = input.model
        ? yield* resolve(
            input.model.providerID,
            input.model.id,
            input.model.accountID,
            input.model.accountID !== undefined,
            true,
            input.model.routeIntent,
          )
        : ag.model
          ? yield* resolve(
              ag.model.providerID,
              ag.model.modelID,
              ag.model.accountID,
              ag.model.accountID !== undefined,
              true,
            )
          : configuredSmallRef
            ? yield* resolve(
                configuredSmallRef.providerID,
                configuredSmallRef.modelID,
                configuredSmallRef.accountID,
                configuredSmallRef.accountID !== undefined,
                true,
              )
            : small
              ? yield* resolve(small.providerID, small.id)
              : yield* resolve(input.providerID, input.modelID)
      const toolCandidates = chosen?.model.capabilities.toolcall ? [chosen] : []
      yield* Effect.logInfo("title generation candidates", {
        sessionID: input.sessionID,
        candidates: toolCandidates.map((item) => `${item.model.providerID}/${item.model.id}`),
        skippedWithoutToolCalls: chosen && !chosen.model.capabilities.toolcall
          ? [`${chosen.model.providerID}/${chosen.model.id}`]
          : [],
        userSelected: input.model !== undefined,
      })
      const titleTranscriptID =
        toolCandidates.length === 0
          ? undefined
          : yield* specialAgents
              .provision({
                ownerKind: SpecialAgentSession.OWNER_SESSION,
                ownerID: input.sessionID,
                agent: "session_title",
                parentSessionID: input.sessionID,
                title: `Title · ${input.previousTitle}`,
              })
              .pipe(
                Effect.tapError((error) =>
                  Effect.logWarning("V1 title generation continuing without a durable transcript", {
                    sessionID: input.sessionID,
                    error: String(error),
                  }),
                ),
                Effect.catch(() => Effect.succeed(undefined)),
              )
      const conversation = assembleV1TitleContext(input.context)
      const titleRequestText = `<title-generation-context>\n${JSON.stringify({
        generationPurpose: input.purpose,
        currentTitle: input.previousTitle,
        sourceMessageID: firstInfo.id,
        conversation,
      })}\n</title-generation-context>`
      if (titleTranscriptID) {
        yield* specialAgents.publishPrompt({
          sessionID: titleTranscriptID,
          agent: "session_title",
          text: titleRequestText,
        })
      }
      for (const candidate of toolCandidates) {
        const mdl = candidate.model
        const candidateRoute = candidate.route
        // resolveMaintenanceModel already projects the secret-free committed
        // settlement attribution; do not re-project it.
        const candidateUsageRoute = candidateRoute
        const title = yield* Effect.gen(function* () {
          yield* Effect.logInfo("title model candidate starting", {
            sessionID: input.sessionID,
            providerID: mdl.providerID,
            modelID: mdl.id,
          })
          const policy = SessionTitle.renderLegacyPolicy(policySource, {
            previousTitle: input.previousTitle,
            conversation,
          })
          const titleAgent: Agent.Info = {
            ...ag,
            prompt: `${policy}\n\n${SessionTitle.PROTOCOL_PROMPT}`,
            // The title runtime supplies exactly one host-owned terminal tool.
            // Do not inherit the built-in title agent's wildcard tool denial or
            // the structured completion tool would be filtered before dispatch.
            permission: [],
          }
          const generatedTitleTool = tool({
            description:
              "Commit the final session title. This is the only valid successful completion for title generation. Supply only the title artifact; do not put explanations or reasoning in the title field. IMMEDIATELY END GENERATION after this tool call; do not reason, emit prose, or call another tool afterward.",
            inputSchema: jsonSchema({
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
              additionalProperties: false,
            }),
          })
          const baseMessages: ModelMessage[] = [{ role: "user" as const, content: titleRequestText }]
          const titleUser = makeV1SpecialAgentAnchor({
            sessionID: input.sessionID,
            agent: "session_title",
            model: {
              providerID: mdl.providerID,
              modelID: mdl.id,
              ...(candidateRoute?.routeKind === "account" ? { accountID: candidateRoute.accountID! } : {}),
            },
          })
          type TranscriptTurn = {
            readonly response: LLMResponse
            readonly publisher: ReturnType<SpecialAgentSession.Interface["publisher"]>
            readonly tokens: {
              readonly input: number
              readonly output: number
              readonly reasoning: number
              readonly cache: { readonly read: number; readonly write: number }
            }
          }
          const pendingTranscriptTurns = new Map<LLMResponse, TranscriptTurn>()
          const settleTranscriptTurn = Effect.fn("SessionPrompt.settleV1TitleTranscriptTurn")(function* (
            response: LLMResponse,
            toolResults: ReadonlyArray<{
              readonly id: string
              readonly name: string
              readonly result: ToolResultValue
            }> = [],
          ) {
            if (!titleTranscriptID) return
            const turn = pendingTranscriptTurns.get(response)
            if (!turn) return
            yield* specialAgents.settleTurn({
              sessionID: titleTranscriptID,
              publisher: turn.publisher,
              response,
              toolResults,
              tokens: turn.tokens,
            })
            pendingTranscriptTurns.delete(response)
          })
          const rejectPendingTranscriptTurns = Effect.fn("SessionPrompt.rejectV1TitleTranscriptTurns")(function* (
            reason: string,
          ) {
            for (const [response, turn] of pendingTranscriptTurns) {
              yield* specialAgents.rejectTurn({
                sessionID: titleTranscriptID!,
                publisher: turn.publisher,
                response,
                tokens: turn.tokens,
                reason,
              })
              pendingTranscriptTurns.delete(response)
            }
          })
          const settleAcceptedTerminal = (response: LLMResponse, call: LLMResponse["toolCalls"][number]) =>
            settleTranscriptTurn(
              response,
              response.toolCalls
                .filter((item) => item.providerExecuted !== true)
                .map((item) => ({
                  id: item.id,
                  name: item.name,
                  result:
                    item.id === call.id && item.name === call.name
                      ? ({
                          type: "text" as const,
                          value: terminalCompletionAccepted(SessionTitle.GENERATED_TITLE_TOOL),
                        } satisfies ToolResultValue)
                      : ({
                          type: "error" as const,
                          value: "Session title protocol rejected this extra tool call.",
                        } satisfies ToolResultValue),
                })),
            )
          const collect = (toolChoice: "required" | "auto", messages: ReadonlyArray<ModelMessage>) =>
            Effect.gen(function* () {
              yield* rejectPendingTranscriptTurns("Session title protocol rejected this provider turn.")
              const startedAt = Date.now()
              const request = {
                agentPrompt: titleAgent.prompt,
                messages,
                tool: SessionTitle.GENERATED_TITLE_TOOL,
                toolChoice,
              }
              const publisher = titleTranscriptID
                ? specialAgents.publisher({
                    sessionID: titleTranscriptID,
                    agent: "session_title",
                    model: ModelV2.Ref.make({
                      providerID: mdl.providerID,
                      id: mdl.id,
                      ...(candidateRoute?.routeKind === "account" ? { accountID: candidateRoute.accountID! } : {}),
                    }),
                  })
                : undefined
              if (publisher) publisher.setRequestSentAt(yield* DateTime.now)
              const stream = llm.stream({
                agent: titleAgent,
                user: titleUser,
                system: [],
                small: true,
                continuity: "isolated",
                tools: { [SessionTitle.GENERATED_TITLE_TOOL]: generatedTitleTool },
                toolChoice,
                model: mdl,
                sessionID: input.sessionID,
                ...(candidateUsageRoute ? { route: candidateUsageRoute } : {}),
                retries: 2,
                messages: [...messages],
              })
              const collected = collectUntilTerminalTool(
                publisher ? stream.pipe(Stream.tap((event) => publisher.publish(event))) : stream,
                SessionTitle.GENERATED_TITLE_TOOL,
              )
              const response = yield* publisher
                ? specialAgents.guardProviderTurn({ publisher, label: "Session title", effect: collected })
                : collected
              if (response) {
                yield* MaintenanceUsage.recordResponse({
                  usage: usageAnalytics,
                  agent: "title",
                  model: mdl,
                  ...(candidateUsageRoute ? { route: candidateUsageRoute } : {}),
                  response,
                  request,
                  sessionID: input.sessionID,
                  variant: firstInfo.model.variant,
                  startedAt,
                })
              }
              if (!publisher || !titleTranscriptID || !response) {
                if (publisher && !response)
                  yield* specialAgents.failTurn({
                    publisher,
                    message: "Title generation ended without a terminal response",
                  })
                return response
              }
              const reported = LLMResponse.usage(response)
              const cacheRead = Math.max(0, reported?.cacheReadInputTokens ?? 0)
              const cacheWrite = Math.max(0, reported?.cacheWriteInputTokens ?? 0)
              const reasoning = Math.max(0, reported?.reasoningTokens ?? 0)
              const tokens = {
                input: Math.max(0, (reported?.inputTokens ?? 0) - cacheRead - cacheWrite),
                output: Math.max(0, (reported?.outputTokens ?? 0) - reasoning),
                reasoning,
                cache: { read: cacheRead, write: cacheWrite },
              }
              pendingTranscriptTurns.set(response, { response, publisher, tokens })
              return response
            })
          const collectAdaptive = Effect.fn("SessionPrompt.collectTitle")(function* (
            messages: ReadonlyArray<ModelMessage>,
            preferred: "required" | "auto",
          ) {
            const capability = toolChoiceIdentity(mdl)
            const generated = yield* generateAdaptive({
              identity: capability,
              requested: preferred,
              generate: (toolChoice) => collect(toolChoice, messages),
              onDowngrade: () =>
                Effect.logInfo("title tool-choice compatibility fallback", {
                  sessionID: input.sessionID,
                  providerID: mdl.providerID,
                  modelID: mdl.id,
                  from: "required",
                  to: "auto",
                }),
            })
            if (!generated.response)
              return yield* Effect.fail(new Error("Title generation ended without a terminal response"))
            return { response: generated.response, toolChoice: generated.toolChoice } as const
          })
          return yield* Effect.gen(function* () {
            let preferred: "required" | "auto" = "required"
            const terminal = yield* runTerminalCompletionWithTranscript<ModelMessage, string, unknown>({
              messages: baseMessages,
              toolName: SessionTitle.GENERATED_TITLE_TOOL,
              agentLabel: "session title generator",
              generate: (messages) =>
                collectAdaptive(messages, preferred).pipe(
                  Effect.tap((attempt) => Effect.sync(() => (preferred = attempt.toolChoice))),
                  Effect.map((attempt) => attempt.response),
                ),
              appendRepair: (messages, response, detail) =>
                appendModelCompletionRepair({
                  messages,
                  response,
                  toolName: SessionTitle.GENERATED_TITLE_TOOL,
                  agentLabel: "session title generator",
                  detail,
                }),
              validate: (call) =>
                Schema.decodeUnknownEffect(SessionTitle.GeneratedTitleToolInput)(call.input).pipe(
                  Effect.mapError((error) => `Invalid ${SessionTitle.GENERATED_TITLE_TOOL} payload: ${String(error)}`),
                  Effect.flatMap((decoded) => {
                    const title = SessionTitle.sanitizeTitle(decoded.title)
                    return title
                      ? Effect.succeed(title)
                      : Effect.fail("The generated title is empty or unusable after normalization")
                  }),
                ),
              invalid: (failure) =>
                new Error(
                  failure.reason === "invalid-payload"
                    ? (failure.detail ?? `Invalid ${SessionTitle.GENERATED_TITLE_TOOL} payload`)
                    : failure.reason === "truncated"
                      ? `Title generation hit the model output limit before it could call ${SessionTitle.GENERATED_TITLE_TOOL}`
                      : `Title generation protocol failure (${failure.reason}): expected exactly one ${SessionTitle.GENERATED_TITLE_TOOL} tool call`,
                ),
            }).pipe(
              Effect.tapError(() =>
                rejectPendingTranscriptTurns("Session title generation failed protocol validation."),
              ),
            )
            yield* settleAcceptedTerminal(terminal.response, terminal.call)
            const title = terminal.artifact
            yield* Effect.logInfo("title model candidate succeeded", {
              sessionID: input.sessionID,
              providerID: mdl.providerID,
              modelID: mdl.id,
              title,
            })
            return title
          }).pipe(
            Effect.ensuring(
              rejectPendingTranscriptTurns("Session title operation ended before the provider turn was interpreted."),
            ),
          )
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("title model candidate failed", {
                sessionID: input.sessionID,
                providerID: mdl.providerID,
                modelID: mdl.id,
                error: String(Cause.squash(cause)),
                cause: Cause.pretty(cause),
              })
              if (input.purpose === "regenerate") return yield* Effect.failCause(cause)
              return undefined
            }),
          ),
        )
        if (title) return title
      }
      const preferredTitleModel = input.model
        ? `${input.model.providerID}/${input.model.id}`
        : ag.model
          ? `${ag.model.providerID}/${ag.model.modelID}`
          : configuredSmallRef
            ? `${configuredSmallRef.providerID}/${configuredSmallRef.modelID}`
            : small
              ? `${small.providerID}/${small.id}`
              : `${input.providerID}/${input.modelID}`
      yield* Effect.logWarning("title generation requires user-selected alternative model", {
        sessionID: input.sessionID,
        preferredTitleModel,
        attemptedModels: toolCandidates.map((item) => `${item.model.providerID}/${item.model.id}`),
        skippedWithoutToolCalls: chosen && !chosen.model.capabilities.toolcall
          ? [`${chosen.model.providerID}/${chosen.model.id}`]
          : [],
        userSelected: input.model !== undefined,
        routeProviderID: input.route?.providerID ?? null,
        routeKind: input.route?.routeKind ?? null,
      })
      // Auto-title remains best effort, but a manual retitle must surface why
      // no provider request was sent instead of silently returning undefined.
      // The preferred model id is safe to surface (provider/model identity,
      // never credentials) so the toast can name the failing model.
      if (input.purpose === "regenerate")
        return yield* Effect.fail(
          new Error(
            chosen && !chosen.model.capabilities.toolcall
              ? `Selected title model ${preferredTitleModel} does not support the required tool calls`
              : `Selected title model ${preferredTitleModel} is unavailable for the current provider/account route`,
          ),
        )
    })

    const generateTitle = Effect.fn("SessionPrompt.generateTitle")(function* (
      input: Parameters<typeof generateTitleUnlocked>[0],
    ) {
      return yield* titleLocks.withLock(input.sessionID)(
        Effect.gen(function* () {
          // A queued retitle whose baseline changed while it waited is stale.
          // Do not spend another provider request or append another operation to
          // the shared deterministic title transcript.
          const current = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
          if (current.title !== input.previousTitle) return undefined
          return yield* generateTitleUnlocked(input)
        }),
      )
    })

    const auditSpadCases = Effect.fn("SessionPrompt.auditSpadCases")(function* (input: {
      sessionID: SessionID
      user: SessionV1.User
      intentExcerpt: string
      activeModel: Provider.Model
      route?: ProviderRouteResolution.RouteAttribution
      variant?: string
      cases: ReturnType<SpadSupervisor["takeAuditCases"]>
    }) {
      if (input.cases.length === 0) return
      const cfg = yield* config.get()
      if (!SpadAuditor.enabled(cfg.experimental?.spad_auditor)) return

      const resolve = (ref: { providerID: ProviderV2.ID; modelID: ModelV2.ID }, explicitOverride = false) =>
        resolveMaintenanceModel({
          sessionID: input.sessionID,
          providerID: ref.providerID,
          modelID: ref.modelID,
          ...(explicitOverride ? { explicitOverride: true } : {}),
          ...(input.route ? { route: input.route } : {}),
        })
      const explicit = cfg.experimental?.spad_auditor_model?.trim()
      const explicitModel = explicit ? yield* resolve(Provider.parseModel(explicit), true) : undefined
      const smallCandidate = yield* provider.getSmallModel(input.activeModel.providerID)
      const smallModel = smallCandidate
        ? yield* resolve({ providerID: smallCandidate.providerID, modelID: smallCandidate.id })
        : undefined
      const models = [explicitModel, smallModel].filter(
        (item): item is MaintenanceModelResolution => item !== undefined,
      )
      const seen = new Set<string>()
      const selected = models.find((item) => {
        const key = [
          item.model.providerID,
          item.model.id,
          item.route?.routeKind ?? "legacy",
          item.route?.accountID ?? "",
        ].join("/")
        if (seen.has(key)) return false
        seen.add(key)
        return item.model.capabilities.toolcall
      })
      if (!selected) {
        yield* Effect.logInfo("spad auditor skipped: no tool-capable small model", {
          sessionID: input.sessionID,
          activeProviderID: input.activeModel.providerID,
          configuredModel: explicit ?? null,
        })
        return
      }

      const model = selected.model
      const selectedRoute = selected.route
      const selectedUsageRoute = selectedRoute
      const auditPrompt = `${SpadAuditor.DEFAULT_PROMPT}\n\n${SpadAuditor.PROTOCOL_PROMPT}`
      const auditAgent: Agent.Info = {
        name: "spad-auditor",
        description: "Hidden bounded repetition-quality auditor",
        mode: "primary",
        native: true,
        hidden: true,
        temperature: 0,
        permission: [],
        options: {},
        prompt: auditPrompt,
      }
      const verdictTool = tool({
        description:
          "Commit the repetition-quality audit verdict. This is the only valid completion. Use uncertain when evidence is insufficient. IMMEDIATELY END GENERATION after this tool call.",
        inputSchema: jsonSchema({
          type: "object",
          properties: {
            decision: { type: "string", enum: [...SpadAuditor.DECISIONS] },
            confidence: { type: "number", minimum: 0, maximum: 1 },
            reason: { type: "string", enum: [...SpadAuditor.REASONS] },
          },
          required: ["decision", "confidence", "reason"],
          additionalProperties: false,
        }),
      })
      const capability: ToolChoiceCapabilityIdentity = {
        providerID: model.providerID,
        modelID: model.id,
        apiNpm: model.api?.npm,
        apiURL: model.api?.url,
        apiID: model.api?.id,
      }

      const modelRef = ModelV2.Ref.make({
        providerID: model.providerID,
        id: model.id,
        ...(selectedRoute?.routeKind === "account" ? { accountID: selectedRoute.accountID! } : {}),
      })
      // One durable transcript per owner Session, reused across cases and
      // generations, matching every other host-owned special agent. A provision
      // failure degrades to a live-only audit rather than skipping the guard.
      const transcriptID = yield* specialAgents
        .provision({
          ownerKind: SpecialAgentSession.OWNER_SESSION,
          ownerID: input.sessionID,
          agent: "spad_auditor",
          parentSessionID: input.sessionID,
          title: "SPAD auditor",
          model: modelRef,
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.logWarning("spad auditor continuing without a durable transcript", {
              sessionID: input.sessionID,
              error: String(error),
            }),
          ),
          Effect.catch(() => Effect.succeed(undefined)),
        )
      // Keep the auditor economically bounded even if several heuristic lanes
      // observe the same generation. Remaining cases are still represented by
      // deterministic SPAD telemetry and can be sampled offline.
      for (const candidate of input.cases) {
        const rendered = SpadAuditor.renderCase({
          intentExcerpt: input.intentExcerpt,
          ...candidate.intentIndependent,
        })
        if (transcriptID) {
          yield* specialAgents.publishPrompt({
            sessionID: transcriptID,
            agent: "spad_auditor",
            text: rendered,
          })
        }
        const auditUser = makeV1SpecialAgentAnchor({
          sessionID: input.sessionID,
          agent: "spad_auditor",
          model: {
            providerID: model.providerID,
            modelID: model.id,
            ...(selectedRoute?.routeKind === "account" ? { accountID: selectedRoute.accountID! } : {}),
            ...(input.variant ? { variant: input.variant } : {}),
          },
        })
        const baseMessages: ModelMessage[] = [{ role: "user", content: rendered }]
        const startedAt = Date.now()
        const run = Effect.gen(function* () {
          let preferred: "required" | "auto" = "required"
          type TranscriptTurn = {
            readonly response: LLMResponse
            readonly publisher: ReturnType<SpecialAgentSession.Interface["publisher"]>
            readonly tokens: {
              readonly input: number
              readonly output: number
              readonly reasoning: number
              readonly cache: { readonly read: number; readonly write: number }
            }
          }
          const pendingTranscriptTurns = new Map<LLMResponse, TranscriptTurn>()
          const settleTranscriptTurn = Effect.fn("SessionPrompt.settleSpadTranscriptTurn")(function* (
            response: LLMResponse,
            toolResults: ReadonlyArray<{
              readonly id: string
              readonly name: string
              readonly result: ToolResultValue
            }> = [],
          ) {
            if (!transcriptID) return
            const turn = pendingTranscriptTurns.get(response)
            if (!turn) return
            yield* specialAgents.settleTurn({
              sessionID: transcriptID,
              publisher: turn.publisher,
              response,
              toolResults,
              tokens: turn.tokens,
            })
            pendingTranscriptTurns.delete(response)
          })
          const rejectPendingTranscriptTurns = Effect.fn("SessionPrompt.rejectSpadTranscriptTurns")(function* (
            reason: string,
          ) {
            for (const [response, turn] of pendingTranscriptTurns) {
              yield* specialAgents.rejectTurn({
                sessionID: transcriptID!,
                publisher: turn.publisher,
                response,
                tokens: turn.tokens,
                reason,
              })
              pendingTranscriptTurns.delete(response)
            }
          })
          const settleAcceptedTerminal = (response: LLMResponse, call: LLMResponse["toolCalls"][number]) =>
            settleTranscriptTurn(
              response,
              response.toolCalls
                .filter((item) => item.providerExecuted !== true)
                .map((item) => ({
                  id: item.id,
                  name: item.name,
                  result:
                    item.id === call.id && item.name === call.name
                      ? ({
                          type: "text" as const,
                          value: terminalCompletionAccepted(SpadAuditor.VERDICT_TOOL),
                        } satisfies ToolResultValue)
                      : ({
                          type: "error" as const,
                          value: "SPAD auditor protocol rejected this extra tool call.",
                        } satisfies ToolResultValue),
                })),
            )
          const collect = (messages: ReadonlyArray<ModelMessage>, toolChoice: "required" | "auto") =>
            Effect.gen(function* () {
              yield* rejectPendingTranscriptTurns("SPAD auditor protocol rejected this provider turn.")
              // One publisher per physical provider request: terminal completion
              // can stop a stream early, and adaptive/repair retries are separate
              // turns that must each start and settle independently.
              const publisher = transcriptID
                ? specialAgents.publisher({ sessionID: transcriptID, agent: "spad_auditor", model: modelRef })
                : undefined
              if (publisher) publisher.setRequestSentAt(yield* DateTime.now)
              const attemptStartedAt = Date.now()
              const stream = llm.stream({
                agent: auditAgent,
                user: auditUser,
                system: [],
                small: true,
                continuity: "isolated",
                tools: { [SpadAuditor.VERDICT_TOOL]: verdictTool },
                toolChoice,
                model,
                sessionID: input.sessionID,
                ...(selectedUsageRoute ? { route: selectedUsageRoute } : {}),
                retries: 0,
                messages: [...messages],
                maxOutputTokens: 256,
              })
              const collected = collectUntilTerminalTool(
                publisher ? stream.pipe(Stream.tap((event) => publisher.publish(event))) : stream,
                SpadAuditor.VERDICT_TOOL,
              )
              const response = yield* publisher
                ? specialAgents.guardProviderTurn({ publisher, label: "SPAD auditor", effect: collected })
                : collected
              if (!publisher || !transcriptID) return response
              if (!response) {
                yield* specialAgents.failTurn({ publisher, message: "SPAD auditor ended without a terminal response" })
                return response
              }
              const reported = LLMResponse.usage(response)
              const cacheRead = Math.max(0, reported?.cacheReadInputTokens ?? 0)
              const cacheWrite = Math.max(0, reported?.cacheWriteInputTokens ?? 0)
              const reasoning = Math.max(0, reported?.reasoningTokens ?? 0)
              const tokens = {
                input: Math.max(0, (reported?.inputTokens ?? 0) - cacheRead - cacheWrite),
                output: Math.max(0, (reported?.outputTokens ?? 0) - reasoning),
                reasoning,
                cache: { read: cacheRead, write: cacheWrite },
              }
              pendingTranscriptTurns.set(response, { response, publisher, tokens })
              yield* specialAgents.recordMaintenance({
                agent: "spad_auditor",
                providerID: modelRef.providerID,
                modelID: modelRef.id,
                ...(selectedUsageRoute ? { route: selectedUsageRoute } : {}),
                variant: input.variant,
                sessionID: input.sessionID,
                costEstimated: reported === undefined,
                tokens: {
                  input: tokens.input,
                  cacheRead,
                  cacheWrite,
                  output: tokens.output,
                  reasoning,
                },
                totalTokens: reported?.totalTokens ?? tokens.input + tokens.output + reasoning,
                startedAt: attemptStartedAt,
                completedAt: Date.now(),
              })
              return response
            })
          return yield* Effect.gen(function* () {
            const terminal = yield* runTerminalCompletionWithTranscript<ModelMessage, SpadAuditor.Verdict, Error>({
              messages: baseMessages,
              toolName: SpadAuditor.VERDICT_TOOL,
              agentLabel: "SPAD auditor",
              maxRepairs: 1,
              generate: (messages) =>
                generateAdaptive({
                  identity: capability,
                  requested: preferred,
                  generate: (toolChoice) => collect(messages, toolChoice),
                }).pipe(
                  Effect.tap((attempt) => Effect.sync(() => (preferred = attempt.toolChoice))),
                  Effect.flatMap((attempt) =>
                    attempt.response
                      ? Effect.succeed(attempt.response)
                      : Effect.fail(new Error("SPAD auditor ended without a terminal response")),
                  ),
                  Effect.mapError((error) => (error instanceof Error ? error : new Error(String(error)))),
                ),
              appendRepair: (messages, response, detail) =>
                appendModelCompletionRepair({
                  messages,
                  response,
                  toolName: SpadAuditor.VERDICT_TOOL,
                  agentLabel: "SPAD auditor",
                  detail,
                }),
              validate: (call) => SpadAuditor.validateVerdict(call.input),
              invalid: (failure) =>
                new Error(
                  failure.reason === "invalid-payload"
                    ? (failure.detail ?? `Invalid ${SpadAuditor.VERDICT_TOOL} payload`)
                    : `SPAD auditor protocol failure (${failure.reason})`,
                ),
            }).pipe(Effect.tapError(() => rejectPendingTranscriptTurns("SPAD auditor failed protocol validation.")))
            yield* settleAcceptedTerminal(terminal.response, terminal.call)
            const disposition = SpadAuditor.disposition(terminal.artifact)
            yield* Effect.logInfo("spad.audit", {
              sessionID: input.sessionID,
              providerID: model.providerID,
              modelID: model.id,
              source: candidate.detection.source,
              lane: candidate.detection.lane,
              policyReason: candidate.policyReason,
              decision: terminal.artifact.decision,
              confidence: terminal.artifact.confidence,
              reason: terminal.artifact.reason,
              disposition,
              latencyMs: Date.now() - startedAt,
            })
          }).pipe(
            Effect.ensuring(
              rejectPendingTranscriptTurns("SPAD auditor operation ended before the provider turn was interpreted."),
            ),
          )
        })
        yield* withSpecialAgentTimeout(
          run,
          () =>
            Effect.logInfo("spad.audit", {
              sessionID: input.sessionID,
              source: candidate.detection.source,
              lane: candidate.detection.lane,
              disposition: "retain-observation",
              error: "timeout",
            }),
          Duration.seconds(4),
        ).pipe(
          Effect.catch((error) =>
            Effect.logInfo("spad.audit", {
              sessionID: input.sessionID,
              source: candidate.detection.source,
              lane: candidate.detection.lane,
              disposition: "retain-observation",
              error: String(error),
            }),
          ),
        )
      }
    })

    // One wall-clock budget for the selected model's title operation, including
    // protocol-repair retries. No alternate model may be attempted implicitly.
    const timedGenerateTitle = (input: Parameters<typeof generateTitle>[0]) =>
      withSpecialAgentTimeout(generateTitle(input), () =>
        Effect.fail(new Error("Title generation timed out after 5 minutes")),
      )

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
      accountID?: string
      route?: ProviderRouteResolution.RouteAttribution
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const real = SessionTurnProvenance.isWorkerPromptTurn
      const idx = input.history.findIndex(real)
      if (idx === -1) return
      if (input.history.filter(real).length !== 1) return

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return

      const t = yield* timedGenerateTitle({
        sessionID: input.session.id,
        firstUser,
        context,
        providerID: input.providerID,
        modelID: input.modelID,
        accountID: input.accountID,
        ...(input.route ? { route: input.route } : {}),
        previousTitle: input.session.title,
        purpose: "initial",
      })
      if (!t) return
      // Manual rename wins (retitle ┬º6): only write when the title is still the
      // baseline captured at loop start ΓÇö a rename made while generation was in
      // flight discards the generated title.
      const current = yield* sessions.get(input.session.id).pipe(Effect.orDie)
      if (current.title !== input.session.title) return
      yield* sessions
        .setTitle({ sessionID: input.session.id, title: t })
        .pipe(Effect.catchCause((cause) => Effect.logError("failed to generate title", { error: Cause.squash(cause) })))
    })

    // Manual regeneration (V1 httpapi `session.regenerateTitle`). Unlike
    // ensureTitle this works for any conversation (custom titles, many user
    // messages, forked sessions) and never admits a session_input row. The
    // caller owns the guarded write (baseline compare + session.updated).
    const regenerateTitle = Effect.fn("SessionPrompt.regenerateTitle")(function* (input: {
      sessionID: SessionID
      model?: ModelV2.Ref
      prompt?: string
    }) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)

      const history = yield* MessageV2.filterCompactedEffect(input.sessionID).pipe(
        Effect.provideService(Database.Service, database),
      )
      const real = SessionTurnProvenance.isWorkerPromptTurn
      const firstIdx = history.findIndex(real)
      if (firstIdx === -1) return
      const firstUser = history[firstIdx]
      if (!firstUser || firstUser.info.role !== "user") return
      // Prefer the opening message model, then the session row. Only legacy
      // sessions with neither (and no explicit retitle choice) need the
      // provider-wide default. Resolving defaultModel eagerly initializes
      // unrelated provider catalogs: a rejected Genspark catalog credential
      // previously surfaced as a bogus "title model authentication" failure
      // even when the title model and the session's model were already known.
      const baseModel = yield* titleBaseModel<{
        providerID: ProviderV2.ID
        modelID: ModelV2.ID
        accountID?: string
      }, never, never>({
        opening: firstUser.info.model,
        session: session.model
          ? {
              providerID: session.model.providerID,
              modelID: session.model.id,
              ...(session.model.accountID ? { accountID: session.model.accountID } : {}),
            }
          : undefined,
        explicit: input.model
          ? {
              providerID: input.model.providerID,
              modelID: input.model.id,
              ...(input.model.accountID ? { accountID: input.model.accountID } : {}),
            }
          : undefined,
        fallback: () => provider.defaultModel().pipe(Effect.option, Effect.map(Option.getOrUndefined)),
      })
      if (!baseModel) {
        yield* Effect.logWarning("regenerate title has no model fallback", {
          sessionID: input.sessionID,
          hasMessageModel: firstUser.info.model !== undefined,
          hasSessionModel: session.model !== undefined,
        })
        return
      }
      yield* Effect.logInfo("regenerate title starting", {
        sessionID: input.sessionID,
        messageCount: history.length,
        firstUserIndex: firstIdx,
        hasMessageModel: firstUser.info.model !== undefined,
        hasSessionModel: session.model !== undefined,
        baseProviderID: baseModel.providerID,
        baseModelID: baseModel.modelID,
        explicitProviderID: input.model?.providerID,
        explicitModelID: input.model?.id,
      })
      // Manual retitle restarts outside the primary turn, so it has no in-flight
      // routed result. Recover the parent Session's committed route for the
      // provider actually being used; otherwise non-explicit title candidates
      // fall through to a bare getModel + llm.stream with no route, which the
      // LLM layer satisfies from ambient auth (the hosted free-tier regression).
      const titleProviderID = input.model?.providerID ?? baseModel.providerID
      const titleRoute = yield* committedRouteAttribution({
        sessionID: CoreSessionSchema.ID.make(input.sessionID),
        providerID: ProviderV2.ID.make(titleProviderID),
      })
      // The first real user message stays pinned at the front of the context and
      // everything newer follows chronologically, so the opening intent always
      // reaches the title model (retitle ┬º3.5).
      const context = history.slice(firstIdx)
      return yield* timedGenerateTitle({
        sessionID: input.sessionID,
        firstUser,
        context,
        providerID: baseModel.providerID,
        modelID: baseModel.modelID,
        accountID: baseModel.accountID,
        ...(titleRoute ? { route: titleRoute } : {}),
        model: input.model,
        previousTitle: session.title,
        prompt: input.prompt,
        purpose: "regenerate",
      })
    })

    const updateExecutionStart = Effect.fn("SessionPrompt.updateExecutionStart")(function* (
      info: SessionV1.Assistant,
    ) {
      const token = yield* executionOwner.localActivation(CoreSessionSchema.ID.make(info.sessionID))
      if (!token) {
        // This can occur in older integration paths or an independent host.
        // Do not invent a generation from the wall clock; such turns retain
        // conservative V1 recovery semantics instead of false certification.
        yield* Effect.logWarning("V1 assistant start lacks exact local execution token", {
          sessionID: info.sessionID,
          messageID: info.id,
        })
        return yield* sessions.updateMessage(info)
      }
      return yield* sessions.updateMessage(info, {
        execution: { ownerID: token.ownerID, generation: token.generation },
      })
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: SessionV1.SubtaskPart
      model: Provider.Model
      lastUser: SessionV1.User
      sessionID: SessionID
      session: Session.Info
      msgs: SessionV1.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      const assistantMessage: SessionV1.Assistant = yield* updateExecutionStart({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: SessionV1.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: SubagentDelegation.ID,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: SubagentDelegation.ID, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* subagentDelegation
        .execute(
          {
            prompt: task.prompt,
            description: task.description,
            subagentType: task.agent,
            command: task.command,
          },
          {
            parentAgent: task.agent,
            assistantMessageID: assistantMessage.id,
            parentSessionID: sessionID,
            abort: taskAbort.signal,
            authorizedAgentNames: new Set([task.agent]),
            promptOps,
            messages: msgs,
            metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
              Effect.gen(function* () {
                part = yield* sessions.updatePart({
                  ...part,
                  type: "tool",
                  state: { ...part.state, ...val },
                } satisfies SessionV1.ToolPart)
              }),
            ask: (req: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">) =>
              permission
                .ask({
                  ...req,
                  sessionID,
                  ruleset: Permission.merge(taskAgent.permission, session.permission ?? []),
                })
                .pipe(Effect.orDie),
          },
        )
        .pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies SessionV1.ToolPart)
              }
            }),
          ),
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            return Effect.logError("subtask execution failed", {
              error,
              agent: task.agent,
              description: task.description,
            })
          }),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: SubagentDelegation.ID, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: SessionV1.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        provenance: SessionTurnProvenance.hostDerived(SessionTurnProvenance.Source.TaskSummary, lastUser),
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies SessionV1.TextPart)
    })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd, sh, invocation } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            const cfg = yield* config.get()
            const sh = Shell.preferred(cfg.shell)
            // Validate/lower the transport before creating any durable shell
            // turn. Unsupported Windows inline forms must fail without leaving
            // a synthetic user message or a forever-"running" tool part.
            const invocation = Shell.invocation(sh, input.command, ctx.directory)
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            // A shell turn is a new semantic user turn; a speculative summary
            // from the previous prefix is no longer reusable.
            yield* compaction.cancelBackground({ sessionID: input.sessionID })
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
            const userMsg: SessionV1.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Shell),
              agent: input.agent,
              model: {
                providerID: model.providerID,
                modelID: model.modelID,
                ...("accountID" in model && model.accountID ? { accountID: model.accountID } : {}),
                ...("variant" in model && typeof model.variant === "string" ? { variant: model.variant } : {}),
                ...("routeIntent" in model && model.routeIntent ? { routeIntent: model.routeIntent } : {}),
              },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: SessionV1.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: SessionV1.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* updateExecutionStart(msg)
            const started = Date.now()
            const part: SessionV1.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            return { msg, part, cwd: ctx.directory, sh, invocation }
          }).pipe(Effect.ensuring(markReady))
          const output: string[] = []
          let outputLength = 0
          let checkpointedOutputLength = 0
          let lastOutputCheckpoint = Date.now()
          let aborted = false

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (aborted) {
                output.push("\n\n", ["<metadata>", "User aborted the command", "</metadata>"].join("\n"))
              }
              const outputText = output.join("")
              const completed = Date.now()
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output: outputText },
                  output: outputText,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              // Arbitrary shell.env plugin code runs only after the durable shell
              // turn exists and the Runner readiness barrier has opened. That
              // keeps cancellation from waiting behind a hung plugin. Compose,
              // sanitize, and validate one exact environment snapshot, then spawn
              // with extendEnv=false so the process cannot observe a later merge.
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const childEnv = Shell.withSourceEnvironment(
                userChildEnvironment(process.env, { ...shellEnv.env, TERM: "dumb" }),
                invocation.sourceEnvironment,
              )
              Shell.validateInvocationEnvironment(sh, input.command, childEnv)
              const cmd = ChildProcess.make(invocation.command ?? sh, invocation.args, {
                cwd,
                shell: invocation.shell,
                extendEnv: false,
                env: childEnv,
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              yield* Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                Effect.gen(function* () {
                  output.push(chunk)
                  outputLength += chunk.length
                  if (part.state.status === "running")
                    yield* sessions.updatePartDelta({
                      sessionID: part.sessionID,
                      messageID: part.messageID,
                      partID: part.id,
                      field: "state.metadata.output",
                      delta: chunk,
                    })
                  // Keep crash recovery useful without serializing and
                  // re-indexing the entire growing output for every pipe chunk.
                  // The final PartUpdated below always stores the exact result;
                  // while running, checkpoint only when output changed and at
                  // most once per second. A full snapshot reserializes the
                  // accumulated output and updates its durable projection; live
                  // deltas above already keep the renderer current between
                  // these recovery checkpoints.
                  const now = Date.now()
                  if (
                    part.state.status === "running" &&
                    outputLength > checkpointedOutputLength &&
                    now - lastOutputCheckpoint >= 1_000
                  ) {
                    part.state.metadata = { ...part.state.metadata, output: output.join("") }
                    yield* sessions.updatePart(part)
                    checkpointedOutputLength = outputLength
                    lastOutputCheckpoint = now
                  }
                }),
              )
              yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      sessionID: SessionID,
      accountID?: string,
    ) {
      const exit = yield* provider.getModel(providerID, modelID, accountID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* events.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.die(err)
    })

    const currentModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const current = yield* db
        .select({ model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (current?.model) {
        return {
          providerID: ProviderV2.ID.make(current.model.providerID),
          modelID: ModelV2.ID.make(current.model.id),
          ...(current.model.accountID ? { accountID: current.model.accountID } : {}),
          ...(current.model.variant && current.model.variant !== "default" ? { variant: current.model.variant } : {}),
          ...(current.model.routeIntent ? { routeIntent: current.model.routeIntent } : {}),
        }
      }
      const match = yield* sessions
        .findMessage(
          sessionID,
          (m) => SessionTurnProvenance.isWorkerPromptTurn(m) && m.info.role === "user" && !!m.info.model,
        )
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel().pipe(Effect.orDie)
    })

    const delegatedWorkerError = (session: Session.Info) =>
      new HostOwnedSessionError({
        sessionID: session.id,
        parentID: session.parentID ?? session.id,
        kind: "delegated_worker",
      })

    const normalizedDelegatedVariant = (variant: string | undefined) =>
      variant && variant !== "default" ? variant : undefined

    const sameRouteIntent = (
      left: SessionV1.User["model"]["routeIntent"],
      right: SessionV1.User["model"]["routeIntent"],
    ) => {
      if (left?.kind !== right?.kind) return false
      if (left?.kind === "strategy" && right?.kind === "strategy") return left.strategy === right.strategy
      if (left?.kind === "account" && right?.kind === "account")
        return left.accountID === right.accountID && left.pin === right.pin
      return true
    }

    const sameDelegatedOrigin = (
      left: SessionMetadataOwnership.WorkerDelegationOrigin,
      right: SessionMetadataOwnership.WorkerDelegationOrigin,
    ) =>
      left.producer === right.producer &&
      left.principalRef === right.principalRef &&
      left.invocationRef === right.invocationRef &&
      left.rootRef === right.rootRef &&
      left.agent === right.agent &&
      left.nestedDelegation === right.nestedDelegation &&
      left.parentWorkerID === right.parentWorkerID &&
      SessionMetadataOwnership.sameWorkerDelegationModel(left.model, right.model)

    const assertDelegatedWorkerSelection = Effect.fn("SessionPrompt.assertDelegatedWorkerSelection")(function* (
      sessionID: SessionID,
      expected: SessionMetadataOwnership.WorkerDelegationOrigin,
    ) {
      const current = yield* sessions.get(sessionID).pipe(Effect.orDie)
      const actual = SessionMetadataOwnership.workerDelegation(current.metadata ?? undefined)
      if (!actual || !sameDelegatedOrigin(actual, expected)) {
        return yield* delegatedWorkerError(current)
      }
      if (
        current.agent !== expected.agent ||
        current.model?.providerID !== expected.model.providerID ||
        current.model?.id !== expected.model.modelID ||
        current.model?.accountID !== expected.model.accountID ||
        normalizedDelegatedVariant(current.model?.variant) !== normalizedDelegatedVariant(expected.model.variant)
      ) {
        return yield* delegatedWorkerError(current)
      }
      return current
    })

    const bindDelegatedWorkerUserPrompt = Effect.fn("SessionPrompt.bindDelegatedWorkerUserPrompt")(function* (
      session: Session.Info,
      input: PromptInput,
    ) {
      const delegation = SessionMetadataOwnership.workerDelegation(session.metadata ?? undefined)
      if (!delegation) return yield* delegatedWorkerError(session)

      const protectedVariant = normalizedDelegatedVariant(delegation.model.variant)
      // An explicitly human-authored turn may select a different agent.
      // The worker's producer-owned default stays intact for later controller turns.
      // Tool permission mutation remains a separately protected operation.
      if (Object.keys(input.tools ?? {}).length > 0) {
        return yield* delegatedWorkerError(session)
      }

      yield* assertDelegatedWorkerSelection(session.id, delegation)

      // A composer can repeat the delegated worker's provider/model without
      // naming its account (legacy model pickers omit accountID). Repeating
      // the *same* model is not a request to discard a protected account pin:
      // preserve its route in this single human turn, while retaining the
      // explicit account/route and different-model override paths below.
      const selected = input.model
      const reusesAssignedSelection =
        selected === undefined ||
        (selected.providerID === delegation.model.providerID &&
          selected.modelID === delegation.model.modelID &&
          selected.accountID === undefined &&
          selected.routeIntent === undefined)

      return {
        delegation,
        input: {
          ...input,
          agent: input.agent ?? delegation.agent,
          model: reusesAssignedSelection ? {
            providerID: ProviderV2.ID.make(delegation.model.providerID),
            modelID: ModelV2.ID.make(delegation.model.modelID),
            ...(delegation.model.accountID ? { accountID: delegation.model.accountID } : {}),
            // An interactive human turn in a delegated Session uses the
            // producer's protected route when no different model/account
            // or explicit routing intent was chosen. Bind that route onto
            // THIS trusted turn before V1 lowering: the resolver trusts
            // user-turn selection over producer metadata.
            ...(delegation.model.routeIntent ? { routeIntent: delegation.model.routeIntent } : {}),
          } : selected,
          variant: input.model ? input.variant : (input.variant ?? protectedVariant),
          tools: undefined,
          subProvider: input.subProvider,
        } satisfies PromptInput,
      }
    })

    /**
     * Bind a human follow-up to an ordinary Task child to the immutable
     * capability the Task runtime stamped at creation. The human may change the
     * model for one turn (same as a delegated worker), but cannot change the
     * child's agent, tools/permissions, parent, or producer identity. Pure: no
     * effectful re-validation is needed because requirePromptable already
     * checked the capability and rejected mixed/malformed envelopes.
     */
    const bindTaskChildUserPrompt = Effect.fn("SessionPrompt.bindTaskChildUserPrompt")(function* (
      session: Session.Info,
      input: PromptInput,
    ) {
      const capability = SessionMetadataOwnership.taskChildCapability(session.metadata ?? undefined)
      if (!capability) return yield* delegatedWorkerError(session)
      // Permission/tool mutation is a separately protected operation. Refuse it
      // explicitly instead of silently stripping it, matching the delegated
      // worker seam and making escalation attempts observable.
      if (Object.keys(input.tools ?? {}).length > 0) {
        return yield* new HostOwnedSessionError({
          sessionID: session.id,
          parentID: capability.parentSessionID as SessionID,
          kind: "child",
        })
      }
      const protectedVariant =
        capability.model.variant && capability.model.variant !== "default" ? capability.model.variant : undefined
      return {
        ...input,
        agent: capability.agent,
        model: input.model ?? {
          providerID: ProviderV2.ID.make(capability.model.providerID),
          modelID: ModelV2.ID.make(capability.model.modelID),
          ...(capability.model.accountID ? { accountID: capability.model.accountID } : {}),
          ...(capability.model.routeIntent ? { routeIntent: capability.model.routeIntent } : {}),
        },
        variant: input.model ? input.variant : (input.variant ?? protectedVariant),
        tools: undefined,
        subProvider: input.subProvider,
      } satisfies PromptInput
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (
      input: PromptInput,
      provenance: SessionV1.UserTurnProvenance,
      protectedDelegation?: SessionMetadataOwnership.WorkerDelegationOrigin,
    ) {
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const accountID = "accountID" in model && typeof model.accountID === "string" ? model.accountID : undefined
      const current = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      const routeIntent =
        ("routeIntent" in model ? model.routeIntent : undefined) ??
        (current.model?.providerID === model.providerID &&
        current.model.id === model.modelID &&
        current.model.accountID === accountID
          ? current.model.routeIntent
          : undefined)
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !protectedDelegation && !input.variant && ag.variant && same
          ? yield* provider
              .getModel(model.providerID, model.modelID, accountID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined
      const variant = protectedDelegation
        ? input.variant
        : (input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined))

      const info: SessionV1.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        provenance,
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          ...(accountID ? { accountID } : {}),
          variant,
          ...(input.subProvider ? { subProvider: input.subProvider } : {}),
          ...(routeIntent ? { routeIntent } : {}),
        },
        system: input.system,
        format: input.format,
      }

      const selectionChanged =
        current.agent !== info.agent ||
        current.model?.providerID !== info.model.providerID ||
        current.model?.id !== info.model.modelID ||
        current.model?.accountID !== info.model.accountID ||
        normalizedDelegatedVariant(current.model?.variant) !== normalizedDelegatedVariant(info.model.variant) ||
        !sameRouteIntent(current.model?.routeIntent, info.model.routeIntent)
      if (protectedDelegation) {
        // The Session remains bound to the producer's assigned worker model,
        // but a human-authored turn can explicitly choose another model. Keep
        // that per-turn choice out of delegation metadata and session defaults.
        yield* assertDelegatedWorkerSelection(input.sessionID, protectedDelegation)
      } else if (selectionChanged) {
        yield* sessions.setAgentModel({
          sessionID: input.sessionID,
          agent: info.agent,
          model: {
            id: info.model.modelID,
            providerID: info.model.providerID,
            ...(info.model.accountID ? { accountID: info.model.accountID } : {}),
            variant: info.model.variant ?? "default",
            ...(info.model.routeIntent ? { routeIntent: info.model.routeIntent } : {}),
          },
          time: info.time.created,
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends SessionV1.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<SessionV1.Part>): SessionV1.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      // Trusted upload-origin stamp. Only a genuine user upload reaches here as
      // an inline `data:` payload; the semantic origin is derived here, never
      // trusted from the wire. `file://`, MCP resources, and tool output are
      // recorded but never handoff-eligible. Registration is idempotent per
      // source part and owns the durable logical upload identity.
      const stampUploadOrigin = Effect.fn("SessionPrompt.stampUploadOrigin")(function* (
        partId: string,
        draft: SessionV1.FilePart,
      ) {
        const origin = classifyUploadOrigin(draft)
        if (origin === "tool-output" || origin === "mcp-resource") return
        const bytes = inlineUploadBytes(draft.url)
        if (!bytes) return
        yield* SessionAttachment.registerUpload(db, {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: partId,
          origin,
          mime: draft.mime,
          ...(draft.filename ? { filename: draft.filename } : {}),
          bytes,
        }).pipe(Effect.catchCause(() => Effect.void))
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<SessionV1.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            yield* Effect.logInfo("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<SessionV1.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if (!c || typeof c !== "object") continue
                if ("text" in c && typeof c.text === "string" && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && typeof c.blob === "string" && c.blob) {
                  const mime = "mimeType" in c && typeof c.mimeType === "string" ? c.mimeType : part.mime
                  const filename = "uri" in c && typeof c.uri === "string" ? c.uri : part.filename
                  const size = mcpResourceBase64Size(c.blob)
                  if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) is not a supported attachment type]`,
                    })
                    continue
                  }
                  if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                    })
                    continue
                  }
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary MCP resource attached: ${filename ?? uri} (${mime})]`,
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "file",
                    mime,
                    filename,
                    url: `data:${mime};base64,${c.blob}`,
                  })
                }
              }
            } else {
              const error = Cause.squash(exit.cause)
              yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if ((part.filename && isAmbiguousTsPath(part.filename)) || part.mime.toLowerCase() === "video/mp2t") {
                // A client-supplied Content-Type is only a hint. In particular,
                // .ts can be UTF-8 TypeScript or MPEG-TS; inspect bounded bytes
                // before any file part reaches the model or durable replay.
                if (part.url.length > 28 * 1024 * 1024) {
                  return [{
                    messageID: info.id, sessionID: input.sessionID, type: "text", synthetic: true,
                    text: "Ambiguous .ts/.mts upload exceeds the 20 MiB media inspection limit. Use Read with a smaller source file or remux video to MP4.",
                  }]
                }
                const bytes = inlineUploadBytes(part.url)
                const kind = bytes
                  ? resolveAttachmentMime(bytes.subarray(0, 4096), part.filename ?? "upload.ts", part.mime)
                  : "application/octet-stream"
                if (kind === "application/octet-stream") {
                  return [{
                    messageID: info.id, sessionID: input.sessionID, type: "text", synthetic: true,
                    text: "Ambiguous .ts/.mts upload: neither verified UTF-8 text nor valid MPEG transport-stream packets. No media/source bytes were delivered to the model.",
                  }]
                }
                if (kind === "video/mp2t") {
                  const remuxed = bytes ? yield* Effect.promise(() => remuxMpegTransportStream(bytes)) : undefined
                  if (!remuxed) return [{
                    messageID: info.id, sessionID: input.sessionID, type: "text", synthetic: true,
                    text: "MPEG transport-stream video detected (not TypeScript), but lossless FFmpeg remux to model-compatible MP4 failed. Remux the file to MP4 before attaching; renaming it is insufficient.",
                  }]
                  return [
                    {
                      messageID: info.id, sessionID: input.sessionID, type: "text", synthetic: true,
                      text: "Verified MPEG-TS video; losslessly remuxed to MP4 before model input. Frame sampling may miss transient events.",
                    },
                    {
                      ...part, messageID: info.id, sessionID: input.sessionID,
                      mime: "video/mp4",
                      url: `data:video/mp4;base64,${Buffer.from(remuxed).toString("base64")}`,
                    },
                  ]
                }
                if (kind === "text/plain" || kind === "application/xml") {
                  const name = kind === "application/xml" ? "Qt Linguist XML translation" : "UTF-8 TypeScript source candidate"
                  return [
                    {
                      messageID: info.id, sessionID: input.sessionID, type: "text", synthetic: true,
                      text: `Verified ${name} from .ts/.mts content (not MPEG-TS video; syntax not compiled): ${part.filename ?? "upload.ts"}`,
                    },
                    {
                      messageID: info.id, sessionID: input.sessionID, type: "text", synthetic: true,
                      text: new TextDecoder().decode(bytes),
                    },
                    {
                      ...part, mime: "text/plain", messageID: info.id, sessionID: input.sessionID,
                      url: `data:text/plain;base64,${Buffer.from(bytes!).toString("base64")}`,
                    },
                  ]
                }
                return [{
                  ...part, messageID: info.id, sessionID: input.sessionID,
                  mime: kind,
                  url: `data:${kind};base64,${Buffer.from(bytes!).toString("base64")}`,
                }]
              }
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              yield* Effect.logInfo("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    retention: "none",
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (isAmbiguousTsPath(filepath) && mime !== "text/plain" && mime !== "application/x-directory") {
                // File URL MIME is also untrusted. Reuse the real, Session-owned
                // Read dispatcher (and its packet/text guard) rather than
                // blindly serializing this pathname as video/mp2t.
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const cause = Cause.squash(exit.cause)
                  return [{
                    messageID: info.id, sessionID: input.sessionID, type: "text", synthetic: true,
                    text: `Read could not classify/deliver .ts/.mts file ${part.filename ?? filepath}: ${cause instanceof Error ? cause.message : String(cause)}`,
                  }]
                }
                return [
                  {
                    messageID: info.id, sessionID: input.sessionID, type: "text", synthetic: true,
                    text: `Read verified ambiguous .ts/.mts file before model input: ${part.filename ?? filepath}\n${exit.value.output}`,
                  },
                  ...(exit.value.attachments ?? []).map((attachment) => ({
                    ...attachment,
                    messageID: info.id, sessionID: input.sessionID,
                    filename: attachment.filename ?? part.filename,
                    synthetic: true,
                  })),
                ]
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<SessionV1.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider
                  .getModel(info.model.providerID, info.model.modelID, info.model.accountID)
                  .pipe(
                    Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                    Effect.exit,
                  )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read file", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read directory", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const ruleset = Permission.merge(ag.permission, current.permission ?? [])
          const reason = yield* TaskAvailability.restriction({
            ruleset,
            turnTools: input.tools,
            session: current,
            sessions,
            maxDepth: (yield* config.get()).subagent_depth ?? 1,
          }).pipe(Effect.catch(() => Effect.succeed("Task lineage could not be verified.")))
          const target = yield* agents.get(part.name)
          const targetReason = !target ? "The requested agent is not registered."
            : target.mode === "primary" ? "The requested agent is primary-only."
            : undefined
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text: TaskAvailability.mentionInstruction(part.name, reason ?? targetReason),
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: 8 }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )

      // Stamp durable upload origin after part IDs are assigned, so the logical
      // upload identity is stably keyed by the exact durable source part.
      yield* Effect.forEach(
        resolvedParts.filter((part): part is SessionV1.FilePart => part.type === "file"),
        (part) => stampUploadOrigin(part.id, part),
        { concurrency: 4, discard: true },
      )

      // Surface a bounded manifest of eligible uploads for this exact user turn
      // (plus any grants this worker already holds) so the orchestrator can
      // select symbolic handles. This is orchestration context only; it never
      // inlines bytes and is not instruction authority.
      const manifestPart = yield* Effect.gen(function* () {
        const manifest = yield* SessionAttachment.buildManifest(db, {
          sessionID: input.sessionID,
          currentTurnMessageID: info.id,
          workerSessionID: input.sessionID,
        })
        const rendered = SessionAttachment.renderManifest(manifest)
        if (!rendered) return undefined
        return {
          messageID: info.id,
          sessionID: input.sessionID,
          type: "text" as const,
          synthetic: true,
          text: rendered,
        } satisfies Draft<SessionV1.TextPart>
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
      if (manifestPart) resolvedParts.push(assign(manifestPart))

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      if (protectedDelegation) {
        // The admission owner stamps the bounded grant snapshot after hooks.
        // Fragment metadata cannot widen the producer-owned delegation policy.
        const metadata = DelegatedWorkerPolicy.turnMetadata({ nestedDelegation: protectedDelegation.nestedDelegation })
        let stamped = false
        for (const part of parts) {
          if (part.type !== "text") continue
          part.metadata = { ...part.metadata, ...metadata }
          stamped = true
        }
        if (!stamped)
          parts.push(
            assign({
              type: "text",
              sessionID: input.sessionID,
              messageID: info.id,
              text: "",
              synthetic: true,
              metadata,
            }),
          )
      }

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        yield* Effect.logError("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      for (const [index, part] of parts.entries()) {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) continue
        yield* Effect.logError("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      }

      // Part resolution may involve filesystem/MCP work. Recheck the protected
      // aggregate immediately before persistence so a concurrent OXP selection
      // rebind cannot turn a stale interactive prompt into a contract takeover.
      if (protectedDelegation) {
        // Preserve the producer's aggregate selection, not its monopoly over
        // human-authored turns. A human agent override is scoped to this
        // message; a changed controller selection still fails the CAS above.
        yield* assertDelegatedWorkerSelection(input.sessionID, protectedDelegation)
      }
      yield* sessions.updateMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)

      return { info, parts }
    }, Effect.scoped)

    const requirePromptable = Effect.fn("SessionPrompt.requirePromptable")(function* (
      sessionID: SessionID,
      origin: "user" | "host",
      options?: { allowDelegatedWorkerUser?: boolean },
    ) {
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      const rawSpecialAgent = SessionMetadataOwnership.specialAgentKind(session.metadata ?? undefined)
      const specialAgent = rawSpecialAgent
        ? (Option.getOrUndefined(Schema.decodeUnknownOption(SpecialAgentSession.Kind)(rawSpecialAgent)) ??
          "special_agent")
        : undefined
      // Aggregate producer identity is an execution boundary, not turn
      // authority. Any host-owned special-agent transcript is non-promptable by
      // the normal worker loop regardless of whether the caller is user- or
      // host-originated. Ordinary host-created child workers remain promptable.
      if (specialAgent) {
        return yield* new HostOwnedSessionError({
          sessionID,
          parentID: session.parentID ?? session.id,
          kind: specialAgent,
        })
      }
      // Presence of either Scheduled origin key is producer-owned fail-closed.
      // A genuine Scheduled run root is user-drivable, but a partial/corrupt
      // envelope must not silently downgrade into an ordinary public Session.
      if (
        SessionMetadataOwnership.hasScheduledTaskOrigin(session.metadata ?? undefined) &&
        !ScheduledTaskProvenance.parseSessionMetadata(session.metadata)
      ) {
        return yield* new HostOwnedSessionError({
          sessionID,
          parentID: session.parentID ?? session.id,
          kind: "scheduled_task",
        })
      }
      // Scheduled-task run Sessions are root worker chats, not opaque child
      // workers. Like Swarm member roots they remain directly user-drivable;
      // producer-owned metadata constrains trusted scheduler admission below,
      // not ordinary human interaction.
      // OXP-delegated workers are producer-owned root Sessions. Their durable
      // model/account/nested-delegation contract remains producer-owned. The
      // interactive seam admits conversational turns with that contract bound;
      // generic prompt admission must not silently take over the worker.
      if (SessionMetadataOwnership.hasWorkerDelegationOrigin(session.metadata ?? undefined) && origin === "user") {
        const delegation = SessionMetadataOwnership.workerDelegation(session.metadata ?? undefined)
        if (
          !options?.allowDelegatedWorkerUser ||
          !delegation ||
          !SessionMetadataOwnership.isHumanControllableWorker(session.metadata ?? undefined)
        ) {
          return yield* new HostOwnedSessionError({
            sessionID,
            parentID: session.parentID ?? session.id,
            kind: "delegated_worker",
          })
        }
      }
      if (!session.parentID) return session
      if (origin === "host") return session
      if (
        options?.allowDelegatedWorkerUser &&
        SessionMetadataOwnership.isHumanControllableWorker(session.metadata ?? undefined)
      )
        return session
      // First-class human prompting of an ordinary Task child. The capability is
      // attached by the Task runtime only to eligible new children; it is absent
      // on special-agent transcripts and never weakens the producer fences above.
      if (
        options?.allowDelegatedWorkerUser &&
        SessionMetadataOwnership.isHumanControllableTaskChildSession({
          parentID: session.parentID,
          agent: session.agent,
          metadata: session.metadata ?? undefined,
        })
      )
        return session
      return yield* new HostOwnedSessionError({
        sessionID,
        parentID: session.parentID,
        kind: "child",
      })
    })

    const assertUserPromptable = Effect.fn("SessionPrompt.assertUserPromptable")((sessionID: SessionID) =>
      requirePromptable(sessionID, "user"),
    )

    const assertInteractiveUserPromptable = Effect.fn("SessionPrompt.assertInteractiveUserPromptable")(
      (sessionID: SessionID) => requirePromptable(sessionID, "user", { allowDelegatedWorkerUser: true }),
    )

    /**
     * Supervisor/synthetic steer is intentionally safe-boundary work. It may
     * cut through retry recovery before the replacement attempt proves progress,
     * but it must never abort an ordinary healthy first attempt.
     */
    const preemptUnprovenRetry = Effect.fn("SessionPrompt.preemptUnprovenRetry")(function* (sessionID: SessionID) {
      const current = yield* status.get(sessionID)
      if (current.type !== "retry") return false
      const claim = yield* telemetry.claimUnprovenProviderExecution(sessionID)
      if (!claim) return false

      yield* Effect.logInfo("steer preempting provider retry before forward progress", {
        sessionID,
        retryAttempt: current.attempt,
        message: current.message,
        claim: claim.kind,
        assistantMessageID: claim.assistantMessageID,
        ...(claim.kind === "attempt"
          ? { requestSentAt: claim.requestSentAt, observedEvents: claim.observedEvents }
          : {}),
      })
      yield* state.preempt(sessionID)
      return true
    })

    /**
     * Execution-boundary supersession for ordinary user/host turns. A fresh
     * loop request may abort provider execution only when durable transcript
     * history proves a newer structural user turn exists and telemetry can
     * atomically claim the old execution before any provider event wins.
     *
     * This makes hostPrompt(noReply)+loop (the OXP supervised-session path)
     * equivalent to direct prompt(), while concurrent loop callers with no new
     * turn simply join the existing generation.
     */
    const preemptSupersededUnprovenAttempt = Effect.fn("SessionPrompt.preemptSupersededUnprovenAttempt")(function* (
      sessionID: SessionID,
    ) {
      const current = yield* status.get(sessionID)
      if (current.type !== "busy" && current.type !== "retry") return false

      const assistantMatch = yield* sessions
        .findMessage(sessionID, (message) => message.info.role === "assistant")
        .pipe(Effect.orDie)
      if (Option.isNone(assistantMatch) || assistantMatch.value.info.role !== "assistant") return false
      const assistant = assistantMatch.value.info

      const userMatch = yield* sessions
        .findMessage(
          sessionID,
          (message) =>
            message.info.role === "user" &&
            !SessionTurnProvenance.isHistoricalInfo(message.info) &&
            !SessionTurnProvenance.hasStateSemanticsInfo(message.info),
        )
        .pipe(Effect.orDie)
      if (Option.isNone(userMatch) || userMatch.value.info.role !== "user") return false
      const newestUser = userMatch.value.info
      if (newestUser.id === assistant.parentID) return false
      const newerThanAssistant =
        newestUser.time.created > assistant.time.created ||
        (newestUser.time.created === assistant.time.created && newestUser.id > assistant.id)
      if (!newerThanAssistant) return false

      const claim = yield* telemetry.claimUnprovenProviderExecution(sessionID, assistant.id)
      if (!claim) return false

      yield* Effect.logInfo("new transcript turn preempting provider execution before forward progress", {
        sessionID,
        status: current.type,
        assistantMessageID: assistant.id,
        supersedingMessageID: newestUser.id,
        claim: claim.kind,
        ...(current.type === "retry" ? { retryAttempt: current.attempt, message: current.message } : {}),
        ...(claim.kind === "attempt"
          ? { requestSentAt: claim.requestSentAt, observedEvents: claim.observedEvents }
          : {}),
      })
      yield* state.preempt(sessionID)
      return true
    })

    // A human submission is also an explicit Resume action. The message must be
    // durable before lifting the gate, or an old interrupted turn could run in
    // the gap before the new input exists. Never wake unresolved external effects.
    const resumeOnUserSubmission = Effect.fn("SessionPrompt.resumeOnUserSubmission")(function* (
      sessionID: SessionID,
      observedPausedAt: number | undefined,
    ) {
      if (observedPausedAt === undefined) return
      const ready = yield* requireResumeReady(sessionID).pipe(
        Effect.provideService(SessionExecutionOwner.Service, executionOwner),
        Effect.provideService(SessionOperatorRecovery.Service, operatorRecovery),
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("submitted prompt remains queued until interrupted execution is contained", {
            sessionID,
            error: error.message,
          }).pipe(Effect.as(false)),
        ),
      )
      if (!ready) return
      // A newer Pause takes precedence over this submission. In particular,
      // do not clear a pause issued while interrupted-tool containment ran.
      const current = yield* sessions.get(sessionID).pipe(Effect.orDie)
      if (current.pausedAt !== observedPausedAt) return
      yield* sessions.setPaused({ sessionID, pausedAt: undefined })
    })

    const promptInternal: (
      input: PromptInput,
      origin: "user" | "host",
      provenance: SessionV1.UserTurnProvenance,
      hostPrincipalRef?: string,
      options?: { allowDelegatedWorkerUser?: boolean },
    ) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError> = Effect.fn(
      "SessionPrompt.promptInternal",
    )(function* (
      input: PromptInput,
      origin: "user" | "host",
      provenance: SessionV1.UserTurnProvenance,
      hostPrincipalRef?: string,
      options?: { allowDelegatedWorkerUser?: boolean },
    ) {
      const session = yield* requirePromptable(input.sessionID, origin, options)
      let effectiveInput = input
      let protectedDelegation: SessionMetadataOwnership.WorkerDelegationOrigin | undefined
      if (
        origin === "user" &&
        options?.allowDelegatedWorkerUser &&
        SessionMetadataOwnership.hasWorkerDelegationOrigin(session.metadata ?? undefined)
      ) {
        const bound = yield* bindDelegatedWorkerUserPrompt(session, input)
        effectiveInput = bound.input
        protectedDelegation = bound.delegation
      }
      if (
        origin === "user" &&
        options?.allowDelegatedWorkerUser &&
        SessionMetadataOwnership.hasTaskChildCapability(session.metadata ?? undefined) &&
        !SessionMetadataOwnership.hasWorkerDelegationOrigin(session.metadata ?? undefined)
      ) {
        effectiveInput = yield* bindTaskChildUserPrompt(session, input)
      }
      if (origin === "host" && SessionMetadataOwnership.hasScheduledTaskOrigin(session.metadata ?? undefined)) {
        const scheduled = ScheduledTaskProvenance.parseSessionMetadata(session.metadata)
        if (
          !scheduled ||
          provenance.owner !== "host" ||
          provenance.source !== SessionTurnProvenance.Source.ScheduledTaskRun ||
          provenance.ref !== scheduled.scheduledTaskRunID
        ) {
          return yield* new HostOwnedSessionError({
            sessionID: input.sessionID,
            parentID: input.sessionID,
            kind: "scheduled_task",
          })
        }
      }
      if (origin === "host" && SessionMetadataOwnership.hasWorkerDelegationOrigin(session.metadata ?? undefined)) {
        const delegation = SessionMetadataOwnership.workerDelegation(session.metadata ?? undefined)
        // Stable principal identity authorizes the producer; provenance.ref is
        // deliberately reserved for the individual OXP invocation/turn and may
        // therefore change on every continuation.
        if (
          !delegation ||
          provenance.owner !== "host" ||
          provenance.source !== SessionTurnProvenance.Source.OxpDelegation ||
          hostPrincipalRef !== delegation.principalRef
        ) {
          return yield* new HostOwnedSessionError({
            sessionID: input.sessionID,
            parentID: session.parentID ?? session.id,
            kind: "delegated_worker",
          })
        }
      }
      // A genuine user prompt always supersedes a reserved autonomous cycle.
      // If an automatic provider request is already in flight, its eventual
      // settlement observes the missing reservation and cannot resurrect it.
      if (origin === "user") yield* goalAutomation.cancel(input.sessionID)
      yield* revert.cleanup(session)
      // Any newly admitted conversational turn invalidates a summary prepared
      // from an older prefix. Revalidation remains authoritative; this only
      // releases the speculative fiber and its retained memory promptly.
      yield* compaction.cancelBackground({ sessionID: input.sessionID })
      const message = yield* createUserMessage(effectiveInput, provenance, protectedDelegation)
      if (origin === "user") {
        // The user has taken control after any prior provider-limit stop. Clear
        // the old generation immediately so the UI and deadline owner cannot
        // resurrect it; the frozen user-sequence check in runLoop is the
        // durable fallback for admission-vs-wake races.
        yield* clearCurrentLimitRecovery(input.sessionID)
        yield* goals.reactivateBlockedForSession(input.sessionID)
      }
      yield* sessions.touch(input.sessionID)

      const permissions: PermissionV1.Rule[] = []
      for (const [t, enabled] of Object.entries(input.tools ?? {})) {
        permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
      }
      if (permissions.length > 0) {
        session.permission = permissions
        yield* sessions.setPermission({ sessionID: session.id, permission: permissions })
      }

      if (origin === "user") yield* resumeOnUserSubmission(input.sessionID, session.pausedAt)
      if (input.noReply === true) return message
      // Recovery may still be fenced, or another Pause may have won the race.
      // Normal unpaused sends need no extra Session read; runBody owns the
      // authoritative hard pause gate for a concurrently issued Pause.
      if (
        session.pausedAt !== undefined &&
        (yield* sessions.get(input.sessionID).pipe(Effect.orDie)).pausedAt !== undefined
      ) return message
      // loop() owns execution-boundary supersession so direct
      // prompt() and hostPrompt(noReply)+loop() share the same authority rule.
      return yield* loop({ sessionID: input.sessionID })
    })

    const prompt = Effect.fn("SessionPrompt.prompt")((input: PromptInput) =>
      promptInternal(input, "user", SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt), undefined, {
        allowDelegatedWorkerUser: true,
      }),
    )
    const interactivePrompt = prompt
    const userActionPrompt = Effect.fn("SessionPrompt.userActionPrompt")(function* (
      input: PromptInput,
      provenance: UserActionPromptProvenance,
    ) {
      yield* requirePromptable(input.sessionID, "user", { allowDelegatedWorkerUser: true })
      if (input.messageID) {
        const existing = yield* MessageV2.get({ sessionID: input.sessionID, messageID: input.messageID }).pipe(
          Effect.provideService(Database.Service, database),
          Effect.option,
        )
        if (Option.isSome(existing)) {
          const message = existing.value
          if (
            message.info.role !== "user" ||
            message.info.provenance?.owner !== "user" ||
            message.info.provenance.source !== provenance.source
          ) {
            return yield* Effect.die(
              new Error(`Trusted user action id ${input.messageID} already exists with incompatible provenance`),
            )
          }
          const requestedText =
            input.parts.length === 1 && input.parts[0]?.type === "text" ? input.parts[0].text.trim() : undefined
          if (requestedText !== undefined && visiblePromptText(message).trim() !== requestedText) {
            return yield* Effect.die(
              new Error(`Trusted user action id ${input.messageID} already exists with incompatible content`),
            )
          }
          if (input.noReply === true) return message
          const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
          yield* resumeOnUserSubmission(input.sessionID, session.pausedAt)
          if ((yield* sessions.get(input.sessionID).pipe(Effect.orDie)).pausedAt !== undefined) return message
          // Do not cancel/reactivate Goal state again on an idempotent retry.
          // The existing message is not a new human intervention and therefore
          // must not acquire fresh authority over newer Goal lifecycle state.
          return yield* loop({ sessionID: input.sessionID })
        }
      }
      return yield* promptInternal(input, "user", SessionTurnProvenance.user(provenance.source), undefined, {
        allowDelegatedWorkerUser: true,
      })
    })
    const hostPrompt: (
      input: PromptInput,
      provenance?: HostPromptProvenance,
    ) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError> = Effect.fn(
      "SessionPrompt.hostPrompt",
    )(function* (
      input: PromptInput,
      provenance?: HostPromptProvenance,
    ) {
      const source = provenance?.source ?? SessionTurnProvenance.Source.HostPrompt
      const derived = SessionTurnProvenance.requiresCausalRoot(source)
      if (derived) {
        const rootID = provenance?.sourceMessageID
        if (!rootID) return yield* Effect.die(new Error(`Host source ${source} requires a causal worker root`))
        const root = yield* MessageV2.get({ sessionID: input.sessionID, messageID: rootID }).pipe(
          Effect.provideService(Database.Service, database),
          Effect.catchCause(() => Effect.succeed(undefined)),
        )
        if (!root || !SessionTurnProvenance.isWorkerPromptTurn(root)) {
          return yield* Effect.die(
            new Error(`Host source ${source} references an unavailable or invalid worker root ${rootID}`),
          )
        }
        const current = yield* sessions
          .findMessage(input.sessionID, SessionTurnProvenance.isWorkerPromptTurn)
          .pipe(Effect.orDie)
        if (Option.isNone(current) || current.value.info.id !== rootID) {
          return yield* Effect.die(new Error(`Host source ${source} references stale worker root ${rootID}`))
        }
      } else if (provenance?.sourceMessageID) {
        return yield* Effect.die(new Error(`Root host source ${source} cannot carry sourceMessageID`))
      }
      return yield* promptInternal(
        input,
        "host",
        SessionTurnProvenance.host(source, {
          ...(provenance?.sourceMessageID ? { sourceMessageID: provenance.sourceMessageID } : {}),
          ...(provenance?.ref ? { ref: provenance.ref } : {}),
        }),
        provenance?.principalRef,
      )
    })

    const agentGoalInstruction: Interface["agentGoalInstruction"] = Effect.fn("SessionPrompt.agentGoalInstruction")(function* (input) {
      if (!input.instruction.trim()) {
        return yield* Effect.die(new Error("agentGoalInstruction requires a non-empty instruction"))
      }
      // Cross-session validation: sender and target must both exist and live in
      // the same directory. The producer stamps `agent.goal-instruction` with
      // the sender Session as correlation ref/actor — the only place this
      // source is minted — so a recipient can never fabricate it from text.
      const sender = yield* sessions.get(input.senderSessionID).pipe(Effect.orDie)
      const target = yield* sessions.get(input.targetSessionID).pipe(Effect.orDie)
      if (sender.directory !== target.directory) {
        return yield* Effect.die(
          new Error(`agentGoalInstruction sender ${input.senderSessionID} and target ${input.targetSessionID} are in different directories`),
        )
      }
      return yield* hostPrompt(
        {
          sessionID: input.targetSessionID,
          messageID: MessageID.make(input.sessionInputID),
          parts: [{ type: "text", text: input.instruction.trim() }],
        },
        { source: SessionTurnProvenance.Source.AgentGoalInstruction, ref: String(input.senderSessionID) },
      )
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    const goalAuditCycleHistory = Effect.fn("SessionPrompt.goalAuditCycleHistory")(function* (
      sessionID: SessionID,
      sourceMessageID: MessageID,
    ) {
      const newer: SessionV1.WithParts[] = []
      let before: string | undefined
      while (true) {
        // Goal audit's full-part history must not occupy the foreground writer.
        const page = yield* MessageV2.historyPage({ sessionID, limit: 50, before }).pipe(
          Effect.provideService(Database.Service, database),
          Effect.orDie,
        )
        if (page.items.length === 0) return []
        const sourceIndex = page.items.findIndex((message) => message.info.id === sourceMessageID)
        if (sourceIndex >= 0) return [...page.items.slice(sourceIndex), ...newer]
        newer.unshift(...page.items)
        // Never attribute an unrelated older cycle to the current worker when
        // its causal root cannot be recovered. Missing current-cycle evidence is
        // safer and more honest than silently mixing provenance across turns.
        if (!page.more || !page.cursor) return []
        before = page.cursor
      }
    })

    const executeGoalAudit = Effect.fn("SessionPrompt.executeGoalAudit")(function* (input: {
      sessionID: SessionID
      origin: "user" | "automatic"
      reservationID?: string
      sourceMessageID: MessageID
      expectedLatestUserSeq: number | undefined
      workerModel: ModelV2.Ref
      route?: ProviderRouteResolution.RouteAttribution
      latestWork: string
    }) {
      // A returned verdict is only a proposal until afterTurn reconciles the
      // Goal and persists its next reservation. If this parent fiber dies in
      // that interval, requeue the exact live audit instead of stranding a
      // completed worker cycle behind an eternal AUDITING marker.
      let lease: { auditorSessionID: CoreSessionSchema.ID; auditStartedAt: number } | undefined
      return yield* Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      const audit = yield* Effect.gen(function* () {
        const goalAuditor = yield* GoalAuditor.Service
        return yield* goalAuditor.evaluateWithRuntime(
          {
            sessionID: input.sessionID,
            workerModel: input.workerModel,
            inspectionRoot: ctx.directory,
            latestWork: input.latestWork,
            ...(input.reservationID ? { reservationID: input.reservationID } : {}),
            handoff: {
              origin: input.origin,
              sourceMessageID: input.sourceMessageID,
              ...(input.expectedLatestUserSeq === undefined
                ? {} : { expectedLatestUserSeq: input.expectedLatestUserSeq }),
            },
          },
          makeGoalAuditorRuntime(
            provider,
            llm,
            input.route ? { sessionID: CoreSessionSchema.ID.make(input.sessionID), route: input.route } : undefined,
          ),
        )
      }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) }))))
      if (audit.auditorSessionID && audit.auditStartedAt !== undefined) {
        lease = { auditorSessionID: audit.auditorSessionID, auditStartedAt: audit.auditStartedAt }
      }

      // The terminal tool's success is not a durable Goal decision. Persist
      // the validated artifact under its exact lease BEFORE reconciliation so
      // a crash/interrupt cannot force another expensive model audit.
      let auditAttemptID: string | undefined
      if (audit.ok && audit.auditorSessionID && audit.auditStartedAt !== undefined) {
        auditAttemptID = `${audit.auditorSessionID}:${audit.auditStartedAt}`
        const staged = yield* goalAutomation.stageAudit({
          sessionID: input.sessionID,
          auditorSessionID: audit.auditorSessionID,
          auditStartedAt: audit.auditStartedAt,
          staged: {
            attemptID: auditAttemptID,
            auditorSessionID: audit.auditorSessionID,
            goalRevision: audit.goalRevision,
            verdict: audit.verdict,
            model: audit.model,
            origin: input.origin,
            ...(input.reservationID ? { reservationID: input.reservationID } : {}),
            sourceMessageID: input.sourceMessageID,
            ...(input.expectedLatestUserSeq === undefined ? {} : { expectedLatestUserSeq: input.expectedLatestUserSeq }),
          },
        })
        if (!staged) return { continue: false, reason: "audit_superseded" } as const
      }

      const supersededByUser = (yield* SessionInput.latestUserSeq(db, input.sessionID)) !== input.expectedLatestUserSeq

      return yield* goalAutomation.afterTurn({
        sessionID: input.sessionID,
        origin: input.origin,
        ...(input.reservationID ? { reservationID: input.reservationID } : {}),
        sourceMessageID: input.sourceMessageID,
        expectedLatestUserSeq: input.expectedLatestUserSeq,
        ...(supersededByUser ? { supersededByUser: true } : {}),
        audit: audit.ok && auditAttemptID ? { ...audit, auditAttemptID } : audit,
        requireAuditCursor: audit.auditorSessionID !== undefined,
      })
      }).pipe(Effect.onExit((exit) =>
        Exit.isFailure(exit) && lease
          ? goalAutomation.deferAudit(input.sessionID, {
              ...lease,
              failure: `Goal audit handoff interrupted: ${Cause.pretty(exit.cause)}`,
            }).pipe(Effect.asVoid)
          : Effect.void,
      ))
    })

    const isAfterV1 = (left: SessionV1.Info, right: SessionV1.Info) =>
      left.time.created !== right.time.created ? left.time.created > right.time.created : left.id > right.id

    const reconcileGoalState = Effect.fn("SessionPrompt.reconcileGoalState")(function* (
      sessionID: SessionID,
      messages: SessionV1.WithParts[],
    ) {
      // V1 already hydrates the effective transcript once per runner iteration.
      // Derive projection/reset state from those loaded rows; do not add another
      // history query or a projection ownership table merely for Goal state.
      const compaction = MessageV2.latestCompletedCompaction(messages)
      const current = new Map<string, SessionV1.WithParts>()
      for (const message of messages) {
        if (!SessionTurnProvenance.isStateProjectionTurn(message)) continue
        if (compaction && !isAfterV1(message.info, compaction.info)) continue
        if (message.info.role !== "user" || message.info.provenance?.owner !== "host") continue
        const source = message.info.provenance.source
        const previous = current.get(source)
        if (!previous || isAfterV1(message.info, previous.info)) current.set(source, message)
      }

      const focused = yield* goals.focused(sessionID)
      const desired = focused
        ? GoalProjection.sections(focused.detail)
        : (["spec", "progress"] as const).flatMap((kind) => {
            const source =
              kind === "spec"
                ? SessionTurnProvenance.Source.GoalSpecification
                : SessionTurnProvenance.Source.GoalProgress
            const existing = current.get(source)
            if (!existing || existing.info.role !== "user" || existing.info.provenance?.owner !== "host") return []
            const parsed = GoalProjection.parseRef(source, existing.info.provenance.ref)
            if (!parsed) throw new Error(`Malformed ${source} projection provenance: ${existing.info.id}`)
            return [GoalProjection.section(kind, parsed.goalID, GoalProjection.renderAbsent(kind, parsed.goalID))]
          })
      if (desired.length === 0) return 0

      // STATE is provider-user context but not a turn boundary. MessageV2.latest
      // deliberately skips state projections, so this anchor remains the actual
      // human/host/continuation/compaction turn whose model/agent contract V1
      // needs for provider lowering.
      const anchor = MessageV2.latest(messages).user
      if (!anchor) return yield* Effect.die("Goal state projection requires an active V1 user-role turn")

      let published = 0
      for (const value of desired) {
        const previous = current.get(value.source)
        const previousProvenance =
          previous?.info.role === "user" && previous.info.provenance?.owner === "host"
            ? previous.info.provenance
            : undefined
        if (previous) {
          if (!previousProvenance) return yield* Effect.die(`Malformed ${value.source} projection: ${previous.info.id}`)
          if (previousProvenance.ref === value.ref) {
            const exact =
              previous.parts.length === 1 &&
              previous.parts[0]?.type === "text" &&
              previous.parts[0].synthetic === true &&
              previous.parts[0].text === value.text
            if (exact) continue
            if (previous.parts.length === 0) {
              // V1 publication is a two-event commit. A host-owned same-digest
              // message with no parts is the precise crash boundary after
              // MessageUpdated and before PartUpdated; repair that row in place
              // rather than creating a successor state transition.
              yield* sessions.updatePart({
                id: PartID.make(`prt_goal_projection_${previous.info.id.slice("msg_goal_projection_".length)}`),
                messageID: previous.info.id,
                sessionID,
                type: "text",
                text: value.text,
                synthetic: true,
              } satisfies SessionV1.TextPart)
              published++
              continue
            }
            if (!exact)
              return yield* Effect.die(
                `Goal projection ${previous.info.id} claims the current semantic digest with different bytes`,
              )
          }
        }

        const messageID = MessageID.make(
          GoalProjection.publicationMessageID({
            sessionID: sessionID as never,
            section: value,
            ...(compaction ? { resetBoundary: compaction.info.id as never } : {}),
            ...(previous ? { predecessor: previous.info.id as never } : {}),
          }),
        )
        const partID = PartID.make(`prt_goal_projection_${messageID.slice("msg_goal_projection_".length)}`)
        const provenance = SessionTurnProvenance.host(value.source, { ref: value.ref })
        const existing = yield* MessageV2.get({ sessionID, messageID }).pipe(Effect.option)
        if (Option.isSome(existing)) {
          const stored = existing.value
          if (stored.info.role !== "user" || !SessionTurnProvenance.hasHostCorrelation(stored, value.source, value.ref))
            return yield* Effect.die(`Goal projection message ${messageID} conflicts with its deterministic identity`)
          const exact =
            stored.parts.length === 1 &&
            stored.parts[0]?.type === "text" &&
            stored.parts[0].synthetic === true &&
            stored.parts[0].text === value.text
          if (exact) continue
          if (stored.parts.length > 0)
            return yield* Effect.die(`Goal projection message ${messageID} has conflicting durable parts`)
          // Crash repair: message publication committed but its sole text part
          // did not. Stable message/part ids make the second half idempotent.
          yield* sessions.updatePart({
            id: partID,
            messageID,
            sessionID,
            type: "text",
            text: value.text,
            synthetic: true,
          } satisfies SessionV1.TextPart)
          published++
          continue
        }

        yield* sessions.updateMessage({
          id: messageID,
          role: "user",
          provenance,
          sessionID,
          time: { created: Date.now() },
          agent: anchor.agent,
          model: anchor.model,
        } satisfies SessionV1.User)
        yield* sessions.updatePart({
          id: partID,
          messageID,
          sessionID,
          type: "text",
          text: value.text,
          synthetic: true,
        } satisfies SessionV1.TextPart)
        published++
      }
      return published
    })

    const reconcileTodoState = Effect.fn("SessionPrompt.reconcileTodoState")(function* (
      sessionID: SessionID,
      messages: SessionV1.WithParts[],
    ) {
      const compaction = MessageV2.latestCompletedCompaction(messages)
      const current = new Map<string, SessionV1.WithParts>()
      for (const message of messages) {
        if (!SessionTurnProvenance.isStateProjectionTurn(message)) continue
        if (message.info.role !== "user" || message.info.provenance?.owner !== "host") continue
        if (message.info.provenance.source !== SessionTodoProjection.SOURCE) continue
        if (compaction && !isAfterV1(message.info, compaction.info)) continue
        const previous = current.get(SessionTodoProjection.SOURCE)
        if (!previous || isAfterV1(message.info, previous.info)) current.set(SessionTodoProjection.SOURCE, message)
      }

      const loaded = yield* SessionTodoRepository.readBounded(
        database.readDb,
        sessionID as never,
        SessionTodoProjection.MAX_ITEMS,
      ).pipe(
        Effect.map((value) => ({ status: "available" as const, ...value })),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          () => Effect.succeed({ status: "unavailable" as const }),
        ),
      )
      const previous = current.get(SessionTodoProjection.SOURCE)
      // After compaction the effective projection is reset, but compacted tool
      // history may still summarize an older plan. Publish explicit current
      // truth (none/unavailable) so stale summary text is visibly superseded.
      const mustSupersede = previous !== undefined || compaction !== undefined
      const value =
        loaded.status === "unavailable"
          ? mustSupersede
            ? SessionTodoProjection.unavailableSection()
            : undefined
          : loaded.total === 0
            ? mustSupersede
              ? SessionTodoProjection.noneSection()
              : undefined
            : SessionTodoProjection.section(loaded)
      if (!value) return 0

      const anchor = MessageV2.latest(messages).user
      if (!anchor) return 0

      if (previous) {
        const previousProvenance =
          previous.info.role === "user" && previous.info.provenance?.owner === "host"
            ? previous.info.provenance
            : undefined
        if (!previousProvenance)
          return yield* Effect.die(`Malformed ${SessionTodoProjection.SOURCE} projection: ${previous.info.id}`)
        if (previousProvenance.ref === value.ref) {
          const exact =
            previous.parts.length === 1 &&
            previous.parts[0]?.type === "text" &&
            previous.parts[0].synthetic === true &&
            previous.parts[0].text === value.text
          if (exact) return 0
          if (previous.parts.length > 0)
            return yield* Effect.die(
              `Todo projection ${previous.info.id} claims the current semantic digest with different bytes`,
            )
        }
      }

      const messageID = MessageID.make(
        SessionTodoProjection.publicationMessageID({
          sessionID: sessionID as never,
          section: value,
          ...(compaction ? { resetBoundary: compaction.info.id as never } : {}),
          ...(previous ? { predecessor: previous.info.id as never } : {}),
        }),
      )
      const partID = PartID.make(`prt_todo_projection_${messageID.slice("msg_todo_projection_".length)}`)
      const provenance = SessionTurnProvenance.host(value.source, { ref: value.ref })
      const existing = yield* MessageV2.get({ sessionID, messageID }).pipe(Effect.option)
      if (Option.isSome(existing)) {
        const stored = existing.value
        if (stored.info.role !== "user" || !SessionTurnProvenance.hasHostCorrelation(stored, value.source, value.ref))
          return yield* Effect.die(`Todo projection message ${messageID} conflicts with its deterministic identity`)
        const exact =
          stored.parts.length === 1 &&
          stored.parts[0]?.type === "text" &&
          stored.parts[0].synthetic === true &&
          stored.parts[0].text === value.text
        if (exact) return 0
        if (stored.parts.length > 0)
          return yield* Effect.die(`Todo projection message ${messageID} has conflicting durable parts`)
        yield* sessions.updatePart({
          id: partID,
          messageID,
          sessionID,
          type: "text",
          text: value.text,
          synthetic: true,
        } satisfies SessionV1.TextPart)
        return 1
      }

      yield* sessions.updateMessage({
        id: messageID,
        role: "user",
        provenance,
        sessionID,
        time: { created: Date.now() },
        agent: anchor.agent,
        model: anchor.model,
      } satisfies SessionV1.User)
      yield* sessions.updatePart({
        id: partID,
        messageID,
        sessionID,
        type: "text",
        text: value.text,
        synthetic: true,
      } satisfies SessionV1.TextPart)
      return 1
    })

    const materializeGoalContinuation = Effect.fn("SessionPrompt.materializeGoalContinuation")(function* (
      reservation: GoalAutomation.Reservation,
      messages: SessionV1.WithParts[],
    ) {
      const sessionID = SessionID.make(reservation.sessionID)
      // A continuation reservation is one logical worker cycle, but compaction
      // is an execution-context reset inside that cycle. If the original
      // continuation turn fell behind the latest completed compaction boundary,
      // republish the same reservation after that boundary with deterministic
      // epoch-specific ids. This preserves the auditor's exact handoff across
      // compaction/restart without manufacturing a new Goal decision.
      const visible = messages.findLast((message) =>
        SessionTurnProvenance.hasGoalContinuationReservation(message, reservation.id),
      )
      const resetBoundary = visible ? undefined : MessageV2.latestCompletedCompaction(messages)
      const resetBoundaryID = resetBoundary?.info.id
      const stableMessageID = goalContinuationMessageID(reservation.id, resetBoundaryID)
      const stablePartID = goalContinuationPartID(reservation.id, resetBoundaryID)
      let sourceMessageID = reservation.sourceMessageID ? MessageID.make(reservation.sourceMessageID) : undefined

      // Modern reservations always have a causal source and therefore take only
      // direct indexed lookups. The transcript scan below is deliberately
      // quarantined to pre-migration reservations that could not persist it.
      let existing = visible
        ? Option.some(visible)
        : yield* MessageV2.get({ sessionID, messageID: stableMessageID }).pipe(Effect.option)
      if (Option.isNone(existing) && !sourceMessageID) {
        const legacy = yield* sessions
          .findMessage(sessionID, (message) =>
            SessionTurnProvenance.hasGoalContinuationReservation(message, reservation.id),
          )
          .pipe(Effect.orDie)
        if (Option.isSome(legacy)) {
          const turn = legacy.value
          if (
            turn.info.role !== "user" ||
            !SessionTurnProvenance.hasGoalContinuationReservation(turn, reservation.id)
          ) {
            throw new Error(`Goal continuation identity collision for reservation ${reservation.id}`)
          }
          sourceMessageID = SessionTurnProvenance.goalContinuationSourceMessageID(turn)
          // Before a compaction reset this is the historical idempotency path.
          // After a reset the old turn is intentionally not "existing": use it
          // only to recover causal lineage, then republish the same reservation
          // with the deterministic reset-epoch identity selected above.
          if (!resetBoundary) existing = legacy
        }
      }

      if (Option.isSome(existing)) {
        const turn = existing.value
        if (turn.info.role !== "user" || !SessionTurnProvenance.hasGoalContinuationReservation(turn, reservation.id)) {
          throw new Error(`Goal continuation identity collision for reservation ${reservation.id}`)
        }
        const persistedSource = SessionTurnProvenance.goalContinuationSourceMessageID(turn)
        if (sourceMessageID && persistedSource !== sourceMessageID) {
          throw new Error(`Goal continuation causal source mismatch for reservation ${reservation.id}`)
        }
        sourceMessageID ??= persistedSource
        const complete = turn.parts.some(
          (part) => part.type === "text" && part.synthetic === true && part.text === reservation.prompt,
        )
        if (complete) return false
        if (turn.parts.length > 0) {
          throw new Error(`Goal continuation content conflict for reservation ${reservation.id}`)
        }
        yield* sessions.updatePart({
          id: stablePartID,
          messageID: turn.info.id,
          sessionID,
          type: "text",
          text: reservation.prompt,
          synthetic: true,
        } satisfies SessionV1.TextPart)
        return true
      }

      let source: SessionV1.WithParts | undefined
      if (sourceMessageID) {
        source = Option.getOrUndefined(
          yield* MessageV2.get({ sessionID, messageID: sourceMessageID }).pipe(Effect.option),
        )
        if (!source) {
          throw new Error(`Goal continuation cannot start because causal worker turn ${sourceMessageID} is missing`)
        }
      } else {
        // Compatibility only: old reservation rows predate durable causal
        // lineage. New reservations never reach this history-hydrating path.
        source = Option.getOrUndefined(
          yield* sessions.findMessage(sessionID, SessionTurnProvenance.isWorkerPromptTurn).pipe(Effect.orDie),
        )
        sourceMessageID = source?.info.id
      }
      if (!source || source.info.role !== "user" || !SessionTurnProvenance.isWorkerPromptTurn(source)) {
        throw new Error("Goal continuation cannot start because the Session has no worker prompt")
      }

      const continuationUser: SessionV1.User = {
        ...source.info,
        id: stableMessageID,
        provenance: SessionTurnProvenance.hostDerived(SessionTurnProvenance.Source.GoalContinuation, source.info, {
          ref: reservation.id,
        }),
        time: {
          created: resetBoundary ? Math.max(Date.now(), resetBoundary.info.time.created + 1) : reservation.createdAt,
        },
      }
      // These are intentionally two durable events. Stable ids make the pair
      // convergent: if the process dies after MessageUpdated, restart observes
      // that exact row and publishes only the missing PartUpdated.
      yield* sessions.updateMessage(continuationUser)
      yield* sessions.updatePart({
        id: stablePartID,
        messageID: continuationUser.id,
        sessionID,
        type: "text",
        text: reservation.prompt,
        synthetic: true,
      } satisfies SessionV1.TextPart)
      return true
    })

    const settleAbandonedAssistants = Effect.fn("SessionPrompt.settleAbandonedAssistants")(function* (
      sessionID: SessionID,
      messages: readonly SessionV1.WithParts[],
    ) {
      let repaired = 0
      const activeUser = MessageV2.latest([...messages]).user
      for (const message of messages) {
        if (message.info.role !== "assistant" || message.info.time.completed) continue
        const completed = Date.now()
        const assistant = message.info
        if (!assistant.error && !assistant.finish) {
          if (activeUser?.id === assistant.parentID) assistant.finish = "unknown"
          else
            assistant.error = MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
              providerID: assistant.providerID,
              aborted: true,
            })
        }
        assistant.time.completed = completed

        // Repair children first. The assistant completion row is the durable
        // commit marker: if this process dies mid-repair, the next activation
        // still sees an unfinished assistant and safely retries the operation.
        for (const part of message.parts) {
          if (part.type === "tool" && (part.state.status === "pending" || part.state.status === "running")) {
            const start = part.state.status === "running" ? part.state.time.start : completed
            const metadata =
              "metadata" in part.state && part.state.metadata && typeof part.state.metadata === "object"
                ? part.state.metadata
                : {}
            yield* sessions.updatePart({
              ...part,
              state: {
                status: "error",
                input: part.state.input,
                error: "Tool execution aborted",
                metadata: { ...metadata, interrupted: true },
                time: { start, end: completed },
              },
            })
            continue
          }
          if (part.type === "text" && part.time && part.time.end === undefined) {
            yield* sessions.updatePart({ ...part, time: { ...part.time, end: completed } })
            continue
          }
          if (part.type === "reasoning" && part.time.end === undefined) {
            yield* sessions.updatePart({ ...part, time: { ...part.time, end: completed } })
          }
        }
        yield* sessions.updateMessage(assistant)
        repaired++
      }
      if (repaired > 0) {
        yield* Effect.logWarning("repaired abandoned assistant state before Session activation", {
          sessionID,
          repaired,
        })
      }
      return repaired
    })

    const runLoopBody: (
      sessionID: SessionID,
      historyProjection: DrainHistory,
    ) => Effect.Effect<SessionV1.WithParts, RunLoopError, Database.Service> = Effect.fn(
      "SessionPrompt.runBody",
    )(function* (sessionID: SessionID, historyProjection: DrainHistory) {
      const ctx = yield* InstanceState.context
      let structured: unknown
      let step = 0
      let spad: SpadSupervisor | undefined
      let spadStarted = false
      let spadAuditRemaining = 4
      let turn: TurnCheckpoint.Turn | undefined
      let titleStarted = false
      let goalReservation: GoalAutomation.Reservation | undefined
      let materializedGoalReservationID: string | undefined
      let goalCycleUserFence: number | undefined
      let goalCycleUserFenceCaptured = false
      let recoveryGenerationPending: number | undefined
      // The exact model/route resolved for the provider step that produced the
      // latest assistant turn. Background compaction may only schedule from a
      // completed text-only turn using this already-resolved identity; it must
      // never pay a second provider/route resolution in the quiescence path.
      let primaryTurnModel: Provider.Model | undefined
      let primaryTurnRoute: ProviderRouteResolution.RouteAttribution | undefined
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      // Hard pause gate (V1): a paused session must not start any provider
      // work. Prompt admission already gates, but direct loop callers (resume,
      // summarize, command) and in-flight wake races need the same check.
      if (session.pausedAt !== undefined) {
        yield* state.deferPending(sessionID)
        return yield* lastAssistant(sessionID)
      }
      // Capture genuine-user authority before provider work, not after the
      // timeout; a concurrent user must fence obsolete autonomous recovery.
      let providerTimeoutUserFence = yield* SessionInput.latestUserSeq(db, sessionID)

      while (true) {
        yield* status.set(sessionID, { type: "busy" })
        yield* Effect.logInfo("loop", { "session.id": sessionID, step })

        // Recovery is an activation-boundary concern. Once an ordinary drain is
        // running, inner tool/provider cycles must not pay another SQLite point
        // lookup on every step. A renewed limit always stops this drain and the
        // next activation starts again at step zero.
        if (step === 0) {
          // A recovery cursor is an execution fence, not merely a notification.
          // Pre-existing queued user messages must remain durable but blocked
          // until the interrupted turn is continued. A genuinely newer user
          // admission advances latestUserSeq and revokes that authority.
          const recovery = yield* SessionLimitRecovery.get(db, sessionID)
          if (recovery) {
            const recoveryHistory = yield* historyProjection.history()
            const continuationID = MessageID.make(recovery.continuationID)
            const completedContinuation = recoveryHistory.some(
              (message) =>
                message.info.role === "assistant" &&
                message.info.parentID === continuationID &&
                message.info.time.completed !== undefined,
            )
            if (completedContinuation) {
              // Crash-safe completion repair: the provider cycle already reached
              // its durable assistant commit marker but the process died before
              // retiring/clearing the cursor. Never replay that completed turn.
              yield* retireLimitRecoveryContinuations(recoveryHistory)
              yield* clearLimitRecovery(sessionID, recovery.generation)
            } else {
              const latestUserSeq = yield* SessionInput.latestUserSeq(db, sessionID)
              const superseded =
                recovery.expectedLatestUserSeq !== undefined
                  ? (latestUserSeq ?? -1) > recovery.expectedLatestUserSeq
                  : latestUserSeq !== undefined
              if (superseded) {
                yield* clearLimitRecovery(sessionID, recovery.generation)
              } else {
                const resetAt = recovery.resetAt === undefined ? undefined : DateTime.toEpochMillis(recovery.resetAt)
                const trustedReset = recovery.resetSource === "retry-after" || recovery.resetSource === "provider"
                const due =
                  recovery.manualResume ||
                  (recovery.autoResume && trustedReset && resetAt !== undefined && resetAt <= Date.now())

                if (!due) {
                  // releaseIfDrained normally keeps the same execution generation
                  // alive whenever SessionInput is pending. Limit recovery is the
                  // exception: queued work is intentionally held behind this cursor
                  // and must not hammer the exhausted provider before reset.
                  yield* state.deferPending(sessionID)
                  return yield* lastAssistant(sessionID)
                }

                const gate = yield* interactionGate({
                  sessionID,
                  questions: () => question.list(),
                  permissions: () => permission.list(),
                })
                if (gate.blocked) {
                  // Never bypass a human interaction gate just because a provider
                  // budget reset. Keep both the recovery cursor and queued input
                  // durable; the next explicit interaction/wake re-evaluates them.
                  yield* state.deferPending(sessionID)
                  return yield* lastAssistant(sessionID)
                }

                const stopped = Option.getOrUndefined(
                  yield* MessageV2.get({
                    sessionID,
                    messageID: MessageID.make(String(recovery.sourceAssistantMessageID)),
                  }).pipe(Effect.option),
                )
                const stoppedAssistant = stopped?.info.role === "assistant" ? stopped.info : undefined
                const parent = stoppedAssistant?.parentID
                  ? Option.getOrUndefined(
                      yield* MessageV2.get({ sessionID, messageID: MessageID.make(stoppedAssistant.parentID) }).pipe(
                        Effect.option,
                      ),
                    )
                  : undefined
                const selectedModelChanged =
                  !recovery.manualResume &&
                  session.model !== undefined &&
                  (session.model.providerID !== recovery.providerID ||
                    session.model.id !== recovery.modelID ||
                    (session.model.accountID ?? undefined) !== recovery.accountID)
                if (
                  !stoppedAssistant ||
                  stoppedAssistant.time.completed === undefined ||
                  stoppedAssistant.providerID !== recovery.providerID ||
                  stoppedAssistant.modelID !== recovery.modelID ||
                  parent?.info.role !== "user" ||
                  parent.info.model.providerID !== recovery.providerID ||
                  parent.info.model.modelID !== recovery.modelID ||
                  (parent.info.model.accountID ?? undefined) !== recovery.accountID ||
                  session.pausedAt !== undefined ||
                  session.time.archived !== undefined ||
                  selectedModelChanged
                ) {
                  yield* clearLimitRecovery(sessionID, recovery.generation)
                } else {
                  const parentInfo = parent.info
                  const executionModel =
                    recovery.manualResume && session.model
                      ? {
                          providerID: ProviderV2.ID.make(session.model.providerID),
                          id: ModelV2.ID.make(session.model.id),
                          ...(session.model.accountID === undefined ? {} : { accountID: session.model.accountID }),
                          ...(session.model.variant ? { variant: ModelV2.VariantID.make(session.model.variant) } : {}),
                        }
                      : {
                          providerID: ProviderV2.ID.make(recovery.providerID),
                          id: ModelV2.ID.make(recovery.modelID),
                          ...(recovery.accountID === undefined ? {} : { accountID: recovery.accountID }),
                          ...(parentInfo.model.variant
                            ? { variant: ModelV2.VariantID.make(parentInfo.model.variant) }
                            : {}),
                        }
                  const inputID = CurrentSessionMessage.ID.make(recovery.continuationID)
                  const admitted = yield* SessionInput.admitSynthetic(db, events, {
                    id: inputID,
                    sessionID: CoreSessionSchema.ID.make(sessionID),
                    content: { text: "Continue where you left off." },
                    origin: SessionInput.SyntheticOrigin.make({
                      producer: SharedTurnProvenance.Source.RecoveryContinuation,
                      actor: { type: "host" },
                      ref: recovery.continuationID,
                      cause: {
                        sessionID: CoreSessionSchema.ID.make(sessionID),
                        messageID: CurrentSessionMessage.ID.make(parentInfo.id),
                      },
                    }),
                    execution: {
                      agent: parentInfo.agent,
                      model: executionModel,
                    },
                    admissionClass: "automatic",
                    delivery: "queue",
                    userPreemptible: true,
                    expectedLatestUserSeq: recovery.expectedLatestUserSeq,
                  }).pipe(
                    Effect.map((entry) => ({ state: "admitted" as const, entry })),
                    Effect.catchDefect((defect) =>
                      defect instanceof SessionInput.AdmissionFenceConflict
                        ? Effect.succeed({ state: "superseded" as const })
                        : Effect.die(defect),
                    ),
                  )

                  if (admitted.state === "superseded") {
                    // The human-focus fence is checked in the same durable event
                    // transaction as admission. A User that wins that race owns
                    // the Session; retire this stale recovery generation.
                    yield* clearLimitRecovery(sessionID, recovery.generation)
                  } else {
                    let entry = admitted.entry
                    if (entry.promotedSeq === undefined && entry.revokedSeq === undefined) {
                      yield* SessionInput.promoteSyntheticByID(db, events, {
                        sessionID: CoreSessionSchema.ID.make(sessionID),
                        id: inputID,
                        admissionClass: "automatic",
                        delivery: "queue",
                      })
                      entry = (yield* SessionInput.findEntry(db, inputID)) ?? entry
                    }

                    if (entry.promotedSeq === undefined || entry.revokedSeq !== undefined) {
                      // A concurrent User admission can revoke the preemptible
                      // recovery after admission but before promotion. Never
                      // reconstruct or directly append the continuation.
                      yield* clearLimitRecovery(sessionID, recovery.generation)
                    } else {
                      yield* telemetry.startTurn(sessionID)
                      // Do not delete the cursor at materialization. It is the
                      // crash-recovery authority until this provider cycle
                      // actually returns. Re-entry sees the same deterministic
                      // promoted SessionInput and cannot duplicate dispatch.
                      recoveryGenerationPending = recovery.generation
                    }
                  }
                }
              }
            }
          }
        }

        // Admission and execution are separate decisions. At each provider-cycle
        // boundary choose exactly one canonical SessionInput lane and snapshot
        // the aggregate sequence before promotion. The lane is homogeneous by
        // admission class; arrivals after the cutoff belong to the next cycle.
        //
        // Do this BEFORE Goal reservation claiming or history loading so a
        // genuine User/host arrival cannot be overtaken by autonomous work.
        let promotedClass: SessionInput.AdmissionClass | undefined
        while (recoveryGenerationPending === undefined) {
          const lane = yield* SessionInput.nextPendingLane(db, sessionID)
          if (!lane) break
          const cutoff = yield* EventV2.latestSequence(db, sessionID)
          const result = yield* SessionInput.promoteLane(db, events, sessionID, lane, cutoff, "v1")
          if (result.promoted > 0) {
            promotedClass = lane.admissionClass
            // Promotion is the first producer-owned proof that this queued lane
            // became the active user-visible turn. Provider/tool continuations
            // below intentionally do not reset this clock.
            yield* telemetry.startTurn(sessionID)
            break
          }
          // A selected row may lose the promote-vs-revoke CAS. Re-evaluate the
          // fixed priority lanes rather than manufacturing an empty provider
          // cycle or falling through to autonomous Goal work.
        }
        const recoveryGenerationForCycle = recoveryGenerationPending
        const recoveryWasMaterialized = recoveryGenerationForCycle !== undefined
        recoveryGenerationPending = undefined

        if (promotedClass === "user") {
          providerTimeoutUserFence = yield* SessionInput.latestUserSeq(db, sessionID)
          // Human input supersedes autonomous Goal continuation authority.
          yield* goalAutomation.cancel(sessionID)
          goalReservation = undefined
          materializedGoalReservationID = undefined
          goalCycleUserFence = yield* SessionInput.latestPromotedUserSeq(db, sessionID)
          goalCycleUserFenceCaptured = true
        } else if (promotedClass !== undefined && goalReservation) {
          // Host/automatic inbox work wins this cycle, but unlike genuine User
          // input it does not cancel the Goal. Release the claimed reservation so
          // it can be reclaimed after the higher-priority cycle settles.
          yield* goalAutomation.release({ sessionID, reservationID: goalReservation.id })
          goalReservation = undefined
          materializedGoalReservationID = undefined
        }
        if (promotedClass === undefined && !goalReservation && !recoveryWasMaterialized) {
          goalReservation = yield* goalAutomation.claim(sessionID)
        }
        if (goalReservation) {
          goalCycleUserFence = goalReservation.expectedLatestUserSeq
          goalCycleUserFenceCaptured = true
        }

        let msgs = yield* historyProjection.history()
        if (step === 0 && (yield* settleAbandonedAssistants(sessionID, msgs)) > 0) {
          msgs = yield* historyProjection.history()
        }
        if ((yield* reconcileGoalState(sessionID, msgs)) > 0) {
          msgs = yield* historyProjection.history()
        }
        if ((yield* reconcileTodoState(sessionID, msgs)) > 0) {
          msgs = yield* historyProjection.history()
        }
        if (goalReservation && materializedGoalReservationID !== goalReservation.id && !recoveryWasMaterialized) {
          // A Goal continuation is a new semantic turn. Any speculative summary
          // prepared from the pre-continuation prefix is no longer reusable.
          yield* compaction.cancelBackground({ sessionID })
          const changed = yield* materializeGoalContinuation(goalReservation, msgs).pipe(
            Effect.onError(() => goalAutomation.release({ sessionID, reservationID: goalReservation!.id })),
          )
          if (changed) {
            // A materialized Goal continuation is a fresh semantic turn even
            // though the same Session drain stays busy across the handoff.
            yield* telemetry.startTurn(sessionID)
            msgs = yield* historyProjection.history()
          }
          materializedGoalReservationID = goalReservation.id
        }
        // ── Conversation Control: Effective Context Compiler ─────
        // Fork-owned seam (see FORK.md). Filters excluded/pinned/edits before
        // provider lowering. Best-effort — falls back to canonical on error.
        {
          const maybeCompiled = yield* Effect.gen(function* () {
            const { EffectiveContextCompiler } = yield* Effect.promise(() => import("./context/compiler"))
            const compiled = yield* EffectiveContextCompiler.compileForSession({
              messages: msgs,
              sessionID,
            }).pipe(Effect.provideService(Database.Service, database))
            // A zero-overlay compile returns the exact canonical messages.
            // Validation would only scan the full transcript and then fall
            // back to those same bytes; validate when overlays can change it.
            const issues = compiled.hadOverlays
              ? EffectiveContextCompiler.validateEffectiveHistory(compiled.effective)
              : []
            if (issues.length > 0) {
              yield* Effect.logWarning("effective context validation warnings", {
                sessionID,
                issues,
              })
              return undefined
            }
            if (compiled.warnings.length > 0) {
              yield* Effect.logWarning("effective context compiler warnings", {
                sessionID,
                warnings: compiled.warnings,
              })
            }
            return compiled
          }).pipe(
            Effect.catch((e) =>
              Effect.logWarning("effective context compile failed — using canonical", {
                sessionID,
                error: String(e),
              }).pipe(Effect.as(undefined)),
            ),
            Effect.catchDefect((e) =>
              Effect.logWarning("effective context compile defect — using canonical", {
                sessionID,
                error: String(e),
              }).pipe(Effect.as(undefined)),
            ),
          )
          if (maybeCompiled) msgs = maybeCompiled.effective
        }

        const { user: activeUser, assistant: previousAssistant, finished: lastFinished, tasks } = MessageV2.latest(msgs)
        if (!activeUser) throw new Error("No user message found in stream. This should never happen.")
        let lastUser = activeUser

        const lastUserMsg = msgs.findLast((msg) => msg.info.role === "user" && msg.info.id === lastUser.id)
        const causalRootID = SessionTurnProvenance.causalRootMessageID(lastUserMsg)
        let causalRootMsg =
          causalRootID === undefined ? undefined : msgs.findLast((message) => message.info.id === causalRootID)
        if (!causalRootMsg && causalRootID) {
          // Compaction may legitimately remove the original worker turn from the
          // provider history. Provenance still names it exactly, so recover that
          // one row by primary key instead of scanning/hydrating transcript pages.
          causalRootMsg = Option.getOrUndefined(
            yield* MessageV2.get({ sessionID, messageID: causalRootID }).pipe(Effect.option),
          )
        }
        const workerRootMsg =
          causalRootMsg && SessionTurnProvenance.isWorkerPromptTurn(causalRootMsg) ? causalRootMsg : undefined

        // A provider stream that ended without a terminal finish reason needs a
        // real host-owned turn boundary before another assistant generation.
        // Persist this as a V1 compatibility Synthetic turn instead of adding a
        // request-only provider message. The next loop iteration will parent the
        // assistant to this turn while inherited worker capabilities come from
        // the explicit causal root above.
        if (previousAssistant?.finish === "unknown" && previousAssistant.parentID === lastUser.id) {
          const continuation: SessionV1.User = {
            ...lastUser,
            id: MessageID.ascending(),
            provenance: SessionTurnProvenance.hostDerived(
              SessionTurnProvenance.Source.UnknownFinishContinuation,
              lastUser,
              { ref: previousAssistant.id },
            ),
            time: { created: Date.now() },
          }
          yield* sessions.updateMessage(continuation)
          yield* sessions.updatePart({
            id: PartID.ascending(),
            messageID: continuation.id,
            sessionID,
            type: "text",
            text: UNKNOWN_FINISH_CONTINUATION_PROMPT,
            synthetic: true,
          } satisfies SessionV1.TextPart)
          continue
        }

        // Destructive SPAD-R recovery remains explicitly opt-in. The bounded
        // veto-only auditor is enabled by default, so an ordinary turn still
        // runs SPAD in observe-only mode to collect ambiguous evidence without
        // gaining authority to mutate or abort model output.
        if (!spadStarted && lastUserMsg) {
          const experimental = (yield* config.get()).experimental
          const recoveryEnabled = experimental?.spad_recovery === true
          const auditorEnabled = SpadAuditor.enabled(experimental?.spad_auditor)
          if (recoveryEnabled || auditorEnabled) {
            const userText = visibleWorkerPromptText(workerRootMsg)
            spad = new SpadSupervisor()
            const policy = makeTurnPolicy(userText, lastUser.format?.type === "json_schema")
            spad.beginTurn(
              experimental?.spad_observe_only || !recoveryEnabled ? { ...policy, observeOnly: true } : policy,
            )
            spadStarted = true
          }
        }

        const lastAssistantMsg = msgs.findLast(
          (msg) => msg.info.role === "assistant" && msg.info.id === previousAssistant?.id,
        )
        // Some providers return "stop" even when the assistant message contains
        // tool calls. Keep the loop running so tool results can be sent back to
        // the model, but ignore cleanup-marked interrupted orphans.
        const hasToolCalls =
          lastAssistantMsg?.parts.some(
            (part) => part.type === "tool" && !part.metadata?.providerExecuted && !isOrphanedInterruptedTool(part),
          ) ?? false

        if (
          previousAssistant?.finish &&
          !["tool-calls", "unknown"].includes(previousAssistant.finish) &&
          !hasToolCalls &&
          previousAssistant.parentID === lastUser.id &&
          !goalReservation
        ) {
          const hasPendingIngress = yield* ingress.hasPending(sessionID).pipe(Effect.catch(() => Effect.succeed(false)))
          let gated = false
          if (hasPendingIngress) {
            gated = (yield* interactionGate({
              sessionID,
              questions: () => question.list(),
              permissions: () => permission.list(),
            })).blocked
            if (!gated) {
              yield* Effect.logInfo("loop continuing for pending monitor ingress", { sessionID })
              // don't break — next iteration will drain ingress as system context
            } else {
              yield* Effect.logInfo("loop not continuing — ingress gated", { sessionID })
            }
          }
          if (!hasPendingIngress || gated) {
            const orphan = lastAssistantMsg?.parts.find(
              (part): part is SessionV1.ToolPart => part.type === "tool" && isOrphanedInterruptedTool(part),
            )
            if (orphan) {
              yield* Effect.logWarning("loop exit with orphaned interrupted tool", {
                "session.id": sessionID,
                messageID: previousAssistant.id,
                tool: orphan.tool,
                callID: orphan.callID,
              })
            }
            // Quiescence is the only safe scheduling point: the turn is
            // terminal, no newer input is pending, and the effective history
            // and measured tokens are already loaded. Scheduling from the
            // next loop iteration is unreachable because this branch breaks.
            if (
              lastFinished &&
              lastFinished.summary !== true &&
              lastFinished.finish === "stop" &&
              lastFinished.parentID === lastUser.id &&
              !hasToolCalls &&
              primaryTurnModel &&
              primaryTurnModel.providerID === lastFinished.providerID &&
              primaryTurnModel.id === lastFinished.modelID
            ) {
              yield* compaction.startBackground({
                parentID: lastUser.id,
                messages: msgs,
                sessionID,
                tokens: lastFinished.tokens,
                primaryModel: primaryTurnModel,
                ...(primaryTurnRoute ? { route: primaryTurnRoute } : {}),
              })
            }
            yield* Effect.logInfo("exiting loop", { "session.id": sessionID })
            break
          }
          // else: pending ingress present, not gated → continue loop to process event
        }

        // Allocate a checkpoint only after proving this iteration will actually
        // execute work. A quiescent wake may exist solely to reconcile durable
        // state (for example after compaction or a terminal Goal audit);
        // allocating before the terminal-assistant gate creates a duplicate
        // checkpoint for the same canonical worker root.
        if (step === 0 && turn === undefined) {
          const checkpointUserMessageID = SessionTurnProvenance.checkpointRootMessageID(lastUserMsg) ?? lastUser.id
          turn = yield* turnCheckpoint.begin({ sessionID, userMessageID: checkpointUserMessageID }).pipe(
            Effect.catch((err) =>
              Effect.logWarning("turn checkpoint begin failed", {
                "session.id": sessionID,
                error: String(err),
              }).pipe(Effect.as(undefined)),
            ),
          )
        }

        step++
        // The durable SessionInput row retains the trusted producer's route
        // intent even though the V1 compatibility projection intentionally
        // keeps model/account identity separate. Resolve exactly one committed
        // ProviderRoute before materializing any provider/client transport.
        const routeInput = workerRootMsg
          ? yield* SessionInput.findEntry(db, CurrentSessionMessage.ID.make(workerRootMsg.info.id))
          : undefined
        const frozenExecution = routeInput?.item.type === "user" ? routeInput.item.execution : undefined
        if (frozenExecution) {
          // The canonical admission, not the mutable Session selector or a
          // host-derived continuation's compatibility defaults, owns this
          // task's execution. Reject a modified root before provider routing.
          if (routeInput?.sessionID !== sessionID || routeInput.promotedSeq === undefined ||
            routeInput.revokedSeq !== undefined || workerRootMsg?.info.role !== "user" ||
            !SessionInput.sameUserExecution(frozenExecution,
              SessionInput.userExecutionFromV1(workerRootMsg.info.agent, workerRootMsg.info.model)))
            return yield* Effect.die(new Error("Confirmed task execution selection no longer matches its durable root"))
          const selected = frozenExecution.model
          lastUser = { ...lastUser, agent: frozenExecution.agent, model: {
            providerID: selected.providerID, modelID: selected.id,
            ...(selected.accountID === undefined ? {} : { accountID: selected.accountID }),
            ...(selected.variant === undefined ? {} : { variant: selected.variant }),
            ...(selected.routeIntent === undefined ? {} : { routeIntent: selected.routeIntent }),
          } }
        }
        const matchesSelectedModel = (model: { providerID: string; modelID: string; accountID?: string } | undefined) =>
          !!model &&
          model.providerID === String(lastUser.model.providerID) &&
          model.modelID === String(lastUser.model.modelID) &&
          // A protected worker origin may carry a hard-pinned account while
          // the legacy V1 host prompt names only provider/model. An omitted
          // account on the turn must inherit that protected selection; only
          // an explicit, different turn account invalidates the match.
          (lastUser.model.accountID === undefined || model.accountID === lastUser.model.accountID)
        const rootExecution = routeInput?.item.type === "synthetic" ? routeInput.item.execution : undefined
        const rootRouteIntent = matchesSelectedModel(
          rootExecution?.model
            ? {
                providerID: String(rootExecution.model.providerID),
                modelID: String(rootExecution.model.id),
                accountID: rootExecution.model.accountID,
              }
            : undefined,
        )
          ? rootExecution?.routeIntent
          : undefined
        const delegationModel = SessionMetadataOwnership.workerDelegation(session.metadata)?.model
        const workerRouteIntent = matchesSelectedModel(
          delegationModel
            ? {
                providerID: delegationModel.providerID,
                modelID: delegationModel.modelID,
                accountID: delegationModel.accountID,
              }
            : undefined,
        )
          ? delegationModel?.routeIntent
          : undefined
        const userOwnedTurn = SessionTurnProvenance.resolveInfo(lastUser)?.owner === "user"
        const routeIntent = frozenExecution ? frozenExecution.model.routeIntent : userOwnedTurn
          ? lastUser.model.routeIntent
          : rootRouteIntent ?? workerRouteIntent ?? lastUser.model.routeIntent
        const routed = yield* provider
          .resolveRoutedModel({
            sessionID: CoreSessionSchema.ID.make(sessionID),
            providerID: lastUser.model.providerID,
            modelID: lastUser.model.modelID,
            ...(lastUser.model.accountID ? { accountID: lastUser.model.accountID } : {}),
            ...(routeIntent ? { routeIntent } : {}),
            ...(requiresAccountBackedHostedRoute({
              hostedProvider: Provider.isHostedZenProvider(lastUser.model.providerID),
              agent: lastUser.agent,
              sessionAgent: session.agent,
            })
              ? { executionPurpose: "special-agent" as const }
              : {}),
          })
          .pipe(
            Effect.catchIf(Provider.ModelNotFoundError.isInstance, (err) =>
              Effect.gen(function* () {
                const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
                yield* events.publish(Session.Event.Error, {
                  sessionID,
                  error: new NamedError.Unknown({
                    message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
                  }).toObject(),
                })
                return yield* Effect.die(err)
              }),
            ),
            Effect.catchTag("ProviderRouteResolutionError", (err) =>
              events
                .publish(Session.Event.Error, {
                  sessionID,
                  error: new NamedError.Unknown({ message: err.message }).toObject(),
                })
                .pipe(Effect.andThen(Effect.die(err))),
            ),
          )
        const providerRouteAttribution = routed?.route.attribution
        // A hard pin must have a committed matching account at the actual
        // worker dispatch boundary. Never turn an unavailable pin into a
        // direct-provider lookup with ambient credentials.
        const explicitPin = frozenExecution?.model.routeIntent?.kind === "account"
          ? frozenExecution.model.routeIntent.accountID : frozenExecution?.model.accountID
        if (explicitPin && (providerRouteAttribution?.routeKind !== "account" ||
          providerRouteAttribution.accountID !== explicitPin ||
          providerRouteAttribution.providerID !== frozenExecution?.model.providerID))
          return yield* Effect.die(new Error("Confirmed task account route unavailable"))
        const model =
          routed?.model ??
          (yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID, lastUser.model.accountID))
        primaryTurnModel = model
        primaryTurnRoute = providerRouteAttribution
        const routeAttribution = usageRoute(providerRouteAttribution)

        // Title is same-Session maintenance. Do not start it until the primary
        // route has committed; otherwise its "small/default" lookup can race the
        // route decision and silently select a different account.
        if (step === 1 && !titleStarted) {
          titleStarted = true
          yield* title({
            session,
            modelID: lastUser.model.modelID,
            providerID: lastUser.model.providerID,
            accountID: lastUser.model.accountID,
            history: msgs,
            ...(providerRouteAttribution ? { route: providerRouteAttribution } : {}),
          }).pipe(Effect.ignore, Effect.forkIn(scope))
        }

        const task = tasks.pop()

        if (task?.type === "subtask") {
          yield* handleSubtask({ task, model, lastUser, sessionID, session, msgs })
          continue
        }

        if (task?.type === "compaction") {
          const result = yield* compaction.process({
            messages: msgs,
            parentID: lastUser.id,
            sessionID,
            auto: task.auto,
            continueAfter: task.continueAfter,
            overflow: task.overflow,
            ...(providerRouteAttribution ? { route: providerRouteAttribution } : {}),
          })
          // A prompt can be admitted while compaction is generating its
          // summary. Re-read after compaction: the original continuation
          // decision predates that prompt, so stopping here would leave the
          // newly admitted user message stranded until another wake.
          const afterCompaction = yield* MessageV2.stream(sessionID).pipe(
            Effect.provideService(Database.Service, database),
          )
          // Compaction is the state reset boundary. Reconcile from the history
          // this branch already re-read for concurrent-user detection, avoiding
          // another full transcript query while ensuring current Goal state is
          // durable even when compaction stops rather than auto-continues.
          yield* reconcileGoalState(sessionID, MessageV2.filterCompacted(afterCompaction))
          yield* reconcileTodoState(sessionID, MessageV2.filterCompacted(afterCompaction))
          // Compaction is also an execution-context reset for an in-flight Goal
          // cycle. The reservation itself remains the same durable decision, but
          // its host continuation may now sit behind the compacted boundary.
          // Force the next iteration through the idempotent materializer so the
          // exact auditor handoff is visible in the post-compaction epoch.
          if (goalReservation) materializedGoalReservationID = undefined
          const newestUser = MessageV2.latest(afterCompaction).user
          const hasConcurrentUser =
            newestUser !== undefined &&
            (newestUser.time.created > lastUser.time.created ||
              (newestUser.time.created === lastUser.time.created && newestUser.id > lastUser.id))
          if (hasConcurrentUser) continue
          if (result === "stop") {
            // A failed compaction cannot safely retry the provider cycle, but it
            // also must not strand the Goal cursor as process-owned work. Requeue
            // the exact reservation for the next legitimate wake/recovery.
            if (goalReservation) {
              yield* goalAutomation.release({ sessionID, reservationID: goalReservation.id })
              goalReservation = undefined
              materializedGoalReservationID = undefined
            }
            break
          }
          // Manual compaction controls only ordinary chat autocontinue. If a
          // Goal reservation is already executing, Goal Mode's single server-
          // owned behavior remains authoritative and the same logical cycle must
          // resume after the maintenance boundary.
          if (!task.auto && !task.continueAfter && !goalReservation) break
          continue
        }

        if (
          lastFinished &&
          lastFinished.summary !== true &&
          (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
        ) {
          if (!workerRootMsg)
            throw new Error("Compaction cannot preserve causal provenance without a worker prompt root")
          yield* compaction.create({
            sessionID,
            agent: lastUser.agent,
            model: lastUser.model,
            sourceMessageID: workerRootMsg.info.id,
            auto: true,
          })
          continue
        }

        // Swarm agent mode comes from the Core projection over durable
        // membership, never from caller-supplied prompt input. The provider/
        // model tuple remains independently selected on lastUser.
        const swarmAgent = yield* swarms.executionAgentForSession(CoreSessionSchema.ID.make(sessionID))
        const agentName = swarmAgent ?? lastUser.agent
        const agent = yield* agents.get(agentName)
        if (!agent) {
          const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
          const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
          const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
          yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
          throw error
        }
        const maxSteps = agent.steps ?? Infinity
        const isLastStep = step >= maxSteps
        msgs = yield* SessionReminders.apply({ messages: msgs, agent, session }).pipe(
          Effect.provideService(RuntimeFlags.Service, flags),
          Effect.provideService(FSUtil.Service, fsys),
          Effect.provideService(Session.Service, sessions),
        )

        const msg: SessionV1.Assistant = {
          id: MessageID.ascending(),
          parentID: lastUser.id,
          role: "assistant",
          mode: agent.name,
          agent: agent.name,
          variant: lastUser.model.variant,
          path: { cwd: ctx.directory, root: ctx.worktree },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: model.id,
          providerID: model.providerID,
          time: { created: Date.now() },
          sessionID,
        }
        yield* updateExecutionStart(msg)

        const finalizeInterruptedAssistant = Effect.gen(function* () {
          if (msg.time.completed) return
          msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
            providerID: msg.providerID,
            aborted: true,
          })
          msg.time.completed = Date.now()
          yield* sessions.updateMessage(msg)
        })

        // A real CSM pair is discovered by the attempt owner, not by an
        // EventV2 history poll or an ordinary model tool. Only the canonical
        // worker root may supply objective/steering provenance; Goal automation,
        // nested children, and special-agent Sessions keep their own owners.
        const csmEnabled = ConfigExperimental.continuousSupervisionAvailable((yield* config.get()).experimental)
        const csmRootMessageID = workerRootMsg?.info.id
        const csmSource: WorkerSupervisionContext | undefined =
          csmEnabled && csmRootMessageID && workerRootMsg && !session.parentID && !goalReservation &&
          !(yield* goals.focused(sessionID))
            ? {
                workerRootMessageID: SessionMessage.ID.make(csmRootMessageID),
                objective: visibleWorkerPromptText(workerRootMsg),
                ...(providerRouteAttribution ? { route: providerRouteAttribution } : {}),
                admit: (decision) => {
                  if (decision.kind !== "steer" || !decision.guidance || !steerFn)
                    return Effect.fail(new Error("Continuous supervisor steer unavailable"))
                  return steerFn({
                    sessionID,
                    parts: [{ type: "text", text: decision.guidance }],
                  }, {
                    // The reviewer is a host-owned special agent, never a
                    // user-authored or root-authorizing HostPrompt turn.
                    source: SessionTurnProvenance.Source.SupervisionAuditor,
                    sourceMessageID: MessageID.make(csmRootMessageID),
                    ref: `csm:${decision.id}`,
                  }).pipe(Effect.map((admitted) => ({ sessionID: admitted.info.sessionID })))
                },
              }
            : undefined

        const handle = yield* Effect.gen(function* () {
          // TurnCheckpoint started this capture before any provider/tool work.
          // Pass the live fiber through rather than joining it here: provider
          // generation must overlap Git capture, while Snapshot.withMutation
          // fences any local mutation until the baseline is safe.
          return yield* processor.create({
            assistantMessage: msg,
            sessionID,
            model,
            projectID: session.projectID,
            durableHistory: msgs,
            ...(csmSource ? { supervision: csmSource } : {}),
            ...(routeAttribution ? { routeAttribution } : {}),
            ...(routed?.route.lease ? { routeLease: routed.route.lease } : {}),
            spad,
            ...(step === 1 && turn ? { initialSnapshotFiber: turn.beforeFiber } : {}),
          })
        }).pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

        const outcome: "break" | "continue" | "goal-audit" = yield* Effect.gen(function* () {
          let recoverySettledWithoutPending = false
          const canonicalWorkerInput = workerRootMsg
            ? yield* SessionInput.findEntry(db, CurrentSessionMessage.ID.make(workerRootMsg.info.id))
            : undefined
          const authorizedAgentNames = canonicalWorkerInput
            ? SessionInput.authorizedAgentNames(canonicalWorkerInput.item)
            : new Set((workerRootMsg?.parts ?? []).flatMap((part) => (part.type === "agent" ? [part.name] : [])))
          const promptOps = yield* ops()
          const taskRestriction = yield* TaskAvailability.restriction({
            ruleset: Permission.merge(agent.permission, session.permission ?? []),
            turnTools: lastUser.tools,
            session,
            sessions,
            maxDepth: (yield* config.get()).subagent_depth ?? 1,
          }).pipe(Effect.catch(() => Effect.succeed("Task lineage could not be verified.")))

           const dispatchFence = makeSupervisionDispatchFence({
             scope: {
               workerSessionID: session.id,
               projectID: ProjectID.make(session.projectID),
               workspaceID: session.workspaceID ? WorkspaceID.make(session.workspaceID) : null,
               directory: session.directory,
             },
             repository: supervisionRepository,
           })
           const tools = yield* SessionTools.resolve({
             dispatchFence,
             agent,
            session,
            model,
            turnTools: lastUser.tools,
            taskRestriction: taskRestriction ?? null,
            processor: handle,
            authorizedAgentNames,
            workerRootMessageID: workerRootMsg?.info.id,
            messages: msgs,
            promptOps,
          }).pipe(
            Effect.provideService(Plugin.Service, plugin),
            Effect.provideService(Permission.Service, permission),
            Effect.provideService(ToolRegistry.Service, registry),
            Effect.provideService(MCP.Service, mcp),
            Effect.provideService(Truncate.Service, truncate),
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(ToolInterrupt.Service, interrupt),
            Effect.provideService(Snapshot.Service, snapshot),
          )

          if (lastUser.format?.type === "json_schema") {
            tools["StructuredOutput"] = createStructuredOutputTool({
              schema: lastUser.format.schema,
              onSuccess(output) {
                structured = output
              },
            })
          }

          if (step === 1)
            yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

          // Plugin message transforms are provider-context extensions only.
          // Isolate them from authoritative history because later logic in this
          // same turn still consumes `msgs` for Goal reconciliation and
          // provenance-sensitive continuation decisions.
          const providerHistory = yield* plugin.transformChatMessages(msgs)

          // Drain monitor ingress at safe boundary — respecting Question/Permission gates (§48-49)
          let monitorContext: string | undefined
          {
            const gate = yield* interactionGate({
              sessionID,
              questions: () => question.list(),
              permissions: () => permission.list(),
            })
            if (!gate.blocked) {
              const evs = yield* ingress.drain(sessionID).pipe(Effect.catch(() => Effect.succeed([] as any[])))
              if (evs.length > 0) monitorContext = formatMonitorEvents(evs as any)
            } else {
              // keep queued — do not drain when gate active
              yield* Effect.logInfo("monitor ingress gated — retaining events", {
                sessionID,
                hasQuestion: gate.hasQuestion,
                hasPermission: gate.hasPermission,
              })
            }
          }

          const [skills, env, instructions, mcpInstructions, goalSystem, modelMsgs] = yield* Effect.all([
            sys.skills(agent),
            sys.environment(model, {
              sessionID: session.id,
              ...(session.parentID === undefined ? {} : { parentSessionID: session.parentID }),
            }),
            instruction.system().pipe(Effect.orDie),
            sys.mcp(agent, session.permission),
            goalContext.render(sessionID),
            MessageV2.toModelMessagesEffect(providerHistory, model),
          ])

          // The mention hint is turn-scoped harness metadata, not a standing
          // user request. Inject it only on the first provider step of the
          // current cycle, and only for mentions the model has not already
          // invoked since the worker root: re-appending this user-role block
          // on later steps makes models re-address it as a fresh request
          // ("already done") instead of continuing the actual task.
          const explicitToolContext =
            step === 1
              ? yield* SessionTools.explicitToolMentionContext({
                  agent,
                  text: visibleWorkerPromptText(workerRootMsg),
                  permission: session.permission,
                  providerTools: tools,
                  turnTools: lastUser.tools,
                  invoked: SessionTools.invokedToolIds(msgs, workerRootMsg?.info.id),
                  excludedMentions: (workerRootMsg?.parts ?? []).flatMap((part) => {
                    if (part.type === "agent" && part.source) return [part.source]
                    if (part.type === "file" && part.source?.text) return [part.source.text]
                    return []
                  }),
                }).pipe(
                  Effect.provideService(ToolRegistry.Service, registry),
                  Effect.catch((error) =>
                    Effect.logWarning("explicit tool mention context failed", {
                      sessionID,
                      error: String(error),
                    }).pipe(Effect.as(undefined)),
                  ),
                )
              : undefined

          const system = [
            ...env,
            ...instructions,
            ...(mcpInstructions ? [mcpInstructions] : []),
            ...(skills ? [skills] : []),
            ...(goalSystem ? [goalSystem] : []),
            ...(monitorContext ? [monitorContext] : []),
          ]
          const format = lastUser.format ?? { type: "text" as const }
          if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)

          const foregroundTaskGroup = Option.getOrUndefined(yield* Effect.serviceOption(TaskForegroundGroup.Service))
          const result = yield* handle
            .process({
              user: lastUser,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              system,
              messages: [
                ...modelMsgs,
                ...(explicitToolContext ? [{ role: "user" as const, content: explicitToolContext }] : []),
                ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS_PROMPT }] : []),
              ],
              tools,
              model,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
            })
            .pipe(
              // Provider tool-call group has settled: retire its Task-only
              // cooperative-yield state. Never leak a yield into a later
              // assistant message, including failed/aborted provider steps.
              Effect.ensuring(foregroundTaskGroup ? foregroundTaskGroup.close({
                parentSessionID: sessionID,
                assistantMessageID: handle.message.id,
              }) : Effect.void),
              Effect.onError(() =>
                goalReservation
                  ? goalAutomation.release({ sessionID, reservationID: goalReservation.id })
                  : Effect.void,
              ),
            )

          if (recoveryGenerationForCycle !== undefined) {
            const currentRecovery = yield* SessionLimitRecovery.get(db, sessionID)
            if (!currentRecovery || currentRecovery.generation === recoveryGenerationForCycle) {
              // No renewed limit generation replaced this one, so the recovery
              // chain is settled. Retire its structural continuation turns
              // before releasing queued user work; this survives restart and
              // prevents their newer timestamps from stealing active-user
              // selection from messages that were queued before the stop.
              yield* retireLimitRecoveryContinuations(yield* historyProjection.history())
              yield* clearLimitRecovery(sessionID, recoveryGenerationForCycle)
              recoverySettledWithoutPending = (yield* SessionInput.nextPendingLane(db, sessionID)) === undefined
            }
          }

          if (spad) {
            const selected = spad.takeAuditCases(Math.max(0, spadAuditRemaining))
            spadAuditRemaining -= selected.length
            if (selected.length > 0) {
              yield* auditSpadCases({
                sessionID,
                user: lastUser,
                intentExcerpt: visibleWorkerPromptText(workerRootMsg),
                activeModel: model,
                ...(providerRouteAttribution ? { route: providerRouteAttribution } : {}),
                variant: lastUser.model.variant,
                cases: selected,
              }).pipe(Effect.forkIn(scope))
            }
          }

          if (structured !== undefined) {
            handle.message.structured = structured
            handle.message.finish = handle.message.finish ?? "stop"
            yield* sessions.updateMessage(handle.message)
            // Structured worker completion is still a worker turn, not an
            // independent Goal verdict. Keep the host-owned audit handoff.
            return (yield* goalAutomation.shouldAudit(sessionID))
              ? "goal-audit" as const : "break" as const
          }

          if (handle.recovery) {
            const recoveryUser: SessionV1.User = {
              ...lastUser,
              id: MessageID.ascending(),
              provenance: SessionTurnProvenance.hostDerived(
                SessionTurnProvenance.Source.RecoveryContinuation,
                lastUser,
              ),
              time: { created: Date.now() },
            }
            yield* sessions.updateMessage(recoveryUser)
            yield* sessions.updatePart({
              id: PartID.ascending(),
              messageID: recoveryUser.id,
              sessionID,
              type: "text",
              text: handle.recovery.prompt,
              synthetic: true,
            } satisfies SessionV1.TextPart)
            return "continue" as const
          }

          const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
          if (finished && !handle.message.error) {
            // Surface any content-filter finish (e.g. Anthropic stop_reason:
            // refusal) as an error. These turns may have produced no visible
            // output at all ΓÇö previously the session went idle silently ΓÇö or
            // partial text that was cut off by the provider's filter.
            if (handle.message.finish === "content-filter") {
              handle.message.error = new SessionV1.ContentFilterError({
                message: "The response was blocked by the provider's content filter",
              }).toObject()
              yield* sessions.updateMessage(handle.message)
              yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
              return !handle.hasNonProviderToolCalls &&
                (yield* goalAutomation.shouldAudit(sessionID))
                ? "goal-audit" as const : "break" as const
            }
            if (format.type === "json_schema") {
              handle.message.error = new SessionV1.StructuredOutputError({
                message: "Model did not produce structured output",
                retries: 0,
              }).toObject()
              yield* sessions.updateMessage(handle.message)
              return !handle.hasNonProviderToolCalls &&
                (yield* goalAutomation.shouldAudit(sessionID))
                ? "goal-audit" as const : "break" as const
            }
          }

          if (result === "compact") {
            if (!workerRootMsg)
              throw new Error("Compaction cannot preserve causal provenance without a worker prompt root")
            yield* compaction.create({
              sessionID,
              agent: lastUser.agent,
              model: lastUser.model,
              sourceMessageID: workerRootMsg.info.id,
              auto: true,
              overflow: !handle.message.finish,
            })
          }
          if (result === "stop") {
            if (
               handle.providerTimedOut &&
               workerRootMsg &&
               lastUserMsg &&
               lastUserMsg.info.role === "user" &&
               format.type !== "json_schema" &&
              !goalReservation &&
              !(yield* goalAutomation.shouldAudit(sessionID))
            ) {
              const attempt = nextProviderTimeoutContinuationAttempt(lastUserMsg.info)
              if (attempt !== undefined) {
                const id = CurrentSessionMessage.ID.make(`msg_provider_timeout_${handle.message.id}`)
                const admitted = yield* SessionInput.admitSynthetic(db, events, {
                  id,
                  sessionID: CoreSessionSchema.ID.make(sessionID),
                  content: { text: PROVIDER_TIMEOUT_CONTINUATION_PROMPT },
                  origin: SessionInput.SyntheticOrigin.make({
                    producer: SharedTurnProvenance.Source.ProviderTimeoutContinuation,
                    actor: { type: "host" },
                    ref: `${attempt}:${handle.message.id}`,
                    cause: {
                      sessionID: CoreSessionSchema.ID.make(sessionID),
                      messageID: CurrentSessionMessage.ID.make(workerRootMsg.info.id),
                    },
                  }),
                  admissionClass: "automatic",
                  delivery: "queue",
                  userPreemptible: true,
                  expectedLatestUserSeq: providerTimeoutUserFence,
                  execution: {
                    agent: lastUser.agent,
                    model: {
                      providerID: ProviderV2.ID.make(lastUser.model.providerID),
                      id: ModelV2.ID.make(lastUser.model.modelID),
                      ...(lastUser.model.accountID ? { accountID: lastUser.model.accountID } : {}),
                      ...(lastUser.model.variant
                        ? { variant: ModelV2.VariantID.make(lastUser.model.variant) }
                        : {}),
                    },
                    ...(lastUser.model.routeIntent ? { routeIntent: lastUser.model.routeIntent } : {}),
                  },
                }).pipe(
                  Effect.map((entry) => ({ state: "admitted" as const, entry })),
                  Effect.catchDefect((defect) =>
                    defect instanceof SessionInput.AdmissionFenceConflict || defect instanceof SessionInput.LifecycleConflict
                      ? Effect.succeed({ state: "superseded" as const })
                      : Effect.die(defect),
                  ),
                )
                if (admitted.state === "admitted" && admitted.entry.revokedSeq === undefined) {
                  yield* Effect.logWarning("queued bounded provider timeout continuation", {
                    sessionID,
                    assistantMessageID: handle.message.id,
                    attempt,
                  })
                  // Return through the canonical input arbiter. Never replay
                  // individual tool calls or bypass human-input priority.
                  step = 0
                  return "continue" as const
                }
              }
            }
            // Worker/provider failure is not a Goal lifecycle decision.
            // Inspect partial work via the independent read-only auditor;
            // never cancel the durable worker cursor merely because a
            // provider or processor returned its terminal stop signal.
            // All tool settlements have already completed by this terminal
            // processor result. Unlike a successful worker step, a stopped
            // worker cannot consume those results in another step; the
            // independent auditor must now decide continuation/blocking.
            if (yield* goalAutomation.shouldAudit(sessionID))
              return "goal-audit" as const
            return "break" as const
          }
          // SessionProcessor returns "continue" after an ordinary successful
          // model completion; "stop" is reserved for blocked/error/SPAD-abort
          // paths. Goal verification must therefore key off the authoritative
          // assistant terminal state, not the processor control-flow result.
          // Some providers also report `stop` while emitting host-executed tool
          // calls, so defer verification until those results have gone back
          // through the worker loop.
          if (
            result === "continue" &&
            finished &&
            !handle.message.error &&
            !handle.hasNonProviderToolCalls &&
            (yield* goalAutomation.shouldAudit(sessionID))
          )
            return "goal-audit" as const
          // Private opt-in CSM terminal review. The processor exposes only a
          // physically settled successful attempt, with consent frozen before
          // the first provider pull. Run under the current execution owner,
          // after the Goal handoff and before ordinary drain/owner release.
          // An objection is an inspectable receipt unless separate, explicit
          // per-root correction authority wins the canonical admission transaction.
          if (result === "continue" && finished && !handle.message.error &&
              !handle.hasNonProviderToolCalls && !goalSystem && !goalReservation &&
              workerRootMsg && handle.completionAttempt) {
            const reviewed = yield* handle.completionAttempt.finalize({
              parentMessageID: handle.message.parentID,
              workerRootMessageID: SessionMessage.ID.make(workerRootMsg.info.id),
            })
            yield* Effect.logInfo("continuous supervisor terminal review", {
              sessionID, assistantMessageID: handle.message.id, outcome: reviewed.kind,
              ...("reason" in reviewed ? { reason: reviewed.reason } : {}),
            })
            const authority = handle.completionAttempt
            if (reviewed.kind === "reviewed" && reviewed.objection && authority.consent.allowOneCorrection === true) {
              // The auditor may suggest a correction but cannot select the
              // worker route, fabricate a user turn, or bypass the input arbiter.
              const admitted = yield* Effect.gen(function* () {
                const receipt = yield* supervisionRepository.receipt(authority.scope, reviewed.decisionID)
                if (receipt?.decision.kind !== "object_completion") return false
                const root = authority.consent.rootMessageID
                const entry = yield* SessionInput.admitSynthetic(db, events, {
                  id: SupervisionRepository.completionCorrectionID(sessionID, root),
                  sessionID: CoreSessionSchema.ID.make(sessionID),
                  content: { text: SupervisionRepository.completionCorrectionText(receipt.decision) },
                  origin: SessionInput.SyntheticOrigin.make({
                    producer: SharedTurnProvenance.Source.SupervisionCompletionCorrection,
                    actor: { type: "host" }, ref: reviewed.decisionID,
                    cause: { sessionID: CoreSessionSchema.ID.make(sessionID), messageID: root },
                  }),
                  admissionClass: "automatic", delivery: "queue", userPreemptible: true,
                  expectedLatestUserSeq: authority.consent.humanAdmittedSeq,
                  rejectExisting: true,
                  execution: {
                    agent: lastUser.agent,
                    model: {
                      providerID: ProviderV2.ID.make(lastUser.model.providerID),
                      id: ModelV2.ID.make(lastUser.model.modelID),
                      ...(lastUser.model.accountID ? { accountID: lastUser.model.accountID } : {}),
                      ...(lastUser.model.variant ? { variant: ModelV2.VariantID.make(lastUser.model.variant) } : {}),
                    },
                    ...(lastUser.model.routeIntent ? { routeIntent: lastUser.model.routeIntent } : {}),
                  },
                })
                return entry.revokedSeq === undefined
              }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.succeed(false)))
              // A failed or uncertain admission is not retried; the ordinary
              // durable inbox is the only wake owner. No second worker starts.
              if (admitted) {
                step = 0
                return "continue" as const
              }
            }
          }
          if (
            recoverySettledWithoutPending &&
            !goalSystem &&
            finished &&
            !handle.message.error &&
            !handle.hasNonProviderToolCalls
          )
            return "break" as const
          return "continue" as const
        }).pipe(
          Effect.ensuring(instruction.clear(handle.message.id)),
          Effect.onInterrupt(() => finalizeInterruptedAssistant),
        )
        if (outcome === "goal-audit") {
          const completedReservation = goalReservation
          if (!workerRootMsg || workerRootMsg.info.role !== "user") {
            // The worker cycle has already executed. History compaction or a
            // transient projection gap must not destroy its durable
            // continuation reservation; reconstruct the causal root on the
            // next scheduled audit attempt instead of replaying worker work.
            yield* goalAutomation.afterTurn({
              sessionID,
              origin: completedReservation ? "automatic" : "user",
              ...(completedReservation ? { reservationID: completedReservation.id } : {}),
              audit: {
                ok: false,
                retryable: true,
                error: "Goal auditor cannot resolve the causal worker prompt for the completed cycle.",
              },
            })
            break
          }
          const auditHistory = yield* goalAuditCycleHistory(sessionID, workerRootMsg.info.id)
          const cycleUserFence =
            completedReservation?.expectedLatestUserSeq ??
            (goalCycleUserFenceCaptured ? goalCycleUserFence : yield* SessionInput.latestPromotedUserSeq(db, sessionID))
          const decision = yield* executeGoalAudit({
            sessionID,
            origin: completedReservation ? "automatic" : "user",
            ...(completedReservation ? { reservationID: completedReservation.id } : {}),
            sourceMessageID: workerRootMsg.info.id,
            expectedLatestUserSeq: cycleUserFence,
            workerModel: {
              providerID: ProviderV2.ID.make(model.providerID),
              id: ModelV2.ID.make(model.id),
              ...(lastUser.model.variant ? { variant: ModelV2.VariantID.make(lastUser.model.variant) } : {}),
            },
            ...(providerRouteAttribution ? { route: providerRouteAttribution } : {}),
            latestWork: GoalAuditContext.latestWork(auditHistory, workerRootMsg.info.id),
          })
          // Auditor reconciliation mutates authoritative lifecycle/progress
          // state. Publish that complete state only after the worker/auditor
          // cycle has settled and before any new automatic continuation.
          yield* reconcileGoalState(sessionID, msgs)
          yield* reconcileTodoState(sessionID, msgs)
          goalReservation = undefined
          if (decision.reservation) {
            goalReservation = yield* goalAutomation.claim(sessionID)
            if (goalReservation) {
              goalCycleUserFence = goalReservation.expectedLatestUserSeq
              goalCycleUserFenceCaptured = true
              // A Goal continuation is a fresh bounded logical cycle. The
              // claimed reservation is materialized as a durable synthetic user
              // turn at the top of the next iteration; it never enters the
              // worker's system channel. Keep the existing TurnCheckpoint open
              // so one user-owned Goal run remains one rollback boundary.
              step = 0
              continue
            }
          }
          break
        }
        if (outcome === "break") {
          // "break" is the V1 processor's terminal/error signal, NOT a
          // durable Goal cancellation. A worker can stop after a rejected
          // permission, provider failure, content filter, or SPAD abort. If
          // the Goal remains runnable, let recovery re-audit the partial work
          // rather than deleting the only cursor and leaving an active Goal
          // permanently idle. This also catches break paths reached before
          // the Goal context provider finished injecting its instructions.
          if (yield* goalAutomation.shouldAudit(sessionID)) {
            yield* goalAutomation.afterTurn({
              sessionID,
              origin: goalReservation ? "automatic" : "user",
              ...(goalReservation ? { reservationID: goalReservation.id } : {}),
              ...(workerRootMsg ? { sourceMessageID: workerRootMsg.info.id } : {}),
              expectedLatestUserSeq: goalReservation?.expectedLatestUserSeq ??
                (goalCycleUserFenceCaptured ? goalCycleUserFence : yield* SessionInput.latestPromotedUserSeq(db, sessionID)),
              audit: {
                ok: false,
                retryable: true,
                error: "Goal worker ended before independent audit; recover by auditing its settled work, not replaying worker tools.",
              },
            })
          } else if (goalReservation) {
            yield* goalAutomation.cancel(sessionID)
          }
          goalReservation = undefined
          break
        }
        continue
      }

      // Quiescence: the turn reached a terminal assistant completion. Capture
      // the post-turn tree, diff against the pre-turn tree, and finalize the
      // checkpoint row (best-effort; never breaks the turn result).
      yield* turnCheckpoint.finish(turn)
      turn = undefined

      yield* maybePrune(sessionID).pipe(Effect.ignore, Effect.forkIn(scope))
      return yield* lastAssistant(sessionID)
    })

    const runLoop: (
      sessionID: SessionID,
    ) => Effect.Effect<SessionV1.WithParts, RunLoopError> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID) {
      const historyProjection = yield* MessageV2.makeDrainHistory({
        sessionID,
        db: database.readDb,
        events,
      })
      return yield* runLoopBody(sessionID, historyProjection).pipe(
        Effect.provideService(Database.Service, database),
        Effect.ensuring(historyProjection.close),
      )
    })

    // Canonical drain-history storage failures are infrastructure failures, not
    // recoverable conversational outcomes. Every other prompt Session read is
    // already fatal in this module; keep that boundary explicit instead of
    // leaking a low-level storage error through the public prompt contracts.
    const runLoopStrict = (sessionID: SessionID) => runLoop(sessionID).pipe(Effect.catch(Effect.die))

    // SessionRunState owns process-local activation; SessionInput owns durable
    // work. Register the raw drain (not `loop`, which would reacquire ownership)
    // so releaseIfDrained can continue newly committed work under the SAME
    // generation and close the cross-process admission-vs-release race.
    yield* state.registerDrain(
      (sessionID) =>
        requirePromptable(sessionID, "host").pipe(
          Effect.catch(Effect.die),
          Effect.andThen(runLoopStrict(sessionID)),
        ),
    )

    const loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.loop",
    )(function* (input: LoopInput) {
      // Defense in depth: host-owned Goal Auditor children are never worker
      // Sessions. Public prompt entry points already reject them, but direct
      // internal loop callers must not be able to bypass that ownership
      // boundary and accidentally run coding/tool orchestration as the auditor.
      yield* requirePromptable(input.sessionID, "host").pipe(Effect.catch(Effect.die))
      yield* preemptSupersededUnprovenAttempt(input.sessionID)
      // A losing runner-ownership race is a recoverable domain outcome. Keep the
      // owner's `Session.BusyError` in the error channel instead of erasing it
      // with an `any` environment cast; public callers coalesce or map it.
      return yield* state.ensureRunning(
        input.sessionID,
        lastAssistant(input.sessionID),
        runLoopStrict(input.sessionID).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? turnCheckpoint.finishAborted(input.sessionID).pipe(
                  // A claimed Goal continuation is a durable cursor, not a
                  // property of this Effect fiber. Any abnormal loop exit must
                  // return the claim to pending so restart/resume/recovery can
                  // make forward progress instead of leaving a false owner.
                  Effect.ensuring(goalAutomation.requeueClaim(input.sessionID)),
                )
              : Effect.void,
          ),
        ),
      )
    })

    const switchModel = Effect.fn("SessionPrompt.switchModel")(function* (input: {
      sessionID: SessionID
      assistantMessageID: string
      requestSentAt: number
      model: { providerID: string; modelID: string; accountID?: string; variant?: string }
    }) {
      const current = yield* requirePromptable(input.sessionID, "user", { allowDelegatedWorkerUser: true })
      if (current.pausedAt !== undefined || current.time.archived !== undefined) return false

      // Validate the exact requested model before claiming or cancelling the
      // provider attempt. The HTTP boundary performs the same catalog/variant
      // validation to return a client error instead of a runtime defect.
      const model = yield* getModel(
        ProviderV2.ID.make(input.model.providerID),
        ModelV2.ID.make(input.model.modelID),
        input.sessionID,
        input.model.accountID,
      )
      const variant = input.model.variant
      if (variant && variant !== "default" && Object.keys(model.variants ?? {}).length > 0 && !model.variants?.[variant])
        return false

      const owner = yield* executionOwner.snapshot(input.sessionID)
      if (!owner.ownerID) return false
      const live = yield* telemetry.providerAttempt(input.sessionID)
      if (
        !live ||
        live.assistantMessageID !== input.assistantMessageID ||
        live.requestSentAt !== input.requestSentAt ||
        live.preempted === true ||
        live.streamedAt !== undefined ||
        live.completedAt !== undefined
      )
        return false

      const assistant = Option.getOrUndefined(
        yield* MessageV2.get({
          sessionID: CoreSessionSchema.ID.make(input.sessionID),
          messageID: MessageID.make(input.assistantMessageID),
        }).pipe(Effect.option),
      )
      if (!assistant || assistant.info.role !== "assistant" || assistant.info.summary) return false
      const parent = assistant.info.parentID
        ? Option.getOrUndefined(
            yield* MessageV2.get({
              sessionID: CoreSessionSchema.ID.make(input.sessionID),
              messageID: assistant.info.parentID,
            }).pipe(Effect.option),
          )
        : undefined
      if (!parent || parent.info.role !== "user") return false
      const causalRoot = SessionTurnProvenance.causalRootMessageID(parent) ?? parent.info.id
      const rootMessage =
        causalRoot === parent.info.id
          ? parent
          : Option.getOrUndefined(
              yield* MessageV2.get({
                sessionID: CoreSessionSchema.ID.make(input.sessionID),
                messageID: MessageID.make(causalRoot),
              }).pipe(Effect.option),
            )
      if (!rootMessage || rootMessage.info.role !== "user" || !SessionTurnProvenance.isWorkerPromptTurn(rootMessage))
        return false

      const agent = rootMessage.info.agent ?? (yield* agents.defaultInfo()).name
      // The observed provider attempt is the idempotency key. Concurrent
      // runtimes and rapid selector requests therefore race for one durable
      // continuation; an existing row with a different target is a conflict,
      // never a second queued continuation.
      const id = CurrentSessionMessage.ID.make(
        `msg_switch_${input.sessionID}_${input.assistantMessageID}_${input.requestSentAt}`,
      )
      const admitted = yield* SessionInput.admitSynthetic(db, events, {
        id,
        sessionID: CoreSessionSchema.ID.make(input.sessionID),
        content: {
          text: "Continue the same task as the newly selected model. Treat completed tool results as complete and do not repeat them.",
        },
        origin: SessionInput.SyntheticOrigin.make({
          producer: SharedTurnProvenance.Source.ModelSwitch,
          actor: { type: "host" },
          ref: id,
          cause: {
            sessionID: CoreSessionSchema.ID.make(input.sessionID),
            messageID: CurrentSessionMessage.ID.make(causalRoot),
          },
        }),
        admissionClass: "host",
        delivery: "steer",
        userPreemptible: true,
        rejectExisting: true,
        expectedLatestUserSeq: yield* SessionInput.latestUserSeq(db, CoreSessionSchema.ID.make(input.sessionID)),
        execution: {
          agent,
          model: {
            providerID: ProviderV2.ID.make(input.model.providerID),
            id: ModelV2.ID.make(input.model.modelID),
            ...(input.model.accountID ? { accountID: input.model.accountID } : {}),
            ...(variant && variant !== "default" ? { variant: ModelV2.VariantID.make(variant) } : {}),
          },
        },
      }).pipe(
        Effect.catchDefect((defect) =>
          defect instanceof SessionInput.AdmissionFenceConflict || defect instanceof SessionInput.LifecycleConflict
            ? Effect.succeed(undefined)
            : Effect.die(defect),
        ),
      )
      if (!admitted) return false

      const interrupted = yield* state.switchProviderAttempt({
        sessionID: input.sessionID,
        generation: owner.generation,
        assistantMessageID: input.assistantMessageID,
        requestSentAt: input.requestSentAt,
      })
      if (!interrupted) {
        const revoked = yield* SessionInput.revokeSynthetic(db, events, {
          sessionID: CoreSessionSchema.ID.make(input.sessionID),
          id,
          reason: "policy",
        })
        // Promotion is the durable point of no return. If it wins against
        // revocation, report the committed continuation as accepted instead
        // of returning Conflict while the selected model is already queued.
        if (revoked.state !== "too-late") return false
      }

      // The durable continuation is the restart-safe wake source. A fresh
      // loop starts only after exact-generation cancellation; a concurrent User
      // admission can revoke this preemptible host row and will win normal lane
      // arbitration when this wake runs.
      yield* loop({ sessionID: input.sessionID }).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          if (error instanceof Session.BusyError)
            return Effect.logDebug("model switch wake already owned by Session runtime", {
              sessionID: input.sessionID,
              generation: owner.generation,
            }).pipe(Effect.as(undefined as unknown as SessionV1.WithParts))
          return Effect.logWarning("model switch continuation wake failed", {
            sessionID: input.sessionID,
            generation: owner.generation,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(undefined as unknown as SessionV1.WithParts))
        }),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      )
      return true
    })

    const admitSynthetic = Effect.fn("SessionPrompt.admitSynthetic")(function* (
      input: SessionInput.SyntheticAdmission & { readonly resume?: boolean },
    ) {
      const session = yield* requirePromptable(input.sessionID, "host")
      const admitted = yield* SessionInput.admitSynthetic(db, events, input)
      if (input.resume === false || session.pausedAt !== undefined) return admitted
      if (input.delivery === "steer") yield* preemptUnprovenRetry(input.sessionID)

      // Admission is durable before activation. A different process may already
      // own execution; in that case its releaseIfDrained transaction observes
      // this row and continues. Local activation failures are logged but cannot
      // roll back or duplicate the admitted intent.
      yield* loop({ sessionID: input.sessionID }).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          // A busy durable owner is the normal cross-runtime handoff path: the
          // Synthetic row is already committed and that owner's
          // releaseIfDrained() transaction will observe it before releasing.
          // Treating this as a warning makes healthy concurrent wake delivery
          // look like lost work and floods logs for active Swarm workers.
          if (error instanceof Session.BusyError) {
            return Effect.logDebug("trusted Synthetic wake already owned by another runtime", {
              sessionID: input.sessionID,
            }).pipe(Effect.as(undefined as unknown as SessionV1.WithParts))
          }
          return Effect.logWarning("trusted Synthetic wake did not acquire/run locally", {
            sessionID: input.sessionID,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(undefined as unknown as SessionV1.WithParts))
        }),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      )
      return admitted
    })

    const auditGoal = Effect.fn("SessionPrompt.auditGoal")(function* (sessionID: SessionID) {
      // Durable execution ownership is the admission authority. SessionStatus is
      // a process-local presentation projection and can lag the exact-release
      // boundary during cancellation, or appear idle while another process owns
      // the Session. Never launch an auditor from that projection alone.
      const quiescent = yield* state.assertNotBusy(sessionID).pipe(
        Effect.as(true),
        Effect.catchTag("SessionBusyError", () => Effect.succeed(false)),
      )
      if (!quiescent) return
      const runtime = yield* goalAutomation.runtime(sessionID)
      // A running auditor or an already-authorized continuation owns the Goal.
      // Never create a second independent auditor alongside it.
      if (runtime?.phase === "auditing" || runtime?.phase === "working" || runtime?.phase === "continuation_pending")
        return
      if (!(yield* goalAutomation.shouldAudit(sessionID))) return
      const isRecovery = runtime?.phase === "audit_requested" ||
        (runtime?.phase === "audit_error" && runtime.retryAt !== undefined)
      if (runtime?.phase === "audit_error" && !isRecovery) return
      const auditRecovery = isRecovery ? yield* goalAutomation.claimAuditRecovery(sessionID) : undefined
      // A retryable audit error is deliberately scheduled in the future. No
      // caller—not even startup recovery—may run it before the durable due
      // time, and no caller may drop a claimed worker's reservation on retry.
      if (isRecovery && !auditRecovery) return

      // The claimed reservation is the completed worker's causal history,
      // never authorization to replay worker effects. Release it on failures
      // before auditor lease acquisition without erasing pending audit work.
      yield* Effect.gen(function* () {

      const staged = isRecovery ? yield* goalAutomation.stagedAudit(sessionID) : undefined
      if (staged) {
        // A completed model verdict survived a failed/aborted handoff. Reclaim
        // the same completed worker's reservation, but DO NOT call the model.
        // The fresh lease guards this settlement; attemptID deduplicates a
        // reconciliation that may already have committed before interruption.
        const auditorSessionID = CoreSessionSchema.ID.make(staged.auditorSessionID)
        const lease = yield* goalAutomation.beginAudit({
          sessionID,
          auditorSessionID,
          ...(staged.reservationID ? { reservationID: staged.reservationID } : {}),
        })
        if (!lease || lease.phase !== "auditing") return
        const auditStartedAt = DateTime.toEpochMillis(lease.since)
        const supersededByUser = (yield* SessionInput.latestUserSeq(db, sessionID)) !== staged.expectedLatestUserSeq
        const decision = yield* goalAutomation.afterTurn({
          sessionID,
          origin: staged.origin,
          ...(staged.reservationID ? { reservationID: staged.reservationID } : {}),
          sourceMessageID: staged.sourceMessageID,
          expectedLatestUserSeq: staged.expectedLatestUserSeq,
          ...(supersededByUser ? { supersededByUser: true } : {}),
          requireAuditCursor: true,
          audit: {
            ok: true,
            verdict: staged.verdict,
            model: staged.model,
            goalRevision: staged.goalRevision,
            auditorSessionID,
            auditStartedAt,
            auditAttemptID: staged.attemptID,
          },
        }).pipe(Effect.onExit((exit) => Exit.isFailure(exit)
          ? goalAutomation.deferAudit(sessionID, {
              auditorSessionID,
              auditStartedAt,
              failure: `Staged Goal audit settlement failed: ${Cause.pretty(exit.cause)}`,
            }).pipe(Effect.asVoid)
          : Effect.void))
        const effective = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
          Effect.provideService(Database.Service, database),
        )
        yield* reconcileGoalState(sessionID, effective)
        yield* reconcileTodoState(sessionID, effective)
        if (decision.reservation) {
          yield* loop({ sessionID }).pipe(
            Effect.asVoid,
            Effect.catchCause((cause) => Effect.logWarning("Staged Goal continuation wake failed; durable reservation retained", {
              sessionID, cause: Cause.pretty(cause),
            })),
            Effect.forkIn(scope, { startImmediately: true }),
            Effect.asVoid,
          )
        }
        return
      }

      const lastUserMatch = yield* sessions
        .findMessage(sessionID, SessionTurnProvenance.isWorkerPromptTurn)
        .pipe(Effect.orDie)
      const lastUser = Option.getOrUndefined(lastUserMatch)
      if (!lastUser || lastUser.info.role !== "user") {
        // Missing causal history is a retryable recovery fault, not a reason
        // to permanently strand this runnable Goal or discard its worker.
        yield* goalAutomation.afterTurn({
          sessionID,
          origin: auditRecovery?.reservation ? "automatic" : "user",
          ...(auditRecovery?.reservation ? { reservationID: auditRecovery.reservation.id } : {}),
          audit: {
            ok: false,
            retryable: true,
            error: "Goal auditor cannot recover the worker prompt from Session history.",
          },
        })
        return
      }
      // Scan durable history backward only until the causal worker root.
      // This survives mid-cycle compaction without loading unrelated prior Goal
      // cycles and avoids the old arbitrary "last N messages" evidence loss.
      const history = yield* goalAuditCycleHistory(sessionID, lastUser.info.id)

      const workerModel: ModelV2.Ref = {
        providerID: ProviderV2.ID.make(lastUser.info.model.providerID),
        id: ModelV2.ID.make(lastUser.info.model.modelID),
        ...(lastUser.info.model.variant ? { variant: ModelV2.VariantID.make(lastUser.info.model.variant) } : {}),
      }
      // Recovery restarts outside the primary turn, so it has no in-flight
      // routed result. Inherit the parent Session's committed route instead:
      // the auditor must never become the route owner or fall back to ambient
      // hosted auth mid-cycle.
      const recoveryRoute = yield* committedRouteAttribution({
        sessionID: CoreSessionSchema.ID.make(sessionID),
        providerID: workerModel.providerID,
      })

      const decision = yield* executeGoalAudit({
        sessionID,
        origin: auditRecovery?.reservation ? "automatic" : "user",
        ...(auditRecovery?.reservation ? { reservationID: auditRecovery.reservation.id } : {}),
        sourceMessageID: auditRecovery?.reservation?.sourceMessageID
          ? MessageID.make(auditRecovery.reservation.sourceMessageID)
          : lastUser.info.id,
        expectedLatestUserSeq:
          auditRecovery?.reservation?.expectedLatestUserSeq ??
          (yield* SessionInput.latestPromotedUserSeq(db, sessionID)),
        workerModel,
        ...(recoveryRoute ? { route: recoveryRoute } : {}),
        latestWork: GoalAuditContext.latestWork(history, lastUser.info.id),
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (Cause.hasInterrupts(cause)) {
              // GoalAuditor.deferAudit has already converted the live lease back
              // into durable audit_requested state. Pause/shutdown must not turn
              // that recoverable interruption into AUDIT ERROR or erase the
              // completed worker cycle's reservation.
              yield* Effect.logInfo("Goal audit interrupted; durable audit recovery retained", { sessionID })
              return undefined
            }
            // The auditor and the audit-settlement adapter each have scoped
            // finalizers that preserve the exact unfinished audit lease. An
            // outer failure must not overwrite that durable recovery cursor
            // with a terminal audit_error (or discard the completed worker's
            // claimed reservation). Inspect the server owner, never a UI/status
            // projection, before deciding whether recovery needs repair.
            const runtime = yield* goalAutomation.runtime(sessionID)
            if (runtime?.phase === "audit_requested" ||
                (runtime?.phase === "audit_error" && runtime.retryAt !== undefined) ||
                runtime?.phase === "auditing" || runtime?.phase === "working" ||
                runtime?.phase === "continuation_pending") {
              yield* Effect.logWarning("Goal audit exception retained durable recovery state", {
                sessionID, phase: runtime.phase, cause: Cause.pretty(cause),
              })
              return undefined
            }
            if (!runtime && (yield* goalAutomation.shouldAudit(sessionID))) {
              yield* goalAutomation.requestAudit(sessionID)
              yield* Effect.logWarning("Goal audit exception repaired missing recovery cursor", {
                sessionID, cause: Cause.pretty(cause),
              })
              return undefined
            }
            yield* Effect.logError("Goal audit failed without a recoverable active cursor", {
              sessionID, phase: runtime?.phase, cause: Cause.pretty(cause),
            })
            return undefined
          }),
        ),
      )
      if (!decision) return

      // Auditor reconciliation changes authoritative Goal state independently
      // of the worker transcript. Publish the resulting STATE directly here;
      // a terminal audit must not re-enter the worker loop merely to project it.
      const effective = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
        Effect.provideService(Database.Service, database),
      )
      yield* reconcileGoalState(sessionID, effective)
      yield* reconcileTodoState(sessionID, effective)

       // Only the persisted reservation authorizes the next worker cycle.
       // Never await an unbounded Goal continuation from the audit control
       // command: the Session's worker may run for days. Doing so previously
       // pinned the audit-recovery dispatcher at concurrency=2 indefinitely,
       // preventing every subsequent orphaned Goal from being recovered.
       // Fork in the owning service Scope so shutdown still interrupts the
       // child and exact-generation Session ownership owns its lifecycle.
       if (decision.reservation) {
         yield* loop({ sessionID }).pipe(
           Effect.asVoid,
           Effect.catchCause((cause) => {
             const error = Cause.squash(cause)
             if (
               error instanceof Session.BusyError ||
               (typeof error === "object" && error !== null && "_tag" in error && error._tag === "SessionBusyError")
             ) {
               return Effect.logInfo("Goal continuation wake coalesced with existing Session owner", { sessionID })
             }
             return Effect.logError("Goal continuation wake failed; durable reservation retained for recovery", {
               sessionID, cause: Cause.pretty(cause),
             })
           }),
           Effect.forkIn(scope, { startImmediately: true }),
           Effect.asVoid,
         )
       }
      }).pipe(Effect.ensuring(
        auditRecovery?.reservation
          ? goalAutomation.releaseAuditRecovery({
              sessionID,
              reservationID: auditRecovery.reservation.id,
            })
          : Effect.void,
      ))
    })

    const recoverGoalAudit = Effect.fn("SessionPrompt.recoverGoalAudit")(function* (sessionID: SessionID) {
      const runtime = yield* goalAutomation.runtime(sessionID)
      if (runtime && runtime.phase !== "audit_requested" &&
          !(runtime.phase === "audit_error" && runtime.retryAt !== undefined)) return
      // A legacy verifying Goal can have no runtime cursor. Only that case
      // needs a new request. Existing audit_requested rows MUST be preserved:
      // requestAudit() intentionally clears a reservation for explicit user
      // preemption, which would destroy the crash-recovery causal handoff.
      if (!runtime) {
        const requested = yield* goalAutomation.requestAudit(sessionID)
        if (!requested || requested.phase !== "audit_requested") return
      }
      yield* auditGoal(sessionID)
    })

    const requestGoalAudit = Effect.fn("SessionPrompt.requestGoalAudit")(function* (sessionID: SessionID) {
      const requested = yield* goalAutomation.requestAudit(sessionID)
      if (!requested) return
      if (requested.phase === "auditing") return

      // A user verification request is explicit preemption. SessionRunState owns
      // the worker/tool fiber and its interrupt cleanup finalizes partial text,
      // reasoning, and tool parts before publishing the parent Session idle.
      // Only after that teardown completes may the independent auditor inspect
      // the durable transcript/workspace.
      yield* state.cancel(sessionID)
      yield* auditGoal(sessionID)
    })

    // Register monitor ingress wake handler — enqueue first, wake second, coalesce if busy, gate on Question/Permission (§42-49)
    yield* ingress.registerWakeHandler(
      (sessionID: SessionID) =>
        Effect.gen(function* () {
          const gate = yield* interactionGate({
            sessionID,
            questions: () => question.list(),
            permissions: () => permission.list(),
          })
          if (gate.hasQuestion) {
            yield* Effect.logInfo("monitor wake gated by question", { sessionID })
            return
          }
          if (gate.hasPermission) {
            yield* Effect.logInfo("monitor wake gated by permission", { sessionID })
            return
          }
          const s = yield* sessions.get(sessionID).pipe(Effect.catch(() => Effect.succeed(undefined as any)))
          if (!s) return
          if (s.pausedAt !== undefined) {
            yield* Effect.logInfo("monitor wake gated by paused session", { sessionID })
            return
          }
          const st = yield* status.get(sessionID)
          if (st.type !== "idle") {
            yield* Effect.logInfo("monitor wake coalesced (busy)", { sessionID, status: st.type })
            return
          }
          yield* Effect.logInfo("monitor wake — starting loop for pending ingress", { sessionID })
          yield* loop({ sessionID }).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.ignore)
        }) as Effect.Effect<void>,
    )

    dispatchFn = Effect.fn("SessionPrompt.dispatch")(function* (
      input: PromptInput,
      options?: { wait?: boolean; provenance?: HostPromptProvenance },
    ) {
      const admitted = yield* hostPrompt({ ...input, noReply: true }, options?.provenance)
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (session.pausedAt !== undefined) {
        return { admitted, paused: true }
      }
      const run = loop({ sessionID: input.sessionID }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logError("session tool dispatch failed", {
              "session.id": input.sessionID,
              cause: Cause.pretty(cause),
            })
            const error = Cause.squash(cause)
            const message = error instanceof Error ? error.message : String(error)
            yield* events
              .publish(Session.Event.Error, {
                sessionID: input.sessionID,
                error: { name: "DispatchError", message } as any,
              })
              .pipe(Effect.ignore)
            return yield* Effect.failCause(cause)
          }),
        ),
      )
      const fiber = yield* run.pipe(Effect.forkIn(scope, { startImmediately: true }))
      if (options?.wait !== true) {
        return { admitted, paused: false }
      }
      const exit = yield* Fiber.await(fiber)
      if (Exit.isSuccess(exit)) {
        return { admitted, paused: false, result: exit.value }
      }
      return { admitted, paused: false }
    })

    // ── Safe-boundary supervisory steering ────────────────────────────────────
    //
    // Materially distinct from `BackgroundJob.extend`: that is a sequential
    // post-turn continuation queued behind the child's whole current turn. A
    // steer is admitted into the child's durable SessionInput inbox in the
    // trusted `host`+`steer` lane, so the running loop promotes it at its next
    // provider-cycle boundary (before loading history) rather than after the
    // original task terminally settles.
    //
    // Invariants:
    // - same child Session id always; healthy work stays on the current execution
    //   generation (`state.ensureRunning` joins it);
    // - an unproven provider retry may be execution-only preempted under the
    //   run-state handoff barrier; Session-owned background jobs are preserved;
    // - any provider attempt that has emitted an event remains healthy in-flight
    //   work and is never interrupted by steering;
    // - the durable admission row is the race guarantee: if the child settles in
    //   the same instant, `SessionExecutionOwner.releaseIfDrained` observes the
    //   pending row and continues the SAME owned generation, and if it is already
    //   idle the post-admission quiescence check wakes exactly one generation.
    steerFn = Effect.fn("SessionPrompt.steer")(function* (
      input: {
        sessionID: SessionID
        agent?: string
        model?: ModelRef
        variant?: string
        parts: PromptInput["parts"]
      },
      provenance?: HostPromptProvenance,
    ) {
      const session = yield* requirePromptable(input.sessionID, "host")

      // Reuse HostPrompt semantics for trusted-producer validation: derived
      // sources require a live causal worker root, and OXP delegation requires
      // the stable principal that owns this child. Steer is a root host turn, so
      // derived sources are rejected by construction (see the guard below).
      const source = provenance?.source ?? SessionTurnProvenance.Source.HostPrompt
      if (SessionTurnProvenance.requiresCausalRoot(source)) {
        return yield* Effect.die(new Error(`Supervisor steer requires a root host source, not derived ${source}`))
      }
      if (SharedTurnProvenance.requiresCorrelation(source) && !provenance?.ref) {
        return yield* Effect.die(new Error(`Host source ${source} requires a durable correlation ref`))
      }
      if (provenance?.source === SessionTurnProvenance.Source.OxpDelegation) {
        if (!SessionMetadataOwnership.hasWorkerDelegationOrigin(session.metadata ?? undefined)) {
          return yield* new HostOwnedSessionError({
            sessionID: input.sessionID,
            parentID: session.parentID ?? session.id,
            kind: "delegated_worker",
          })
        }
        const delegation = SessionMetadataOwnership.workerDelegation(session.metadata ?? undefined)
        if (!delegation || provenance.principalRef !== delegation.principalRef) {
          return yield* new HostOwnedSessionError({
            sessionID: input.sessionID,
            parentID: session.parentID ?? session.id,
            kind: "delegated_worker",
          })
        }
      }

      const agentName = input.agent ?? session.agent
      if (!agentName) {
        return yield* Effect.die(new Error("Supervisor steer requires an agent on the input or child Session"))
      }
      const modelRef: ModelV2.Ref | undefined = input.model
        ? {
            id: ModelV2.ID.make(input.model.modelID),
            providerID: ProviderV2.ID.make(input.model.providerID),
            ...(input.model.accountID ? { accountID: input.model.accountID } : {}),
            ...(input.variant ? { variant: ModelV2.VariantID.make(input.variant) } : {}),
          }
        : undefined
      // The child Session's durable selection is the authority for lowering when
      // the caller does not override it; use it so the projected steer turn
      // matches the generation that will actually run.
      const executionModel: ModelV2.Ref | undefined =
        modelRef ??
        (session.model
          ? {
              id: ModelV2.ID.make(session.model.id),
              providerID: ProviderV2.ID.make(session.model.providerID),
              ...(session.model.accountID ? { accountID: session.model.accountID } : {}),
              ...(session.model.variant ? { variant: ModelV2.VariantID.make(session.model.variant) } : {}),
            }
          : undefined)
      if (!executionModel) {
        return yield* Effect.die(new Error("Supervisor steer requires a model on the input or child Session"))
      }
      const text = input.parts
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
      // Synthetic content carries conversational text plus file attachments; it
      // has no projection for agent/subtask prompt parts. Preserve the durable
      // text so the steer is never silently emptied.
      const files = input.parts
        .filter((part): part is { type: "file"; mime: string; filename?: string; url: string } => part.type === "file")
        .map((part) => ({
          uri: part.url,
          mime: part.mime,
          ...(part.filename ? { name: part.filename } : {}),
        }))
      const cause =
        provenance?.sourceMessageID === undefined
          ? undefined
          : { sessionID: input.sessionID, messageID: CurrentSessionMessage.ID.make(provenance.sourceMessageID) }
      const origin = SessionInput.SyntheticOrigin.make({
        producer: source,
        actor: { type: "host" },
        ...(provenance?.ref ? { ref: provenance.ref } : {}),
        ...(cause ? { cause } : {}),
      })

      const admitted = yield* SessionInput.admitSynthetic(db, events, {
        id: CurrentSessionMessage.ID.create(),
        sessionID: input.sessionID,
        content: { text, ...(files.length ? { files } : {}) },
        origin,
        admissionClass: "host",
        delivery: "steer",
        userPreemptible: true,
        execution: { agent: agentName, model: executionModel },
      })

      yield* preemptUnprovenRetry(input.sessionID)

      // Wake exactly one generation, and only when this child is quiescent.
      //
      // Admission above is already durable. A healthy busy child needs no wake:
      // its running loop promotes the steer at its next provider-cycle boundary.
      // An unproven provider retry was preempted above and is now quiescent, so
      // this path starts one replacement generation. The settle race is closed
      // by the same durable row, because
      // `SessionExecutionOwner.releaseIfDrained` reads the inbox and releases
      // ownership in one IMMEDIATE transaction (the writer reservation is taken
      // before the read). That makes two orderings mutually exclusive:
      // - a steer committed before that read is observed as pending, so the
      //   SAME owned generation continues and drains it;
      // - a steer committed after that release already sees the released owner
      //   below, reports quiescent, and starts exactly one generation.
      const quiescent = yield* state.assertNotBusy(input.sessionID).pipe(
        Effect.as(true),
        Effect.catchTag("SessionBusyError", () => Effect.succeed(false)),
      )
      if (quiescent) {
        yield* loop({ sessionID: input.sessionID }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("supervisor steer wake did not acquire/run locally", {
              sessionID: input.sessionID,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(undefined as unknown as SessionV1.WithParts)),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.asVoid,
        )
      }
      return SessionInput.legacyProjectionForSynthetic(admitted, {
        agent: agentName,
        model: executionModel,
      })
    })

    const shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError | HostOwnedSessionError> =
      Effect.fn("SessionPrompt.shell")(function* (input: ShellInput) {
        yield* requirePromptable(input.sessionID, "user")
        const ready = yield* Latch.make()
        return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
      })

    const command: (
      input: CommandInput,
    ) => Effect.Effect<SessionV1.WithParts, Image.Error | HostOwnedSessionError | Session.BusyError> = Effect.fn(
      "SessionPrompt.command",
    )(function* (input: CommandInput) {
      // Commands may expand and execute !`shell` substitutions before they
      // become a prompt, so reject host-owned children before any side effect.
      yield* requirePromptable(input.sessionID, "user")
      yield* Effect.logInfo("command", {
        "session.id": input.sessionID,
        command: input.command,
        agent: input.agent,
      })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const agentName = cmd.agent ?? input.agent

      const raw = input.arguments.match(argsRegex) ?? []
      const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
      const templateCommand = yield* Effect.promise(async () => cmd.template)

      const placeholders = templateCommand.match(placeholderRegex) ?? []
      let last = 0
      for (const item of placeholders) {
        const value = Number(item.slice(1))
        if (value > last) last = value
      }

      const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
        const position = Number(index)
        const argIndex = position - 1
        if (argIndex >= args.length) return ""
        if (position === last) return args.slice(argIndex).join(" ")
        return args[argIndex]
      })
      const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
      let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

      if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
        template = template + "\n\n" + input.arguments
      }

      const shellMatches = ConfigMarkdown.shell(template)
      if (shellMatches.length > 0) {
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        const instance = yield* InstanceState.context
        const results = yield* Effect.forEach(
          shellMatches,
          ([, command]) =>
            Effect.try({
              try: () => ShellLaunch.command(sh, command, instance.directory, process.env),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            }).pipe(
              // Preserve the historical custom-command behavior for process
              // launch/read failures and non-zero shell exits: substitution
              // contributes whatever stdout was produced (often empty). Host
              // transport validation above is deliberately NOT swallowed.
              Effect.flatMap((child) => spawner.string(child).pipe(Effect.catch(() => Effect.succeed("")))),
              Effect.catch(() => Effect.succeed("")),
            ),
          { concurrency: 4 },
        )
        let index = 0
        template = template.replace(bashRegex, () => results[index++])
      }
      template = template.trim()

      const selectedInputModel = input.model
          ? (() => {
            const parsed = Provider.parseModel(input.model)
            return {
              ...parsed,
              ...(input.accountID ? { accountID: input.accountID } : {}),
              ...(input.routeIntent ? { routeIntent: input.routeIntent } : {}),
            }
          })()
        : undefined
      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (selectedInputModel) return selectedInputModel
        return yield* currentModel(input.sessionID)
      })
      const taskAccountID =
        "accountID" in taskModel && typeof taskModel.accountID === "string" ? taskModel.accountID : undefined
      const taskRouteIntent = "routeIntent" in taskModel ? taskModel.routeIntent : undefined
      const inheritedStrategyIntent =
        !taskRouteIntent &&
        !taskAccountID &&
        selectedInputModel?.providerID === taskModel.providerID &&
        selectedInputModel.routeIntent?.kind === "strategy"
          ? selectedInputModel.routeIntent
          : undefined
      const routedTaskModel =
        taskRouteIntent || inheritedStrategyIntent
          ? { ...taskModel, routeIntent: taskRouteIntent ?? inheritedStrategyIntent }
          : taskModel

      // Explicit account models are validated authoritatively by
      // resolveRoutedModel during the admitted prompt. A generic Console
      // account may expose a model that does not exist in the account-neutral
      // base catalog, so the legacy preflight must not reject it first.
      if (!taskAccountID) {
        yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)
      }

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const templateParts = yield* resolvePromptParts(template)
      const inputFiles = new Set(
        input.parts?.filter((part) => new URL(part.url).protocol === "file:").map((part) => fileURLToPath(part.url)),
      )
      const uniqueTemplateParts = templateParts.filter(
        (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
      )
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [...uniqueTemplateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel = isSubtask
        ? selectedInputModel
          ? selectedInputModel
          : yield* currentModel(input.sessionID)
        : routedTaskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* promptInternal(
        {
          sessionID: input.sessionID,
          messageID: input.messageID,
          model: userModel,
          agent: userAgent,
          parts,
          variant: input.variant,
        },
        "user",
        SessionTurnProvenance.user(SessionTurnProvenance.Source.Command),
      )
      yield* events.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    return Service.of({
      cancel: cancel as unknown as Interface["cancel"],
      pause: pause as unknown as Interface["pause"],
      resumeWakeNeeded: resumeWakeNeeded as unknown as Interface["resumeWakeNeeded"],
      assertUserPromptable: assertUserPromptable as unknown as Interface["assertUserPromptable"],
      assertInteractiveUserPromptable:
        assertInteractiveUserPromptable as unknown as Interface["assertInteractiveUserPromptable"],
      requestGoalAudit: requestGoalAudit as unknown as Interface["requestGoalAudit"],
      recoverGoalAudit: recoverGoalAudit as unknown as Interface["recoverGoalAudit"],
      prompt,
      interactivePrompt,
      userActionPrompt,
      hostPrompt,
      agentGoalInstruction,
      switchModel: switchModel as unknown as Interface["switchModel"],
      admitSynthetic: admitSynthetic as unknown as Interface["admitSynthetic"],
      steer: steerFn,
      loop,
      retireLimitRecoveryContinuations:
        retireCurrentLimitRecoveryContinuations as unknown as Interface["retireLimitRecoveryContinuations"],
      shell: shell as unknown as Interface["shell"],
      command,
      resolvePromptParts: resolvePromptParts as unknown as Interface["resolvePromptParts"],
      regenerateTitle: regenerateTitle as unknown as Interface["regenerateTitle"],
    })
  }),
)

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  accountID: Schema.optional(Schema.String),
  routeIntent: Schema.optional(ProviderRouteIntent.Info),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output ΓÇö the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(SessionV1.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
const bashRegex = /!`([^`]+)`/g
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

const locationServiceMapNode = LayerNode.make({
  service: LocationServiceMap.Service,
  layer: locationServiceMapLayer,
  deps: [],
})

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    SessionStatus.node,
    SessionTelemetry.node,
    SessionExecutionOwner.node,
    SupervisionRepository.node,
    Session.node,
    SwarmV2.node,
    BackgroundJob.node,
    Agent.node,
    Provider.node,
    ProviderRoute.node,
    SessionProcessor.node,
    SessionCompaction.node,
    Plugin.node,
    Command.node,
    Config.node,
    Permission.node,
    FSUtil.node,
    MCP.node,
    LSP.node,
    ToolRegistry.node,
    // SessionTools.resolve is a plain Effect.fn, not a Layer, so LayerNode's
    // CheckDependencies cannot see that it yields ToolInterrupt.Service and
    // Snapshot.Service. Both must be explicit deps *and* be re-provided at the
    // resolve() call site; a dep alone leaves them unresolvable from any graph
    // compiled from prompt.node rather than the global app map.
    ToolInterrupt.node,
    Snapshot.node,
    Truncate.node,
    Image.node,
    CrossSpawnSpawner.node,
    Instruction.node,
    SessionRunState.node,
    SessionOperatorRecovery.node,
    SessionRevert.node,
    TurnCheckpoint.node,
    SessionSummary.node,
    SystemPrompt.node,
    LLM.node,
    UsageAnalytics.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Database.node,
    SessionIngress.node,
    Question.node,
    GoalContext.node,
    Goal.node,
    GoalAutomation.node,
    SpecialAgentSession.node,
    locationServiceMapNode,
  ],
})

export * as SessionPrompt from "./prompt"
