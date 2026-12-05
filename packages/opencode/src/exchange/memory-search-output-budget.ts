/**
 * Shared byte-bounded output owner for curated Memory and indexed Session
 * search. Preserve within-source rank, authorized locators and honest coverage.
 */
export * as MemorySearchOutputBudget from "./memory-search-output-budget"

import { RecoveryBudget } from "@/session/recovery-budget"

type Surface = "native-memory" | "oxp" | "ofxp"
export type Projection = {
  readonly status: "byte-capped"
  readonly limitBytes: number
  readonly availableSaved: number
  readonly deliveredSaved: number
  readonly availableSession: number
  readonly deliveredSession: number
  readonly note: string
}
export interface Input<Saved, Session> {
  readonly saved: readonly Saved[]
  readonly sessions: readonly Session[]
  readonly surface: Surface
  readonly limitBytes?: number
  readonly render: (saved: readonly Saved[], sessions: readonly Session[], projection?: Projection) => string
  /** OXP/OFXP also emit structured data. Neither representation may bypass
   * the per-invocation UTF-8 policy by being smaller only in the other form. */
  readonly serializeStructured?: (
    saved: readonly Saved[],
    sessions: readonly Session[],
    projection?: Projection,
  ) => string
}
export type Result<Saved, Session> = {
  readonly output: string
  readonly saved: readonly Saved[]
  readonly sessions: readonly Session[]
  readonly byteCapped: boolean
  readonly refused: boolean
}

export function project<Saved, Session>(input: Input<Saved, Session>): Result<Saved, Session> {
  const requested = input.limitBytes
  const limitBytes =
    requested !== undefined && Number.isSafeInteger(requested) && requested > 0
      ? Math.min(requested, RecoveryBudget.INVOCATION_LIMIT_BYTES)
      : RecoveryBudget.INVOCATION_LIMIT_BYTES
  const admission = (output: string, saved: readonly Saved[], sessions: readonly Session[], projection?: Projection) =>
    RecoveryBudget.admitProjectedResult({
      surface: input.surface,
      output,
      ...(input.serializeStructured ? { structured: input.serializeStructured(saved, sessions, projection) } : {}),
      limitBytes,
    })
  const full = input.render(input.saved, input.sessions)
  const fullReceipt = admission(full, input.saved, input.sessions)
  if (fullReceipt.status === "admitted") {
    return { output: full, saved: input.saved, sessions: input.sessions, byteCapped: false, refused: false }
  }
  const candidate = (savedCount: number, sessionCount: number) => {
    const projection: Projection = {
      status: "byte-capped",
      limitBytes,
      availableSaved: input.saved.length,
      deliveredSaved: savedCount,
      availableSession: input.sessions.length,
      deliveredSession: sessionCount,
      note: "Partial indexed discovery: omitted hits are not negative evidence. Narrow query or scope; this federated search has no continuation cursor.",
    }
    return {
      output: input.render(input.saved.slice(0, savedCount), input.sessions.slice(0, sessionCount), projection),
      projection,
    }
  }
  const fits = (savedCount: number, sessionCount: number) => {
    const current = candidate(savedCount, sessionCount)
    return (
      admission(
        current.output,
        input.saved.slice(0, savedCount),
        input.sessions.slice(0, sessionCount),
        current.projection,
      ).status === "admitted"
    )
  }
  // If one hit from EACH independent evidence source fits together, ensure
  // the selected result includes both; otherwise the maximum-hit heuristic
  // could return dozens of curated memories and zero historical witnesses.
  // Within that requirement maximize evidence count; if not jointly feasible,
  // admit the largest available prefix from whichever source actually fits.
  const canRepresentBoth = input.saved.length > 0 && input.sessions.length > 0 && fits(1, 1)
  let bestSaved = 0
  let bestSession = 0
  let bestTotal = 0
  let bestBalance = -1
  for (let savedCount = 0; savedCount <= input.saved.length; savedCount++) {
    let lo = 0
    let hi = input.sessions.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (fits(savedCount, mid)) lo = mid
      else hi = mid - 1
    }
    if (!fits(savedCount, lo)) continue
    if (canRepresentBoth && (savedCount === 0 || lo === 0)) continue
    const total = savedCount + lo
    const balance = Math.min(savedCount, lo)
    if (total > bestTotal || (total === bestTotal && balance > bestBalance)) {
      bestSaved = savedCount
      bestSession = lo
      bestTotal = total
      bestBalance = balance
    }
  }
  if (bestTotal > 0) {
    return {
      output: candidate(bestSaved, bestSession).output,
      saved: input.saved.slice(0, bestSaved),
      sessions: input.sessions.slice(0, bestSession),
      byteCapped: true,
      refused: false,
    }
  }
  // Never reinterpret an unrepresentable first item as "no matches".
  const denied = RecoveryBudget.refusal(fullReceipt)
  return {
    output: JSON.stringify(denied),
    saved: [],
    sessions: [],
    byteCapped: true,
    refused: true,
  }
}
