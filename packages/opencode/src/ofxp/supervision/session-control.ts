export * as OfxpSessionControl from "./session-control"

import { Effect } from "effect"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { SessionInspection } from "@opencode-ai/core/session/inspection"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { SessionTodo } from "@opencode-ai/schema/session-todo"
import { ExchangeError } from "@/exchange/error"
import { OxpSessionControl } from "@/oxp/session-control"
import { OfxpRoot } from "../root"

export interface Dependencies {
  readonly peers: OfxpPeer.Interface
  readonly roots: OfxpRoot.Interface
  readonly inspection: SessionInspection.Interface
  readonly control: OxpSessionControl.Interface
}

export type Action =
  | "session.pause"
  | "session.resume"
  | "session.abort"
  | "session.archive"
  | "session.unarchive"
  | "session.steer"
  | "session.send"
  | "session.turn"
  | "session.select"
  | "session.todo.get"
  | "session.todo.set"
  | "session.checkpoint"
  | "session.delete"
  | "session.background_subagents"
  | "session.goal.status"

export interface Input {
  readonly action: Action
  readonly rootID: Ofxp.RootID
  readonly sessionID: SessionSchema.ID
  readonly text?: string
  readonly model?: OxpSessionControl.ModelSelection
  readonly todos?: readonly SessionTodo.Info[]
  readonly checkpoint?: OxpSessionControl.CheckpointInput
}

export interface Result {
  readonly title: string
  readonly output: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly grantRevision: number
}

function cancelled(signal?: AbortSignal) {
  return signal?.aborted
    ? Effect.fail(new ExchangeError.Cancelled({ detail: "OFXP Session control was cancelled" }))
    : Effect.void
}

export const authorizeTarget = Effect.fn("OfxpSessionControl.authorizeTarget")(function* (
  deps: Dependencies,
  peerID: Ofxp.PeerID,
  input: Input,
  signal?: AbortSignal,
) {
  yield* cancelled(signal)
  const admission = yield* deps.peers.authorize({
    peerID,
    capability: "sessionSupervision",
    rootID: input.rootID,
  })
  if (requiresSessionControlGrant(input.action)) {
    yield* deps.peers.authorize({
      peerID,
      capability: "sessionControl",
      rootID: input.rootID,
      expectedGrantRevision: admission.grantRevision,
    })
  }
  const root = yield* deps.roots.verify(admission)
  const row = yield* deps.inspection.get(input.sessionID)
  if (!row) return yield* new ExchangeError.NotFound({ detail: "Remote Session is not available under this approved root" })
  let virtualPath: string
  try {
    virtualPath = OfxpRoot.toVirtualPath(root, row.directory)
  } catch {
    return yield* new ExchangeError.NotFound({ detail: "Remote Session is not available under this approved root" })
  }
  const authorizeDeleteTree = Effect.fnUntraced(function* () {
    const queue = [row]
    const seen = new Set<string>([row.id])
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const parent = queue[cursor]!
      let before: SessionInspection.ListInput["before"]
      while (true) {
        const page = yield* deps.inspection.list({
          parentID: parent.id,
          includeArchived: true,
          limit: 100,
          ...(before ? { before } : {}),
        })
        if (page.length === 0) break
        for (const child of page) {
          if (seen.has(child.id)) continue
          if (seen.size >= 10_000) {
            return yield* new ExchangeError.InvalidArgument({ detail: "Remote Session delete tree exceeds the safety limit of 10,000 Sessions" })
          }
          try {
            OfxpRoot.toVirtualPath(root, child.directory)
          } catch {
            return yield* new ExchangeError.NotFound({ detail: "Remote Session tree is not fully available under this approved root" })
          }
          seen.add(child.id)
          queue.push(child)
        }
        if (page.length < 100) break
        const tail = page.at(-1)
        if (!tail) break
        before = { updatedAt: tail.updatedAt, id: tail.id }
      }
    }
  })
  if (input.action === "session.delete") yield* authorizeDeleteTree()
  const revalidate = Effect.fnUntraced(function* () {
    yield* cancelled(signal)
    const current = yield* deps.peers.authorize({
      peerID,
      capability: "sessionSupervision",
      rootID: input.rootID,
      expectedGrantRevision: admission.grantRevision,
    })
    if (requiresSessionControlGrant(input.action)) {
      yield* deps.peers.authorize({
        peerID,
        capability: "sessionControl",
        rootID: input.rootID,
        expectedGrantRevision: admission.grantRevision,
      })
    }
    yield* deps.roots.verify(current)
  })
  return { row, root, virtualPath, grantRevision: admission.grantRevision, revalidate, authorizeDeleteTree }
})

