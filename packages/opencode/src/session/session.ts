import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Slug } from "@opencode-ai/core/util/slug"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import path from "path"
import { createHash } from "node:crypto"
import { BackgroundJob } from "@/background/job"
import { Decimal } from "decimal.js"
import { reportedCost, type ProviderMetadata, type Usage } from "@opencode-ai/llm"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionEvent } from "@opencode-ai/schema/session-event"
import { ProviderRouteIntent } from "@opencode-ai/schema/model-select/provider-route-intent"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { EventV2 } from "@opencode-ai/core/event"
import * as SessionExecutionLocal from "@opencode-ai/core/session/execution/local"
import { locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { SessionShareTable, ShareCleanupTable } from "@opencode-ai/core/share/sql"

import { NotFoundError } from "@/storage/storage"
import { eq } from "drizzle-orm"
import { and } from "drizzle-orm"
import { gte } from "drizzle-orm"
import { isNull } from "drizzle-orm"
import { desc } from "drizzle-orm"
import { like } from "drizzle-orm"
import { sql } from "drizzle-orm"
import { inArray } from "drizzle-orm"
import { lt } from "drizzle-orm"
import { or } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import { PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { MessageV2 } from "./message-v2"
import type { InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { Snapshot } from "@/snapshot"
import { ProjectV2 } from "@opencode-ai/core/project"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { SessionID, MessageID, PartID } from "./schema"

import type { Provider } from "@/provider/provider"
import { Global } from "@opencode-ai/core/global"
import { PROJECT_CONFIG_DIRNAME } from "@opencode-ai/core/storage-identity"
import { Cause, Effect, Layer, Option, Context, Schema, Types, Scope, DateTime } from "effect"
import { NonNegativeInt, optional } from "@opencode-ai/core/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { SessionGroup } from "./group"
import { Goal } from "@opencode-ai/core/goal"
import { Plugin } from "@/plugin"
import * as SessionContextProjector from "./context/projector"
import { SessionSearch } from "@opencode-ai/core/session/search"
import { snippet as searchSnippet } from "@opencode-ai/core/session/search-text"
import { CHAT_PROJECT_ID } from "@opencode-ai/core/project/chat"
import {
  chatSessionDirectoryKey,
  chatSessionDirectoryMutex,
  ensureChatSessionDirectory,
  generateChatSessionDirectory,
  removeChatSessionDirectory,
} from "@opencode-ai/core/project/chat-directory"

const parentTitlePrefix = "New session - "
const childTitlePrefix = "Child session - "

export function isDefaultTitle(title: string) {
  return new RegExp(
    `^(${parentTitlePrefix}|${childTitlePrefix})\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
  ).test(title)
}

type SessionRow = typeof SessionTable.$inferSelect

function isHumanInterjectionEligible(input: {
  readonly parentID?: string
  readonly agent?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}) {
  return (
    SessionMetadataOwnership.isHumanControllableWorker(input.metadata) ||
    SessionMetadataOwnership.isHumanControllableTaskChildSession(input)
  )
}

// Normalize historical persisted routing at the DB read boundary. Never emit
// the obsolete discriminator through session APIs or carry it into execution.
const decodeStoredRouteIntent = Schema.decodeUnknownSync(ProviderRouteIntent.Info)

export function fromRow(row: SessionRow): Info {
  const summary =
    row.summary_additions !== null || row.summary_deletions !== null || row.summary_files !== null
      ? {
          additions: row.summary_additions ?? 0,
          deletions: row.summary_deletions ?? 0,
          files: row.summary_files ?? 0,
          diffs: row.summary_diffs ?? undefined,
        }
      : undefined
  const share = row.share_url ? { url: row.share_url } : undefined
  const revert = row.revert
    ? {
        messageID: MessageID.make(row.revert.messageID),
        partID: row.revert.partID ? PartID.make(row.revert.partID) : undefined,
        snapshot: row.revert.snapshot,
        diff: row.revert.diff,
      }
    : undefined
  return {
    id: row.id,
    slug: row.slug,
    projectID: row.project_id,
    workspaceID: row.workspace_id ?? undefined,
    directory: row.directory,
    path: row.path ?? undefined,
    parentID: row.parent_id ?? undefined,
    title: row.title,
    agent: row.agent ?? undefined,
    model: row.model
      ? {
          id: ModelV2.ID.make(row.model.id),
          providerID: ProviderV2.ID.make(row.model.providerID),
          ...(row.model.accountID ? { accountID: row.model.accountID } : {}),
          variant: row.model.variant,
          ...(row.model.routeIntent
            ? { routeIntent: decodeStoredRouteIntent(row.model.routeIntent) }
            : {}),
        }
      : undefined,
    version: row.version,
    summary,
    cost: row.cost,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cache: {
        read: row.tokens_cache_read,
        write: row.tokens_cache_write,
      },
    },
    share,
    metadata: row.metadata ?? undefined,
    humanInterjection: isHumanInterjectionEligible({
      parentID: row.parent_id ?? undefined,
      agent: row.agent ?? undefined,
      metadata: row.metadata ?? undefined,
    }),
    revert,
    permission: row.permission ? [...row.permission] : undefined,
    pausedAt: row.paused_at ?? undefined,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      compacting: row.time_compacting ?? undefined,
      archived: row.time_archived ?? undefined,
    },
  }
}

export function toRow(info: Info) {
  return {
    id: info.id,
    project_id: info.projectID,
    workspace_id: info.workspaceID,
    parent_id: info.parentID,
    slug: info.slug,
    directory: info.directory,
    path: info.path,
    title: info.title,
    agent: info.agent,
    model: info.model,
    version: info.version,
    share_url: info.share?.url,
    summary_additions: info.summary?.additions,
    summary_deletions: info.summary?.deletions,
    summary_files: info.summary?.files,
    summary_diffs: info.summary?.diffs,
    metadata: info.metadata,
    cost: info.cost ?? 0,
    tokens_input: (info.tokens ?? EmptyTokens).input,
    tokens_output: (info.tokens ?? EmptyTokens).output,
    tokens_reasoning: (info.tokens ?? EmptyTokens).reasoning,
    tokens_cache_read: (info.tokens ?? EmptyTokens).cache.read,
    tokens_cache_write: (info.tokens ?? EmptyTokens).cache.write,
    revert: info.revert
      ? {
          messageID: SessionMessage.ID.make(info.revert.messageID),
          partID: info.revert.partID,
          snapshot: info.revert.snapshot,
          diff: info.revert.diff,
        }
      : null,
    permission: info.permission,
    paused_at: info.pausedAt,
    time_created: info.time.created,
    time_updated: info.time.updated,
    time_compacting: info.time.compacting,
    time_archived: info.time.archived,
  }
}

function getForkedTitle(title: string): string {
  const match = title.match(/^(.+) \(fork #(\d+)\)$/)
  if (match) {
    const base = match[1]
    const num = parseInt(match[2], 10)
    return `${base} (fork #${num + 1})`
  }
  return `${title} (fork #1)`
}

function sessionPath(worktree: string, cwd: string) {
  return path.relative(path.resolve(worktree), cwd).replaceAll("\\", "/")
}

const Summary = Schema.Struct({
  additions: Schema.Finite,
  deletions: Schema.Finite,
  files: Schema.Finite,
  diffs: optional(Schema.Array(Snapshot.FileDiff)),
})

const Tokens = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  reasoning: Schema.Finite,
  cache: Schema.Struct({
    read: Schema.Finite,
    write: Schema.Finite,
  }),
})

const EmptyTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const Share = Schema.Struct({
  url: Schema.String,
})

// Legacy HTTP accepted negative values here. Keep archive timestamps permissive
// while excluding non-finite values that cannot round-trip through JSON.
export const ArchivedTimestamp = Schema.Finite

const Time = Schema.Struct({
  created: NonNegativeInt,
  updated: NonNegativeInt,
  compacting: optional(NonNegativeInt),
  archived: optional(ArchivedTimestamp),
})

const Revert = Schema.Struct({
  messageID: MessageID,
  partID: optional(PartID),
  snapshot: optional(Schema.String),
  diff: optional(Schema.String),
})

const Model = Schema.Struct({
  id: ModelV2.ID,
  providerID: ProviderV2.ID,
  accountID: optional(Schema.String),
  variant: optional(Schema.String),
  routeIntent: optional(ProviderRouteIntent.Info),
})

export const Metadata = Schema.Record(Schema.String, Schema.Any)

export const Info = Schema.Struct({
  id: SessionID,
  slug: Schema.String,
  projectID: ProjectV2.ID,
  workspaceID: optional(WorkspaceV2.ID),
  directory: Schema.String,
  path: optional(Schema.String),
  parentID: optional(SessionID),
  summary: optional(Summary),
  cost: optional(Schema.Finite),
  tokens: optional(Tokens),
  share: optional(Share),
  title: Schema.String,
  agent: optional(Schema.String),
  model: optional(Model),
  version: Schema.String,
  metadata: optional(Metadata),
  /** Server-owned conversational/control capability; configuration stays producer-owned. */
  humanInterjection: optional(Schema.Boolean),
  time: Time,
  pausedAt: optional(ArchivedTimestamp),
  permission: optional(PermissionV1.Ruleset),
  revert: optional(Revert),
}).annotate({ identifier: "Session" })
export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

export const ProjectInfo = Schema.Struct({
  id: ProjectV2.ID,
  name: optional(Schema.String),
  worktree: Schema.String,
}).annotate({ identifier: "ProjectSummary" })
export type ProjectInfo = Types.DeepMutable<Schema.Schema.Type<typeof ProjectInfo>>

export const GlobalInfo = Schema.Struct({
  ...Info.fields,
  project: Schema.NullOr(ProjectInfo),
}).annotate({ identifier: "GlobalSession" })
export type GlobalInfo = Types.DeepMutable<Schema.Schema.Type<typeof GlobalInfo>>

export type PhysicalScope = {
  readonly key: string
  readonly projectID: ProjectV2.ID
  readonly workspaceID?: WorkspaceV2.ID
  readonly directory: string
  readonly root: string
}

export type CodeToolPartRecord = {
  readonly part: SessionV1.ToolPart
  readonly scope: PhysicalScope
}

export type CodeRunSearchItem = {
  readonly kind: "run"
  readonly ref: string
  readonly description: string
  readonly sessionTitle: string
  readonly createdAt: number
  readonly sourceHash?: string
  readonly replayOf?: string
  readonly sourceRunID?: string
}

export type CodeRunSearchPage = {
  readonly ok: true
  readonly generation: string
  readonly items: readonly CodeRunSearchItem[]
  readonly remaining: number
  readonly next: string | null
}

export const CreateInput = Schema.optional(
  Schema.Struct({
    parentID: Schema.optional(SessionID),
    title: Schema.optional(Schema.String),
    agent: Schema.optional(Schema.String),
    model: Schema.optional(Model),
    metadata: Schema.optional(Metadata),
    permission: Schema.optional(PermissionV1.Ruleset),
    workspaceID: Schema.optional(WorkspaceV2.ID),
  }),
)
export type CreateInput = Types.DeepMutable<Schema.Schema.Type<typeof CreateInput>>

/** Durable workspace identity needed to create a Session without constructing an execution Instance. */
export type ResolvedLocation = Pick<InstanceContext, "project" | "directory" | "worktree"> & {
  readonly workspaceID?: WorkspaceV2.ID
}

export const ForkInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  edge: Schema.optional(Schema.Literals(["before", "after"])),
  kind: Schema.optional(Schema.Literals(["manual", "regenerate", "temporary", "model-comparison"])),
  workspaceMode: Schema.optional(Schema.Literals(["shared-current", "new-worktree"])),
})
export const GetInput = SessionID
export const ChildrenInput = SessionID
export const RemoveInput = SessionID
export const SetTitleInput = Schema.Struct({ sessionID: SessionID, title: Schema.String })
export const SetArchivedInput = Schema.Struct({
  sessionID: SessionID,
  time: Schema.optional(ArchivedTimestamp),
})
export const SetMetadataInput = Schema.Struct({
  sessionID: SessionID,
  metadata: Metadata,
})
export const SetPermissionInput = Schema.Struct({
  sessionID: SessionID,
  permission: PermissionV1.Ruleset,
})
export const SetRevertInput = Schema.Struct({
  sessionID: SessionID,
  revert: Schema.optional(Revert),
  summary: Schema.optional(Summary),
})
export const MessagesInput = Schema.Struct({
  sessionID: SessionID,
  limit: Schema.optional(NonNegativeInt),
})
export type ListInput = {
  directory?: string
  scope?: "project"
  path?: string
  workspaceID?: WorkspaceV2.ID
  parentID?: SessionID
  roots?: boolean
  start?: number
  search?: string
  limit?: number
}

