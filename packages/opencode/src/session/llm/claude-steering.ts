// Read-only mid-turn user-message handoff for the first-party Claude runtime.
//
// V1 Session streaming does not expose a live user-message channel while a
// provider request is running. A concurrent user prompt is, however, already
// durably committed as a normal V1 user message by SessionPrompt. The Claude
// adapter can therefore observe that existing store without inventing a new
// event pipe: it re-reads only messages newer than its request snapshot and
// forwards the exact text as an SDK `user` message with `priority: "next"`.
//
// This module never publishes, promotes, mutates, or executes a Session input.
// It only projects already-durable, genuine-user, text-only turns whose agent
// and model still match the running request. Anything that could change route,
// agent authority, attachments, or tool policy is left to the normal
// safe-boundary provider cycle.

import { and, asc, eq, gte, inArray } from "drizzle-orm"
import { Effect, Exit } from "effect"
import type { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import type { ClaudeSteeringMessage, ClaudeSteeringSource } from "./claude-runtime"

const DEFAULT_LIMIT = 4
const DEFAULT_MAX_TEXT_CHARS = 32_000
const MAX_SCAN = 32

export interface DurableUserSteeringInput {
  readonly db: Database.Interface["db"]
  readonly sessionID: string
  /** Inclusive physical timestamp of the provider request snapshot. */
  readonly after: number
  readonly agent: string
  readonly providerID: string
  readonly modelID: string
  /** User messages already present in the provider request snapshot. */
  readonly seen?: ReadonlySet<string>
  readonly limit?: number
  readonly maxTextChars?: number
}

export interface SteeringSelectionInput {
  readonly rows: readonly { readonly id: string; readonly data: SessionV1.Info }[]
  readonly partsByMessage: ReadonlyMap<string, readonly SessionV1.Part[]>
  readonly seen?: ReadonlySet<string>
  readonly limit: number
  readonly agent: string
  readonly providerID: string
  readonly modelID: string
  readonly maxTextChars?: number
}

function visiblePromptText(parts: readonly SessionV1.Part[]): string | undefined {
  let text = ""
  for (const part of parts) {
    if (part.type === "text") {
      if (part.synthetic || part.ignored) continue
      text += part.text
      continue
    }
    // A file/agent/subtask/compaction part changes attachment, authority, or
    // tool semantics. Do not silently degrade it to bare text mid-turn.
    return undefined
  }
  const trimmed = text.trim()
  return trimmed || undefined
}

/**
 * Pure selection over already-read rows. Exported for deterministic tests.
 *
 * Only a genuine user-owned turn with the same agent/model and text-only
 * content is eligible. Host/synthetic/state turns, route changes, attachments,
 * and tool-policy overrides stay on the normal provider-cycle boundary.
 */
export function selectMidTurnSteering(input: SteeringSelectionInput): ClaudeSteeringMessage[] {
  const seen = input.seen ?? new Set<string>()
  const maxTextChars = input.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS
  const selected: ClaudeSteeringMessage[] = []
  for (const row of input.rows) {
    if (selected.length >= input.limit) break
    if (seen.has(row.id)) continue
    const info = row.data
    if (info.role !== "user") continue
    if (!SessionTurnProvenance.isSemanticUserInfo(info)) continue
    if (info.agent !== input.agent) continue
    if (String(info.model.providerID) !== input.providerID) continue
    if (String(info.model.modelID) !== input.modelID) continue
    if (info.system) continue
    if (info.format) continue
    if (info.tools && Object.keys(info.tools).length > 0) continue
    const text = visiblePromptText(input.partsByMessage.get(row.id) ?? [])
    if (!text || text.length > maxTextChars) continue
    selected.push({ id: row.id, text })
  }
  return selected
}

function readSteering(
  input: DurableUserSteeringInput,
  seen: ReadonlySet<string>,
): Effect.Effect<readonly ClaudeSteeringMessage[]> {
  const limit = Math.max(1, Math.min(input.limit ?? DEFAULT_LIMIT, DEFAULT_LIMIT))
  return Effect.gen(function* () {
    const rows = yield* input.db
      .select({ id: MessageTable.id, data: MessageTable.data })
      .from(MessageTable)
      .where(
        and(
          eq(MessageTable.session_id, input.sessionID as never),
          gte(MessageTable.time_created, input.after),
        ),
      )
      .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
      .limit(Math.max(limit * 4, MAX_SCAN))
      .all()
      .pipe(Effect.orDie)
    const candidates = rows.filter((row) => !seen.has(String(row.id)))
    if (candidates.length === 0) return []
    const ids = candidates.map((row) => row.id)
    const parts = yield* input.db
      .select({ id: PartTable.id, messageID: PartTable.message_id, data: PartTable.data })
      .from(PartTable)
      .where(
        and(
          eq(PartTable.session_id, input.sessionID as never),
          inArray(PartTable.message_id, ids as never[]),
        ),
      )
      .orderBy(asc(PartTable.message_id), asc(PartTable.id))
      .all()
      .pipe(Effect.orDie)
    const partsByMessage = new Map<string, SessionV1.Part[]>()
    for (const part of parts) {
      const id = String(part.messageID)
      const bucket = partsByMessage.get(id)
      const hydrated = { ...part.data, id: part.id, sessionID: input.sessionID, messageID: part.messageID } as SessionV1.Part
      if (bucket) bucket.push(hydrated)
      else partsByMessage.set(id, [hydrated])
    }
    return selectMidTurnSteering({
      rows: candidates.map((row) => ({
        id: String(row.id),
        data: { ...row.data, id: row.id, sessionID: input.sessionID } as SessionV1.Info,
      })),
      partsByMessage,
      seen,
      limit,
      agent: input.agent,
      providerID: input.providerID,
      modelID: input.modelID,
      maxTextChars: input.maxTextChars,
    })
  })
}

/**
 * Build an explicit read-only handoff for one Claude turn. `seen` starts with
 * the provider snapshot's user-message ids; every message is returned at most
 * once per source so concurrent tool settlements cannot duplicate it.
 */
export function createDurableUserSteeringSource(input: DurableUserSteeringInput): ClaudeSteeringSource {
  const seen = new Set(input.seen ?? [])
  // Parallel tool-settlement callbacks may poll at once. Serialize both the
  // durable read and the seen-set update so two polls cannot claim one message.
  let tail: Promise<void> = Promise.resolve()
  return {
    read({ signal }) {
      const next = tail.then(async () => {
        if (signal.aborted) return []
        const exit = await Effect.runPromise(Effect.exit(readSteering(input, seen)))
        if (Exit.isFailure(exit)) return []
        const fresh = exit.value.filter((message) => !seen.has(message.id))
        for (const message of fresh) seen.add(message.id)
        return fresh
      })
      tail = next.then(() => undefined, () => undefined)
      return next
    },
  }
}

export * as ClaudeSteering from "./claude-steering"
