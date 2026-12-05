import { Binary } from "@opencode-ai/core/util/binary"
import { retry } from "@opencode-ai/core/util/retry"
import type { OpenCodeEvent, SessionApi } from "@opencode-ai/client/promise"
import type * as SessionEvent from "@opencode-ai/schema/session-event"
import type {
  Message,
  OpencodeClient,
  Part,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
  Todo,
} from "@opencode-ai/sdk/v2/client"
import type { FileDiffInfo } from "@opencode-ai/client/promise"
import type { SessionMessageInfo } from "@/utils/session-message-info"
import { hasSessionMessageStateSemantics } from "@/utils/session-message-info"
import { batch, createSignal } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { message as cleanMessage } from "@/utils/diffs"
import { sessionNotFoundError } from "@/utils/server-errors"
import { sessionStatusIsWorking } from "@/utils/session-status"
import { rootSession } from "@/utils/session-route"
import { normalizeSessionInfo } from "@/utils/session"
import {
  createServerRequestScheduler,
  type ServerRequestPriority,
  type ServerRequestScheduler,
} from "@/utils/server-request-scheduler"
import {
  compareMessages,
  isConversationParentMessage,
  userTurnPresentation,
  messageKey,
  createSessionMessageNormalizer,
  normalizeSessionAssistantContentPart,
  normalizeSessionMessages,
} from "@/utils/session-message"
import {
  dropSessionCaches,
  estimateSessionCacheBytes,
  estimateSessionPageBytes,
  estimateSessionStatusBytes,
  pickSessionCacheEvictions,
  SESSION_CACHE_BYTE_LIMIT,
  SESSION_CACHE_LIMIT,
} from "./global-sync/session-cache"
import { createV2SessionReducer, type V2SessionReduction } from "./server-session-v2-reducer"
import type { ServerApi } from "@/utils/server"
import { isSessionStreamContentEvent } from "@/utils/session-stream-content"
import { appendRunningToolOutput } from "@/utils/tool-output-preview"
import { applyPartDelta } from "./session-part-delta"

type MessageApi = ServerApi["message"]
type SessionStreamEvent = OpenCodeEvent | typeof SessionEvent.All.Encoded
export type SessionStructureOperation =
  | { kind: "append"; message: SessionMessageInfo; messages?: Message[] }
  | { kind: "reset" }
export type SessionStructureChange = { revision: number; operation: SessionStructureOperation }

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const SKIP_PARTS = new Set(["patch", "step-start", "step-finish"])
const initialMessagePageSize = 20
const historyMessagePageSize = 200
const sessionInfoLimit = 2_048
const emptyIDs: ReadonlySet<string> = new Set()

/** Map whose membership changes invalidate an external derived revision. */
class TrackedMap<K, V> extends Map<K, V> {
  constructor(private readonly onChange: () => void) {
    super()
  }

  override set(key: K, value: V) {
    super.set(key, value)
    this.onChange()
    return this
  }

  override delete(key: K) {
    const removed = super.delete(key)
    if (removed) this.onChange()
    return removed
  }
}

async function mapAsyncLimited<A, B>(
  items: readonly A[],
  fn: (item: A, index: number) => Promise<B>,
  concurrency = 8,
): Promise<B[]> {
  const results: B[] = []
  results.length = items.length
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

function turnRootBoundary(source: readonly SessionMessageInfo[]) {
  return source.find(
    (message) =>
      !hasSessionMessageStateSemantics(message) &&
      (message.type === "user" ||
      message.type === "shell" ||
      message.type === "assistant" ||
      (message.type === "synthetic" && message.text.trim())),
  )
}

type OptimisticItem = {
  message: Message
  parts: Part[]
  confirmedParts?: Part[]
  confirmedMessage?: boolean
}

type MessagePage = {
  session: Message[]
  part: { id: string; part: Part[] }[]
  windowed?: { messageID: string; omittedContentItems: number; truncatedStrings: number }[]
  source?: SessionMessageInfo[]
  sourceMode?: "latest" | "older"
  projectSource?: boolean
  cursor?: string
  complete: boolean
}

function legacyMessageSource(items: { info: Message; parts: Part[] }[]): SessionMessageInfo[] {
  return items
    .slice()
    .sort((a, b) => compareMessages(a.info, b.info))
    .map((item) => {
      if (item.info.role === "user") {
        const text = item.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        if (userTurnPresentation(item.info) !== "user") {
          return {
            id: item.info.id,
            type: "synthetic" as const,
            text,
            provenance: item.info.provenance,
            time: item.info.time,
          }
        }
        return {
          id: item.info.id,
          type: "user" as const,
          text,
          provenance: item.info.provenance,
          time: item.info.time,
        }
      }
      return {
        id: item.info.id,
        type: "assistant" as const,
        agent: item.info.agent ?? item.info.mode,
        model: { id: item.info.modelID, providerID: item.info.providerID, variant: item.info.variant },
        content: [],
        time: item.info.time,
      }
    })
}

function readWindowedMessages(headers: Headers) {
  const value = headers.get("x-windowed-messages")
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((item): NonNullable<MessagePage["windowed"]> =>
      item &&
      typeof item.messageID === "string" &&
      typeof item.omittedParts === "number" &&
      item.omittedParts > 0
        ? [{ messageID: item.messageID, omittedContentItems: item.omittedParts, truncatedStrings: 0 }]
        : [],
    )
  } catch {
    return []
  }
}

// Most markers describe the current HTTP attempt; deltaParts persists non-durable stream state across retries.
type MessageLoadState = {
  touchedMessages: Set<string>
  removedMessages: Set<string>
  retainedMessages: Set<string>
  touchedParts: Map<string, Set<string>>
  deltaParts: Map<string, Set<string>>
  carriedDeltaParts: Map<string, Set<string>>
  removedParts: Map<string, Set<string>>
  optimisticParts: Map<string, Set<string>>
  orphanParents: Set<string>
  clearedMessageParts: Set<string>
  touchedSource: Set<string>
}

const MAX_ONE_SHOT_MESSAGE_RECOVERY_ITEMS = 8

type MessageLoadBaseline = Pick<
  MessageLoadState,
  "touchedMessages" | "retainedMessages" | "touchedParts" | "clearedMessageParts"
>

function mergeOptimisticPage(page: MessagePage, items: OptimisticItem[]) {
  if (items.length === 0) return { ...page, observed: [] as { messageID: string; parts: Part[] }[] }
  const session = [...page.session]
  const part = new Map(page.part.map((item) => [item.id, item.part]))
  const observed: { messageID: string; parts: Part[] }[] = []
  for (const item of items) {
    const result = Binary.search(session, messageKey(item.message), messageKey)
    const found = result.found
    if (!found) session.splice(result.index, 0, item.message)
    const current = part.get(item.message.id)
    const confirmed = found ? item.parts.filter((part) => current?.some((value) => value.id === part.id)) : []
    if (found) observed.push({ messageID: item.message.id, parts: confirmed })
    part.set(
      item.message.id,
      merge(
        found ? (current ?? []) : merge(item.confirmedParts ?? [], current ?? []),
        item.parts.filter((part) => !confirmed.includes(part)),
      ),
    )
  }
  return {
    ...page,
    session,
    part: [...part.entries()].sort((a, b) => cmp(a[0], b[0])).map(([id, parts]) => ({ id, part: parts })),
    observed,
  }
}

function runInflight(map: Map<string, Promise<void>>, key: string, task: () => Promise<void>) {
  const pending = map.get(key)
  if (pending) return pending
  const promise = task().finally(() => {
    if (map.get(key) === promise) map.delete(key)
  })
  map.set(key, promise)
  return promise
}

function merge<T extends { id: string }>(a: readonly T[], b: readonly T[]) {
  const items = new Map(a.map((item) => [item.id, item] as const))
  for (const item of b) items.set(item.id, item)
  return [...items.values()].sort((x, y) => cmp(x.id, y.id))
}

function reconcileFetched<T extends { id: string }>(
  fetched: T[],
  current: readonly T[],
  options: {
    touched?: ReadonlySet<string>
    retained?: ReadonlySet<string>
    removed?: ReadonlySet<string>
    preserveUnfetched?: boolean | ((item: T) => boolean)
    compare?: (a: T, b: T) => number
  } = {},
) {
  const result = new Map(fetched.map((item) => [item.id, item]))
  const live = new Map(current.map((item) => [item.id, item]))
  if (options.preserveUnfetched) {
    for (const item of current) {
      if (!result.has(item.id) && (options.preserveUnfetched === true || options.preserveUnfetched(item)))
        result.set(item.id, item)
    }
  }
  for (const id of options.retained ?? emptyIDs) {
    if (result.has(id)) continue
    const item = live.get(id)
    if (item) result.set(id, item)
  }
  // Events observed while the request is pending are the freshest client state for those identities.
  for (const id of options.touched ?? emptyIDs) {
    const item = live.get(id)
    if (item) result.set(id, item)
    if (!item) result.delete(id)
  }
  for (const id of options.removed ?? emptyIDs) result.delete(id)
  const items = [...result.values()]
  return options.compare ? items.sort(options.compare) : items
}

type ServerSessionOptions = {
  retry?: typeof retry
  protocol?: Promise<"v1" | "v2">
  requests?: ServerRequestScheduler
  getSessionInfo?: (sessionID: string) => Promise<Session>
  onStreamInterestChanged?: (sessions: readonly string[]) => void
}

