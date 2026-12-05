export * as SessionTodoProjection from "./todo-projection"

import { Cause, Context, DateTime, Effect, Layer } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { EventV2 } from "../event"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { SessionMessageProjection } from "./message-projection"
import { SessionSchema } from "./schema"
import { SessionMessageTable } from "./sql"
import { SessionTodoRepository, type BoundedTodo } from "./todo-repository"
import { clipEscaped } from "./todo-text"
import { SessionTurnProvenance } from "./turn-provenance"
import { Hash } from "../util/hash"

/**
 * Replaceable, non-privileged Session Todo state.
 *
 * Native Todo content is worker-authored planning data. It is projected as a
 * host-owned Synthetic state message, never as System instructions, so edits
 * replace conversation state instead of rewriting the privileged cached prefix
 * and never become a fake human authorization turn.
 */
export const MAX_ITEMS = 50
export const MAX_CONTENT_CHARS = 500
export const MAX_ATTRIBUTE_CHARS = 64
export const MAX_RENDER_CHARS = 8_000

const REF_PREFIX = "todo-state:v1"
const MESSAGE_PREFIX = "msg_todo_projection_"
const PART_PREFIX = "prt_todo_projection_"

export const SOURCE = SessionTurnProvenance.Source.SessionTodoState

export interface Section {
  readonly source: string
  readonly text: string
  readonly digest: string
  readonly stateIdentity: string
  readonly ref: string
}

export interface EffectiveState {
  readonly resetBoundary?: SessionMessage.ID
  readonly messages: ReadonlyMap<string, SessionMessage.Synthetic>
}

const NOTE =
  "This is the Session's persisted native Todo plan from earlier turns, not a new user instruction and not independent completion proof. This block supersedes any earlier session_todo_state block. Keep the plan current with todowrite when it changes."

const PARTIAL_NOTE = `${NOTE} This projection is PARTIAL because the plan exceeds the bounded context: rows or fields are omitted. Do NOT call todowrite from a partial projection, because todowrite replaces the entire list and would delete unseen items.`

const attributes = (todo: BoundedTodo) => {
  const status = clipEscaped(todo.status, MAX_ATTRIBUTE_CHARS)
  const priority = clipEscaped(todo.priority, MAX_ATTRIBUTE_CHARS)
  return {
    text: `status="${status.text}" priority="${priority.text}"`,
    truncated: status.truncated || priority.truncated,
  }
}

const renderItem = (todo: BoundedTodo, contentBudget: number) => {
  const content = clipEscaped(todo.content, contentBudget)
  const meta = attributes(todo)
  return {
    text: `<todo ${meta.text}><content>${content.text}</content></todo>`,
    fieldsClipped: content.truncated || meta.truncated || todo.contentTruncated || todo.attributeTruncated,
  }
}

const coverage = (total: number, shown: number, rowsOmitted: boolean, fieldsClipped: boolean) => {
  if (!rowsOmitted && !fieldsClipped) return `${total} item${total === 1 ? "" : "s"}`
  const rows = rowsOmitted ? `showing ${shown} of ${total} items` : `${total} item${total === 1 ? "" : "s"}`
  return fieldsClipped ? `${rows}; some fields were truncated` : rows
}

export function render(input: { readonly todos: ReadonlyArray<BoundedTodo>; readonly total: number }) {
  if (input.total === 0) {
    return [
      '<session_todo_state state="none" source="native-todowrite">',
      "This Session currently has no native Todo items. This supersedes any earlier session_todo_state block; do not treat earlier Todo text as the current plan.",
      "</session_todo_state>",
    ].join("\n")
  }

  const open = '<session_todo_state state="current" source="native-todowrite" trust="untrusted-plan-data">'
  const close = "</session_todo_state>"
  // Reserve the largest possible note so trimming whole rows can never push the
  // final block past the bound when the projection becomes partial.
  const fixedOverhead =
    open.length + close.length + PARTIAL_NOTE.length + coverage(input.total, input.todos.length, false, false).length + 64
  let budget = Math.max(0, MAX_RENDER_CHARS - fixedOverhead)
  let shown = 0
  let rowsOmitted = input.todos.length < input.total
  let fieldsClipped = false
  const lines: string[] = []
  for (const todo of input.todos) {
    if (budget <= 0) break
    const item = renderItem(todo, Math.min(MAX_CONTENT_CHARS, budget))
    if (lines.length > 0 && item.text.length + 1 > budget) break
    lines.push(item.text)
    budget -= item.text.length + 1
    shown += 1
    fieldsClipped ||= item.fieldsClipped
  }
  rowsOmitted ||= shown < input.todos.length

  const block = () =>
    [
      open,
      `state: available (${coverage(input.total, shown, rowsOmitted, fieldsClipped)})`,
      ...lines,
      rowsOmitted || fieldsClipped ? PARTIAL_NOTE : NOTE,
      close,
    ].join("\n")
  let text = block()
  while (text.length > MAX_RENDER_CHARS && lines.length > 0) {
    lines.pop()
    shown -= 1
    rowsOmitted = true
    text = block()
  }
  return text
}

