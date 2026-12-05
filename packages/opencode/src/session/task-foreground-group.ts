/**
 * Cooperative Task-only foreground question release.
 *
 * One provider assistant tool-call group can contain many *foreground Task*
 * calls. If a real Task child explicitly requests a parent decision, releasing
 * only that child can deadlock the parent behind a sibling Task. This local,
 * host-only coordinator asks every registered foreground Task in the SAME
 * (parent Session, assistant message) to use the existing BackgroundJob
 * promotion boundary. No child execution is cancelled, restarted, or duplicated.
 *
 * This is NOT a provider-wide barrier for unrelated tools, a durable message
 * store, an independent task scheduler, or a Swarm membership mechanism.
 * Core TaskFeedback remains the durable authority for the question itself.
 */
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Context, Effect, Layer } from "effect"

export type Signal = {
  readonly parentSessionID: string
  readonly childSessionID: string
  readonly assistantMessageID: string
  readonly questionID: string
}

export type YieldState =
  | "cooperative_group_yielded"
  | "partial_group_yield"
  | "promotion_pending"
  | "no_active_foreground_group"
  | "already_yielded"

export interface MemberInput {
  /** Host-authored Task invocation identity, not model-supplied input. */
  readonly parentSessionID: string
  readonly assistantMessageID: string
  readonly childSessionID: string
  /** Existing background-job transition; MUST NOT cancel/restart the child. */
  readonly promote: (signal: Signal) => Effect.Effect<boolean, unknown>
}
export interface Interface {
  readonly register: (input: MemberInput) => Effect.Effect<number | undefined>
  readonly unregister: (token: number) => Effect.Effect<void>
  /** Only invoke AFTER a Core-authenticated first-write question receipt. */
  readonly requestYield: (input: {
    parentSessionID: string
    childSessionID: string
    questionID: string
  }) => Effect.Effect<{ state: YieldState; promoted: number; groupSize: number }>
  readonly current: (input: {
    parentSessionID: string
    assistantMessageID: string
  }) => Effect.Effect<Signal | undefined>
  /** The provider-runner calls this after ALL tool calls have settled. */
  readonly close: (input: {
    parentSessionID: string
    assistantMessageID: string
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/TaskForegroundGroup") {}

type Member = MemberInput & { readonly token: number }
type Group = {
  readonly parentSessionID: string
  readonly assistantMessageID: string
  readonly members: Map<number, Member>
  signal?: Signal
  touched: number
}
const MAX_GROUPS = 256
// Provider tool-call fan-out is bounded. Larger batches must explicitly
// use detached Task mode rather than creating an unbounded wake cascade.
const MAX_MEMBERS_PER_GROUP = 64

function key(parentSessionID: string, assistantMessageID: string) {
  return JSON.stringify([parentSessionID, assistantMessageID])
}

export function make(): Interface {
  const groups = new Map<string, Group>()
  const byChild = new Map<string, string>()
  const byToken = new Map<number, { key: string; childSessionID: string }>()
  let token = 0

  const removeGroup = (id: string) => {
    const group = groups.get(id)
    if (!group) return
    for (const member of group.members.values()) {
      byToken.delete(member.token)
      if (byChild.get(member.childSessionID) === id) byChild.delete(member.childSessionID)
    }
    groups.delete(id)
  }

  const promote = (member: Member, signal: Signal) =>
    member.promote(signal).pipe(
      Effect.catchDefect((error) =>
        Effect.logWarning("Task foreground cooperative promotion defect", {
          childSessionID: member.childSessionID, error: String(error),
        }).pipe(Effect.as(false)),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Task foreground cooperative promotion unavailable", {
          childSessionID: member.childSessionID, error: String(error),
        }).pipe(Effect.as(false)),
      ),
    )

  const register: Interface["register"] = Effect.fn("TaskForegroundGroup.register")(function* (input) {
    const admitted = yield* Effect.sync(() => {
      const id = key(input.parentSessionID, input.assistantMessageID)
      const old = byChild.get(input.childSessionID)
      // An individual child has ONE active foreground Task call. Reject
      // collisions even WITHIN the same assistant tool-call group: otherwise
      // duplicate Tool invocations could race or queue competing continuations.
      if (old) return undefined
      let group = groups.get(id)
      if (!group) {
        if (groups.size >= MAX_GROUPS) {
          // An empty group with a pending question still owns its provider
          // message until SessionPrompt closes that message. Reclaim only
          // truly inactive, signal-free cohorts; otherwise fail admission.
          const reclaim = [...groups].find(([, value]) => value.members.size === 0 && !value.signal)
          if (reclaim) removeGroup(reclaim[0])
        }
        if (groups.size >= MAX_GROUPS) return undefined
        group = {
          parentSessionID: input.parentSessionID,
          assistantMessageID: input.assistantMessageID,
          members: new Map(),
          touched: Date.now(),
        }
        groups.set(id, group)
      }
      if (group.members.size >= MAX_MEMBERS_PER_GROUP) return undefined
      const next = ++token
      group.members.set(next, { ...input, token: next })
      group.touched = Date.now()
      byChild.set(input.childSessionID, id)
      byToken.set(next, { key: id, childSessionID: input.childSessionID })
      return { token: next, existingSignal: group.signal }
    })
    if (!admitted) return undefined
    // A child might ask before a later parallel Task tool is dispatched. The
    // late sibling joins the already-yielded group and is promoted as well.
    if (admitted.existingSignal) {
      yield* promote({ ...input, token: admitted.token }, admitted.existingSignal)
    }
    return admitted.token
  })

  const unregister: Interface["unregister"] = Effect.fn("TaskForegroundGroup.unregister")(function* (token) {
    yield* Effect.sync(() => {
      const where = byToken.get(token)
      if (!where) return
      byToken.delete(token)
      const group = groups.get(where.key)
      group?.members.delete(token)
      if (byChild.get(where.childSessionID) === where.key &&
        ![...(group?.members.values() ?? [])].some((member) => member.childSessionID === where.childSessionID)) {
        byChild.delete(where.childSessionID)
      }
      // Keep the question marker for late members until provider step close.
    })
  })

  const requestYield: Interface["requestYield"] = Effect.fn("TaskForegroundGroup.requestYield")(function* (input) {
    const decision = yield* Effect.sync(() => {
      const id = byChild.get(input.childSessionID)
      const group = id ? groups.get(id) : undefined
      if (!group || group.parentSessionID !== input.parentSessionID ||
        ![...group.members.values()].some((member) => member.childSessionID === input.childSessionID)) {
        return { state: "no_active_foreground_group" as const, members: [] as Member[], signal: undefined }
      }
      if (group.signal) {
        return { state: "already_yielded" as const, members: [] as Member[], signal: group.signal }
      }
      const signal: Signal = {
        parentSessionID: input.parentSessionID,
        assistantMessageID: group.assistantMessageID,
        childSessionID: input.childSessionID,
        questionID: input.questionID,
      }
      group.signal = signal
      return { state: "dispatch" as const, members: [...group.members.values()], signal }
    })
    if (decision.state !== "dispatch" || !decision.signal)
      return { state: decision.state, promoted: 0, groupSize: decision.members.length }
    // Every sibling has its own BackgroundJob wait/promotion owner. Request
    // cooperative release from all of them, but NEVER cancel tool calls.
    const settled = yield* Effect.forEach(decision.members,
      (member) => promote(member, decision.signal!), { concurrency: 8 })
    const count = settled.filter(Boolean).length
    return {
      state: count === decision.members.length ? "cooperative_group_yielded" as const
        : count > 0 ? "partial_group_yield" as const : "promotion_pending" as const,
      promoted: count,
      groupSize: decision.members.length,
    }
  })

  const current: Interface["current"] = Effect.fn("TaskForegroundGroup.current")(function* (input) {
    return yield* Effect.sync(() => groups.get(key(input.parentSessionID, input.assistantMessageID))?.signal)
  })

  const close: Interface["close"] = Effect.fn("TaskForegroundGroup.close")(function* (input) {
    yield* Effect.sync(() => removeGroup(key(input.parentSessionID, input.assistantMessageID)))
  })

  return { register, unregister, requestYield, current, close }
}

export const layer = Layer.effect(Service, Effect.sync(make))
export const node = LayerNode.make({ service: Service, layer, deps: [] })
export * as TaskForegroundGroup from "./task-foreground-group"
