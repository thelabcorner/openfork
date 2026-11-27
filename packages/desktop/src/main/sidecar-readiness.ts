/**
 * Current-process sidecar endpoint lease. A completed startup promise is only
 * evidence about the process that fulfilled it; it must not outlive that
 * process or let a delayed exit invalidate a newer endpoint.
 */
export function createSidecarReadiness<T>() {
  let generation = 0
  let current: { generation: number; value: T; stopped: false } | { generation: number; stopped: true } | undefined
  type Status = { readonly generation: number; readonly state: "starting" | "ready" | "stopped" }
  let status: Status = Object.freeze({ generation, state: "starting" })
  const subscribers = new Set<(status: Status) => void>()
  const emit = (next: Status) => {
    // Never give observers a mutable reference to internal readiness state.
    // Capture the exact transition so a reentrant observer cannot rewrite the
    // status delivered to later observers of the same transition.
    const snapshot = Object.freeze(next)
    status = snapshot
    for (const listener of subscribers) {
      try {
        listener(snapshot)
      } catch {
        // Observers are non-authoritative; a failing window/IPC subscriber
        // cannot abort the process generation's readiness transition.
      }
    }
  }

  return {
    begin() {
      generation += 1
      current = undefined
      emit({ generation, state: "starting" })
      return generation
    },
    publish(owner: number, value: T) {
      if (owner !== generation || current?.stopped) return false
      current = { generation: owner, value, stopped: false }
      emit({ generation, state: "ready" })
      return true
    },
    invalidate(owner: number) {
      if (owner !== generation || current?.stopped) return false
      current = { generation: owner, stopped: true }
      emit({ generation, state: "stopped" })
      return true
    },
    get() {
      return current?.stopped ? null : current?.value ?? null
    },
    // Status is intentionally independent of T: T can contain loopback
    // credentials and must not be broadcast on a generic status channel.
    status: () => status,
    subscribe: (listener: (status: Status) => void) => {
      subscribers.add(listener)
      try {
        listener(status)
      } catch {}
      return () => subscribers.delete(listener)
    },
  }
}
