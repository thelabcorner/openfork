/**
 * One owner for byte-bounded, useful Session-search egress across native,
 * OXP and OFXP. Search is indexed navigation, not original-history replay.
 * Never bill the inspected Session's durable original-source recovery epoch.
 *
 * The underlying ranked query is materialized ONCE. When the serialized
 * projection is too large, retain the highest-ranked prefix of EACH channel
 * and Session summary, then disclose the exact materialized/delivered counts.
 * Do not pretend that ranked search has a stable continuation cursor.
 */
export * as SessionSearchOutputBudget from "./session-search-output-budget"

import { RecoveryBudget } from "@/session/recovery-budget"

type Surface = "native-discovery" | "oxp" | "ofxp"
type Hits = {
  readonly titles: readonly unknown[]
  readonly content: readonly unknown[]
  readonly parts: readonly unknown[]
  readonly tools: readonly unknown[]
}
type Payload = {
  readonly sessions: readonly unknown[]
  readonly hits: Hits
}
type Counts = {
  readonly sessions: number
  readonly titles: number
  readonly content: number
  readonly parts: number
  readonly tools: number
}
type Result = {
  readonly output: string
  readonly structured: Readonly<Record<string, unknown>>
  readonly byteCapped: boolean
  readonly effectiveLimit: number
  readonly deliveredSessions: number
}

const countsOf = (input: Payload): Counts => ({
  sessions: input.sessions.length,
  titles: input.hits.titles.length,
  content: input.hits.content.length,
  parts: input.hits.parts.length,
  tools: input.hits.tools.length,
})

/**
 * Callers may LOWER the ceiling for a narrower host transport, but cannot
 * raise it above the shared AX per-invocation policy.
 */
export function project<T extends Payload>(
  input: T,
  options: {
    readonly surface: Surface
    readonly limitBytes?: number
  },
): Result {
  const requested = options.limitBytes
  const limitBytes =
    requested !== undefined && Number.isSafeInteger(requested) && requested > 0
      ? Math.min(requested, RecoveryBudget.INVOCATION_LIMIT_BYTES)
      : RecoveryBudget.INVOCATION_LIMIT_BYTES
  // OXP/OFXP expose both JSON text and structured data. The same witness
  // must not count as 48 KiB in EACH channel, yielding a 96 KiB tool result.
  // Native tools expose only the text output; the shared owner distinguishes
  // them without changing the underlying Session search authorization.
  const admit = (output: string) =>
    RecoveryBudget.admitProjectedResult({
      surface: options.surface,
      output,
      structured: output,
      limitBytes,
    })

  const full = JSON.stringify(input)
  const available = countsOf(input)
  const maxCount = Math.max(...Object.values(available))
  if (admit(full).status === "admitted") {
    return {
      output: full,
      structured: input as unknown as Readonly<Record<string, unknown>>,
      byteCapped: false,
      effectiveLimit: maxCount,
      deliveredSessions: input.sessions.length,
    }
  }

  // The same rank-prefix cap across channels preserves intra-channel order and
  // keeps exact message/part/tool locators in the admitted projection. It cannot
  // certify that omitted matches are absent, or paginate beyond the SQL window.
  const candidate = (cap: number) => {
    const sessions = input.sessions.slice(0, cap)
    const hits = {
      titles: input.hits.titles.slice(0, cap),
      content: input.hits.content.slice(0, cap),
      parts: input.hits.parts.slice(0, cap),
      tools: input.hits.tools.slice(0, cap),
    }
    const delivered = countsOf({ sessions, hits })
    return {
      ...input,
      sessions,
      hits,
      projection: {
        status: "byte-capped" as const,
        limitBytes,
        available,
        delivered,
        effectiveLimit: cap,
        note: "Only the ranked prefix of each materialized channel was returned. Index coverage is separate; omitted matches are not negative evidence. Refine the query or scope to inspect other sources. Ranked search has no continuation cursor.",
      },
    }
  }

  // Binary search the largest fitting ranked prefix. Bounds are small (up to
  // 100 source candidates per channel); no repeat FTS query or source hydration.
  let low = 0
  let high = maxCount
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const output = JSON.stringify(candidate(mid))
    if (admit(output).status === "admitted") low = mid
    else high = mid - 1
  }

  if (low > 0) {
    const structured = candidate(low)
    const output = JSON.stringify(structured)
    if (admit(output).status === "admitted") {
      return {
        output,
        structured: structured as unknown as Readonly<Record<string, unknown>>,
        byteCapped: true,
        effectiveLimit: low,
        deliveredSessions: structured.sessions.length,
      }
    }
  }

  // Even one ranked candidate cannot be represented within the caller's
  // ceiling. Return a typed refusal, never an apparently empty successful hit
  // list or an unbounded source snippet.
  const denied = RecoveryBudget.refusal(admit(full))
  return {
    output: JSON.stringify(denied),
    structured: denied as unknown as Readonly<Record<string, unknown>>,
    byteCapped: true,
    effectiveLimit: 0,
    deliveredSessions: 0,
  }
}
