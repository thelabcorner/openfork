import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionID } from "./schema"
import { Effect, Layer, Context } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { SessionTodoRepository } from "@opencode-ai/core/session/todo-repository"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionTodo } from "@opencode-ai/schema/session-todo"

export const Info = SessionTodo.Info
export type Info = SessionTodo.Info

export const Event = SessionTodo.Event

export interface Interface {
  readonly update: (input: {
    sessionID: SessionID
    todos: ReadonlyArray<Info>
    readonly expectedOwner?: SessionTodoRepository.ExpectedOwner
  }) => Effect.Effect<void>
  readonly get: (sessionID: SessionID) => Effect.Effect<Info[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionTodo") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const { db, readDb } = yield* Database.Service

    const update = Effect.fn("Todo.update")(function* (input: {
      sessionID: SessionID
      todos: ReadonlyArray<Info>
      readonly expectedOwner?: SessionTodoRepository.ExpectedOwner
    }) {
      yield* SessionTodoRepository.replace(db, input)
      // Emit ONLY the unchanged public event grammar. The private native
      // owner-fence snapshot is authority context, never user-visible payload.
      yield* events.publish(Event.Updated, { sessionID: input.sessionID, todos: input.todos })
    })

    const get = Effect.fn("Todo.get")(function* (sessionID: SessionID) {
      return yield* SessionTodoRepository.read(readDb, sessionID)
    })

    return Service.of({ update, get })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2Bridge.node, Database.node] })

export * as Todo from "./todo"
