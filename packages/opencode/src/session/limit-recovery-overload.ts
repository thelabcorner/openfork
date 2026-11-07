/**
 * A gateway's structured capacity error is not an account's quota exhaustion.
 * Some gateways attach HTTP 429 and Retry-After to this transient condition.
 * Matching only the explicit provider code prevents accidental declassification
 * of genuine account rate limits whose diagnostic text happens to say "overload".
 */
export function explicitGatewayOverload(message: unknown, statusCode: unknown): boolean {
  return (
    statusCode === 429 &&
    typeof message === "string" &&
    /^\s*(?:Upstream request failed:\s*)?\[overloaded\]\s*the server is overloaded\b/i.test(message)
  )
}

/** Identifies an obsolete, auto-scheduled retry for a *proven* overloaded 429.
 * Preserves manual requests and all other quota/rate-limit recovery records.
 * Caller must perform a generation-fenced update of autoResume to false.
 */
export function obsoleteOverloadRecovery(
  recovery: {
    sourceAssistantMessageID: string
    failureClass: string
    autoResume: boolean
    manualResume: boolean
  },
  messages: readonly { info: { id: string; role: string; error?: unknown } }[],
): boolean {
  if (!recovery.autoResume || recovery.manualResume) return false
  if (recovery.failureClass !== "account-rate-limit" && recovery.failureClass !== "rate-limit") return false
  const source = messages.find(
    ({ info }) => info.role === "assistant" && info.id === recovery.sourceAssistantMessageID,
  )
  const error = source?.info.error
  if (!error || typeof error !== "object" || !("name" in error) || error.name !== "APIError") return false
  if (!("data" in error)) return false
  const data = error.data
  if (!data || typeof data !== "object" || !("message" in data) || !("statusCode" in data)) return false
  return explicitGatewayOverload(data.message, data.statusCode)
}