export function createServerSession(
  client: OpencodeClient,
  sessionApiOrOptions?: SessionApi | ServerSessionOptions,
  messageApi?: MessageApi,
  currentOptions?: ServerSessionOptions,
) {
  const sessionApi = messageApi ? (sessionApiOrOptions as SessionApi) : undefined
  const options = messageApi ? currentOptions : (sessionApiOrOptions as ServerSessionOptions | undefined)
  const requestScheduler =
    options?.requests ?? createServerRequestScheduler({ concurrency: 4, backgroundConcurrency: 2, criticalReserve: 1 })
  const requestLane = (sessionID: string) => `session:${sessionID}`
  const scheduleRequest = <T>(
    sessionID: string,
    priority: ServerRequestPriority,
    kind: string,
    run: () => Promise<T>,
  ) => requestScheduler.schedule(priority, run, { key: requestLane(sessionID), kind })
  const promoteSessionRequests = (sessionID: string, priority: ServerRequestPriority) =>
    requestScheduler.promote(requestLane(sessionID), priority)
  const [data, setData] = createStore({
    info: {} as Record<string, Session | undefined>,
    session_status: {} as Record<string, SessionStatus>,
    session_diff: {} as Record<string, FileDiffInfo[]>,
    todo: {} as Record<string, Todo[]>,
    permission: {} as Record<string, PermissionRequest[]>,
    question: {} as Record<string, QuestionRequest[]>,
    message: {} as Record<string, Message[]>,
    session_message: {} as Record<string, SessionMessageInfo[]>,
    message_window: {} as Record<
      string,
      { omittedContentItems: number; truncatedStrings: number; error?: string } | undefined
    >,
    part: {} as Record<string, Part[]>,
    part_text_accum_delta: {} as Record<string, string>,
    // Durable paused sidecar: derived from session.next.paused/resumed events (V2),
    // info.pausedAt on session.updated/get (V1), and session.active seeding. Never
    // derived from !session_working — a paused session is NOT working and must not
    // flip through a spinner state.
    paused: {} as Record<string, boolean>,
    session_working(id: string) {
      const type = this.session_status[id]?.type
      return sessionStatusIsWorking(type) && this.paused[id] !== true
    },
    session_paused(id: string) {
      return this.paused[id] === true
    },
  })
  // Cache-pressure bookkeeping. touch() runs for every stream event, so the
  // retained-byte aggregate and the protection revision are maintained
  // incrementally instead of rescanning every retained session per delta.
  let pressureVersion = 0
  let saturatedPressureVersion = -1
  let pressurePasses = 0
  const invalidatePressure = () => {
    pressureVersion++
  }
  const requests = new TrackedMap<string, Promise<Session>>(invalidatePressure)
  const inflight = new TrackedMap<string, Promise<void>>(invalidatePressure)
  const inflightTodo = new TrackedMap<string, Promise<void>>(invalidatePressure)
  const optimistic = new TrackedMap<string, Map<string, OptimisticItem>>(invalidatePressure)
  const v2 = createV2SessionReducer()
  const v2Normalizers = new Map<string, ReturnType<typeof createSessionMessageNormalizer>>()
  const legacySourceIDs = new Map<string, Set<string>>()
  const structureSignals = new Map<
    string,
    { get: () => SessionStructureChange; set: (next: SessionStructureChange) => SessionStructureChange }
  >()
  const publishStructureChange = (sessionID: string, operation: SessionStructureOperation) => {
    const signal = structureSignals.get(sessionID)
    if (!signal) return
    signal.set({ revision: signal.get().revision + 1, operation })
  }
  const structureChange = (sessionID: string) => {
    let signal = structureSignals.get(sessionID)
    if (!signal) {
      const [get, set] = createSignal<SessionStructureChange>({ revision: 0, operation: { kind: "reset" } })
      signal = { get, set }
      while (structureSignals.size >= SESSION_CACHE_LIMIT) {
        const oldest = structureSignals.keys().next().value
        if (oldest === undefined) break
        structureSignals.delete(oldest)
      }
    }
    structureSignals.delete(sessionID)
    structureSignals.set(sessionID, signal)
    return signal.get
  }
  const messageLoads = new TrackedMap<string, MessageLoadState>(invalidatePressure)
  const pendingParts = new Map<string, Map<string, Set<string>>>()
  const timelineContentLoads = new Map<string, { controller: AbortController; pending: Promise<void> }>()
  const timelineRecoveryChanges = new Map<string, { owners: Set<string>; parts: Set<string>; removedMessages: Set<string> }>()
  const orphanParts = new Map<string, Set<string>>()
  const removedMessages = new Map<string, Set<string>>()
  const deltaBases = new Map<string, { base: string; sessionID: string }>()
  const suspended = new Set<string>()
  // Sessions whose timeline has been activated. A prefetch warms a session's
  // cache but must not leave it consuming content deltas; only activation
  // resolves that background status (see `prefetch` and `release`/`resume`).
  const activated = new Set<string>()
  const stale = new Set<string>()
  const staleGeneration = new Map<string, number>()
  const repairingSessions = new Set<string>()
  const streamRepairs = new Map<string, Promise<void>>()
  const markStale = (sessionID: string) => {
    const alreadyStale = stale.has(sessionID)
    stale.add(sessionID)
    // Repeated content events while a hidden session is already stale should
    // stay a single latch. Advance the epoch only when a repair is in flight,
    // where a new gap must survive the older request's completion.
    if (!alreadyStale || repairingSessions.has(sessionID)) {
      staleGeneration.set(sessionID, (staleGeneration.get(sessionID) ?? 0) + 1)
    }
  }
  const publishStreamInterest = () => options?.onStreamInterestChanged?.([...activated].sort())
  const deleteMessageParts = (
    cache: {
      part: Record<string, Part[] | undefined>
      part_text_accum_delta: Record<string, string | undefined>
      message_window: Record<
        string,
        { omittedContentItems: number; truncatedStrings: number; error?: string } | undefined
      >
    },
    messageID: string,
  ) => {
    for (const part of cache.part[messageID] ?? []) {
      delete cache.part_text_accum_delta[part.id]
      deltaBases.delete(part.id)
    }
    delete cache.part[messageID]
    delete cache.message_window[messageID]
  }
  const seen = new Set<string>()
  const infoSeen = new Set<string>()
  const pinned = new TrackedMap<string, number>(invalidatePressure)
  // Updated at cache/background lifecycle boundaries, status transitions and
  // completed hydration. Per-token stream events reuse the cached weight so
  // byte-aware eviction adds no hot-path history walk or JSON serialization.
  const cacheBytes = new Map<string, number>()
  let retainedCacheBytes = 0
  const setCacheBytes = (sessionID: string, bytes: number) => {
    const size = Math.max(0, Math.round(bytes))
    const previous = cacheBytes.get(sessionID)
    if (previous === size) return
    cacheBytes.set(sessionID, size)
    retainedCacheBytes += size - (previous ?? 0)
    invalidatePressure()
  }
  const deleteCacheBytes = (sessionID: string) => {
    const previous = cacheBytes.get(sessionID)
    if (previous === undefined) return
    cacheBytes.delete(sessionID)
    // The map entry is the sole owner of this weight, so a negative aggregate
    // can only mean an accounting bug; clamp so it cannot disable eviction.
    retainedCacheBytes = Math.max(0, retainedCacheBytes - previous)
    invalidatePressure()
  }
  const refreshCacheBytes = (sessionID: string) => setCacheBytes(sessionID, estimateSessionCacheBytes(data, sessionID))
  const correctCacheBytes = (sessionID: string, delta: number) => {
    const previous = cacheBytes.get(sessionID)
    if (previous === undefined || delta === 0) return
    setCacheBytes(sessionID, previous + delta)
  }
  const generations = new Map<string, object>()
  const generation = (sessionID: string) => {
    const current = generations.get(sessionID)
    if (current) return current
    const created = {}
    generations.set(sessionID, created)
    return created
  }
  const [meta, setMeta] = createStore({
    limit: {} as Record<string, number | undefined>,
    cursor: {} as Record<string, string | undefined>,
    complete: {} as Record<string, boolean | undefined>,
    loading: {} as Record<string, boolean | undefined>,
    at: {} as Record<string, number | undefined>,
  })

  const indexLegacyMessage = (message: Message) => {
    const current = data.session_message[message.sessionID] ?? []
    let known = legacySourceIDs.get(message.sessionID)
    if (!known || known.size !== current.length) {
      known = new Set(current.map((item) => item.id))
      legacySourceIDs.set(message.sessionID, known)
    }
    if (known.has(message.id)) return
    const item = legacyMessageSource([{ info: message, parts: [] }])[0]
    if (!item) return

    if (current.length === 0) {
      setData("session_message", message.sessionID, [item])
    } else if (compareMessages(current.at(-1)!, item) <= 0) {
      setData("session_message", message.sessionID, current.length, item)
    } else {
      // Time-key regressions, imports and repair events do not satisfy the
      // strict-tail proof. Preserve canonical chronological ordering and emit
      // a reset so timeline consumers rebuild their indexed projections.
      setData("session_message", message.sessionID, reconcile([...current, item]))
      known.add(message.id)
      v2Normalizers.set(
        message.sessionID,
        createSessionMessageNormalizer(
          message.sessionID,
          data.session_message[message.sessionID] ?? [],
          (messageID) => data.message[message.sessionID]?.find((entry) => entry?.id === messageID),
        ),
      )
      publishStructureChange(message.sessionID, { kind: "reset" })
      return
    }
    known.add(message.id)
    let normalizer = v2Normalizers.get(message.sessionID)
    if (!normalizer) {
      normalizer = createSessionMessageNormalizer(
        message.sessionID,
        current,
        (messageID) => data.message[message.sessionID]?.find((entry) => entry?.id === messageID),
      )
      v2Normalizers.set(message.sessionID, normalizer)
    }
    const projected = normalizer.append(item, (messageID) => data.part[messageID] ?? [])
    if (!projected) {
      v2Normalizers.set(
        message.sessionID,
        createSessionMessageNormalizer(
          message.sessionID,
          data.session_message[message.sessionID] ?? [],
          (messageID) => data.message[message.sessionID]?.find((entry) => entry?.id === messageID),
        ),
      )
      publishStructureChange(message.sessionID, { kind: "reset" })
      return
    }
    return item
  }

  const remember = (session: Session) => {
    setData("info", session.id, reconcile(session))
    // V1 carries pausedAt in the full info payload (session.updated / session.get);
    // the sidecar also seeds from session.active and V2 session.next.paused/resumed.
    setData("paused", session.id, (session as Session & { pausedAt?: number }).pausedAt !== undefined)
    infoSeen.delete(session.id)
    infoSeen.add(session.id)
    if (infoSeen.size > sessionInfoLimit) {
      const preserve = new Set([
        ...pinned.keys(),
        ...requests.keys(),
        ...inflight.keys(),
        ...inflightTodo.keys(),
        ...messageLoads.keys(),
        ...optimistic.keys(),
        ...Object.entries(data.permission)
          .filter(([, items]) => items.length > 0)
          .map(([sessionID]) => sessionID),
        ...Object.entries(data.question)
          .filter(([, items]) => items.length > 0)
          .map(([sessionID]) => sessionID),
        ...Object.entries(data.session_status)
          .filter(([, status]) => status.type !== "idle")
          .map(([sessionID]) => sessionID),
      ])
      for (const sessionID of preserve) {
        let current = data.info[sessionID]
        while (current) {
          preserve.add(current.id)
          current = current.parentID ? data.info[current.parentID] : undefined
        }
      }
      const stale: string[] = []
      for (const sessionID of infoSeen) {
        if (infoSeen.size - stale.length <= sessionInfoLimit) break
        if (!preserve.has(sessionID)) stale.push(sessionID)
      }
      stale.forEach((sessionID) => infoSeen.delete(sessionID))
      stale.forEach((sessionID) => generations.delete(sessionID))
      setData(
        "info",
        produce((draft) => stale.forEach((sessionID) => delete draft[sessionID])),
      )
    }
    return session
  }

  const resolve = (sessionID: string, resolveOptions?: { force?: boolean; priority?: ServerRequestPriority }) => {
    const priority = resolveOptions?.priority ?? "interactive"
    const cached = data.info[sessionID]
    if (cached && !resolveOptions?.force) return Promise.resolve(cached)
    const pending = requests.get(sessionID)
    if (pending) {
      promoteSessionRequests(sessionID, priority)
      return pending
    }
    const active = generation(sessionID)
    const request = scheduleRequest(sessionID, priority, "session-info", () =>
      options?.getSessionInfo
        ? options.getSessionInfo(sessionID)
        : sessionApi
          ? sessionApi.get({ sessionID }).then(normalizeSessionInfo)
          : client.session.get({ sessionID }).then((result) => {
              if (!result.data) throw sessionNotFoundError(sessionID)
              return result.data
            }),
    )
    const resolved = request.then((result) => {
      if (generations.get(sessionID) !== active) return result
      return remember(result)
    })
    requests.set(sessionID, resolved)
    const cleanup = () => {
      if (requests.get(sessionID) === resolved) requests.delete(sessionID)
      if (
        generations.get(sessionID) === active &&
        !data.info[sessionID] &&
        !requests.has(sessionID) &&
        !messageLoads.has(sessionID) &&
        !inflight.has(sessionID) &&
        !inflightTodo.has(sessionID)
      )
        generations.delete(sessionID)
    }
    void resolved.then(cleanup, cleanup)
    return resolved
  }

  const peekLineage = (sessionID: string) => {
    const session = data.info[sessionID]
    if (!session) return
    const seen = new Set([session.id])
    let root = session
    while (root.parentID) {
      if (seen.has(root.parentID)) throw new Error(`Session parent cycle: ${root.parentID}`)
      seen.add(root.parentID)
      const parent = data.info[root.parentID]
      if (!parent) return
      root = parent
    }
    return { session, root }
  }

  const clearOptimistic = (sessionID: string, messageID?: string) => {
    if (!messageID) {
      optimistic.delete(sessionID)
      return
    }
    const items = optimistic.get(sessionID)
    if (!items) return
    items.delete(messageID)
    if (items.size === 0) optimistic.delete(sessionID)
  }

  const clearOptimisticPart = (sessionID: string, messageID: string, partID: string) => {
    const items = optimistic.get(sessionID)
    const item = items?.get(messageID)
    if (!items || !item) return
    const parts = item.parts.filter((part) => part.id !== partID)
    const confirmedParts = item.confirmedParts?.filter((part) => part.id !== partID)
    if (parts.length === 0) {
      clearOptimistic(sessionID, messageID)
      return
    }
    items.set(messageID, { ...item, parts, confirmedParts, confirmedMessage: true })
  }

  const confirmOptimisticPart = (sessionID: string, messageID: string, part: Part) => {
    const items = optimistic.get(sessionID)
    const item = items?.get(messageID)
    if (!items || !item) return
    const parts = item.parts.filter((value) => value.id !== part.id)
    if (parts.length === 0) {
      clearOptimistic(sessionID, messageID)
      return
    }
    items.set(messageID, {
      ...item,
      parts,
      confirmedParts: merge(item.confirmedParts ?? [], [part]),
      confirmedMessage: true,
    })
  }

  const confirmOptimistic = (sessionID: string, messageID: string, confirmedParts: Part[]) => {
    const items = optimistic.get(sessionID)
    const item = items?.get(messageID)
    if (!items || !item) return
    const confirmed = new Set(confirmedParts.map((part) => part.id))
    const parts = item.parts.filter((part) => !confirmed.has(part.id))
    if (parts.length === 0) {
      clearOptimistic(sessionID, messageID)
      return
    }
    items.set(messageID, {
      ...item,
      parts,
      confirmedParts: merge(item.confirmedParts ?? [], confirmedParts),
      confirmedMessage: true,
    })
  }

  const trackPartChange = (sessionID: string, messageID: string, partID: string) => {
    const recovery = timelineRecoveryChanges.get(sessionID)
    if (recovery?.owners.has(messageID)) recovery.parts.add(partID)
    const load = messageLoads.get(sessionID)
    if (!load) return
    // A part event keeps an existing parent when the fetched page omits it without overriding fetched metadata.
    const messages = data.message[sessionID]
    if (messages?.some((message) => message.id === messageID)) load.retainedMessages.add(messageID)
    const parts = load.touchedParts.get(messageID)
    if (parts) {
      parts.add(partID)
      return
    }
    load.touchedParts.set(messageID, new Set([partID]))
  }

  const resetMessageLoad = (sessionID: string, load: MessageLoadState, baseline?: MessageLoadBaseline) => {
    load.touchedMessages.clear()
    load.retainedMessages.clear()
    load.touchedParts.clear()
    load.carriedDeltaParts.clear()
    load.clearedMessageParts.clear()
    for (const messageID of load.removedMessages) {
      load.touchedMessages.add(messageID)
      load.clearedMessageParts.add(messageID)
    }
    for (const [messageID, parts] of load.deltaParts) {
      load.touchedParts.set(messageID, new Set(parts))
      load.carriedDeltaParts.set(messageID, new Set(parts))
      const messages = data.message[sessionID]
      if (messages?.some((message) => message.id === messageID)) load.retainedMessages.add(messageID)
    }
    for (const [messageID, parts] of load.removedParts) {
      const touched = load.touchedParts.get(messageID) ?? new Set<string>()
      parts.forEach((partID) => touched.add(partID))
      load.touchedParts.set(messageID, touched)
      const messages = data.message[sessionID]
      if (messages?.some((message) => message.id === messageID)) load.retainedMessages.add(messageID)
    }
    for (const [messageID, parts] of load.optimisticParts) {
      load.removedMessages.delete(messageID)
      load.clearedMessageParts.add(messageID)
      load.touchedMessages.add(messageID)
      const touched = load.touchedParts.get(messageID) ?? new Set<string>()
      parts.forEach((partID) => touched.add(partID))
      load.touchedParts.set(messageID, touched)
    }
    baseline?.touchedMessages.forEach((messageID) => load.touchedMessages.add(messageID))
    baseline?.retainedMessages.forEach((messageID) => load.retainedMessages.add(messageID))
    baseline?.clearedMessageParts.forEach((messageID) => load.clearedMessageParts.add(messageID))
    baseline?.touchedParts.forEach((parts, messageID) => {
      const touched = load.touchedParts.get(messageID) ?? new Set<string>()
      parts.forEach((partID) => touched.add(partID))
      load.touchedParts.set(messageID, touched)
    })
  }

  const messageLoadBaseline = (load: MessageLoadState, exclude: string): MessageLoadBaseline => ({
    touchedMessages: new Set([...load.touchedMessages].filter((messageID) => messageID !== exclude)),
    retainedMessages: new Set([...load.retainedMessages].filter((messageID) => messageID !== exclude)),
    touchedParts: new Map(
      [...load.touchedParts]
        .filter(([messageID]) => messageID !== exclude)
        .map(([messageID, parts]) => [messageID, new Set(parts)]),
    ),
    clearedMessageParts: new Set([...load.clearedMessageParts].filter((messageID) => messageID !== exclude)),
  })

  const evict = (sessionIDs: string[]) => {
    if (sessionIDs.length === 0) return
    const evicted = new Set(sessionIDs)
    for (const [partID, item] of deltaBases) {
      if (evicted.has(item.sessionID)) deltaBases.delete(partID)
    }
    sessionIDs.forEach((sessionID) => {
      timelineContentLoads.get(sessionID)?.controller.abort()
      timelineContentLoads.delete(sessionID)
      timelineRecoveryChanges.delete(sessionID)
      deleteCacheBytes(sessionID)
      generations.delete(sessionID)
      clearOptimistic(sessionID)
      requests.delete(sessionID)
      inflight.delete(sessionID)
      inflightTodo.delete(sessionID)
      messageLoads.delete(sessionID)
      v2.clear(sessionID)
      v2Normalizers.delete(sessionID)
      legacySourceIDs.delete(sessionID)
      structureSignals.delete(sessionID)
      pendingParts.delete(sessionID)
      orphanParts.delete(sessionID)
      removedMessages.delete(sessionID)
      suspended.delete(sessionID)
      activated.delete(sessionID)
      stale.delete(sessionID)
      staleGeneration.delete(sessionID)
    })
    setData(
      produce((draft) => {
        dropSessionCaches(draft, sessionIDs)
      }),
    )
    setMeta(
      produce((draft) => {
        for (const sessionID of sessionIDs) {
          delete draft.limit[sessionID]
          delete draft.cursor[sessionID]
          delete draft.complete[sessionID]
          delete draft.loading[sessionID]
          delete draft.at[sessionID]
        }
      }),
    )
    // dropSessionCaches removed status/permission/question records that are
    // part of the protection predicate; the next budget decision must not
    // reuse a stale protected set.
    invalidatePressure()
  }

  const protectedSessions = () =>
    new Set([
      ...pinned.keys(),
      ...requests.keys(),
      ...inflight.keys(),
      ...inflightTodo.keys(),
      ...messageLoads.keys(),
      ...optimistic.keys(),
      ...Object.entries(data.permission)
        .filter(([, items]) => items.length > 0)
        .map(([sessionID]) => sessionID),
      ...Object.entries(data.question)
        .filter(([, items]) => items.length > 0)
        .map(([sessionID]) => sessionID),
      ...Object.entries(data.session_status)
        .filter(([, status]) => status.type !== "idle")
        .map(([sessionID]) => sessionID),
    ])

  const enforceCacheBudget = (keep: string) => {
    if (seen.size <= SESSION_CACHE_LIMIT && retainedCacheBytes <= SESSION_CACHE_BYTE_LIMIT) return
    // An over-budget pass that could not free anything is stable until a real
    // cache/protection/weight mutation; token-rate touches must not repeat it.
    if (saturatedPressureVersion === pressureVersion) return
    pressurePasses++
    const stale = pickSessionCacheEvictions({
      seen,
      keep,
      limit: SESSION_CACHE_LIMIT,
      preserve: protectedSessions(),
      weights: cacheBytes,
      maxBytes: SESSION_CACHE_BYTE_LIMIT,
      retainedBytes: retainedCacheBytes,
    })
    evict(stale)
    if (stale.length === 0 || seen.size > SESSION_CACHE_LIMIT || retainedCacheBytes > SESSION_CACHE_BYTE_LIMIT)
      saturatedPressureVersion = pressureVersion
  }

  const touch = (sessionID: string) => {
    const existed = seen.delete(sessionID)
    seen.add(sessionID)
    // Reordering an existing LRU entry cannot make a protected session
    // evictable; only a new member needs a fresh budget decision.
    if (!existed) invalidatePressure()
    enforceCacheBudget(sessionID)
  }

  const setSessionStatus = (sessionID: string, status: SessionStatus) => {
    // Snapshot before the Solid reconcile mutates the existing status object in
    // place; a live proxy would otherwise report the new size as the old one.
    const previousBytes = estimateSessionStatusBytes(data.session_status[sessionID])
    if (status.type === "idle") {
      setData(
        "session_status",
        produce((draft) => {
          delete draft[sessionID]
        }),
      )
    } else {
      setData("session_status", sessionID, reconcile(status))
    }
    // Status records participate in the byte estimate. Correct an established
    // weight by the exact record-size delta instead of re-walking the history;
    // hydrate/release boundaries still take a full estimate when no weight is
    // known yet.
    invalidatePressure()
    if (cacheBytes.has(sessionID)) {
      correctCacheBytes(
        sessionID,
        estimateSessionStatusBytes(status.type === "idle" ? undefined : status) - previousBytes,
      )
    } else if (data.message[sessionID] === undefined && data.session_message[sessionID] === undefined) {
      // A status-only cache has no hydrated history to rescan; establish its
      // weight now so the aggregate includes the status record immediately.
      refreshCacheBytes(sessionID)
    }
  }

  const fetchMessages = async (
    sessionID: string,
    limit: number,
    before?: string,
    onAttempt?: () => void,
    priority: ServerRequestPriority = "interactive",
  ) => {
    if (messageApi && (await options?.protocol) !== "v1") {
      const request = (cursor?: string) =>
        (options?.retry ?? retry)(() => {
          onAttempt?.()
          return scheduleRequest(sessionID, priority, "session-messages", () =>
            messageApi.list(cursor ? { sessionID, limit, cursor } : { sessionID, limit, order: "desc" }),
          )
        })
      const first = await request(before)
      const pages = [first]
      let boundary = turnRootBoundary(first.data.toReversed())
      const ids = new Set(first.data.map((message) => message.id))
      const sourceByID = new Map(first.data.map((message) => [message.id, message]))
      let keyedRoot: SessionMessageInfo | undefined
      const keyedMessage = async (messageID: string) => {
        if (typeof client.session?.message !== "function") return undefined
        const response = await (options?.retry ?? retry)(() => {
          onAttempt?.()
          return scheduleRequest(sessionID, priority, "session-message", () =>
            client.session.message({ sessionID, messageID }, { throwOnError: false, responseStyle: "fields" }),
          )
        })
        const result = response as unknown as {
          data?: { info: Message; parts: Part[] }
          error?: unknown
          response?: Response
        }
        if (result.data) return result.data
        // A stale causal pointer can outlive its message (for example after
        // compaction). Let the normal cursor traversal recover in that case.
        const status = result.response?.status
        if (status === 404) return undefined
        throw result.error ?? new Error(`Failed to read session message ${messageID} (${status ?? "unknown status"})`)
      }
      while (
        pages.at(-1)?.cursor.next &&
        (boundary?.type === "assistant" ||
          (boundary?.type === "synthetic" &&
            boundary.provenance?.owner === "host" &&
            !!boundary.provenance.sourceMessageID &&
            !ids.has(boundary.provenance.sourceMessageID)))
      ) {
        const provenance = boundary.type === "synthetic" ? boundary.provenance : undefined
        if (boundary.type === "assistant") {
          // The current message projection omits parentID, but the existing
          // V1-compatible keyed endpoint provides it without loading history.
          const projected = await keyedMessage(boundary.id)
          const parentID = projected?.info.role === "assistant" ? projected.info.parentID : undefined
          if (projected?.info.sessionID === sessionID && parentID) {
            const knownParent = sourceByID.get(parentID)
            if (
              knownParent &&
              !hasSessionMessageStateSemantics(knownParent) &&
              (knownParent.type === "user" || knownParent.type === "synthetic")
            ) {
              break
            }
            if (!knownParent) {
              const parent = await keyedMessage(parentID)
              if (parent?.info.sessionID === sessionID && isConversationParentMessage(parent.info)) {
                keyedRoot = legacyMessageSource([parent])[0]
                ids.add(parent.info.id)
                break
              }
            }
          }
        }
        // Host continuations carry the canonical worker root explicitly. Fetch
        // that one keyed ancestor instead of paging through every intervening
        // message merely to discover its ID in the history window.
        if (
          provenance?.owner === "host" &&
          provenance.sourceMessageID &&
          !ids.has(provenance.sourceMessageID)
        ) {
          const root = await keyedMessage(provenance.sourceMessageID)
          if (root?.info.sessionID === sessionID && isConversationParentMessage(root.info)) {
            keyedRoot = legacyMessageSource([root])[0]
            ids.add(root.info.id)
            break
          }
        }
        const response = await request(pages.at(-1)!.cursor.next ?? undefined)
        pages.push(response)
        for (const message of response.data) {
          ids.add(message.id)
          sourceByID.set(message.id, message)
        }
        boundary = turnRootBoundary(response.data.toReversed()) ?? boundary
        if (!response.data.length) break
      }
      const response = pages.at(-1)!
      const source = pages.flatMap((page) => page.data).toReversed()
      if (keyedRoot) {
        source.push(keyedRoot)
        source.sort(compareMessages)
      }
      const normalized = normalizeSessionMessages(sessionID, source)
      return {
        session: normalized.messages.sort(compareMessages),
        part: [...normalized.parts.entries()]
          .map(([id, part]) => ({ id, part: part.sort((a, b) => cmp(a.id, b.id)) }))
          .sort((a, b) => cmp(a.id, b.id)),
        source,
        sourceMode: before ? ("older" as const) : ("latest" as const),
        projectSource: true,
        windowed: pages.flatMap(
          (page) =>
            (page as unknown as {
              windowed?: { messageID: string; omittedContentItems: number; truncatedStrings: number }[]
            }).windowed ?? [],
        ),
        cursor: response.cursor.next ?? undefined,
        complete: response.data.length === 0,
      }
    }
    const response = await (options?.retry ?? retry)(() => {
      onAttempt?.()
      return scheduleRequest(sessionID, priority, "session-messages", () =>
        client.session.messages({ sessionID, limit, before }),
      )
    })
    const items = (response.data ?? []).filter((item) => !!item?.info?.id)
    return {
      session: items.map((item) => cleanMessage(item.info)).sort(compareMessages),
      part: items.map((item) => ({
        id: item.info.id,
        part: item.parts.filter((part) => !!part?.id).sort((a, b) => cmp(a.id, b.id)),
      })),
      source: legacyMessageSource(items),
      windowed: readWindowedMessages(response.response.headers),
      sourceMode: before ? ("older" as const) : ("latest" as const),
      cursor: response.response.headers.get("x-next-cursor") ?? undefined,
      complete: !response.response.headers.get("x-next-cursor"),
    }
  }

  const fetchMessage = async (
    sessionID: string,
    messageID: string,
    onAttempt?: () => void,
    priority: ServerRequestPriority = "interactive",
  ) => {
    if (sessionApi && (await options?.protocol) !== "v1") {
      const response = await (options?.retry ?? retry)(() => {
        onAttempt?.()
        return scheduleRequest(sessionID, priority, "session-message", () => sessionApi.message({ sessionID, messageID }))
      })
      const source = [...(data.session_message[sessionID] ?? []).filter((message) => message.id !== response.id), response]
        .sort(compareMessages)
      const normalized = normalizeSessionMessages(sessionID, source)
      const message = normalized.messages[0]
      if (!message) throw new Error(`Message not found: ${messageID}`)
      return { message, parts: normalized.parts.get(messageID) ?? [], source: response }
    }
    const response = await (options?.retry ?? retry)(() => {
      onAttempt?.()
      return scheduleRequest(sessionID, priority, "session-message", () => client.session.message({ sessionID, messageID }))
    })
    if (!response.data?.info?.id) throw new Error(`Message not found: ${messageID}`)
    return {
      message: cleanMessage(response.data.info),
      parts: response.data.parts.filter((part) => !!part?.id).sort((a, b) => cmp(a.id, b.id)),
      source: legacyMessageSource([response.data])[0],
    }
  }

  const inspectMessageParts = async (sessionID: string, messageID: string, cursor?: string) => {
    touch(sessionID)
    // This request is deliberately demand-driven and returns directly to the
    // opened detail surface. Its bounded slices never enter the shared session
    // or part store and cannot invalidate/rebuild the live timeline.
    return scheduleRequest(sessionID, "interactive", "session-message-detail", async () => {
      const response = await (options?.retry ?? retry)(() =>
        client.sessionRead.parts({ sessionID, messageID, ...(cursor ? { cursor } : {}) }),
      )
      if (!response.data) throw response.error ?? new Error("Message detail is unavailable")
      return response.data as {
        data: { partID: string; type: string; offset: number; totalChars: number; text: string }[]
        nextCursor?: string
      }
    })
  }

  const timelineContentStatus = (sessionID: string) => {
    const windows = (data.message[sessionID] ?? [])
      .map((message) => data.message_window[message.id])
      .filter((window): window is NonNullable<typeof window> => !!window)
    return {
      pendingCount: windows.filter((window) => !window.error).length,
      error: windows.find((window) => window.error)?.error,
    }
  }

  const hydrateWindowedTimelineContent = (sessionID: string) => {
    const existing = timelineContentLoads.get(sessionID)
    if (!activated.has(sessionID) || existing) return existing?.pending
    const active = generation(sessionID)
    const messageIDs = (data.message[sessionID] ?? [])
      .filter((message) => !!message && !!data.message_window[message.id] && !data.message_window[message.id]?.error)
      .map((message) => message.id)
      .slice(0, 200)
    if (!messageIDs.length) return Promise.resolve()
    const controller = new AbortController()
    const signal = controller.signal
    const isCurrent = () => !signal.aborted && activated.has(sessionID) && generations.get(sessionID) === active
    const owners = new Set(messageIDs)
    const windows = new Map(messageIDs.map((messageID) => [messageID, data.message_window[messageID]]))
    const changes = { owners, parts: new Set<string>(), removedMessages: new Set<string>() }
    timelineRecoveryChanges.set(sessionID, changes)
    const run = async () => {
      let cursor: string | undefined
      const seen = new Set<string>()
      while (isCurrent()) {
        // A navigation request promotes only work it actually depends on.
        // Recovery is optional background hydration, even for an active tab.
        // Its independent key cannot be promoted by the session request lane.
        const response = await (options?.retry ?? retry)(() => {
          signal.throwIfAborted()
          return requestScheduler.schedule("background", () => {
            signal.throwIfAborted()
            return client.sessionRead.timelinePartsBatch({ sessionID, messageIDs, ...(cursor ? { cursor } : {}) }, { signal })
          }, { kind: "session-timeline-content", signal })
        }, { signal })
        if (!isCurrent()) return
        if (!response.data) throw response.error ?? new Error("Session timeline recovery is unavailable")
        const page = response.data
        const grouped = new Map<string, Part[]>()
        for (const entry of page.data) {
          if (!owners.has(entry.messageID) || entry.part.messageID !== entry.messageID || entry.part.sessionID !== sessionID)
            throw new Error("Session timeline recovery returned a part with invalid ownership")
          if (seen.has(entry.part.id)) throw new Error("Session timeline recovery returned a duplicate part")
          seen.add(entry.part.id)
          if (SKIP_PARTS.has(entry.part.type)) continue
          const parts = grouped.get(entry.messageID) ?? []
          parts.push(entry.part as Part)
          grouped.set(entry.messageID, parts)
        }
        if (!isCurrent()) return
        for (const [messageID, recovered] of grouped) {
          if (changes.removedMessages.has(messageID) || data.message_window[messageID] !== windows.get(messageID)) continue
          const current = data.part[messageID] ?? []
          const mergedByID = new Map(current.map((part) => [part.id, part]))
          for (const part of recovered) {
            // Events received after this snapshot request own the newer fact.
            // Their mutations/removals must survive older recovery replies.
            if (changes.parts.has(part.id) || pendingParts.get(sessionID)?.get(messageID)?.has(part.id)) continue
            mergedByID.set(part.id, part)
          }
          const merged = [...mergedByID.values()].sort((a, b) => cmp(a.id, b.id))
          setData("part", messageID, reconcile(merged, { key: "id" }))
        }
        const next = page.nextCursor
        if (next && next === cursor) throw new Error("Session timeline recovery cursor did not advance")
        if (next) {
          if (page.completeMessageIDs.length) throw new Error("Session timeline recovery completed owners before the page set")
          // A newer bootstrap may replace every owner while this page is in
          // flight. Do not decode the rest of an obsolete owner set.
          if (!messageIDs.some((messageID) => !changes.removedMessages.has(messageID) && data.message_window[messageID] === windows.get(messageID))) return
          cursor = next
          continue
        }
        if (
          page.completeMessageIDs.length !== messageIDs.length ||
          messageIDs.some((messageID) => !page.completeMessageIDs.includes(messageID))
        ) throw new Error("Session timeline recovery ended without proving every message complete")
        setData(produce((draft) => {
          for (const messageID of messageIDs)
            if (data.message_window[messageID] === windows.get(messageID)) delete draft.message_window[messageID]
        }))
        return
      }
    }
    const pending = run()
      .catch((error) => {
        if (!isCurrent()) return
        const message = error instanceof Error ? error.message : String(error)
        setData(produce((draft) => {
          for (const messageID of messageIDs) {
            const window = draft.message_window[messageID]
            if (window && data.message_window[messageID] === windows.get(messageID)) draft.message_window[messageID] = { ...window, error: message }
          }
        }))
        console.warn("[session-timeline] complete content hydration failed", { sessionID, messageIDs, error })
      })
      .finally(() => {
        if (timelineRecoveryChanges.get(sessionID) === changes) timelineRecoveryChanges.delete(sessionID)
        if (timelineContentLoads.get(sessionID)?.pending !== pending) return
        timelineContentLoads.delete(sessionID)
        if (activated.has(sessionID) && generations.get(sessionID) === active) {
          const unstarted = (data.message[sessionID] ?? []).some((message) => {
            const window = data.message_window[message.id]
            return !!window && !window.error && (signal.aborted || window !== windows.get(message.id))
          })
          if (unstarted) queueMicrotask(() => hydrateWindowedTimelineContent(sessionID))
        }
      })
    timelineContentLoads.set(sessionID, { controller, pending })
    return pending
  }

  const retryTimelineContent = (sessionID: string) => {
    setData(produce((draft) => {
      for (const message of draft.message[sessionID] ?? []) {
        const window = draft.message_window[message.id]
        if (window?.error) draft.message_window[message.id] = { ...window, error: undefined }
      }
    }))
    return hydrateWindowedTimelineContent(sessionID)
  }

  const loadFullMessage = async (sessionID: string, messageID: string) => {
    const window = data.message_window[messageID]
    if (!window) return
    // A keyed full-message read is still a one-shot allocation. Keep it for
    // small omissions only; a huge history must never be rehydrated into the
    // renderer by a recovery button.
    if (window.truncatedStrings > 0 || window.omittedContentItems > MAX_ONE_SHOT_MESSAGE_RECOVERY_ITEMS)
      throw new Error("This message is too large for one-shot timeline recovery")
    const active = generation(sessionID)
    const full = await fetchMessage(sessionID, messageID, undefined, "interactive")
    if (generations.get(sessionID) !== active) return
    const message = full.message
    const parts = full.parts
    setData(
      "message",
      sessionID,
      (messages = []) => reconcileFetched([message], messages, { preserveUnfetched: true, compare: compareMessages }),
    )
    replaceParts(sessionID, [{ id: messageID, part: parts }], new Set([messageID]), messageLoads.get(sessionID))
    setData(produce((draft) => delete draft.message_window[messageID]))
  }

  const replaceMessages = (sessionID: string, messages: Message[]) => {
    const messageIDs = new Set(messages.map((message) => message.id))
    const dropped = (data.message[sessionID] ?? []).filter((message) => !messageIDs.has(message.id))
    setData("message", sessionID, reconcile(messages, { key: "id" }))
    setData(
      produce((draft) => {
        for (const message of dropped) {
          deleteMessageParts(draft, message.id)
          delete draft.message_window[message.id]
        }
      }),
    )
    return messageIDs
  }

  const replaceParts = (
    sessionID: string,
    items: MessagePage["part"],
    messageIDs: Set<string>,
    load?: MessageLoadState,
  ) => {
    for (const item of items) {
      if (!messageIDs.has(item.id)) continue
      const fetched = load?.clearedMessageParts.has(item.id) ? [] : item.part.filter((part) => !SKIP_PARTS.has(part.type))
      const fetchedIDs = new Set(fetched.map((part) => part.id))
      const pending = pendingParts.get(sessionID)?.get(item.id)
      const touched = new Set([...(load?.touchedParts.get(item.id) ?? []), ...(pending ?? [])])
      const currentParts = data.part[item.id] ?? []
      const deltaValue = (part: Part | undefined) => {
        if (!part) return undefined
        if ("text" in part && typeof part.text === "string") return part.text
        if (part.type !== "tool") return undefined
        const value =
          part.state.status === "completed"
            ? part.state.output
            : part.state.status === "running" || part.state.status === "error"
              ? part.state.metadata?.output
              : undefined
        return typeof value === "string" ? value : undefined
      }
      for (const part of fetched) {
        const existingResult = Binary.search(currentParts, part.id, (value) => value.id)
        const existing = existingResult.found ? currentParts[existingResult.index] : undefined
        // The canonical Part is updated in place by live deltas, so hydration
        // reconciliation can compare it directly without retaining a second
        // growing full-text copy.
        const accumulated = deltaValue(existing)
        const base = deltaBases.get(part.id)?.base
        const fetchedValue = deltaValue(part)
        const preserveDelta =
          base !== undefined &&
          accumulated !== undefined &&
          fetchedValue !== undefined &&
          fetchedValue.startsWith(base) &&
          accumulated.startsWith(fetchedValue) &&
          accumulated !== fetchedValue
        if (preserveDelta) touched.add(part.id)
        if (load?.carriedDeltaParts.get(item.id)?.has(part.id) && !preserveDelta) touched.delete(part.id)
      }
      for (const partID of load?.carriedDeltaParts.get(item.id) ?? []) {
        if (!fetchedIDs.has(partID)) touched.delete(partID)
      }
      const parts = reconcileFetched(fetched, data.part[item.id] ?? [], { touched })
      if (!parts.length) {
        orphanParts.get(sessionID)?.delete(item.id)
        setData(produce((draft) => deleteMessageParts(draft, item.id)))
        continue
      }
      const partIDs = new Set(parts.map((part) => part.id))
      setData(
        "part_text_accum_delta",
        produce((draft) => {
          for (const part of data.part[item.id] ?? []) {
            if (!partIDs.has(part.id) || !touched.has(part.id)) {
              delete draft[part.id]
              deltaBases.delete(part.id)
            }
          }
        }),
      )
      setData("part", item.id, reconcile(parts, { key: "id" }))
      orphanParts.get(sessionID)?.delete(item.id)
    }
  }

  // Estimate only the bytes of one fetched page. History prepends add content
  // without replacing the cache, so this keeps the aggregate accurate without
  // re-walking (or reading) already cached messages at that boundary.
  const estimateMessagePageBytes = (page: MessagePage) => {
    const messageIDs = new Set(page.session.flatMap((message) => (message ? [message.id] : [])))
    const parts: Record<string, Part[]> = {}
    const partText: Record<string, string | undefined> = {}
    const windows: Record<string, unknown> = {}
    for (const item of page.part) {
      if (!messageIDs.has(item.id)) continue
      const kept = item.part.filter((part) => !!part?.id)
      parts[item.id] = kept
      for (const part of kept) partText[part.id] = data.part_text_accum_delta[part.id]
    }
    for (const message of page.session) if (message) windows[message.id] = data.message_window[message.id]
    return estimateSessionPageBytes({
      messages: page.session,
      source: page.source,
      parts,
      partTextDelta: partText,
      windows,
    })
  }

  const applyMessagePage = (
    sessionID: string,
    page: MessagePage,
    load: MessageLoadState | undefined,
    preserveUnfetched: boolean | ((message: Message) => boolean),
    cleanupOrphans: boolean,
  ) => {
    const source = page.source
      ? (() => {
          const existing = data.session_message[sessionID] ?? []
          if (page.projectSource && existing.length === 0 && !load?.touchedSource.size) return page.source
          const incoming = new Map(page.source.map((message) => [message.id, message]))
          const current = existing.filter((message) => !incoming.has(message.id))
          const live = new Map(existing.map((message) => [message.id, message]))
          return (page.sourceMode === "older" ? [...page.source, ...current] : [...current, ...page.source]).map(
            (message) => (load?.touchedSource.has(message.id) ? (live.get(message.id) ?? message) : message),
          )
        })()
      : undefined
    const projected =
      page.projectSource && source
        ? source === page.source
          ? page
          : (() => {
            const normalized = normalizeSessionMessages(sessionID, source)
            return {
              ...page,
              session: normalized.messages.sort(compareMessages),
              part: [...normalized.parts.entries()]
                .map(([id, part]) => ({ id, part: part.sort((a, b) => cmp(a.id, b.id)) }))
                .sort((a, b) => cmp(a.id, b.id)),
            }
            })()
        : page
    const merged = mergeOptimisticPage(projected, [...(optimistic.get(sessionID)?.values() ?? [])])
    merged.observed.forEach((item) => {
      if (!load?.clearedMessageParts.has(item.messageID)) confirmOptimistic(sessionID, item.messageID, item.parts)
    })
    const touchedMessages = new Set([...(load?.touchedMessages ?? []), ...(removedMessages.get(sessionID) ?? [])])
    const messages = reconcileFetched(merged.session, data.message[sessionID] ?? [], {
      touched: touchedMessages,
      retained: load?.retainedMessages,
      removed: load?.removedMessages,
      preserveUnfetched,
      compare: compareMessages,
    })
    // A bounded latest-page refresh must not move the history cursor forward
    // across older messages already present in the cache. Only retain the
    // established oldest frontier when the server page overlaps our previous
    // newest message, proving that no intervening messages were skipped.
    const previous = data.message[sessionID] ?? []
    const previousNewest = previous.at(-1)
    const oldestFetched = page.session[0]
    const retainHistoryFrontier =
      !!preserveUnfetched &&
      !page.complete &&
      !!previousNewest &&
      !!oldestFetched &&
      (meta.complete[sessionID] === true || meta.cursor[sessionID] !== undefined) &&
      page.session.some((message) => message.id === previousNewest.id) &&
      previous.some((message) => compareMessages(message, oldestFetched) < 0)
    const historyCursor = retainHistoryFrontier ? meta.cursor[sessionID] : merged.cursor
    const historyComplete = retainHistoryFrontier ? meta.complete[sessionID] : merged.complete
    batch(() => {
      if (source) {
        setData("session_message", sessionID, reconcile(source))
        legacySourceIDs.set(sessionID, new Set(source.map((message) => message.id)))
        // HTTP hydration can replace message/content structure without passing
        // through the V2 reducer. Invalidate its positional stream index once at
        // this authoritative boundary so steady-state deltas can trust it without
        // rescanning every assistant content block per token.
        v2.invalidate(sessionID)
      }
      const messageIDs = replaceMessages(sessionID, messages)
      if (source) {
        v2Normalizers.set(
          sessionID,
          createSessionMessageNormalizer(
            sessionID,
            source,
            (messageID) => data.message[sessionID]?.find((message) => message?.id === messageID),
          ),
        )
      }
      replaceParts(sessionID, merged.part, messageIDs, load)
      const pageMessageIDs = new Set(merged.session.map((message) => message.id))
      setData(
        produce((draft) => {
          for (const messageID of pageMessageIDs) delete draft.message_window[messageID]
          for (const item of merged.windowed ?? []) {
            draft.message_window[item.messageID] = {
              omittedContentItems: item.omittedContentItems,
              truncatedStrings: item.truncatedStrings,
            }
          }
        }),
      )
      const orphans = orphanParts.get(sessionID)
      if (cleanupOrphans && page.complete && orphans) {
        for (const messageID of orphans) {
          if (!messageIDs.has(messageID)) setData(produce((draft) => deleteMessageParts(draft, messageID)))
        }
        orphanParts.delete(sessionID)
      }
      setMeta("limit", sessionID, messages.length)
      setMeta("cursor", sessionID, historyCursor)
      setMeta("complete", sessionID, historyComplete)
      setMeta("at", sessionID, Date.now())
      if (source) publishStructureChange(sessionID, { kind: "reset" })
    })
    hydrateWindowedTimelineContent(sessionID)
  }

  const loadMessages = async (
    sessionID: string,
    limit: number,
    before?: string,
    mode?: "replace" | "prepend",
    priority: ServerRequestPriority = "interactive",
  ) => {
    if (meta.loading[sessionID]) return
    const active = generation(sessionID)
    const load: MessageLoadState = {
      touchedMessages: new Set(),
      removedMessages: new Set(),
      retainedMessages: new Set(),
      touchedParts: new Map(),
      deltaParts: new Map(),
      carriedDeltaParts: new Map(),
      removedParts: new Map(),
      optimisticParts: new Map(),
      orphanParents: new Set(),
      clearedMessageParts: new Set(),
      touchedSource: new Set(),
    }
    messageLoads.set(sessionID, load)
    setMeta("loading", sessionID, true)
    let applied = false
    try {
      const page = await fetchMessages(sessionID, limit, before, () => resetMessageLoad(sessionID, load), priority)
      const first = page.session.reduce<Message | undefined>(
        (oldest, message) => (!oldest || compareMessages(message, oldest) < 0 ? message : oldest),
        undefined,
      )
      if (generations.get(sessionID) !== active) return

      const parents = [] as Awaited<ReturnType<typeof fetchMessage>>[]
      if (mode !== "prepend") {
        const users = new Set([
          ...page.session.filter(isConversationParentMessage).map((message) => message.id),
          ...(data.message[sessionID] ?? [])
            .filter((message) => {
              if (!isConversationParentMessage(message)) return false
              const item = optimistic.get(sessionID)?.get(message.id)
              return load.touchedMessages.has(message.id) && (!item || item.confirmedMessage === true)
            })
            .map((message) => message.id),
        ])
        const parentIDs = [
          ...new Set(
            page.session.flatMap((message) =>
              message.role === "assistant" && !users.has(message.parentID) ? [message.parentID] : [],
            ),
          ),
        ]
        const fetchedParents = await mapAsyncLimited(parentIDs, (parentID) =>
          fetchMessage(
            sessionID,
            parentID,
            () => resetMessageLoad(sessionID, load, messageLoadBaseline(load, parentID)),
            priority,
          ).catch((error) => {
            const cause = error instanceof Error && typeof error.cause === "object" ? error.cause : undefined
            if (cause && "status" in cause && cause.status === 404) {
              load.removedMessages.add(parentID)
              return undefined
            }
            throw error
          }),
        )
        for (const parent of fetchedParents) {
          if (!parent) continue
          if (!isConversationParentMessage(parent.message)) {
            throw new Error(`Assistant parent is not a conversational user-role boundary: ${parent.message.id}`)
          }
          parents.push(parent)
        }
      }
      if (generations.get(sessionID) !== active) return
      const result =
        mode === "prepend"
          ? page
          : {
              ...page,
              session: merge(
                page.session,
                parents.map((parent) => parent.message),
              ).sort(compareMessages),
              part: merge(
                page.part,
                parents.map((parent) => ({ id: parent.message.id, part: parent.parts })),
              ),
            }
      const preserveUnfetched =
        mode === "prepend" ||
        (!result.complete && (!first || ((message: Message) => compareMessages(message, first) < 0)))
      const cachedMessageIDs =
        mode === "prepend"
          ? new Set(
              (data.message[sessionID] ?? [])
                .map((message) => message?.id)
                .filter((id): id is string => !!id),
            )
          : undefined
      applyMessagePage(
        sessionID,
        result,
        messageLoads.get(sessionID) === load ? load : undefined,
        preserveUnfetched,
        mode !== "prepend",
      )
      // A replacement page is the authoritative content boundary, so correct
      // the cached weight with one full estimate. A history prepend only adds
      // content; estimate that page instead of re-reading the cached timeline.
      if (mode === "prepend" && cachedMessageIDs) {
        correctCacheBytes(
          sessionID,
          estimateMessagePageBytes({
            ...result,
            session: result.session.filter((message) => !cachedMessageIDs.has(message.id)),
            part: result.part.filter((item) => !cachedMessageIDs.has(item.id)),
            source: result.source?.filter((message) => !cachedMessageIDs.has(message.id)),
          }),
        )
      } else refreshCacheBytes(sessionID)
      applied = true
    } finally {
      if (!applied && generations.get(sessionID) === active && messageLoads.get(sessionID) === load) {
        for (const messageID of load.orphanParents) {
          if (!orphanParts.get(sessionID)?.has(messageID)) continue
          setData(produce((draft) => deleteMessageParts(draft, messageID)))
          orphanParts.get(sessionID)?.delete(messageID)
        }
        if (orphanParts.get(sessionID)?.size === 0) orphanParts.delete(sessionID)
      }
      if (messageLoads.get(sessionID) === load) messageLoads.delete(sessionID)
      if (generations.get(sessionID) === active) setMeta("loading", sessionID, false)
    }
  }

  const sync = async (
    sessionID: string,
    options?: { force?: boolean; messageLimit?: number; activate?: boolean; priority?: ServerRequestPriority },
  ) => {
    touch(sessionID)
    // Fetching/hydrating a session is not the same lifecycle fact as showing
    // its timeline. Several background consumers (tab-strip warmup, parent
    // context, pre-navigation resolution) need the cache but must not leave the
    // session reducing every subsequent content delta forever. Foreground
    // timeline ownership is explicit via resume()/release() in timeline/model.
    //
    // Preserve the historical default for callers that have not opted into the
    // split yet. A background sync only marks the session suspended when no
    // foreground owner has already activated it, so a late background request
    // can never deactivate a visible timeline.
    if (options?.activate === false) {
      if (!activated.has(sessionID)) suspended.add(sessionID)
    } else {
      resume(sessionID)
    }
    const foreground = options?.activate !== false
    const priority = options?.priority ?? (foreground ? "critical" : "background")
    let force = options?.force === true
    let repairAttempted = false

    // A foreground repair is stronger than an ordinary cache sync. If another
    // operation (prefetch/history/background sync) already owns this session's
    // lane, join it first, then re-check stale and run an authoritative latest
    // page replacement if necessary. This prevents a route activation from
    // mistaking an older in-flight request for the post-gap repair it needs.
    while (true) {
      const pending = inflight.get(sessionID)
      if (pending) {
        promoteSessionRequests(sessionID, priority)
        await pending
        if (!foreground || !activated.has(sessionID) || !stale.has(sessionID)) return
        force = true
        continue
      }

      await runInflight(inflight, sessionID, async () => {
          const repairing = foreground && activated.has(sessionID) && stale.has(sessionID)
          const repairGeneration = repairing ? staleGeneration.get(sessionID) : undefined
          if (repairing) {
            repairAttempted = true
            repairingSessions.add(sessionID)
          }
          const effectiveForce = force || repairing
          const cached = data.message[sessionID] !== undefined && meta.limit[sessionID] !== undefined
          if (cached && data.info[sessionID] && !effectiveForce) return

          const messagePromise =
            cached && !effectiveForce
              ? Promise.resolve()
              : loadMessages(
                  sessionID,
                  // Older history is retained by applyMessagePage's incomplete-window
                  // reconciliation. Do not turn a warm revisit or stream repair into
                  // an increasingly large refetch merely because the user paged back.
                  options?.messageLimit ?? initialMessagePageSize,
                  undefined,
                  undefined,
                  priority,
                )

          if (repairing && messageLoads.has(sessionID) && activated.has(sessionID)) {
            // loadMessages installs its reconciliation state synchronously before
            // its first await. From this point onward live deltas are safe: they
            // are recorded as touched/delta parts and merged over the fetched
            // base when the replacement page commits.
            suspended.delete(sessionID)
          }

          try {
            await Promise.all([
              resolve(sessionID, { force: effectiveForce, priority }),
              messagePromise,
            ])
          } finally {
            if (repairing) repairingSessions.delete(sessionID)
          }

          // An invalidation that lands after this request's snapshot means the
          // loaded page cannot repair that newer gap. Leave it latched so the
          // outer sync loop takes another authoritative snapshot.
          if (repairing && staleGeneration.get(sessionID) === repairGeneration) {
            stale.delete(sessionID)
            staleGeneration.delete(sessionID)
          }
          if (activated.has(sessionID) && !stale.has(sessionID)) suspended.delete(sessionID)
      })

      if (!foreground || !activated.has(sessionID) || !stale.has(sessionID)) return
      // A repair gets one authoritative read per sync() call. If invalidations
      // keep advancing the stale generation during that read, return control to
      // runStreamRepair() so its shared exponential backoff can pace the next
      // attempt instead of spinning through full history loads here.
      if (repairAttempted) return
      force = true
    }
  }

  const release = (sessionID: string) => {
    const changed = activated.delete(sessionID)
    // Fence this recovery even if the transport completes after reactivation.
    // Keep its owner until settlement so two recoveries cannot overlap.
    timelineContentLoads.get(sessionID)?.controller.abort()
    suspended.add(sessionID)
    refreshCacheBytes(sessionID)
    touch(sessionID)
    if (changed) publishStreamInterest()
  }

  // Timeline activity is a local lifecycle fact, not a network-sync fact.
  // Keep this synchronous and allocation-free so cache-first navigation can
  // reactivate streaming without paying for (or joining) an HTTP request. A
  // stale session is the exception: it already dropped one or more content
  // events while suspended, so admitting new deltas before hydration can splice
  // them onto the wrong text/tool state. Keep it gated until sync() clears stale.
  const resume = (sessionID: string) => {
    const changed = !activated.has(sessionID)
    activated.add(sessionID)
    if (stale.has(sessionID)) suspended.add(sessionID)
    else suspended.delete(sessionID)
    if (changed) publishStreamInterest()
    hydrateWindowedTimelineContent(sessionID)
  }

  // Called by the SSE reader before it allocates/enqueues a high-frequency
  // content delta. Background sessions do not need token fragments in the
  // renderer, but a cached session must remember that content was missed so a
  // later foreground activation performs authoritative repair. Unknown sessions
  // need no tombstone: they have no local content to invalidate and will hydrate
  // from scratch if opened later.
  const acceptStreamContent = (sessionID: string) => {
    // `resume()` can mark a stale session foreground before sync() has installed
    // its reconciliation state. Do not pay renderer queue/emitter/reducer cost
    // for those deltas yet: once loadMessages installs MessageLoadState it
    // clears `suspended` synchronously (above), at which point admission is safe.
    if (activated.has(sessionID) && !suspended.has(sessionID)) return true
    const cached =
      data.session_message[sessionID] !== undefined ||
      data.message[sessionID] !== undefined ||
      messageLoads.has(sessionID)
    if (cached) {
      suspended.add(sessionID)
      markStale(sessionID)
    }
    return false
  }

  const runStreamRepair = (sessionID: string) => {
    const existing = streamRepairs.get(sessionID)
    if (existing) return existing
    if (!activated.has(sessionID) || !stale.has(sessionID)) return Promise.resolve()
    // Renderer queue loss is session-local. Repair only the affected active
    // timeline and keep subsequent content gated until its authoritative page
    // replacement has installed reconciliation state.
    const repairAfter = (delay: number) => new Promise<void>((resolve) => window.setTimeout(resolve, delay))
    const runRepair = async () => {
      // A failed repair used to leave the session stale forever while its
      // timeline stayed mounted. Tab navigation happened to retry it because
      // it recreated the timeline resource. Retry with bounded exponential
      // backoff until the active session converges, so recovery does not depend
      // on another event or the user changing tabs. Request concurrency remains
      // bounded by the shared server scheduler, and deactivation ends the loop.
      let attempt = 0
      while (activated.has(sessionID) && stale.has(sessionID)) {
        const delay = attempt === 0 ? 0 : Math.min(15_000, 250 * 2 ** (attempt - 1))
        if (delay) await repairAfter(delay)
        if (!activated.has(sessionID) || !stale.has(sessionID)) return
        try {
          await sync(sessionID, { force: true, activate: true })
          if (!stale.has(sessionID)) return
        } catch (error) {
          console.warn("[session-sync] stream repair failed", {
            sessionID,
            attempt,
            error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
          })
        }
        attempt++
      }
    }
    const pending = runRepair().finally(() => {
      if (streamRepairs.get(sessionID) === pending) streamRepairs.delete(sessionID)
    })
    streamRepairs.set(sessionID, pending)
    return pending
  }

  const repairStreamContent = (sessionID: string) => {
    if (!stale.has(sessionID)) return Promise.resolve()
    // A route activation owns this recovery. Re-advertise interest before the
    // retry loop so it can resume delivery after the authoritative repair.
    resume(sessionID)
    return runStreamRepair(sessionID)
  }

  const invalidateStreamContent = (sessionID: string, repair = true) => {
    const cached =
      data.session_message[sessionID] !== undefined ||
      data.message[sessionID] !== undefined ||
      messageLoads.has(sessionID)
    if (!cached) return
    suspended.add(sessionID)
    markStale(sessionID)
    if (repair) void runStreamRepair(sessionID)
  }

  const prefetchNow = async (sessionID: string, limit: number) => {
    touch(sessionID)
    // Prefetch is explicitly background work. Gate content before waiting for
    // any existing request or starting a new one; otherwise an inactive tab can
    // spend the whole fetch window reducing token deltas it will not display.
    if (!activated.has(sessionID)) suspended.add(sessionID)
    await inflight.get(sessionID)
    if (
      Date.now() - (meta.at[sessionID] ?? 0) <= 15_000 &&
      (meta.complete[sessionID] || (data.message[sessionID]?.length ?? 0) >= limit)
    ) {
      if (!activated.has(sessionID)) suspended.add(sessionID)
      if (!activated.has(sessionID)) refreshCacheBytes(sessionID)
      return
    }
    await runInflight(inflight, sessionID, () => loadMessages(sessionID, limit, undefined, undefined, "background"))
    if (!activated.has(sessionID)) {
      suspended.add(sessionID)
      refreshCacheBytes(sessionID)
      touch(sessionID)
    }
  }

  // One speculative message hydration at a time per server. UI surfaces used
  // to maintain independent queues (chat metrics, tab hover, legacy sidebar),
  // which composed into concurrent directory instance initialization despite
  // the transport scheduler's background cap. Keep this admission rule at the
  // shared authority instead. Foreground sync() deliberately bypasses this
  // tail, so navigation/repair can overtake queued warmups.
  let prefetchTail: Promise<void> = Promise.resolve()
  const prefetch = (sessionID: string, limit: number) => {
    const result = prefetchTail.then(() => prefetchNow(sessionID, limit))
    prefetchTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  const eventSessionID = (event: { type: string; properties?: unknown }) => {
    const properties = event.properties
    if (!properties || typeof properties !== "object") return
    if ("sessionID" in properties && typeof properties.sessionID === "string") return properties.sessionID
    if (
      "info" in properties &&
      properties.info &&
      typeof properties.info === "object" &&
      "sessionID" in properties.info &&
      typeof properties.info.sessionID === "string"
    )
      return properties.info.sessionID
    if (
      "part" in properties &&
      properties.part &&
      typeof properties.part === "object" &&
      "sessionID" in properties.part &&
      typeof properties.part.sessionID === "string"
    )
      return properties.part.sessionID
  }

  const metadataEventRequiresInfoHydration = (type: string) =>
    type === "session.renamed" ||
    type === "session.moved" ||
    type === "session.forked" ||
    type.startsWith("session.revert.") ||
    type.startsWith("session.next.revert.")

  const projectV2 = (reduction: V2SessionReduction) => {
    reduction.touched.forEach((messageID) => messageLoads.get(reduction.sessionID)?.touchedSource.add(messageID))

    // Control/metadata events explicitly declare that the message projection is
    // unchanged. Do not materialize history, reconcile Solid state, or disturb
    // the reducer's positional stream index for them.
    if (reduction.kind === "unchanged") return

    const incremental = reduction.incremental
    const current = data.session_message[reduction.sessionID]
    let appendApplied = false
    if (incremental?.kind === "assistant-content") {
      const message = current?.[incremental.index]
      const existing = message?.type === "assistant" ? message.content[incremental.partIndex] : undefined
      const layoutMatches =
        message?.type === "assistant" &&
        message.id === incremental.messageID &&
        existing?.type === incremental.content.type &&
        (incremental.content.type !== "tool" ||
          (existing.type === "tool" && existing.id === incremental.content.id))
      if (layoutMatches) {
        const part = normalizeSessionAssistantContentPart(
          reduction.sessionID,
          message,
          incremental.content,
          incremental.partID,
        )
        // Mutate only the changed raw content slot. The reducer already proved
        // its location, so copying the complete session-message array and the
        // assistant's complete content array per token would defeat the index.
        setData(
          produce((draft) => {
            const target = draft.session_message[reduction.sessionID]?.[incremental.index]
            if (!target || target.type !== "assistant") return
            target.content[incremental.partIndex] = incremental.content
          }),
        )
        // Indexed streaming reductions (text/reasoning/tool-input deltas) only
        // mutate assistant content. Their legacy Message projection contains
        // metadata only (model, agent, time, cost, tokens, finish), so emitting
        // message.updated here is a no-op semantically but a very expensive
        // reactive invalidation: it rebuilds timeline message maps/grouping and
        // blows row-estimation caches once per token. Lifecycle events that can
        // change Message metadata use the full reduction path below.
        if (part) apply({ type: "message.part.updated", properties: { sessionID: reduction.sessionID, part } })
        return
      }
    } else if (incremental?.kind === "message" && current?.[incremental.index]?.id === incremental.message.id) {
      setData("session_message", reduction.sessionID, incremental.index, incremental.message)
      return
    } else if (incremental?.kind === "append" && current && incremental.index === current.length) {
      // The reducer proves this is the next structural slot. Preserve the
      // Solid store array and append at its new index instead of reconciling a
      // copied full transcript. The stateful normalizer advances the legacy
      // Message/Part projection below from this same authoritative append.
      appendApplied = true
    }

    if (appendApplied && incremental?.kind === "append") {
      const normalizer = v2Normalizers.get(reduction.sessionID)
      const projected = normalizer?.append(incremental.message, (messageID) => data.part[messageID] ?? [])
      if (projected) {
        batch(() => {
          setData("session_message", reduction.sessionID, incremental.index, incremental.message)
          for (const message of projected.messages) {
            apply({ type: "message.updated", properties: { sessionID: reduction.sessionID, info: message } })
          }
          for (const [messageID, parts] of projected.parts) {
            for (const part of parts) apply({ type: "message.part.updated", properties: { sessionID: reduction.sessionID, part } })
            const nextIDs = new Set(parts.map((part) => part.id))
            for (const part of data.part[messageID] ?? []) {
              if (nextIDs.has(part.id)) continue
              apply({ type: "message.part.removed", properties: { sessionID: reduction.sessionID, messageID, partID: part.id } })
            }
          }
          publishStructureChange(reduction.sessionID, {
            kind: "append",
            message: incremental.message,
            messages: projected.messages,
          })
        })
        return
      }
      appendApplied = false
      // If the normalizer is missing or rejects a duplicate, rebuild all
      // compatibility projections from the authoritative source and restart
      // its append cursor from that exact snapshot.
    }

    // An indexed delta can fall back here if hydration changed the layout under
    // it. The reconciled source is then authoritative, so force the next delta
    // to rebuild positional indexes from that source.
    if (incremental && !appendApplied) v2.invalidate(reduction.sessionID)
    const messages = appendApplied
      ? (data.session_message[reduction.sessionID] ?? [])
      : reduction.messages
    if (!appendApplied) setData("session_message", reduction.sessionID, reconcile(messages))
    if (reduction.touched.length === 0) {
      publishStructureChange(reduction.sessionID, { kind: "reset" })
      return
    }

    const touched = new Set(reduction.touched)
    let parentID: string | undefined
    for (const message of messages) {
      if (
        !hasSessionMessageStateSemantics(message) &&
        (message.type === "user" || (message.type === "synthetic" && message.text.trim()))
      )
        parentID = message.id
      if (message.type === "shell") {
        if (touched.has(message.id)) touched.add(`${message.id}:assistant`)
        parentID = undefined
      }
      if (message.type === "assistant" && touched.has(message.id) && parentID) touched.add(parentID)
      if (message.type === "compaction" && touched.has(message.id) && parentID) touched.add(parentID)
    }

    const normalized = normalizeSessionMessages(reduction.sessionID, messages)
    v2Normalizers.set(
      reduction.sessionID,
      createSessionMessageNormalizer(
        reduction.sessionID,
        messages,
        (messageID) => data.message[reduction.sessionID]?.find((message) => message?.id === messageID),
      ),
    )
    batch(() => {
      for (const message of normalized.messages) {
        if (!touched.has(message.id)) continue
        apply({ type: "message.updated", properties: { sessionID: reduction.sessionID, info: message } })
      }
      for (const messageID of touched) {
        const next = normalized.parts.get(messageID) ?? []
        const nextIDs = new Set(next.map((part) => part.id))
        for (const part of next) {
          apply({ type: "message.part.updated", properties: { sessionID: reduction.sessionID, part } })
        }
        for (const part of data.part[messageID] ?? []) {
          if (nextIDs.has(part.id)) continue
          apply({
            type: "message.part.removed",
            properties: { sessionID: reduction.sessionID, messageID, partID: part.id },
          })
        }
      }
    })
    publishStructureChange(reduction.sessionID, { kind: "reset" })
  }

  const hydrateV2Message = (sessionID: string, messageID: string) => {
    if (!sessionApi) return
    const priority: ServerRequestPriority = activated.has(sessionID) ? "critical" : "background"
    void scheduleRequest(sessionID, priority, "session-message", () => sessionApi.message({ sessionID, messageID }))
      .then((message) => {
        const current = data.session_message[sessionID] ?? []
        const messages = [...current.filter((item) => item.id !== message.id), message].sort(compareMessages)
        projectV2({ kind: "messages", sessionID, messages, touched: [message.id] })
      })
      .catch(() => {})
  }

  const applyV2 = (event: SessionStreamEvent) => {
    if (!("data" in event) || !("sessionID" in event.data) || typeof event.data.sessionID !== "string") return
    const sessionID = event.data.sessionID
    // Keep inactive streaming sessions lightweight. Their status and metadata
    // are still handled below, while message projection waits for session.sync
    // on activation. Reducing every delta for every open session makes the
    // shared store do O(streams * deltas) work even when the timeline is hidden.
    const loaded = data.session_message[sessionID] !== undefined || data.message[sessionID] !== undefined
    const contentEvent = isSessionStreamContentEvent(event.type)
    if (suspended.has(sessionID) && contentEvent) {
      markStale(sessionID)
      return
    }
    // A foreground history read can be installing the first authoritative
    // snapshot for this session. Its live V2 deltas must still enter the
    // reducer so projectV2 can mark the affected source message as touched and
    // the snapshot merge can preserve it. Only drop deltas when neither a
    // cached projection nor an in-flight reconciliation owns the session.
    if (!loaded && !messageLoads.has(sessionID) && contentEvent) return
    if (loaded || messageLoads.has(sessionID)) {
      const reduction = v2.reduce(data.session_message[sessionID] ?? [], event)
      if (reduction) {
        projectV2(reduction)
        if (reduction.missing) hydrateV2Message(sessionID, reduction.missing)
      }
    }

    // Prompted is the authoritative user-content event. The V1 execution
    // adapter can create its legacy message row before the V1 text part exists,
    // leaving that row with an empty placeholder forever. Lower this one event
    // into the legacy part cache used by the timeline's shared Message view;
    // this is constant work for the opened turn and avoids history hydration.
    if (event.type === "session.next.prompted" && event.data.prompt.text) {
      const message = data.message[sessionID]?.find((item) => item.id === event.data.messageID)
      if (message?.role === "user" && message.provenance?.owner === "user" && userTurnPresentation(message) === "user") {
        const parts = data.part[event.data.messageID] ?? []
        const existing = parts.find((part) => part.type === "text" && !part.synthetic)
        const part: Part = {
          id: existing?.id ?? `prt_prompt_${event.data.messageID.slice(4)}_text`,
          messageID: event.data.messageID,
          sessionID,
          type: "text",
          text: event.data.prompt.text,
        }
        const result = Binary.search(parts, part.id, (item) => item.id)
        if (result.found) setData("part", event.data.messageID, result.index, reconcile(part))
        else
          setData("part", event.data.messageID, (value = []) => {
            const next = value.slice()
            next.splice(result.index, 0, part)
            return next
          })
      }
    }

    const info = data.info[sessionID]
    // The app still consumes the vendored promise client package while the
    // runtime/schema already publish these durable session.next lifecycle
    // events. Keep the compatibility boundary explicit instead of pretending
    // the stale generated union is exhaustive.
    const eventType = event.type as string
    if (event.type === "session.renamed" && info)
      remember({ ...info, title: event.data.title, time: { ...info.time, updated: event.created } })
    if (event.type === "session.next.paused") setData("paused", sessionID, true)
    if (event.type === "session.next.resumed") setData("paused", sessionID, false)
    if (event.type === "session.next.renamed" && info)
      remember({ ...info, title: event.data.title, time: { ...info.time, updated: event.data.timestamp } })
    if (event.type === "session.next.moved" && info)
      remember({
        ...info,
        projectID: event.data.projectID ?? info.projectID,
        workspaceID: event.data.location.workspaceID,
        directory: event.data.location.directory,
        path: event.data.subdirectory,
        time: { ...info.time, updated: event.data.timestamp },
      })
    if (event.type === "session.moved" && info)
      remember({
        ...info,
        projectID: event.data.projectID ?? info.projectID,
        workspaceID: event.data.location.workspaceID,
        directory: event.data.location.directory,
        path: event.data.subpath,
        time: { ...info.time, updated: event.created },
      })
    if (event.type === "session.usage.updated" && info)
      remember({ ...info, cost: event.data.cost, tokens: event.data.tokens })
    // if (event.type === "session.archived") {
    //   if (info) remember({ ...info, time: { ...info.time, archived: event.created, updated: event.created } })
    //   evict([sessionID])
    // }
    if (event.type === "session.execution.started") setSessionStatus(sessionID, { type: "busy" })
    if (
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted"
    )
      setSessionStatus(sessionID, { type: "idle" })
    if (event.type === "session.retry.scheduled")
      setSessionStatus(sessionID, {
        type: "retry",
        attempt: event.data.attempt,
        message: event.data.error.message,
        next: event.data.at,
      })
    if (event.type === "session.forked") void resolve(sessionID, { force: true }).catch(() => {})
    if (
      event.type === "session.revert.staged" ||
      event.type === "session.revert.cleared" ||
      event.type === "session.revert.committed"
    )
      void resolve(sessionID, { force: true }).catch(() => {})
    if (
      event.type === "session.next.revert.staged" ||
      event.type === "session.next.revert.cleared" ||
      event.type === "session.next.revert.committed"
    )
      void resolve(sessionID, { force: true }).catch(() => {})
  }

  const apply = (event: { type: string; properties?: unknown }) => {
    const eventID = eventSessionID(event)
    if (eventID) {
      const content = isSessionStreamContentEvent(event.type)
      const loaded = data.message[eventID] !== undefined || data.session_message[eventID] !== undefined
      // Only part payload that will be discarded below may skip the LRU touch:
      // an uncached session with no page load, or a suspended session whose
      // deltas are represented by the stale latch. message.updated stays an
      // intentional first-message seed, and lifecycle/metadata events keep
      // their touch.
      const discardedPartContent =
        (event.type === "message.part.delta" || event.type === "message.part.updated") &&
        (suspended.has(eventID) || (!loaded && !messageLoads.has(eventID)))
      if (!discardedPartContent) touch(eventID)
      if (content && suspended.has(eventID)) {
        markStale(eventID)
        return
      }
      // A complete message event is a safe seed for an as-yet-unloaded
      // session. Keeping it lets a concurrent initial load merge the event
      // instead of silently deleting a message that arrived just before the
      // first fetch. Part events still require a loaded parent (or an active
      // load) so an arbitrary stream cannot accumulate unbounded orphans.
      if (content && !loaded && !messageLoads.has(eventID) && event.type !== "message.updated") return
      if (
        !content &&
        !data.info[eventID] &&
        metadataEventRequiresInfoHydration(event.type)
      )
        void resolve(eventID).catch(() => {})
    }
    switch (event.type) {
      case "session.created":
        remember((event.properties as { info: Session }).info)
        return
      case "session.updated": {
        const info = (event.properties as { info: Session }).info
        remember(info)
        if (info.time.archived) evict([info.id])
        return
      }
      case "session.deleted": {
        const properties = event.properties as { sessionID?: string; info?: Session }
        const sessionID = properties.info?.id ?? properties.sessionID
        if (!sessionID) return
        infoSeen.delete(sessionID)
        setData(
          "info",
          produce((draft) => void delete draft[sessionID]),
        )
        evict([sessionID])
        return
      }
      case "todo.updated": {
        const props = event.properties as { sessionID: string; todos: Todo[] }
        setData("todo", props.sessionID, reconcile(props.todos, { key: "id" }))
        return
      }
      case "session.status": {
        const props = event.properties as { sessionID: string; status: SessionStatus }
        setSessionStatus(props.sessionID, props.status)
        return
      }
      case "session.diff": {
        const props = event.properties as { sessionID: string; diff: FileDiffInfo[] }
        setData("session_diff", props.sessionID, reconcile(props.diff, { key: "file" }))
        return
      }
      case "message.updated": {
        const info = cleanMessage((event.properties as { info: Message }).info)
        const structuralAppend = indexLegacyMessage(info)
        const load = messageLoads.get(info.sessionID)
        load?.touchedMessages.add(info.id)
        load?.removedMessages.delete(info.id)
        const items = optimistic.get(info.sessionID)
        const item = items?.get(info.id)
        if (items && item) {
          if (item.parts.length === 0) clearOptimistic(info.sessionID, info.id)
          if (item.parts.length > 0) items.set(info.id, { ...item, confirmedMessage: true })
        }
        const orphans = orphanParts.get(info.sessionID)
        orphans?.delete(info.id)
        if (orphans?.size === 0) orphanParts.delete(info.sessionID)
        const removedMessagesForSession = removedMessages.get(info.sessionID)
        removedMessagesForSession?.delete(info.id)
        if (removedMessagesForSession?.size === 0) removedMessages.delete(info.sessionID)
        const messages = data.message[info.sessionID]
        if (!messages) {
          batch(() => {
            setData("message", info.sessionID, [info])
            if (structuralAppend) {
              publishStructureChange(info.sessionID, {
                kind: "append",
                message: structuralAppend,
                messages: data.message[info.sessionID] ? [data.message[info.sessionID]![0]!] : [],
              })
            }
          })
          return
        }
        const result = Binary.search(messages, messageKey(info), messageKey)
        batch(() => {
          if (result.found) setData("message", info.sessionID, result.index, reconcile(info))
          if (!result.found)
            setData("message", info.sessionID, (value = []) => {
              const next = value.slice()
              next.splice(result.index, 0, info)
              return next
            })
          if (structuralAppend) {
            const projected = data.message[info.sessionID]?.[result.index]
            publishStructureChange(info.sessionID, {
              kind: "append",
              message: structuralAppend,
              messages: projected ? [projected] : [],
            })
          }
        })
        return
      }
      case "message.removed": {
        const props = event.properties as { sessionID: string; messageID: string }
        const recovery = timelineRecoveryChanges.get(props.sessionID)
        if (recovery?.owners.has(props.messageID)) recovery.removedMessages.add(props.messageID)
        // Removal can shift every positional reducer index, even when the
        // resulting source length later happens to match an older snapshot.
        v2.invalidate(props.sessionID)
        v2Normalizers.delete(props.sessionID)
        legacySourceIDs.delete(props.sessionID)
        setData("session_message", props.sessionID, (messages) =>
          messages?.filter((message) => message.id !== props.messageID),
        )
        publishStructureChange(props.sessionID, { kind: "reset" })
        const load = messageLoads.get(props.sessionID)
        load?.touchedMessages.add(props.messageID)
        load?.removedMessages.add(props.messageID)
        load?.clearedMessageParts.add(props.messageID)
        load?.deltaParts.delete(props.messageID)
        load?.carriedDeltaParts.delete(props.messageID)
        load?.removedParts.delete(props.messageID)
        load?.optimisticParts.delete(props.messageID)
        pendingParts.get(props.sessionID)?.delete(props.messageID)
        if (pendingParts.get(props.sessionID)?.size === 0) pendingParts.delete(props.sessionID)
        const removedMessagesForSession = removedMessages.get(props.sessionID) ?? new Set<string>()
        removedMessagesForSession.add(props.messageID)
        removedMessages.set(props.sessionID, removedMessagesForSession)
        clearOptimistic(props.sessionID, props.messageID)
        setData(
          produce((draft) => {
            const messages = draft.message[props.sessionID]
            if (messages) {
              const index = messages.findIndex((message) => message.id === props.messageID)
              if (index >= 0) messages.splice(index, 1)
            }
            deleteMessageParts(draft, props.messageID)
          }),
        )
        return
      }
      case "message.part.updated": {
        const part = (event.properties as { part: Part }).part
        if (SKIP_PARTS.has(part.type)) return
        const messages = data.message[part.sessionID]
        const load = messageLoads.get(part.sessionID)
        const missing = !messages?.some((message) => message.id === part.messageID)
        // Outside a page load, accepting a part without its ordered parent event would create an unbounded orphan.
        if (
          missing &&
          (!load ||
            load.clearedMessageParts.has(part.messageID) ||
            removedMessages.get(part.sessionID)?.has(part.messageID))
        )
          return
        if (missing) {
          const orphans = orphanParts.get(part.sessionID) ?? new Set<string>()
          orphans.add(part.messageID)
          orphanParts.set(part.sessionID, orphans)
          load?.orphanParents.add(part.messageID)
        }
        const deltas = load?.deltaParts.get(part.messageID)
        deltas?.delete(part.id)
        if (deltas?.size === 0) load?.deltaParts.delete(part.messageID)
        const carried = load?.carriedDeltaParts.get(part.messageID)
        carried?.delete(part.id)
        if (carried?.size === 0) load?.carriedDeltaParts.delete(part.messageID)
        const removed = load?.removedParts.get(part.messageID)
        removed?.delete(part.id)
        if (removed?.size === 0) load?.removedParts.delete(part.messageID)
        const pending = pendingParts.get(part.sessionID)?.get(part.messageID)
        pending?.delete(part.id)
        if (pending?.size === 0) pendingParts.get(part.sessionID)?.delete(part.messageID)
        if (pendingParts.get(part.sessionID)?.size === 0) pendingParts.delete(part.sessionID)
        const optimistic = load?.optimisticParts.get(part.messageID)
        optimistic?.delete(part.id)
        if (optimistic?.size === 0) load?.optimisticParts.delete(part.messageID)
        deltaBases.delete(part.id)
        trackPartChange(part.sessionID, part.messageID, part.id)
        confirmOptimisticPart(part.sessionID, part.messageID, part)
        setData(
          "part_text_accum_delta",
          produce((draft) => void delete draft[part.id]),
        )
        const parts = data.part[part.messageID]
        // A legacy placeholder may be replayed after Prompted has already
        // supplied the authoritative text. Never let that empty projection
        // erase the visible user turn.
        if (part.type === "text" && !part.text && parts) {
          const existing = parts.find((item) => item.id === part.id)
          const message = messages?.find((item) => item.id === part.messageID)
          if (
            existing?.type === "text" && existing.text && message?.role === "user" &&
            message.provenance?.owner === "user" && userTurnPresentation(message) === "user"
          ) return
        }
        if (!parts) {
          setData("part", part.messageID, [part])
          return
        }
        const result = Binary.search(parts, part.id, (item) => item.id)
        if (result.found) setData("part", part.messageID, result.index, reconcile(part))
        if (!result.found)
          setData("part", part.messageID, (value = []) => {
            const next = value.slice()
            next.splice(result.index, 0, part)
            return next
          })
        return
      }
      case "message.part.removed": {
        const props = event.properties as { sessionID: string; messageID: string; partID: string }
        // Part removal is event-only on the server, so its tombstone lasts until a later update or eviction.
        const pending = pendingParts.get(props.sessionID) ?? new Map<string, Set<string>>()
        const parts = pending.get(props.messageID) ?? new Set<string>()
        parts.add(props.partID)
        pending.set(props.messageID, parts)
        pendingParts.set(props.sessionID, pending)
        const deltas = messageLoads.get(props.sessionID)?.deltaParts.get(props.messageID)
        deltas?.delete(props.partID)
        if (deltas?.size === 0) messageLoads.get(props.sessionID)?.deltaParts.delete(props.messageID)
        const load = messageLoads.get(props.sessionID)
        const carried = load?.carriedDeltaParts.get(props.messageID)
        carried?.delete(props.partID)
        if (carried?.size === 0) load?.carriedDeltaParts.delete(props.messageID)
        if (load) {
          const parts = load.removedParts.get(props.messageID) ?? new Set<string>()
          parts.add(props.partID)
          load.removedParts.set(props.messageID, parts)
          const optimistic = load.optimisticParts.get(props.messageID)
          optimistic?.delete(props.partID)
          if (optimistic?.size === 0) load.optimisticParts.delete(props.messageID)
        }
        trackPartChange(props.sessionID, props.messageID, props.partID)
        clearOptimisticPart(props.sessionID, props.messageID, props.partID)
        setData(
          produce((draft) => {
            delete draft.part_text_accum_delta[props.partID]
            deltaBases.delete(props.partID)
            const parts = draft.part[props.messageID]
            if (!parts) return
            const result = Binary.search(parts, props.partID, (part) => part.id)
            if (result.found) parts.splice(result.index, 1)
            if (parts.length === 0) delete draft.part[props.messageID]
          }),
        )
        return
      }
      case "message.part.delta": {
        const props = event.properties as {
          sessionID: string
          messageID: string
          partID: string
          field: string
          delta: string
          offset?: number
        }
        const parts = data.part[props.messageID]
        if (!parts) {
          if (props.offset !== undefined) invalidateStreamContent(props.sessionID)
          return
        }
        const result = Binary.search(parts, props.partID, (part) => part.id)
        if (!result.found) {
          if (props.offset !== undefined) invalidateStreamContent(props.sessionID)
          return
        }
        trackPartChange(props.sessionID, props.messageID, props.partID)
        const load = messageLoads.get(props.sessionID)
        if (load) {
          const parts = load.deltaParts.get(props.messageID) ?? new Set<string>()
          parts.add(props.partID)
          load.deltaParts.set(props.messageID, parts)
          const carried = load.carriedDeltaParts.get(props.messageID)
          carried?.delete(props.partID)
          if (carried?.size === 0) load.carriedDeltaParts.delete(props.messageID)
        }
        const currentPart = parts[result.index]
        const current =
          props.field === "state.metadata.output" && currentPart?.type === "tool"
            ? currentPart.state.status === "completed"
              ? currentPart.state.output
              : currentPart.state.status === "running"
                ? currentPart.state.metadata?.output
                : undefined
            : props.field === "text"
              ? currentPart && "text" in currentPart
                ? currentPart.text
                : undefined
              : (currentPart as Record<string, unknown> | undefined)?.[props.field]
        if (
          (props.field === "text" || props.field === "state.metadata.output") &&
          !deltaBases.has(props.partID) &&
          (typeof current === "string" || props.field === "state.metadata.output")
        )
          deltaBases.set(props.partID, {
            base: typeof current === "string" ? current : "",
            sessionID: props.sessionID,
          })
        const applied = applyPartDelta(typeof current === "string" ? current : undefined, props.delta, props.offset)
        if (!applied.applied) {
          invalidateStreamContent(props.sessionID)
          return
        }
        setData(
          "part",
          props.messageID,
          produce((draft) => {
            if (!draft) return
            const part = draft[result.index]
            if (props.field === "state.metadata.output" && part.type === "tool" && part.state.status === "running") {
              part.state.metadata ??= {}
              const existing = part.state.metadata.output
              part.state.metadata.output = appendRunningToolOutput(existing, props.delta)
              return
            }
            const field = props.field as keyof typeof part
            ;(part[field] as string) = applied.value
          }),
        )
        return
      }
      case "permission.asked": {
        invalidatePressure()
        const permission = event.properties as PermissionRequest
        const permissions = data.permission[permission.sessionID]
        if (!permissions) {
          setData("permission", permission.sessionID, [permission])
          return
        }
        const result = Binary.search(permissions, permission.id, (item) => item.id)
        if (result.found) setData("permission", permission.sessionID, result.index, reconcile(permission))
        if (!result.found)
          setData(
            "permission",
            permission.sessionID,
            produce((draft) => void draft.splice(result.index, 0, permission)),
          )
        return
      }
      case "permission.replied": {
        invalidatePressure()
        const props = event.properties as { sessionID: string; requestID: string }
        setData(
          "permission",
          props.sessionID,
          produce((draft) => {
            if (!draft) return
            const result = Binary.search(draft, props.requestID, (item) => item.id)
            if (result.found) draft.splice(result.index, 1)
          }),
        )
        return
      }
      case "question.asked": {
        invalidatePressure()
        const question = event.properties as QuestionRequest
        const questions = data.question[question.sessionID]
        if (!questions) {
          setData("question", question.sessionID, [question])
          return
        }
        const result = Binary.search(questions, question.id, (item) => item.id)
        if (result.found) setData("question", question.sessionID, result.index, reconcile(question))
        if (!result.found)
          setData(
            "question",
            question.sessionID,
            produce((draft) => void draft.splice(result.index, 0, question)),
          )
        return
      }
      case "question.replied":
      case "question.rejected": {
        invalidatePressure()
        const props = event.properties as { sessionID: string; requestID: string }
        setData(
          "question",
          props.sessionID,
          produce((draft) => {
            if (!draft) return
            const result = Binary.search(draft, props.requestID, (item) => item.id)
            if (result.found) draft.splice(result.index, 1)
          }),
        )
      }
    }
  }

  const setCacheStore = ((...args: unknown[]) => {
    const key = args[0]
    // External writers (startup/restore hydration) can replace these bounded
    // stores directly; the next budget decision must not reuse protection from
    // before the write.
    if (key === "session_status" || key === "permission" || key === "question") invalidatePressure()
    return (setData as (...input: unknown[]) => unknown)(...args)
  }) as unknown as typeof setData

  return {
    data,
    inspectMessageParts,
    retryTimelineContent,
    timelineContentStatus,
    set: setCacheStore,
    get: (sessionID: string) => data.info[sessionID],
    peek: (sessionID: string) => data.info[sessionID],
    cache: {
      bytes: (sessionID: string) => cacheBytes.get(sessionID) ?? 0,
      retainedBytes: () => retainedCacheBytes,
      retainedSessions: () => seen.size,
      pressurePasses: () => pressurePasses,
      // Diagnostic copy of the LRU order (oldest first) for cache policy tests.
      order: () => [...seen],
    },
    remember,
    resolve,
    lineage: {
      peek: peekLineage,
      async resolve(sessionID: string, options?: { priority?: ServerRequestPriority }) {
        const priority = options?.priority ?? "interactive"
        const session = await resolve(sessionID, { priority })
        return { session, root: await rootSession(session, (id) => resolve(id, { priority })) }
      },
    },
    sync,
    loadFullMessage,
    resume,
    release,
    structureChange,
    acceptStreamContent,
    invalidateStreamContent,
    repairStreamContent,
    prefetch,
    shouldPrefetch(sessionID: string, limit: number) {
      if (data.message[sessionID] === undefined) return true
      if (Date.now() - (meta.at[sessionID] ?? 0) > 15_000) return true
      if (meta.complete[sessionID]) return false
      return (meta.limit[sessionID] ?? 0) <= limit
    },
    fresh(sessionID: string, ttl: number) {
      return !stale.has(sessionID) && Date.now() - (meta.at[sessionID] ?? 0) <= ttl
    },
    needsRepair(sessionID: string) {
      return stale.has(sessionID)
    },
    optimistic: {
      add(input: { sessionID: string; message: Message; parts: Part[] }) {
        const parts = input.parts
          .filter((part) => !!part?.id && !SKIP_PARTS.has(part.type))
          .sort((a, b) => cmp(a.id, b.id))
        const load = messageLoads.get(input.sessionID)
        if (load?.clearedMessageParts.has(input.message.id)) {
          const touched = load.touchedParts.get(input.message.id) ?? new Set<string>()
          parts.forEach((part) => touched.add(part.id))
          load.touchedParts.set(input.message.id, touched)
        }
        if (load) {
          load.removedMessages.delete(input.message.id)
          load.optimisticParts.set(input.message.id, new Set(parts.map((part) => part.id)))
        }
        const items = optimistic.get(input.sessionID)
        const removedMessagesForSession = removedMessages.get(input.sessionID)
        removedMessagesForSession?.delete(input.message.id)
        if (removedMessagesForSession?.size === 0) removedMessages.delete(input.sessionID)
        if (items) items.set(input.message.id, { ...input, parts, confirmedParts: [] })
        if (!items)
          optimistic.set(input.sessionID, new Map([[input.message.id, { ...input, parts, confirmedParts: [] }]]))
        setData("message", input.sessionID, (messages = []) => merge(messages, [input.message]).sort(compareMessages))
        setData(
          "part_text_accum_delta",
          produce((draft) => {
            for (const part of [...(data.part[input.message.id] ?? []), ...parts]) {
              delete draft[part.id]
              deltaBases.delete(part.id)
            }
          }),
        )
        setData("part", input.message.id, parts)
      },
      remove(input: { sessionID: string; messageID: string }) {
        const item = optimistic.get(input.sessionID)?.get(input.messageID)
        if (!item) return
        messageLoads.get(input.sessionID)?.optimisticParts.delete(input.messageID)
        clearOptimistic(input.sessionID, input.messageID)
        if (item.confirmedMessage) {
          const partIDs = new Set(item.parts.map((part) => part.id))
          setData(
            produce((draft) => {
              for (const part of item.parts) {
                delete draft.part_text_accum_delta[part.id]
                deltaBases.delete(part.id)
              }
              const parts = draft.part[input.messageID]
              if (!parts) return
              draft.part[input.messageID] = parts.filter((part) => !partIDs.has(part.id))
              if (draft.part[input.messageID]?.length === 0) delete draft.part[input.messageID]
            }),
          )
          return
        }
        setData("message", input.sessionID, (messages) => messages?.filter((message) => message.id !== input.messageID))
        setData(produce((draft) => deleteMessageParts(draft, input.messageID)))
      },
    },
    async todo(sessionID: string, request?: { force?: boolean; priority?: ServerRequestPriority }) {
      touch(sessionID)
      if (data.todo[sessionID] !== undefined && !request?.force) return
      if ((await options?.protocol) === "v2") {
        setData("todo", sessionID, [])
        return
      }
      return runInflight(inflightTodo, sessionID, () => {
        const active = generation(sessionID)
        return (options?.retry ?? retry)(() =>
          scheduleRequest(sessionID, request?.priority ?? "interactive", "session-todo", () =>
            client.session.todo({ sessionID }),
          ),
        ).then((result) => {
          if (generations.get(sessionID) !== active) return
          setData("todo", sessionID, reconcile(result.data ?? [], { key: "id" }))
        })
      })
    },
    history: {
      more: (sessionID: string) =>
        data.message[sessionID] !== undefined &&
        meta.limit[sessionID] !== undefined &&
        !meta.complete[sessionID] &&
        !!meta.cursor[sessionID],
      loading: (sessionID: string) => meta.loading[sessionID] ?? false,
      async loadMore(sessionID: string, count = historyMessagePageSize) {
        touch(sessionID)
        if (meta.loading[sessionID] || meta.complete[sessionID] || !meta.cursor[sessionID]) return
        await runInflight(inflight, sessionID, () =>
          loadMessages(sessionID, count, meta.cursor[sessionID], "prepend", "critical"),
        )
      },
    },
    evict(sessionID: string) {
      if (protectedSessions().has(sessionID)) return
      seen.delete(sessionID)
      evict([sessionID])
    },
    pin(sessionID: string) {
      pinned.set(sessionID, (pinned.get(sessionID) ?? 0) + 1)
      touch(sessionID)
    },
    unpin(sessionID: string) {
      const count = pinned.get(sessionID)
      if (!count) return
      if (count === 1) pinned.delete(sessionID)
      if (count && count > 1) pinned.set(sessionID, count - 1)
      // Releasing the last protection may make this cache reclaimable; run the
      // budget decision without changing its LRU recency.
      if (count === 1) enforceCacheBudget(sessionID)
    },
    apply,
    applyV2,
  }
}

export type ServerSession = ReturnType<typeof createServerSession>
