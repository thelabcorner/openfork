import type { Session as SDKSession, Message, Part } from "@opencode-ai/sdk/v2"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { Session } from "@/session/session"
import { MessageV2 } from "../../session/message-v2"
import { CliError, effectCmd } from "../effect-cmd"
import { Database } from "@opencode-ai/core/database/database"
import type { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { SessionTable, MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { SessionMessageUsageTable } from "@opencode-ai/core/session/usage-ledger.sql"
import { partSearchText } from "@opencode-ai/core/session/search-text"
import { contextPartFacts } from "@opencode-ai/core/session/context-part-facts"
import { SessionToolRecall } from "@opencode-ai/core/session/tool-recall"
import { SessionLegacyToolIndex } from "@opencode-ai/core/session/legacy-tool-index"
import { InstanceRef } from "@/effect/instance-ref"
import { ShareNext } from "@/share/share-next"
import { EOL } from "os"
import path from "path"
import { eq } from "drizzle-orm"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect, Schema } from "effect"
import type { InstanceContext } from "@/project/instance-context"

const decodeMessageInfo = Schema.decodeUnknownSync(SessionV1.Info)
const decodePart = Schema.decodeUnknownSync(SessionV1.Part)

const finite = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0

const tokenValues = (value: unknown) => {
  const tokens = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  const cache =
    typeof tokens.cache === "object" && tokens.cache !== null ? (tokens.cache as Record<string, unknown>) : {}
  return {
    input: finite(tokens.input),
    output: finite(tokens.output),
    reasoning: finite(tokens.reasoning),
    cacheRead: finite(cache.read),
    cacheWrite: finite(cache.write),
  }
}

/** Immutable per-message contribution used by the ledger and its aggregate. */
export function importedMessageUsage(message: SessionV1.WithParts) {
  if (message.info.role !== "assistant") return undefined
  const steps = message.parts.filter((part) => part.type === "step-finish")
  if (steps.length === 0) {
    return { cost: finite(message.info.cost), tokens: tokenValues(message.info.tokens), parts: 0 }
  }
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  let cost = 0
  for (const part of steps) {
    cost += finite(part.cost)
    const value = tokenValues(part.tokens)
    tokens.input += value.input
    tokens.output += value.output
    tokens.reasoning += value.reasoning
    tokens.cacheRead += value.cacheRead
    tokens.cacheWrite += value.cacheWrite
  }
  return { cost, tokens, parts: steps.length }
}

/**
 * Reconcile the imported aggregate with the same contribution rules the live
 * V1 projector uses: exact assistant cumulative cost, and step-finish token
 * sums with message-level tokens only for legacy messages that have no
 * step-finish Parts. Import is a direct table writer and never runs the
 * projector, so without this the new session could start with a stale cost.
 */
export function importedUsageTotals(messages: readonly SessionV1.WithParts[]) {
  let cost = 0
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  for (const message of messages) {
    const usage = importedMessageUsage(message)
    if (!usage) continue
    cost += usage.cost
    tokens.input += usage.tokens.input
    tokens.output += usage.tokens.output
    tokens.reasoning += usage.tokens.reasoning
    tokens.cacheRead += usage.tokens.cacheRead
    tokens.cacheWrite += usage.tokens.cacheWrite
  }
  return { cost, tokens }
}

/**
 * One imported V1 Part plus its search/tool projections commit together.
 * The caller supplies the destination session: an untrusted exported
 * sessionID never becomes the new durable owner by accident.
 */
export function importPartProjection(
  db: Database.Interface["db"],
  partInfo: SessionV1.Part,
  sessionID: SessionSchema.ID,
  timeCreated: number,
) {
  const { id: partId, sessionID: _s, messageID, ...partData } = partInfo
  return db.transaction((tx) => Effect.gen(function* () {
    const inserted = yield* tx.insert(PartTable).values({
      id: partId,
      message_id: messageID,
      session_id: sessionID,
      time_created: timeCreated,
      data: partData,
      context_compaction: partInfo.type === "compaction",
      context_opaque: false,
      ...contextPartFacts(partInfo),
      tool_identity_version: SessionLegacyToolIndex.VERSION,
      search_text: partSearchText(partInfo),
    }).onConflictDoNothing().returning({ id: PartTable.id }).get().pipe(Effect.orDie)
    if (!inserted) return false
    if (partInfo.type === "tool") {
      yield* SessionLegacyToolIndex.project(
        tx, { ...partInfo, sessionID },
      ).pipe(Effect.orDie)
      yield* SessionToolRecall.projectV1Part(
        tx, { ...partInfo, sessionID }, timeCreated,
      ).pipe(Effect.orDie)
    }
    return true
  }))
}

/** Discriminated union returned by the ShareNext API (GET /api/shares/:id/data) */
export type ShareData =
  | { type: "session"; data: SDKSession }
  | { type: "message"; data: Message }
  | { type: "part"; data: Part }
  | { type: "session_diff"; data: unknown }
  | { type: "model"; data: unknown }

/** Extract share ID from a share URL like https://opncd.ai/share/abc123 */
export function parseShareUrl(url: string): string | null {
  const match = url.match(/^https?:\/\/[^/]+\/share\/([a-zA-Z0-9_-]+)$/)
  return match ? match[1] : null
}

export function shouldAttachShareAuthHeaders(shareUrl: string, accountBaseUrl: string): boolean {
  try {
    return new URL(shareUrl).origin === new URL(accountBaseUrl).origin
  } catch {
    return false
  }
}

export function formatImportFileError(file: string, error: FSUtil.Error) {
  if (error._tag === "PlatformError") {
    if (error.reason._tag === "NotFound") return `File not found: ${file}`
    if (error.reason._tag === "PermissionDenied") return `Failed to read file: Permission denied`
    return `Failed to read file: ${error.message}`
  }

  const detail = error.cause instanceof Error ? error.cause.message : error.message
  return `Invalid JSON in ${file}: ${detail}`
}

/**
 * Imported files/shares are data, not trusted Session producers. Preserve the
 * caller-owned compatibility bag while stripping host-owned aggregate identity
 * before the row crosses the durable Session boundary.
 */
export function sanitizeImportedSessionInfo(info: Session.Info): Session.Info {
  return {
    ...info,
    metadata: SessionMetadataOwnership.forPublicCreate(info.metadata),
  }
}

/**
 * Imports preserve historical authorship/presentation but never mint current
 * execution authority. Explicit rows keep their source/correlation for replay;
 * unstamped V1 rows are resolved once at this boundary and stamped so no later
 * consumer has to revive part-shape inference. Goal STATE is a materialized
 * projection of a Goal aggregate that import does not restore, so orphaned
 * state snapshots are omitted rather than fossilized as active conversation.
 */
export function sanitizeImportedMessage(input: SessionV1.WithParts): SessionV1.WithParts | undefined {
  if (input.info.role !== "user") return input
  if (SessionTurnProvenance.hasStateSemanticsTurn(input)) return undefined
  const resolved = SessionTurnProvenance.resolve(input)
  if (!resolved) return input
  const { confidence: _, ...provenance } = resolved
  return {
    ...input,
    info: {
      ...input.info,
      provenance: { ...provenance, lifetime: "historical" },
    },
  }
}

/**
 * Transform ShareNext API response (flat array) into the nested structure for local file storage.
 *
 * The API returns a flat array: [session, message, message, part, part, ...]
 * Local storage expects: { info: session, messages: [{ info: message, parts: [part, ...] }, ...] }
 *
 * This groups parts by their messageID to reconstruct the hierarchy before writing to disk.
 */
export function transformShareData(shareData: ShareData[]): {
  info: SDKSession
  messages: Array<{ info: Message; parts: Part[] }>
} | null {
  const sessionItem = shareData.find((d) => d.type === "session")
  if (!sessionItem) return null

  const messageMap = new Map<string, Message>()
  const partMap = new Map<string, Part[]>()

  for (const item of shareData) {
    if (item.type === "message") {
      messageMap.set(item.data.id, item.data)
    } else if (item.type === "part") {
      if (!partMap.has(item.data.messageID)) {
        partMap.set(item.data.messageID, [])
      }
      partMap.get(item.data.messageID)!.push(item.data)
    }
  }

  if (messageMap.size === 0) return null

  return {
    info: sessionItem.data,
    messages: Array.from(messageMap.values()).map((msg) => ({
      info: msg,
      parts: partMap.get(msg.id) ?? [],
    })),
  }
}

type ExportData = { info: SDKSession; messages: Array<{ info: Message; parts: Part[] }> }

export const ImportCommand = effectCmd({
  command: "import <file>",
  describe: "import session data from JSON file or URL",
  builder: (yargs) =>
    yargs.positional("file", {
      describe: "path to JSON file or share URL",
      type: "string",
      demandOption: true,
    }),
  handler: Effect.fn("Cli.import")(function* (args) {
    const ctx = yield* InstanceRef
    if (!ctx) return yield* Effect.die("InstanceRef not provided")
    return yield* runImport(args.file, ctx)
  }),
})

const runImport = Effect.fn("Cli.import.body")(function* (file: string, ctx: InstanceContext) {
  const share = yield* ShareNext.Service
  const fs = yield* FSUtil.Service
  const { db } = yield* Database.Service

  let exportData: ExportData | undefined

  const isUrl = file.startsWith("http://") || file.startsWith("https://")

  if (isUrl) {
    const slug = parseShareUrl(file)
    if (!slug) {
      const baseUrl = yield* Effect.orDie(share.url())
      process.stdout.write(`Invalid URL format. Expected: ${baseUrl}/share/<slug>`)
      process.stdout.write(EOL)
      return
    }

    const baseUrl = new URL(file).origin
    const req = yield* Effect.orDie(share.request())
    const headers = shouldAttachShareAuthHeaders(file, req.baseUrl) ? req.headers : {}

    const tryFetch = (url: string) =>
      Effect.tryPromise({
        try: () => fetch(url, { headers }),
        catch: (e) =>
          new CliError({
            message: `Failed to fetch share data: ${e instanceof Error ? e.message : String(e)}`,
          }),
      })

    const dataPath = req.api.data(slug)
    let response = yield* tryFetch(`${baseUrl}${dataPath}`)

    if (!response.ok && dataPath !== `/api/share/${slug}/data`) {
      response = yield* tryFetch(`${baseUrl}/api/share/${slug}/data`)
    }

    if (!response.ok) {
      process.stdout.write(`Failed to fetch share data: ${response.statusText}`)
      process.stdout.write(EOL)
      return
    }

    const shareData = yield* Effect.tryPromise({
      try: () => response.json() as Promise<ShareData[]>,
      catch: () => new CliError({ message: "Share data was not valid JSON" }),
    })
    const transformed = transformShareData(shareData)

    if (!transformed) {
      process.stdout.write(`Share not found or empty: ${slug}`)
      process.stdout.write(EOL)
      return
    }

    exportData = transformed
  } else {
    exportData = (yield* fs
      .readJson(file)
      .pipe(Effect.mapError((error) => new CliError({ message: formatImportFileError(file, error) })))) as ExportData
  }

  if (!exportData) {
    process.stdout.write(`Failed to read session data`)
    process.stdout.write(EOL)
    return
  }

  const info = sanitizeImportedSessionInfo(Schema.decodeUnknownSync(Session.Info)({
    ...exportData.info,
    projectID: ctx.project.id,
    directory: ctx.directory,
    path: path.relative(path.resolve(ctx.worktree), ctx.directory).replaceAll("\\", "/"),
  }) as Session.Info)
  const row = Session.toRow(info)
  yield* db
    .insert(SessionTable)
    .values(row)
    .onConflictDoUpdate({
      target: SessionTable.id,
      set: { project_id: row.project_id, directory: row.directory, path: row.path },
    })
    .run()
    .pipe(Effect.orDie)

  const imported: SessionV1.WithParts[] = []
  for (const msg of exportData.messages) {
    const decoded = sanitizeImportedMessage({
      info: decodeMessageInfo(msg.info) as SessionV1.Info,
      parts: msg.parts.map((part) => decodePart(part) as SessionV1.Part),
    })
    if (!decoded) continue
    imported.push(decoded)
    const msgInfo = decoded.info
    const { id, sessionID: _, ...msgData } = msgInfo
    yield* db
      .insert(MessageTable)
      .values({
        id,
        session_id: row.id,
        time_created: msgInfo.time?.created ?? Date.now(),
          data: msgData as never,
          // Imported messages are already decoded V1 records. Write the same
          // compatibility fact as the live projector instead of forcing every
          // imported transcript through the historical JSON fallback.
          context_summary: msgInfo.role === "assistant" && msgInfo.summary === true,
          context_opaque: false,
          recovery_state: msgInfo.role === "user"
            ? "user"
            : msgInfo.time.completed === undefined
              ? "assistant_open"
              : "assistant_closed",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    for (const partInfo of decoded.parts) {
      yield* importPartProjection(db, partInfo, row.id, msgInfo.time?.created ?? Date.now()).pipe(Effect.orDie)
    }

    const ledger = importedMessageUsage(decoded)
    if (ledger) {
      yield* db
        .insert(SessionMessageUsageTable)
        .values({
          message_id: id,
          session_id: row.id,
          cost: ledger.cost,
          tokens_input: ledger.tokens.input,
          tokens_output: ledger.tokens.output,
          tokens_reasoning: ledger.tokens.reasoning,
          tokens_cache_read: ledger.tokens.cacheRead,
          tokens_cache_write: ledger.tokens.cacheWrite,
          parts: ledger.parts,
        })
        .onConflictDoUpdate({
          target: SessionMessageUsageTable.message_id,
          set: {
            cost: ledger.cost,
            tokens_input: ledger.tokens.input,
            tokens_output: ledger.tokens.output,
            tokens_reasoning: ledger.tokens.reasoning,
            tokens_cache_read: ledger.tokens.cacheRead,
            tokens_cache_write: ledger.tokens.cacheWrite,
            parts: ledger.parts,
          },
        })
        .run()
        .pipe(Effect.orDie)
    }
  }

  // Import bypasses the event projector. Re-derive the exact aggregate from
  // the imported transcript instead of trusting a potentially stale export.
  const usage = importedUsageTotals(imported)
  yield* db
    .update(SessionTable)
    .set({
      cost: usage.cost,
      tokens_input: usage.tokens.input,
      tokens_output: usage.tokens.output,
      tokens_reasoning: usage.tokens.reasoning,
      tokens_cache_read: usage.tokens.cacheRead,
      tokens_cache_write: usage.tokens.cacheWrite,
    })
    .where(eq(SessionTable.id, row.id))
    .run()
    .pipe(Effect.orDie)

  process.stdout.write(`Imported session: ${exportData.info.id}`)
  process.stdout.write(EOL)
})
