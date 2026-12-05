import type { OpenCodeEvent } from "@opencode-ai/client/promise"
import type { Event } from "@opencode-ai/sdk/v2/client"
import type * as SessionEvent from "@opencode-ai/schema/session-event"
import { estimateEventBytes } from "@opencode-ai/core/event-size"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { makeEventListener } from "@solid-primitives/event-listener"
import { type Accessor, batch, createMemo, createResource, onCleanup, onMount } from "solid-js"
import { authTokenFromCredentials, createApiForServer, createSdkForServer, type ServerApi } from "@/utils/server"
import { usePlatform } from "./platform"
import { ServerConnection } from "./server"
import { createRefCountMap } from "@/utils/refcount"
import { ServerScope } from "@/utils/server-scope"
import { detectServerProtocol, type ServerProtocol } from "@/utils/server-protocol"
import { createCompatibleApi, type CompatibleApi } from "@/utils/server-compat"
import { createPromptRevisionOperations } from "@/utils/prompt-revision-operations"
import { markServerStreamDead, markServerStreamLive } from "@/utils/server-liveness"
import { eventStreamFetch } from "@/utils/event-stream-auth"
import { streamServerEvents, type ServerEventStreamCursor } from "@/utils/server-event-stream"
import { trackPending } from "@/utils/pending-work"
import { perf } from "./perf"
import { phaseTrace } from "./phase-trace"
import { isSessionStreamContentEvent } from "@/utils/session-stream-content"
import {
  createServerRequestScheduler,
  type ServerRequestPriority,
  type ServerRequestScheduler,
} from "@/utils/server-request-scheduler"
import { createLatestStateRequest } from "./latest-state-request"
import { createServerEventLifetime } from "./server-event-lifetime"
import {
  STREAM_PROGRESS_EVENT,
  STREAM_SESSION_STALE_EVENT,
  normalizeStreamInterestSessions,
} from "@opencode-ai/core/session-stream-content"

const isAbortError = (error: unknown) =>
  error !== null && typeof error === "object" && "name" in error && error.name === "AbortError"

const isStreamClosed = (error: unknown, signal?: AbortSignal) => isAbortError(error) || signal?.aborted === true
type NativeSessionEvent = typeof SessionEvent.All.Encoded
type NativeEvent = OpenCodeEvent | NativeSessionEvent
export type ServerEvent = Event & { current?: NativeEvent }
export type QueuedServerEvent = { directory: string; payload: ServerEvent }
type CurrentDelta = Extract<
  OpenCodeEvent,
  { type: "session.text.delta" | "session.reasoning.delta" | "session.tool.input.delta" | "session.compaction.delta" }
> |
  Extract<
    NativeSessionEvent,
    {
      type:
        | "session.next.text.delta"
        | "session.next.reasoning.delta"
        | "session.next.tool.input.delta"
        | "session.next.compaction.delta"
    }
  >
type StreamContentInterest = (sessionID: string) => boolean
type StreamContentInvalidator = (sessionID: string, repair: boolean) => void

// Coalescing reduces reducer/render work while the renderer is catching up,
// but an unbounded token string would turn a bounded event queue into an
// unbounded memory buffer. Split a long stream into independently bounded
// chunks; the ordered queue still preserves the exact text.
const MAX_COALESCED_DELTA_CHARS = 64 * 1024
const MAX_PENDING_EVENT_BYTES = 8 * 1024 * 1024
// Keep enough headroom for ordinary lifecycle bursts without ever letting a
// pathological stream grow the renderer queue without bound. Unlike the old
// 1024-item socket pause, crossing this ceiling repairs locally through the
// existing snapshot barrier instead of stopping SSE reads and pushing pressure
// back into the server subscriber queue.
export const MAX_PENDING_EVENT_COUNT = 4096

type QueuedDeltaAccumulator = {
  readonly fragments: string[]
  chars: number
  bytes: number
  readonly offset?: number
}

// Queue-local rope metadata. A paused renderer can accumulate thousands of
// fragments without rebuilding the growing text on each ingress; WeakMap keys
// let dropped/dequeued events and their ropes disappear together.
const queuedDeltaAccumulators = new WeakMap<object, QueuedDeltaAccumulator>()

function utf8StringBytes(value: string) {
  let bytes = 0
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      bytes += 4
      index++
    } else bytes += 3
  }
  return bytes
}

