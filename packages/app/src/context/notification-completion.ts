/**
 * One desktop completion per explicitly user-owned turn, not per session.idle.
 * Idle also occurs for stopped/recovered/host-run Sessions. Event provenance and
 * the completed assistant/input identity are authoritative; titles are not.
 *
 * Stream-local state is deliberately bounded. On reconnect we fail closed rather
 * than fabricating a completion from an unrelated, historical idle event.
 */
type EventLike = { type: string; properties?: unknown }
type State = {
  input?: string
  completed?: string
  notified: Set<string>
}
const MAX_SESSIONS = 256
const MAX_NOTIFIED_PER_SESSION = 24

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined
const id = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined

export function createCompletionNotificationGate() {
  const sessions = new Map<string, State>()
  const stateFor = (sessionID: string) => {
    const existing = sessions.get(sessionID)
    if (existing) return existing
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!)
    const state: State = { notified: new Set() }
    sessions.set(sessionID, state)
    return state
  }
  const admit = (sessionID: string, inputID: string, owner: unknown) => {
    const state = stateFor(sessionID)
    if (state.input === inputID) return
    state.input = owner === "user" ? inputID : undefined
    state.completed = undefined
  }

  return {
    observe(event: EventLike) {
      if (
        event.type !== "message.updated" &&
        event.type !== "session.next.prompted" &&
        event.type !== "session.next.synthetic.admitted" &&
        event.type !== "session.next.synthetic.promoted" &&
        event.type !== "session.next.input.completed" &&
        event.type !== "session.error"
      ) return
      const properties = object(event.properties)
      if (!properties) return
      if (event.type === "message.updated") {
        const info = object(properties.info)
        const sessionID = id(info?.sessionID)
        const messageID = id(info?.id)
        if (!sessionID || !messageID) return
        if (info?.role === "user") {
          admit(sessionID, messageID, object(info.provenance)?.owner)
          return
        }
        if (info?.role !== "assistant") return
        const state = sessions.get(sessionID)
        if (!state?.input || id(info.parentID) !== state.input) return
        const completed = object(info.time)?.completed
        if (typeof completed !== "number" || !Number.isFinite(completed)) return
        if (info.error != null || info.finish === "error") return
        state.completed = state.input
        return
      }
      const sessionID = id(properties.sessionID)
      if (!sessionID) return
      if (event.type === "session.next.prompted") {
        const messageID = id(properties.messageID)
        if (messageID) admit(sessionID, messageID, object(properties.provenance)?.owner)
        return
      }
      if (event.type === "session.next.synthetic.admitted" || event.type === "session.next.synthetic.promoted") {
        const messageID = id(properties.messageID)
        if (messageID) admit(sessionID, messageID, "host")
        return
      }
      if (event.type === "session.next.input.completed") {
        const state = sessions.get(sessionID)
        if (state?.input && state.input === properties.messageID) state.completed = state.input
        return
      }
      if (event.type === "session.error") {
        const state = sessions.get(sessionID)
        if (state) state.completed = undefined
      }
    },
    consumeIdle(sessionID: string | undefined, reason?: string) {
      if (!sessionID) return
      const state = sessions.get(sessionID)
      if (reason === "aborted") {
        if (state) state.completed = undefined
        return
      }
      const turnID = state?.completed
      if (!state || !turnID || state.notified.has(turnID)) return
      state.completed = undefined
      state.notified.add(turnID)
      if (state.notified.size > MAX_NOTIFIED_PER_SESSION) state.notified.delete(state.notified.values().next().value!)
      return turnID
    },
  }
}
