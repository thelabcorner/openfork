/**
 * Positive hosted billing-limit evidence. Do not search arbitrary JSON or
 * echoed request fields: a prompt mentioning BudgetLimitError must not mark an
 * unrelated provider as exhausted. Only official error type/code and a
 * bracketed gateway code in the provider's error summary are accepted.
 */
export type HostedBillingQuotaCode = "BudgetLimitError" | "CreditLimitExceeded"

const codes = new Map<string, HostedBillingQuotaCode>([
  ["budgetlimiterror", "BudgetLimitError"],
  ["creditlimitexceeded", "CreditLimitExceeded"],
])

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

export function hostedBillingQuotaCode(message: unknown, responseBody?: unknown): HostedBillingQuotaCode | undefined {
  let payload: unknown = responseBody
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload)
    } catch {
      payload = undefined
    }
  }
  const body = record(payload)
  const error = record(body?.error)
  for (const value of [error?.code, error?.type, body?.code, body?.type]) {
    if (typeof value !== "string") continue
    const found = codes.get(value.toLowerCase())
    if (found) return found
  }

  if (typeof message !== "string") return
  const bracketed = /\[([A-Za-z][A-Za-z0-9]{2,63})\]/g
  for (const match of message.matchAll(bracketed)) {
    const found = codes.get(match[1]!.toLowerCase())
    if (found) return found
  }
}
