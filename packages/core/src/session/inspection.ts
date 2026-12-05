export * as SessionInspection from "./inspection"

import { Context, Effect, Layer } from "effect"
import { and, desc, eq, inArray, isNull, like, lt, or, sql } from "drizzle-orm"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { SessionTurnProvenance } from "../v1/session-turn-provenance"
import { MessageTable, PartTable, SessionMessageTable, SessionTable } from "./sql"
import { SessionSchema } from "./schema"
import { SessionSearch } from "./search"
import { SessionRecall } from "./recall"
import { SessionSourceRead } from "./source-read"

const MAX_LIST = 100
const MAX_MESSAGES = 100
const MAX_MESSAGE_TEXT_BYTES = 8 * 1024

export interface SessionRow {
  readonly id: SessionSchema.ID
  readonly projectID: string
  readonly workspaceID?: string
  readonly parentID?: SessionSchema.ID
  readonly title: string
  /**
   * Native durable location. Internal-only: transport adapters must project it
   * through their own authority boundary before egress.
   */
  readonly directory: string
  readonly agent?: string
  readonly model?: {
    readonly providerID: string
    readonly modelID: string
    readonly accountID?: string
    readonly variant?: string
  }
  readonly pausedAt?: number
  readonly archivedAt?: number
  readonly cost: number
  readonly tokens: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cacheRead: number
    readonly cacheWrite: number
  }
  readonly createdAt: number
  readonly updatedAt: number
}

export interface MessageRow {
  readonly id: string
  readonly role: string
  readonly kind: SessionTurnProvenance.SemanticKind
  readonly owner?: "user" | "host"
  readonly source?: string
  readonly provenanceConfidence?: "explicit" | "legacy-inferred"
  readonly createdAt: number
  readonly completedAt?: number
  readonly text: string
  readonly truncated: boolean
}

export interface MessagePage {
  readonly items: readonly MessageRow[]
  readonly more: boolean
  /** Pass back as beforeMessageID to continue toward older messages. */
  readonly beforeMessageID?: string
}

export interface ListInput {
  readonly limit?: number
  readonly search?: string
  readonly parentID?: SessionSchema.ID
  readonly roots?: boolean
  readonly includeArchived?: boolean
  readonly before?: {
    readonly updatedAt: number
    readonly id: SessionSchema.ID
  }
}

export interface ChildrenPageInput {
  readonly parentID: SessionSchema.ID
  readonly limit?: number
  readonly order?: "recent" | "created"
  /** Source-row keyset, never an authorization token; adapters own egress. */
  readonly before?: { readonly key: number; readonly id: SessionSchema.ID }
}

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<readonly SessionRow[]>
  readonly childrenPage: (input: ChildrenPageInput) => Effect.Effect<readonly SessionRow[]>
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionRow | undefined>
  readonly children: (parentID: SessionSchema.ID, limit?: number) => Effect.Effect<readonly SessionRow[]>
  readonly search: (
    input: SessionSearch.SearchInput,
  ) => Effect.Effect<SessionSearch.SearchResult, SessionSearch.SearchError>
  readonly recall: (
    input: SessionRecall.RecallInput,
  ) => Effect.Effect<SessionRecall.RecallResult, SessionSearch.SearchError>
  readonly messages: (input: {
    readonly sessionID: SessionSchema.ID
    readonly limit?: number
    readonly beforeMessageID?: string
  }) => Effect.Effect<MessagePage>
  /**
   * M2 original-source bounded read (AC-02/AC-03): exact-ID retrieval of
   * persisted evidence with explicit fidelity labels and bounded memory.
   * Never reconstructs text from summaries or index projections.
   */
  readonly read: (
    input: SessionSourceRead.ReadSourceInput,
  ) => Effect.Effect<SessionSourceRead.ReadSourceResult, SessionSearch.SearchError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionInspection") {}

