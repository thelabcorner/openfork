/**
 * One UI-facing request owner for explicit Session Resume.
 *
 * Resume clears a durable pause; it does not mean that provider execution has
 * completed. Coalesce only simultaneous clicks on one server API + Session.
 * Failures belong to the caller so every UI surface can report a rejected
 * recovery rather than silently appearing to work.
 */
const pendingResumes = new WeakMap<object, Map<string, Promise<void>>>()

export type SessionResumeApi = {
  resume(input: { sessionID: string }): Promise<unknown>
}

export function resumeSession(api: SessionResumeApi, sessionID: string): Promise<void> {
  const owner = api as object
  const pending = pendingResumes.get(owner) ?? new Map<string, Promise<void>>()
  const existing = pending.get(sessionID)
  if (existing) return existing

  const request = Promise.resolve()
    .then(() => api.resume({ sessionID }))
    .then((result) => {
      if (
        result === false ||
        (result !== null && typeof result === "object" && "data" in result && result.data === false)
      ) {
        throw new Error("Session Resume was not acknowledged: execution recovery may still be fenced")
      }
    })
  pending.set(sessionID, request)
  pendingResumes.set(owner, pending)
  void request
    .finally(() => {
      if (pending.get(sessionID) === request) pending.delete(sessionID)
      if (pending.size === 0 && pendingResumes.get(owner) === pending) pendingResumes.delete(owner)
    })
    .catch(() => {
      // Only the initiating UI controls failure presentation.
    })
  return request
}
