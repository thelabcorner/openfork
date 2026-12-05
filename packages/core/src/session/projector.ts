export * as SessionProjector from "./projector"

import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database"
import { EventV2, resolveProjectionRef } from "../event"
import { makeGlobalNode } from "../effect/app-node"
import { ModelV2 } from "../model"
import { ProviderV2 } from "../provider"
import { SessionEvent } from "./event"
import { SessionSchema } from "./schema"
import { SessionV1 } from "../v1/session"
import { SessionTurnProvenance as SharedTurnProvenance } from "@opencode-ai/schema/session-turn-provenance"
import { WorkspaceTable } from "../control-plane/workspace.sql"
import { SessionMessage } from "./message"
import { SessionMessageProjection } from "./message-projection"
import { SessionMessageUpdater } from "./message-updater"
import { SessionInput } from "./input"
import { WorkspaceV2 } from "../workspace"
import {
  MessageTable,
  SessionV1GenerationStepTable,
  PartTable,
  SessionInputTable,
  SessionMessageLifecycleTable,
  SessionMessageTable,
  SessionMessageToolOverlayTable,
  SessionTable,
  type SessionMessageSettlement,
} from "./sql"
import { SessionSearch } from "./search"
import { SessionToolRecall } from "./tool-recall"
import { SessionLegacyToolIndex } from "./legacy-tool-index"
import { contextPartFacts } from "./context-part-facts"
import { SessionExecutionBoundaryTable } from "./execution-boundary.sql"
import { SessionExecutionOwnerTable, SessionExecutionGenerationProtocolTable } from "./execution-owner.sql"
import { SessionMessageUsageTable } from "./usage-ledger.sql"
import { searchText, partSearchText } from "./search-text"
import type { DeepMutable } from "../schema"
import { EventValueTable } from "../event/sql"
import { EventTrace } from "../event-trace"

type DatabaseService = Database.Interface["db"]

const encodeMessage = Schema.encodeSync(SessionMessage.Message)

export class SessionAlreadyProjected extends Error {}
export class SessionV1CompactionCheckpointProjectionConflict extends Error {
  readonly _tag = "SessionProjector.V1CompactionCheckpointConflict"
}
export class SessionPartProjectionConflict extends Error {
  readonly _tag = "SessionProjector.PartConflict"
}

type Usage = {
  cost: number
  tokens: {
    input: number
    output: number
    reasoning: number
    cache: { read: number; write: number }
  }
}

function usage(part: (typeof SessionV1.Event.PartUpdated.Type)["data"]["part"] | unknown): Usage | undefined {
  if (typeof part !== "object" || part === null) return undefined
  const value = part as Record<string, unknown>
  if (value.type !== "step-finish") return undefined
  if (!("cost" in value) || !("tokens" in value)) return undefined
  return { cost: value.cost as Usage["cost"], tokens: value.tokens as Usage["tokens"] }
}

function sessionRow(info: SessionV1.SessionInfo): typeof SessionTable.$inferInsert {
  return {
    id: info.id,
    project_id: info.projectID,
    workspace_id: info.workspaceID ?? null,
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
    summary_diffs: info.summary?.diffs ? [...info.summary.diffs] : undefined,
    metadata: info.metadata,
    cost: info.cost ?? 0,
    tokens_input: (info.tokens ?? { input: 0 }).input,
    tokens_output: (info.tokens ?? { output: 0 }).output,
    tokens_reasoning: (info.tokens ?? { reasoning: 0 }).reasoning,
    tokens_cache_read: (info.tokens ?? { cache: { read: 0 } }).cache.read,
    tokens_cache_write: (info.tokens ?? { cache: { write: 0 } }).cache.write,
    revert: info.revert ? { ...info.revert, messageID: SessionMessage.ID.make(info.revert.messageID) } : null,
    permission: info.permission ? [...info.permission] : undefined,
    time_created: info.time.created,
    time_updated: info.time.updated,
    time_compacting: info.time.compacting,
    // Null (not undefined) so unarchive actually clears the column — drizzle
    // skips undefined fields in `.set()`. Mirrors paused_at below.
    time_archived: info.time.archived ?? null,
    paused_at: info.pausedAt ?? null,
  }
}

function messageData(
  info: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["info"],
): typeof MessageTable.$inferInsert.data {
  const { id: _, sessionID: __, ...rest } = info
  return rest as DeepMutable<typeof rest>
}

function partData(part: (typeof SessionV1.Event.PartUpdated.Type)["data"]["part"]): typeof PartTable.$inferInsert.data {
  const { id: _, messageID: __, sessionID: ___, ...rest } = part
  return rest as DeepMutable<typeof rest>
}

// Producer-owned Context scalars, computed while event parts are in memory.
const messageContextFlags = (info: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["info"]) => ({
  context_summary: info.role === "assistant" && info.summary === true,
  context_opaque: false,
  // A producer-certified lifecycle hint, written in the same projection
  // transaction as the canonical V1 message. NULL remains legacy/unknown.
  recovery_state: info.role === "user" ? "user" as const
    : info.time.completed === undefined ? "assistant_open" as const : "assistant_closed" as const,
})
const partContextFlags = (part: (typeof SessionV1.Event.PartUpdated.Type)["data"]["part"]) => ({
  context_compaction: part.type === "compaction",
  context_opaque: false,
})

function applyUsage(
  db: DatabaseService,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
  value: Usage,
  sign = 1,
  options: { readonly cost?: boolean } = {},
) {
  return db
    .update(SessionTable)
    .set({
      ...(options.cost === false
        ? {}
        : { cost: sign > 0 ? sql`${SessionTable.cost} + ${value.cost * sign}` : sql`max(0, ${SessionTable.cost} - ${value.cost})` }),
      tokens_input: sign > 0 ? sql`${SessionTable.tokens_input} + ${value.tokens.input}` : sql`max(0, ${SessionTable.tokens_input} - ${value.tokens.input})`,
      tokens_output: sign > 0 ? sql`${SessionTable.tokens_output} + ${value.tokens.output}` : sql`max(0, ${SessionTable.tokens_output} - ${value.tokens.output})`,
      tokens_reasoning: sign > 0 ? sql`${SessionTable.tokens_reasoning} + ${value.tokens.reasoning}` : sql`max(0, ${SessionTable.tokens_reasoning} - ${value.tokens.reasoning})`,
      tokens_cache_read: sign > 0 ? sql`${SessionTable.tokens_cache_read} + ${value.tokens.cache.read}` : sql`max(0, ${SessionTable.tokens_cache_read} - ${value.tokens.cache.read})`,
      tokens_cache_write: sign > 0 ? sql`${SessionTable.tokens_cache_write} + ${value.tokens.cache.write}` : sql`max(0, ${SessionTable.tokens_cache_write} - ${value.tokens.cache.write})`,
      time_updated: sql`${SessionTable.time_updated}`,
    })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
}

/** Subtract an already-accounted assistant cost without ever going negative. */
function applyCost(
  db: DatabaseService,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
  amount: number,
) {
  if (!(amount > 0)) return Effect.void
  return db
    .update(SessionTable)
    .set({
      cost: sql`max(0, ${SessionTable.cost} - ${amount})`,
      time_updated: sql`${SessionTable.time_updated}`,
    })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
}

const emptyTokens = (): Usage["tokens"] => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
})

const costOf = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0

const tokensOf = (value: unknown): Usage["tokens"] => {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  const cache =
    typeof record.cache === "object" && record.cache !== null ? (record.cache as Record<string, unknown>) : {}
  const count = (candidate: unknown) =>
    typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 ? candidate : 0
  return {
    input: count(record.input),
    output: count(record.output),
    reasoning: count(record.reasoning),
    cache: { read: count(cache.read), write: count(cache.write) },
  }
}

const addTokens = (left: Usage["tokens"], right: Usage["tokens"]): Usage["tokens"] => ({
  input: left.input + right.input,
  output: left.output + right.output,
  reasoning: left.reasoning + right.reasoning,
  cache: { read: left.cache.read + right.cache.read, write: left.cache.write + right.cache.write },
})

const subtractTokens = (left: Usage["tokens"], right: Usage["tokens"]): Usage["tokens"] => ({
  input: Math.max(0, left.input - right.input),
  output: Math.max(0, left.output - right.output),
  reasoning: Math.max(0, left.reasoning - right.reasoning),
  cache: {
    read: Math.max(0, left.cache.read - right.cache.read),
    write: Math.max(0, left.cache.write - right.cache.write),
  },
})

const deltaTokens = (next: Usage["tokens"], previous: Usage["tokens"]): Usage["tokens"] => ({
  input: next.input - previous.input,
  output: next.output - previous.output,
  reasoning: next.reasoning - previous.reasoning,
  cache: { read: next.cache.read - previous.cache.read, write: next.cache.write - previous.cache.write },
})

const sameTokens = (left: Usage["tokens"], right: Usage["tokens"]) =>
  left.input === right.input &&
  left.output === right.output &&
  left.reasoning === right.reasoning &&
  left.cache.read === right.cache.read &&
  left.cache.write === right.cache.write