function normalizeLimit(input: number | undefined, max: number, fallback: number) {
  if (input === undefined || !Number.isFinite(input)) return fallback
  return Math.max(1, Math.min(max, Math.floor(input)))
}

function project(row: typeof SessionTable.$inferSelect): SessionRow {
  return {
    id: SessionSchema.ID.make(row.id),
    projectID: row.project_id,
    ...(row.workspace_id ? { workspaceID: row.workspace_id } : {}),
    ...(row.parent_id ? { parentID: SessionSchema.ID.make(row.parent_id) } : {}),
    title: row.title,
    directory: row.directory,
    ...(row.agent ? { agent: row.agent } : {}),
    ...(row.model
      ? {
          model: {
            providerID: row.model.providerID,
            modelID: row.model.id,
            ...(row.model.accountID ? { accountID: row.model.accountID } : {}),
            ...(row.model.variant ? { variant: row.model.variant } : {}),
          },
        }
      : {}),
    ...(row.paused_at === null || row.paused_at === undefined ? {} : { pausedAt: row.paused_at }),
    ...(row.time_archived === null || row.time_archived === undefined ? {} : { archivedAt: row.time_archived }),
    cost: row.cost,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cacheRead: row.tokens_cache_read,
      cacheWrite: row.tokens_cache_write,
    },
    createdAt: row.time_created,
    updatedAt: row.time_updated,
  }
}

