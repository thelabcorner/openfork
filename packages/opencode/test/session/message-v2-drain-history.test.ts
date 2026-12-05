import { expect, test } from "bun:test"
import { Effect } from "effect"
import { EventSequenceTable } from "@opencode-ai/core/event/sql"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { MessageTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { v1DrainResidencyStats } from "../../src/session/v1-drain-residency"

test("V1 drain history reads legacy history once and applies committed message events in memory", async () => {
  const sessionID = SessionID.make("ses_drain_projection")
  const messageID = MessageID.make("msg_drain_projection")
  const partID = PartID.make("prt_drain_projection")
  const messages = [
    {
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
    },
  ]
  const parts = [
    {
      id: partID,
      session_id: sessionID,
      message_id: messageID,
      time_created: 1,
      data: { type: "text", text: "before" },
    },
  ]
  const reads = { messages: 0, parts: 0 }
  let sequence = 0
  let subscriber: ((event: any) => Effect.Effect<void>) | undefined
  const tx: any = {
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
        from: (value: unknown) => {
          table = value
          return query
        },
        where: () => query,
        orderBy: () => query,
        limit: () => query,
        all: () => {
          if (table === MessageTable) {
            reads.messages++
            return Effect.succeed(messages.slice())
          }
          throw new Error("Unexpected broad V1 history query")
        },
        get: () => Effect.succeed(table === EventSequenceTable ? { seq: sequence } : undefined),
      }
      return query
    },
  }
  tx.transaction = (fn: (database: unknown) => Effect.Effect<unknown>) => fn(tx)
  const events = {
    listenAggregate: (_aggregateID: string, listener: (event: any) => Effect.Effect<void>) =>
      Effect.sync(() => {
        subscriber = listener
        return Effect.sync(() => {
          subscriber = undefined
        })
      }),
  } as any
  const baseline = v1DrainResidencyStats()
  const projection = await Effect.runPromise(
    MessageV2.makeDrainHistory({ sessionID, db: tx, events }),
  )
  const emit = async (type: string, data: unknown, seq: number) => {
    sequence = seq
    await Effect.runPromise(
      subscriber!({
        type,
        data,
        durable: { aggregateID: sessionID, seq, version: 1 },
      }),
    )
  }

  const initial = await Effect.runPromise(projection.history())
  expect(await Effect.runPromise(projection.history())).toBe(initial)
  const initialPart = initial[0]?.parts[0]
  expect(initialPart?.type).toBe("text")
  if (initialPart?.type === "text") expect(initialPart.text).toBe("before")
  expect(reads).toEqual({ messages: 1, parts: 1 })
  const resident = () => v1DrainResidencyStats()
  expect(resident()).toMatchObject({
    residentMessages: baseline.residentMessages + 1,
    residentParts: baseline.residentParts + 1,
    residentPayloadCodeUnits: baseline.residentPayloadCodeUnits + 6,
    compactedMessages: baseline.compactedMessages + 1,
  })

  const updatedPart = (text: string) => ({
    sessionID,
    time: 2,
    part: { id: partID, sessionID, messageID, type: "text", text },
  })
  await emit(SessionV1.Event.PartUpdated.type, updatedPart("after"), 1)
  await emit(SessionV1.Event.PartUpdated.type, updatedPart("final"), 3)
  expect(resident().pendingEvents).toBe(baseline.pendingEvents + 1)
  await emit(SessionV1.Event.PartUpdated.type, updatedPart("middle"), 2)
  for (let index = 0; index < 5; index++) {
    const current = await Effect.runPromise(projection.history())
    if (index === 0) expect(current).not.toBe(initial)
    else expect(current).toBe(await Effect.runPromise(projection.history()))
    const currentPart = current[0]?.parts[0]
    expect(currentPart?.type).toBe("text")
    if (currentPart?.type === "text") expect(currentPart.text).toBe("final")
  }
  expect(reads).toEqual({ messages: 1, parts: 1 })

  await emit(SessionV1.Event.PartRemoved.type, { sessionID, messageID, partID }, 4)
  expect((await Effect.runPromise(projection.history()))[0]?.parts).toEqual([])
  expect(resident().residentParts).toBe(baseline.residentParts)
  expect(resident().residentPayloadCodeUnits).toBe(baseline.residentPayloadCodeUnits)
  await emit(SessionV1.Event.MessageRemoved.type, { sessionID, messageID }, 5)
  expect(await Effect.runPromise(projection.history())).toEqual([])
  expect(resident().residentMessages).toBe(baseline.residentMessages)
  expect(reads).toEqual({ messages: 1, parts: 1 })

  await emit(SessionEvent.Prompted.type, { sessionID }, 6)
  expect(resident().staleDrains).toBe(baseline.staleDrains + 1)
  expect((await Effect.runPromise(projection.history())).map((message) => message.info.id)).toEqual([messageID])
  expect(reads).toEqual({ messages: 2, parts: 2 })
  expect(resident().staleDrains).toBe(baseline.staleDrains)

  await emit("test.sequence_gap", { sessionID }, 8)
  expect((await Effect.runPromise(projection.history())).map((message) => message.info.id)).toEqual([messageID])
  expect(reads).toEqual({ messages: 3, parts: 3 })

  // The ordered V1 drain must retain constant-time identity lookup through
  // head insertions/removals, middle insertions/removals, and timestamp reorders.
  // All these events are projected in memory; none may trigger a new DB scan.
  const base = (await Effect.runPromise(projection.history()))[0]?.info
  if (!base) throw new Error("Expected original V1 message")
  const newerID = MessageID.make("msg_drain_projection_newer")
  const middleID = MessageID.make("msg_drain_projection_middle")
  const headID = MessageID.make("msg_drain_projection_head")
  const info = (id: MessageID, created: number) => ({
    ...base,
    id,
    time: { ...base.time, created },
  })
  const ids = async () => (await Effect.runPromise(projection.history())).map((message) => message.info.id)
  await emit(SessionV1.Event.MessageUpdated.type, { sessionID, info: info(newerID, 5) }, 9)
  await emit(SessionV1.Event.MessageUpdated.type, { sessionID, info: info(middleID, 3) }, 10)
  // Provider history is oldest-to-newest even though the internal drain index
  // is maintained newest-first.
  expect(await ids()).toEqual([messageID, middleID, newerID])
  await emit(SessionV1.Event.MessageUpdated.type, { sessionID, info: info(messageID, 1) }, 11)
  await emit(SessionV1.Event.PartUpdated.type, updatedPart("indexed"), 12)
  await emit(SessionV1.Event.MessageUpdated.type, { sessionID, info: info(middleID, 6) }, 13)
  expect(await ids()).toEqual([messageID, newerID, middleID])
  await emit(SessionV1.Event.MessageRemoved.type, { sessionID, messageID: newerID }, 14)
  await emit(SessionV1.Event.MessageRemoved.type, { sessionID, messageID: middleID }, 15)
  expect(await ids()).toEqual([messageID])
  await emit(SessionV1.Event.MessageUpdated.type, { sessionID, info: info(headID, 7) }, 16)
  await emit(SessionV1.Event.MessageRemoved.type, { sessionID, messageID: headID }, 17)
  expect(await ids()).toEqual([messageID])
  const afterIndexedChanges = (await Effect.runPromise(projection.history()))[0]?.parts[0]
  expect(afterIndexedChanges?.type).toBe("text")
  if (afterIndexedChanges?.type === "text") expect(afterIndexedChanges.text).toBe("indexed")
  expect(reads).toEqual({ messages: 3, parts: 3 })

  // A stream can publish newly discovered Parts out of ID order. Updates to
  // an existing Part must leave the already sorted siblings untouched.
  const lowPart = PartID.make("prt_drain_projection_a")
  const middlePart = PartID.make("prt_drain_projection_m")
  const highPart = PartID.make("prt_drain_projection_z")
  const newPart = (id: PartID, text: string) => ({
    sessionID,
    time: 3,
    part: { id, sessionID, messageID, type: "text", text },
  })
  await emit(SessionV1.Event.PartUpdated.type, newPart(highPart, "high"), 18)
  await emit(SessionV1.Event.PartUpdated.type, newPart(lowPart, "low"), 19)
  await emit(SessionV1.Event.PartUpdated.type, newPart(middlePart, "middle"), 20)
  const partIDs = async () => (await Effect.runPromise(projection.history()))[0]?.parts.map((part) => part.id)
  expect(await partIDs()).toEqual([partID, lowPart, middlePart, highPart])
  await emit(SessionV1.Event.PartUpdated.type, newPart(lowPart, "low-updated"), 21)
  expect(await partIDs()).toEqual([partID, lowPart, middlePart, highPart])
  const afterUpdate = (await Effect.runPromise(projection.history()))[0]?.parts[1]
  expect(afterUpdate?.type).toBe("text")
  if (afterUpdate?.type === "text") expect(afterUpdate.text).toBe("low-updated")
  expect(reads).toEqual({ messages: 3, parts: 3 })
  expect(resident().residentParts).toBe(baseline.residentParts + 4)
  expect(resident().residentPayloadCodeUnits).toBe(baseline.residentPayloadCodeUnits + "indexedlow-updatedmiddlehigh".length)
  await emit(SessionV1.Event.MessageRemoved.type, { sessionID, messageID }, 22)
  expect(resident().residentParts).toBe(baseline.residentParts)
  expect(resident().residentPayloadCodeUnits).toBe(baseline.residentPayloadCodeUnits)

  const late = subscriber!
  await Effect.runPromise(projection.close)
  expect(subscriber).toBeUndefined()
  await Effect.runPromise(projection.close)
  await Effect.runPromise(late({ type: SessionV1.Event.PartUpdated.type, data: updatedPart("late"), durable: { aggregateID: sessionID, seq: 23 } }))
  await expect(Effect.runPromise(projection.history())).rejects.toThrow("V1 drain history is closed")
  expect(resident()).toMatchObject({ activeDrains: baseline.activeDrains, residentMessages: baseline.residentMessages, residentParts: baseline.residentParts, residentPayloadCodeUnits: baseline.residentPayloadCodeUnits, bufferedEvents: baseline.bufferedEvents, pendingEvents: baseline.pendingEvents })

  // Close while a snapshot read is suspended. Late delivery must neither
  // repopulate the closed projection nor silently resurrect its owner gauge.
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const originalSelect = tx.select
  tx.select = () => {
    const query = originalSelect()
    const all = query.all
    query.all = () => Effect.promise(async () => {
      entered.resolve()
      await release.promise
    }).pipe(Effect.andThen(all()))
    return query
  }
  const second = await Effect.runPromise(MessageV2.makeDrainHistory({ sessionID, db: tx, events }))
  const inflight = Effect.runPromise(second.history())
  void inflight.catch(() => {})
  try {
    await entered.promise
    expect(resident().loadingDrains).toBe(baseline.loadingDrains + 1)
    await emit(SessionV1.Event.PartUpdated.type, updatedPart("buffered"), 24)
    expect(resident().bufferedEvents).toBe(baseline.bufferedEvents + 1)
    await Effect.runPromise(second.close)
    release.resolve()
    await expect(inflight).rejects.toThrow("V1 drain history is closed")
    expect(resident()).toMatchObject({ activeDrains: baseline.activeDrains, residentParts: baseline.residentParts, bufferedEvents: baseline.bufferedEvents, loadingDrains: baseline.loadingDrains })
  } finally {
    release.resolve()
    await Effect.runPromise(second.close)
    tx.select = originalSelect
  }
})