export const execute = Effect.fn("OfxpSessionControl.execute")(function* (
  deps: Dependencies,
  peerID: Ofxp.PeerID,
  input: Input,
  signal?: AbortSignal,
  beforeMutation?: () => Effect.Effect<void, unknown>,
) {
  const admission = yield* authorizeTarget(deps, peerID, input, signal)
  let receiptStarted = false
  const target = {
    sessionID: admission.row.id,
    directory: admission.row.directory,
    ...(admission.row.workspaceID ? { workspaceID: admission.row.workspaceID } : {}),
    ...(signal ? { signal } : {}),
    actorSource: "ofxp.supervisor" as const,
    commitGuard: async () => {
      await Effect.runPromise(admission.revalidate())
      if (input.action === "session.delete") await Effect.runPromise(admission.authorizeDeleteTree())
      if (beforeMutation && !receiptStarted) {
        await Effect.runPromise(beforeMutation())
        receiptStarted = true
      }
      await Effect.runPromise(admission.revalidate())
    },
  }
  yield* cancelled(signal)
  yield* admission.revalidate()
  let result: readonly SessionTodo.Info[] | undefined
  let checkpoint: OxpSessionControl.CheckpointResult | undefined
  let goal: unknown
  let promoted: number | undefined
  switch (input.action) {
    case "session.pause":
      yield* deps.control.pause(target)
      break
    case "session.resume":
      yield* deps.control.resume(target)
      break
    case "session.abort":
      yield* deps.control.abort(target)
      break
    case "session.archive":
      yield* deps.control.archive(target)
      break
    case "session.unarchive":
      yield* deps.control.unarchive(target)
      break
    case "session.delete":
      yield* deps.control.delete(target)
      break
    case "session.steer":
      if (!input.text) return yield* new ExchangeError.InvalidArgument({ detail: "session.steer requires non-empty text" })
      yield* deps.control.steer(target, { text: input.text, actorRef: `ofxp:${peerID}` })
      break
    case "session.send":
      if (!input.text) return yield* new ExchangeError.InvalidArgument({ detail: "session.send requires non-empty text" })
      yield* deps.control.send(target, { text: input.text, actorRef: `ofxp:${peerID}` })
      break
    case "session.turn":
      if (!input.text) return yield* new ExchangeError.InvalidArgument({ detail: "session.turn requires non-empty text" })
      yield* deps.control.turn(target, { text: input.text, actorRef: `ofxp:${peerID}` }, signal).pipe(
        Effect.mapError((error) => error instanceof OxpSessionControl.WaitCancelled
          ? new ExchangeError.AmbiguousCommit({
              detail: `OFXP Session turn ${error.admittedMessageID} was admitted and continues after the caller stopped waiting; reconcile before retrying`,
              targetRef: `session:${input.rootID}:${input.sessionID}:session.turn`,
            })
          : error),
      )
      break
    case "session.select":
      if (!input.model) return yield* new ExchangeError.InvalidArgument({ detail: "session.select requires a model selection" })
      yield* deps.control.setSelection(target, { model: input.model, actorRef: `ofxp:${peerID}` })
      break
    case "session.todo.get":
      result = yield* deps.control.todoGet(target)
      break
    case "session.todo.set":
      if (!input.todos) return yield* new ExchangeError.InvalidArgument({ detail: "session.todo.set requires todos" })
      result = yield* deps.control.todoSet(target, input.todos)
      break
    case "session.checkpoint":
      if (!input.checkpoint) return yield* new ExchangeError.InvalidArgument({ detail: "session.checkpoint requires checkpoint parameters" })
      checkpoint = yield* deps.control.checkpoint(target, { ...input.checkpoint, from: admission.row.id, across: "session" })
      break
    case "session.goal.status":
      goal = yield* deps.control.goal(target, { action: "status" })
      break
    case "session.background_subagents":
      promoted = (yield* deps.control.backgroundSubagents(target)).promoted
      break
  }
  yield* admission.revalidate()
  return {
    title: `Remote Session ${input.action.slice("session.".length)}`,
    output: JSON.stringify({
      action: input.action,
      sessionID: admission.row.id,
      location: { rootID: admission.root.rootID, path: admission.virtualPath },
      ...(result ? { todos: result } : {}),
      ...(checkpoint ? { checkpoint: checkpoint.output } : {}),
      ...(goal ? { goal } : {}),
      ...(promoted === undefined ? {} : { promoted }),
      ok: true,
    }),
    metadata: {
      action: input.action,
      sessionID: admission.row.id,
      rootID: input.rootID,
      ...(checkpoint ? { checkpoint: checkpoint.metadata } : {}),
      ...(goal ? { goalAction: "status" } : {}),
      ...(promoted === undefined ? {} : { promoted }),
    },
    grantRevision: admission.grantRevision,
  } satisfies Result
})

export function executableActions() {
  return new Set<Action>([
    "session.pause", "session.resume", "session.abort", "session.archive", "session.unarchive",
    "session.steer", "session.send", "session.turn", "session.select",
    "session.todo.get", "session.todo.set", "session.checkpoint", "session.delete", "session.goal.status", "session.background_subagents",
  ])
}

function requiresSessionControlGrant(action: Action) {
  return action === "session.steer" || action === "session.send" || action === "session.turn" || action === "session.select" || action === "session.todo.set" || action === "session.delete" || action === "session.background_subagents"
}