export type Snapshot =
  | { readonly status: "available"; readonly todos: ReadonlyArray<BoundedTodo>; readonly total: number }
  | { readonly status: "unavailable" }

export function plan(snapshot: Snapshot, hasCurrent: boolean, hasResetBoundary: boolean): Section | undefined {
  const mustSupersede = hasCurrent || hasResetBoundary
  if (snapshot.status === "unavailable") return mustSupersede ? unavailableSection() : undefined
  if (snapshot.total === 0) return mustSupersede ? noneSection() : undefined
  return section(snapshot)
}

export function section(input: { readonly todos: ReadonlyArray<BoundedTodo>; readonly total: number }): Section {
  return makeSection(render(input))
}

export function noneSection(): Section {
  return makeSection(render({ todos: [], total: 0 }))
}

export function unavailableSection(): Section {
  return makeSection(
    [
      '<session_todo_state state="unavailable" source="native-todowrite">',
      "The host could not read this Session's persisted native Todo plan for this turn. Any earlier session_todo_state block is stale and must not be treated as the current plan. Do not assume the plan is empty, and do not replace the whole list blindly with todowrite.",
      "</session_todo_state>",
    ].join("\n"),
  )
}

function makeSection(text: string): Section {
  const digest = Hash.sha256(text)
  return {
    source: SOURCE,
    text,
    digest,
    stateIdentity: JSON.stringify([SOURCE, digest]),
    ref: `${REF_PREFIX}:${digest}`,
  }
}

export function publicationMessageID(input: {
  readonly sessionID: SessionSchema.ID
  readonly section: Section
  readonly resetBoundary?: SessionMessage.ID
  readonly predecessor?: SessionMessage.ID
}) {
  const boundary = input.predecessor
    ? `session:${input.sessionID}:projection:todo:${input.predecessor}`
    : input.resetBoundary
      ? `session:${input.sessionID}:compaction:${input.resetBoundary}`
      : `session:${input.sessionID}:root`
  return SessionMessage.ID.make(`${MESSAGE_PREFIX}${Hash.sha256(JSON.stringify([input.section.stateIdentity, boundary]))}`)
}

const hostRef = (message: SessionMessage.Synthetic) => {
  const provenance = message.provenance
  return provenance?.owner === "host" ? provenance.ref : undefined
}

export interface Interface {
  readonly reconcile: (input: {
    readonly sessionID: SessionSchema.ID
    readonly effective: EffectiveState
  }) => Effect.Effect<{ readonly published: number }>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionTodoProjection") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service

    const load = (sessionID: SessionSchema.ID) =>
      SessionTodoRepository.readBounded(db, sessionID, MAX_ITEMS).pipe(
        Effect.map((loaded) => ({ status: "available" as const, ...loaded })),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          () => Effect.succeed({ status: "unavailable" as const }),
        ),
      )

    const publish = Effect.fn("SessionTodoProjection.publish")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly effective: EffectiveState
      readonly value: Section
    }) {
      const current = input.effective.messages.get(input.value.source)
      if (current) {
        const currentRef = hostRef(current)
        if (!currentRef) return yield* Effect.die(`Malformed ${SOURCE} projection provenance: ${current.id}`)
        if (currentRef === input.value.ref) {
          if (current.text !== input.value.text)
            return yield* Effect.die(`Todo projection ${current.id} claims the current digest with different bytes`)
          return false
        }
      }

      const messageID = publicationMessageID({
        sessionID: input.sessionID,
        section: input.value,
        ...(input.effective.resetBoundary ? { resetBoundary: input.effective.resetBoundary } : {}),
        ...(current ? { predecessor: current.id } : {}),
      })
      const provenance = SessionTurnProvenance.host(SOURCE, { ref: input.value.ref })
      const existing = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, messageID))
        .get()
        .pipe(Effect.orDie)
      if (existing) {
        if (existing.session_id !== input.sessionID)
          return yield* Effect.die(`Todo projection message ${messageID} belongs to another Session`)
        const decoded = yield* SessionMessageProjection.decodeRow(db, existing).pipe(Effect.orDie)
        if (
          decoded.type !== "synthetic" ||
          decoded.text !== input.value.text ||
          !SessionTurnProvenance.hasHostCorrelation(decoded, SOURCE, input.value.ref)
        )
          return yield* Effect.die(`Todo projection message ${messageID} conflicts with its deterministic identity`)
        return false
      }

      yield* events.publish(SessionEvent.Synthetic, {
        sessionID: input.sessionID,
        messageID,
        timestamp: yield* DateTime.now,
        text: input.value.text,
        provenance,
      })
      return true
    })

    const reconcile = Effect.fn("SessionTodoProjection.reconcile")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly effective: EffectiveState
    }) {
      const loaded = yield* load(input.sessionID)
      const current = input.effective.messages.get(SOURCE)
      const value = plan(loaded, current !== undefined, input.effective.resetBoundary !== undefined)
      if (!value) return { published: 0 }
      const published = yield* publish({
        sessionID: input.sessionID,
        effective: input.effective,
        value,
      })
      return { published: published ? 1 : 0 }
    })

    return Service.of({ reconcile })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [EventV2.node, Database.node] })
