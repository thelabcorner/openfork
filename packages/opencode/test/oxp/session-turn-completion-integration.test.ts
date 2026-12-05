import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionV1 } from "@opencode-ai/schema/session-v1"
import { Session } from "@opencode-ai/schema/session"
import { Provider } from "@opencode-ai/schema/provider"
import { Model } from "@opencode-ai/schema/model"
import { EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { eq } from "drizzle-orm"
import { makeLiveTurnCompletionSource } from "../../src/oxp/session-turn-completion"

const layer = AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node]))

const user = (sessionID: Session.ID, id: SessionV1.MessageID) =>
  SessionV1.User.make({
    id,
    sessionID,
    role: "user",
    time: { created: 1 },
    agent: "build",
    model: { modelID: Model.ID.make("model"), providerID: Provider.ID.make("provider") },
  })

const assistant = (
  sessionID: Session.ID,
  id: SessionV1.MessageID,
  parentID: SessionV1.MessageID,
  completed?: number,
  error?: NonNullable<ReturnType<typeof SessionV1.Assistant.make>>["error"],
) =>
  SessionV1.Assistant.make({
    id,
    sessionID,
    role: "assistant",
    time: { created: 2, ...(completed === undefined ? {} : { completed }) },
    parentID,
    modelID: Model.ID.make("model"),
    providerID: Provider.ID.make("provider"),
    mode: "build",
    agent: "build",
    path: { cwd: "/project", root: "/project" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...(error === undefined ? {} : { error }),
  })

describe("liveTurnCompletionSource durable integration", () => {
  test("reads a VERSIONED MessageUpdated completion after the admission cursor", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const database = yield* Database.Service
        const sessionID = Session.ID.create()
        const parent = SessionV1.MessageID.ascending("msg_admitted")
        const message = SessionV1.MessageID.ascending("msg_assistant")
        const source = makeLiveTurnCompletionSource(events, database)

        const admission = yield* events.publish(SessionV1.Event.MessageUpdated, {
          sessionID,
          info: user(sessionID, parent),
        })
        const published = yield* events.publish(SessionV1.Event.MessageUpdated, {
          sessionID,
          info: assistant(sessionID, message, parent, 3),
        })
        if (admission.durable === undefined || published.durable === undefined)
          throw new Error("publication lost durable seq")

        const stored = yield* database.db.select({ type: EventTable.type }).from(EventTable)
          .where(eq(EventTable.aggregate_id, sessionID)).all().pipe(Effect.orDie)
        expect(stored).toHaveLength(2)
        expect(stored[0]?.type).toBe(EventV2.versionedType(SessionV1.Event.MessageUpdated.type, 1))

        const seqRow = yield* database.db.select({ seq: EventSequenceTable.seq }).from(EventSequenceTable)
          .where(eq(EventSequenceTable.aggregate_id, sessionID)).get().pipe(Effect.orDie)
        const candidates = yield* source.eventsAfter(
          sessionID,
          admission.durable.seq,
          seqRow!.seq,
        )
        expect(candidates).toHaveLength(1)
        expect(candidates[0]?.messageID).toBe(String(message))
        expect(candidates[0]?.parentMessageID).toBe(String(parent))
        expect(candidates[0]?.completed).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })

  test("error-only assistant is returned by the typed replay path", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const database = yield* Database.Service
        const source = makeLiveTurnCompletionSource(events, database)
        const sessionID = Session.ID.create()
        const parent = SessionV1.MessageID.ascending("msg_admitted")
        const message = SessionV1.MessageID.ascending("msg_error")

        const errored = yield* events.publish(SessionV1.Event.MessageUpdated, {
          sessionID,
          info: assistant(sessionID, message, parent, undefined, {
            name: "MessageAbortedError",
            data: { message: "Interrupted" },
          }),
        })
        if (errored.durable === undefined) throw new Error("publication lost durable seq")
        const candidates = yield* source.eventsAfter(
          sessionID,
          errored.durable.seq - 1,
          errored.durable.seq,
        )
        expect(candidates.some((candidate) => candidate.error && !candidate.completed)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })
})