test("V1 drain Part snapshot bounds huge transcripts and uses ordered keyset pages", async () => {
  const sessionID = SessionID.make("ses_drain_many")
  const messages = Array.from({ length: 1_500 }, (_, index) => {
    const id = MessageID.make(`msg_drain_many_${index}`)
    return {
      id,
      session_id: sessionID,
      time_created: index + 1,
      data: {
        role: "user",
        time: { created: index + 1 },
        agent: "user",
        model: { providerID: "test", modelID: "test" },
        tools: {},
        mode: "",
      },
    }
  })
  const parts = messages.map((message, index) => ({
    id: PartID.make(`prt_drain_many_${index}`),
    session_id: sessionID,
    message_id: message.id,
    time_created: index + 1,
    data: { type: "text", text: `part-${index}` },
  }))
  // More than 512 Parts from a single message must require keyset paging;
  // batching by message count alone cannot bound this case.
  for (let index = 0; index < 700; index++) {
    parts.push({
      id: PartID.make(`prt_drain_many_0_extra_${String(index).padStart(4, "0")}`),
      session_id: sessionID,
      message_id: messages[0]!.id,
      time_created: index + 2,
      data: { type: "text", text: `extra-${index}` },
    })
  }
  // An imported row may have a mismatched session_id even if message_id
  // matches: the old session predicate must continue to exclude that row.
  parts.push({
    id: PartID.make("prt_drain_many_0_foreign"),
    session_id: SessionID.make("ses_drain_foreign"),
    message_id: messages[0]!.id,
    time_created: 9999,
    data: { type: "text", text: "foreign-must-not-appear" },
  })
  const dialect = new SQLiteSyncDialect()
  const partPages: Array<{ sql: string; params: readonly unknown[]; length: number; limit: number }> = []
  let sequence = 0
  let subscriber: ((event: any) => Effect.Effect<void>) | undefined
  const tx: any = {
    all: (statement: any) => {
      const rendered = dialect.sqlToQuery(statement)
      const args = rendered.params.map(String)
      expect(args[0]).toBe(sessionID)
      const pageLimit = Number(args.at(-1))
      // SQL has sessionID, 1..128 message IDs, optional keyset values, then
      // one LIMIT parameter. A cursor contributes (lastMessage, lastMessage,
      // lastPart) in that order.
      const continued = args.length >= 5 &&
        args.at(-4) === args.at(-3) &&
        args.at(-4)?.startsWith("msg_drain_many_") &&
        args.at(-2)?.startsWith("prt_drain_many_")
      const ids = new Set(args.slice(1, continued ? -4 : -1))
      const cursorMessage = continued ? args.at(-4)! : undefined
      const cursorPart = continued ? args.at(-2)! : undefined
      const selected = parts.filter((row) =>
        row.session_id === sessionID &&
        ids.has(row.message_id) &&
        (!cursorMessage || row.message_id > cursorMessage ||
          row.message_id === cursorMessage && row.id > cursorPart!),
      ).sort((a, b) =>
        a.message_id.localeCompare(b.message_id) || a.id.localeCompare(b.id))
        .slice(0, pageLimit)
      partPages.push({ sql: rendered.sql, params: rendered.params, length: selected.length, limit: pageLimit })
      return Effect.succeed(selected.map((row) => ({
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
        // The production SELECT declares ORDER BY time_created DESC. Keep
        // this fixture faithful rather than silently returning ascending rows.
        all: () => {
          if (table === MessageTable) return Effect.succeed(messages.slice().reverse())
          throw new Error("Unexpected broad V1 Part snapshot query")
        },
        get: () => Effect.succeed(table === EventSequenceTable ? { seq: sequence } : undefined),
      }
      return query
    },
  }
  tx.transaction = (fn: (database: unknown) => Effect.Effect<unknown>) => fn(tx)
  const events = {
    listenAggregate: (_aggregateID: string, listener: (event: any) => Effect.Effect<void>) =>
      Effect.sync(() => {
        subscriber = listener
        return Effect.sync(() => { subscriber = undefined })
      }),
  } as any
  const projection = await Effect.runPromise(MessageV2.makeDrainHistory({ sessionID, db: tx, events }))
  const history = await Effect.runPromise(projection.history())
  expect(history).toHaveLength(messages.length)
  const lastPart = history[0]?.parts[0]
  expect(lastPart?.type).toBe("text")
  if (lastPart?.type === "text") expect(lastPart.text).toBe("part-0")
  const oldestParts = history[0]!.parts
  expect(oldestParts).toHaveLength(701)
  expect(new Set(oldestParts.map((part) => part.id)).size).toBe(oldestParts.length)
  expect(oldestParts.map((part) => part.id)).toEqual(
    oldestParts.map((part) => part.id).sort(),
  )
  expect(oldestParts.some((part) => part.id === "prt_drain_many_0_foreign")).toBe(false)
  expect(partPages.length).toBeGreaterThan(Math.ceil(messages.length / 128))
  expect(partPages.every((row) => row.limit <= 512 && row.length <= 512 && row.params.length <= 132)).toBe(true)
  expect(partPages.every((row) => row.sql.includes("session_id") && row.sql.includes("message_id") &&
    row.sql.includes("INDEXED BY part_message_id_id_idx"))).toBe(true)
  expect(partPages.some((row) => row.sql.includes(" > "))).toBe(true)
  // Verify the oldest message stays reachable after an indexed head shift.
  const latest = history.at(-1)?.info
  if (!latest) throw new Error("Expected latest V1 message")
  const headID = MessageID.make("msg_drain_many_head")
  const emit = (type: string, data: unknown, seq: number) => {
    sequence = seq
    return Effect.runPromise(subscriber!({
      type,
      data,
      durable: { aggregateID: sessionID, seq, version: 1 },
    }))
  }
  await emit(SessionV1.Event.MessageUpdated.type, {
    sessionID,
    info: { ...latest, id: headID, time: { ...latest.time, created: 1501 } },
  }, 1)
  expect((await Effect.runPromise(projection.history())).at(-1)?.info.id).toBe(headID)
  await emit(SessionV1.Event.PartUpdated.type, {
    sessionID,
    part: { id: parts[0]!.id, messageID: messages[0]!.id, sessionID, type: "text", text: "indexed-oldest" },
  }, 2)
  const afterOldestUpdate = (await Effect.runPromise(projection.history()))[0]?.parts[0]
  expect(afterOldestUpdate?.type).toBe("text")
  if (afterOldestUpdate?.type === "text") expect(afterOldestUpdate.text).toBe("indexed-oldest")
  await emit(SessionV1.Event.MessageRemoved.type, { sessionID, messageID: headID }, 3)
  expect(await Effect.runPromise(projection.history())).toHaveLength(messages.length)
  await Effect.runPromise(projection.close)
  expect(subscriber).toBeUndefined()
})