export function adaptServerEvent(event: NativeEvent): ServerEvent {
  if (event.type === "permission.v2.asked") {
    return {
      id: event.id,
      type: "permission.asked",
      properties: {
        id: event.data.id,
        sessionID: event.data.sessionID,
        permission: event.data.action,
        patterns: event.data.resources,
        always: event.data.save ?? [],
        metadata: event.data.metadata ?? {},
        tool:
          event.data.source?.type === "tool"
            ? { messageID: event.data.source.messageID, callID: event.data.source.callID }
            : undefined,
      },
      current: event,
    } as ServerEvent
  }
  if (event.type === "permission.v2.replied")
    return { id: event.id, type: "permission.replied", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.asked")
    return { id: event.id, type: "question.asked", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.replied")
    return { id: event.id, type: "question.replied", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.rejected")
    return { id: event.id, type: "question.rejected", properties: event.data, current: event } as ServerEvent
  return { id: event.id, type: event.type, properties: event.data, current: event } as ServerEvent
}

/**
 * The compatibility `/global/event` stream retains the native event type and
 * data, but its legacy envelope omits `current`. Reattach that native view for
 * session.next events so the session store can use the authoritative V2
 * reducer instead of silently dropping the prompted/synthetic timeline root.
 * Keep this projection narrow: older event families still use their existing
 * compatibility reducers.
 */
export function adaptLegacySessionEvent(event: Event): ServerEvent {
  if (!event.type.startsWith("session.next.")) return event as ServerEvent
  if (event.properties === null || typeof event.properties !== "object") return event as ServerEvent
  const data = event.properties as Record<string, unknown>
  if (typeof data.sessionID !== "string") return event as ServerEvent

  return {
    ...event,
    current: {
      id: event.id,
      type: event.type,
      data: event.properties,
    } as NativeSessionEvent,
  } as ServerEvent
}

function estimateQueuedEventBytes(payload: ServerEvent) {
  const current = payload.current
  if (!current) return estimateEventBytes(payload)
  const properties = payload.properties
  const data = "data" in current ? current.data : undefined
  if (properties === data) {
    // Renderer backlog accounting models RETAINED memory, not JSON wire bytes.
    // The normal V2 adapter aliases properties to current.data, so traversing
    // the wrapper with the generic wire estimator counts the same object/string
    // twice and can turn a ~4 MiB retained event into a false 8 MiB overflow.
    return 64 + estimateEventBytes(current)
  }
  // Permission/question compatibility adapters create a distinct legacy
  // properties object. Those events are tiny, but count both retained branches
  // rather than undercharging them.
  return 64 + estimateEventBytes(current) + estimateEventBytes(properties)
}

function queuedEventBytes(event: QueuedServerEvent) {
  const accumulator = queuedDeltaAccumulators.get(event)
  if (!accumulator) return estimateQueuedEventBytes(event.payload)
  const fragment = queuedDeltaFragment(event) ?? ""
  return Math.max(0, estimateQueuedEventBytes(event.payload) - utf8StringBytes(fragment)) + accumulator.bytes
}

const coalescedKey = (event: QueuedServerEvent) => {
  if (event.payload.type === "lsp.updated") return `lsp.updated:${event.directory}`
  if (event.payload.type === "message.part.updated") {
    const part = event.payload.properties.part
    return `message.part.updated:${event.directory}:${part.messageID}:${part.id}`
  }
  return undefined
}

export function enqueueServerEvent(queue: QueuedServerEvent[], event: QueuedServerEvent) {
  const key = coalescedKey(event)
  const previous = queue[queue.length - 1]
  if (key && previous && coalescedKey(previous) === key) {
    queue[queue.length - 1] = event
    return false
  }
  queue.push(event)
  return true
}

export function createServerEventQueue(options: { onSessionContentDropped?: (sessionID: string) => void } = {}) {
  let queue: QueuedServerEvent[] = []
  let sizes: number[] = []
  let head = 0
  let bytes = 0
  let queuedContentCount = 0
  let maxSize = 0
  let maxBytes = 0
  let pushed = 0
  let coalesced = 0
  let droppedContent = 0
  let explicitDropped = 0
  let globalRepairs = 0
  let drained = 0
  let storageCompactions = 0
  let maxPendingDeltas = 0
  // Keep indexes into the unread portion of the queue for delta streams. A
  // renderer pause can otherwise fill the queue with hundreds of tiny tokens
  // that are semantically one update. Barriers clear this map so lifecycle
  // ordering remains exact.
  const pendingDeltas = new Map<string, number>()
  const observeWatermarks = () => {
    maxSize = Math.max(maxSize, queue.length - head)
    maxBytes = Math.max(maxBytes, bytes)
    maxPendingDeltas = Math.max(maxPendingDeltas, pendingDeltas.size)
  }
  const append = (event: QueuedServerEvent, size = queuedEventBytes(event)) => {
    const before = queue.length
    const previousSize = sizes[before - 1] ?? 0
    enqueueServerEvent(queue, event)
    if (queue.length === before) {
      coalesced += 1
      sizes[before - 1] = size
      bytes += size - previousSize
      observeWatermarks()
      return
    }
    sizes.push(size)
    bytes += size
    if (contentSessionID(event)) queuedContentCount++
    observeWatermarks()
  }
  const contentSessionID = (event: QueuedServerEvent) => {
    if (!isSessionStreamContentEvent(String(event.payload.type))) return
    return serverEventSessionID(event.payload)
  }
  const notifyDroppedContent = (event: QueuedServerEvent, seen?: Set<string>) => {
    const sessionID = contentSessionID(event)
    if (!sessionID || seen?.has(sessionID)) return sessionID
    seen?.add(sessionID)
    options.onSessionContentDropped?.(sessionID)
    return sessionID
  }
  const rebuildUnread = (retained: QueuedServerEvent[], retainedSizes: number[]) => {
    queue = retained
    sizes = retainedSizes
    head = 0
    bytes = retainedSizes.reduce((total, size) => total + size, 0)
    queuedContentCount = queue.reduce((total, event) => total + Number(!!contentSessionID(event)), 0)
    pendingDeltas.clear()
    for (let index = 0; index < queue.length; index++) {
      const key = queueDeltaKey(queue[index]!)
      if (key) pendingDeltas.set(key, index)
      else pendingDeltas.clear()
    }
  }
  const shedQueuedContent = () => {
    const dropped = new Set<string>()
    if (queue.length === head || queuedContentCount === 0) return dropped
    const retained: QueuedServerEvent[] = []
    const retainedSizes: number[] = []
    for (let index = head; index < queue.length; index++) {
      const item = queue[index]!
      if (contentSessionID(item)) {
        droppedContent += 1
        notifyDroppedContent(item, dropped)
        continue
      }
      retained.push(item)
      retainedSizes.push(sizes[index] ?? 0)
    }
    if (retained.length !== queue.length - head) rebuildUnread(retained, retainedSizes)
    return dropped
  }
  const repair = (event: QueuedServerEvent) => {
    globalRepairs += 1
    queue = []
    sizes = []
    head = 0
    bytes = 0
    queuedContentCount = 0
    pendingDeltas.clear()
    append({
      // Only GLOBAL server.connected is a hydration barrier in server-sync:
      // it refetches global state and queues bootstrap for every active
      // directory. A directory-scoped connected frame falls through the normal
      // directory reducer and repairs nothing, so the previous fallback could
      // discard backlog permanently under byte pressure.
      directory: "global",
      payload: { id: event.payload.id, type: "server.connected", properties: { repair: true } } as ServerEvent,
    })
  }
  const wouldOverflowCount = () => queue.length - head >= MAX_PENDING_EVENT_COUNT
  const hasCapacityFor = (size: number) => bytes + size <= MAX_PENDING_EVENT_BYTES && !wouldOverflowCount()
  const admitUnderPressure = (event: QueuedServerEvent, size: number): "admit" | "drop" | "global" => {
    // Reconstructible content is the first thing to shed. Its owning session can
    // hydrate itself; unrelated lifecycle/config/permission events remain in
    // order instead of being destroyed by one noisy timeline.
    const dropped = shedQueuedContent()
    const sessionID = contentSessionID(event)
    if (sessionID && dropped.has(sessionID)) return "drop"
    if (hasCapacityFor(size)) return "admit"
    if (sessionID) {
      droppedContent += 1
      notifyDroppedContent(event)
      return "drop"
    }
    repair(event)
    return "global"
  }
  const compactHead = () => {
    if (head === queue.length) {
      queue = []
      sizes = []
      head = 0
      bytes = 0
      queuedContentCount = 0
      pendingDeltas.clear()
      return
    }
    if (head < 1024) return
    storageCompactions += 1
    queue = queue.slice(head)
    sizes = sizes.slice(head)
    for (const [key, index] of pendingDeltas) pendingDeltas.set(key, index - head)
    head = 0
  }
  return {
    get size() {
      return queue.length - head
    },
    push(event: QueuedServerEvent) {
      pushed += 1
      const key = queueDeltaKey(event)
      if (key) {
        const previousIndex = pendingDeltas.get(key)
        if (previousIndex !== undefined && previousIndex >= head) {
          const previous = queue[previousIndex]
          if (previous) {
            const merged = mergeQueuedDeltaEvents(previous, event)
            if (merged) {
              coalesced += 1
              const size = queuedEventBytes(merged)
              if (bytes - (sizes[previousIndex] ?? 0) + size > MAX_PENDING_EVENT_BYTES) {
                const sessionID = contentSessionID(event) ?? contentSessionID(previous)
                if (sessionID) {
                  droppedContent += 1
                  options.onSessionContentDropped?.(sessionID)
                  queue.splice(previousIndex, 1)
                  sizes.splice(previousIndex, 1)
                  rebuildUnread(queue.slice(head), sizes.slice(head))
                  return
                }
                repair(event)
                return
              }
              queue[previousIndex] = merged
              bytes += size - (sizes[previousIndex] ?? 0)
              sizes[previousIndex] = size
              observeWatermarks()
              return
            }
          }
        }
        const size = queuedEventBytes(event)
        if (!hasCapacityFor(size)) {
          const admission = admitUnderPressure(event, size)
          if (admission !== "admit") return
        }
        append(event, size)
        pendingDeltas.set(key, queue.length - 1)
        observeWatermarks()
        return
      }

      const size = queuedEventBytes(event)
      if (!hasCapacityFor(size)) {
        const admission = admitUnderPressure(event, size)
        if (admission === "drop") return
        if (admission === "global") {
          if (!isQueuedDelta(event.payload) && size <= MAX_PENDING_EVENT_BYTES) append(event, size)
          return
        }
      }
      append(event, size)
      pendingDeltas.clear()
    },
    take(count: number) {
      const end = Math.min(queue.length, head + count)
      // push() already coalesces every unread key. Re-coalescing here would
      // rescan the same batch and rebuild the same delta strings on every
      // animation frame.
      const result = queue.slice(head, end).map(materializeQueuedDelta)
      drained += result.length
      for (let index = head; index < end; index++) {
        bytes -= sizes[index] ?? 0
        if (contentSessionID(queue[index]!)) queuedContentCount--
      }
      head = end
      for (const [key, index] of pendingDeltas) {
        if (index < head) pendingDeltas.delete(key)
      }
      compactHead()
      return result
    },
    shift() {
      const queued = queue[head]
      const event = queued ? materializeQueuedDelta(queued) : undefined
      if (!event) return
      drained += 1
      bytes -= sizes[head] ?? 0
      if (contentSessionID(queued)) queuedContentCount--
      const oldHead = head++
      const key = queueDeltaKey(event)
      if (key && pendingDeltas.get(key) === oldHead) pendingDeltas.delete(key)
      compactHead()
      return event
    },
    clear() {
      queue = []
      sizes = []
      head = 0
      bytes = 0
      queuedContentCount = 0
      pendingDeltas.clear()
    },
    dropWhere(predicate: (event: QueuedServerEvent) => boolean, onDrop?: (event: QueuedServerEvent) => void) {
      if (queue.length === head) return 0
      const retained: QueuedServerEvent[] = []
      const retainedSizes: number[] = []
      let dropped = 0
      for (let index = head; index < queue.length; index++) {
        const event = queue[index]!
        if (predicate(event)) {
          dropped += 1
          onDrop?.(event)
          continue
        }
        retained.push(event)
        retainedSizes.push(sizes[index] ?? 0)
      }
      if (dropped === 0) return 0
      explicitDropped += dropped
      rebuildUnread(retained, retainedSizes)
      return dropped
    },
    snapshot() {
      return {
        size: queue.length - head,
        bytes,
        maxSize,
        maxBytes,
        pushed,
        coalesced,
        droppedContent,
        explicitDropped,
        globalRepairs,
        drained,
        pendingDeltas: pendingDeltas.size,
        maxPendingDeltas,
        storageCompactions,
      }
    },
  }
}

export function drainServerEventQueue(
  queue: ReturnType<typeof createServerEventQueue>,
  emit: (event: QueuedServerEvent) => void,
  options: { maxEvents?: number; budgetMs?: number; now?: () => number } = {},
) {
  const maxEvents = Math.max(1, options.maxEvents ?? 128)
  const budgetMs = Math.max(0, options.budgetMs ?? 6)
  const now = options.now ?? (() => performance.now())
  const started = now()
  let processed = 0
  while (processed < maxEvents) {
    const event = queue.shift()
    if (!event) break
    emit(event)
    processed += 1
    // Always make progress by at least one event, then yield as soon as this
    // task has consumed its main-thread budget. A fixed 128-event drain made a
    // batch of expensive tool/snapshot events indistinguishable from 128 tiny
    // token deltas and could create a long renderer task under concurrency.
    if (processed > 0 && now() - started >= budgetMs) break
  }
  return processed
}

function queueDeltaKey(event: QueuedServerEvent) {
  const current = currentDelta(event.payload.current)
  if (current) return `current|${keyPart(event.directory)}${currentDeltaKey(current)}`
  if (event.payload.type !== "message.part.delta") return undefined
  const props = event.payload.properties
  return `v1|${keyPart(event.directory)}${keyPart(props.sessionID)}${keyPart(props.messageID)}${keyPart(props.partID)}${keyPart(props.field)}`
}

function isQueuedDelta(payload: ServerEvent) {
  const type = payload.type as string
  return currentDelta(payload.current) !== undefined || type.endsWith(".delta")
}

function queuedDeltaFragment(event: QueuedServerEvent) {
  const current = currentDelta(event.payload.current)
  if (current) return currentDeltaFragment(current)
  if (event.payload.type === "message.part.delta") return event.payload.properties.delta as string
  return undefined
}

/** Queue-only delta merge. The text remains a fragment rope until dequeue. */
function mergeQueuedDeltaEvents(previous: QueuedServerEvent, event: QueuedServerEvent): QueuedServerEvent | undefined {
  const priorCurrent = currentDelta(previous.payload.current)
  const nextCurrent = currentDelta(event.payload.current)
  const compatibleCurrent = !!priorCurrent && !!nextCurrent && priorCurrent.type === nextCurrent.type
  const compatibleLegacy = previous.payload.type === "message.part.delta" && event.payload.type === "message.part.delta"
  if (!compatibleCurrent && !compatibleLegacy) return undefined

  const previousFragment = queuedDeltaFragment(previous)
  const nextFragment = queuedDeltaFragment(event)
  if (previousFragment === undefined || nextFragment === undefined) return undefined
  const prior = queuedDeltaAccumulators.get(previous)
  if (previous.payload.type === "message.part.delta" && event.payload.type === "message.part.delta") {
    const previousOffset = prior?.offset ?? previous.payload.properties.offset
    const nextOffset = event.payload.properties.offset
    const coveredChars = prior?.chars ?? previous.payload.properties.delta.length
    if ((previousOffset === undefined) !== (nextOffset === undefined)) return undefined
    if (previousOffset !== undefined && nextOffset !== previousOffset + coveredChars) return undefined
  }
  const chars = (prior?.chars ?? previousFragment.length) + nextFragment.length
  if (chars > MAX_COALESCED_DELTA_CHARS) return undefined

  const accumulator: QueuedDeltaAccumulator = prior ?? {
    fragments: [previousFragment],
    chars: previousFragment.length,
    bytes: utf8StringBytes(previousFragment),
    ...(previous.payload.type === "message.part.delta" && previous.payload.properties.offset !== undefined
      ? { offset: previous.payload.properties.offset }
      : {}),
  }
  accumulator.fragments.push(nextFragment)
  accumulator.chars = chars
  accumulator.bytes += utf8StringBytes(nextFragment)
  queuedDeltaAccumulators.set(event, accumulator)
  return event
}

function materializeQueuedDelta(event: QueuedServerEvent): QueuedServerEvent {
  const accumulator = queuedDeltaAccumulators.get(event)
  if (!accumulator) return event
  queuedDeltaAccumulators.delete(event)
  const fragment = accumulator.fragments.join("")
  const current = currentDelta(event.payload.current)
  if (current) {
    const data =
      current.type === "session.compaction.delta" || current.type === "session.next.compaction.delta"
        ? { ...current.data, text: fragment }
        : { ...current.data, delta: fragment }
    return {
      directory: event.directory,
      payload: {
        ...event.payload,
        properties: data,
        current: { ...current, data } as CurrentDelta,
      } as ServerEvent,
    }
  }
  if (event.payload.type !== "message.part.delta") return event
  return {
    directory: event.directory,
    payload: {
      ...event.payload,
      properties: {
        ...event.payload.properties,
        delta: fragment,
        ...(accumulator.offset === undefined ? {} : { offset: accumulator.offset }),
      },
    },
  }
}

export function coalesceServerEvents(events: QueuedServerEvent[]) {
  const output: QueuedServerEvent[] = []
  // Independent delta fields can merge across each other; every lifecycle or
  // snapshot event is an ordering barrier. Tuple encoding avoids delimiter collisions.
  const pending = new Map<string, number>()
  events.forEach((event) => {
    const current = currentDelta(event.payload.current)
    if (current) {
      const key = `current|${keyPart(event.directory)}${currentDeltaKey(current)}`
      const index = pending.get(key)
      const previous = index === undefined ? undefined : output[index]
      if (previous && index !== undefined) {
        const merged = mergeDeltaEvents(previous, event)
        if (merged) {
          output[index] = merged
          return
        }
        // The size cap is a soft barrier for this key. Keep appending in wire
        // order while making the newest chunk the future merge target.
        pending.set(key, output.length)
        output.push(event)
        return
      }
      pending.set(key, output.length)
      output.push(event)
      return
    }
    if (event.payload.type !== "message.part.delta") {
      // Any non-delta event is a barrier: no delta may merge across it.
      pending.clear()
      output.push(event)
      return
    }
    const props = event.payload.properties
    const key = `v1|${keyPart(event.directory)}${keyPart(props.sessionID)}${keyPart(props.messageID)}${keyPart(props.partID)}${keyPart(props.field)}`
    const existingIndex = pending.get(key)
    if (existingIndex !== undefined) {
      const merged = mergeDeltaEvents(output[existingIndex], event)
      if (merged) {
        output[existingIndex] = merged
        return
      }
      pending.set(key, output.length)
      output.push(event)
      return
    }
    output.push({
      directory: event.directory,
      payload: { ...event.payload, properties: { ...props } },
    })
    pending.set(key, output.length - 1)
  })
  return output
}

function mergeDeltaEvents(previous: QueuedServerEvent, event: QueuedServerEvent): QueuedServerEvent | undefined {
  const priorCurrent = currentDelta(previous.payload.current)
  const nextCurrent = currentDelta(event.payload.current)
  if (priorCurrent && nextCurrent && priorCurrent.type === nextCurrent.type) {
    const priorFragment = currentDeltaFragment(priorCurrent)
    const nextFragment = currentDeltaFragment(nextCurrent)
    if (priorFragment.length + nextFragment.length > MAX_COALESCED_DELTA_CHARS) return undefined
    const fragment = priorFragment + nextFragment
    const data =
      nextCurrent.type === "session.compaction.delta" || nextCurrent.type === "session.next.compaction.delta"
        ? { ...nextCurrent.data, text: fragment }
        : { ...nextCurrent.data, delta: fragment }
    return {
      directory: event.directory,
      payload: {
        ...event.payload,
        properties: data,
        current: { ...nextCurrent, data } as CurrentDelta,
      } as ServerEvent,
    }
  }

  if (previous.payload.type !== "message.part.delta" || event.payload.type !== "message.part.delta") return undefined
  const previousProps = previous.payload.properties
  const nextProps = event.payload.properties
  if ((previousProps.offset === undefined) !== (nextProps.offset === undefined)) return undefined
  if (previousProps.offset !== undefined && nextProps.offset !== previousProps.offset + previousProps.delta.length)
    return undefined
  if (previousProps.delta.length + nextProps.delta.length > MAX_COALESCED_DELTA_CHARS) return undefined
  return {
    directory: event.directory,
    payload: {
      ...event.payload,
      properties: {
        ...nextProps,
        delta: previousProps.delta + nextProps.delta,
        ...(previousProps.offset === undefined ? {} : { offset: previousProps.offset }),
      },
    },
  }
}

function keyPart(value: string | number) {
  const text = String(value)
  return `${text.length}:${text}`
}

function currentDelta(event: NativeEvent | undefined): CurrentDelta | undefined {
  if (
    event?.type === "session.text.delta" ||
    event?.type === "session.reasoning.delta" ||
    event?.type === "session.tool.input.delta" ||
    event?.type === "session.compaction.delta" ||
    event?.type === "session.next.text.delta" ||
    event?.type === "session.next.reasoning.delta" ||
    event?.type === "session.next.tool.input.delta" ||
    event?.type === "session.next.compaction.delta"
  )
    return event
  return undefined
}

function currentDeltaKey(event: CurrentDelta) {
  if (event.type === "session.tool.input.delta" || event.type === "session.next.tool.input.delta")
    return `type|${keyPart(event.type)}${keyPart(event.data.sessionID)}${keyPart(event.data.assistantMessageID)}${keyPart(event.data.callID)}`
  if (event.type === "session.compaction.delta") return `type|${keyPart(event.type)}${keyPart(event.data.sessionID)}`
  if (event.type === "session.next.compaction.delta")
    return `type|${keyPart(event.type)}${keyPart(event.data.sessionID)}${keyPart(event.data.messageID)}`
  if (event.type === "session.next.text.delta")
    return `type|${keyPart(event.type)}${keyPart(event.data.sessionID)}${keyPart(event.data.assistantMessageID)}${keyPart(event.data.textID)}`
  if (event.type === "session.next.reasoning.delta")
    return `type|${keyPart(event.type)}${keyPart(event.data.sessionID)}${keyPart(event.data.assistantMessageID)}${keyPart(event.data.reasoningID)}`
  return `type|${keyPart(event.type)}${keyPart(event.data.sessionID)}${keyPart(event.data.assistantMessageID)}${keyPart(event.data.ordinal)}`
}

function currentDeltaFragment(event: CurrentDelta) {
  return event.type === "session.compaction.delta" || event.type === "session.next.compaction.delta"
    ? event.data.text
    : event.data.delta
}

/**
 * Reconstructible session content is useful only to a foreground timeline.
 * This includes full settlement/snapshot frames as well as token deltas: a
 * hidden session's reducer already discards the same classes and repairs from
 * authoritative history on activation. Filtering here prevents a multi-MiB
 * tool-success/part snapshot from consuming renderer queue budget merely to be
 * discarded later. Status, permissions/questions, moves/renames and other
 * non-content lifecycle metadata still pass through. With no registered
 * authority the historical allow-all behavior is preserved.
 */
export function shouldDispatchSessionStreamFrame(
  type: string,
  sessionID: unknown,
  interest?: StreamContentInterest,
) {
  if (!interest || typeof sessionID !== "string" || !isSessionStreamContentEvent(type)) return true
  return interest(sessionID)
}

function serverEventSessionID(payload: ServerEvent) {
  const properties = payload.properties
  if (properties && typeof properties === "object" && "sessionID" in properties) {
    const sessionID = (properties as { sessionID?: unknown }).sessionID
    if (typeof sessionID === "string") return sessionID
  }
  const current = payload.current
  if (!current || !("data" in current) || !current.data || typeof current.data !== "object") return
  if (!("sessionID" in current.data)) return
  const sessionID = (current.data as { sessionID?: unknown }).sessionID
  return typeof sessionID === "string" ? sessionID : undefined
}

export function resumeStreamAfterPageShow(event: PageTransitionEvent, start: () => unknown) {
  if (!event.persisted) return
  start()
}

export function streamContentSessionsForVisibility(sessions: readonly string[], hidden: boolean) {
  return hidden ? [] : sessions
}

export function repairActiveSessionContentAfterGap(
  sessions: Iterable<string>,
  invalidate: StreamContentInvalidator | undefined,
) {
  if (!invalidate) return
  for (const sessionID of sessions) invalidate(sessionID, true)
}

export function streamInterestUpdatePriority(_sessions: readonly string[]): ServerRequestPriority {
  // Keep this mutation off the ordinary finite-request FIFO: it admits or
  // releases live session content and must remain responsive under hydration.
  return "control"
}

type ServerEventEmitter = ReturnType<typeof createGlobalEmitter<{ [key: string]: ServerEvent }>>

const requestQoSRegistry = new Map<string, { origin: string; scheduler: ServerRequestScheduler }>()
const streamQoSRegistry = new Map<string, { origin: string; snapshot: () => unknown }>()
const serverOrigin = (url: string) => {
  try {
    return new URL(url).origin
  } catch {
    return url.split("?")[0] ?? url
  }
}

const createStreamSubscriberID = () => {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `sub_${crypto.randomUUID()}`
  } catch {
    // Locked-down runtimes can expose crypto while rejecting randomUUID.
  }
  return `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`
}

try {
  const target = globalThis as typeof globalThis & {
    __opencodeServerRequestQoS?: () => unknown
    __opencodeServerStreamQoS?: () => unknown
  }
  target.__opencodeServerRequestQoS = () =>
    Object.fromEntries(
      [...requestQoSRegistry.entries()].map(([scope, entry]) => [
        scope,
        { origin: entry.origin, ...entry.scheduler.snapshot() },
      ]),
    )
  target.__opencodeServerStreamQoS = () =>
    Object.fromEntries(
      [...streamQoSRegistry.entries()].map(([scope, entry]) => [scope, { origin: entry.origin, ...entry.snapshot() as object }]),
    )
} catch {
  // Tests/SSR may not expose a mutable global. Scheduler operation is unaffected.
}

type ServerSDKBase = {
  server: ServerConnection.Any
  scope: ServerScope
  protocol: Promise<ServerProtocol>
  protocolKind: Accessor<ServerProtocol | undefined>
  url: string
  fetch: typeof globalThis.fetch | undefined
  client: ReturnType<typeof createSdkForServer>
  api: CompatibleApi
  promptRevisions: ReturnType<typeof createPromptRevisionOperations>
  currentApi: ServerApi
  /** Shared admission control for finite requests targeting this server. */
  requests: ServerRequestScheduler
  event: {
    on: ServerEventEmitter["on"]
    listen: ServerEventEmitter["listen"]
    start: () => Promise<void> | undefined
    /** Temporary stream lease for committed inactive-server inspector views. */
    acquire: () => () => void
    setStreamContentInterest: (interest: StreamContentInterest, invalidate?: StreamContentInvalidator) => () => void
    setStreamContentSessions: (sessions: Iterable<string>) => void
  }
  createClient: (
    opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">,
  ) => ReturnType<typeof createSdkForServer>
}

function createServerSdkContextBase(server: ServerConnection.Any, scope: ServerScope): ServerSDKBase {
  const platform = usePlatform()
  const abort = new AbortController()
  // One scheduler per live server context. The SSE stream intentionally stays
  // outside this gate. Session-interest mutations use the scheduler's separate
  // single-request control lane, so ordinary finite work cannot occupy their
  // admission slot; speculative work remains bounded in the ordinary pool.
  const requests = createServerRequestScheduler({ concurrency: 5, backgroundConcurrency: 2, controlConcurrency: 1 })
  const streamSubscriber = createStreamSubscriberID()
  let streamSessions: string[] = []
  let streamSessionSet = new Set<string>()
  let streamSessionsKey = "[]"
  let hidden = typeof document !== "undefined" && document.visibilityState === "hidden"
  const effectiveStreamSessions = () => streamContentSessionsForVisibility(streamSessions, hidden)
  let remoteInterestFailures = 0
  let remoteInterestRetry: ReturnType<typeof setTimeout> | undefined
  const qosEntry = { origin: serverOrigin(server.http.url), scheduler: requests }
  requestQoSRegistry.set(scope, qosEntry)
  onCleanup(() => {
    if (requestQoSRegistry.get(scope) === qosEntry) requestQoSRegistry.delete(scope)
  })

  const interestURL = (() => {
    try {
      const base = server.http.url.endsWith("/") ? server.http.url : `${server.http.url}/`
      return new URL("global/event/interest", base).href
    } catch {
      return `${server.http.url.replace(/\/$/, "")}/global/event/interest`
    }
  })()

  let streamInterestGeneration = 0
  let effectiveInterestKey = "[]"
  const remoteInterest = createLatestStateRequest<{ generation: number; sessions: readonly string[] }>({
    kind: "stream-interest",
    key: (value) => `${value.generation}:${JSON.stringify(value.sessions)}`,
    signal: abort.signal,
    promote: () => requests.promote("stream-interest", "critical"),
    schedule: (run, options) => requests.schedule(streamInterestUpdatePriority(effectiveStreamSessions()), run, options),
    rebase: (value, generation) => {
      if (!Number.isSafeInteger(generation) || generation < 0) return undefined
      const next = Math.max(streamInterestGeneration, value.generation, generation) + 1
      if (!Number.isSafeInteger(next)) return undefined
      streamInterestGeneration = next
      return { ...value, generation: next }
    },
    send: async (value, signal) => {
      const headers = new Headers({ "content-type": "application/json" })
      if (server.http.password) {
        headers.set(
          "authorization",
          `Basic ${authTokenFromCredentials({ username: server.http.username, password: server.http.password })}`,
        )
      }
      const fetcher = platform.fetch ?? globalThis.fetch
      const response = await fetcher(interestURL, {
        method: "POST",
        headers,
        body: JSON.stringify({ subscriber: streamSubscriber, ...value }),
        signal,
      })
      if (response.status === 404 || response.status === 405) return { status: "unsupported" }
      if (!response.ok) throw new Error(`stream interest update failed (${response.status})`)
      const result = await response.json().catch(() => undefined)
      if (!result || typeof result !== "object") return { status: "unsupported" }
      const applied = result as { updated?: unknown; generation?: unknown }
      if (applied.generation !== undefined && (!Number.isSafeInteger(applied.generation) || (applied.generation as number) < 0))
        throw new Error("stream interest response had an invalid generation")
      if (applied.updated !== true) {
        if (typeof applied.generation === "number" && applied.generation >= value.generation)
          return { status: "superseded", generation: applied.generation }
        if (typeof applied.generation === "number")
          throw new Error(`stream interest generation ${value.generation} was not applied`)
        return { status: "deferred" }
      }
      if (typeof applied.generation === "number" && applied.generation !== value.generation) {
        if (applied.generation > value.generation) return { status: "superseded", generation: applied.generation }
        throw new Error(`stream interest generation ${value.generation} received older acknowledgement`)
      }
      remoteInterestFailures = 0
      return { status: "updated" }
    },
    onBlocked: (reason) => console.warn("[event-stream] stream interest control blocked", { reason }),
    onFailure: () => {
      if (abort.signal.aborted || remoteInterest.snapshot().unsupported || !remoteInterest.snapshot().ready) return
      remoteInterestFailures++
      if (remoteInterestRetry !== undefined) return
      const delay = Math.min(2_000, 100 * 2 ** Math.min(remoteInterestFailures, 4))
      remoteInterestRetry = setTimeout(() => {
        remoteInterestRetry = undefined
        remoteInterest.retry()
      }, delay)
    },
  })
  remoteInterest.setDesired({ generation: streamInterestGeneration, sessions: [] })
  const updateEffectiveStreamInterest = () => {
    const sessions = effectiveStreamSessions()
    const key = JSON.stringify(sessions)
    if (key === effectiveInterestKey) return
    effectiveInterestKey = key
    if (streamInterestGeneration >= Number.MAX_SAFE_INTEGER) {
      remoteInterest.block("stream interest generation exhausted")
      return
    }
    streamInterestGeneration++
    remoteInterest.setDesired({ generation: streamInterestGeneration, sessions })
  }

  const setStreamContentSessions = (sessions: Iterable<string>) => {
    const next = normalizeStreamInterestSessions(sessions)
    const key = JSON.stringify(next)
    if (key === streamSessionsKey) return
    streamSessions = next
    streamSessionSet = new Set(next)
    // A hidden session removed from active timeline interest keeps its stale
    // latch in ServerSession and repairs on its next activation. It no longer
    // needs a visibility-restore repair now. Prune old IDs here so repeatedly
    // switching sessions while hidden cannot grow this set across the lifetime
    // of a hidden window.
    for (const sessionID of hiddenDirtySessions) {
      if (!streamSessionSet.has(sessionID)) hiddenDirtySessions.delete(sessionID)
    }
    streamSessionsKey = key
    updateEffectiveStreamInterest()
  }

  const eventFetch = (() => {
    if (!platform.fetch || !server) return
    try {
      const url = new URL(server.http.url)
      const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1"
      if (url.protocol === "http:" && !loopback) return platform.fetch
    } catch {
      return
    }
  })()

  // EventSource-style contexts cannot rely on headers alone (some embedded
  // webviews drop Authorization on cross-origin streams), so the dedicated
  // stream fetcher adds the auth_token query parameter and interest headers.
  // Parsing/cursor continuity is intentionally tiny and local; reconnect policy
  // remains owned by this context rather than a second hidden retry loop inside
  // the generated all-endpoints SDK.
  const sseFetch = eventStreamFetch(eventFetch ?? globalThis.fetch, server.http, {
    subscriber: streamSubscriber,
    sessions: effectiveStreamSessions,
    generation: () => streamInterestGeneration,
  })
  const streamCursor: ServerEventStreamCursor = {}
  const streamURL = (path: string) => {
    const base = server.http.url.endsWith("/") ? server.http.url : `${server.http.url}/`
    return new URL(path, base).href
  }
  const protocolFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    requests.schedule("critical", () => (platform.fetch ?? globalThis.fetch)(input, init), {
      signal: init?.signal ?? undefined,
      kind: "protocol-detect",
    })) as typeof globalThis.fetch
  const protocol = detectServerProtocol(server.http, protocolFetch)
  const [protocolKindResource] = createResource(
    () => protocol,
    (value) => value,
  )
  const protocolPending = trackPending("server.protocol")
  void protocol.finally(protocolPending)
  const protocolKind = () => protocolKindResource.latest
  const emitter = createGlobalEmitter<{
    [key: string]: ServerEvent
  }>()

  const FLUSH_FRAME_MS = 16
  const HIDDEN_FLUSH_MS = 1_000
  const STREAM_YIELD_MS = 8
  const FLUSH_BUDGET_MS = 6
  // Reconnect backoff: a fixed 250ms retry turns every server stall into a
  // reconnect storm (4 req/s per server) that adds listeners faster than the
  // OS reaps half-open sockets, compounding the overload. Back off
  // exponentially with jitter so a struggling server gets breathing room.
  const RECONNECT_BASE_MS = 250
  const RECONNECT_MAX_MS = 15_000
  // Preserve lifecycle order and bound reducer work per task. The socket reader
  // keeps pulling independently; the local queue is byte/count bounded and can
  // repair through hydration if the renderer cannot keep up.
  const EVENTS_PER_FLUSH = 128
  let streamContentInterest: StreamContentInterest | undefined
  let streamContentInvalidator: StreamContentInvalidator | undefined
  const queue = createServerEventQueue({
    onSessionContentDropped(sessionID) {
      streamContentInvalidator?.(sessionID, true)
    },
  })
  let hiddenDirtyGlobal = false
  const hiddenDirtySessions = new Set<string>()
  // The server can report suppression for any busy session while the page is
  // hidden, but only locally advertised timelines need an eager visibility
  // repair. Other cached sessions retain their stale latch in ServerSession and
  // repair when activated. Keep this set within the stream-interest cap instead
  // of growing with every session running on the server.
  const markHiddenDirtySession = (sessionID: string) => {
    if (streamSessionSet.has(sessionID)) hiddenDirtySessions.add(sessionID)
  }
  let reconnectFailures = 0
  const streamStats = {
    framesRead: 0,
    controlFramesSkipped: 0,
    interestFramesSkipped: 0,
    hiddenFramesSkipped: 0,
    legacySyncSkipped: 0,
    flushes: 0,
    flushEvents: 0,
    flushTotalMs: 0,
    flushMaxMs: 0,
    continuedFlushes: 0,
  }
  const streamQoSEntry = {
    origin: serverOrigin(server.http.url),
    snapshot: () => ({
      hidden,
      advertisedSessions: effectiveStreamSessions().length,
       remoteInterestReady: remoteInterest.snapshot().ready,
       remoteInterestUnsupported: remoteInterest.snapshot().unsupported,
      remoteInterestFailures,
      reconnectFailures,
      hiddenDirtySessions: hiddenDirtySessions.size,
      queue: queue.snapshot(),
      ...streamStats,
    }),
  }
  streamQoSRegistry.set(scope, streamQoSEntry)
  onCleanup(() => {
    if (streamQoSRegistry.get(scope) === streamQoSEntry) streamQoSRegistry.delete(scope)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = 0

  const receive = queue.push
  const flush = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (queue.size === 0) return
    const flushStartedAt = performance.now()
    let processed = 0
    batch(() => {
      processed = drainServerEventQueue(
        queue,
        (event) => {
          // Interest can change after a frame was queued (e.g. the user
          // switches tabs before this 16ms batch flushes). Re-check at the last
          // responsible moment so already-buffered background deltas do not
          // leak through the emitter/reducers; rejecting one also records the
          // session as stale through the registered authority.
          if (
            !shouldDispatchSessionStreamFrame(
              String(event.payload.type),
              serverEventSessionID(event.payload),
              streamContentInterest,
            )
          )
            return
          emitter.emit(event.directory, event.payload)
        },
        {
          maxEvents: EVENTS_PER_FLUSH,
          budgetMs: FLUSH_BUDGET_MS,
        },
      )
    })
    const flushMs = Math.max(0, performance.now() - flushStartedAt)
    streamStats.flushes += 1
    streamStats.flushEvents += processed
    streamStats.flushTotalMs += flushMs
    streamStats.flushMaxMs = Math.max(streamStats.flushMaxMs, flushMs)
    if (queue.size > 0) streamStats.continuedFlushes += 1
    last = performance.now()
    if (perf.enabled) perf.frame()
    if (queue.size > 0) schedule()
  }

  const schedule = () => {
    if (timer !== undefined) return
    const elapsed = performance.now() - last
    const interval = hidden ? HIDDEN_FLUSH_MS : FLUSH_FRAME_MS
    timer = setTimeout(() => flush(), Math.max(0, interval - elapsed))
  }

  let streamErrorLogged = false
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  let attempt: AbortController | undefined
  let run: Promise<void> | undefined
  let started = false
  let generation = 0

  const reconnectDelay = () => {
    const capped = Math.min(reconnectFailures, 6)
    const base = Math.max(RECONNECT_BASE_MS, streamCursor.retryMs ?? 0)
    const backoff = base * 2 ** capped
    const delay = Math.min(backoff, RECONNECT_MAX_MS)
    // Full jitter so N servers/clients don't retry in lockstep.
    return delay / 2 + Math.random() * (delay / 2)
  }

  const start = () => {
    if (started) return run
    started = true
    const active = ++generation
    const previous = run
    const current = (async () => {
      if (previous) await previous
      const streamKey = ServerConnection.key(server)
      // oxlint-disable-next-line no-unmodified-loop-condition -- `started` is set to false by stop() which also aborts; both flags are checked to allow graceful exit
      while (!abort.signal.aborted && started && generation === active) {
        attempt = new AbortController()
        const attemptStartedAt = Date.now()
        const attemptFramesBefore = streamStats.framesRead
        remoteInterest.setReady(false)
        const onAbort = () => {
          attempt?.abort()
        }
        abort.signal.addEventListener("abort", onAbort)
        const connectedAt = performance.now()
        try {
          const kind = await protocol
          const events = streamServerEvents<NativeEvent | { directory?: string; payload: OpenCodeEvent }>({
            url: streamURL(kind === "v1" ? "global/event" : "api/event"),
            fetch: sseFetch,
            signal: attempt.signal,
            cursor: streamCursor,
          })
          let yielded = Date.now()
          for await (const event of events) {
            streamStats.framesRead += 1
            // Any delivered domain frame proves the server is up; transport
            // heartbeats keep the socket alive but are not application events.
            markServerStreamLive(streamKey)
            streamErrorLogged = false
            const frameKind =
              "payload" in event
                ? String((event.payload as { type?: unknown }).type ?? "unknown")
                : String((event as { type?: unknown }).type ?? "unknown")
            const frameProps =
              "payload" in event
                ? (event.payload as { properties?: unknown }).properties
                : (event as { data?: unknown }).data
            const frameSession =
              frameProps !== null && typeof frameProps === "object"
                ? (frameProps as Record<string, unknown>).sessionID
                : undefined
            phaseTrace.frame(frameKind, typeof frameSession === "string" ? frameSession : undefined)
            if (frameKind === "server.connected") {
              // The server registers the subscriber state before this frame can
              // become observable. Re-assert the latest active set to cover a
              // tab switch that raced with construction of the request headers.
              remoteInterest.setReady(true)
            }
            if (frameKind === STREAM_SESSION_STALE_EVENT) {
              streamStats.controlFramesSkipped += 1
              if (typeof frameSession === "string") {
                if (hidden) {
                  markHiddenDirtySession(frameSession)
                  // A hidden renderer intentionally advertised zero timeline
                  // interest. Remember the stale fact, but do not launch an HTTP
                  // repair that cannot produce visible UI until the page returns.
                  streamContentInvalidator?.(frameSession, false)
                } else streamContentInvalidator?.(frameSession, true)
              }
              if (Date.now() - yielded >= STREAM_YIELD_MS) {
                await wait(0)
                yielded = Date.now()
              }
              continue
            }
            if (frameKind === STREAM_PROGRESS_EVENT) {
              streamStats.controlFramesSkipped += 1
              // Cursor-bearing transport bookkeeping only. The generated SDK
              // consumes its SSE id before yielding this data frame, so nothing
              // needs to enter Solid stores or the renderer event queue.
              if (Date.now() - yielded >= STREAM_YIELD_MS) {
                await wait(0)
                yielded = Date.now()
              }
              continue
            }
            // Readiness alone is not recovery: overflowing streams can reconnect,
            // deliver server.connected, and immediately fail again.
            if (performance.now() - connectedAt >= 30_000) reconnectFailures = 0
            const legacy = "payload" in event
            if (legacy && frameKind === "sync") {
              streamStats.legacySyncSkipped += 1
              if (Date.now() - yielded >= STREAM_YIELD_MS) {
                await wait(0)
                yielded = Date.now()
              }
              continue
            }
            if (!shouldDispatchSessionStreamFrame(frameKind, frameSession, streamContentInterest)) {
              streamStats.interestFramesSkipped += 1
              // The session authority records the missed-content fact before
              // returning false. Keep reading the socket, but skip adaptation,
              // byte accounting, coalescing, emitter fan-out and Solid work for
              // a delta no mounted timeline can consume.
              if (Date.now() - yielded >= STREAM_YIELD_MS) {
                await wait(0)
                yielded = Date.now()
              }
              continue
            }
            if (hidden && isSessionStreamContentEvent(frameKind)) {
              streamStats.hiddenFramesSkipped += 1
              // While occluded there is no useful consumer for ANY
              // reconstructible timeline content, not merely token deltas.
              // Drop before legacy/native adaptation, queue byte accounting and
              // reducer fan-out; visible restoration hydrates only these exact
              // sessions from authoritative history.
              if (typeof frameSession === "string") {
                markHiddenDirtySession(frameSession)
                streamContentInvalidator?.(frameSession, false)
              } else hiddenDirtyGlobal = true
              if (Date.now() - yielded >= STREAM_YIELD_MS) {
                await wait(0)
                yielded = Date.now()
              }
              continue
            }
            const directory = legacy ? (event.directory ?? "global") : (event.location?.directory ?? "global")
            // `/api/event` is the same native protocol surface consumed by the
            // promise client; the generated SDK transport carries the SSE cursor
            // correctly but its checked-in event union can lag one schema field
            // until codegen runs. Normalize through the protocol-owned adapter.
            const payload = legacy
              ? adaptLegacySessionEvent(event.payload as unknown as Event)
              : adaptServerEvent(event as NativeEvent)
            const dispatchedAt = performance.now()
            receive({ directory, payload })
            phaseTrace.dispatch(performance.now() - dispatchedAt)
            // A replay cursor that fell outside the server ring is a repair
            // signal, not a normal domain event. Keep the diagnostic frame,
            // then enqueue a connected barrier so directory/session stores
            // perform their existing snapshot hydration path immediately.
            if ((payload as { type?: string }).type === "server.stream.gap") {
              const gapProps =
                "properties" in payload
                  ? (payload.properties as Record<string, unknown> | undefined)
                  : (payload as { data?: Record<string, unknown> }).data
              phaseTrace.gap({ requested: gapProps?.requested, latest: gapProps?.latest })
              // A cursor gap can include lost timeline content for every
              // currently interested session. The global connected barrier
              // below repairs indexes, but only this session owner can hydrate
              // authoritative history for active timelines. Snapshot the
              // bounded advertised set because invalidation may resume interest.
              repairActiveSessionContentAfterGap([...streamSessionSet], streamContentInvalidator)
              receive({
                directory,
                payload: { id: payload.id, type: "server.connected", properties: { repair: true } } as ServerEvent,
              })
            }
            schedule()
            // Do not stop pulling SSE because the renderer queue is busy. The
            // queue itself is bounded by both bytes and item count. Reconstructible
            // content pressure repairs only the affected session; only loss of
            // non-reconstructible state falls back to a global barrier. Sleeping here used to
            // turn local reducer pressure into TCP/server subscriber pressure,
            // which is precisely how several concurrent high-output sessions
            // could strand every stream behind one slow renderer.

            if (Date.now() - yielded < STREAM_YIELD_MS) continue
            yielded = Date.now()
            await wait(0)
          }
          if (!attempt.signal.aborted) {
            console.warn("[global-sdk] event stream ended", JSON.stringify({
              subscriber: streamSubscriber,
              protocol: kind,
              origin: (() => {
                try {
                  return new URL(server.http.url).origin
                } catch {
                  return "invalid-url"
                }
              })(),
              durationMs: Date.now() - attemptStartedAt,
              framesRead: streamStats.framesRead - attemptFramesBefore,
              cursorPresent: streamCursor.lastEventID !== undefined,
              reconnectAttempt: reconnectFailures + 1,
            }))
            markServerStreamDead(streamKey)
            reconnectFailures++
            phaseTrace.reconnect({ failures: reconnectFailures })
          }
        } catch (error) {
          if (!isStreamClosed(error, attempt?.signal) && !streamErrorLogged) {
            streamErrorLogged = true
            const errorDetails =
              error instanceof Error
                ? { name: error.name }
                : error && typeof error === "object"
                  ? Object.fromEntries(
                      Object.entries(error).filter(([key]) => /^(name|code|status|statusText)$/i.test(key)),
                    )
                  : { name: typeof error }
            // Renderer console spying stringifies extra arguments as
            // `[object Object]`; emit a bounded JSON string so transport
            // failures remain diagnosable in the desktop log. Keep raw error
            // messages out because fetch errors can contain the secret SSE URL.
            console.error("[global-sdk] event stream failed", JSON.stringify({
              // Keep the origin for server correlation without logging URL
              // paths, query parameters, or any configured credentials.
              origin: (() => {
                try {
                  return new URL(server.http.url).origin
                } catch {
                  return "invalid-url"
                }
              })(),
              fetch: eventFetch ? "platform" : "webview",
              reconnectAttempt: reconnectFailures + 1,
              cursorPresent: streamCursor.lastEventID !== undefined,
              error: errorDetails,
            }))
          }
          // A genuine failure (not an intentional stop/abort) means the server is
          // unreachable: drop liveness so the health poll resumes its checks.
          if (!isStreamClosed(error, attempt?.signal)) {
            markServerStreamDead(streamKey)
            reconnectFailures++
            phaseTrace.reconnect({ failures: reconnectFailures })
          }
        } finally {
          abort.signal.removeEventListener("abort", onAbort)
          attempt = undefined
          remoteInterest.setReady(false)
        }

        if (abort.signal.aborted || !started || generation !== active) return
        await wait(reconnectDelay())
      }
    })().finally(() => {
      if (run !== current) return
      run = undefined
      flush()
    })
    run = current
    return run
  }

  const stop = () => {
    started = false
    generation++
    attempt?.abort()
  }

  // The full ServerSync retains the existing persistent stream via pin().
  // An inactive-server inspector instead holds a cancellable temporary
  // lease, sharing that same socket if ServerSync is already active.
  const streamLifetime = createServerEventLifetime({
    begin: () => { void start() },
    stop,
  })
  onMount(() => {
    makeEventListener(window, "pagehide", streamLifetime.pagehide)
    makeEventListener(window, "pageshow", (event) => resumeStreamAfterPageShow(event, streamLifetime.pageshow))
    makeEventListener(document, "visibilitychange", () => {
      hidden = document.visibilityState === "hidden"
      // Visibility changes the EFFECTIVE transport interest even when the set
      // of mounted/active timelines itself did not change. Keep lifecycle/status
      // frames flowing, but stop timeline bytes at the server while occluded.
      updateEffectiveStreamInterest()
      if (hidden) {
        // Keep the stream alive, but do not spend renderer work reducing token
        // fragments while Chromium has throttled the window. Record exactly
        // which sessions lost reconstructible content instead of forcing every
        // active project through a global bootstrap on visibility restore.
        queue.dropWhere(
          (event) => isSessionStreamContentEvent(String(event.payload.type)),
          (event) => {
            const sessionID = serverEventSessionID(event.payload)
            if (sessionID) {
              markHiddenDirtySession(sessionID)
              streamContentInvalidator?.(sessionID, false)
            } else hiddenDirtyGlobal = true
          },
        )
        schedule()
        return
      }
      for (const sessionID of hiddenDirtySessions) streamContentInvalidator?.(sessionID, true)
      hiddenDirtySessions.clear()
      if (hiddenDirtyGlobal) {
        hiddenDirtyGlobal = false
        receive({
          directory: "global",
          payload: {
            id: "evt_visibility_refresh",
            type: "server.connected",
            properties: { repair: true },
          } as ServerEvent,
        })
      }
      flush()
    })
  })

  onCleanup(() => {
    streamLifetime.dispose()
    abort.abort()
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    // This context and all of its listeners are being destroyed. Replaying a
    // potentially thousands-event renderer backlog synchronously during teardown
    // cannot produce useful UI and turns navigation/close into a long task.
    queue.clear()
    if (remoteInterestRetry !== undefined) clearTimeout(remoteInterestRetry)
    remoteInterestRetry = undefined
    remoteInterest.dispose()
  })

  const sdk = createSdkForServer({
    server: server.http,
    fetch: platform.fetch,
    throwOnError: true,
  })
  const currentApi: ServerApi = createApiForServer({ server: server.http, fetch: platform.fetch })
  const legacy = (directory?: string) =>
    createSdkForServer({
      server: server.http,
      fetch: platform.fetch,
      throwOnError: true,
      directory,
    })
  const api = createCompatibleApi({
    protocol,
    current: currentApi,
    legacy,
    server: server.http,
    fetch: platform.fetch,
    scheduleControl: (kind, run) => requests.schedule("control", run, { kind }),
  })

  return {
    server,
    scope,
    protocol,
    protocolKind,
    url: server.http.url,
    fetch: platform.fetch,
    client: sdk,
    api,
    promptRevisions: createPromptRevisionOperations(api.promptRevisor),
    currentApi,
    requests,
    event: {
      on: emitter.on.bind(emitter),
      listen: emitter.listen.bind(emitter),
      start: () => {
        streamLifetime.pin()
        return run
      },
      acquire: streamLifetime.acquire,
      setStreamContentInterest(interest, invalidate) {
        streamContentInterest = interest
        streamContentInvalidator = invalidate
        return () => {
          if (streamContentInterest === interest) streamContentInterest = undefined
          if (streamContentInvalidator === invalidate) streamContentInvalidator = undefined
        }
      },
      setStreamContentSessions,
    },
    createClient(opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">) {
      return createSdkForServer({
        server: server.http,
        fetch: platform.fetch,
        ...opts,
      })
    },
  }
}

export type ServerSDK = ServerSDKBase & {
  ensureDirSdkContext: (directory: string) => ReturnType<typeof createDirSdkContext>
}

export function createServerSdkContext(server: ServerConnection.Any, scope: ServerScope): ServerSDK {
  const sdk = createServerSdkContextBase(server, scope)
  return Object.assign(sdk, {
    ensureDirSdkContext: createRefCountMap((dir) => createDirSdkContext(dir, sdk)),
  })
}

export const { use: useServerSDK, provider: ServerSDKValueProvider } = createSimpleContext({
  name: "ServerSDK",
  init: (props: { value: Accessor<ServerSDK> }) => props.value,
})

export function useServerProtocol() {
  const serverSDK = useServerSDK()
  return createMemo(() => serverSDK().protocolKind())
}

type SDKEventMap = {
  [key in Event["type"]]: Extract<ServerEvent, { type: key }>
}

function createDirSdkContext(directory: string, serverSDK: ServerSDKBase) {
  const client = serverSDK.createClient({
    directory,
    throwOnError: true,
  })

  const emitter = createGlobalEmitter<SDKEventMap>()

  const unsub = serverSDK.event.on(directory, (event) => {
    emitter.emit(event.type, event)
  })
  onCleanup(unsub)

  return {
    scope: serverSDK.scope,
    protocol: serverSDK.protocol,
    directory,
    client,
    api: createCompatibleApi({
      protocol: serverSDK.protocol,
      current: serverSDK.currentApi,
      legacy: (next) => serverSDK.createClient({ directory: next ?? directory, throwOnError: true }),
      server: serverSDK.server.http,
      fetch: serverSDK.fetch,
      directory,
      scheduleControl: (kind, run) => serverSDK.requests.schedule("control", run, { kind }),
    }),
    event: emitter,
    get url() {
      return serverSDK.url
    },
    createClient(opts: Parameters<typeof serverSDK.createClient>[0]) {
      return serverSDK.createClient(opts)
    },
  }
}