function truncateUtf8(text: string, maxBytes: number) {
  const bytes = Buffer.from(text, "utf8")
  if (bytes.length <= maxBytes) return { text, truncated: false }
  return { text: bytes.subarray(0, maxBytes).toString("utf8"), truncated: true }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { readDb, withScanDb } = yield* Database.Service
    // Full-text searches can execute native FTS5 over hundreds of thousands of
    // rows. Never let one monopolize the latency-sensitive interactive reader
    // (or the primary writer) while supervisors need to inspect/cancel Sessions.
    // The production Database provides a persistent, exclusively leased,
    // worker-backed scan connection. Legacy injected fixtures without a scan
    // lease retain their existing reader.
    const withSearchReader = <A, E, R>(
      run: (reader: Database.DatabaseShape) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      withScanDb ? withScanDb(run) : run(readDb)

    const get = Effect.fn("SessionInspection.get")(function* (sessionID: SessionSchema.ID) {
      const row = yield* readDb
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      return row ? project(row) : undefined
    })

    const list = Effect.fn("SessionInspection.list")(function* (input: ListInput = {}) {
      const conditions = []
      if (input.search) conditions.push(like(SessionTable.title, `%${input.search}%`))
      if (input.parentID) conditions.push(eq(SessionTable.parent_id, input.parentID))
      if (input.roots) {
        // Grouped OXP workers have no native parent Session. They are reached
        // through their durable delegation SessionGroup; legacy/unlinked rows
        // retain the old root-list fallback.
        conditions.push(isNull(SessionTable.parent_id))
        conditions.push(
          sql`json_extract(${SessionTable.metadata}, '$.workerDelegation.producer') IS NOT 'oxp' OR ${SessionTable.group_id} IS NULL`,
        )
      }
      if (!input.includeArchived) conditions.push(isNull(SessionTable.time_archived))
      if (input.before) {
        conditions.push(
          or(
            lt(SessionTable.time_updated, input.before.updatedAt),
            and(eq(SessionTable.time_updated, input.before.updatedAt), lt(SessionTable.id, input.before.id)),
          )!,
        )
      }

      const rows = yield* readDb
        .select()
        .from(SessionTable)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
        .limit(normalizeLimit(input.limit, MAX_LIST, 50))
        .all()
        .pipe(Effect.orDie)
      return rows.map(project)
    })

    const children = Effect.fn("SessionInspection.children")(function* (parentID: SessionSchema.ID, limit?: number) {
      const rows = yield* readDb
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.parent_id, parentID))
        .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
        .limit(normalizeLimit(limit, MAX_LIST, 50))
        .all()
        .pipe(Effect.orDie)
      return rows.map(project)
    })

    const childrenPage = Effect.fn("SessionInspection.childrenPage")(function* (input: ChildrenPageInput) {
      const order = input.order ?? "recent"
      const key = order === "created" ? SessionTable.time_created : SessionTable.time_updated
      const before = input.before
        ? or(lt(key, input.before.key), and(eq(key, input.before.key), lt(SessionTable.id, input.before.id)))
        : undefined
      const rows = yield* readDb
        .select()
        .from(SessionTable)
        .where(before ? and(eq(SessionTable.parent_id, input.parentID), before) : eq(SessionTable.parent_id, input.parentID))
        .orderBy(desc(key), desc(SessionTable.id))
        .limit(normalizeLimit(input.limit, MAX_LIST, 50))
        .all()
        .pipe(Effect.orDie)
      return rows.map(project)
    })

    const search: Interface["search"] = (input) =>
      withSearchReader((reader) => SessionSearch.search(reader, input))
    const recall: Interface["recall"] = (input) =>
      withSearchReader((reader) => SessionRecall.recall(reader, input))

    const messages = Effect.fn("SessionInspection.messages")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly limit?: number
      readonly beforeMessageID?: string
    }) {
      const limit = normalizeLimit(input.limit, MAX_MESSAGES, 20)
      // V2 special agents persist no legacy message/part rows. Their direct
      // inspection must use the canonical V2 transcript, not report an empty
      // Session while search shows thousands of messages.
      const legacy = yield* readDb.select({ id: MessageTable.id }).from(MessageTable)
        .where(eq(MessageTable.session_id, input.sessionID)).limit(1).get().pipe(Effect.orDie)
      if (!legacy) {
        const anchor = input.beforeMessageID
          ? yield* readDb.select({ id: SessionMessageTable.id, time: SessionMessageTable.time_created })
              .from(SessionMessageTable)
              .where(and(eq(SessionMessageTable.session_id, input.sessionID),
                eq(SessionMessageTable.id, input.beforeMessageID as never)))
              .get().pipe(Effect.orDie)
          : undefined
        if (input.beforeMessageID && !anchor) return { items: [], more: false } satisfies MessagePage
        const before = anchor ? or(
          lt(SessionMessageTable.time_created, anchor.time),
          and(eq(SessionMessageTable.time_created, anchor.time), lt(SessionMessageTable.id, anchor.id)),
        ) : undefined
        // Page IDs first to avoid rehydrating unbounded large tool transcripts.
        const heads = yield* readDb.select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(before ? and(eq(SessionMessageTable.session_id, input.sessionID), before)
            : eq(SessionMessageTable.session_id, input.sessionID))
          .orderBy(desc(SessionMessageTable.time_created), desc(SessionMessageTable.id))
          .limit(limit + 1).all().pipe(Effect.orDie)
        const more = heads.length > limit
        const ids = (more ? heads.slice(0, limit) : heads).map((row) => row.id)
        if (ids.length === 0) return { items: [], more: false } satisfies MessagePage
        const records = yield* readDb.select().from(SessionMessageTable)
          .where(inArray(SessionMessageTable.id, ids))
          .orderBy(SessionMessageTable.time_created, SessionMessageTable.id)
          .all().pipe(Effect.orDie)
        const items = records.map((row) => {
          const data = row.data as unknown as {
            readonly text?: string
            readonly time?: { readonly completed?: number }
            readonly provenance?: { readonly owner?: "host" | "user"; readonly source?: string }
            readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string; readonly name?: string }>
          }
          const role = row.type === "synthetic" ? "user" : row.type
          const text = data.text ?? (data.content ?? [])
            .flatMap((part) => part.type === "text" && part.text ? [part.text]
              : part.type === "tool" && part.name ? [`[tool: ${part.name}]`] : [])
            .join("\n")
          const compact = truncateUtf8(text, MAX_MESSAGE_TEXT_BYTES)
          return {
            id: row.id,
            role,
            kind: row.type === "assistant" ? "assistant" as const : "synthetic" as const,
            ...(data.provenance?.owner ? { owner: data.provenance.owner } : {}),
            ...(data.provenance?.source ? { source: data.provenance.source } : {}),
            createdAt: row.time_created,
            ...(data.time?.completed ? { completedAt: data.time.completed } : {}),
            text: compact.text,
            truncated: compact.truncated,
          } satisfies MessageRow
        })
        return {
          items,
          more,
          ...(more ? { beforeMessageID: items[0]!.id } : {}),
        } satisfies MessagePage
      }
      const anchor = input.beforeMessageID
        ? yield* readDb
            .select({ id: MessageTable.id, time: MessageTable.time_created })
            .from(MessageTable)
            .where(and(eq(MessageTable.session_id, input.sessionID), eq(MessageTable.id, input.beforeMessageID as never)))
            .get()
            .pipe(Effect.orDie)
        : undefined
      if (input.beforeMessageID && !anchor) return { items: [], more: false } satisfies MessagePage
      const before = anchor
        ? or(
            lt(MessageTable.time_created, anchor.time),
            and(eq(MessageTable.time_created, anchor.time), lt(MessageTable.id, anchor.id)),
          )
        : undefined
      const rows = yield* readDb
        .select()
        .from(MessageTable)
        .where(before ? and(eq(MessageTable.session_id, input.sessionID), before) : eq(MessageTable.session_id, input.sessionID))
        .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
        .limit(limit + 1)
        .all()
        .pipe(Effect.orDie)
      const more = rows.length > limit
      const selected = (more ? rows.slice(0, limit) : rows).toReversed()
      if (selected.length === 0) return { items: [], more: false } satisfies MessagePage

      const ids = selected.map((row) => row.id)
      const partRows = yield* readDb
        .select({ messageID: PartTable.message_id, id: PartTable.id, text: PartTable.search_text })
        .from(PartTable)
        .where(inArray(PartTable.message_id, ids))
        .orderBy(PartTable.message_id, PartTable.id)
        .all()
        .pipe(Effect.orDie)
      const textByMessage = new Map<string, string[]>()
      for (const part of partRows) {
        if (!part.text) continue
        const list = textByMessage.get(part.messageID) ?? []
        list.push(part.text)
        textByMessage.set(part.messageID, list)
      }

      const items = selected.map((row) => {
        const info = row.data as {
          readonly role?: string
          readonly provenance?: {
            readonly owner: "user" | "host"
            readonly source: string
            readonly sourceMessageID?: string
            readonly ref?: string
            readonly lifetime?: "historical"
          }
          readonly time?: { readonly completed?: number }
        }
        const semantic = SessionTurnProvenance.semanticKindInfo(info)
        const provenance = SessionTurnProvenance.resolveInfo(info)
        const compact = truncateUtf8((textByMessage.get(row.id) ?? []).join("\n"), MAX_MESSAGE_TEXT_BYTES)
        return {
          id: row.id,
          role: info.role ?? "unknown",
          kind: semantic,
          ...(provenance
            ? {
                owner: provenance.owner,
                source: provenance.source,
                provenanceConfidence: provenance.confidence,
              }
            : {}),
          createdAt: row.time_created,
          ...(info.time?.completed ? { completedAt: info.time.completed } : {}),
          text: compact.text,
          truncated: compact.truncated,
        } satisfies MessageRow
      })
      const oldest = selected[0]
      return {
        items,
        more,
        ...(more && oldest ? { beforeMessageID: oldest.id } : {}),
      } satisfies MessagePage
    })

    return Service.of({
      list,
      get,
      children,
      childrenPage,
      search,
      recall,
      messages,
      read: (input) => withSearchReader((reader) => SessionSourceRead.read(reader, input)),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
