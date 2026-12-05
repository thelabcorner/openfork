import { Schema } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { sameAttempt } from "@opencode-ai/core/supervision/decision"
import {
  DATA_BYTES_LIMIT, DATA_RECORDS_LIMIT, CONTROL_RECORDS_LIMIT, isControl, normalizeEvent,
  type FrontierBase, type Gap, type Observation,
} from "@opencode-ai/core/supervision/observation"

export type RelayWake = {
  readonly pair: Supervision.PairKey
  readonly reason: "observation" | "control" | "control_overflow"
  readonly producedThrough: number
  readonly controlOverflow: number
}
type Options = {
  readonly enabled?: boolean
  readonly schedule?: (task: () => void) => void
  readonly notify?: (items: readonly RelayWake[]) => void | Promise<void>
  readonly onNotifyError?: () => void
}
type Handle = { readonly frontier: FrontierBase }
type State = {
  pair: Supervision.PairKey
  active?: Handle
  last?: FrontierBase
  attempts: Set<string>
  data: Observation[]
  control: Observation[]
  dataBytes: number
  producedThrough: number
  relayedThrough: number
  observedThrough: number
  reviewedThrough: number
  gap?: Gap
  lostRecords: number
  controlOverflow: number
  availableReasoning: Supervision.Coverage["availableReasoning"]
}
type Recovery = { readonly ref: string; readonly gap: Gap }
type Offer =
  | { readonly status: "offered"; readonly sequence: number; readonly bytes: number; readonly truncated: boolean }
  | { readonly status: "stale" }
  | { readonly status: "rejected"; readonly reason: string }
  | { readonly status: "control_overflow"; readonly sequence: number; readonly gap: Gap; readonly recovery: Recovery }
const key = (pair: Supervision.PairKey) => JSON.stringify([pair.workerSessionID, pair.supervisionID, pair.epoch])
const pairOf = ({workerSessionID,supervisionID,epoch}: Supervision.PairKey): Supervision.PairKey =>
  ({workerSessionID,supervisionID,epoch})
const fresh = (pair: Supervision.PairKey): State => ({
  pair: pairOf(pair), attempts: new Set(), data: [], control: [], dataBytes: 0,
  producedThrough: 0, relayedThrough: 0, observedThrough: 0, reviewedThrough: 0,
  lostRecords: 0, controlOverflow: 0, availableReasoning: "unavailable",
})
const recovery = (pair: Supervision.PairKey, gap: Gap): Recovery =>
  ({ref: "csm_gap:" + pair.supervisionID + ":" + pair.epoch + ":" + gap.from + "-" + gap.to, gap})
function loss(state: State, sequence: number) {
  if (sequence <= state.reviewedThrough) return
  state.lostRecords++
  state.gap = state.gap
    ? {from: Math.min(state.gap.from, sequence), to: Math.max(state.gap.to, sequence)}
    : {from: sequence, to: sequence}
}
const priority = {observation: 0, control: 1, control_overflow: 2} as const

/** Process-local relay. The caller is the authenticated attempt owner; this
 * module does not grant authority or claim that an auditor has seen a delta. */
