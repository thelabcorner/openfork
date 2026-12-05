import type { Message, Part, PermissionRequest, QuestionRequest, SessionStatus, Todo } from "@opencode-ai/sdk/v2/client"
import type { FileDiffInfo } from "@opencode-ai/client/promise"
import type { SessionMessageInfo } from "@/utils/session-message-info"

export const SESSION_CACHE_LIMIT = 40
// Approximate retained JS heap for background session caches. Strings are
// counted as UTF-16 (2 bytes/code unit), which intentionally treats base64
// media as expensive. Active/protected sessions are never evicted just to meet
// this budget, but their known bytes still count so idle caches are shed first.
export const SESSION_CACHE_BYTE_LIMIT = 128 * 1024 * 1024

type SessionCache = {
  session_status: Record<string, SessionStatus | undefined>
  session_diff: Record<string, FileDiffInfo[] | undefined>
  todo: Record<string, Todo[] | undefined>
  message: Record<string, Message[] | undefined>
  session_message: Record<string, SessionMessageInfo[] | undefined>
  message_window?: Record<
    string,
    { omittedContentItems: number; truncatedStrings: number; error?: string } | undefined
  >
  part: Record<string, Part[] | undefined>
  permission: Record<string, PermissionRequest[] | undefined>
  question: Record<string, QuestionRequest[] | undefined>
  part_text_accum_delta: Record<string, string | undefined>
}

function roughValueBytes(value: unknown, seen: Set<object>): number {
  if (value === null || value === undefined) return 0
  if (typeof value === "string") return 16 + value.length * 2
  if (typeof value === "number" || typeof value === "bigint") return 8
  if (typeof value === "boolean") return 4
  if (typeof value !== "object") return 0
  if (seen.has(value)) return 0
  seen.add(value)

  if (Array.isArray(value)) {
    let bytes = 24 + value.length * 8
    for (const item of value) bytes += roughValueBytes(item, seen)
    return bytes
  }

  let bytes = 32
  for (const [key, item] of Object.entries(value)) {
    bytes += 16 + key.length * 2 + roughValueBytes(item, seen)
  }
  return bytes
}

/**
 * Approximate the retained bytes of one session status record. Status changes
 * are lifecycle events, so the owning cache can patch its incremental byte
 * aggregate by this delta without re-walking a hydrated message history.
 */
export function estimateSessionStatusBytes(status: SessionStatus | undefined) {
  return roughValueBytes(status, new Set())
}

/**
 * Approximate the bytes added by one fetched page on top of an established
 * session weight. Shared session-level array headers are already counted there,
 * so only new slots and genuinely new part/window values are additive.
 */
export function estimateSessionPageBytes(input: {
  messages: readonly unknown[]
  source?: readonly unknown[]
  parts?: Readonly<Record<string, readonly unknown[] | undefined>>
  partTextDelta?: Readonly<Record<string, unknown>>
  windows?: Readonly<Record<string, unknown>>
}) {
  const seen = new Set<object>()
  let bytes = 0
  for (const message of input.messages) bytes += 8 + roughValueBytes(message, seen)
  for (const message of input.source ?? []) bytes += 8 + roughValueBytes(message, seen)
  for (const [messageID, parts] of Object.entries(input.parts ?? {})) {
    if (!parts) continue
    bytes += 24 + parts.length * 8 + roughValueBytes(input.windows?.[messageID], seen)
    for (const part of parts) {
      bytes += roughValueBytes(part, seen)
      const id = part && typeof part === "object" && "id" in part ? (part as { id?: unknown }).id : undefined
      if (typeof id === "string") bytes += roughValueBytes(input.partTextDelta?.[id], seen)
    }
  }
  return bytes
}

/**
 * Approximate one session's retained renderer cache without serializing it.
 * Called at background/cache lifecycle boundaries, never for each stream delta.
 */
