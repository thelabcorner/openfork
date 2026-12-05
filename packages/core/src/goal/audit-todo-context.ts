export * as GoalAuditTodoContext from "./audit-todo-context"

import { Cause, Effect } from "effect"
import type { Database } from "../database/database"
import type { SessionSchema } from "../session/schema"
import { SessionTodoRepository, type BoundedTodo } from "../session/todo-repository"
import { clipEscaped, escape } from "../session/todo-text"

/** Bounded audit context: planning state must never crowd out worker evidence. */
export const MAX_ITEMS = 25
export const MAX_CONTENT_CHARS = 240
export const MAX_ATTRIBUTE_CHARS = 48
export const MAX_SNAPSHOT_CHARS = 6_000

export type Snapshot =
  | {
      readonly status: "available"
      readonly total: number
      readonly todos: ReadonlyArray<BoundedTodo>
    }
  | { readonly status: "unavailable" }

const attributes = (todo: BoundedTodo) => {
  const status = clipEscaped(todo.status, MAX_ATTRIBUTE_CHARS)
  const priority = clipEscaped(todo.priority, MAX_ATTRIBUTE_CHARS)
  return {
    text: `status="${status.text}" priority="${priority.text}"`,
    truncated: status.truncated || priority.truncated,
  }
}

const renderItem = (todo: BoundedTodo, maxContentChars: number) => {
  const content = clipEscaped(todo.content, maxContentChars)
  const meta = attributes(todo)
  return {
    text: `<todo ${meta.text}><content>${content.text}</content></todo>`,
    fieldsClipped: content.truncated || meta.truncated || todo.contentTruncated || todo.attributeTruncated,
  }
}

const header = (sessionID: SessionSchema.ID) =>
  `<native-todo-snapshot provenance="host:parent-worker-session" session="${escape(String(sessionID))}" trust="untrusted-worker-data">`

const NOTE =
  "Planning context only. Todo status, counts, and completion do not establish Goal completion and must not mechanically determine the verdict. An empty, open, or fully completed list is not, by itself, proof either way."

const coverageLine = (total: number, shown: number, rowsOmitted: boolean, fieldsClipped: boolean) => {
  if (!rowsOmitted && !fieldsClipped) return `${total} item${total === 1 ? "" : "s"}; complete current list`
  const itemPart = rowsOmitted
    ? `showing ${shown} of ${total} items; the remaining native items were intentionally omitted`
    : `${total} item${total === 1 ? "" : "s"}`
  return fieldsClipped ? `${itemPart}; some listed fields were truncated and are not quoted in full` : itemPart
}

export const render = (snapshot: Snapshot, sessionID: SessionSchema.ID) => {
  const open = header(sessionID)
  const close = "</native-todo-snapshot>"
  if (snapshot.status === "unavailable") {
    return [
      open,
      "state: unavailable",
      "The host could not read the worker Session's native Todo list at audit start. This is not an empty plan, not completion evidence, and not a reason to stop the Goal.",
      close,
    ].join("\n")
  }

  const fixedOverhead =
    open.length + close.length + NOTE.length + coverageLine(snapshot.total, snapshot.todos.length, false, false).length + 64
  let budget = Math.max(0, MAX_SNAPSHOT_CHARS - fixedOverhead)
  let kept = 0
  let rowsOmitted = snapshot.todos.length < snapshot.total
  let fieldsClipped = false
  const lines: string[] = []
  for (const todo of snapshot.todos) {
    if (budget <= 0) break
    const item = renderItem(todo, Math.min(MAX_CONTENT_CHARS, budget))
    if (lines.length > 0 && item.text.length + 1 > budget) break
    lines.push(item.text)
    budget -= item.text.length + 1
    kept += 1
    fieldsClipped ||= item.fieldsClipped
  }
  rowsOmitted ||= kept < snapshot.todos.length

  let block = [
    open,
    `state: available (${coverageLine(snapshot.total, kept, rowsOmitted, fieldsClipped)})`,
    lines.length > 0 ? lines.join("\n") : "(the worker currently reports no native Todo items)",
    NOTE,
    close,
  ].join("\n")

  // Final rendered-size proof. Coverage wording can grow/shrink with counters,
  // so remove whole trailing items (never slice markup) until the block fits.
  while (block.length > MAX_SNAPSHOT_CHARS && lines.length > 0) {
    lines.pop()
    kept -= 1
    rowsOmitted = true
    block = [
      open,
      `state: available (${coverageLine(snapshot.total, kept, rowsOmitted, fieldsClipped)})`,
      lines.length > 0 ? lines.join("\n") : "(the worker currently reports no native Todo items)",
      NOTE,
      close,
    ].join("\n")
  }
  return block
}

/**
 * Read the worker Session's own native Todo list once at the authoritative
 * audit boundary. Failure is explicit and non-fatal: an infrastructure read
 * problem must not be indistinguishable from an intentionally empty plan, and
 * it must not cancel the existing lease/retry settlement path.
 */
export const load = (
  database: Database.DatabaseShape,
  sessionID: SessionSchema.ID,
): Effect.Effect<Snapshot> =>
  SessionTodoRepository.readBounded(database, sessionID, MAX_ITEMS).pipe(
    Effect.map(({ todos, total }) => ({ status: "available" as const, total, todos })),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      () => Effect.succeed({ status: "unavailable" as const }),
    ),
  )