function applyCostDelta(
  db: DatabaseService,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
  delta: number,
) {
  if (!Number.isFinite(delta) || delta === 0) return Effect.void
  return db
    .update(SessionTable)
    .set({
      cost: delta > 0 ? sql`${SessionTable.cost} + ${delta}` : sql`max(0, ${SessionTable.cost} - ${-delta})`,
      time_updated: sql`${SessionTable.time_updated}`,
    })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
}

function applyTokensDelta(
  db: DatabaseService,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
  delta: Usage["tokens"],
) {
  const adjust = (column: typeof SessionTable.tokens_input, amount: number) =>
    amount > 0 ? sql`${column} + ${amount}` : sql`max(0, ${column} - ${-amount})`
  if (
    delta.input === 0 &&
    delta.output === 0 &&
    delta.reasoning === 0 &&
    delta.cache.read === 0 &&
    delta.cache.write === 0
  ) {
    return Effect.void
  }
  return db
    .update(SessionTable)
    .set({
      tokens_input: adjust(SessionTable.tokens_input, delta.input),
      tokens_output: adjust(SessionTable.tokens_output, delta.output),
      tokens_reasoning: adjust(SessionTable.tokens_reasoning, delta.reasoning),
      tokens_cache_read: adjust(SessionTable.tokens_cache_read, delta.cache.read),
      tokens_cache_write: adjust(SessionTable.tokens_cache_write, delta.cache.write),
      time_updated: sql`${SessionTable.time_updated}`,
    })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
}

type UsageLedger = {
  readonly cost: number
  readonly tokens: Usage["tokens"]
  readonly parts: number
}

const ledgerValue = (row: typeof SessionMessageUsageTable.$inferSelect): UsageLedger => ({
  cost: row.cost,
  tokens: {
    input: row.tokens_input,
    output: row.tokens_output,
    reasoning: row.tokens_reasoning,
    cache: { read: row.tokens_cache_read, write: row.tokens_cache_write },
  },
  parts: row.parts,
})

const ledgerTokens = (tokens: Usage["tokens"]) => ({
  tokens_input: tokens.input,
  tokens_output: tokens.output,
  tokens_reasoning: tokens.reasoning,
  tokens_cache_read: tokens.cache.read,
  tokens_cache_write: tokens.cache.write,
})

function readLedger(
  db: DatabaseService,
  messageID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["info"]["id"],
) {
  return db
    .select()
    .from(SessionMessageUsageTable)
    .where(eq(SessionMessageUsageTable.message_id, messageID))
    .get()
    .pipe(Effect.orDie)
}

function writeLedger(
  db: DatabaseService,
  input: {
    readonly messageID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["info"]["id"]
    readonly sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"]
    readonly ledger: UsageLedger
  },
) {
  return db
    .insert(SessionMessageUsageTable)
    .values({
      message_id: input.messageID,
      session_id: input.sessionID,
      cost: input.ledger.cost,
      ...ledgerTokens(input.ledger.tokens),
      parts: input.ledger.parts,
    })
    .onConflictDoUpdate({
      target: SessionMessageUsageTable.message_id,
      set: {
        cost: input.ledger.cost,
        ...ledgerTokens(input.ledger.tokens),
        parts: input.ledger.parts,
      },
    })
    .run()
    .pipe(Effect.orDie)
}

/**
 * Existing step-finish contribution for one message, used only when the ledger
 * row is absent (pre-ledger history or a replay). Bounded by that message's
 * Parts; all known non-step kinds are skipped without decoding their payload.
 */
const partUsageTotals = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
  messageID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["info"]["id"],
) {
  const rows = yield* db
    .select({ data: PartTable.data, kind: PartTable.context_kind })
    .from(PartTable)
    .where(and(eq(PartTable.message_id, messageID), eq(PartTable.session_id, sessionID)))
    .all()
    .pipe(Effect.orDie)
  let cost = 0
  let parts = 0
  let tokens = emptyTokens()
  for (const row of rows) {
    if (row.kind !== null && row.kind !== "step-finish") continue
    const data = yield* resolveProjectionRef(db, sessionID, "part.data", row.data).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    const value = usage(data)
    if (!value) continue
    cost += value.cost
    tokens = addTokens(tokens, value.tokens)
    parts++
  }
  return { cost, tokens, parts } satisfies UsageLedger
})

const adjustSigned = (value: number, delta: number) => Math.max(0, value + delta)

/**
 * Move one message's applied contribution by a Part delta. The session
 * aggregate is updated by the caller in the same transaction; this keeps the
 * per-message ledger exactly equal to the contribution that aggregate carries.
 * If the row is absent (pre-ledger history/replay) it is initialized from the
 * message's current step-finish Parts before the event applies.
 */
const recordPartLedger = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
  messageID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["info"]["id"],
  previous: Usage | undefined,
  next: Usage | undefined,
  options: { readonly cost?: boolean } = {},
) {  const costDelta = options.cost === false ? 0 : (next?.cost ?? 0) - (previous?.cost ?? 0)
  const tokenDelta = deltaTokens(next?.tokens ?? emptyTokens(), previous?.tokens ?? emptyTokens())
  const partsDelta = (next ? 1 : 0) - (previous ? 1 : 0)
  if (
    costDelta === 0 &&
    tokenDelta.input === 0 &&
    tokenDelta.output === 0 &&
    tokenDelta.reasoning === 0 &&
    tokenDelta.cache.read === 0 &&
    tokenDelta.cache.write === 0 &&
    partsDelta === 0
  ) {
    return
  }
  const existing = yield* readLedger(db, messageID)
  const baseline = existing
    ? ledgerValue(existing)
    : yield* partUsageTotals(db, sessionID, messageID)
  const activeParts = Math.max(0, baseline.parts)
  const hadParts = baseline.parts !== 0
  const nextActiveParts = Math.max(0, activeParts + partsDelta)
  yield* writeLedger(db, {
    messageID,
    sessionID,
    ledger: {
      cost: Math.max(0, baseline.cost + costDelta),
      tokens: {
        input: adjustSigned(baseline.tokens.input, tokenDelta.input),
        output: adjustSigned(baseline.tokens.output, tokenDelta.output),
        reasoning: adjustSigned(baseline.tokens.reasoning, tokenDelta.reasoning),
        cache: {
          read: adjustSigned(baseline.tokens.cache.read, tokenDelta.cache.read),
          write: adjustSigned(baseline.tokens.cache.write, tokenDelta.cache.write),
        },
      },
      // Positive = active step Parts; -1 = had Parts, all removed;
      // 0 = never had a step-finish Part (message-level legacy usage).
      parts: nextActiveParts > 0 ? nextActiveParts : hadParts ? -1 : 0,
    },
  })
})

/**
 * Absolute per-session reconciliation for genuinely uncertified pre-ledger
 * removal. The per-message oracle is: ledger row, else current step-finish
 * Parts, else message-level values. It is only used when a removed message had
 * neither a ledger nor any step Parts, where subtract-only accounting cannot
 * distinguish "never applied" from "already applied". Bounded to one Session.
 */
const reconcileSessionUsage = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
) {
  const messages = yield* db
    .select({ id: MessageTable.id, data: MessageTable.data })
    .from(MessageTable)
    .where(eq(MessageTable.session_id, sessionID))
    .all()
    .pipe(Effect.orDie)
  const ledgers = yield* db
    .select()
    .from(SessionMessageUsageTable)
    .where(eq(SessionMessageUsageTable.session_id, sessionID))
    .all()
    .pipe(Effect.orDie)
  const ledgerByMessage = new Map(ledgers.map((row) => [row.message_id, row] as const))
  const partRows = yield* db
    .select({ message_id: PartTable.message_id, data: PartTable.data, kind: PartTable.context_kind })
    .from(PartTable)
    .where(
      and(
        eq(PartTable.session_id, sessionID),
        or(isNull(PartTable.context_kind), eq(PartTable.context_kind, "step-finish")),
      ),
    )
    .all()
    .pipe(Effect.orDie)
  const partsByMessage = new Map<string, UsageLedger>()
  for (const row of partRows) {
    const data = yield* resolveProjectionRef(db, sessionID, "part.data", row.data).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    const value = usage(data)
    if (!value) continue
    const current = partsByMessage.get(row.message_id) ?? { cost: 0, tokens: emptyTokens(), parts: 0 }
    partsByMessage.set(row.message_id, {
      cost: current.cost + value.cost,
      tokens: addTokens(current.tokens, value.tokens),
      parts: current.parts + 1,
    })
  }
  let cost = 0
  let tokens = emptyTokens()
  for (const message of messages) {
    const value = message.data
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue
    if ((value as Record<string, unknown>).role !== "assistant") continue
    const ledger = ledgerByMessage.get(message.id)
    if (ledger) {
      const entry = ledgerValue(ledger)
      cost += entry.cost
      tokens = addTokens(tokens, entry.tokens)
      continue
    }
    const parts = partsByMessage.get(message.id)
    if (parts && parts.parts > 0) {
      cost += parts.cost
      tokens = addTokens(tokens, parts.tokens)
      continue
    }
    cost += costOf((value as Record<string, unknown>).cost)
    tokens = addTokens(tokens, tokensOf((value as Record<string, unknown>).tokens))
  }
  yield* db
    .update(SessionTable)
    .set({
      cost: Math.max(0, cost),
      tokens_input: Math.max(0, tokens.input),
      tokens_output: Math.max(0, tokens.output),
      tokens_reasoning: Math.max(0, tokens.reasoning),
      tokens_cache_read: Math.max(0, tokens.cache.read),
      tokens_cache_write: Math.max(0, tokens.cache.write),
      time_updated: sql`${SessionTable.time_updated}`,
    })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
})

