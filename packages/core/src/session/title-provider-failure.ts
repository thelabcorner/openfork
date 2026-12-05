/**
 * Provider failures for which an unchanged title-generation request cannot
 * succeed on immediate replay. This is intentionally a transport-independent
 * predicate: both V1 and current title runtimes may use it without inheriting
 * each other's provider SDK.
 *
 * Never log or return the raw error: upstream exceptions can contain URLs,
 * request content and secrets. Only inspect bounded error metadata/messages.
 */
export function isTerminalTitleProviderFailure(input: unknown): boolean {
  const pending: unknown[] = [input]
  const seen = new Set<object>()
  for (let i = 0; i < pending.length && i < 16; i++) {
    const value = pending[i]
    if (typeof value === "string") {
      if (/\b(?:401|403)\b.{0,80}\b(?:unauthori[sz]ed|forbidden|authentication|credential)\b/i.test(value)) return true
      if (/\b(?:unauthori[sz]ed|authentication (?:failed|rejected)|invalid api key|credential expired)\b/i.test(value)) return true
      if (/\b(?:no endpoints found|model (?:does not exist|not found)|unsupported model)\b/i.test(value)) return true
      continue
    }
    if (typeof value !== "object" || value === null || seen.has(value)) continue
    seen.add(value)
    const obj = value as Record<string, unknown>
    if (obj.isRetryable === false) return true
    if (obj.statusCode === 401 || obj.statusCode === 403 || obj.status === 401 || obj.status === 403) return true
    if (typeof obj.code === "string" && /^(?:invalid_api_key|invalid_authentication|authentication_error|model_not_found)$/i.test(obj.code)) return true
    for (const key of ["message", "cause", "error", "reason", "responseBody"]) {
      if (key in obj) pending.push(obj[key])
    }
  }
  return false
}