export function estimateSessionCacheBytes(store: SessionCache, sessionID: string) {
  const seen = new Set<object>()
  let bytes = 0
  bytes += roughValueBytes(store.session_status[sessionID], seen)
  bytes += roughValueBytes(store.session_diff[sessionID], seen)
  bytes += roughValueBytes(store.todo[sessionID], seen)
  bytes += roughValueBytes(store.message[sessionID], seen)
  bytes += roughValueBytes(store.session_message[sessionID], seen)
  bytes += roughValueBytes(store.permission[sessionID], seen)
  bytes += roughValueBytes(store.question[sessionID], seen)

  const messageIDs = new Set<string>()
  for (const message of store.message[sessionID] ?? []) if (message) messageIDs.add(message.id)
  for (const message of store.session_message[sessionID] ?? []) if (message) messageIDs.add(message.id)
  if (messageIDs.size > 0) {
    for (const messageID of messageIDs) bytes += roughValueBytes(store.message_window?.[messageID], seen)
    // The part cache is keyed by message ID. Walk this session's known messages
    // instead of scanning every cached part array and checking its owner. This
    // estimator runs at timeline release and background-prefetch boundaries,
    // so a global scan here made ordinary tab changes scale with all cached
    // history across every session.
    for (const messageID of messageIDs) {
      const parts = store.part[messageID]
      if (!parts) continue
      bytes += roughValueBytes(parts, seen)
      for (const part of parts) if (part) bytes += roughValueBytes(store.part_text_accum_delta[part.id], seen)
    }
  } else {
    // Preserve accounting for orphaned part entries when the session's message
    // index has already been evicted or has not been populated yet.
    for (const parts of Object.values(store.part)) {
      if (!parts?.some((part) => part.sessionID === sessionID)) continue
      bytes += roughValueBytes(parts, seen)
      for (const part of parts) bytes += roughValueBytes(store.part_text_accum_delta[part.id], seen)
    }
  }
  return bytes
}

export function dropSessionCaches(store: SessionCache, sessionIDs: Iterable<string>) {
  const stale = new Set(Array.from(sessionIDs).filter(Boolean))
  if (stale.size === 0) return

  // Fast path: evict only the parts owned by the sessions being dropped, keyed
  // via each session's own message list. Scanning every key in store.part here
  // would be O(all cached messages across every session visited this run),
  // which turned an occasional cache trim into a full-store sweep on every tab
  // sync once SESSION_CACHE_LIMIT was exceeded.
  //
  // Orphan path: a session whose message list is already gone cannot be walked,
  // so its parts and text accumulators would stay in the store for the life of
  // the process. Those sessions are collected here and resolved by a single
  // pass over store.part, which runs only when such a session is present — so
  // the common trim keeps its cheap message-walk.
  const orphan = new Set<string>()
  for (const sessionID of stale) {
    const messageIDs = new Set([
      ...(store.message[sessionID] ?? []).map((message) => message.id),
      ...(store.session_message[sessionID] ?? []).map((message) => message.id),
    ])
    if (messageIDs.size === 0) {
      orphan.add(sessionID)
      continue
    }
    for (const messageID of messageIDs) {
      delete store.message_window?.[messageID]
      const parts = store.part[messageID]
      if (!parts) continue
      for (const part of parts) {
        delete store.part_text_accum_delta[part.id]
      }
      delete store.part[messageID]
    }
  }

  if (orphan.size > 0) {
    // Object.entries snapshots the key list, so deleting during the loop is safe.
    for (const [messageID, parts] of Object.entries(store.part)) {
      if (!parts || parts.length === 0) continue
      // Parts carry their own sessionID, so ownership does not depend on the
      // message list still being present.
      const owner = parts.find((part) => !!part?.sessionID)?.sessionID
      if (!owner || !orphan.has(owner)) continue
      delete store.message_window?.[messageID]
      for (const part of parts) {
        delete store.part_text_accum_delta[part.id]
      }
      delete store.part[messageID]
    }
  }

  for (const sessionID of stale) {
    delete store.message[sessionID]
    delete store.todo[sessionID]
    delete store.session_message[sessionID]
    delete store.session_diff[sessionID]
    delete store.session_status[sessionID]
    delete store.permission[sessionID]
    delete store.question[sessionID]
  }
}

export function pickSessionCacheEvictions(input: {
  seen: Set<string>
  keep: string
  limit: number
  preserve?: Iterable<string>
  weights?: ReadonlyMap<string, number>
  maxBytes?: number
  /** Precomputed sum of `weights` for `seen`; avoids a second O(seen) walk on the hot path. */
  retainedBytes?: number
}) {
  const stale: string[] = []
  const keep = new Set([input.keep, ...Array.from(input.preserve ?? [])])
  if (input.seen.has(input.keep)) input.seen.delete(input.keep)
  input.seen.add(input.keep)
  let retainedBytes = input.retainedBytes ?? 0
  if (input.retainedBytes === undefined && input.weights && input.maxBytes !== undefined) {
    for (const id of input.seen) retainedBytes += input.weights.get(id) ?? 0
  }
  for (const id of input.seen) {
    const overCount = input.seen.size - stale.length > input.limit
    const overBytes = input.maxBytes !== undefined && retainedBytes > input.maxBytes
    if (!overCount && !overBytes) break
    if (keep.has(id)) continue
    stale.push(id)
    retainedBytes -= input.weights?.get(id) ?? 0
  }
  for (const id of stale) {
    input.seen.delete(id)
  }
  return stale
}
