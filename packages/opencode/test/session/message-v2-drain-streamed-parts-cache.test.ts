import { expect, test } from "bun:test"
import { Effect } from "effect"
import { EventSequenceTable } from "@opencode-ai/core/event/sql"
import { MessageTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { v1DrainResidencyStats } from "../../src/session/v1-drain-residency"

/**
 * The compacted-selection array holds WithParts references. Token streaming on
 * ordinary assistant messages changes Part content but not compaction
 * membership. Re-running an O(N) filter for every PartUpdated causes
 * quadratic work over long transcripts.
 */
test("streaming ordinary assistant Parts updates cached history without refiltering full transcript", async () => {
  const sessionID = SessionID.make("ses_drain_ordinary_stream")
  const messageID = MessageID.make("msg_drain_ordinary_stream")
  const partID = PartID.make("prt_drain_ordinary_stream")
  const messages = [{
    id: messageID,
    session_id: sessionID,
    time_created: 2,
    data: {
      role: "assistant",
      summary: false,
      parentID: "msg_previous_user",
      time: { created: 2 },
      agent: "build",
      model: { providerID: "test", modelID: "test" },
      tools: {},
      mode: "",
    },
  }]
  const parts = [{
    id: partID,
    session_id: sessionID,
    message_id: messageID,
    time_created: 2,
    data: { type: "text", text: "initial" },
  }]
  const reads = { messages: 0, parts: 0 }
  let latestSeq = 0
  let listener: ((event: any) => Effect.Effect<void>) | undefined
  const db: any = {
    all: () => {
      reads.parts++
      return Effect.succeed(parts.map((row) => ({
        id: row.id, message_id: row.message_id, session_id: row.session_id,
        data: JSON.stringify(row.data),
      })))
    },
    select: () => {
      let source: unknown
      const query: any = {
        from: (table: unknown) => { source = table; return query },
        where: () => query,
        orderBy: () => query,
        limit: () => query,
        all: () => {
          if (source === MessageTable) { reads.messages++; return Effect.succeed(messages.slice()) }
          throw new Error("Unexpected history query")
        },
        get: () => Effect.succeed(source === EventSequenceTable ? { seq: latestSeq } : undefined),
      }
      return query
    },
  }
  db.transaction = (f: (reader: unknown) => Effect.Effect<unknown>) => f(db)
  const events = {
    listenAggregate: (_aggregateID: string, next: (event: any) => Effect.Effect<void>) => Effect.sync(() => {
      listener = next
      return Effect.sync(() => { listener = undefined })
    }),
  } as any

  const before = v1DrainResidencyStats()
  const drain = await Effect.runPromise(MessageV2.makeDrainHistory({ sessionID, db, events }))
  const emit = async (type: string, data: unknown, seq: number) => {
    latestSeq = seq
    await Effect.runPromise(listener!({
      type, data, durable: { aggregateID: sessionID, seq, version: 1 },
    }))
  }
  try {
    const selected = await Effect.runPromise(drain.history())
    expect(selected).toHaveLength(1)
    expect(selected[0]?.parts[0]).toMatchObject({ text: "initial" })
    for (let seq = 1; seq <= 128; seq++) {
      const text = "stream-" + String(seq).padStart(3, "0")
      await emit(SessionV1.Event.PartUpdated.type, {
        sessionID,
        time: 2 + seq,
        part: { id: partID, sessionID, messageID, type: "text", text },
      }, seq)
      // Content is fresh through the original object while membership,
      // historical order, and array identity remain unchanged.
      expect(await Effect.runPromise(drain.history())).toBe(selected)
      expect(selected[0]?.parts[0]).toMatchObject({ text })
    }
    expect(reads).toEqual({ messages: 1, parts: 1 })
    expect(v1DrainResidencyStats().residentParts).toBe(before.residentParts + 1)

    await emit(SessionV1.Event.PartRemoved.type, { sessionID, messageID, partID }, 129)
    expect(await Effect.runPromise(drain.history())).toBe(selected)
    expect(selected[0]?.parts).toEqual([])
    expect(v1DrainResidencyStats().residentParts).toBe(before.residentParts)

    // Summary assistants are different: their Parts determine whether a
    // checkpoint is usable, so every update must refresh the selection.
    await emit(SessionV1.Event.MessageUpdated.type, {
      sessionID,
      info: {
        ...selected[0]!.info,
        id: messageID,
        sessionID,
        summary: true,
        finish: "stop",
      },
    }, 130)
    const summaryNoText = await Effect.runPromise(drain.history())
    expect(summaryNoText).not.toBe(selected)
    await emit(SessionV1.Event.PartUpdated.type, {
      sessionID,
      time: 140,
      part: { id: partID, sessionID, messageID, type: "text", text: "summary" },
    }, 131)
    const summaryWithText = await Effect.runPromise(drain.history())
    expect(summaryWithText).not.toBe(summaryNoText)
    expect(summaryWithText[0]?.parts[0]).toMatchObject({ text: "summary" })
    expect(reads).toEqual({ messages: 1, parts: 1 })
  } finally {
    await Effect.runPromise(drain.close)
  }
  expect(listener).toBeUndefined()
  expect(v1DrainResidencyStats().activeDrains).toBe(before.activeDrains)
})