export type GlobalListInput = {
  directory?: string
  projectID?: ProjectV2.ID
  parentID?: SessionID
  roots?: boolean
  start?: number
  cursor?: number
  search?: string
  limit?: number
  archived?: boolean
}

export const Event = {
  Created: SessionV1.Event.Created,
  Updated: SessionV1.Event.Updated,
  Deleted: SessionV1.Event.Deleted,
  Diff: SessionV1.Event.Diff,
  Error: SessionV1.Event.Error,
}

export function plan(input: { slug: string; time: { created: number } }, instance: InstanceContext) {
  const base = instance.project.vcs
    ? path.join(instance.worktree, PROJECT_CONFIG_DIRNAME, "plans")
    : path.join(Global.Path.data, "plans")
  return path.join(base, [input.time.created, input.slug].join("-") + ".md")
}

export const getUsage = (input: { model: Provider.Model; usage: Usage; metadata?: ProviderMetadata }) => {
  const finite = (value: number) => (Number.isFinite(value) ? value : 0)
  const safe = (value: number) => Math.max(0, finite(value))
  const inputTokens = safe(input.usage.inputTokens ?? 0)
  const outputTokens = safe(input.usage.outputTokens ?? 0)
  const reasoningTokens = safe(input.usage.reasoningTokens ?? 0)

  const cacheReadInputTokens = safe(input.usage.cacheReadInputTokens ?? 0)
  const cacheWriteInputTokens = safe(
    Number(
      input.usage.cacheWriteInputTokens ??
        input.metadata?.["anthropic"]?.["cacheCreationInputTokens"] ??
        // google-vertex-anthropic returns metadata under "vertex" key
        // (AnthropicMessagesLanguageModel custom provider key from 'vertex.anthropic.messages')
        input.metadata?.["vertex"]?.["cacheCreationInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["bedrock"]?.["usage"]?.["cacheWriteInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["venice"]?.["usage"]?.["cacheCreationInputTokens"] ??
        0,
    ),
  )

  // AI SDK v6 normalized inputTokens to include cached tokens across all providers
  // (including Anthropic/Bedrock which previously excluded them). Always subtract cache
  // tokens to get the non-cached input count for separate cost calculation.
  const adjustedInputTokens = safe(inputTokens - cacheReadInputTokens - cacheWriteInputTokens)

  const total = input.usage.totalTokens

  const tokens = {
    total,
    input: adjustedInputTokens,
    output: safe(outputTokens - reasoningTokens),
    reasoning: reasoningTokens,
    cache: {
      write: cacheWriteInputTokens,
      read: cacheReadInputTokens,
    },
  }

  const contextTokens = inputTokens
  const costInfo =
    input.model.cost?.tiers
      ?.filter((item) => item.tier.type === "context" && contextTokens > item.tier.size)
      .sort((a, b) => b.tier.size - a.tier.size)[0] ??
    (input.model.cost?.experimentalOver200K && contextTokens > 200_000
      ? input.model.cost.experimentalOver200K
      : input.model.cost)
  const totalNanoAiu = input.metadata?.["copilot"]?.["totalNanoAiu"]
  const billed = reportedCost(input.usage.cost)
  return {
    cost:
      billed !== undefined
        ? billed
        : typeof totalNanoAiu === "number" && Number.isFinite(totalNanoAiu) && totalNanoAiu >= 0
        ? new Decimal(totalNanoAiu).div(100_000_000_000).toNumber()
        : safe(
            new Decimal(0)
              .add(new Decimal(tokens.input).mul(finite(costInfo?.input ?? 0)).div(1_000_000))
              .add(new Decimal(tokens.output).mul(finite(costInfo?.output ?? 0)).div(1_000_000))
              .add(new Decimal(tokens.cache.read).mul(finite(costInfo?.cache?.read ?? 0)).div(1_000_000))
              .add(new Decimal(tokens.cache.write).mul(finite(costInfo?.cache?.write ?? 0)).div(1_000_000))
              // TODO: update models.dev to have better pricing model, for now:
              // charge reasoning tokens at the same rate as output tokens
              .add(new Decimal(tokens.reasoning).mul(finite(costInfo?.output ?? 0)).div(1_000_000))
              .toNumber(),
          ),
    tokens,
  }
}

export class BusyError extends Schema.TaggedErrorClass<BusyError>()("SessionBusyError", {
  sessionID: SessionID,
}) {}

export const PartReadKind = Schema.Literals([
  "part_data_corrupt",
  "part_read_busy",
  "part_read_unavailable",
  "part_schema_drift",
  "part_read_internal",
])
export type PartReadKind = Schema.Schema.Type<typeof PartReadKind>

const PART_READ_MESSAGES: Record<PartReadKind, string> = {
  part_data_corrupt: "Session part data is corrupt and could not be decoded",
  part_read_busy: "Session part could not be read because storage is busy",
  part_read_unavailable: "Session part could not be read because storage is unavailable",
  part_schema_drift: "Session part could not be read because the database schema is incomplete",
  part_read_internal: "Session part could not be read",
}

export class PartReadError extends Schema.TaggedErrorClass<PartReadError>()("SessionPartReadError", {
  sessionID: SessionID,
  messageID: MessageID,
  partID: PartID,
  kind: PartReadKind,
  operation: Schema.Literal("getPart"),
  code: Schema.optional(Schema.String),
  errno: Schema.optional(Schema.Number),
  causeName: Schema.optional(Schema.String),
  message: Schema.String,
}) {}

type ErrorFacts = {
  readonly name?: string
  readonly message?: string
  readonly code?: string
  readonly errno?: number
}

const errorFacts = (error: unknown): ErrorFacts => {
  const value = error as ErrorFacts | undefined
  return {
    ...(typeof value?.name === "string" ? { name: value.name } : {}),
    ...(typeof value?.message === "string" ? { message: value.message } : {}),
    ...(typeof value?.code === "string" ? { code: value.code } : {}),
    ...(typeof value?.errno === "number" ? { errno: value.errno } : {}),
  }
}

const innerCause = (error: unknown): ErrorFacts | undefined => {
  const cause = (error as { cause?: unknown } | undefined)?.cause
  if (!cause || typeof cause !== "object") return undefined
  try {
    return errorFacts(Cause.squash(cause as Cause.Cause<unknown>))
  } catch {
    return undefined
  }
}

const classifyPartRead = (error: unknown): { kind: PartReadKind; facts: ErrorFacts } => {
  const outer = errorFacts(error)
  const inner = innerCause(error)
  const name = inner?.name ?? outer.name
  const message = inner?.message ?? outer.message ?? ""
  const code = outer.code ?? inner?.code
  const facts: ErrorFacts = {
    ...(outer.code ? { code: outer.code } : inner?.code ? { code: inner.code } : {}),
    ...(typeof outer.errno === "number" ? { errno: outer.errno } : typeof inner?.errno === "number" ? { errno: inner.errno } : {}),
    ...(name ? { name } : {}),
  }
  if (name === "SyntaxError" || /JSON Parse|Unexpected token|Expected '}'|JSON\.parse/i.test(message)) {
    return { kind: "part_data_corrupt", facts }
  }
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return { kind: "part_read_busy", facts }
  if (code === "SQLITE_ERROR" && /no such (column|table)/i.test(message)) return { kind: "part_schema_drift", facts }
  if (name === "RangeError" && /closed/i.test(message)) return { kind: "part_read_unavailable", facts }
  if (code?.startsWith("SQLITE_")) return { kind: "part_read_unavailable", facts }
  return { kind: "part_read_internal", facts }
}

const partReadError = (
  input: { sessionID: SessionID; messageID: MessageID; partID: PartID },
  error: unknown,
) => {
  const classified = classifyPartRead(error)
  return new PartReadError({
    ...input,
    kind: classified.kind,
    operation: "getPart",
    ...(classified.facts.code ? { code: classified.facts.code } : {}),
    ...(classified.facts.errno !== undefined ? { errno: classified.facts.errno } : {}),
    ...(classified.facts.name ? { causeName: classified.facts.name } : {}),
    message: PART_READ_MESSAGES[classified.kind],
  })
}

export class ManagedRootConflictError extends Schema.TaggedErrorClass<ManagedRootConflictError>()(
  "Session.ManagedRootConflictError",
  {
    sessionID: SessionID,
    reason: Schema.String,
  },
) {}

export class DelegatedWorkerSelectionConflictError extends Schema.TaggedErrorClass<DelegatedWorkerSelectionConflictError>()(
  "Session.DelegatedWorkerSelectionConflictError",
  {
    sessionID: SessionID,
    reason: Schema.String,
  },
) {}

export type NotFound = NotFoundError

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<Info[]>
  readonly listGlobal: (input?: GlobalListInput) => Effect.Effect<GlobalInfo[]>
  readonly create: (input?: {
    parentID?: SessionID
    title?: string
    agent?: string
    model?: Schema.Schema.Type<typeof Model>
    metadata?: typeof Metadata.Type
    permission?: PermissionV1.Ruleset
    workspaceID?: WorkspaceV2.ID
  }) => Effect.Effect<Info>
  /** Trusted server adapter for durable creation from explicitly resolved location metadata. */
  readonly createForLocation: (input: CreateInput | undefined, location: ResolvedLocation) => Effect.Effect<Info>
  /** Trusted host-only stable root creation for crash/retry-safe runtime principals. */
  readonly createManagedRoot: (input: {
    id: SessionID
    title: string
    agent: string
    model: Schema.Schema.Type<typeof Model>
    workspaceID?: WorkspaceV2.ID
  }) => Effect.Effect<Info, ManagedRootConflictError>
  readonly fork: (input: {
    sessionID: SessionID
    messageID?: MessageID
    edge?: "before" | "after"
    kind?: "manual" | "regenerate" | "temporary" | "model-comparison"
    workspaceMode?: "shared-current" | "new-worktree"
  }) => Effect.Effect<Info, NotFound>
  readonly touch: (sessionID: SessionID) => Effect.Effect<void>
  readonly get: (id: SessionID) => Effect.Effect<Info, NotFound>
  /**
   * Index-only routing identity for server middleware. No large Session JSON,
   * permissions, summary diffs, or mutable/runtime state crosses into JS.
   * Missing IDs stay absent; the router retains its existing fallback policy.
   */
  readonly getRoutingLocation?: (
    id: SessionID,
  ) => Effect.Effect<Pick<Info, "directory" | "workspaceID"> | undefined>
  /** Durable, instance-free addressed batch. Missing IDs stay missing. */
  readonly getMany?: (ids: readonly SessionID[]) => Effect.Effect<ReadonlyMap<SessionID, Info>>
  /** Producer-origin projection without hydrating large mutable Session data. */
  readonly workerOriginsMany?: (
    ids: readonly SessionID[],
  ) => Effect.Effect<ReadonlyMap<SessionID, SessionMetadataOwnership.WorkerDelegationOrigin>>
  /** Minimal immutable ancestry projection, addressed and bounded; no Instance startup. */
  readonly parentIDsMany?: (ids: readonly SessionID[]) => Effect.Effect<ReadonlyMap<SessionID, SessionID | undefined>>
  /** Bounded 64-level parent closure: ≤25 seeds per recursive SQLite statement. */
  readonly ancestorParentIDsMany?: (ids: readonly SessionID[]) => Effect.Effect<ReadonlyMap<SessionID, SessionID | undefined>>
  readonly setTitle: (input: { sessionID: SessionID; title: string }) => Effect.Effect<void>
  readonly setPaused: (input: { sessionID: SessionID; pausedAt?: number }) => Effect.Effect<void>
  readonly setArchived: (input: { sessionID: SessionID; time?: number | null }) => Effect.Effect<void>
  readonly setMetadata: (input: typeof SetMetadataInput.Type) => Effect.Effect<void>
  readonly setAgentModel: (input: {
    sessionID: SessionID
    agent: string
    model: NonNullable<Info["model"]>
    time: number
  }) => Effect.Effect<void>
  /**
   * Trusted delegated-worker selection mutation. Updates the Session's current
   * model and protected workerDelegation model in one Session Updated event so
   * future turns cannot observe a split-brain selection.
   */
  readonly setDelegatedWorkerModel: (input: {
    sessionID: SessionID
    principalRef: string
    expectedModel: SessionMetadataOwnership.WorkerDelegationModel
    /** Canonical protected delegation selection committed with the Session model. */
    delegationModel: SessionMetadataOwnership.WorkerDelegationModel
    model: NonNullable<Info["model"]>
    time: number
  }) => Effect.Effect<void, DelegatedWorkerSelectionConflictError>
  readonly setPermission: (input: { sessionID: SessionID; permission: PermissionV1.Ruleset }) => Effect.Effect<void>
  readonly setRevert: (input: {
    sessionID: SessionID
    revert: Info["revert"]
    summary: Info["summary"]
  }) => Effect.Effect<void>
  readonly clearRevert: (sessionID: SessionID) => Effect.Effect<void>
  readonly setSummary: (input: { sessionID: SessionID; summary: Info["summary"] }) => Effect.Effect<void>
  readonly setShare: (input: { sessionID: SessionID; share: Info["share"] }) => Effect.Effect<void>
  readonly setWorkspace: (input: { sessionID: SessionID; workspaceID: Info["workspaceID"] }) => Effect.Effect<void>
  readonly diff: (sessionID: SessionID) => Effect.Effect<Snapshot.FileDiff[]>
  /** Indexed V1 Message Info only. No Parts or timeline hydration. */
  readonly messageInfo: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<SessionV1.Info | undefined>
  readonly messages: (input: { sessionID: SessionID; limit?: number }) => Effect.Effect<SessionV1.WithParts[], NotFound>
  readonly children: (parentID: SessionID) => Effect.Effect<Info[]>
  readonly remove: (sessionID: SessionID) => Effect.Effect<void, NotFound>
  readonly updateMessage: <T extends SessionV1.Info>(
    msg: T,
    origin?: { readonly execution: { readonly ownerID: string; readonly generation: number } },
  ) => Effect.Effect<T>
  readonly removeMessage: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<MessageID>
  readonly removePart: (input: { sessionID: SessionID; messageID: MessageID; partID: PartID }) => Effect.Effect<PartID>
  readonly getPart: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
  }) => Effect.Effect<SessionV1.Part | undefined, PartReadError>
  /**
   * Canonical physical execution scope for trust decisions such as CodeRun
   * replay. Logical project identity is deliberately insufficient because one
   * project may have multiple physical worktrees/workspaces.
   */
  readonly physicalScope: (sessionID: SessionID) => Effect.Effect<PhysicalScope, NotFound>
  /**
   * Resolve one persisted Code root by PartID without requiring callers to know
   * its Session/Message IDs. The owner rehydrates projected ChunkDB data before
   * exposing the ToolPart so consumers never interpret raw $cdbRef cells.
   */
  readonly getCodeToolPart: (partID: PartID) => Effect.Effect<CodeToolPartRecord | undefined, unknown>
  /**
   * Bounded, same-physical-scope CodeRun discovery over the source-free part
   * search projection. Raw ToolPart source/input is never returned.
   */
  readonly searchCodeRuns: (input: {
    readonly sessionID: SessionID
    readonly query?: string
    readonly limit?: number
    readonly cursor?: string
  }) => Effect.Effect<CodeRunSearchPage, NotFound | Error>
  readonly updatePart: <T extends SessionV1.Part>(part: T) => Effect.Effect<T>
  readonly updatePartDelta: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
    field: string
    delta: string
    offset?: number
  }) => Effect.Effect<void>
  /** Finds the first message matching the predicate, searching newest-first. */
  readonly findMessage: (
    sessionID: SessionID,
    predicate: (msg: SessionV1.WithParts) => boolean,
  ) => Effect.Effect<Option.Option<SessionV1.WithParts>, NotFound>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Session") {}

