// Claude Agent SDK runtime adapter.
//
// Selected by src/session/llm.ts when model.providerID === "claude" and
// the rollback gate allows. One adapter call runs one full Agent SDK turn
// through ClaudeAgentRuntime (SDK stays lazy via the default loader), converts
// transport events into canonical @opencode-ai/llm LLMEvents for the session
// processor (durable OpenCode messages need no processor changes), routes every
// tool_use through BridgeStore + Permission.Service, feeds tool results back to
// the SDK via its streaming-input channel, and persists/validates session
// bindings so later turns resume the same external Claude session.
//
// The Agent SDK is never imported here: it is loaded lazily inside
// ClaudeAgentRuntime through availability.defaultSdkLoader. Fixtures inject a
// fake loader/runtime/store/bindings for deterministic tests.

import type { ModelMessage, Tool } from "ai"
import { createHash, randomUUID } from "node:crypto"
import z from "zod"
import * as Stream from "effect/Stream"
import { Effect } from "effect"
import { LLMEvent, ToolResultValue } from "@opencode-ai/llm"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { PRODUCT_NAME, PRODUCT_SLUG } from "@opencode-ai/core/brand"
import { SessionID } from "@/session/schema"
import { shouldEnableClaudeFirstParty } from "@/plugin/shared"
import { ClaudeAgentRuntime, type RuntimeTimeouts, type SdkMcpToolDefinition, type TurnOutcome } from "@/claude/runtime"
import { defaultSdkLoader } from "@/claude/availability"
import { checkClaudeSubscriptionTurn } from "@/claude/auth-preflight"
import type { AssistantEvent, ContentBlock, RuntimeEvent } from "@/claude/events"
import {
  apiRetryNote,
  classifyClaudeFailure,
  failureHintFor,
  finishReasonForClaude,
  refusalText,
} from "@/claude/failure"
import { claudeFallbackCatalogID, claudeRuntimeModelSelection, modelNameFromId } from "@/claude/models"
import { MCP_DESCRIPTION_LIMIT } from "@/claude/env"
import { BridgeStore, completeEffect, parkEffect, validateScope, type BridgeRequest, type Scope } from "@/claude/bridge"
import { StreamText } from "../stream-text"
import { healLegacyFindCall, isCanonicalFindToolMap } from "./tool-call-heal"
import {
  advanceBindingLeaf,
  boundHistory,
  createBinding,
  hashSettings,
  historyBoundary,
  makeMemoryStorage,
  modelFamilyOf,
  rebindBindingModel,
  removeBinding,
  resolveResumeEffect,
  saveBinding,
  type BindingStorage,
  type ResumeDecision,
} from "@/claude/sessions"

// ── Gate ──

export type Status = { readonly type: "supported" } | { readonly type: "unsupported"; readonly reason: string }

/**
 * Rollback-gated runtime selection. `enabled` defaults to the migration lane's
 * shouldEnableClaudeFirstParty(); callers may narrow it further (RuntimeFlags).
 */
export function status(input: { readonly providerID: string; readonly enabled?: () => boolean }): Status {
  if (input.providerID !== "claude") return { type: "unsupported", reason: "provider is not claude" }
  const enabled = input.enabled ?? shouldEnableClaudeFirstParty
  if (!enabled())
    return {
      type: "unsupported",
      reason: "first-party Claude support disabled by OPENCODE_DISABLE_CLAUDE_FIRST_PARTY",
    }
  return { type: "supported" }
}

// ── Push channel: one producer, one async consumer ──

class PushChannel<T> {
  private queue: T[] = []
  private resolvers: Array<(result: IteratorResult<T>) => void> = []
  private ended = false

  push(value: T): void {
    const resolver = this.resolvers.shift()
    if (resolver) resolver({ done: false, value })
    else this.queue.push(value)
  }

  end(): void {
    this.ended = true
    for (const resolver of this.resolvers.splice(0)) resolver({ done: true, value: undefined as T })
  }

  get iterable(): AsyncIterable<T> {
    const self = this
    return {
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            new Promise<IteratorResult<T>>((resolve) => {
              const entry = self.queue.shift()
              if (entry !== undefined) return resolve({ done: false, value: entry })
              if (self.ended) return resolve({ done: true, value: undefined as T })
              self.resolvers.push(resolve)
            }),
        }
      },
    }
  }
}

// ── Shared per-process state (injected in tests) ──

let sharedStore: BridgeStore | undefined
let sharedBindings: BindingStorage | undefined

function defaultStore(): BridgeStore {
  if (!sharedStore) sharedStore = new BridgeStore()
  return sharedStore
}

function defaultBindings(): BindingStorage {
  if (!sharedBindings) sharedBindings = makeMemoryStorage()
  return sharedBindings
}

/** Test hook: drop shared bridge/binding state. */
export function resetSharedState(): void {
  sharedStore?.dispose()
  sharedStore = undefined
  sharedBindings = undefined
}

// ── Input shape ──

/**
 * A genuine-user message that became durable while this Claude turn was in
 * flight. The session owner reads it from the durable V1 message store; the
 * adapter treats it as transport input and never mutates durable state.
 */
export interface ClaudeSteeringMessage {
  readonly id: string
  readonly text: string
}

/**
 * Explicit read-only handoff from the Session owner. The source may return a
 * message at most once per adapter turn; the adapter additionally deduplicates
 * by id so repeated tool settlements cannot resend it.
 */
export interface ClaudeSteeringSource {
  readonly read: (input: { readonly signal: AbortSignal }) => Promise<readonly ClaudeSteeringMessage[]>
}

export interface StreamInput {
  readonly sessionID: string
  readonly system: readonly string[]
  /** Explicit OpenFork agent instruction, distinct from Claude Code preset/CLAUDE.md. */
  readonly agentPrompt?: string
  /** Explicit user-supplied turn-level system instruction. */
  readonly userSystem?: string
  readonly messages: readonly ModelMessage[]
  readonly tools: Record<string, Tool>
  readonly modelID: string
  readonly providerID: string
  /** Whether this provider run owns resumable continuity for the host Session. */
  readonly continuity?: "session" | "isolated"
  /** OpenCode effort variant (`low`…`max`); maps to Agent SDK `--effort`. */
  readonly effort?: string
  readonly abort: AbortSignal
  /** Permission.Service (ask); deny/reject surfaces as a denied tool result. */
  readonly permission: { ask: (input: PermissionV1.AskInput) => Effect.Effect<void, PermissionV1.Error> }
  /** Merged agent + request permission ruleset evaluated by Permission.Service. */
  readonly ruleset?: PermissionV1.Ruleset
  readonly bindings?: BindingStorage
  readonly store?: BridgeStore
  readonly runtime?: ClaudeAgentRuntime
  readonly timeouts?: RuntimeTimeouts
  /**
   * Explicit instance scope. Required: a missing location must fail rather than
   * silently fall back to `process.cwd()`.
   */
  readonly context: { readonly projectID: string; readonly worktree: string; readonly directory: string }
  /** Production-only transcript probe; omitted fixtures preserve legacy behavior. */
  readonly transcriptExists?: (claudeSessionID: string, cwd?: string) => Promise<boolean>
  /** Verify a pinned transcript leaf before using Agent SDK resumeSessionAt. */
  readonly transcriptHasEntry?: (claudeSessionID: string, uuid: string, cwd?: string) => Promise<boolean>
  /**
   * Optional mid-turn user-message handoff. Only a resumable Session turn may
   * consume it: maintenance/derived turns must never absorb user steer input.
   */
  readonly steering?: ClaudeSteeringSource
}