const legacyProvenance = (provenance: SessionMessage.Provenance): SessionV1.UserTurnProvenance =>
  provenance.owner === "user"
    ? { owner: "user", source: provenance.source }
    : {
        owner: "host",
        source: provenance.source,
        ...(provenance.sourceMessageID
          ? { sourceMessageID: SessionV1.MessageID.ascending(provenance.sourceMessageID) }
          : {}),
        ...(provenance.ref ? { ref: provenance.ref } : {}),
      }

const writeLegacyUserProjection = Effect.fnUntraced(function* (
  db: DatabaseService,
  input: {
    readonly info: SessionV1.User
    readonly parts: readonly SessionV1.Part[]
    readonly label: string
  },
) {
  const data = messageData(input.info)
  const existingMessage = yield* db
    .select()
    .from(MessageTable)
    .where(eq(MessageTable.id, input.info.id))
    .get()
    .pipe(Effect.orDie)
  if (existingMessage) {
    if (
      existingMessage.session_id !== input.info.sessionID ||
      JSON.stringify(existingMessage.data) !== JSON.stringify(data)
    )
      return yield* Effect.die(`${input.label} V1 projection collision for ${input.info.id}`)
  } else {
    yield* db
      .insert(MessageTable)
      .values({
        id: input.info.id,
        session_id: input.info.sessionID,
        time_created: input.info.time.created,
        data,
        ...messageContextFlags(input.info),
      })
      .run()
      .pipe(Effect.orDie)
  }

  for (const part of input.parts) {
    const data = partData(part)
    const search = partSearchText(part)
    const existing = yield* db.select().from(PartTable).where(eq(PartTable.id, part.id)).get().pipe(Effect.orDie)
    if (existing) {
      if (
        existing.message_id !== part.messageID ||
        existing.session_id !== part.sessionID ||
        JSON.stringify(existing.data) !== JSON.stringify(data)
      )
        return yield* Effect.die(`${input.label} V1 part projection collision for ${part.id}`)
      continue
    }
    yield* db
      .insert(PartTable)
      .values({
        id: part.id,
        message_id: part.messageID,
        session_id: part.sessionID,
        time_created: input.info.time.created,
        data,
        ...partContextFlags(part),
        ...contextPartFacts(part),
        tool_identity_version: SessionLegacyToolIndex.VERSION,
        search_text: search,
      })
      .run()
      .pipe(Effect.orDie)
    if (part.type === "tool") yield* SessionLegacyToolIndex.project(db, part).pipe(Effect.orDie)
  }
})

