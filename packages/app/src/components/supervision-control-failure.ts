/** Present action-specific control failures without exposing arbitrary
 * backend/credential text. The generated SDK wraps non-2xx JSON errors in an
 * Error with {body,status} in cause, while network errors may have no status. */
export type SupervisionControlAction = "enable" | "disable" | "repair" | "refresh"
export type SupervisionControlFailure = {
  key: string
  status?: number
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined
}
export function supervisionControlFailure(error: unknown): SupervisionControlFailure {
  const outer = record(error)
  const cause = record(outer?.cause)
  const body = record(cause?.body)
  const data = record(body?.data)
  const response = record(outer?.response)
  const status = [cause?.status, outer?.status, response?.status].find(
    value => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599,
  ) as number | undefined
  const hints = [data?.message, body?.message, outer?.message]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .slice(0, 3000).toLowerCase()
  const failure = (key: string): SupervisionControlFailure => ({ key, ...(status ? { status } : {}) })
  if (hints.includes("focused goal")) return failure("supervision.control.error.goal")
  if (hints.includes("already_enabled_with_different_policy")) return failure("supervision.control.error.policy")
  if (hints.includes("must be enabled before repairing")) return failure("supervision.control.error.repairDisabled")
  if (hints.includes("stale") || status === 409) return failure("supervision.control.error.conflict")
  if (status === 401 || status === 403) return failure("supervision.control.error.permission")
  if (status === 404) return failure("supervision.control.error.notFound")
  if (status === 400 || status === 422) return failure("supervision.control.error.ineligible")
  if (status === 503 || status === 502 || status === 504) return failure("supervision.control.error.unavailable")
  if (/network error|failed to fetch|connection refused|load failed|aborterror/i.test(hints) || !status)
    return failure("supervision.control.error.network")
  return failure("supervision.control.error.unknown")
}
