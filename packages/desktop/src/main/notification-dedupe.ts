/**
 * Windows delivers the same SSE completion to every OpenFork window. The
 * Electron main process is the process-wide OS notification owner, so duplicate
 * renderer requests must collapse at this boundary, not just per renderer.
 *
 * The ID identifies an exact completed user turn. It is never derived from a
 * title or an idle timestamp, and unsuccessful sends are not marked delivered.
 */
export function createNativeNotificationDeduper(clock: () => number = Date.now) {
  const seen = new Map<string, number>()
  const retention = 24 * 60 * 60 * 1000
  const maxEntries = 1024
  return {
    has(identity: string | undefined) {
      if (!identity) return false
      const previous = seen.get(identity)
      return previous !== undefined && clock() - previous < retention
    },
    mark(identity: string | undefined) {
      if (!identity) return
      const now = clock()
      seen.delete(identity)
      seen.set(identity, now)
      for (const [key, time] of seen) {
        if (now - time < retention) break
        seen.delete(key)
      }
      while (seen.size > maxEntries) seen.delete(seen.keys().next().value!)
    },
  }
}