const MCP_SERVER_NAME = PRODUCT_SLUG
const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`
const MCP_CALL_CLAIM_TIMEOUT_MS = 10_000
const STEERING_MAX_MESSAGES = 4
const STEERING_MAX_TEXT_CHARS = 32_000
const STEERING_TOTAL_TEXT_CHARS = 64_000
const STEERING_READ_TIMEOUT_MS = 2_000

async function readSteeringBounded(
  source: ClaudeSteeringSource,
  signal: AbortSignal,
): Promise<readonly ClaudeSteeringMessage[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<readonly ClaudeSteeringMessage[]>((resolve) => {
    timer = setTimeout(() => resolve([]), STEERING_READ_TIMEOUT_MS)
    timer.unref?.()
  })
  const aborted = new Promise<readonly ClaudeSteeringMessage[]>((resolve) => {
    if (signal.aborted) return resolve([])
    onAbort = () => resolve([])
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([source.read({ signal }), timeout, aborted])
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

const AGENT_LIST_MARKERS = [
  "Available subagents:",
  "Available agent types and the tools they have access to:",
] as const

/**
 * Claude Code cuts MCP descriptions at the CLI limit. If the description
 * exceeds it, put the subagent list first so the agent roster still reaches
 * Claude; otherwise leave the tool's own wording untouched.
 */
export function fitClaudeToolDescription(description: string, limit = MCP_DESCRIPTION_LIMIT): string {
  if (description.length <= limit) return description
  for (const marker of AGENT_LIST_MARKERS) {
    const at = description.indexOf(marker)
    if (at <= 0) continue
    const agents = description.slice(at).trim()
    const guidance = description.slice(0, at).trim()
    return guidance ? `${agents}\n\n${guidance}` : agents
  }
  return description
}

type JsonSchemaNode = boolean | Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function schemaTypes(schema: JsonSchemaNode | undefined): string[] {
  if (!isRecord(schema)) return []
  const type = schema.type
  if (typeof type === "string") return [type]
  if (Array.isArray(type)) return type.filter((value): value is string => typeof value === "string")
  const variants = [schema.anyOf, schema.oneOf].find(Array.isArray)
  if (!variants) return []
  const types = variants.map((variant) =>
    variant === true || variant === false || isRecord(variant) ? schemaTypes(variant) : [],
  )
  return types.some((entry) => entry.length === 0) ? [] : types.flat()
}

/**
 * Claude can encode a scalar/JSON argument as a string ("true", "300000",
 * a JSON array) even when the schema does not accept a string. Decode it only
 * when the declared type cannot accept the string; otherwise validation owns
 * the value.
 */
export function coerceClaudeToolArgument(value: unknown, schema: JsonSchemaNode | undefined): unknown {
  if (typeof value !== "string") return value
  const types = schemaTypes(schema)
  if (types.length === 0 || types.includes("string")) return value
  const text = value.trim()
  if (types.includes("boolean") && (text === "true" || text === "false")) return text === "true"
  if ((types.includes("number") || types.includes("integer")) && text !== "") {
    const number = Number(text)
    if (Number.isFinite(number) && (types.includes("number") || Number.isInteger(number))) return number
  }
  if (types.includes("null") && text === "null") return null
  if (types.includes("array") || types.includes("object")) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed) ? types.includes("array") : parsed !== null && typeof parsed === "object" && types.includes("object")) {
        return parsed
      }
    } catch {
      // Not a JSON encoding of the declared type; validation will reject it.
    }
  }
  return value
}

/** Coerce string-encoded top-level fields before bridge validation/execution. */
export function coerceClaudeToolArguments(input: unknown, schema: JsonSchemaNode | undefined): unknown {
  if (!isRecord(input) || !isRecord(schema) || !isRecord(schema.properties)) return input
  const properties = schema.properties
  let changed = false
  const entries = Object.entries(input).map(([key, value]) => {
    const next = coerceClaudeToolArgument(value, properties[key] as JsonSchemaNode | undefined)
    if (next !== value) changed = true
    return [key, next] as const
  })
  return changed ? Object.fromEntries(entries) : input
}

function jsonSchemaOfTool(tool: Tool): JsonSchemaNode {
  const schema = (tool as { inputSchema?: unknown }).inputSchema
  if (isRecord(schema) && "jsonSchema" in schema) return schema.jsonSchema as JsonSchemaNode
  if (schema === true || schema === false || isRecord(schema)) return schema
  return { type: "object", properties: {} }
}

/**
 * Agent SDK MCP definitions accept a Zod raw shape, while OpenCode's prepared
 * tools carry JSON Schema through AI SDK's `jsonSchema()` wrapper. Keep this
 * conversion deliberately permissive: unsupported JSON Schema features still
 * register as `unknown` rather than making a tool disappear from Claude.
 */
function zodFromJsonSchema(schema: JsonSchemaNode): any {
  if (schema === true) return z.unknown()
  if (schema === false) return z.never()

  if (schema.const !== undefined) return z.literal(schema.const as any)
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (schema.enum.every((value) => typeof value === "string")) return z.enum(schema.enum as [string, ...string[]])
    return z.union(schema.enum.map((value) => z.literal(value as any)) as [any, any, ...any[]])
  }

  const alternatives = schema.anyOf ?? schema.oneOf
  if (Array.isArray(alternatives) && alternatives.length > 0) {
    const values = alternatives.map((value) => zodFromJsonSchema(value as JsonSchemaNode))
    if (values.length === 1) return values[0]
    return z.union(values as [any, any, ...any[]])
  }

  const type = Array.isArray(schema.type) ? schema.type.find((value) => value !== "null") : schema.type
  let result: any
  switch (type) {
    case "string":
      result = z.string()
      break
    case "number":
    case "integer":
      result = z.number()
      break
    case "boolean":
      result = z.boolean()
      break
    case "null":
      result = z.null()
      break
    case "array":
      result = z.array(schema.items ? zodFromJsonSchema(schema.items as JsonSchemaNode) : z.unknown())
      break
    case "object":
    default: {
      const properties = isRecord(schema.properties) ? schema.properties : {}
      const required = new Set(
        Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === "string") : [],
      )
      const shape = Object.fromEntries(
        Object.entries(properties).map(([name, value]) => {
          const declared = value as JsonSchemaNode
          const property = zodFromJsonSchema(declared)
          const types = schemaTypes(declared)
          const field = types.length > 0 && !types.includes("string")
            ? z.preprocess((candidate) => coerceClaudeToolArgument(candidate, declared), property)
            : property
          return [name, required.has(name) ? field : z.optional(field)]
        }),
      )
      result = z.object(shape)
      if (isRecord(schema.additionalProperties))
        result = result.catchall(zodFromJsonSchema(schema.additionalProperties as JsonSchemaNode))
      break
    }
  }

  if (schema.nullable === true && type !== "null") return z.nullable(result)
  return result
}

function sdkInputShape(tool: Tool): Record<string, unknown> {
  const schema = jsonSchemaOfTool(tool)
  if (schema === false || schema === true || !isRecord(schema)) return {}
  if (schema.type === "object" || isRecord(schema.properties)) {
    const properties = isRecord(schema.properties) ? schema.properties : {}
    const required = new Set(
      Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === "string") : [],
    )
    return Object.fromEntries(
      Object.entries(properties).map(([name, value]) => {
        const declared = value as JsonSchemaNode
        const property = zodFromJsonSchema(declared)
        const types = schemaTypes(declared)
        const field = types.length > 0 && !types.includes("string")
          ? z.preprocess((candidate) => coerceClaudeToolArgument(candidate, declared), property)
          : property
        return [name, required.has(name) ? field : z.optional(field)]
      }),
    )
  }
  return { input: zodFromJsonSchema(schema) }
}

function mcpToolName(name: string): string {
  return `${MCP_TOOL_PREFIX}${name}`
}

function toolAliases(tools: Record<string, Tool>): Record<string, string> {
  const aliases: Record<string, string> = {}
  for (const name of Object.keys(tools).filter((name) => name !== "invalid")) {
    const target = mcpToolName(name)
    aliases[name] = target
    aliases[name.toLowerCase()] = target
    aliases[name[0]!.toUpperCase() + name.slice(1)] = target
  }
  if (isCanonicalFindToolMap(tools)) {
    const names = Object.keys(tools).map((name) => name.toLowerCase())
    const findTarget = mcpToolName("find")
    for (const legacy of ["glob", "grep"] as const) {
      // A genuine registered legacy tool always wins. Compatibility aliases
      // exist only for names that are absent from the provider tool map.
      if (names.includes(legacy)) continue
      for (const variant of casingVariants(legacy)) aliases[variant] = findTarget
    }
  }
  return aliases
}

function casingVariants(value: string): string[] {
  let variants = [""]
  for (const char of value) variants = variants.flatMap((prefix) => [prefix + char.toLowerCase(), prefix + char.toUpperCase()])
  return [...new Set(variants)]
}

function canonicalToolName(name: string, tools: Record<string, Tool>): string | undefined {
  if (Object.prototype.hasOwnProperty.call(tools, name)) return name
  if (name.startsWith(MCP_TOOL_PREFIX)) {
    const unprefixed = name.slice(MCP_TOOL_PREFIX.length)
    if (Object.prototype.hasOwnProperty.call(tools, unprefixed)) return unprefixed
  }
  const lower = name.toLowerCase()
  return Object.keys(tools).find((candidate) => candidate.toLowerCase() === lower)
}

function runtimeInstructions(modelID: string, effort?: string): string {
  const model = modelID ? `, as ${modelID}` : ""
  const reasoning = effort ? ` with ${effort} reasoning effort` : ""
  return `<runtime_info>In case you\'re asked: you are running in ${PRODUCT_NAME} through the Claude Code harness${model}${reasoning}. No need to mention this otherwise.</runtime_info>`
}

type SdkToolResultContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource"
      readonly resource: { readonly uri: string; readonly mimeType: string; readonly blob: string }
    }

type SdkToolResult = {
  readonly content: readonly SdkToolResultContent[]
  readonly isError?: true
}

function sdkToolResult(text: string, isError = false): SdkToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true as const } : {}),
  }
}

function sdkToolResultFromOutput(raw: unknown, text: string): SdkToolResult {
  const content: SdkToolResultContent[] = []
  if (text.trim()) content.push({ type: "text", text })
  const attachments = isRecord(raw) && Array.isArray(raw.attachments) ? raw.attachments : []
  for (const [index, attachment] of attachments.entries()) {
    if (!isRecord(attachment) || attachment.type !== "file") continue
    const mime = typeof attachment.mime === "string" ? attachment.mime : "application/octet-stream"
    const url = typeof attachment.url === "string" ? attachment.url : ""
    const name = typeof attachment.name === "string" ? attachment.name : ""
    const parsed = parseDataUrl(url)
    if (!parsed) {
      if (url) {
        content.push({
          type: "text",
          text: `[${mediaLooksLikeImage(mime) ? "Image" : "Document"} attachment could not be relayed inline; source URL: ${url}]`,
        })
      }
      continue
    }
    if (mediaLooksLikeImage(parsed.mediaType || mime)) {
      content.push({ type: "image", data: parsed.data, mimeType: parsed.mediaType || mime })
      continue
    }
    const mediaType = mediaLooksLikePdf(parsed.mediaType, name) ? "application/pdf" : parsed.mediaType || mime
    content.push({
      type: "resource",
      resource: {
        uri: `opencode://tool-result/attachment-${index + 1}${mediaType === "application/pdf" ? ".pdf" : ""}`,
        mimeType: mediaType,
        blob: parsed.data,
      },
    })
  }
  if (content.length === 0) content.push({ type: "text", text: "(no output)" })
  return { content }
}

// A permission check can fail for two very different reasons: the policy
// actually rejected the call, or the check itself could not run (missing
// instance/permission context, service defect). Only the former is a denial;
// conflating them hides infrastructure failures behind "tool denied".
function isPermissionError(error: unknown): error is PermissionV1.Error {
  return (
    error instanceof PermissionV1.DeniedError ||
    error instanceof PermissionV1.RejectedError ||
    error instanceof PermissionV1.CorrectedError
  )
}

export function toolOutput(value: unknown): string {
  if (typeof value === "string") return value
  if (isRecord(value) && typeof value.output === "string") return value.output
  try {
    return JSON.stringify(value ?? "")
  } catch {
    return String(value)
  }
}


/**
 * Give the host tool a real bounded execution lifetime. SDK/Session stop can
 * arrive through different signals; a non-cooperative tool must never keep the
 * Claude turn's pending-task join alive indefinitely. Aborting its signal is
 * advisory for in-flight side effects, but terminal settlement is authoritative.
 */
export class ClaudeToolDeadlineError extends Error {
  constructor() {
    super("Claude tool execution timed out")
    this.name = "ClaudeToolDeadlineError"
  }
}

export async function runClaudeToolBounded<T>(input: {
  readonly run: (signal: AbortSignal) => Promise<T> | T
  readonly signals: readonly AbortSignal[]
  readonly timeoutMs: number
  readonly onTimeout?: () => void
}): Promise<T> {
  const controller = new AbortController()
  const timeoutMs = Number.isFinite(input.timeoutMs) ? Math.max(1, Math.min(600_000, input.timeoutMs)) : 120_000
  let timer: ReturnType<typeof setTimeout> | undefined
  let rejectStopped!: (error: Error) => void
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject
  })
  const cancel = () => {
    controller.abort()
    rejectStopped(new Error("Claude tool execution cancelled"))
  }
  for (const signal of input.signals) signal.addEventListener("abort", cancel, { once: true })
  try {
    if (input.signals.some((signal) => signal.aborted)) {
      // Reject before starting any user tool, not merely after a later abort.
      throw new Error("Claude tool execution cancelled")
    }
    timer = setTimeout(() => {
      controller.abort()
      try { input.onTimeout?.() } catch { /* host teardown may already own this entry */ }
      rejectStopped(new ClaudeToolDeadlineError())
    }, timeoutMs)
    return await Promise.race([
      Promise.resolve().then(() => {
        // Cancellation may arrive between scheduling and the tool microtask.
        if (controller.signal.aborted) throw new Error("Claude tool execution cancelled")
        return input.run(controller.signal)
      }),
      stopped,
    ])
  } finally {
    if (timer) clearTimeout(timer)
    for (const signal of input.signals) signal.removeEventListener("abort", cancel)
  }
}

// ── Prompt assembly ──
// Match @openchamber/opencode-claude SdkUserPrompt: the Agent SDK CLI rejects
// streaming-input items whose inner message.role is missing
// ("Expected message role 'user', got 'undefined'").

export type SdkUserPrompt = {
  readonly type: "user"
  readonly message: { readonly role: "user"; readonly content: string | readonly unknown[] }
  readonly parent_tool_use_id: null
  /** Claude Code delivers `next` after the running tool result, not as tool output. */
  readonly priority?: "next"
}

export function sdkUserPrompt(content: string | readonly unknown[], priority?: "next"): SdkUserPrompt {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...(priority ? { priority } : {}),
  }
}

function messageText(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content
  if (!Array.isArray(message.content)) return ""
  return message.content
    .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
    .filter(Boolean)
    .join("\n")
}


// Text-only transfer is a fallback for an inaccessible/reverted Claude transcript.
// Preserve the *answered* tool step, including its tool name and result, without
// re-executing it. Attachments cannot be faithfully serialized as plain text.
const MAX_TRANSFER_TOOL_TEXT = 32_000

function transferValue(value: unknown): string {
  if (typeof value === "string") return value
  if (isRecord(value)) {
    if (value.type === "text" && typeof value.value === "string") return value.value
    if (value.type === "json") value = value.value
    else if (value.type === "content" && Array.isArray(value.value)) {
      return value.value
        .map((part) => (isRecord(part) && part.type === "text" ? String(part.text ?? "") : "[non-text attachment omitted]"))
        .join("\n")
    }
  }
  try {
    return JSON.stringify(value ?? "") ?? ""
  } catch {
    return "[non-serializable tool output omitted]"
  }
}

function cappedTransferText(text: string): string {
  return text.length > MAX_TRANSFER_TOOL_TEXT
    ? text.slice(0, MAX_TRANSFER_TOOL_TEXT) + "\n[tool output truncated]"
    : text
}

/** Stable role-aware history projection shared by first start and resume invalidation. */
export function historyTransferRows(messages: readonly ModelMessage[]): Array<{ role: string; content: string }> {
  const rows: Array<{ role: string; content: string }> = []
  for (const message of messages) {
    if (message.role === "user") {
      const content = messageText(message)
      if (content) rows.push({ role: "user", content })
      continue
    }
    if (message.role === "assistant") {
      const parts: readonly unknown[] = Array.isArray(message.content) ? message.content : []
      const calls = parts
        .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "tool-call")
        .map((part) =>
          `Tool call: ${String(part.toolName ?? "unknown")} (id: ${String(part.toolCallId ?? "unknown")})`,
        )
      const content = [messageText(message), ...calls].filter(Boolean).join("\n")
      if (content) rows.push({ role: "assistant", content })
      continue
    }
    if (message.role !== "tool" || !Array.isArray(message.content)) continue
    for (const value of message.content as readonly unknown[]) {
      if (!isRecord(value) || value.type !== "tool-result") continue
      const part: Record<string, unknown> = value
      const name = typeof part.toolName === "string" ? part.toolName : "unknown"
      const id = typeof part.toolCallId === "string" ? part.toolCallId : "unknown"
      const result = cappedTransferText(transferValue(part.output))
      rows.push({
        role: "tool",
        content: `Result of ${name} (id: ${id})${part.isError ? " [error]" : ""}:\n${result}`,
      })
    }
  }
  return rows
}

// ── Attachment conversion (ported/adapted from plugin prompt.ts for 1:1) ──

type AnthropicBlock = { type: string; [k: string]: unknown }

function isDataUrl(s: string): boolean {
  return /^data:/i.test(s)
}

function parseDataUrl(s: string): { mediaType: string; data: string } | null {
  const m = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/i.exec(s)
  if (!m) return null
  return { mediaType: m[1]!, data: m[2]! }
}

function pushTextBlock(blocks: AnthropicBlock[], text: string): void {
  const t = text.trim()
  if (t) blocks.push({ type: "text", text: t })
}