const projectLegacyPrompted = Effect.fnUntraced(function* (
  db: DatabaseService,
  event: typeof SessionEvent.Prompted.Type,
) {
  // V1 prompt admission materializes the mature legacy transcript before it is
  // promoted from SessionInput. When that durable input is later drained, the
  // Prompted event owns the current semantic projection but must not attempt to
  // recreate the already-authoritative V1 row (whose richer fields may include
  // tools/system/format selections absent from the current Prompt contract).
  const existingLegacy = yield* db
    .select({ id: MessageTable.id })
    .from(MessageTable)
    .where(
      and(
        eq(MessageTable.id, SessionV1.MessageID.ascending(event.data.messageID)),
        eq(MessageTable.session_id, event.data.sessionID),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (existingLegacy) {
    // A repeated projection of a turn-owned selection must agree with the
    // existing V1 user row. Never silently use a different legacy shell.
    if (event.data.execution) {
      const row = yield* db.select({ data: MessageTable.data }).from(MessageTable)
        .where(and(eq(MessageTable.id, existingLegacy.id), eq(MessageTable.session_id, event.data.sessionID))).get().pipe(Effect.orDie)
      const prior = row?.data as SessionV1.Info | undefined
      if (prior?.role !== "user" || !SessionInput.sameUserExecution(event.data.execution,
        SessionInput.userExecutionFromV1(prior.agent, prior.model)))
        return yield* Effect.die(new SessionInput.LifecycleConflict({ id: event.data.messageID }))
    }
    return
  }

  const session = yield* db
    .select({ agent: SessionTable.agent, model: SessionTable.model })
    .from(SessionTable)
    .where(eq(SessionTable.id, event.data.sessionID))
    .get()
    .pipe(Effect.orDie)
  const agent = event.data.execution?.agent ?? session?.agent
  const model = event.data.execution?.model ?? session?.model
  if (!agent || !model) return
  // Historical current events can predate mandatory provenance. The V1
  // execution adapter must not invent user/host authority for them from shape.
  // New SessionInput admissions always stamp provenance before promotion.
  if (!event.data.provenance) return

  const id = SessionV1.MessageID.ascending(event.data.messageID)
  const info: SessionV1.User = {
    id,
    sessionID: event.data.sessionID,
    role: "user",
    provenance: legacyProvenance(event.data.provenance),
    time: { created: DateTime.toEpochMillis(event.data.timestamp) },
    agent,
    model: {
      providerID: ProviderV2.ID.make(model.providerID),
      modelID: ModelV2.ID.make(model.id),
      ...(model.variant ? { variant: model.variant } : {}),
      ...(event.data.execution && model.accountID ? { accountID: model.accountID } : {}),
      ...(event.data.execution && model.routeIntent ? { routeIntent: model.routeIntent } : {}),
    },
  }
  const parts: SessionV1.Part[] = [
    ...(event.data.prompt.text.length > 0
      ? ([
          {
            id: SessionV1.PartID.ascending(`prt_prompt_${String(id).slice(4)}_text`),
            messageID: id,
            sessionID: event.data.sessionID,
            type: "text",
            text: event.data.prompt.text,
          } satisfies SessionV1.TextPart,
        ] as const)
      : []),
    ...(event.data.prompt.files ?? []).map(
      (file, index): SessionV1.FilePart => ({
        id: SessionV1.PartID.ascending(`prt_prompt_${String(id).slice(4)}_file_${index}`),
        messageID: id,
        sessionID: event.data.sessionID,
        type: "file",
        mime: file.mime,
        ...(file.name ? { filename: file.name } : {}),
        url: file.uri,
      }),
    ),
    ...(event.data.prompt.agents ?? []).map(
      (agent, index): SessionV1.AgentPart => ({
        id: SessionV1.PartID.ascending(`prt_prompt_${String(id).slice(4)}_agent_${index}`),
        messageID: id,
        sessionID: event.data.sessionID,
        type: "agent",
        name: agent.name,
        ...(agent.source
          ? { source: { value: agent.source.text, start: agent.source.start, end: agent.source.end } }
          : {}),
      }),
    ),
  ]
  yield* writeLegacyUserProjection(db, { info, parts, label: "Prompted" })
})

/**
 * Compatibility lowering for the mature V1 execution runtime.
 *
 * The durable fact remains one current `SyntheticPromoted` event and one
 * current semantic `SessionMessage.Synthetic`. V1 still consumes its legacy
 * message/part projection, so SessionProjector lowers the same event into a
 * provider-user-shaped V1 turn here. Swarm and other producers never dual-write
 * transcript history themselves.
 */
const projectLegacySynthetic = Effect.fnUntraced(function* (
  db: DatabaseService,
  event: typeof SessionEvent.SyntheticPromoted.Type,
) {
  const session = yield* db
    .select({ agent: SessionTable.agent, model: SessionTable.model })
    .from(SessionTable)
    .where(eq(SessionTable.id, event.data.sessionID))
    .get()
    .pipe(Effect.orDie)

  // SyntheticExecution is the turn-owned execution identity for trusted
  // producers. Older producers predate that field and continue to inherit the
  // Session's current agent/model as a compatibility fallback.
  const execution =
    event.data.execution ??
    (session?.agent && session.model
      ? {
          agent: session.agent,
          model: {
            id: ModelV2.ID.make(session.model.id),
            providerID: ProviderV2.ID.make(session.model.providerID),
            ...(session.model.accountID ? { accountID: session.model.accountID } : {}),
            ...(session.model.variant && session.model.variant !== "default"
              ? { variant: session.model.variant as never }
              : {}),
          },
        }
      : undefined)
  // Current-only Sessions with neither explicit Synthetic execution identity
  // nor a V1-compatible Session selection need no legacy projection.
  if (!execution) return

  const item = SessionInput.SyntheticItem.make({
    type: "synthetic",
    content: event.data.content,
    origin: event.data.origin,
    ...(event.data.delegated === undefined ? {} : { delegated: event.data.delegated }),
    ...(event.data.execution === undefined ? {} : { execution: event.data.execution }),
  })
  const currentProvenance = SessionInput.provenanceForSynthetic(event.data.sessionID, item)
  if (currentProvenance.owner !== "host")
    return yield* Effect.die(`Synthetic projection unexpectedly resolved non-host provenance for ${event.data.messageID}`)
  const provenance = legacyProvenance(currentProvenance)
  const legacyMessageID = SessionV1.MessageID.ascending(event.data.messageID)
  const info: SessionV1.User = {
    id: legacyMessageID,
    sessionID: event.data.sessionID,
    role: "user",
    provenance,
    time: { created: DateTime.toEpochMillis(event.data.timestamp) },
    agent: execution.agent,
    model: {
      providerID: execution.model.providerID,
      modelID: execution.model.id,
      ...(execution.model.accountID ? { accountID: execution.model.accountID } : {}),
      ...(execution.model.variant ? { variant: execution.model.variant } : {}),
    },
  }
  const parts: SessionV1.Part[] = [
    {
      id: SessionV1.PartID.ascending(`prt_synthetic_${String(info.id).slice(4)}_text`),
      messageID: info.id,
      sessionID: info.sessionID,
      type: "text",
      text: event.data.content.text,
      synthetic: true,
    },
    ...(event.data.content.files ?? []).map(
      (file, index): SessionV1.FilePart => ({
        id: SessionV1.PartID.ascending(`prt_synthetic_${String(info.id).slice(4)}_file_${index}`),
        messageID: info.id,
        sessionID: info.sessionID,
        type: "file",
        mime: file.mime,
        ...(file.name ? { filename: file.name } : {}),
        url: file.uri,
      }),
    ),
  ]
  yield* writeLegacyUserProjection(db, { info, parts, label: "Synthetic" })
})

function run(db: DatabaseService, event: SessionEvent.Event) {
  return Effect.gen(function* () {
    // `search_text` is backed by an external-content FTS5 table. Most assistant
    // lifecycle events only mutate timing, snapshots, tool result/progress
    // state, or provider metadata; recomputing searchable text for those events
    // is wasted CPU and, more importantly, naming `search_text` in the UPDATE
    // wakes the FTS update trigger. Keep the searchable projection coupled only
    // to events that can actually change searchText(message).
    const refreshSearchText =
      event.type === SessionEvent.Shell.Ended.type ||
      event.type === SessionEvent.Text.Ended.type ||
      event.type === SessionEvent.Tool.Input.Ended.type ||
      event.type === SessionEvent.Reasoning.Ended.type
    const projectionRefs = new Map<SessionMessage.ID, string>()
    const projectionRefID = (value: unknown) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
      const record = value as Record<string, unknown>
      if (Object.keys(record).length !== 1) return undefined
      return typeof record.$cdbRef === "string" ? record.$cdbRef : undefined
    }
    const decodeRow = (row: typeof SessionMessageTable.$inferSelect) =>
      SessionMessageProjection.decodeMutableRow(db, row).pipe(
        Effect.map((message) => ({ message, ref: projectionRefID(row.data) })),
        Effect.orDie,
      )
    const releaseProjectionRef = (messageID: SessionMessage.ID) => {
      const valueID = projectionRefs.get(messageID)
      if (!valueID) return Effect.void
      projectionRefs.delete(messageID)
      return db
        .update(EventValueTable)
        .set({
          refs: sql`CASE WHEN ${EventValueTable.refs} > 0 THEN ${EventValueTable.refs} - 1 ELSE 0 END`,
        })
        .where(and(eq(EventValueTable.aggregate_id, event.data.sessionID), eq(EventValueTable.value_id, valueID)))
        .run()
        .pipe(Effect.orDie)
    }
    const updateMessage = (message: SessionMessage.Message) => {
      if (event.durable === undefined) return Effect.die("Durable Session event is missing aggregate sequence")
      const encoded = encodeMessage(message)
      const { id, type, ...data } = encoded
      const messageID = SessionMessage.ID.make(id)
      return Effect.gen(function* () {
        yield* db
          .update(SessionMessageTable)
          .set({
            type,
            time_created: DateTime.toEpochMillis(message.time.created),
            data,
            ...(refreshSearchText ? { search_text: searchText(message) } : {}),
          })
          .where(and(eq(SessionMessageTable.id, messageID), eq(SessionMessageTable.session_id, event.data.sessionID)))
          .run()
          .pipe(Effect.orDie)
        // OPCL rebuilds can replace projection JSON with an event_value
        // reference. A subsequent mutation materializes the canonical value
        // back inline, so release exactly that projection root in the same
        // durable transaction. GC can reclaim it later if no other direct or
        // transitive reference remains.
        yield* releaseProjectionRef(messageID)
      })
    }
    const appendMessage = (message: SessionMessage.Message) => insertMessage(db, event, message)

    // Step lifecycle mutations are tiny but can target assistants whose
    // canonical JSON is many MiB. Keep them in a physically separate 1:1 table:
    // SQLite rewrites a table record even when only one column changes, so a
    // same-row metadata column still scales with `data` size. The sidecar keeps
    // these durable writes bounded and also leaves OPCL `$cdbRef` rows untouched.
    const patchAssistantLifecycle = Effect.fnUntraced(function* () {
      if (event.durable === undefined) return false
      if (
        event.type !== SessionEvent.Step.Streamed.type &&
        event.type !== SessionEvent.Step.Ended.type &&
        event.type !== SessionEvent.Step.Failed.type
      )
        return false

      const messageID = event.data.assistantMessageID
      const target = yield* db
        .select({ id: SessionMessageTable.id, data: SessionMessageTable.data })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.id, messageID),
            eq(SessionMessageTable.session_id, event.data.sessionID),
            eq(SessionMessageTable.type, "assistant"),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      if (!target) return true

      // A prior OPCL rebuild may have collapsed the canonical assistant JSON to
      // an event_value reference. Lifecycle-only mutations must remain entirely
      // in the sidecar and therefore must not materialize/release that root.
      // Remember it here so the cold-reader overlay can decode the referenced
      // canonical payload without routing through updateMessage().
      const targetRef = projectionRefID(target.data)
      if (targetRef) projectionRefs.set(SessionMessage.ID.make(target.id), targetRef)

      if (event.type === SessionEvent.Step.Streamed.type) {
        const streamedAt = DateTime.toEpochMillis(event.data.timestamp)
        yield* db
          .insert(SessionMessageLifecycleTable)
          .values({ message_id: messageID, streamed_at: streamedAt })
          .onConflictDoUpdate({
            target: SessionMessageLifecycleTable.message_id,
            set: { streamed_at: sql`coalesce(${SessionMessageLifecycleTable.streamed_at}, ${streamedAt})` },
          })
          .run()
          .pipe(Effect.orDie)
        return true
      }

      const settlement: SessionMessageSettlement =
        event.type === SessionEvent.Step.Failed.type
          ? {
              type: "failed",
              completed: DateTime.toEpochMillis(event.data.timestamp),
              error: event.data.error,
            }
          : {
              type: "ended",
              completed: DateTime.toEpochMillis(event.data.timestamp),
              finish: event.data.finish,
              cost: event.data.cost,
              tokens: event.data.tokens,
              ...(event.data.snapshot || event.data.files
                ? {
                    snapshot: {
                      end: event.data.snapshot,
                      files: event.data.files ? Array.from(event.data.files) : undefined,
                    },
                  }
                : {}),
            }
      yield* db
        .insert(SessionMessageLifecycleTable)
        .values({ message_id: messageID, settlement })
        .onConflictDoUpdate({ target: SessionMessageLifecycleTable.message_id, set: { settlement } })
        .run()
        .pipe(Effect.orDie)
      return true
    })

    if (yield* patchAssistantLifecycle()) return

    // Tool call existence plus progress/settlement events already own the canonical tool payload in
    // the durable event log. Rewriting that same payload into the assistant row
    // duplicates large media while SQLite's one writer is held, and later tool
    // mutations repeatedly copy every earlier result in the assistant. Keep a
    // tiny event pointer instead. Cold readers overlay the pointed durable event;
    // the active runner already applies the event in memory through its
    // aggregate-local projection.
    const patchToolOverlay = Effect.fnUntraced(function* () {
      if (event.durable === undefined) return false
      if (
        event.type !== SessionEvent.Tool.Called.type &&
        event.type !== SessionEvent.Tool.Progress.type &&
        event.type !== SessionEvent.Tool.Success.type &&
        event.type !== SessionEvent.Tool.Failed.type
      )
        return false

      const messageID = event.data.assistantMessageID
      const target = yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.id, messageID),
            eq(SessionMessageTable.session_id, event.data.sessionID),
            eq(SessionMessageTable.type, "assistant"),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      if (!target) return true

      if (event.type === SessionEvent.Tool.Called.type) {
        // Persist the unresolved call key immediately. A hard crash can happen
        // before the first progress event, and recovery must still discover that
        // outcome-uncertain call without scanning/decoding Session history.
        yield* db
          .insert(SessionMessageToolOverlayTable)
          .values({ message_id: messageID, call_id: event.data.callID })
          .onConflictDoNothing({
            target: [SessionMessageToolOverlayTable.message_id, SessionMessageToolOverlayTable.call_id],
          })
          .run()
          .pipe(Effect.orDie)
        yield* SessionToolRecall.projectV2Call(db, event).pipe(Effect.orDie)
        return false
      }

      if (event.type === SessionEvent.Tool.Progress.type) {
        yield* db
          .insert(SessionMessageToolOverlayTable)
          .values({ message_id: messageID, call_id: event.data.callID, progress_event_id: event.id })
          .onConflictDoUpdate({
            target: [SessionMessageToolOverlayTable.message_id, SessionMessageToolOverlayTable.call_id],
            set: { progress_event_id: event.id },
          })
          .run()
          .pipe(Effect.orDie)
        return true
      }

      yield* db
        .insert(SessionMessageToolOverlayTable)
        .values({
          message_id: messageID,
          call_id: event.data.callID,
          settlement_event_id: event.id,
        })
        .onConflictDoUpdate({
          target: [SessionMessageToolOverlayTable.message_id, SessionMessageToolOverlayTable.call_id],
          set: {
            settlement_event_id: event.id,
            // Success carries the final structured/content payload itself. The
            // prior progress event is no longer needed to reconstruct state.
            ...(event.type === SessionEvent.Tool.Success.type ? { progress_event_id: null } : {}),
          },
        })
        .run()
        .pipe(Effect.orDie)
      return true
    })

    if (yield* patchToolOverlay()) return
    const adapter: SessionMessageUpdater.Adapter = {
      getCurrentAssistant() {
        return Effect.gen(function* () {
          // A newer turn supersedes stale incomplete rows; never resume an older assistant projection.
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(eq(SessionMessageTable.session_id, event.data.sessionID), eq(SessionMessageTable.type, "assistant")),
            )
            .orderBy(desc(SessionMessageTable.seq))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const decoded = yield* decodeRow(row)
          if (decoded.ref) projectionRefs.set(SessionMessage.ID.make(row.id), decoded.ref)
          return decoded.message.type === "assistant" && !decoded.message.time.completed ? decoded.message : undefined
        })
      },
      getAssistant(messageID) {
        return Effect.gen(function* () {
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.id, messageID),
                eq(SessionMessageTable.session_id, event.data.sessionID),
                eq(SessionMessageTable.type, "assistant"),
              ),
            )
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const decoded = yield* decodeRow(row)
          if (decoded.ref) projectionRefs.set(SessionMessage.ID.make(row.id), decoded.ref)
          return decoded.message.type === "assistant" ? decoded.message : undefined
        })
      },
      getCurrentShell(callID) {
        const scope = and(
          eq(SessionMessageTable.session_id, event.data.sessionID),
          eq(SessionMessageTable.type, "shell"),
        )
        // The legacy path eagerly reads and JSON-parses every shell row before
        // decoding. Keep exact failure behavior for invalid JSON, opaque
        // $cdbRef rows, and missing/non-text callID by taking the legacy path
        // whenever any such row exists in this session.
        const abnormal = sql`CASE WHEN json_valid(${SessionMessageTable.data}) THEN
          CASE WHEN json_type(${SessionMessageTable.data}) = 'object'
            AND json_type(${SessionMessageTable.data}, '$.callID') = 'text'
            AND coalesce(json_type(${SessionMessageTable.data}, '$.$cdbRef'), 'null') <> 'text'
          THEN 0 ELSE 1 END
        ELSE 1 END = 1`
        // Exact inline predicate. It is only trusted after the preflight proves
        // every shell row is a valid object with a text callID and no OPCL ref.
        const exact = sql`CASE WHEN json_valid(${SessionMessageTable.data}) THEN
          CASE WHEN json_type(${SessionMessageTable.data}) = 'object'
            AND json_type(${SessionMessageTable.data}, '$.callID') = 'text'
          THEN json_extract(${SessionMessageTable.data}, '$.callID') = ${callID}
          ELSE 0 END
        ELSE 0 END = 1`
        const legacy = Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(SessionMessageTable)
            .where(scope)
            .orderBy(desc(SessionMessageTable.seq))
            .all()
            .pipe(Effect.orDie)
          for (const row of rows) {
            EventTrace.count("shell.getCurrentShell.decode")
            const decoded = yield* decodeRow(row)
            const message = decoded.message
            if (message.type !== "shell" || message.callID !== callID) continue
            if (decoded.ref) projectionRefs.set(SessionMessage.ID.make(row.id), decoded.ref)
            return message
          }
        })
        return Effect.gen(function* () {
          const preflight = yield* db
            .select({ id: SessionMessageTable.id })
            .from(SessionMessageTable)
            .where(and(scope, abnormal))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (preflight) return yield* legacy
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(and(scope, exact))
            .orderBy(desc(SessionMessageTable.seq))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          EventTrace.count("shell.getCurrentShell.decode")
          const decoded = yield* decodeRow(row)
          if (decoded.message.type !== "shell" || decoded.message.callID !== callID) return yield* legacy
          if (decoded.ref) projectionRefs.set(SessionMessage.ID.make(row.id), decoded.ref)
          return decoded.message
        })
      },
      updateAssistant: updateMessage,
      updateShell: updateMessage,
      appendMessage,
    }
    yield* SessionMessageUpdater.update(adapter, event)
  })
}

