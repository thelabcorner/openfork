/**
 * Byte-bounded indexed Session recall. The producer owns chronology cursors;
 * adapters MUST NOT invent an offset after pruning a response.
 */
export * as SessionRecallOutputBudget from "./session-recall-output-budget"

import { RecoveryBudget } from "@/session/recovery-budget"

type Surface = "native-discovery" | "oxp" | "ofxp"
type Input<Hit> = {
  readonly mode: "search" | "precompaction" | "recent"
  readonly hits: readonly Hit[]
  readonly nextCursor?: string
  readonly coverage: unknown
  readonly note: string
}
type Options = {
  readonly surface: Surface
  readonly limitBytes?: number
  /** Explicit producer mode: a precompaction term query is ranked, not a listing. */
  readonly chronology: boolean
  /**
   * Exact per-hit continuation anchors produced by Core SessionRecall after
   * resolving its compaction boundary. Present for chronology listings only.
   */
  readonly continuationCursors?: readonly string[]
}
export interface Result {
  readonly output: string
  readonly byteCapped: boolean
  readonly deliveredHits: number
  readonly truncated: boolean
}

export function project<Hit>(input: Input<Hit>, options: Options): Result {
  const requested = options.limitBytes
  const limitBytes =
    requested !== undefined && Number.isSafeInteger(requested) && requested > 0
      ? Math.min(requested, RecoveryBudget.INVOCATION_LIMIT_BYTES)
      : RecoveryBudget.INVOCATION_LIMIT_BYTES
  const admit = (output: string) => RecoveryBudget.admitInvocation({ surface: options.surface, output, limitBytes })
  const full = JSON.stringify(input)
  if (admit(full).status === "admitted") {
    return { output: full, byteCapped: false, deliveredHits: input.hits.length, truncated: !!input.nextCursor }
  }

  // Chronology cannot be truncated unless the producer supplies the EXACT
  // resume anchor for the last delivered hit. Otherwise a pre-existing cursor
  // would silently jump past every item omitted by the presentation ceiling.
  const isListing = options.chronology
  const anchors = options.continuationCursors
  const canResume =
    !isListing ||
    (anchors?.length === input.hits.length &&
      anchors.every((cursor) => typeof cursor === "string" && cursor.length > 0))

  const candidate = (count: number) => {
    const hasMore = count < input.hits.length || !!input.nextCursor
    const cursor = isListing && hasMore ? anchors?.[count - 1] : undefined
    return {
      ...input,
      hits: input.hits.slice(0, count),
      ...(isListing ? { nextCursor: cursor } : { nextCursor: undefined }),
      projection: {
        status: "byte-capped" as const,
        limitBytes,
        availableHits: input.hits.length,
        deliveredHits: count,
        truncated: hasMore,
        continuation: cursor ? "nextCursor" : "refine-query",
        note: cursor
          ? "Only a chronological prefix was delivered. Resume using nextCursor with identical Session, mode, query, tool, and checkpoint selector; do not treat omitted hits as absent."
          : "Only a ranked prefix of materialized evidence was delivered. No ranked-search cursor exists; refine the query. Index completeness is a separate property.",
      },
    }
  }

  if (canResume) {
    let low = 0
    let high = input.hits.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (admit(JSON.stringify(candidate(mid))).status === "admitted") low = mid
      else high = mid - 1
    }
    if (low > 0) {
      const output = JSON.stringify(candidate(low))
      if (admit(output).status === "admitted") {
        return { output, byteCapped: true, deliveredHits: low, truncated: true }
      }
    }
  }

  // A missing producer anchor, or one single unrepresentable candidate, must
  // be an explicit no-leak refusal. Never publish a plausible-looking empty
  // list and never advance a cursor beyond evidence the caller has actually seen.
  const denied = RecoveryBudget.refusal(admit(full))
  return {
    output: JSON.stringify({
      ...denied,
      ...(canResume ? {} : { reason: "continuation-unavailable" }),
    }),
    byteCapped: true,
    deliveredHits: 0,
    truncated: true,
  }
}