export const use = serviceUse(Service)

export type Patch = Omit<Partial<Info>, "time" | "share" | "summary" | "revert" | "permission"> & {
  time?: Partial<Info["time"]>
  share?: Partial<NonNullable<Info["share"]>> | null
  summary?: Info["summary"] | null
  revert?: Info["revert"] | null
  permission?: Info["permission"] | null
}

const layer: Layer.Layer<
  Service,
  never,
  | BackgroundJob.Service
  | RuntimeFlags.Service
  | Database.Service
  | EventV2Bridge.Service
  | SessionGroup.Service
  | Plugin.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const { db, readDb } = database
    // Some legacy helpers (MessageV2.page/context state) consume the whole
    // Database service instead of accepting a DB handle. Supply a read-side
    // view for pure history/UI queries while keeping mutation paths on the
    // primary writer service.
    const readDatabase = Database.Service.of({ ...database, db: readDb, readDb })
    const background = yield* BackgroundJob.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const scope = yield* Scope.Scope
    const delegatedWorkerSelectionMutex = yield* KeyedMutex.make<SessionID>()

    const groupSession = (session: Info) =>
      Effect.gen(function* () {
        const groups = Option.getOrUndefined(yield* Effect.serviceOption(SessionGroup.Service))
        if (!groups) return
        // Host-owned special-agent transcript Sessions (Goal Auditor, Prompt
        // Revisor, Session Title) have their own durable, locked grouping path.
        // Do not let the generic descendant grouper create a transient
        // auto_subagent identity for any of them.
        if (SessionMetadataOwnership.isSpecialAgent(session.metadata)) return
        const plugin = Option.getOrUndefined(yield* Effect.serviceOption(Plugin.Service))
        const assigned = {} as { groupID?: string; locked?: boolean; origin?: "user" | "auto_subagent" | "plugin" }
        if (plugin) {
          yield* plugin
            .trigger(
              "experimental.session.group.assign",
              {
                sessionID: session.id,
                parentID: session.parentID,
                agent: session.agent,
                title: session.title,
              },
              assigned,
            )
            .pipe(Effect.catchCause(() => Effect.succeed(assigned)))
        }
        if (assigned.groupID) {
          yield* groups.addSession({
            groupId: SessionGroup.ID.make(assigned.groupID),
            sessionId: session.id,
            locked: assigned.locked,
            origin: assigned.origin ?? "plugin",
          })
          return
        }
        if (!session.parentID) return
        const visited = new Set<string>([session.id])
        let anchor = session.parentID
        let depth = 0
        while (depth < 64) {
          if (visited.has(anchor)) return
          visited.add(anchor)
          const parent = yield* db
            .select()
            .from(SessionTable)
            .where(eq(SessionTable.id, anchor))
            .get()
            .pipe(Effect.orDie)
          if (!parent) return
          if (!parent.parent_id) break
          anchor = parent.parent_id
          depth++
        }
        if (depth >= 64) return
        const root = yield* db.select().from(SessionTable).where(eq(SessionTable.id, anchor)).get().pipe(Effect.orDie)
        if (!root) return
        const group = yield* groups.resolveOrCreate({
          name: root.title || "Subagents",
          kind: "subagent",
          anchorSessionId: anchor,
          policy: { autoAddDescendants: true, lockAdded: true, autoDeleteWhenEmpty: true },
        })
        const goals = Option.getOrUndefined(yield* Effect.serviceOption(Goal.Service))
        const focusedGoal = goals
          ? yield* goals.focused(session.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
          : undefined
        yield* groups.addSession({ groupId: group.id, sessionId: anchor, origin: "auto_subagent" })
        yield* groups.addSession({
          groupId: group.id,
          sessionId: session.id,
          locked: true,
          origin: "auto_subagent",
          ...(focusedGoal ? { originRef: `goal:${focusedGoal.detail.goal.id}` } : {}),
        })
      }).pipe(Effect.catchCause((cause) => Effect.logError("failed to group session", { cause })))

    const publishCreated = (result: Info, chatRoot: string) => {
      const key =
        result.projectID === ProjectV2.ID.make(CHAT_PROJECT_ID)
          ? chatSessionDirectoryKey(result.directory, chatRoot)
          : undefined
      const publish = Effect.gen(function* () {
        // The directory may have been reclaimed immediately before a racing
        // child/fork create acquired this lock. Recreate the empty scratch
        // container before publishing a session that points at it.
        if (key) yield* Effect.promise(() => ensureChatSessionDirectory(result.directory, chatRoot))
        yield* events.publish(SessionV1.Event.Created, { sessionID: result.id, info: result })
      })
      return key ? chatSessionDirectoryMutex.withLock(key)(publish) : publish
    }

    const cleanupChatDirectoryIfUnused = Effect.fn("Session.cleanupChatDirectoryIfUnused")(function* (
      target: Pick<Info, "directory" | "projectID">,
    ) {
      if (target.projectID !== ProjectV2.ID.make(CHAT_PROJECT_ID)) return
      const project = yield* db
        .select({ worktree: ProjectTable.worktree })
        .from(ProjectTable)
        .where(eq(ProjectTable.id, target.projectID))
        .get()
        .pipe(Effect.orDie)
      if (!project) return
      const directory = target.directory
      const key = chatSessionDirectoryKey(directory, project.worktree)
      if (!key) return
      yield* chatSessionDirectoryMutex.withLock(key)(
        Effect.gen(function* () {
          const remaining = yield* db
            .select({ id: SessionTable.id })
            .from(SessionTable)
            .where(eq(SessionTable.directory, directory))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (remaining) return
          yield* Effect.promise(() => removeChatSessionDirectory(directory, project.worktree)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to remove abandoned Chat session directory", { directory, cause }),
            ),
          )
        }),
      )
    })

    const createNext = Effect.fn("Session.createNext")(function* (input: {
      projectID: ProjectV2.ID
      worktree: string
      project: InstanceContext["project"]
      id?: SessionID
      title?: string
      agent?: string
      model?: Schema.Schema.Type<typeof Model>
      parentID?: SessionID
      workspaceID?: WorkspaceV2.ID
      directory: string
      path?: string
      metadata?: typeof Metadata.Type
      permission?: PermissionV1.Ruleset
    }) {
      const result: Info = {
        id: SessionID.descending(input.id),
        slug: Slug.create(),
        version: InstallationVersion,
        projectID: input.projectID,
        directory: input.directory,
        path: input.path,
        workspaceID: input.workspaceID,
        parentID: input.parentID,
        title: input.title ?? (input.parentID ? childTitlePrefix : parentTitlePrefix) + new Date().toISOString(),
        agent: input.agent,
        model: input.model,
        metadata: input.metadata,
        humanInterjection: isHumanInterjectionEligible(input),
        permission: input.permission ? [...input.permission] : undefined,
        cost: 0,
        tokens: EmptyTokens,
        time: {
          created: Date.now(),
          updated: Date.now(),
        },
      }
      // INFO is a hot-path operational signal, not a full Session snapshot.
      // Flattening the entire Session here formats arbitrary-size permissions,
      // metadata, and model selection for *every* concurrent worker creation.
      // Emit bounded scalar identifiers; the authoritative row and creation
      // event retain the complete Session object without any semantic change.
      yield* Effect.logInfo("created", {
        id: result.id,
        projectID: result.projectID,
        workspaceID: result.workspaceID,
        parentID: result.parentID,
        directory: result.directory,
        agent: result.agent,
        providerID: result.model?.providerID,
        modelID: result.model?.id,
        permissionCount: result.permission?.length ?? 0,
      })

      // Tier-1 creation deliberately skips InstanceContextMiddleware. Publish
      // under the resolved physical + workspace location so directory/workspace
      // scoped consumers never see a locationless or ambiguously-scoped event.
      yield* publishCreated(result, input.worktree).pipe(
        Effect.provideService(InstanceRef, {
          directory: input.directory,
          worktree: input.worktree,
          project: input.project,
        }),
        Effect.provideService(WorkspaceRef, input.workspaceID),
      )
      yield* groupSession(result)
        .pipe(
          Effect.provideService(InstanceRef, {
            directory: input.directory,
            worktree: input.worktree,
            project: input.project,
          }),
        )
        .pipe(Effect.forkIn(scope, { startImmediately: true }))

      return result
    })

    const getFrom = (database: Database.Interface["db"], id: SessionID) =>
      database.select().from(SessionTable).where(eq(SessionTable.id, id)).get().pipe(Effect.orDie)

    const get = Effect.fn("Session.get")(function* (id: SessionID) {
      const row = yield* getFrom(readDb, id)
      if (!row) return yield* Effect.fail(new NotFoundError({ message: `Session not found: ${id}` }))
      return fromRow(row)
    })

    const getRoutingLocation = Effect.fn("Session.getRoutingLocation")(function* (id: SessionID) {
      const row = yield* readDb
        .select({ directory: SessionTable.directory, workspaceID: SessionTable.workspace_id })
        .from(SessionTable)
        .where(eq(SessionTable.id, id))
        .get()
        .pipe(Effect.orDie)
      return row
        ? { directory: row.directory, workspaceID: row.workspaceID ?? undefined }
        : undefined
    })

    const getMany = Effect.fn("Session.getMany")(function* (ids: readonly SessionID[]) {
      const unique = [...new Set(ids)]
      const result = new Map<SessionID, Info>()
      // SQLite's parameter limit varies between shipped engines and versions.
      // Keep bounded pages and use the authoritative V1 row decoder to ensure
      // protected producer metadata has exactly the same semantics as get().
      for (let offset = 0; offset < unique.length; offset += 400) {
        const rows = yield* readDb.select().from(SessionTable)
          .where(inArray(SessionTable.id, unique.slice(offset, offset + 400)))
          .all().pipe(Effect.orDie)
        for (const row of rows) result.set(SessionID.make(row.id), fromRow(row))
      }
      return result
    })

    const workerOriginsMany = Effect.fn("Session.workerOriginsMany")(function* (ids: readonly SessionID[]) {
      const unique = [...new Set(ids)]
      const result = new Map<SessionID, SessionMetadataOwnership.WorkerDelegationOrigin>()
      // Producer identity is owned by the Session row. Two selected columns
      // avoid hydrating summary_diffs, permission, model, revert, and other
      // potentially huge/irrelevant fields for every delegated worker.
      for (let offset = 0; offset < unique.length; offset += 400) {
        const rows = yield* readDb.select({ id: SessionTable.id, metadata: SessionTable.metadata })
          .from(SessionTable)
          .where(inArray(SessionTable.id, unique.slice(offset, offset + 400)))
          .all()
          .pipe(Effect.orDie)
        for (const row of rows) {
          const origin = SessionMetadataOwnership.workerDelegation(row.metadata ?? undefined)
          if (origin) result.set(SessionID.make(row.id), origin)
        }
      }
      return result
    })

    const parentIDsMany = Effect.fn("Session.parentIDsMany")(function* (ids: readonly SessionID[]) {
      const unique = [...new Set(ids)]
      const parents = new Map<SessionID, SessionID | undefined>()
      for (let offset = 0; offset < unique.length; offset += 400) {
        const rows = yield* readDb
          .select({ id: SessionTable.id, parentID: SessionTable.parent_id })
          .from(SessionTable)
          .where(inArray(SessionTable.id, unique.slice(offset, offset + 400)))
          .all()
          .pipe(Effect.orDie)
        for (const row of rows) parents.set(SessionID.make(row.id), row.parentID ?? undefined)
      }
      return parents
    })

    const ancestorParentIDsMany = Effect.fn("Session.ancestorParentIDsMany")(function* (ids: readonly SessionID[]) {
      const unique = [...new Set(ids)]
      const parents = new Map<SessionID, SessionID | undefined>()
      // UNION ALL is depth-fenced: cycles cannot turn an untrusted Session
      // graph into an unbounded recursive query. Twenty-five roots keep the
      // maximum intermediate row count at 25 * 64 per SQLite statement.
      for (let offset = 0; offset < unique.length; offset += 25) {
        const page = unique.slice(offset, offset + 25)
        const rows = yield* readDb.all<{ id: string; parent_id: string | null }>(sql`
          WITH RECURSIVE ancestry(id, parent_id, depth) AS (
            SELECT id, parent_id, 0
            FROM session
            WHERE id IN (SELECT value FROM json_each(${JSON.stringify(page)}))
            UNION ALL
            SELECT parent.id, parent.parent_id, ancestry.depth + 1
            FROM session AS parent
            JOIN ancestry ON parent.id = ancestry.parent_id
            WHERE ancestry.depth < 63
          )
          SELECT DISTINCT id, parent_id FROM ancestry
        `).pipe(Effect.orDie)
        for (const row of rows) parents.set(SessionID.make(row.id), row.parent_id ? SessionID.make(row.parent_id) : undefined)
      }
      return parents
    })

    const getForMutation = Effect.fn("Session.getForMutation")(function* (id: SessionID) {
      const row = yield* getFrom(db, id)
      if (!row) return yield* Effect.fail(new NotFoundError({ message: `Session not found: ${id}` }))
      return fromRow(row)
    })

    const list = Effect.fn("Session.list")(function* (input?: ListInput) {
      const ctx = yield* InstanceState.context
      return yield* listByProject(readDb, {
        projectID: ctx.project.id,
        experimentalWorkspaces: flags.experimentalWorkspaces,
        ...input,
      })
    })

    const listGlobal = Effect.fn("Session.listGlobal")(function* (input?: GlobalListInput) {
      const conditions: SQL[] = []
      if (input?.directory) conditions.push(eq(SessionTable.directory, input.directory))
      if (input?.projectID) conditions.push(eq(SessionTable.project_id, input.projectID))
      if (input?.parentID) conditions.push(eq(SessionTable.parent_id, input.parentID))
      if (input?.roots) {
        conditions.push(isNull(SessionTable.parent_id))
        conditions.push(
          sql`json_extract(${SessionTable.metadata}, '$.workerDelegation.producer') IS NOT 'oxp' OR ${SessionTable.group_id} IS NULL`,
        )
      }
      if (input?.start) conditions.push(gte(SessionTable.time_updated, input.start))
      if (input?.cursor) conditions.push(lt(SessionTable.time_updated, input.cursor))
      if (input?.search) conditions.push(like(SessionTable.title, `%${input.search}%`))
      if (!input?.archived) conditions.push(isNull(SessionTable.time_archived))

      const query =
        conditions.length > 0
          ? readDb
              .select()
              .from(SessionTable)
              .where(and(...conditions))
          : readDb.select().from(SessionTable)
      const rows = yield* query
        .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
        .limit(input?.limit ?? 100)
        .all()
        .pipe(Effect.orDie)
      const ids = [...new Set(rows.map((row) => row.project_id))]
      const projects = new Map<string, ProjectInfo>()
      if (ids.length > 0) {
        const items = yield* readDb
          .select({ id: ProjectTable.id, name: ProjectTable.name, worktree: ProjectTable.worktree })
          .from(ProjectTable)
          .where(inArray(ProjectTable.id, ids))
          .all()
          .pipe(Effect.orDie)
        for (const item of items) {
          projects.set(item.id, {
            id: item.id,
            name: item.name ?? undefined,
            worktree: item.worktree,
          })
        }
      }
      return rows.map((row) => ({ ...fromRow(row), project: projects.get(row.project_id) ?? null }))
    })

    const childrenFrom = (database: Database.Interface["db"], parentID: SessionID) =>
      database
        .select()
        .from(SessionTable)
        .where(and(eq(SessionTable.parent_id, parentID)))
        .all()
        .pipe(Effect.orDie)

    const children = Effect.fn("Session.children")(function* (parentID: SessionID) {
      const rows = yield* childrenFrom(readDb, parentID)
      return rows.map(fromRow)
    })

    const remove: Interface["remove"] = Effect.fnUntraced(function* (sessionID: SessionID) {
      const session = yield* getForMutation(sessionID)
      try {
        // `remove` needs to work in all cases, such as broken sessions that
        // run cleanup without instance state.
        const hasInstance = yield* InstanceState.directory.pipe(
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        )

        if (hasInstance) yield* cancelBackgroundJobs(background, sessionID)
        // Destructive recursion must observe writes that were already admitted
        // to the primary connection. Unlike the public child-listing API, wait
        // behind an in-flight child creation before deciding what to delete.
        const kids = (yield* childrenFrom(db, sessionID)).map(fromRow)
        for (const child of kids) {
          yield* remove(child.id)
        }

        // Group membership has its own cache and lifecycle events. If we let
        // SQLite's FK cascade remove these rows implicitly, a last-member group
        // can remain cached (and persisted as an empty shell). Explicitly detach
        // immediately before deleting the session so the public invariant is
        // always "a group has at least one live member".
        const groups = Option.getOrUndefined(yield* Effect.serviceOption(SessionGroup.Service))
        if (groups) {
          yield* groups
            .detachDeletedSession(sessionID)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logError("failed to detach deleted session from groups", { sessionID, cause }),
              ),
            )
        }

        // Preserve remote cleanup authority before SessionTable deletion
        // cascades session_share. The share id is also the outbox idempotency
        // key, so retries cannot create duplicate cleanup rows.
        const share = yield* db
          .select({
            id: SessionShareTable.id,
            secret: SessionShareTable.secret,
            url: SessionShareTable.url,
            baseUrl: SessionShareTable.delete_base_url,
            apiFamily: SessionShareTable.delete_api_family,
            accountID: SessionShareTable.delete_account_id,
            orgID: SessionShareTable.delete_org_id,
          })
          .from(SessionShareTable)
          .where(eq(SessionShareTable.session_id, sessionID))
          .get()
          .pipe(Effect.orDie)
        if (share) {
          let legacyRoute: { baseUrl: string } | undefined
          try {
            const link = new URL(share.url)
            // Historical legacy shares use the public `/share/<id>` path.
            // Do not guess the Console route for other URL shapes: their
            // account/org ownership cannot be reconstructed after the fact.
            if (link.pathname.startsWith("/share/")) legacyRoute = { baseUrl: link.origin }
          } catch {
            // Retain an unresolved row below; cleanup must fail closed rather
            // than route a malformed historical URL to the current account.
          }
          yield* db
            .insert(ShareCleanupTable)
            .values({
              share_id: share.id,
              session_id: sessionID,
              secret: share.secret,
              // Legacy rows predate route capture; their share URL origin is
              // the only safe destination fallback available at deletion.
              base_url: share.baseUrl ?? legacyRoute?.baseUrl,
              api_family: share.apiFamily ?? (legacyRoute ? "share" : "unknown"),
              account_id: share.accountID,
              org_id: share.orgID,
            })
            .onConflictDoNothing({ target: ShareCleanupTable.share_id })
            .run()
            .pipe(Effect.orDie)
        }
        yield* events.publish(SessionV1.Event.Deleted, { sessionID, info: session })
        // Session projectors commit synchronously with durable publication, so
        // by this point the deleted row is gone. Reclaim only managed Chat
        // scratch directories with no surviving session references. This keeps
        // a shared directory alive for forks/children and deletes it exactly
        // when the final referencing session disappears.
        yield* cleanupChatDirectoryIfUnused(session)
        yield* events.remove(sessionID)
      } catch (error) {
        yield* Effect.logError("failed to remove session", { sessionID, error })
      }
    })

    const updateMessage = <T extends SessionV1.Info>(
      msg: T,
      origin?: { readonly execution: { readonly ownerID: string; readonly generation: number } },
    ): Effect.Effect<T> =>
      Effect.gen(function* () {
        yield* events.publish(SessionV1.Event.MessageUpdated, {
          sessionID: msg.sessionID,
          info: msg,
          ...(origin ?? {}),
        })
        return msg
      }).pipe(Effect.withSpan("Session.updateMessage"))

    const updatePart = <T extends SessionV1.Part>(part: T): Effect.Effect<T> =>
      Effect.gen(function* () {
        yield* events.publish(SessionV1.Event.PartUpdated, {
          sessionID: part.sessionID,
          part: structuredClone(part),
          time: Date.now(),
        })
        return part
      }).pipe(Effect.withSpan("Session.updatePart"))

    const getPart: Interface["getPart"] = Effect.fn("Session.getPart")(function* (input) {
      const row = yield* readDb
        // Read only the canonical identity and raw JSON payload. Selecting all
        // PartTable columns in JSON mode makes unrelated context/tool/search
        // column decoding part of every scoped read and hides the real failure.
        .select({
          id: PartTable.id,
          message_id: PartTable.message_id,
          session_id: PartTable.session_id,
          data: sql<string>`cast(${PartTable.data} as text)`,
        })
        .from(PartTable)
        .where(
          and(
            eq(PartTable.session_id, input.sessionID),
            eq(PartTable.message_id, input.messageID),
            eq(PartTable.id, input.partID),
          ),
        )
        .get()
        .pipe(Effect.catch((error) => Effect.fail(partReadError(input, error))))
      if (!row) return
      let data: unknown
      try {
        data = JSON.parse(row.data)
      } catch (error) {
        return yield* new PartReadError({
          ...input,
          kind: "part_data_corrupt",
          operation: "getPart",
          ...(error instanceof Error ? { causeName: error.name } : {}),
          message: PART_READ_MESSAGES.part_data_corrupt,
        })
      }
      if (!data || typeof data !== "object" || Array.isArray(data) || typeof (data as { type?: unknown }).type !== "string") {
        return yield* new PartReadError({
          ...input,
          kind: "part_data_corrupt",
          operation: "getPart",
          message: PART_READ_MESSAGES.part_data_corrupt,
        })
      }
      return {
        ...(data as Record<string, unknown>),
        id: row.id,
        sessionID: row.session_id,
        messageID: row.message_id,
      } as SessionV1.Part
    })

    const physicalRoot = (input: {
      projectID: ProjectV2.ID
      workspaceID?: WorkspaceV2.ID | null
      sessionDirectory: string
      projectWorktree: string
      workspaceDirectory?: string | null
    }) => {
      // A concrete workspace directory is the strongest physical identity.
      // When a workspace exists but has no persisted directory, fail narrower
      // by using the Session directory rather than conflating physical roots.
      if (input.workspaceID) return FSUtil.resolve(input.workspaceDirectory ?? input.sessionDirectory)
      // Chat sessions intentionally allocate independent physical directories
      // beneath the shared chat project; do not let one chat root replay
      // scratch CodeRuns from another merely because ProjectID is shared.
      if (input.projectID === ProjectV2.ID.make(CHAT_PROJECT_ID)) return FSUtil.resolve(input.sessionDirectory)
      return FSUtil.resolve(input.projectWorktree)
    }

    const scopeProjection = (sessionID: SessionID) =>
      readDb
        .select({
          projectID: SessionTable.project_id,
          workspaceID: SessionTable.workspace_id,
          sessionDirectory: SessionTable.directory,
          projectWorktree: ProjectTable.worktree,
          workspaceDirectory: WorkspaceTable.directory,
        })
        .from(SessionTable)
        .innerJoin(ProjectTable, eq(ProjectTable.id, SessionTable.project_id))
        .leftJoin(WorkspaceTable, eq(WorkspaceTable.id, SessionTable.workspace_id))
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)

    const physicalScope: Interface["physicalScope"] = Effect.fn("Session.physicalScope")(function* (sessionID) {
      const row = yield* scopeProjection(sessionID)
      if (!row) return yield* Effect.fail(new NotFoundError({ message: `Session not found: ${sessionID}` }))
      const root = physicalRoot(row)
      return {
        key: root,
        projectID: row.projectID,
        ...(row.workspaceID ? { workspaceID: row.workspaceID } : {}),
        directory: row.sessionDirectory,
        root,
      }
    })

    const getCodeToolPart: Interface["getCodeToolPart"] = Effect.fn("Session.getCodeToolPart")(function* (partID) {
      const row = yield* readDb
        .select({
          partID: PartTable.id,
          messageID: PartTable.message_id,
          sessionID: PartTable.session_id,
          data: PartTable.data,
          projectID: SessionTable.project_id,
          workspaceID: SessionTable.workspace_id,
          sessionDirectory: SessionTable.directory,
          projectWorktree: ProjectTable.worktree,
          workspaceDirectory: WorkspaceTable.directory,
        })
        .from(PartTable)
        .innerJoin(SessionTable, eq(SessionTable.id, PartTable.session_id))
        .innerJoin(ProjectTable, eq(ProjectTable.id, SessionTable.project_id))
        .leftJoin(WorkspaceTable, eq(WorkspaceTable.id, SessionTable.workspace_id))
        .where(eq(PartTable.id, partID))
        .get()
        .pipe(Effect.orDie)
      if (!row) return

      const data = yield* EventV2.resolveProjectionRef(readDb, row.sessionID, "part.data", row.data)
      const part = (yield* Schema.decodeUnknownEffect(SessionV1.ToolPart)({
        ...(data as Record<string, unknown>),
        id: row.partID,
        sessionID: row.sessionID,
        messageID: row.messageID,
      })) as SessionV1.ToolPart
      if (part.tool !== "code") return

      const root = physicalRoot(row)
      return {
        part,
        scope: {
          key: root,
          projectID: row.projectID,
          ...(row.workspaceID ? { workspaceID: row.workspaceID } : {}),
          directory: row.sessionDirectory,
          root,
        },
      }
    })

    const searchCodeRuns: Interface["searchCodeRuns"] = Effect.fn("Session.searchCodeRuns")(function* (input) {
      const scope = yield* physicalScope(input.sessionID)
      const limit = Math.max(1, Math.min(25, Math.floor(input.limit ?? 8)))
      const query = input.query?.trim() ?? ""
      const queryHash = createHash("sha256").update(query).digest("hex").slice(0, 16)

      const scopeClauses: SQL[] = [sql`s.project_id = ${scope.projectID}`]
      if (scope.projectID === ProjectV2.ID.make(CHAT_PROJECT_ID)) {
        scopeClauses.push(sql`s.directory = ${scope.directory}`)
      } else if (scope.workspaceID) {
        scopeClauses.push(sql`s.workspace_id = ${scope.workspaceID}`)
      } else {
        scopeClauses.push(sql`s.workspace_id IS NULL`)
        // Logical ProjectID can be shared by multiple physical clones. Replay
        // authority is keyed by physical root, so run discovery must use the
        // same boundary instead of leaking sibling-clone history.
        const storageRoot = process.platform === "win32" ? scope.root.replaceAll("\\", "/") : scope.root
        const prefix = storageRoot.endsWith("/") ? storageRoot : `${storageRoot}/`
        scopeClauses.push(sql`(s.directory = ${storageRoot} OR substr(s.directory, 1, ${prefix.length}) = ${prefix})`)
      }

      const watermark = yield* readDb
        .get<{ updated: number; count: number }>(
          sql`
          SELECT
            COALESCE(MAX(s.time_updated), 0) AS updated,
            COUNT(*) AS count
          FROM session s
          WHERE ${sql.join(scopeClauses, sql` AND `)}
        `,
        )
        .pipe(Effect.orDie)
      const generation = `runs:${createHash("sha256")
        .update(`${scope.key}\0${watermark?.updated ?? 0}\0${watermark?.count ?? 0}`)
        .digest("hex")
        .slice(0, 16)}`

      let offset = 0
      if (input.cursor) {
        try {
          const decoded = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as {
            generation?: unknown
            queryHash?: unknown
            offset?: unknown
          }
          if (
            decoded.generation !== generation ||
            decoded.queryHash !== queryHash ||
            !Number.isSafeInteger(decoded.offset) ||
            (decoded.offset as number) < 0
          ) {
            throw new Error("stale")
          }
          offset = decoded.offset as number
        } catch {
          return yield* Effect.fail(new Error("The code.search runs cursor is invalid or stale."))
        }
      }

      const match = SessionSearch.matchQuery(`tool code action run ${query}`)
      if (!match) {
        return {
          ok: true,
          generation,
          items: [],
          remaining: 0,
          next: null,
        }
      }

      type Row = {
        readonly part_id: string
        readonly session_title: string
        readonly time_created: number
        readonly search_text: string
        readonly total: number
        readonly score: number
      }

      const rows = yield* readDb
        .all<Row>(
          sql`
          WITH ranked AS (
            SELECT part_fts.rowid AS rowid, rank AS score
            FROM (
              SELECT p.rowid
              FROM session s
              JOIN part p ON p.session_id = s.id
              WHERE ${sql.join(scopeClauses, sql` AND `)}
                AND p.search_text LIKE 'tool:code action:run%'
            ) scoped
            CROSS JOIN part_fts
            WHERE part_fts.rowid = scoped.rowid
              AND part_fts MATCH ${match}
          )
          SELECT
            p.id AS part_id,
            s.title AS session_title,
            p.time_created,
            p.search_text,
            ranked.score,
            COUNT(*) OVER() AS total
          FROM ranked
          JOIN part p ON p.rowid = ranked.rowid
          JOIN session s ON s.id = p.session_id
          ORDER BY ranked.score, p.time_created DESC, p.id DESC
          LIMIT ${limit}
          OFFSET ${offset}
        `,
        )
        .pipe(Effect.mapError(() => new Error("Code run history search could not be executed.")))

      const total = rows[0]?.total ?? 0
      const nextOffset = offset + rows.length
      const terms = SessionSearch.matchTerms(query)
      const field = (text: string, label: string) => {
        const match = text.match(new RegExp(`(?:^| )${label}:([^ ]+)`))
        return match?.[1]
      }
      const items = rows.map((row) => {
        const description = searchSnippet(row.search_text, terms)
        return {
          kind: "run" as const,
          ref: `run:${row.part_id}`,
          description,
          sessionTitle: row.session_title,
          createdAt: row.time_created,
          ...(field(row.search_text, "source") ? { sourceHash: field(row.search_text, "source") } : {}),
          ...(field(row.search_text, "replay") ? { replayOf: field(row.search_text, "replay") } : {}),
          ...(field(row.search_text, "sourceRun") ? { sourceRunID: field(row.search_text, "sourceRun") } : {}),
        }
      })

      return {
        ok: true,
        generation,
        items,
        remaining: Math.max(0, total - nextOffset),
        next:
          nextOffset < total
            ? Buffer.from(JSON.stringify({ generation, queryHash, offset: nextOffset }), "utf8").toString("base64url")
            : null,
      }
    })

    const createForLocation = Effect.fn("Session.createForLocation")(function* (
      input: CreateInput | undefined,
      location: ResolvedLocation,
    ) {
      const directory =
        location.project.id === ProjectV2.ID.make(CHAT_PROJECT_ID) && !input?.parentID
          ? yield* Effect.promise(() => generateChatSessionDirectory(location.worktree))
          : FSUtil.resolve(location.directory)
      const allocatedChatDirectory =
        location.project.id === ProjectV2.ID.make(CHAT_PROJECT_ID) &&
        chatSessionDirectoryKey(directory, location.worktree) !== undefined &&
        directory !== location.directory
      let completed = false
      const created = createNext({
        ...input,
        projectID: location.project.id,
        project: location.project,
        worktree: location.worktree,
        directory,
        path: sessionPath(location.worktree, directory),
        workspaceID: input?.workspaceID ?? location.workspaceID,
      })
      if (!allocatedChatDirectory) return yield* created
      return yield* created.pipe(
        Effect.tap(() => Effect.sync(() => (completed = true))),
        Effect.ensuring(
          Effect.suspend(() =>
            completed ? Effect.void : cleanupChatDirectoryIfUnused({ directory, projectID: location.project.id }),
          ),
        ),
      )
    })

    const create = Effect.fn("Session.create")(function* (input?: {
      parentID?: SessionID
      title?: string
      agent?: string
      model?: Schema.Schema.Type<typeof Model>
      metadata?: typeof Metadata.Type
      permission?: PermissionV1.Ruleset
      workspaceID?: WorkspaceV2.ID
    }) {
      const ctx = yield* InstanceState.context
      const workspace = yield* InstanceState.workspaceID
      return yield* createForLocation(
        input
          ? {
              ...input,
              permission: input.permission ? [...input.permission] : undefined,
            }
          : undefined,
        {
          project: ctx.project,
          directory: ctx.directory,
          worktree: ctx.worktree,
          workspaceID: input?.workspaceID ?? workspace,
        },
      )
    })

    const createManagedRoot: Interface["createManagedRoot"] = Effect.fn("Session.createManagedRoot")(function* (input) {
      const ctx = yield* InstanceState.context
      const workspace = yield* InstanceState.workspaceID
      const desiredWorkspace = input.workspaceID ?? workspace

      const compatible = (session: Info) => {
        if (session.parentID !== undefined) return "existing Session is not a root"
        if (session.projectID !== ctx.project.id) return `project mismatch (${session.projectID} != ${ctx.project.id})`
        if (session.directory !== ctx.directory) return `directory mismatch (${session.directory} != ${ctx.directory})`
        if (session.agent !== input.agent) return `agent mismatch (${session.agent ?? "<none>"} != ${input.agent})`
        if (session.workspaceID !== desiredWorkspace) {
          return `workspace mismatch (${session.workspaceID ?? "<none>"} != ${desiredWorkspace ?? "<none>"})`
        }
        const model = session.model
        if (!model) return "existing Session has no model"
        if (model.providerID !== input.model.providerID || model.id !== input.model.id) {
          return `model mismatch (${model.providerID}/${model.id} != ${input.model.providerID}/${input.model.id})`
        }
        if (model.accountID !== input.model.accountID) {
          return `provider account mismatch (${model.accountID ?? "<none>"} != ${input.model.accountID ?? "<none>"})`
        }
        if (model.variant !== input.model.variant) {
          return `model variant mismatch (${model.variant ?? "<default>"} != ${input.model.variant ?? "<default>"})`
        }
        return undefined
      }

      const accept = (session: Info) => {
        const reason = compatible(session)
        return reason
          ? Effect.fail(new ManagedRootConflictError({ sessionID: input.id, reason }))
          : Effect.succeed(session)
      }

      const existing = yield* getFrom(readDb, input.id)
      if (existing) return yield* accept(fromRow(existing))

      return yield* createNext({
        id: input.id,
        projectID: ctx.project.id,
        project: ctx.project,
        worktree: ctx.worktree,
        directory: ctx.directory,
        path: sessionPath(ctx.worktree, ctx.directory),
        title: input.title,
        agent: input.agent,
        model: input.model,
        workspaceID: desiredWorkspace,
      }).pipe(
        Effect.catchDefect((defect) => {
          if (!(defect instanceof SessionProjector.SessionAlreadyProjected)) return Effect.die(defect)
          return getFrom(db, input.id).pipe(Effect.flatMap((row) => (row ? accept(fromRow(row)) : Effect.die(defect))))
        }),
      )
    })

    const fork = Effect.fn("Session.fork")(function* (input: {
      sessionID: SessionID
      messageID?: MessageID
      edge?: "before" | "after"
      kind?: "manual" | "regenerate" | "temporary" | "model-comparison"
      workspaceMode?: "shared-current" | "new-worktree"
    }) {
      const ctx = yield* InstanceState.context
      const original = yield* getForMutation(input.sessionID)
      const title = getForkedTitle(original.title)
      const kind = input.kind ?? "manual"
      const workspaceMode = input.workspaceMode ?? "shared-current"
      // Legacy API (no edge) is exclusive-before; new API defaults to after when edge is omitted but kind is explicit,
      // but for backward compat with existing tests/clients, default to "before" when edge is undefined.
      const edge = input.edge ?? "before"
      const session = yield* createNext({
        projectID: ctx.project.id,
        project: ctx.project,
        worktree: ctx.worktree,
        directory: ctx.directory,
        path: sessionPath(ctx.worktree, ctx.directory),
        workspaceID: original.workspaceID,
        title,
        metadata: SessionMetadataOwnership.forDerivedSession(original.metadata),
      })
      const msgs = yield* messages({ sessionID: input.sessionID })

      // ── Boundary resolution with completed-turn snapping ──────────
      let target: number
      if (!input.messageID) {
        // Fork from end — snap to last completed turn
        let lastCompleted = msgs.length
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]
          if (!m) continue
          if (m.info.role === "user" && !SessionTurnProvenance.hasStateSemanticsInfo(m.info)) {
            lastCompleted = i + 1
            break
          }
          if (m.info.role === "assistant") {
            const a = m.info as SessionV1.Assistant
            if (a.time.completed || a.error) {
              lastCompleted = i + 1
              break
            }
          }
        }
        target = lastCompleted
      } else {
        const idx = msgs.findIndex((msg) => msg.info.id === input.messageID)
        if (idx < 0) target = msgs.length
        else {
          const m = msgs[idx]!
          if (m.info.role === "assistant") {
            const a = m.info as SessionV1.Assistant
            if (!a.time.completed && !a.error) {
              // Streaming assistant — snap backward
              let lastCompleted = 0
              for (let i = idx - 1; i >= 0; i--) {
                const mm = msgs[i]!
                if (mm.info.role === "user" && !SessionTurnProvenance.hasStateSemanticsInfo(mm.info)) {
                  lastCompleted = i + 1
                  break
                }
                if (
                  mm.info.role === "assistant" &&
                  ((mm.info as SessionV1.Assistant).time.completed || (mm.info as SessionV1.Assistant).error)
                ) {
                  lastCompleted = i + 1
                  break
                }
              }
              target = lastCompleted
            } else {
              target = edge === "before" ? idx : idx + 1
            }
          } else {
            target = edge === "before" ? idx : idx + 1
          }
        }
      }

      // ── Effective-context inheritance ─────────────────────────────
      // Respect exclusions/edits: fork inherits effective context, not raw canonical.
      // We still need to fetch state for the source session and filter at materialization.
      let effectiveIDs: Set<string> | undefined
      let contextState = new Map<string, any>()
      try {
        const { SessionContextState } = yield* Effect.promise(() => import("./context/state"))
        const state = yield* (SessionContextState.getState as any)(input.sessionID).pipe(
          Effect.provideService(Database.Service, database),
          // Context-state inheritance is an optional enhancement. Some minimal
          // runtimes/tests intentionally do not provide its database service;
          // contain both typed failures and missing-service defects here rather
          // than allowing a fork to fail for an optional lookup.
          Effect.catchCause(() => Effect.succeed(new Map())),
        )
        contextState = state as Map<string, any>
        if (contextState.size > 0) {
          effectiveIDs = new Set()
          for (const msg of msgs.slice(0, target)) {
            const s = contextState.get(msg.info.id)
            if (!s?.excluded || s?.pinned) effectiveIDs.add(msg.info.id)
          }
        }
      } catch {}
      const prefix = msgs.slice(0, target)
      const includedIDs = new Set<string>()
      for (const msg of prefix) {
        // STATE is aggregate-local current meaning, not historical lineage.
        // Copying it would preserve a source-session publication identity and
        // let stale Goal state survive independently of authoritative focus.
        if (SessionTurnProvenance.isStateProjectionTurn(msg)) continue
        if (effectiveIDs && !effectiveIDs.has(msg.info.id)) continue
        if (msg.info.role === "assistant") {
          // A fork is a new aggregate. Never preserve a source-session parent
          // pointer when effective-context filtering removed the owning turn.
          if (!includedIDs.has(msg.info.parentID)) continue
        } else if (msg.info.role === "user") {
          const provenance = SessionTurnProvenance.resolve(msg)
          const causalRoot = provenance?.owner === "host" ? SessionTurnProvenance.causalRootMessageID(msg) : undefined
          // Host continuations carry capabilities/checkpoint identity from their
          // causal root. If that root is not in the fork, the continuation and
          // its descendants must not survive as a dangling synthetic turn.
          // Independent host worker roots (host.prompt) resolve to themselves.
          if (causalRoot && causalRoot !== msg.info.id && !includedIDs.has(causalRoot)) continue
        }
        includedIDs.add(msg.info.id)
      }

      const idMap = new Map<string, MessageID>()
      // Compaction markers refer forward to the assistant checkpoint selected
      // by promotion. Allocate the entire fork identity map before cloning
      // parts so both forward and backward pointers stay in the child session.
      for (const msg of prefix) {
        if (includedIDs.has(msg.info.id)) idMap.set(msg.info.id, MessageID.ascending())
      }

      for (const msg of prefix) {
        // Forks materialize a causally closed effective history, not isolated
        // rows whose parent/provenance pointers still target the source session.
        if (!includedIDs.has(msg.info.id)) continue

        const newID = idMap.get(msg.info.id)!

        const parentID = msg.info.role === "assistant" && msg.info.parentID ? idMap.get(msg.info.parentID) : undefined
        const provenance =
          msg.info.role === "user" && msg.info.provenance?.owner === "host" && msg.info.provenance.sourceMessageID
            ? {
                ...msg.info.provenance,
                sourceMessageID: idMap.get(msg.info.provenance.sourceMessageID)!,
              }
            : msg.info.role === "user"
              ? msg.info.provenance
              : undefined
        const cloned = yield* updateMessage({
          ...msg.info,
          sessionID: session.id,
          id: newID,
          ...(msg.info.role === "assistant" ? { parentID: parentID! } : {}),
          ...(msg.info.role === "user" && provenance ? { provenance } : {}),
        })

        const messageState = contextState.get(msg.info.id)
        for (const part of msg.parts) {
          // Apply overlay overrides from the state map already loaded above.
          // Do not re-query context state per part: fork materialization is a
          // linear clone over an already-resolved effective prefix.
          let partToWrite: SessionV1.Part = {
            ...part,
            id: PartID.ascending(),
            messageID: cloned.id,
            sessionID: session.id,
          }
          if (messageState?.overrideData && !messageState.excluded) {
            const od = messageState.overrideData as any
            if (od.text != null && partToWrite.type === "text") {
              if (!od.partID || od.partID === part.id) {
                ;(partToWrite as any).text = od.text
              }
            }
            // Collapsed tool output is already handled via compacted flag at compile time,
            // but also materialize as truncated here for fork hygiene.
          }
          if (partToWrite.type === "compaction") {
            if (partToWrite.tail_start_id) {
              const mapped = idMap.get(partToWrite.tail_start_id)
              if (!mapped) partToWrite.pending = true
              partToWrite.tail_start_id = mapped
            }
            if (partToWrite.checkpoint_message_id) {
              const mapped = idMap.get(partToWrite.checkpoint_message_id)
              if (!mapped) partToWrite.pending = true
              partToWrite.checkpoint_message_id = mapped
            }
          }
          // Preserve callID verbatim (provider-visible identity) — regenerate id only
          yield* updatePart(partToWrite)
        }
      }

      // ── Fork provenance (overlay table + durable event) ──────────
      try {
        const { SessionContextState } = yield* Effect.promise(() => import("./context/state"))
        yield* (SessionContextState.setForkOrigin as any)({
          sessionID: session.id,
          parentSessionID: input.sessionID,
          sourceMessageID: input.messageID,
          edge,
          kind,
          workspaceMode,
        }).pipe(
          Effect.provideService(Database.Service, database),
          Effect.provideService(EventV2Bridge.Service, events),
          Effect.catchCause(() => Effect.void),
        )
      } catch {}

      // Preserve group_id lineage if sessions belong to a group — child joins same group
      if ((original as any).groupID) {
        try {
          const { SessionTable } = yield* Effect.promise(() => import("@opencode-ai/core/session/sql"))
          void SessionTable
          // Direct update: set group_id on the forked session row to match original's group
          // This is best-effort; failure doesn't break the fork.
          yield* Effect.tryPromise(() =>
            (db as any)
              .update(SessionTable)
              .set({ group_id: (original as any).groupID })
              .where((eq as any)(SessionTable.id, session.id))
              .run(),
          ).pipe(Effect.catch(() => Effect.void))
        } catch {}
      }

      return session
    })

    const patch = (sessionID: SessionID, info: Patch) =>
      Effect.gen(function* () {
        const current = yield* getForMutation(sessionID)
        const metadata =
          info.metadata === undefined
            ? current.metadata
            : SessionMetadataOwnership.replaceCallerOwned(current.metadata, info.metadata)
        const next = {
          ...current,
          ...info,
          metadata,
          humanInterjection: isHumanInterjectionEligible({ ...current, ...info, metadata }),
          time: info.time ? { ...current.time, ...info.time } : current.time,
          share: info.share === null ? undefined : info.share ? { ...current.share, ...info.share } : current.share,
          summary: info.summary === null ? undefined : (info.summary ?? current.summary),
          revert: info.revert === null ? undefined : (info.revert ?? current.revert),
          permission: info.permission === null ? undefined : (info.permission ?? current.permission),
        } as Info
        yield* events.publish(SessionV1.Event.Updated, { sessionID, info: next })
      })

    const touch = Effect.fn("Session.touch")(function* (sessionID: SessionID) {
      yield* patch(sessionID, { time: { updated: Date.now() } }).pipe(Effect.orDie)
    })

    const setTitle = Effect.fn("Session.setTitle")(function* (input: { sessionID: SessionID; title: string }) {
      yield* patch(input.sessionID, { title: input.title }).pipe(Effect.orDie)
      // SessionV1.Updated alone cannot represent the user's decision to
      // reapply the same title. Emit the canonical Core rename signal so an
      // in-flight title generator never overwrites this explicit action.
      yield* events.publish(SessionEvent.Renamed, {
        sessionID: input.sessionID,
        timestamp: yield* DateTime.now,
        title: input.title,
      }).pipe(Effect.orDie)
    })

    // Pauses only notify through the legacy `session.updated` event (the V1
    // SSE path); the authoritative `paused_at` column write is core's
    // SessionV2.pause/resume. `pausedAt: undefined` clears the field.
    const setPaused = Effect.fn("Session.setPaused")(function* (input: { sessionID: SessionID; pausedAt?: number }) {
      yield* patch(input.sessionID, { pausedAt: input.pausedAt }).pipe(Effect.orDie)
    })

    // `time: null` clears the archive timestamp. The patch normalizes null to
    // undefined so the published Info stays schema-honest; the projector maps
    // the cleared field back to a NULL column write.
    const setArchived = Effect.fn("Session.setArchived")(function* (input: {
      sessionID: SessionID
      time?: number | null
    }) {
      yield* patch(input.sessionID, { time: { archived: input.time ?? undefined } }).pipe(Effect.orDie)
    })

    const setMetadata = Effect.fn("Session.setMetadata")(function* (input: typeof SetMetadataInput.Type) {
      yield* patch(input.sessionID, { metadata: input.metadata, time: { updated: Date.now() } }).pipe(Effect.orDie)
    })

    const setAgentModel = Effect.fn("Session.setAgentModel")(function* (input: {
      sessionID: SessionID
      agent: string
      model: NonNullable<Info["model"]>
      time: number
    }) {
      yield* patch(input.sessionID, {
        agent: input.agent,
        model: input.model,
        time: { updated: input.time },
      }).pipe(Effect.orDie)
    })

    const setDelegatedWorkerModel = Effect.fn("Session.setDelegatedWorkerModel")(function* (input: {
      sessionID: SessionID
      principalRef: string
      expectedModel: SessionMetadataOwnership.WorkerDelegationModel
      delegationModel: SessionMetadataOwnership.WorkerDelegationModel
      model: NonNullable<Info["model"]>
      time: number
    }) {
      return yield* delegatedWorkerSelectionMutex.withLock(input.sessionID)(
        Effect.gen(function* () {
          const current = yield* getForMutation(input.sessionID).pipe(Effect.orDie)
          const origin = SessionMetadataOwnership.workerDelegation(current.metadata)
          if (!origin || origin.principalRef !== input.principalRef) {
            return yield* new DelegatedWorkerSelectionConflictError({
              sessionID: input.sessionID,
              reason: "Delegated worker ownership changed before selection commit",
            })
          }
          if (!SessionMetadataOwnership.sameWorkerDelegationModel(origin.model, input.expectedModel)) {
            return yield* new DelegatedWorkerSelectionConflictError({
              sessionID: input.sessionID,
              reason: "Delegated worker model selection changed before selection commit",
            })
          }

          const metadata = SessionMetadataOwnership.rebindDelegatedWorkerModel(current.metadata, input.delegationModel)
          if (!metadata) {
            return yield* new DelegatedWorkerSelectionConflictError({
              sessionID: input.sessionID,
              reason: "Delegated worker protected origin is malformed",
            })
          }

          const next = {
            ...current,
            model: input.model,
            metadata,
            time: { ...current.time, updated: input.time },
          } as Info
          yield* events.publish(SessionV1.Event.Updated, {
            sessionID: input.sessionID,
            info: next,
          })
        }),
      )
    })

    const setPermission = Effect.fn("Session.setPermission")(function* (input: {
      sessionID: SessionID
      permission: PermissionV1.Ruleset
    }) {
      yield* patch(input.sessionID, { permission: [...input.permission], time: { updated: Date.now() } }).pipe(
        Effect.orDie,
      )
    })

    const setRevert = Effect.fn("Session.setRevert")(function* (input: {
      sessionID: SessionID
      revert: Info["revert"]
      summary: Info["summary"]
    }) {
      yield* patch(input.sessionID, {
        summary: input.summary,
        time: { updated: Date.now() },
        revert: input.revert,
      }).pipe(Effect.orDie)
    })

    const clearRevert = Effect.fn("Session.clearRevert")(function* (sessionID: SessionID) {
      yield* patch(sessionID, { time: { updated: Date.now() }, revert: null }).pipe(Effect.orDie)
    })

    const setSummary = Effect.fn("Session.setSummary")(function* (input: {
      sessionID: SessionID
      summary: Info["summary"]
    }) {
      yield* patch(input.sessionID, { time: { updated: Date.now() }, summary: input.summary }).pipe(Effect.orDie)
    })

    const setShare = Effect.fn("Session.setShare")(function* (input: { sessionID: SessionID; share: Info["share"] }) {
      yield* patch(input.sessionID, { share: input.share ?? null, time: { updated: Date.now() } }).pipe(Effect.orDie)
    })

    const setWorkspace = Effect.fn("Session.setWorkspace")(function* (input: {
      sessionID: SessionID
      workspaceID: Info["workspaceID"]
    }) {
      yield* patch(input.sessionID, { workspaceID: input.workspaceID, time: { updated: Date.now() } }).pipe(
        Effect.orDie,
      )
    })

    const diff = Effect.fn("Session.diff")(function* (sessionID: SessionID) {
      void sessionID
      return [] as Snapshot.FileDiff[]
    })

    const messageInfo: Interface["messageInfo"] = Effect.fn("Session.messageInfo")(function* (input) {
      return yield* MessageV2.getInfo(input).pipe(Effect.provideService(Database.Service, readDatabase))
    })

    const messages: Interface["messages"] = Effect.fn("Session.messages")(function* (input) {
      if (input.limit) {
        return (yield* MessageV2.historyPage({ sessionID: input.sessionID, limit: input.limit }).pipe(
          Effect.provideService(Database.Service, readDatabase),
        )).items
      }

      const size = 50
      const result = [] as SessionV1.WithParts[]
      let before: string | undefined
      while (true) {
        const page = yield* MessageV2.historyPage({ sessionID: input.sessionID, limit: size, before }).pipe(
          Effect.provideService(Database.Service, readDatabase),
        )
        if (page.items.length === 0) break
        for (let i = page.items.length - 1; i >= 0; i--) {
          const item = page.items[i]
          if (item) result.push(item)
        }
        if (!page.more || !page.cursor) break
        before = page.cursor
      }
      return result.reverse()
    })

    const removeMessage = Effect.fn("Session.removeMessage")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      yield* events.publish(SessionV1.Event.MessageRemoved, {
        sessionID: input.sessionID,
        messageID: input.messageID,
      })
      return input.messageID
    })

    const removePart = Effect.fn("Session.removePart")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
    }) {
      yield* events.publish(SessionV1.Event.PartRemoved, {
        sessionID: input.sessionID,
        messageID: input.messageID,
        partID: input.partID,
      })
      return input.partID
    })

    const updatePartDelta = Effect.fnUntraced(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
      field: string
      delta: string
      offset?: number
    }) {
      yield* events.publish(MessageV2.Event.PartDelta, input)
    })

    /** Finds the first message matching the predicate, searching newest-first. */
    const findMessage: Interface["findMessage"] = Effect.fn("Session.findMessage")(function* (sessionID, predicate) {
      const size = 50
      let before: string | undefined
      while (true) {
        const page = yield* MessageV2.historyPage({ sessionID, limit: size, before }).pipe(
          Effect.provideService(Database.Service, readDatabase),
        )
        if (page.items.length === 0) break
        for (let i = page.items.length - 1; i >= 0; i--) {
          const item = page.items[i]
          if (item && predicate(item)) return Option.some(item)
        }
        if (!page.more || !page.cursor) break
        before = page.cursor
      }
      return Option.none<SessionV1.WithParts>()
    })

    return Service.of({
      list,
      listGlobal,
      create,
      createForLocation,
      createManagedRoot,
      fork: fork as Interface["fork"],
      touch,
      get,
      getRoutingLocation,
      getMany,
      workerOriginsMany,
      parentIDsMany,
      ancestorParentIDsMany,
      setTitle,
      setPaused,
      setArchived,
      setMetadata,
      setAgentModel,
      setDelegatedWorkerModel,
      setPermission,
      setRevert,
      clearRevert,
      setSummary,
      setShare,
      setWorkspace,
      diff,
      messageInfo,
      messages,
      children,
      remove,
      updateMessage,
      removeMessage,
      removePart,
      updatePart,
      getPart,
      physicalScope,
      getCodeToolPart,
      searchCodeRuns,
      updatePartDelta,
      findMessage,
    })
  }),
)