function mediaLooksLikePdf(mediaType: string, name = ""): boolean {
  const m = (mediaType || "").toLowerCase()
  if (m.includes("pdf")) return true
  return (name || "").toLowerCase().endsWith(".pdf")
}

function mediaLooksLikeImage(mediaType: string): boolean {
  return (mediaType || "").toLowerCase().startsWith("image/")
}

function contentToAnthropicBlocks(content: ModelMessage["content"]): AnthropicBlock[] {
  if (typeof content === "string") {
    const t = content.trim()
    return t ? [{ type: "text", text: t }] : []
  }
  if (!Array.isArray(content)) return []
  const blocks: AnthropicBlock[] = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    const p = part as Record<string, unknown>
    const type = typeof p.type === "string" ? p.type : ""
    if (type === "text" && typeof p.text === "string") {
      pushTextBlock(blocks, p.text)
      continue
    }
    if (type === "image") {
      let raw: string | undefined
      const img = p.image
      if (typeof img === "string") raw = img
      else if (img instanceof URL) raw = img.toString()
      const mediaType =
        (typeof p.mimeType === "string" ? p.mimeType : undefined) ||
        (typeof p.mediaType === "string" ? p.mediaType : undefined) ||
        (typeof raw === "string" ? raw.split(";")[0]?.replace("data:", "") : undefined) ||
        "image/png"
      if (raw) {
        if (isDataUrl(raw)) {
          const parsed = parseDataUrl(raw)
          if (parsed) {
            blocks.push({ type: "image", source: { type: "base64", media_type: parsed.mediaType, data: parsed.data } })
            continue
          }
        }
        if (/^https?:\/\//i.test(raw)) {
          blocks.push({ type: "image", source: { type: "url", url: raw } })
          continue
        }
        blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data: raw } })
      }
      continue
    }
    if (type === "file") {
      const data = typeof p.data === "string" ? p.data : undefined
      const mediaType =
        (typeof p.mediaType === "string" ? p.mediaType : undefined) ||
        (typeof p.mimeType === "string" ? p.mimeType : undefined) ||
        "application/octet-stream"
      const filename = (typeof p.filename === "string" ? p.filename : "") || ""
      if (data) {
        if (isDataUrl(data)) {
          const parsed = parseDataUrl(data)
          if (parsed) {
            const isPdf = mediaLooksLikePdf(parsed.mediaType, filename) || mediaLooksLikePdf(mediaType, filename)
            blocks.push({
              type: isPdf ? "document" : "image",
              source: { type: "base64", media_type: isPdf ? "application/pdf" : parsed.mediaType, data: parsed.data },
            })
            continue
          }
        }
        const isPdf = mediaLooksLikePdf(mediaType, filename)
        const btype = isPdf || !mediaLooksLikeImage(mediaType) ? "document" : "image"
        blocks.push({
          type: btype,
          source: { type: "base64", media_type: isPdf ? "application/pdf" : mediaType, data },
        })
      }
      continue
    }
  }
  return blocks
}

function messageHasAttachments(content: ModelMessage["content"]): boolean {
  if (typeof content === "string" || !Array.isArray(content)) return false
  return content.some((part: any) => part && (part.type === "image" || part.type === "file"))
}

const SYNTHETIC_TOOL_MEDIA_PROMPT = "Attached media from tool result:"
const SYSTEM_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/g

function isSyntheticToolMediaMessage(
  message: ModelMessage,
  previous?: ModelMessage,
): boolean {
  if (message.role !== "user") return false
  const text = messageText(message).trim()
  if (text === SYNTHETIC_TOOL_MEDIA_PROMPT) return true
  return !text && previous?.role === "tool" && messageHasAttachments(message.content)
}

/**
 * Stable user-only history identity for branch/revert detection. Assistant
 * messages are intentionally excluded because OpenFork may reserialize them
 * across tool steps. Attachment bytes are excluded; only presence matters.
 */
export function userHistoryFingerprints(messages: readonly ModelMessage[]): string[] {
  const fingerprints: string[] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!
    if (message.role !== "user" || isSyntheticToolMediaMessage(message, messages[i - 1])) continue
    const text = messageText(message)
      .replace(SYSTEM_REMINDER_BLOCK, " ")
      .replace(/\s+/g, " ")
      .trim()
    let identity = text || (messageHasAttachments(message.content) ? "\u0000attachments" : "")
    if (!identity) continue
    // MessageV2 serializes a promoted OpenFork compaction checkpoint as a
    // synthetic user prompt followed by the host-generated assistant summary.
    // The user marker ("What did we do so far?") is identical across every
    // compaction. Ignoring the following summary could accidentally match a
    // previous Claude transcript when a new special agent rewrites the
    // checkpoint with different content. Include its digest in the boundary.
    // A literal human question with this wording also gets this conservative
    // fingerprint; at worst it forces a safe history transfer on changed prose.
    if (text === "What did we do so far?" && messages[i + 1]?.role === "assistant") {
      const summary = messageText(messages[i + 1]!)
      if (summary.trim()) {
        identity += "\u0000checkpoint-summary:" +
          createHash("sha256").update(summary).digest("hex").slice(0, 24)
      }
    }
    fingerprints.push(createHash("sha1").update(identity).digest("hex").slice(0, 16))
  }
  return fingerprints
}

/** Messages before the current queued user turn, matching Claude Code's branch semantics. */
function priorMessagesOfCurrentTurn(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  const turn: number[] = []
  let toolStep = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === "assistant") {
      if (turn.length > 0) break
      toolStep = true
    } else if (message.role === "user" && !isSyntheticToolMediaMessage(message, messages[i - 1])) {
      turn.unshift(i)
      if (toolStep) break
    }
  }
  const start = turn[0]
  if (start === undefined) return messages
  const answeredAfter = messages
    .slice(start + 1)
    .some((message) => message.role === "assistant" || message.role === "tool")
  return answeredAfter ? messages : messages.slice(0, start)
}

function mainChainUuid(event: RuntimeEvent): string | undefined {
  if (event.kind !== "transport") return undefined
  const transport = event.event
  if (transport.type !== "assistant" && transport.type !== "user") return undefined
  if (!("uuid" in transport)) return undefined
  if ("parent_tool_use_id" in transport && transport.parent_tool_use_id) return undefined
  if ("isReplay" in transport && transport.isReplay === true) return undefined
  return typeof transport.uuid === "string" && transport.uuid ? transport.uuid : undefined
}

// ── Failure classification (slim port of plugin failure.ts for better errors) ──

export function buildPrompt(input: {
  readonly system: readonly string[]
  readonly messages: readonly ModelMessage[]
  readonly resume: boolean
  readonly historyTransfer?: ReadonlyArray<{ role: string; content: string }>
}): string | readonly unknown[] {
  const current = [...input.messages].reverse().find((message) => message.role === "user")
  const hasAttach = current ? messageHasAttachments(current.content) : false
  const userText = current ? messageText(current) : ""
  // Resuming continues the external transcript, so only the new user text (or blocks) goes
  // over the wire; fresh turns carry bounded context instead.
  if (input.resume) {
    return hasAttach && current ? contentToAnthropicBlocks(current.content) : userText
  }
  // Do not dump OpenCode system prompts into the Agent SDK user turn — the
  // Claude Code preset owns the agent system prompt (plugin prompt.ts).
  const history =
    input.historyTransfer ??
    boundHistory(historyTransferRows(input.messages.slice(0, -1))).messages
  const transcript = history
    .map((message) => {
      if (message.role === "user") return `User:\n${message.content}`
       if (message.role === "assistant") return `Assistant:\n${message.content}`
       if (message.role === "tool") return `Tool result (already executed; do not repeat):\n${message.content}`
       return null
    })
    .filter((line): line is string => Boolean(line))
    .join("\n\n")
  if (!transcript) {
    return hasAttach && current ? contentToAnthropicBlocks(current.content) : userText
  }
  if (!hasAttach) {
    return (
      "<conversation_history>\n" +
      "The earlier conversation of this chat is included below because the previous " +
      "Claude session could not be resumed. Treat it as established context — do not " +
      "re-do completed work — and respond to the user's latest message, which follows " +
      "the history.\n\n" +
      transcript +
      "\n</conversation_history>\n\nLatest user message:\n" +
      userText
    )
  }
  // Attachment case + history: send history as leading text block, then rich blocks for latest turn.
  // This preserves the non-attach string shape exactly, while enabling multimodal on current turn.
  const header =
    "<conversation_history>\n" +
    "The earlier conversation of this chat is included below because the previous " +
    "Claude session could not be resumed. Treat it as established context — do not " +
    "re-do completed work — and respond to the user's latest message (which may include attachments), which follows " +
    "the history.\n\n" +
    transcript +
    "\n</conversation_history>\n\nLatest user message follows (text + attachments):"
  const blocks = current ? contentToAnthropicBlocks(current.content) : []
  return [{ type: "text", text: header }, ...blocks]
}

