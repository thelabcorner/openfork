/**
 * V1 prompt-drain owner counts for memory attribution.
 *
 * This module stores ONLY small scalar snapshots keyed by an opaque local token.
 * It never holds WithParts objects, messages, Session IDs, Event payloads or
 * callbacks into a drain; inspecting the counters cannot materialize a Session.
 *
 * Snapshot counts describe the last full hydration. Resident counts follow
 * the raw projection and its applied events; the compacted view shares raw
 * objects and must not be added to the raw counts. Code units measure only
 * known large string fields, not V8 allocation or unique retained bytes.
 */
export type DrainResidentState = {
  residentMessages: number
  residentParts: number
  residentPayloadCodeUnits: number
  compactedMessages: number
  bufferedEvents: number
  pendingEvents: number
  staleDrains: number
  loadingDrains: number
}
const emptyResidentState = (): DrainResidentState => ({
  residentMessages: 0, residentParts: 0, residentPayloadCodeUnits: 0,
  compactedMessages: 0, bufferedEvents: 0, pendingEvents: 0, staleDrains: 0, loadingDrains: 0,
})
const residentKeys = Object.keys(emptyResidentState()) as Array<keyof DrainResidentState>
type Snapshot = { messages: number; parts: number; live: DrainResidentState }
const active = new Map<symbol, Snapshot>()
let maxConcurrent = 0

export function beginV1DrainResidency() {
  const token = Symbol()
  const entry: Snapshot = { messages: 0, parts: 0, live: emptyResidentState() }
  active.set(token, entry)
  maxConcurrent = Math.max(maxConcurrent, active.size)
  let closed = false
  return {
    updateHydratedSnapshot(messages: number, parts: number): void {
      if (closed) return
      if (!Number.isSafeInteger(messages) || messages < 0 ||
          !Number.isSafeInteger(parts) || parts < 0) {
        throw new RangeError("Invalid V1 drain residency snapshot")
      }
      entry.messages = messages
      entry.parts = parts
    },
    updateResidentState(state: DrainResidentState): void {
      if (closed) return
      // Explicit scalar copy, never retain caller objects or arbitrary fields.
      for (const key of residentKeys) {
        const value = state[key]
        entry.live[key] = Number.isSafeInteger(value) && value >= 0 ? value : 0
      }
    },
    close(): void {
      if (closed) return
      closed = true
      active.delete(token)
    },
  }
}

export function v1DrainResidencyStats() {
  let hydratedSnapshotMessages = 0
  let hydratedSnapshotParts = 0
  const live = emptyResidentState()
  for (const entry of active.values()) {
    hydratedSnapshotMessages += entry.messages
    hydratedSnapshotParts += entry.parts
    for (const key of residentKeys) live[key] += entry.live[key]
  }
  return {
    activeDrains: active.size,
    hydratedSnapshotMessages,
    hydratedSnapshotParts,
    ...live,
    maxConcurrent,
  }
}

/** For isolated tests only; never use to release production drains. */
export function resetV1DrainResidencyStatsForTest() {
  if (active.size > 0) throw new Error("Cannot reset live V1 drain measurements")
  maxConcurrent = 0
}

/** Cheap measurement of known payload strings only. No serialization,
 * recursive structured-data traversal, copying, or flattening of ropes. */
export function residentPartPayloadCodeUnits(part: unknown): number {
  if (!part || typeof part !== "object") return 0
  const p = part as { type?: string; text?: unknown; url?: unknown; prompt?: unknown; description?: unknown; state?: { raw?: unknown; output?: unknown; error?: unknown; attachments?: unknown } }
  const size = (value: unknown) => typeof value === "string" ? value.length : 0
  switch (p.type) {
    case "text": case "reasoning": return size(p.text)
    case "file": return size(p.url)
    case "subtask": return size(p.prompt) + size(p.description)
    case "tool": {
      let units = size(p.state?.raw) + size(p.state?.output) + size(p.state?.error)
      if (Array.isArray(p.state?.attachments)) {
        for (const file of p.state.attachments) units += size(file?.url)
      }
      return units
    }
    default: return 0
  }
}
