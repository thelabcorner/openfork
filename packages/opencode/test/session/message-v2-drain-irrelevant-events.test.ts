import { expect, test } from "bun:test"
import { Effect } from "effect"
import { EventSequenceTable } from "@opencode-ai/core/event/sql"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { MessageTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { v1DrainResidencyStats } from "../../src/session/v1-drain-residency"

/**
 * Unlike the V1 history unit test, this exercises a long stretch of unrelated
 * durable Session events. They advance the causal frontier but cannot change
 * the legacy message/part rows. Returning a fresh compacted array on every
 * step is an O(transcript-size x step-count) regression on long sessions.
 */
test("V1 drain ignores unrelated durable Session events without rebuilding compacted history", async () => {
  const sessionID = SessionID.make("ses_drain_nonmaterialized")
  const messageID = MessageID.make("msg_drain_nonmaterialized")
  const partID = PartID.make("prt_drain_nonmaterialized")
  const messages = [{
    id: messageID,
    session_id: sessionID,
    time_created: 1,
    data: {
      role: "user",
      time: { created: 1 },
      agent: "user",
      model: { providerID: "test", modelID: "test" },
      tools: {},
      mode: "",
    },
  }]
  const parts = [{
    id: partID,
    session_id: sessionID,
    message_id: messageID,
    time_created: 1,
    data: { type: "text", text: "before" },
  }]
  const reads = { messages: 0, parts: 0 }
  let latestSequence = 0
  let subscriber: ((event: any) => Effect.Effect<void>) | undefined
  const db: any = {
    all: () => {
      reads.parts++
      return Effect.succeed(parts.map((row) => ({
        id: row.id, message_id: row.message_id, session_id: row.session_id,
        data: JSON.stringify(row.data),
      })))
    },
    select: () => {
      let table: unknown
      const query: any = {
        from: (value: unknown) => { table = value; return query },
        where: () => query,
        orderBy: () => query,
        limit: () => query,
        all: () => {
          if (table === MessageTable) {
            reads.messages++
            return Effect.succeed(messages.slice())
          }
          throw new Error("Unexpected full-history table")
        },
        get: () => Effect.succeed(table === EventSequenceTable ? { seq: latestSequence } : undefined),
      }
      return query
    },
  }
  db.transaction = (f: (reader: unknown) => Effect.Effect<unknown>) => f(db)
  const events = {
    listenAggregate: (_aggregateID: string, listener: (event: any) => Effect.Effect<void>) =>
      Effect.sync(() => {
        subscriber = listener
        return Effect.sync(() => { subscriber = undefined })
      }),
  } as any
  const before = v1DrainResidencyStats()
  const projection = await Effect.runPromise(MessageV2.makeDrainHistory({ sessionID, db, events }))
  const emit = async (type: string, data: unknown, seq: number) => {
    latestSequence = Math.max(latestSequence, seq)
    await Effect.runPromise(subscriber!({
      type, data, durable: { aggregateID: sessionID, seq, version: 1 },
    }))
  }
  try {
    const initial = await Effect.runPromise(projection.history())
    expect(initial).toHaveLength(1)
    expect(reads).toEqual({ messages: 1, parts: 1 })

    // Step events are not V1 Message/Part writers, even though they carry the
    // exact Session identity and durable sequence of the current transcript.
    for (let seq = 1; seq <= 128; seq++) {
      await emit(SessionEvent.Step.Started.type, { sessionID }, seq)
      const current = await Effect.runPromise(projection.history())
      expect(current).toBe(initial)
    }
    expect(reads).toEqual({ messages: 1, parts: 1 })
    expect(v1DrainResidencyStats().staleDrains).toBe(before.staleDrains)

    // Events arriving out of order still need to advance the frontier; losing
    // a non-materialized event would make the next real V1 update stall.
    await emit(SessionEvent.Step.Ended.type, { sessionID }, 130)
    await emit(SessionEvent.Step.Started.type, { sessionID }, 129)
    expect(await Effect.runPromise(projection.history())).toBe(initial)

    await emit(SessionV1.Event.PartUpdated.type, {
      sessionID,
      time: 2,
      part: { id: partID, sessionID, messageID, type: "text", text: "after" },
    }, 131)
    const updated = await Effect.runPromise(projection.history())
    expect(updated).not.toBe(initial)
    expect(updated[0]?.parts[0]).toMatchObject({ type: "text", text: "after" })
    expect(await Effect.runPromise(projection.history())).toBe(updated)
    expect(reads).toEqual({ messages: 1, parts: 1 })

    // The existing projector-backed mutation still causes a database reload.
    parts[0]!.data = { type: "text", text: "promoted" }
    await emit(SessionEvent.SyntheticPromoted.type, { sessionID }, 132)
    expect(v1DrainResidencyStats().staleDrains).toBe(before.staleDrains + 1)
    const promoted = await Effect.runPromise(projection.history())
    expect(promoted[0]?.parts[0]).toMatchObject({ type: "text", text: "promoted" })
    expect(reads).toEqual({ messages: 2, parts: 2 })
  } finally {
    await Effect.runPromise(projection.close)
  }
  expect(subscriber).toBeUndefined()
  expect(v1DrainResidencyStats().activeDrains).toBe(before.activeDrains)
})
