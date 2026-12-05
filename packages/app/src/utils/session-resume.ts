/**
 * One UI-facing request owner for explicit Session Resume.
 *
 * Resume clears a durable pause; it does not mean that provider execution has
 * completed. Coalesce only simultaneous clicks on one server API + Session.
 * Failures belong to the caller so every UI surface can report a rejected
 * recovery rather than silently appearing to work.
 */
const pendingResumes = new WeakMap<object, Map<string, Promise<void>>>()

/** A resumed Session is a control-plane claim, not a retryable input parse. */
const blockedMessages: Record<string, string> = {
  SESSION_RECOVERY_UNCONTAINED:
    "The interrupted execution is still fenced because its effects or transcript cannot be proven safe. No work resumed.",
  SESSION_RECOVERY_RACE:
    "The session's recovery ownership changed during Resume. No work resumed; retry after ownership settles.",
  SESSION_RECOVERY_OWNED_ELSEWHERE:
    "Another OpenFork runtime owns this session's recovery. No work resumed.",
  SESSION_RECOVERY_BLOCKED:
    "Session recovery is blocked by unresolved execution evidence. No work resumed.",
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

/** SDK transports expose errors through different body/data envelopes. */
export function explainResumeError(error: unknown): Error {
  let current: unknown = error
  const visited = new Set<object>()
  for (let depth = 0; depth < 5; depth++) {
    const value = record(current)
    if (!value || visited.has(value)) break
    visited.add(value)
    const code = typeof value.code === "string" ? value.code : undefined
    if (code && blockedMessages[code])
      return new Error(blockedMessages[code], { cause: error })
    const nested = value.data ?? value.error ?? value.body ?? value.cause
    if (nested === undefined) break
    current = nested
  }
  return error instanceof Error ? error : new Error(String(error))
}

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
    .catch((error) => { throw explainResumeError(error) })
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