function insertMessage(db: DatabaseService, event: SessionEvent.Event, message: SessionMessage.Message) {
  if (event.durable === undefined) return Effect.die("Durable Session event is missing aggregate sequence")
  const encoded = encodeMessage(message)
  const { id, type, ...data } = encoded
  return db
    .insert(SessionMessageTable)
    .values({
      id: SessionMessage.ID.make(id),
      session_id: event.data.sessionID,
      type,
      seq: event.durable.seq,
      time_created: DateTime.toEpochMillis(message.time.created),
      data,
      search_text: searchText(message),
    })
    .run()
    .pipe(Effect.orDie)
}

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const { db, filename } = yield* Database.Service
    // Historical FTS backfill writes into the main SQLite file. Even on its
    // own connection it can contend with live app writes and consume enough
    // process time to make the server appear unhealthy, so keep it as an
    // explicit maintenance task instead of automatic startup work.
    if (SessionSearch.automaticBackfillEnabled()) {
      yield* SessionSearch.backfillPartsOnOwnConnection(filename).pipe(Effect.forkScoped, Effect.andThen(Effect.void))
    }
    yield* events.project(SessionV1.Event.Created, (event) =>
      Effect.gen(function* () {
        const stored = yield* db
          .insert(SessionTable)
          .values(sessionRow(event.data.info))
          .onConflictDoNothing()
          .returning({ sessionID: SessionTable.id })
          .get()
          .pipe(Effect.orDie)
        if (!stored) return yield* Effect.die(new SessionAlreadyProjected())
        if (event.data.info.workspaceID) {
          yield* db
            .update(WorkspaceTable)
            .set({ time_used: Date.now() })
            .where(eq(WorkspaceTable.id, event.data.info.workspaceID))
            .run()
            .pipe(Effect.orDie)
        }
      }),
    )
    yield* events.project(SessionEvent.ExecutionBoundaryUpdated, (event) =>
      db
        .insert(SessionExecutionBoundaryTable)
        .values({
          session_id: event.data.sessionID,
          boundary: event.data.boundary,
          time_updated: DateTime.toEpochMillis(event.data.timestamp),
        })
        .onConflictDoUpdate({
          target: SessionExecutionBoundaryTable.session_id,
          set: {
            boundary: event.data.boundary,
            time_updated: DateTime.toEpochMillis(event.data.timestamp),
          },
        })
        .run()
        .pipe(Effect.orDie),
    )
    yield* events.project(SessionV1.Event.Updated, (event) =>
      Effect.gen(function* () {
        // cost/tokens_* are owned by the PartUpdated/removal accounting. A
        // Session.Updated carries a row snapshot read before publication; a
        // concurrent step-finish commit between that read and this write must
        // not be clobbered by a stale aggregate.
        const {
          cost: _cost,
          tokens_input: _tokensInput,
          tokens_output: _tokensOutput,
          tokens_reasoning: _tokensReasoning,
          tokens_cache_read: _tokensCacheRead,
          tokens_cache_write: _tokensCacheWrite,
          ...info
        } = sessionRow(event.data.info)
        yield* db
          .update(SessionTable)
          .set(info)
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionEvent.Moved, (event) =>
      Effect.gen(function* () {
        yield* db
          .update(SessionTable)
          .set({
            // projectID is present only on cross-project moves; drizzle skips
            // undefined fields so historical same-project moves keep the row.
            project_id: event.data.projectID,
            directory: event.data.location.directory,
            path: event.data.subdirectory,
            workspace_id: event.data.location.workspaceID ? WorkspaceV2.ID.make(event.data.location.workspaceID) : null,
            time_updated: DateTime.toEpochMillis(event.data.timestamp),
          })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.Deleted, (event) =>
      db.delete(SessionTable).where(eq(SessionTable.id, event.data.sessionID)).run().pipe(Effect.orDie),
    )
    yield* events.project(SessionV1.Event.MessageUpdated, (event) =>
      Effect.gen(function* () {
        const time_created = event.data.info.time.created
        const id = event.data.info.id
        const sessionID = event.data.info.sessionID
        const data = messageData(event.data.info)
        // No completion → open is a legal state regression. The canonical
        // assistant ID is one lifecycle, not a reusable provider-attempt slot.
        // Replaying a delayed/stale open event after completion must never
        // regress a certified closed message and hide its settled ledger state.
        const isAssistant = event.data.info.role === "assistant"
        const priorAssistant = isAssistant
          ? yield* db.select({
              data: MessageTable.data,
              state: MessageTable.recovery_state,
              opaque: MessageTable.context_opaque,
            }).from(MessageTable).where(eq(MessageTable.id, id)).get().pipe(Effect.orDie)
          : undefined
        const priorOpen = isAssistant && priorAssistant && event.data.info.time.completed === undefined
          ? priorAssistant
          : undefined
        if (priorOpen && (
          priorOpen.opaque ||
          priorOpen.state === "assistant_closed" ||
          priorOpen.data.role !== "assistant" ||
          ("completed" in priorOpen.data.time && priorOpen.data.time.completed !== undefined)
        )) return yield* Effect.die("V1 assistant lifecycle attempted closed-to-open or opaque regression")

        // A new assistant produced under a protocol-aware live execution must
        // publish its exact owner+generation in this same canonical event.
        // Updates to an existing assistant (tool/progress/repair) are allowed
        // without a repeated origin. Untagged historical generations remain
        // legacy/unknown; a marker from generation N is never inherited by
        // N+1, including when an older binary acquired the latter.
        if (
          event.data.info.role === "assistant" &&
          event.data.info.time.completed === undefined &&
          !event.data.info.summary &&
          !event.data.execution
        ) {
          const active = yield* db.select({
            ownerID: SessionExecutionOwnerTable.owner_id,
            generation: SessionExecutionOwnerTable.generation,
            recoveryOwnerID: SessionExecutionOwnerTable.recovery_owner_id,
          }).from(SessionExecutionOwnerTable)
            .where(eq(SessionExecutionOwnerTable.session_id, sessionID))
            .get().pipe(Effect.orDie)
          if (active?.ownerID && active.recoveryOwnerID === null) {
            const protocol = yield* db.select().from(SessionExecutionGenerationProtocolTable)
              .where(and(
                eq(SessionExecutionGenerationProtocolTable.session_id, sessionID),
                eq(SessionExecutionGenerationProtocolTable.generation, active.generation),
              )).get().pipe(Effect.orDie)
            if (protocol) {
              if (protocol.owner_id !== active.ownerID || protocol.writer_protocol !== 1)
                return yield* Effect.die("Unrecognized Session execution writer protocol")
              if (!priorOpen) return yield* Effect.die("New V1 assistant lacks exact generation provenance")
            }
          }
        }
        yield* db
          .insert(MessageTable)
           .values({ id, session_id: sessionID, time_created, data, ...messageContextFlags(event.data.info) })
           .onConflictDoUpdate({ target: MessageTable.id, set: { data, ...messageContextFlags(event.data.info) } })
          .run()
          .pipe(Effect.orDie)

        // Reconcile message-level usage changes that no Part event applied.
        // The per-message ledger is authoritative: normal step updates already
        // moved it (and the session aggregate) by the step-finish delta, so a
        // matching MessageUpdated is a zero delta. Legacy cost/token-only
        // corrections and cost-only messages are applied here exactly once.
        if (event.data.info.role === "assistant" && priorAssistant) {
          const priorValue = priorAssistant.opaque
            ? yield* resolveProjectionRef(db, sessionID, "message.data", priorAssistant.data).pipe(
                Effect.catchCause(() => Effect.succeed(undefined)),
              )
            : priorAssistant.data
          if (typeof priorValue === "object" && priorValue !== null && !Array.isArray(priorValue)) {
            const prior = priorValue as Record<string, unknown>
            const priorCost = costOf(prior.cost)
            const priorTokens = tokensOf(prior.tokens)
            const nextCost = costOf(event.data.info.cost)
            const nextTokens = tokensOf(event.data.info.tokens)
            const existing = yield* readLedger(db, id)
            if (existing) {
              const ledger = ledgerValue(existing)
              const nextLedgerTokens = ledger.parts === 0 ? nextTokens : ledger.tokens
              if (nextCost !== ledger.cost || !sameTokens(nextLedgerTokens, ledger.tokens)) {
                yield* applyCostDelta(db, sessionID, nextCost - ledger.cost)
                const tokenDelta = ledger.parts === 0 ? deltaTokens(nextTokens, ledger.tokens) : emptyTokens()
                yield* applyTokensDelta(db, sessionID, tokenDelta)
                yield* writeLedger(db, {
                  messageID: id,
                  sessionID,
                  ledger: {
                    cost: nextCost,
                    tokens: nextLedgerTokens,
                    parts: ledger.parts,
                  },
                })
              }
            } else {
              // Pre-ledger history: prefer the Part-aggregated contribution
              // when step-finish Parts exist (runtime projection); otherwise
              // use the message-level values (migration/import baseline).
              const parts = yield* partUsageTotals(db, sessionID, id)
              const baseline: UsageLedger = parts.parts > 0
                ? parts
                : { cost: priorCost, tokens: priorTokens, parts: 0 }
              yield* writeLedger(db, { messageID: id, sessionID, ledger: baseline })
              yield* applyCostDelta(db, sessionID, nextCost - baseline.cost)
              const tokenDelta = baseline.parts === 0 ? deltaTokens(nextTokens, baseline.tokens) : emptyTokens()
              yield* applyTokensDelta(db, sessionID, tokenDelta)
              yield* writeLedger(db, {
                messageID: id,
                sessionID,
                ledger: {
                  cost: nextCost,
                  tokens: baseline.parts === 0 ? nextTokens : baseline.tokens,
                  parts: baseline.parts,
                },
              })
            }
          }
        }

        // The exact generation and its assistant identity share the canonical
        // MessageUpdated publication. This ledger update is transactional with
        // the V1 message projection; no timestamp-based owner attribution.
        const origin = event.data.execution
        if (origin) {
          if (
            event.data.info.role !== "assistant" ||
            !event.durable ||
            !Number.isSafeInteger(origin.generation) ||
            origin.generation < 1 ||
            !origin.ownerID
          ) return yield* Effect.die("Invalid V1 assistant execution origin")
          const authority = yield* db.select({
            generation: SessionExecutionOwnerTable.generation,
            ownerID: SessionExecutionOwnerTable.owner_id,
            recoveryOwnerID: SessionExecutionOwnerTable.recovery_owner_id,
          }).from(SessionExecutionOwnerTable)
            .where(eq(SessionExecutionOwnerTable.session_id, sessionID))
            .get().pipe(Effect.orDie)
          if (
            !authority ||
            authority.ownerID !== origin.ownerID ||
            authority.generation !== origin.generation ||
            authority.recoveryOwnerID !== null
          ) return yield* Effect.die("V1 assistant generation provenance conflicts with owner")

          const inserted = yield* db.insert(SessionV1GenerationStepTable).values({
            message_id: id,
            session_id: sessionID,
            generation: origin.generation,
            owner_id: origin.ownerID,
            start_event_seq: event.durable.seq,
            finish_event_seq: event.data.info.time.completed === undefined ? null : event.durable.seq,
            state: event.data.info.time.completed === undefined
              ? "open" : event.data.info.error?.name === "MessageAbortedError"
                ? "interrupted_unknown" : "completed",
          }).onConflictDoNothing()
            .returning({ id: SessionV1GenerationStepTable.message_id }).get().pipe(Effect.orDie)
          // One indexed read only on replay/collision. Initial steps are the
          // hot path and need just the owner probe plus single INSERT.
          if (!inserted) {
            const linked = yield* db.select().from(SessionV1GenerationStepTable)
              .where(eq(SessionV1GenerationStepTable.message_id, id))
              .get().pipe(Effect.orDie)
            if (
              !linked ||
              linked.session_id !== sessionID ||
              linked.generation !== origin.generation ||
              linked.owner_id !== origin.ownerID ||
              linked.start_event_seq !== event.durable.seq
            ) return yield* Effect.die("V1 assistant step provenance collision")
          }
        }

        // A later canonical completion may originate from authorized recovery.
        // If the assistant has no ledger row, do not invent provenance.
        if (event.durable && event.data.info.role === "assistant" &&
            event.data.info.time.completed !== undefined) {
          yield* db.update(SessionV1GenerationStepTable).set({
            state: event.data.info.error?.name === "MessageAbortedError"
              ? "interrupted_unknown" : "completed",
            finish_event_seq: event.durable.seq,
          }).where(and(
            eq(SessionV1GenerationStepTable.message_id, id),
            eq(SessionV1GenerationStepTable.session_id, sessionID),
            sql`${SessionV1GenerationStepTable.finish_event_seq} IS NULL`,
          )).run().pipe(Effect.orDie)
        }
        if (
          event.durable !== undefined &&
          event.data.info.role === "user" &&
          event.data.info.provenance?.owner === "user" &&
          SharedTurnProvenance.policy(event.data.info.provenance.source)?.kind === "user"
        ) {
          yield* SessionInput.projectLegacyUserAdmission(db, {
            seq: event.durable.seq,
            id: SessionMessage.ID.make(event.data.info.id),
            sessionID: SessionSchema.ID.make(sessionID),
            provenance: {
              owner: "user",
              source: event.data.info.provenance.source,
            },
            timeCreated: time_created,
          })
        }
      }),
    )
    yield* events.project(SessionV1.Event.MessageRemoved, (event) =>
      Effect.gen(function* () {
        const ledgerRow = yield* readLedger(db, event.data.messageID)
        const message = yield* db
          .select({ data: MessageTable.data })
          .from(MessageTable)
          .where(and(eq(MessageTable.id, event.data.messageID), eq(MessageTable.session_id, event.data.sessionID)))
          .get()
          .pipe(Effect.orDie)
        if (ledgerRow) {
          const ledger = ledgerValue(ledgerRow)
          yield* applyCost(db, event.data.sessionID, ledger.cost)
          if (
            ledger.tokens.input > 0 ||
            ledger.tokens.output > 0 ||
            ledger.tokens.reasoning > 0 ||
            ledger.tokens.cache.read > 0 ||
            ledger.tokens.cache.write > 0
          ) {
            yield* applyUsage(db, event.data.sessionID, { cost: 0, tokens: ledger.tokens }, -1, { cost: false })
          }
        } else {
          // Pre-ledger history. Prefer the step-finish contribution when Parts
          // still exist; otherwise the message-level contribution is the only
          // durable record (e.g. migrated cost-only assistants).
          const rows = yield* db
            .select()
            .from(PartTable)
            .where(and(eq(PartTable.message_id, event.data.messageID), eq(PartTable.session_id, event.data.sessionID)))
            .all()
            .pipe(Effect.orDie)
          let partCost = 0
          let partParts = 0
          let partTokens = emptyTokens()
          for (const row of rows) {
            const data = yield* resolveProjectionRef(db, event.data.sessionID, "part.data", row.data)
            const previous = usage(data)
            if (!previous) continue
            partCost += previous.cost
            partTokens = addTokens(partTokens, previous.tokens)
            partParts++
          }
          const messageValue = (() => {
            const value = message?.data
            if (typeof value !== "object" || value === null) return
            const record = value as Record<string, unknown>
            if (record.role !== "assistant") return
            return record
          })()
          if (partParts > 0) {
            yield* applyCost(db, event.data.sessionID, partCost)
            yield* applyUsage(db, event.data.sessionID, { cost: 0, tokens: partTokens }, -1, { cost: false })
          } else if (messageValue?.role === "assistant") {
            // Pre-ledger message-only usage has no durable proof of whether it
            // was ever applied to the aggregate. Do not guess-subtract:
            // recompute this Session after the delete using the explicit oracle
            // (ledger > current step Parts > message-level values).
            yield* db
              .delete(MessageTable)
              .where(and(eq(MessageTable.id, event.data.messageID), eq(MessageTable.session_id, event.data.sessionID)))
              .run()
              .pipe(Effect.orDie)
            yield* reconcileSessionUsage(db, event.data.sessionID)
            return
          }
        }
        yield* db
          .delete(MessageTable)
          .where(and(eq(MessageTable.id, event.data.messageID), eq(MessageTable.session_id, event.data.sessionID)))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.PartRemoved, (event) =>
      Effect.gen(function* () {
        const row = yield* db
          .select()
          .from(PartTable)
          .where(and(eq(PartTable.id, event.data.partID), eq(PartTable.session_id, event.data.sessionID)))
          .get()
          .pipe(Effect.orDie)
        const previous = row && usage(yield* resolveProjectionRef(db, event.data.sessionID, "part.data", row.data))
        // Revert removes Parts without rewriting the owning assistant message's
        // cumulative cost. Keep the cost contribution so SessionTable.cost
        // remains exactly sum(assistant.info.cost); only remove the step tokens.
        if (previous) {
          yield* recordPartLedger(db, event.data.sessionID, event.data.messageID, previous, undefined, { cost: false })
          yield* applyUsage(db, event.data.sessionID, previous, -1, { cost: false })
        }
        yield* db
          .delete(PartTable)
          .where(and(eq(PartTable.id, event.data.partID), eq(PartTable.session_id, event.data.sessionID)))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.PartUpdated, (event) =>
      Effect.gen(function* () {
        const id = event.data.part.id
        const messageID = event.data.part.messageID
        const sessionID = event.data.part.sessionID
        const data = partData(event.data.part)
        const nextSearchText = partSearchText(event.data.part)
        const row = yield* db
          // An ordinary text/tool progress update only needs existing scalar
          // ownership, FTS and projection facts. Selecting Part.data here
          // materializes and JSON-decodes the *entire previous tool output*
          // while the shared WAL writer permit is held. Defer that read to the
          // exceptional legacy/compaction/usage paths below.
          .select({
            session_id: PartTable.session_id,
            time_created: PartTable.time_created,
            context_kind: PartTable.context_kind,
            context_compaction: PartTable.context_compaction,
            context_opaque: PartTable.context_opaque,
            context_projection_version: PartTable.context_projection_version,
            tool_identity_version: PartTable.tool_identity_version,
            search_text: PartTable.search_text,
          })
          .from(PartTable)
          .where(eq(PartTable.id, id))
          .get()
          .pipe(Effect.orDie)
        if (row && row.session_id !== sessionID) {
          // Part IDs are globally unique. Never let a stale/foreign event
          // mutate another Session's row through the upsert below.
          yield* Effect.die(new SessionPartProjectionConflict())
        }
        const needsPreviousPart = !!row && (
          row.context_compaction ||
          row.context_opaque ||
          row.context_projection_version !== 1 ||
          row.context_kind === "step-finish"
        )
        const previousPart = needsPreviousPart
          ? (yield* db.select({ data: PartTable.data }).from(PartTable)
              .where(eq(PartTable.id, id)).get().pipe(Effect.orDie))?.data
          : undefined
        if (row && needsPreviousPart) {
          const prior = yield* resolveProjectionRef(db, sessionID, "part.data", previousPart)
          if (typeof prior === "object" && prior !== null && (prior as Record<string, unknown>).type === "compaction") {
            const marker = prior as Record<string, unknown>
            const incoming = event.data.part
            const committed = (candidate: Record<string, unknown>) =>
              candidate.type === "compaction" &&
              candidate.pending !== true &&
              typeof candidate.checkpoint_message_id === "string" &&
              candidate.checkpoint_message_id.length > 0
            if (committed(marker)) {
              if (
                incoming.type !== "compaction" ||
                !committed(incoming as unknown as Record<string, unknown>) ||
                incoming.checkpoint_message_id !== marker.checkpoint_message_id ||
                incoming.tail_start_id !== marker.tail_start_id
              ) {
                // A committed V1 compaction boundary is immutable. Promotion
                // itself has already performed the pending-row CAS inside this
                // durable event transaction, so this projector sees the exact
                // committed marker it is projecting. Any later stale
                // PartUpdated must roll back and cannot resurrect pending or
                // replace a winner.
                yield* Effect.die(new SessionV1CompactionCheckpointProjectionConflict())
              }
            } else if (
              incoming.type !== "compaction" ||
              !committed(incoming as unknown as Record<string, unknown>)
            ) {
              // Unpromoted markers (explicit pending, or historical/imported
              // markers that omit `pending`) may only advance to a committed
              // promotion. A non-promotion rewrite would desynchronize the
              // durable event log from the effective checkpoint boundary.
              yield* Effect.die(new SessionV1CompactionCheckpointProjectionConflict())
            }
          }
        }
        const promotion = event.data.promotion
        if (promotion) {
          const assistant = promotion.assistant
          if (
            event.data.part.type !== "compaction" ||
            event.data.part.pending === true ||
            event.data.part.checkpoint_message_id !== assistant.id ||
            assistant.sessionID !== sessionID ||
            assistant.parentID !== messageID ||
            assistant.role !== "assistant" ||
            assistant.summary !== true
          ) yield* Effect.die(new SessionV1CompactionCheckpointProjectionConflict())
          const assistantData = messageData(assistant)
          const existingMessage = yield* db
            .select()
            .from(MessageTable)
            .where(and(eq(MessageTable.id, assistant.id), eq(MessageTable.session_id, sessionID)))
            .get()
            .pipe(Effect.orDie)
          if (existingMessage) {
            // Durable projectors must be replayable. The original transaction
            // inserted this message; a replay sees the identical row and must
            // not insert, double-count usage, or fail.
            if (JSON.stringify(existingMessage.data) !== JSON.stringify(assistantData)) {
              yield* Effect.die(new SessionV1CompactionCheckpointProjectionConflict())
            }
          } else {
            yield* db
              .insert(MessageTable)
              .values({
                id: assistant.id,
                session_id: sessionID,
                time_created: assistant.time.created,
                data: assistantData,
                ...messageContextFlags(assistant),
              })
              .run()
              .pipe(Effect.orDie)
          }
          for (const part of promotion.parts) {
            if (part.sessionID !== sessionID || part.messageID !== assistant.id || part.type === "tool" || part.type === "file") {
              yield* Effect.die(new SessionV1CompactionCheckpointProjectionConflict())
            }
            const existingPart = yield* db
              .select()
              .from(PartTable)
              .where(and(eq(PartTable.id, part.id), eq(PartTable.session_id, sessionID)))
              .get()
              .pipe(Effect.orDie)
            if (existingPart) {
              const prior = yield* resolveProjectionRef(db, sessionID, "part.data", existingPart.data)
              if (
                existingPart.message_id !== assistant.id ||
                JSON.stringify(prior) !== JSON.stringify(partData(part))
              ) {
                yield* Effect.die(new SessionV1CompactionCheckpointProjectionConflict())
              }
              continue
            }
            yield* db
              .insert(PartTable)
              .values({
                id: part.id,
                message_id: assistant.id,
                session_id: sessionID,
                time_created: event.data.time,
                data: partData(part),
                ...partContextFlags(part),
                ...contextPartFacts(part),
                tool_identity_version: SessionLegacyToolIndex.VERSION,
                search_text: partSearchText(part),
              })
              .run()
              .pipe(Effect.orDie)
            const nextUsage = usage(part)
            if (nextUsage) {
              yield* recordPartLedger(db, sessionID, assistant.id, undefined, nextUsage)
              yield* applyUsage(db, sessionID, nextUsage)
            }
          }
        }
        const previous = row && previousPart && usage(previousPart)
        const next = usage(event.data.part)
        if (previous || next) yield* recordPartLedger(db, sessionID, messageID, previous, next)
        yield* db
          .insert(PartTable)
          .values({
            id,
            message_id: messageID,
            session_id: sessionID,
            time_created: event.data.time,
            data,
            ...partContextFlags(event.data.part),
            ...contextPartFacts(event.data.part),
            tool_identity_version: SessionLegacyToolIndex.VERSION,
            search_text: nextSearchText,
          })
          .onConflictDoUpdate({
            target: PartTable.id,
            // Avoid touching the FTS-backed column when only non-searchable
            // state changed (step metadata, tool output/result state, etc.).
            // `row.search_text` is authoritative even when OPCL has collapsed
            // `row.data` to a reference, so this comparison stays cheap and
            // does not require decoding the previous JSON payload.
             set: {
               data,
                ...partContextFlags(event.data.part),
                ...contextPartFacts(event.data.part),
                tool_identity_version: SessionLegacyToolIndex.VERSION,
                ...(row?.search_text === nextSearchText ? {} : { search_text: nextSearchText }),
             },
          })
          .run()
          .pipe(Effect.orDie)
        yield* SessionLegacyToolIndex.project(
          db,
          event.data.part,
          row?.context_kind === "tool" ||
            row?.search_text.startsWith("tool:") === true ||
            (row?.tool_identity_version === 1 && row.context_projection_version !== 1),
        ).pipe(Effect.orDie)
        // New/ongoing ordinary text and reasoning parts have no exact-tool
        // sidecar. Only run its write path for actual tool parts or an existing
        // row whose previous producer-owned search projection identified a
        // tool (id-preserving tool -> non-tool replacement).
        if (event.data.part.type === "tool" || row?.search_text.startsWith("tool:") ||
          (row?.tool_identity_version === 1 && row.context_projection_version !== 1)) {
          yield* SessionToolRecall.projectV1Part(
            db,
            event.data.part,
            row?.time_created ?? event.data.time,
          ).pipe(Effect.orDie)
        }
        if (previous) yield* applyUsage(db, row.session_id, previous, -1)
        if (next) yield* applyUsage(db, sessionID, next)
      }),
    )
    yield* events.project(SessionEvent.AgentSwitched, (event) =>
      db
        .update(SessionTable)
        .set({ agent: event.data.agent, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie, Effect.andThen(run(db, event))),
    )
    yield* events.project(SessionEvent.ModelSwitched, (event) =>
      Effect.gen(function* () {
        yield* db
          .update(SessionTable)
          .set({ model: event.data.model, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
        yield* run(db, event)
      }),
    )
    yield* events.project(SessionEvent.Prompted, (event) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectPrompted(db, {
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          prompt: event.data.prompt,
          execution: event.data.execution,
          delivery: event.data.delivery,
          provenance: event.data.provenance,
          timeCreated: event.data.timestamp,
          promotedSeq: event.durable.seq,
        })
        yield* run(db, event)
        yield* projectLegacyPrompted(db, event)
      }),
    )
    yield* events.project(SessionEvent.PromptAdmitted, (event) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectAdmitted(db, {
          admittedSeq: event.durable.seq,
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          prompt: event.data.prompt,
          execution: event.data.execution,
          delivery: event.data.delivery,
          provenance: event.data.provenance,
          timeCreated: event.data.timestamp,
        })
      }),
    )
    yield* events.project(SessionEvent.SyntheticAdmitted, (event) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectSyntheticAdmitted(db, {
          admittedSeq: event.durable.seq,
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          content: event.data.content,
          origin: event.data.origin,
          delegated: event.data.delegated,
          execution: event.data.execution,
          delivery: event.data.delivery,
          admissionClass: event.data.admissionClass,
          userPreemptible: event.data.userPreemptible,
          timeCreated: event.data.timestamp,
        })
      }),
    )
    yield* events.project(SessionEvent.SyntheticPromoted, (event) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectSyntheticPromoted(db, {
          promotedSeq: event.durable.seq,
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          content: event.data.content,
          origin: event.data.origin,
          delegated: event.data.delegated,
          execution: event.data.execution,
          delivery: event.data.delivery,
          admissionClass: event.data.admissionClass,
          userPreemptible: event.data.userPreemptible,
          timeCreated: event.data.timestamp,
        })
        yield* run(db, event)
        yield* projectLegacySynthetic(db, event)
      }),
    )
    yield* events.project(SessionEvent.SyntheticRevoked, (event) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectSyntheticRevoked(db, {
          revokedSeq: event.durable.seq,
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          reason: event.data.reason,
        })
      }),
    )
    yield* events.project(SessionEvent.InputCompleted, (event) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectInputCompleted(db, {
          completedSeq: event.durable.seq,
          id: event.data.messageID,
          sessionID: event.data.sessionID,
        })
      }),
    )
    yield* events.project(SessionEvent.ContextUpdated, (event) => run(db, event))
    yield* events.project(SessionEvent.Synthetic, (event) => run(db, event))
    yield* events.project(SessionEvent.Shell.Started, (event) => run(db, event))
    yield* events.project(SessionEvent.Shell.Ended, (event) => run(db, event))
    yield* events.project(SessionEvent.Step.Started, (event) => run(db, event))
    yield* events.project(SessionEvent.Step.Streamed, (event) => run(db, event))
    yield* events.project(SessionEvent.Step.Ended, (event) => run(db, event))
    yield* events.project(SessionEvent.Step.Failed, (event) => run(db, event))
    yield* events.project(SessionEvent.Text.Started, (event) => run(db, event))
    yield* events.project(SessionEvent.Text.Ended, (event) => run(db, event))
    yield* events.project(SessionEvent.Tool.Input.Started, (event) => run(db, event))
    yield* events.project(SessionEvent.Tool.Input.Ended, (event) => run(db, event))
    yield* events.project(SessionEvent.Tool.Called, (event) => run(db, event))
    yield* events.project(SessionEvent.Tool.Progress, (event) => run(db, event))
    yield* events.project(SessionEvent.Tool.Success, (event) => run(db, event))
    yield* events.project(SessionEvent.Tool.Failed, (event) => run(db, event))
    yield* events.project(SessionEvent.Reasoning.Started, (event) => run(db, event))
    yield* events.project(SessionEvent.Reasoning.Ended, (event) => run(db, event))
    // yield* events.project(SessionEvent.Retried, (event) => run(db, event))
    yield* events.project(SessionEvent.Compaction.Ended, (event) => run(db, event))
    yield* events.project(SessionEvent.RevertEvent.Staged, (event) =>
      db
        .update(SessionTable)
        .set({
          revert: { ...event.data.revert, files: event.data.revert.files ? [...event.data.revert.files] : undefined },
          time_updated: DateTime.toEpochMillis(event.data.timestamp),
        })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie, Effect.asVoid),
    )
    yield* events.project(SessionEvent.RevertEvent.Cleared, (event) =>
      db
        .update(SessionTable)
        .set({ revert: null, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie, Effect.asVoid),
    )
    yield* events.project(SessionEvent.RevertEvent.Committed, (event) =>
      Effect.gen(function* () {
        const boundary = yield* db
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, event.data.sessionID),
              eq(SessionMessageTable.id, event.data.messageID),
            ),
          )
          .get()
          .pipe(Effect.orDie)
        if (!boundary) return yield* Effect.die(`Revert boundary message not found: ${event.data.messageID}`)
        yield* db
          .delete(SessionMessageTable)
          .where(
            and(eq(SessionMessageTable.session_id, event.data.sessionID), gt(SessionMessageTable.seq, boundary.seq)),
          )
          .run()
          .pipe(Effect.orDie)
        yield* db
          .delete(SessionInputTable)
          .where(
            and(
              eq(SessionInputTable.session_id, event.data.sessionID),
              or(gt(SessionInputTable.admitted_seq, boundary.seq), gt(SessionInputTable.promoted_seq, boundary.seq)),
            ),
          )
          .run()
          .pipe(Effect.orDie)
        yield* db
          .update(SessionTable)
          .set({ revert: null, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
  }),
)

export const node = makeGlobalNode({ name: "session-projector", layer, deps: [EventV2.node, Database.node] })