const cancelBackgroundJobs = Effect.fn("Session.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface,
  sessionID: SessionID,
) {
  const jobs = yield* background.list()
  yield* Effect.forEach(
    jobs.filter((job) => {
      if (job.status !== "running") return false
      if ((job.type === "task" || job.type === "delegated-worker") && job.id === sessionID) return true
      if (BackgroundJob.executionSessionID(job.metadata) === sessionID) return true
      if (typeof job.metadata?.ownerSessionID === "string" && job.metadata.ownerSessionID === sessionID) return true
      return job.metadata?.parentSessionId === sessionID
    }),
    (job) => background.cancel(job.id),
    { concurrency: 8, discard: true },
  )
})

function listByProject(
  db: Database.Interface["db"],
  input: ListInput & {
    projectID: ProjectV2.ID
    experimentalWorkspaces: boolean
  },
) {
  const conditions = [eq(SessionTable.project_id, input.projectID)]

  if (input.workspaceID) {
    conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
  }
  if (input.path !== undefined) {
    if (input.path) {
      const conds = [
        eq(SessionTable.path, input.path),
        like(SessionTable.path, sql.param(`${input.path}/%`, SessionTable.path)),
      ]

      conditions.push(
        input.directory
          ? or(...conds, and(isNull(SessionTable.path), eq(SessionTable.directory, input.directory))!)!
          : or(...conds)!,
      )
    }
  } else if (input.scope !== "project") {
    if (input.directory) {
      conditions.push(eq(SessionTable.directory, input.directory))
    }
  }
  if (input.parentID) {
    conditions.push(eq(SessionTable.parent_id, input.parentID))
  }
  if (input.roots) {
    conditions.push(isNull(SessionTable.parent_id))
    // Grouped OXP workers are reachable through their delegation group rather
    // than duplicated as unrelated roots. Legacy/unlinked workers remain roots.
    conditions.push(
      sql`json_extract(${SessionTable.metadata}, '$.workerDelegation.producer') IS NOT 'oxp' OR ${SessionTable.group_id} IS NULL`,
    )
  }
  if (input.start) {
    conditions.push(gte(SessionTable.time_updated, input.start))
  }
  if (input.search) {
    conditions.push(like(SessionTable.title, `%${input.search}%`))
  }

  const limit = input.limit ?? 100

  return db
    .select()
    .from(SessionTable)
    .where(and(...conditions))
    .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
    .limit(limit)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map(fromRow)),
    )
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    BackgroundJob.node,
    RuntimeFlags.node,
    Database.node,
    EventV2Bridge.node,
    SessionContextProjector.node,
    SessionGroup.node,
    Plugin.node,
  ],
})

export * as Session from "./session"