// ── Transport → LLMEvent conversion ──

interface ResolvedToolUse {
  readonly id: string
  readonly name: string
  readonly input: unknown
}

interface PartialTextBlock {
  readonly type: "text" | "thinking"
  readonly id: string
  readonly text: StreamText
  ended: boolean
}

interface PartialStreamState {
  readonly blocks: Map<number, PartialTextBlock>
  readonly completed: PartialTextBlock[]
  sequence: number
}

function toolUseOf(block: ContentBlock): ResolvedToolUse | undefined {
  if (block.type !== "tool_use") return undefined
  const id = typeof block.id === "string" ? block.id : undefined
  const name = typeof block.name === "string" ? block.name : undefined
  if (!id || !name) return undefined
  return { id, name, input: (block as { input?: unknown }).input ?? {} }
}

function consumeCompletedPartial(state: PartialStreamState, type: PartialTextBlock["type"], text: string): boolean {
  // Claude Agent SDK may emit its complete assistant content snapshot BEFORE
  // content_block_stop for the same block. The text has already streamed to
  // the host, even though it has not yet moved to state.completed. Re-emitting
  // the snapshot doubles the visible answer/thinking and splits text parts.
  for (const block of state.blocks.values()) {
    if (block.type === type && block.text.toString() === text) return true
  }
  const index = state.completed.findIndex((block) => block.type === type && block.text.toString() === text)
  if (index < 0) return false
  state.completed.splice(index, 1)
  return true
}

function emitPartialStreamEvent(out: PushChannel<LLMEvent>, event: unknown, state: PartialStreamState): void {
  if (!isRecord(event)) return
  const type = event.type
  // Each model response has its own streaming reconciliation window. A prior
  // response that said "OK" must not swallow a later unstreamed "OK".
  if (type === "message_start" && state.blocks.size === 0) {
    state.completed.length = 0
    return
  }
  const index = typeof event.index === "number" ? event.index : undefined
  if (type === "content_block_start" && index !== undefined && isRecord(event.content_block)) {
    const blockType = event.content_block.type
    if (blockType === "text" || blockType === "thinking") {
      const id = `stream-${blockType}-${index}-${++state.sequence}`
      const block: PartialTextBlock = { type: blockType, id, text: new StreamText(), ended: false }
      state.blocks.set(index, block)
      out.push(blockType === "text" ? LLMEvent.textStart({ id }) : LLMEvent.reasoningStart({ id }))
    }
    return
  }

  if (type === "content_block_delta" && index !== undefined && isRecord(event.delta)) {
    const deltaType = event.delta.type
    const text =
      deltaType === "text_delta" ? event.delta.text : deltaType === "thinking_delta" ? event.delta.thinking : undefined
    if (typeof text !== "string") return
    let block = state.blocks.get(index)
    if (!block) {
      const blockType = deltaType === "text_delta" ? "text" : "thinking"
      const id = `stream-${blockType}-${index}-${++state.sequence}`
      block = { type: blockType, id, text: new StreamText(), ended: false }
      state.blocks.set(index, block)
      out.push(blockType === "text" ? LLMEvent.textStart({ id }) : LLMEvent.reasoningStart({ id }))
    }
    block.text.append(text)
    out.push(
      block.type === "text"
        ? LLMEvent.textDelta({ id: block.id, text })
        : LLMEvent.reasoningDelta({ id: block.id, text }),
    )
    return
  }

  if (type === "content_block_stop" && index !== undefined) {
    const block = state.blocks.get(index)
    if (!block || block.ended) return
    block.ended = true
    state.completed.push(block)
    out.push(block.type === "text" ? LLMEvent.textEnd({ id: block.id }) : LLMEvent.reasoningEnd({ id: block.id }))
    state.blocks.delete(index)
  }
}

function emitAssistantBlocks(
  out: PushChannel<LLMEvent>,
  blocks: readonly ContentBlock[],
  onToolUse: (block: ResolvedToolUse) => void,
  normalizeToolUse: (toolUse: ResolvedToolUse) => ResolvedToolUse = (toolUse) => toolUse,
  partial?: PartialStreamState,
): void {
  let index = 0
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      if (partial && consumeCompletedPartial(partial, "text", block.text)) continue
      const id = `txt-${index++}`
      out.push(LLMEvent.textStart({ id }))
      out.push(LLMEvent.textDelta({ id, text: block.text }))
      out.push(LLMEvent.textEnd({ id }))
      continue
    }
    if (block.type === "thinking" && typeof block.thinking === "string") {
      if (partial && consumeCompletedPartial(partial, "thinking", block.thinking)) continue
      const id = `thk-${index++}`
      out.push(LLMEvent.reasoningStart({ id }))
      out.push(LLMEvent.reasoningDelta({ id, text: block.thinking }))
      out.push(LLMEvent.reasoningEnd({ id }))
      continue
    }
    if (block.type === "tool_use") {
      const toolUse = toolUseOf(block)
      if (!toolUse) continue
      const normalized = normalizeToolUse(toolUse)
      out.push(LLMEvent.toolInputStart({ id: normalized.id, name: normalized.name }))
      out.push(LLMEvent.toolCall({ id: normalized.id, name: normalized.name, input: normalized.input }))
      onToolUse(normalized)
    }
  }
}

// ── Turn driver ──

async function runPromise<A>(effect: Effect.Effect<A, unknown, never>): Promise<A> {
  return Effect.runPromise(effect)
}

class ToolCallCorrelator {
  private readonly observed = new Map<string, ResolvedToolUse[]>()
  private readonly waiters = new Map<
    string,
    Array<{
      matches?: (toolUse: ResolvedToolUse) => boolean
      resolve: (toolUse: ResolvedToolUse) => void
      reject: (error: unknown) => void
    }>
  >()

  observe(toolUse: ResolvedToolUse): void {
    const pending = this.waiters.get(toolUse.name)
    const waiterIndex = pending?.findIndex((waiter) => !waiter.matches || waiter.matches(toolUse)) ?? -1
    const waiter = waiterIndex >= 0 ? pending?.splice(waiterIndex, 1)[0] : undefined
    if (waiter) {
      if (pending?.length === 0) this.waiters.delete(toolUse.name)
      waiter.resolve(toolUse)
      return
    }
    const calls = this.observed.get(toolUse.name) ?? []
    calls.push(toolUse)
    this.observed.set(toolUse.name, calls)
  }

  claim(name: string, signal: AbortSignal, matches?: (toolUse: ResolvedToolUse) => boolean): Promise<ResolvedToolUse> {
    const calls = this.observed.get(name)
    const callIndex = calls?.findIndex((toolUse) => !matches || matches(toolUse)) ?? -1
    const toolUse = callIndex >= 0 ? calls?.splice(callIndex, 1)[0] : undefined
    if (toolUse) return Promise.resolve(toolUse)

    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const waiters = this.waiters.get(name) ?? []
      const waiter = {
        matches,
        resolve: (resolved: ResolvedToolUse) => {
          if (timer) clearTimeout(timer)
          signal.removeEventListener("abort", onAbort)
          resolve(resolved)
        },
        reject: (error: unknown) => {
          if (timer) clearTimeout(timer)
          signal.removeEventListener("abort", onAbort)
          reject(error)
        },
      }
      const onAbort = () => {
        const current = this.waiters.get(name)
        if (current) {
          const index = current.indexOf(waiter)
          if (index >= 0) current.splice(index, 1)
          if (current.length === 0) this.waiters.delete(name)
        }
        waiter.reject(signal.reason ?? new Error("tool call aborted"))
      }
      waiters.push(waiter)
      this.waiters.set(name, waiters)
      timer = setTimeout(() => {
        const current = this.waiters.get(name)
        if (current) {
          const index = current.indexOf(waiter)
          if (index >= 0) current.splice(index, 1)
          if (current.length === 0) this.waiters.delete(name)
        }
        waiter.reject(new Error(`timed out waiting for Claude tool call: ${name}`))
      }, MCP_CALL_CLAIM_TIMEOUT_MS)
      signal.addEventListener("abort", onAbort, { once: true })
    })
  }
}

export function stream(input: StreamInput): Stream.Stream<LLMEvent, unknown> {
  async function* generate(): AsyncGenerator<LLMEvent> {
    const out = new PushChannel<LLMEvent>()
    const driver = drive(input, out)
    yield* out.iterable
    await driver
  }
  return Stream.fromAsyncIterable(generate(), (error) => (error instanceof Error ? error : new Error(String(error))))
}