export function createObservationRelay(options: Options = {}) {
  const pairs = new Map<string, State>()
  const latest = new Map<string, Supervision.PairKey>()
  const pending = new Map<string, RelayWake>()
  const schedule = options.schedule ?? queueMicrotask
  let scheduled = false
  const notifyError = () => { try { options.onNotifyError?.() } catch { /* diagnostic only */ } }
  const wake = (state: State, reason: RelayWake["reason"]) => {
    if (!options.notify) return
    const id = key(state.pair)
    const prior = pending.get(id)
    pending.set(id, {pair: state.pair, reason: prior && priority[prior.reason] > priority[reason] ? prior.reason : reason,
      producedThrough: state.producedThrough, controlOverflow: state.controlOverflow})
    if (scheduled) return
    scheduled = true
    try {
      schedule(() => {
        scheduled = false
        const items = [...pending.values()]
        pending.clear()
        if (!items.length) return
        try { void Promise.resolve(options.notify!(items)).catch(notifyError) } catch { notifyError() }
      })
    } catch {
      scheduled = false
      pending.clear()
      notifyError()
    }
  }
  const attach = (input: {readonly frontier: FrontierBase; readonly originSessionID: Supervision.PairKey["workerSessionID"];
    readonly auditorSessionID?: Supervision.PairKey["workerSessionID"]; readonly reasoning?: Supervision.Coverage["availableReasoning"]}):
    {ok: true; handle: Handle} | {ok: false; reason: string} => {
    if (options.enabled === false) return {ok: false, reason: "disabled"}
    const f = input.frontier
    if (input.auditorSessionID === input.originSessionID || input.auditorSessionID === f.workerSessionID) return {ok: false, reason: "self_feed"}
    if (input.originSessionID !== f.workerSessionID) return {ok: false, reason: "foreign_origin"}
    try { Schema.decodeUnknownSync(Supervision.Frontier)({...f, sequence: 1}, {onExcessProperty: "error"}) }
    catch { return {ok: false, reason: "invalid_frontier"} }
    const current = latest.get(f.workerSessionID)
    if (current && (current.supervisionID !== f.supervisionID || current.epoch > f.epoch)) return {ok: false, reason: "stale"}
    if (current && current.epoch < f.epoch) {
      pairs.delete(key(current))
      pending.delete(key(current))
    }
    const id = key(f)
    let state = pairs.get(id)
    // Closing an epoch retires it. A fresh buffer must never reuse its sequence.
    if (!state && current && current.epoch === f.epoch) return {ok: false, reason: "stale"}
    if (!state) {
      state = fresh(f)
      pairs.set(id, state)
      latest.set(f.workerSessionID, pairOf(f))
    }
    const previous = state.last
    if (state.active && sameAttempt({...state.active.frontier,sequence:1},{...f,sequence:1})) return {ok: true, handle: state.active}
    if (previous && (f.executionGeneration < previous.executionGeneration || f.objectiveRevision < previous.objectiveRevision ||
      state.attempts.has(f.attemptID))) return {ok: false, reason: "stale"}
    if (state.attempts.size >= 1024) return {ok:false,reason:"attempt_history_limit"}
    const frontier = Object.freeze({...f})
    const handle = Object.freeze({frontier})
    state.attempts.add(f.attemptID)
    state.active = handle
    state.last = frontier
    state.availableReasoning = input.reasoning === "summary" ? "summary" : "unavailable"
    return {ok: true, handle}
  }
  const offer = (handle: Handle, raw: unknown): Offer => {
    const state = pairs.get(key(handle.frontier))
    if (!state || state.active !== handle) return {status:"stale"}
    const result = normalizeEvent(raw)
    if (!result.ok) return {status:"rejected",reason:result.reason}
    if (state.producedThrough === Number.MAX_SAFE_INTEGER) return {status:"rejected",reason:"sequence_exhausted"}
    const sequence = ++state.producedThrough
    const event: Observation = Object.freeze({...result.value,frontier:Object.freeze({...handle.frontier,sequence})})
    const control = isControl(event.kind)
    if (control && state.control.length >= CONTROL_RECORDS_LIMIT) {
      state.controlOverflow++
      loss(state, sequence)
      const gap = {from:sequence,to:sequence}
      wake(state,"control_overflow")
      return {status:"control_overflow",sequence,gap,recovery:recovery(state.pair,gap)}
    }
    if (control) state.control.push(event)
    else {
      state.data.push(event)
      state.dataBytes += event.bytes
      while (state.data.length > DATA_RECORDS_LIMIT || state.dataBytes > DATA_BYTES_LIMIT) {
        const evicted = state.data.shift()!
        state.dataBytes -= evicted.bytes
        loss(state,evicted.frontier.sequence)
      }
    }
    if (event.truncated) loss(state,sequence)
    if (event.kind === "reasoning_delta" && state.availableReasoning !== "summary") state.availableReasoning = "exposed"
    wake(state,control ? "control" : "observation")
    return {status:"offered",sequence,bytes:event.bytes,truncated:event.truncated}
  }
  const detach = (handle: Handle) => {
    const state = pairs.get(key(handle.frontier))
    if (!state || state.active !== handle) return false
    state.active = undefined
    return true
  }
  const coverage = (pair: Supervision.PairKey) => {
    const s = pairs.get(key(pair)) ?? fresh(pair)
    return {
      producedThrough:s.producedThrough,relayedThrough:s.relayedThrough,observedThrough:s.observedThrough,
      reviewedThrough:s.reviewedThrough,gap:s.gap ? {...s.gap} : undefined,availableReasoning:s.availableReasoning,
      bytes:s.dataBytes,dataBytes:s.dataBytes,dataRecords:s.data.length,controlRecords:s.control.length,
      lostRecords:s.lostRecords,controlOverflow:s.controlOverflow,
    }
  }
  const snapshot = (pair: Supervision.PairKey, after: number, budget: {maxEvents?:number;maxBytes?:number} = {}) => {
    const s = pairs.get(key(pair))
    const cursor = Number.isSafeInteger(after) && after >= 0 ? after : 0
    const bound = (value: number | undefined, maximum: number) =>
      Number.isSafeInteger(value) && value! > 0 ? Math.min(maximum,value!) : maximum
    const maxEvents = bound(budget.maxEvents, DATA_RECORDS_LIMIT+CONTROL_RECORDS_LIMIT)
    const maxBytes = bound(budget.maxBytes, 64*1024)
    const events: Observation[] = []
    let bytes = 0
    let throughSequence = cursor
    const candidates = s ? [...s.data,...s.control].filter(e => e.frontier.sequence > cursor)
      .sort((a,b) => a.frontier.sequence-b.frontier.sequence) : []
    for (const event of candidates) {
      if (events.length >= maxEvents || bytes + event.bytes > maxBytes) break
      events.push(event)
      bytes += event.bytes
      throughSequence = event.frontier.sequence
    }
    if (s && events.length) s.relayedThrough = Math.max(s.relayedThrough,throughSequence)
    const gap = s?.gap && s.gap.to > cursor ? {from:Math.max(s.gap.from,cursor+1),to:s.gap.to} : undefined
    return {events,bytes,throughSequence,hasMore:events.length < candidates.length,
      ...(gap ? {gap,recovery:recovery(pair,gap)} : {})}
  }
  const acknowledge = (pair: Supervision.PairKey, ack: {observedThrough?:number;reviewedThrough?:number}) => {
    const s = pairs.get(key(pair))
    if (!s) return {observed:false,reviewed:false}
    const observed = Number.isSafeInteger(ack.observedThrough) && ack.observedThrough! > s.observedThrough && ack.observedThrough! <= s.relayedThrough
    if (observed) s.observedThrough = ack.observedThrough!
    const reviewed = Number.isSafeInteger(ack.reviewedThrough) && ack.reviewedThrough! > s.reviewedThrough && ack.reviewedThrough! <= s.observedThrough
    if (reviewed) {
      s.reviewedThrough = ack.reviewedThrough!
      // Control events are retained until the owner acknowledges review; a
      // separate gate ticket remains the action owner's responsibility.
      s.control = s.control.filter(e => e.frontier.sequence > s.reviewedThrough)
    }
    return {observed,reviewed}
  }
  const closePair = (pair: Supervision.PairKey) => {
    pending.delete(key(pair))
    return pairs.delete(key(pair))
  }
  return {attach,offer,detach,coverage,snapshot,acknowledge,closePair}
}