async function drive(input: StreamInput, out: PushChannel<LLMEvent>): Promise<void> {
  let sdkIn: PushChannel<SdkUserPrompt> | undefined
  let cleanupStore: BridgeStore | undefined
  let cleanupSessionID = input.sessionID
  try {
    const context = input.context
    if (!context) throw new Error("claude runtime requires an explicit instance context (never process.cwd())")
    const ownerScope: Scope = {
      projectID: context.projectID,
      worktree: context.worktree,
      directory: context.directory,
      cwd: context.directory,
    }
    // Production subscription turns revalidate the CLI account before
    // transcript resume, tool registration or SDK inference. An injected
    // runtime is a deterministic test seam; only real host-owned runs take
    // this read-only CLI admission path.
    const admission = input.runtime ? undefined : await checkClaudeSubscriptionTurn()
    if (admission && !admission.allowed) {
      const message = admission.reason === "not-subscribed"
        ? "Claude Subscription requires a Claude plan signed in through the Claude CLI (claude auth login --claudeai); API-key and cloud-routed accounts belong to their own providers."
        : admission.reason === "missing-cli"
          ? "Claude Code CLI is not installed or cannot be located."
          : admission.reason === "unsupported-cli"
            ? "Claude Code CLI 2.1.248 or later is required for literal user prompts. Run `claude update` before starting an OpenFork Claude Subscription turn."
            : admission.reason === "cli-version-unavailable"
              ? "OpenFork could not verify the installed Claude Code CLI version. Retry when the CLI is accessible."
              : "Claude CLI subscription status could not be verified. Retry after confirming the CLI login."
      out.push(LLMEvent.providerError({ message, retryable: admission.reason === "auth-status-unavailable" || admission.reason === "cli-version-unavailable" }))
      return
    }
    const store = input.store ?? defaultStore()
    cleanupStore = store
    const bindings = input.bindings ?? defaultBindings()
    const continuity = input.continuity ?? "session"
    const bridgeSessionID =
      continuity === "session" ? input.sessionID : `${input.sessionID}:claude-isolated:${randomUUID()}`
    cleanupSessionID = bridgeSessionID
    const runtimeModel = claudeRuntimeModelSelection(input.modelID)
    // Account changes invalidate a resumable Claude transcript before it can
    // silently continue under a different subscription identity. This is a
    // non-secret digest, not an authentication token.
    const settings = {
      model: runtimeModel.modelID,
      provider: input.providerID,
      ...(admission?.allowed && admission.accountFingerprint
        ? { accountFingerprint: admission.accountFingerprint }
        : {}),
    }
    const priorMessages = priorMessagesOfCurrentTurn(input.messages)
    const historyFingerprints = userHistoryFingerprints(input.messages)
    const priorHistoryFingerprints = userHistoryFingerprints(priorMessages)
    const currentBoundary = historyBoundary(historyFingerprints)

    // Only the primary Session lane owns a resumable Claude transcript.
    // Maintenance/derived requests may share the host Session ID for
    // telemetry and policy, but must never read or mutate that binding.
    const decision: ResumeDecision =
      continuity === "isolated"
        ? { strategy: "fresh", reason: "isolated maintenance turn" }
        : await runPromise(
            resolveResumeEffect({
              storage: bindings,
              projectID: ownerScope.projectID,
              openCodeSessionID: input.sessionID,
              ctx: {
                projectID: ownerScope.projectID,
                worktree: ownerScope.worktree,
                directory: ownerScope.directory,
                cwd: ownerScope.cwd,
                modelFamily: modelFamilyOf(runtimeModel.modelID),
                settingsDigest: hashSettings(settings),
                transcriptExists: true,
              },
               historyMessages: historyTransferRows(priorMessages),
              historyFingerprints,
              priorHistoryFingerprints,
              transcriptExists: input.transcriptExists
                ? (binding) => Effect.promise(() => input.transcriptExists!(binding.claudeSessionID, binding.cwd))
                : undefined,
              transcriptHasEntry: input.transcriptHasEntry
                ? (binding, uuid) =>
                    Effect.promise(() => input.transcriptHasEntry!(binding.claudeSessionID, uuid, binding.cwd))
                : undefined,
            }).pipe(Effect.orElseSucceed((): ResumeDecision => ({ strategy: "fresh" }))),
          )
    const resumeSessionID = decision.strategy === "resume" ? decision.binding?.claudeSessionID : undefined
    const prompt = buildPrompt({
      system: input.system,
      messages: input.messages,
      resume: resumeSessionID !== undefined,
      historyTransfer: decision.historyTransfer?.messages,
    })

    sdkIn = new PushChannel<SdkUserPrompt>()
    // Mid-turn steering is a transport-only handoff. Durable user messages are
    // owned by the Session layer; this adapter only forwards the exact ids it
    // has not already sent through the SDK input stream.
    const steering = continuity === "session" ? input.steering : undefined
    const deliveredSteering = new Set<string>()
    let steeringTextChars = 0
    let steeringTail: Promise<void> = Promise.resolve()
    const deliverSteering = (): Promise<void> => {
      if (!steering || input.abort.aborted) return Promise.resolve()
      const next = steeringTail.then(async () => {
        if (input.abort.aborted || deliveredSteering.size >= STEERING_MAX_MESSAGES) return
        let messages: readonly ClaudeSteeringMessage[]
        try {
          messages = await readSteeringBounded(steering, input.abort)
        } catch {
          // Steering is optional. A read failure must never fail the tool turn.
          return
        }
        for (const message of messages) {
          if (input.abort.aborted || deliveredSteering.size >= STEERING_MAX_MESSAGES) return
          if (deliveredSteering.has(message.id)) continue
          const text = message.text.trim()
          if (!text || text.length > STEERING_MAX_TEXT_CHARS) continue
          if (steeringTextChars + text.length > STEERING_TOTAL_TEXT_CHARS) return
          deliveredSteering.add(message.id)
          steeringTextChars += text.length
          // `priority: "next"` is the SDK's own ordering contract: the CLI
          // injects this as a real user message after the running tool result.
          sdkIn!.push(sdkUserPrompt(text, "next"))
        }
      })
      steeringTail = next.catch(() => {})
      return steeringTail
    }
    const runtime =
      input.runtime ??
      new ClaudeAgentRuntime({
        loader: defaultSdkLoader,
        cwd: ownerScope.cwd,
        timeouts: input.timeouts,
      })

    out.push(LLMEvent.stepStart({ index: 0 }))

    // Tool bridging: park → Permission.ask → execute → complete exactly once.
    // With a real Agent SDK, the MCP handler returns the result. Fixtures and
    // older SDKs without in-process MCP use the streaming-input fallback.
    let mcpRegistered = false
    const correlator = new ToolCallCorrelator()
    const pending = new Set<Promise<void>>()
    const executeToolUse = async (toolUse: ResolvedToolUse, signal = input.abort): Promise<SdkToolResult> => {
      const callID = toolUse.id
      const healed = healLegacyFindCall(toolUse.name, toolUse.input, input.tools)
      const name = canonicalToolName(healed.name, input.tools) ?? healed.name
      const failTool = async (message: string): Promise<SdkToolResult> => {
        await deliverSteering()
        out.push(LLMEvent.toolError({ id: callID, name, message }))
        if (!mcpRegistered) {
          sdkIn!.push(sdkUserPrompt([{ type: "tool_result", tool_use_id: callID, is_error: true, content: message }]))
        }
        return sdkToolResult(message, true)
      }
      if (!callID || !name) return failTool("malformed tool_use block")
      // Fence: only names from THIS request's OpenCode registry projection pass.
      // BUILTIN_DENYLIST does not apply here — prepared.tools is already the
      // OpenCode-owned registry projection (no SDK built-ins are registered),
      // and its bash/read/edit entries would otherwise be unreachable.
      if (!Object.prototype.hasOwnProperty.call(input.tools, name) || !/^[a-zA-Z0-9._:-]+$/.test(name)) {
        return failTool(`tool not available: ${name}`)
      }
      const resolvedTool = input.tools[name]
      const callInput = coerceClaudeToolArguments(healed.input, jsonSchemaOfTool(resolvedTool))
      const request: BridgeRequest = {
        callID,
        tool: name,
        input: callInput,
        sessionID: bridgeSessionID,
        scope: ownerScope,
      }
      try {
        await runPromise(parkEffect(store, request, ownerScope))
      } catch (error) {
        return failTool(error instanceof Error ? error.message : String(error))
      }
      try {
        store.markExecuting(callID)
      } catch (error) {
        return failTool(error instanceof Error ? error.message : String(error))
      }
      // Canonical find performs action-specific glob/grep permission checks in
      // its delegated leaf tool. A generic pre-check on "find" would break
      // legacy rules such as `*=deny, glob=allow, grep=allow` and duplicate the
      // more precise pattern-aware check performed by the leaf.
      if (!(name === "find" && isCanonicalFindToolMap(input.tools))) {
        try {
          await runPromise(
            input.permission.ask({
              sessionID: SessionID.make(input.sessionID),
              permission: name,
              patterns: [name],
              always: [name],
              metadata: { source: "claude-first-party", tool: name },
              tool: { messageID: `claude-${callID}`, callID },
              ruleset: [...(input.ruleset ?? [])],
            }),
          )
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (isPermissionError(error)) {
            try {
              store.deny(callID)
            } catch {}
            return failTool(`tool denied: ${name}`)
          }
          // Terminalize the bridge entry so an infrastructure failure does not
          // leave a pending tool forever, but report the real cause instead of
          // a bogus policy denial.
          try {
            store.complete(callID, { callID, status: "error", error: message })
          } catch {}
          return failTool(`tool permission check failed: ${message}`)
        }
      }
      if (!validateScope(request.scope, ownerScope)) {
        try {
          store.deny(callID)
        } catch {}
        return failTool("scope mismatch")
      }
      let outputText: string
      let rawToolOutput: unknown
      try {
        if (!resolvedTool.execute) throw new Error(`tool has no execute handler: ${name}`)
        const raw = await runClaudeToolBounded({
          timeoutMs: store.get(callID)?.timeoutMs ?? 120_000,
          signals: signal === input.abort ? [input.abort] : [input.abort, signal],
          onTimeout: () => { store.timeout(callID) },
          run: (toolSignal) => resolvedTool.execute!(callInput, {
            toolCallId: callID,
            messages: input.messages as ModelMessage[],
            abortSignal: toolSignal,
          }),
        })
        rawToolOutput = raw
        outputText = toolOutput(raw)
        const completed = await runPromise(
          completeEffect(store, callID, { callID, status: "success", output: outputText }),
        )
        outputText = completed.output ?? ""
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        try {
          await runPromise(completeEffect(store, callID, { callID, status: "error", error: message }))
        } catch {}
        await deliverSteering()
        out.push(LLMEvent.toolError({ id: callID, name, message }))
        if (!mcpRegistered) {
          sdkIn!.push(sdkUserPrompt([{ type: "tool_result", tool_use_id: callID, is_error: true, content: message }]))
        }
        return sdkToolResult(message, true)
      }
      await deliverSteering()
      out.push(
        LLMEvent.toolResult({
          id: callID,
          name,
          result: ToolResultValue.make(rawToolOutput),
          providerExecuted: false,
        }),
      )
      const sdkResult = sdkToolResultFromOutput(rawToolOutput, outputText)
      if (!mcpRegistered) {
        const content =
          sdkResult.content.length === 1 && sdkResult.content[0]?.type === "text"
            ? sdkResult.content[0].text
            : sdkResult.content
        sdkIn!.push(sdkUserPrompt([{ type: "tool_result", tool_use_id: callID, content }]))
      }
      return sdkResult
    }

    const mcpTools: SdkMcpToolDefinition[] = Object.entries(input.tools)
      .filter(([name]) => name !== "invalid")
      .map(([name, tool]) => ({
        name,
        description: fitClaudeToolDescription(String(tool.description ?? `OpenFork ${name}`)),
        inputSchema: sdkInputShape(tool),
        handler: async (args: unknown, extra: unknown) => {
          const signal =
            isRecord(extra) && extra.signal && typeof (extra.signal as AbortSignal).aborted === "boolean"
              ? (extra.signal as AbortSignal)
              : input.abort
          const canonical = canonicalToolName(name, input.tools) ?? name
          try {
            const handlerInput = isRecord(args) ? args : undefined
            const findAliasMatcher =
              canonical === "find" && isCanonicalFindToolMap(input.tools) && handlerInput
                ? (toolUse: ResolvedToolUse) => {
                    if (!isRecord(toolUse.input)) return false
                    if (typeof handlerInput.glob === "string" && toolUse.input.glob !== handlerInput.glob) return false
                    if (typeof handlerInput.grep === "string" && toolUse.input.grep !== handlerInput.grep) return false
                    if (typeof handlerInput.path === "string" && toolUse.input.path !== handlerInput.path) return false
                    if (typeof handlerInput.include === "string" && toolUse.input.include !== handlerInput.include) return false
                    return true
                  }
                : undefined
            const observed = await correlator.claim(canonical, signal, findAliasMatcher)
            // Agent SDK tool aliases are name-only. The target MCP Zod schema
            // strips an upstream legacy `pattern` field before this handler,
            // so a glob/grep alias may arrive here as `{}` / `{ path, include }`.
            // The assistant transport event is the model-emitted source of
            // truth and was normalized before correlation; recover its input
            // only when it is a valid canonical find call and the validated
            // handler args no longer contain a find discriminator.
            const observedInput = isRecord(observed.input) ? observed.input : undefined
            const recoverFindAlias =
              canonical === "find" &&
              isCanonicalFindToolMap(input.tools) &&
              observedInput !== undefined &&
              (typeof observedInput.glob === "string" || typeof observedInput.grep === "string") &&
              handlerInput !== undefined &&
              typeof handlerInput.glob !== "string" &&
              typeof handlerInput.grep !== "string"
            return await executeToolUse(
              {
                id: observed.id,
                name: canonical,
                input: recoverFindAlias ? observed.input : args,
              },
              signal,
            )
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return sdkToolResult(message, true)
          }
        },
      }))

    const partial: PartialStreamState = { blocks: new Map(), completed: [], sequence: 0 }
    let lastLeafUuid: string | undefined
    let unexpectedClaudeCompaction = false
    // SDK usage-window data is non-secret metadata, not a credential. Preserve
    // it on canonical host events instead of polling CLI OAuth credential files.
    let rateLimitMetadata: { claude: { rateLimit: {
      status?: string; rateLimitType?: string; resetsAt?: number
    } } } | undefined
    let effectiveModelID = runtimeModel.modelID
    const seenSystemNotes = new Set<string>()
    const emitSystemNote = (
      text: string,
      key = text,
      providerMetadata?: Parameters<typeof LLMEvent.reasoningStart>[0]["providerMetadata"],
    ) => {
      const note = text.trim()
      if (!note || seenSystemNotes.has(key)) return
      seenSystemNotes.add(key)
      const id = `claude-system-${++partial.sequence}`
      out.push(LLMEvent.reasoningStart({ id, ...(providerMetadata ? { providerMetadata } : {}) }))
      out.push(LLMEvent.reasoningDelta({ id, text: note }))
      out.push(LLMEvent.reasoningEnd({ id }))
    }
    const sink = (event: RuntimeEvent): void => {
      if (event.kind !== "transport") return
      const transport = event.event
      const leaf = mainChainUuid(event)
      if (leaf) lastLeafUuid = leaf
      if (transport.type === "rate_limit_event" && "rate_limit_info" in transport) {
        if (transport.rate_limit_info) rateLimitMetadata = { claude: { rateLimit: transport.rate_limit_info } }
        return
      }
      if (transport.type === "stream_event" && "event" in transport) {
        emitPartialStreamEvent(out, transport.event, partial)
        return
      }
       if (transport.type === "system" && "subtype" in transport) {
        if (transport.subtype === "compact_boundary") {
          // This MUST be impossible under our dual SDK/CLI disable settings.
          // A silently compacted Claude transcript is no longer equivalent
          // to OpenFork's chosen special-agent checkpoint and must not resume.
          unexpectedClaudeCompaction = true
          return
        }
        if (transport.subtype === "api_retry") {
          emitSystemNote(apiRetryNote(transport), `api-retry:${transport.attempt ?? "?"}`)
          return
        }
        if (transport.subtype === "model_refusal_no_fallback") {
          emitSystemNote(refusalText(transport), "model-refusal-no-fallback")
          return
        }
        if (transport.subtype === "model_refusal_fallback") {
          const original = transport.original_model ?? runtimeModel.modelID
          const fallback = transport.fallback_model
          if (!fallback) return
          const target = claudeFallbackCatalogID(fallback, original)
          const fromName = modelNameFromId(original) ?? original
          const toName = modelNameFromId(target) ?? target
          const why = transport.api_refusal_category ? ` (${transport.api_refusal_category})` : ""
          const sessionScoped = transport.scope !== "local"
          if (sessionScoped && continuity === "session") effectiveModelID = target
          emitSystemNote(
            sessionScoped
              ? `${fromName} declined this request${why}; ${toName} answered, and Claude Code keeps using it in this session.`
              : `${fromName} declined this request${why}; ${toName} answered this turn.`,
            `model-refusal-fallback:${original}:${target}:${transport.scope ?? "session"}`,
            sessionScoped && continuity === "session"
              ? {
                  claude: {
                    event: "model_refusal_fallback",
                    scope: transport.scope ?? "session",
                    originalModelID: original,
                    fallbackModelID: target,
                    ...(transport.api_refusal_category ? { category: transport.api_refusal_category } : {}),
                  },
                }
              : undefined,
          )
          return
        }
        if (transport.subtype === "notification") {
          if (transport.priority === "high") {
            emitSystemNote(transport.text ?? transport.message ?? "", `notification:${transport.key ?? transport.text ?? ""}`)
          }
          return
        }
        if (transport.subtype === "informational") {
          if (transport.level === "warning") {
            emitSystemNote(transport.text ?? transport.message ?? "", `informational:${transport.text ?? transport.message ?? ""}`)
          }
          return
        }
      }
      if (transport.type !== "assistant") return
      emitAssistantBlocks(
        out,
        (transport as AssistantEvent).message?.content ?? [],
        (toolUse) => {
          if (mcpRegistered) {
            correlator.observe(toolUse)
            return
          }
          const task = executeToolUse(toolUse)
            .then(() => undefined)
            .catch(() => {})
          pending.add(task)
          void task.finally(() => pending.delete(task))
        },
        (toolUse) => {
          const healed = healLegacyFindCall(toolUse.name, toolUse.input, input.tools)
          const name = canonicalToolName(healed.name, input.tools) ?? healed.name
          const tool = input.tools[name]
          return {
            ...toolUse,
            name,
            input: coerceClaudeToolArguments(healed.input, tool ? jsonSchemaOfTool(tool) : undefined),
          }
        },
        partial,
      )
    }

    // Streaming-input mode: the assembled prompt is the first user message;
    // legacy tool_result feedback follows between assistant turns.
    sdkIn.push(sdkUserPrompt(prompt))

    const outcome: TurnOutcome = await runtime.run({
      prompt: sdkIn.iterable,
      model: runtimeModel.modelID,
      // Maintenance turns must not spend extra usage on fast mode.
      fastMode: continuity === "session" ? runtimeModel.fast : false,
      ...(admission?.allowed && admission.accountFingerprint
        ? { accountFingerprint: admission.accountFingerprint }
        : {}),
      effort: input.effort,
      resume: resumeSessionID,
      resumeSessionAt: decision.resumeSessionAt,
      signal: input.abort,
      ...(continuity === "isolated" ? { persistSession: false } : {}),
      sink,
      mcpTools,
      mcpServerName: MCP_SERVER_NAME,
      toolAliases: toolAliases(input.tools),
       // Structured instruction owners prevent double-injecting CLAUDE.md or
       // the default Claude Code preset while preserving custom OpenFork agents.
       systemPromptAppend: [input.agentPrompt?.trim(), input.userSystem?.trim(), runtimeInstructions(runtimeModel.modelID, input.effort)]
         .filter((text): text is string => Boolean(text))
         .join("\n\n"),
      onMcpToolsRegistered: (registered) => {
        mcpRegistered = registered
      },
    })

    await steeringTail.catch(() => {})
    sdkIn.end()

    // Settle eager tool tasks before the terminal events.
    await Promise.allSettled([...pending])

    // Claude compaction must never create an alternative context history.
    // If the CLI violated our disable controls, remove only OpenFork's
    // resumability pointer, NOT Claude's on-disk transcripts or host history.
    // A later turn will reconstruct context from the host checkpoint.
    if (unexpectedClaudeCompaction) {
      if (continuity === "session") {
        await runPromise(removeBinding(bindings, ownerScope.projectID, input.sessionID))
      }
      out.push(LLMEvent.providerError({
        message: "Claude Code unexpectedly compacted its transcript; OpenFork discarded that external resume binding. The host conversation remains intact. Retry from OpenFork history.",
        retryable: false,
      }))
      return
    }

    // A provider failure may still leave a durable interrupted-tool marker.
    // Provided no CLI compaction occurred, the validated transcript leaf can
    // remain usable; only binding/history validation owns normal invalidation.
    const observedLeafUuid = outcome.leafUuid ?? lastLeafUuid
    const observedSessionID = outcome.sessionID ?? resumeSessionID
    if (continuity === "session" && observedSessionID) {
      const existing = decision.strategy === "resume" ? decision.binding : undefined
      const advanced =
        existing && existing.claudeSessionID === observedSessionID
          ? advanceBindingLeaf(existing, observedLeafUuid)
          : createBinding({
              openCodeSessionID: input.sessionID,
              claudeSessionID: observedSessionID,
              projectID: ownerScope.projectID,
              worktree: ownerScope.worktree,
              directory: ownerScope.directory,
              cwd: ownerScope.cwd,
              modelID: effectiveModelID,
              settings: { ...settings, model: effectiveModelID },
              leafUuid: observedLeafUuid,
              turnBoundary: currentBoundary,
            })
      const binding =
        effectiveModelID === runtimeModel.modelID
          ? advanced
          : rebindBindingModel(advanced, effectiveModelID, {
              ...settings,
              model: effectiveModelID,
            })
      // resolveResumeEffect already persists any start-of-turn boundary
      // mutation. If settlement observed no new leaf/model state, preserve the
      // upstream v1.3 invariant that the binding store is not rewritten when
      // nothing changed.
      if (!existing || binding !== existing) await runPromise(saveBinding(bindings, binding))
    }

    if (outcome.status === "completed") {
      // A terminal SDK result aggregates all Anthropic calls of a tool-heavy
      // turn. That total is billing information, NOT the current prompt's
      // context occupancy: use the last non-replay assistant API response for
      // input/cache tokens when available. Keep the terminal output total and
      // thinking subset, and fall back to terminal input on older SDKs that
      // omit per-response usage.
      const rawUsage = outcome.usage
      const promptUsage = outcome.lastPromptUsage ?? rawUsage
      const validToken = (n: number | undefined): number | undefined =>
        n !== undefined && Number.isFinite(n) && n >= 0 ? n : undefined
      const nonCached = validToken(promptUsage?.input_tokens)
      const cacheRead = validToken(promptUsage?.cache_read_input_tokens)
      const cacheWrite = validToken(promptUsage?.cache_creation_input_tokens)
      const outputTokens = validToken(rawUsage?.output_tokens)
      const thinkingTokens = validToken(rawUsage?.thinking_tokens)
      const hasInput = nonCached !== undefined || cacheRead !== undefined || cacheWrite !== undefined
      const usage = rawUsage
        ? {
            ...(hasInput ? { inputTokens: (nonCached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) } : {}),
            ...(nonCached !== undefined ? { nonCachedInputTokens: nonCached } : {}),
            ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cacheWriteInputTokens: cacheWrite } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(thinkingTokens !== undefined ? { reasoningTokens: thinkingTokens } : {}),
          }
        : undefined
      const reason = outcome.isError ? ("error" as const) : finishReasonForClaude(outcome.stopReason)
       out.push(LLMEvent.stepFinish({ index: 0, reason, ...(usage ? { usage } : {}), ...(rateLimitMetadata ? { providerMetadata: rateLimitMetadata } : {}) }))
       out.push(LLMEvent.finish({ reason, ...(usage ? { usage } : {}), ...(rateLimitMetadata ? { providerMetadata: rateLimitMetadata } : {}) }))
    } else {
      // Cancellation ends the stream quietly, matching AI SDK abort semantics.
      if (outcome.status !== "cancelled") {
        const rawMsg = outcome.message ?? outcome.category ?? `claude turn ${outcome.status}`
        const kind = classifyClaudeFailure(rawMsg)
        const msg = rawMsg + failureHintFor(kind)
        out.push(
          LLMEvent.providerError({
            message: msg,
            ...(kind === "context_overflow" ? { classification: "context-overflow" as const } : {}),
            retryable: kind === "overloaded",
            ...(rateLimitMetadata ? { providerMetadata: rateLimitMetadata } : {}),
          }),
        )
      }
    }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    const kind = classifyClaudeFailure(raw)
    out.push(
      LLMEvent.providerError({
        message: raw + failureHintFor(kind),
        ...(kind === "context_overflow" ? { classification: "context-overflow" as const } : {}),
        retryable: kind === "overloaded",
      }),
    )
  } finally {
    sdkIn?.end()
    // Convergent teardown: never leave this session's bridge rows active.
    // Terminal rows are retained (bounded by MAX_RETAINED_ENTRIES) so outcomes
    // stay observable; the per-directory store is disposed with its instance.
    try {
      cleanupStore?.cancelSession(cleanupSessionID)
    } catch {}
    out.end()
  }
}

export * as ClaudeRuntimeAdapter from "./claude-runtime"
