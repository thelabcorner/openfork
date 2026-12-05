import { describe, expect, test } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Database } from "@opencode-ai/core/database/database"
import { PartTable } from "@opencode-ai/core/session/sql"
import { Effect, Option } from "effect"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"

import { NotFoundError } from "@/storage/storage"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

const it = testEffect(LayerNode.compile(LayerNode.group([SessionNs.node, MessageV2.node, SessionProjector.node])))

const withSession = <A, E, R>(
  fn: (input: { session: SessionNs.Interface; sessionID: SessionID }) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})
      return { session, sessionID: created.id }
    }),
    fn,
    (input) => input.session.remove(input.sessionID).pipe(Effect.ignore),
  )

// Helper functions using Effect.gen
const fill = Effect.fn("Test.fill")(function* (
  sessionID: SessionID,
  count: number,
  time = (i: number) => Date.now() + i,
) {
  const session = yield* SessionNs.Service
  const ids = [] as MessageID[]
  for (let i = 0; i < count; i++) {
    const id = MessageID.ascending()
    ids.push(id)
    yield* session.updateMessage({
      id,
      sessionID,
      role: "user",
      time: { created: time(i) },
      agent: "test",
      model: { providerID: "test", modelID: "test" },
      tools: {},
      mode: "",
    } as unknown as SessionV1.Info)
    yield* session.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: id,
      type: "text",
      text: `m${i}`,
    })
  }
  return ids
})

const addUser = Effect.fn("Test.addUser")(function* (sessionID: SessionID, text?: string) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.updateMessage({
    id,
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "test",
    model: { providerID: "test", modelID: "test" },
    tools: {},
    mode: "",
  } as unknown as SessionV1.Info)
  if (text) {
    yield* session.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: id,
      type: "text",
      text,
    })
  }
  return id
})

const addAssistant = Effect.fn("Test.addAssistant")(function* (
  sessionID: SessionID,
  parentID: MessageID,
  opts?: { summary?: boolean; finish?: string; error?: SessionV1.Assistant["error"]; completed?: boolean },
) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  const created = Date.now()
  const completed = opts?.completed ?? opts?.finish !== undefined
  yield* session.updateMessage({
    id,
    sessionID,
    role: "assistant",
    time: { created, ...(completed ? { completed: created } : {}) },
    parentID,
    modelID: ModelV2.ID.make("test"),
    providerID: ProviderV2.ID.make("test"),
    mode: "",
    agent: "default",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    summary: opts?.summary,
    finish: opts?.finish,
    error: opts?.error,
  } as unknown as SessionV1.Info)
  return id
})

const addCompactionPart = Effect.fn("Test.addCompactionPart")(function* (
  sessionID: SessionID,
  messageID: MessageID,
  tailStartID?: MessageID,
) {
  const session = yield* SessionNs.Service
  yield* session.updatePart({
    id: PartID.ascending(),
    sessionID,
    messageID,
    type: "compaction",
    auto: true,
    tail_start_id: tailStartID,
  } as any)
})

describe("MessageV2.page", () => {
  it.instance("returns page result", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        yield* fill(sessionID, 2)

        const result = yield* MessageV2.page({ sessionID, limit: 10 })
        expect(result).toBeDefined()
        expect(result.items).toBeArray()
      }),
    ),
  )

  it.instance("pages backward with opaque cursors", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 6)

        const a = yield* MessageV2.page({ sessionID, limit: 2 })
        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(a.items.every((item) => item.parts.length === 1)).toBe(true)
        expect(a.more).toBe(true)
        expect(a.cursor).toBeTruthy()

        const b = yield* MessageV2.page({ sessionID, limit: 2, before: a.cursor! })
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(-4, -2))
        expect(b.more).toBe(true)
        expect(b.cursor).toBeTruthy()

        const c = yield* MessageV2.page({ sessionID, limit: 2, before: b.cursor! })
        expect(c.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))
        expect(c.more).toBe(false)
        expect(c.cursor).toBeUndefined()
      }),
    ),
  )

  it.instance("returns items in chronological order within a page", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 4)

        const result = yield* MessageV2.page({ sessionID, limit: 4 })
        expect(result.items.map((item) => item.info.id)).toEqual(ids)
      }),
    ),
  )

  it.instance("bounds timeline part hydration while keyed reads retain full content", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        const messageID = yield* addUser(sessionID)
        for (let index = 0; index < 100; index++) {
          yield* session.updatePart({
            id: PartID.ascending(),
            sessionID,
            messageID,
            type: "text",
            text: `part-${index}-${"x".repeat(128)}`,
          })
        }
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID,
          type: "text",
          text: "oversized-tail-" + "y".repeat(512 * 1024),
        })

        const page = yield* MessageV2.timelinePage({ sessionID, limit: 1 })
        expect(page.items).toHaveLength(1)
        expect(page.items[0]?.parts).toHaveLength(64)
        expect(page.windowed).toEqual([{ messageID, omittedParts: 37 }])

        const restored = yield* MessageV2.timelinePartsPage({ sessionID, messageID })
        expect(restored.data).toHaveLength(101)
        expect(restored.nextCursor).toBeUndefined()
        const oversizedPart = restored.data.at(-1)
        if (!oversizedPart || oversizedPart.type !== "text") throw new Error("oversized text part was not restored")
        expect(oversizedPart.text.startsWith("oversized-tail-")).toBe(true)
        expect(oversizedPart.text.length).toBe("oversized-tail-".length + 512 * 1024)

        const full = yield* MessageV2.get({ sessionID, messageID })
        expect(full.parts).toHaveLength(101)
        expect(full.parts.at(-1)).toMatchObject({ text: expect.stringContaining("oversized-tail-") })
      }),
    ),
  )

  it.instance("opens an 80k-part timeline page without hydrating the full message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        const database = yield* Database.Service
        const messageID = yield* addUser(sessionID)
        const now = Date.now()
        const rows = Array.from({ length: 80_000 }, (_, index) => ({
          id: PartID.ascending(),
          session_id: sessionID,
          message_id: messageID,
          time_created: now + index,
          time_updated: now + index,
          data: { type: "text" as const, text: `part-${index}` },
          search_text: `part-${index}`,
        }))
        for (let offset = 0; offset < rows.length; offset += 2_000) {
          yield* database.db.insert(PartTable).values(rows.slice(offset, offset + 2_000)).run().pipe(Effect.orDie)
        }

        const started = performance.now()
        const page = yield* MessageV2.timelinePage({ sessionID, limit: 1 })
        const elapsedMs = performance.now() - started
        console.info("80k-part SQLite timeline page", { elapsedMs, returnedParts: page.items[0]?.parts.length })
        expect(page.items[0]?.parts).toHaveLength(64)
        expect(page.windowed).toEqual([{ messageID, omittedParts: 79_936 }])

        const restored = new Set<string>()
        let cursor: MessageV2.TimelineRecoveryCursor | undefined
        let pageCount = 0
        do {
          const content = yield* MessageV2.timelinePartsPage({ sessionID, messageID, cursor })
          expect(content.data.length).toBeLessThanOrEqual(MessageV2.TIMELINE_RECOVERY_PART_PAGE_SIZE)
          for (const part of content.data) {
            expect(restored.has(part.id)).toBe(false)
            restored.add(part.id)
          }
          pageCount++
          cursor = content.nextCursor
        } while (cursor)
        expect(pageCount).toBeGreaterThan(1)
        expect(restored.size).toBe(80_000)
      }),
    ),
    30_000,
  )

  it.instance("counts the timeline byte budget in UTF-8 bytes", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const messageID = yield* addUser(sessionID)
        const now = Date.now()
        const rows = Array.from({ length: 30 }, (_, index) => ({
          id: PartID.ascending(),
          session_id: sessionID,
          message_id: messageID,
          time_created: now + index,
          time_updated: now + index,
          data: { type: "text" as const, text: "🙂".repeat(5_000) },
          search_text: "",
        }))
        for (let offset = 0; offset < rows.length; offset += 2_000) {
          yield* database.db.insert(PartTable).values(rows.slice(offset, offset + 2_000)).run().pipe(Effect.orDie)
        }

        const page = yield* MessageV2.timelinePage({ sessionID, limit: 1 })
        const parts = page.items[0]?.parts ?? []
        const bytes = new TextEncoder().encode(JSON.stringify(parts)).byteLength
        expect(parts.length).toBeLessThan(rows.length)
        expect(bytes).toBeLessThanOrEqual(384 * 1024)
      }),
    ),
  )

  it.instance("caps oversized caller limits at the timeline owner", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        yield* fill(sessionID, 101)
        const page = yield* MessageV2.timelinePage({ sessionID, limit: 100_000 })
        expect(page.items).toHaveLength(100)
        expect(page.more).toBe(true)
        expect(page.cursor).toBeDefined()
      }),
    ),
  )

  it.instance("pages explicitly requested part inspection without hydrating unbounded content", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const messageID = yield* addUser(sessionID)
        const now = Date.now()
        const rows = Array.from({ length: 20 }, (_, index) => ({
          id: PartID.ascending(),
          session_id: sessionID,
          message_id: messageID,
          time_created: now + index,
          time_updated: now + index,
          data: {
            type: "text" as const,
            text: index === 0 ? "a".repeat(10_000) : `part-${index}`,
          },
          search_text: "",
        }))
        for (let offset = 0; offset < rows.length; offset += 20) {
          yield* database.db.insert(PartTable).values(rows.slice(offset, offset + 20)).run().pipe(Effect.orDie)
        }

        const first = yield* MessageV2.inspectionPartsPage({ sessionID, messageID })
        expect(first.data).toHaveLength(1)
        expect(first.data[0]).toMatchObject({
          partID: rows[0]?.id,
          offset: 0,
          totalChars: JSON.stringify(rows[0]?.data).length,
        })
        expect(first.data[0]?.text.length).toBeLessThanOrEqual(MessageV2.INSPECTION_PART_SLICE_CHARS)
        expect(first.nextCursor).toBeDefined()

        let cursor = first.nextCursor
        let largePartSlices = 1
        let remaining:
          | {
              data: { partID: string; type: string; offset: number; totalChars: number; text: string }[]
              nextCursor?: string
            }
          | undefined
        while (cursor) {
          const page = yield* MessageV2.inspectionPartsPage({
            sessionID,
            messageID,
            cursor: MessageV2.decodeInspectionPartCursor(cursor),
          })
          for (const item of page.data) {
            expect(item.text.length).toBeLessThanOrEqual(MessageV2.INSPECTION_PART_SLICE_CHARS)
          }
          largePartSlices += page.data.filter((item) => item.partID === rows[0]?.id).length
          if (page.data.some((item) => item.partID === rows[1]?.id)) {
            remaining = page
            break
          }
          cursor = page.nextCursor
        }
        expect(largePartSlices).toBe(Math.ceil(JSON.stringify(rows[0]?.data).length / MessageV2.INSPECTION_PART_SLICE_CHARS))
        expect(remaining).toBeDefined()
        expect(remaining?.data).toHaveLength(16)
        expect(remaining?.data[0]?.partID).toBe(rows[0]?.id)
        expect(remaining?.data[1]?.partID).toBe(rows[1]?.id)
        expect(remaining?.data.at(-1)?.partID).toBe(rows[15]?.id)
        expect(remaining?.nextCursor).toBeDefined()

        const final = yield* MessageV2.inspectionPartsPage({
          sessionID,
          messageID,
          cursor: MessageV2.decodeInspectionPartCursor(remaining!.nextCursor!),
        })
        expect(final.data).toHaveLength(4)
        expect(final.data[0]?.partID).toBe(rows[16]?.id)
        expect(final.data.at(-1)?.partID).toBe(rows[19]?.id)
        expect(final.nextCursor).toBeUndefined()
      }),
    ),
  )

  it.instance("returns empty items for session with no messages", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const result = yield* MessageV2.page({ sessionID, limit: 10 })
        expect(result.items).toEqual([])
        expect(result.more).toBe(false)
        expect(result.cursor).toBeUndefined()
      }),
    ),
  )

  it.instance("fails with NotFoundError for non-existent session", () =>
    Effect.gen(function* () {
      const fake = "non-existent-session" as SessionID
      const error = yield* Effect.flip(MessageV2.page({ sessionID: fake, limit: 10 }))
      expect(error).toBeInstanceOf(NotFoundError)
      expect(error.message).toBe(`Session not found: ${fake}`)
    }),
  )

  it.instance("handles exact limit boundary", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 3)

        const result = yield* MessageV2.page({ sessionID, limit: 3 })
        expect(result.items.map((item) => item.info.id)).toEqual(ids)
        expect(result.more).toBe(false)
        expect(result.cursor).toBeUndefined()
      }),
    ),
  )

  it.instance("limit of 1 returns single newest message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 5)

        const result = yield* MessageV2.page({ sessionID, limit: 1 })
        expect(result.items).toHaveLength(1)
        expect(result.items[0].info.id).toBe(ids[ids.length - 1])
        expect(result.more).toBe(true)
      }),
    ),
  )

  it.instance("hydrates multiple parts per message", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const [id] = yield* fill(sessionID, 1)

        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: id,
          type: "text",
          text: "extra",
        })

        const result = yield* MessageV2.page({ sessionID, limit: 10 })
        expect(result.items).toHaveLength(1)
        expect(result.items[0].parts).toHaveLength(2)
      }),
    ),
  )

  it.instance("accepts cursors from fractional timestamps", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 4, (i: number) => 1000.5 + i)

        const a = yield* MessageV2.page({ sessionID, limit: 2 })
        const b = yield* MessageV2.page({ sessionID, limit: 2, before: a.cursor! })

        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))
      }),
    ),
  )

  it.instance("messages with same timestamp are ordered by id", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 4, () => 1000)

        const a = yield* MessageV2.page({ sessionID, limit: 2 })
        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(a.more).toBe(true)

        const b = yield* MessageV2.page({ sessionID, limit: 2, before: a.cursor! })
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))
        expect(b.more).toBe(false)
      }),
    ),
  )

  it.instance("does not return messages from other sessions", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const a = yield* session.create({})
      const b = yield* session.create({})
      yield* fill(a.id, 3)
      yield* fill(b.id, 2)

      const resultA = yield* MessageV2.page({ sessionID: a.id, limit: 10 })
      const resultB = yield* MessageV2.page({ sessionID: b.id, limit: 10 })
      expect(resultA.items).toHaveLength(3)
      expect(resultB.items).toHaveLength(2)
      expect(resultA.items.every((item) => item.info.sessionID === a.id)).toBe(true)
      expect(resultB.items.every((item) => item.info.sessionID === b.id)).toBe(true)

      yield* session.remove(a.id)
      yield* session.remove(b.id)
    }),
  )

  it.instance("large limit returns all messages without cursor", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 10)

        const result = yield* MessageV2.page({ sessionID, limit: 100 })
        expect(result.items).toHaveLength(10)
        expect(result.items.map((item) => item.info.id)).toEqual(ids)
        expect(result.more).toBe(false)
        expect(result.cursor).toBeUndefined()
      }),
    ),
  )
})

describe("MessageV2.stream", () => {
  it.instance("yields items newest first", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 5)

        const items = yield* MessageV2.stream(sessionID)
        expect(items.map((item) => item.info.id)).toEqual(ids.slice().reverse())
      }),
    ),
  )

  it.instance("yields nothing for empty session", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const items = yield* MessageV2.stream(sessionID)
        expect(items).toHaveLength(0)
      }),
    ),
  )

  it.instance("yields single message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 1)

        const items = yield* MessageV2.stream(sessionID)
        expect(items).toHaveLength(1)
        expect(items[0].info.id).toBe(ids[0])
      }),
    ),
  )

  it.instance("hydrates parts for each yielded message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        yield* fill(sessionID, 3)

        const items = yield* MessageV2.stream(sessionID)
        for (const item of items) {
          expect(item.parts).toHaveLength(1)
          expect(item.parts[0].type).toBe("text")
        }
      }),
    ),
  )

  it.instance("handles sets exceeding internal page size", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 60)

        const items = yield* MessageV2.stream(sessionID)
        expect(items).toHaveLength(60)
        expect(items[0].info.id).toBe(ids[ids.length - 1])
        expect(items[59].info.id).toBe(ids[0])
      }),
    ),
  )

  it.instance("returns an Effect", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        yield* fill(sessionID, 1)

        const result = yield* MessageV2.stream(sessionID)
        expect(result).toHaveLength(1)
      }),
    ),
  )
})

describe("MessageV2.parts", () => {
  it.instance("returns parts for a message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const [id] = yield* fill(sessionID, 1)

        const result = yield* MessageV2.parts(id)
        expect(result).toHaveLength(1)
        expect(result[0].type).toBe("text")
        expect((result[0] as SessionV1.TextPart).text).toBe("m0")
      }),
    ),
  )

  it.instance("returns empty array for message with no parts", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const id = yield* addUser(sessionID)

        const result = yield* MessageV2.parts(id)
        expect(result).toEqual([])
      }),
    ),
  )

  it.instance("returns multiple parts in order", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const [id] = yield* fill(sessionID, 1)

        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: id,
          type: "text",
          text: "second",
        })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: id,
          type: "text",
          text: "third",
        })

        const result = yield* MessageV2.parts(id)
        expect(result).toHaveLength(3)
        expect((result[0] as SessionV1.TextPart).text).toBe("m0")
        expect((result[1] as SessionV1.TextPart).text).toBe("second")
        expect((result[2] as SessionV1.TextPart).text).toBe("third")
      }),
    ),
  )

  it.instance("returns empty for non-existent message id", () =>
    Effect.gen(function* () {
      yield* SessionNs.Service
      const result = yield* MessageV2.parts(MessageID.ascending())
      expect(result).toEqual([])
    }),
  )

  it.instance("parts contain sessionID and messageID", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const [id] = yield* fill(sessionID, 1)

        const result = yield* MessageV2.parts(id)
        expect(result[0].sessionID).toBe(sessionID)
        expect(result[0].messageID).toBe(id)
      }),
    ),
  )
})

describe("MessageV2.get", () => {
  it.instance("returns message with hydrated parts", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const [id] = yield* fill(sessionID, 1)

        const result = yield* MessageV2.get({ sessionID, messageID: id })
        expect(result.info.id).toBe(id)
        expect(result.info.sessionID).toBe(sessionID)
        expect(result.info.role).toBe("user")
        expect(result.parts).toHaveLength(1)
        expect((result.parts[0] as SessionV1.TextPart).text).toBe("m0")
      }),
    ),
  )

  it.instance("fails with NotFoundError for non-existent message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const messageID = MessageID.ascending()
        const error = yield* Effect.flip(MessageV2.get({ sessionID, messageID }))
        expect(error).toBeInstanceOf(NotFoundError)
        expect(error.message).toBe(`Message not found: ${messageID}`)
      }),
    ),
  )

  it.instance("scopes by session id", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const a = yield* session.create({})
      const b = yield* session.create({})
      const [id] = yield* fill(a.id, 1)

      const error = yield* Effect.flip(MessageV2.get({ sessionID: b.id, messageID: id }))
      expect(error).toBeInstanceOf(NotFoundError)
      expect(error.message).toBe(`Message not found: ${id}`)
      const result = yield* MessageV2.get({ sessionID: a.id, messageID: id })
      expect(result.info.id).toBe(id)

      yield* session.remove(a.id)
      yield* session.remove(b.id)
    }),
  )

  it.instance("returns message with multiple parts", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const [id] = yield* fill(sessionID, 1)

        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: id,
          type: "text",
          text: "extra",
        })

        const result = yield* MessageV2.get({ sessionID, messageID: id })
        expect(result.parts).toHaveLength(2)
      }),
    ),
  )

  it.instance("returns assistant message with correct role", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const uid = yield* addUser(sessionID, "hello")
        const aid = yield* addAssistant(sessionID, uid)

        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: aid,
          type: "text",
          text: "response",
        })

        const result = yield* MessageV2.get({ sessionID, messageID: aid })
        expect(result.info.role).toBe("assistant")
        expect(result.parts).toHaveLength(1)
        expect((result.parts[0] as SessionV1.TextPart).text).toBe("response")
      }),
    ),
  )

  it.instance("returns message with zero parts", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const id = yield* addUser(sessionID)

        const result = yield* MessageV2.get({ sessionID, messageID: id })
        expect(result.info.id).toBe(id)
        expect(result.parts).toEqual([])
      }),
    ),
  )
})

describe("Session.messages", () => {
  it.instance("returns all messages in chronological order across pages", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 55)
        const result = yield* session.messages({ sessionID })
        expect(result.map((item) => item.info.id)).toEqual(ids)
      }),
    ),
  )

  it.instance("hydrates history pages on a leased scan reader", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 3)
        const database = yield* Database.Service
        const original = database.withScanDb
        expect(original).toBeDefined()
        let acquisitions = 0
        const observed = Database.Service.of({
          ...database,
          withScanDb: (read) => Effect.suspend(() => {
            acquisitions++
            return original!(read)
          }),
        })
        const result = yield* MessageV2.historyPage({ sessionID, limit: 10 }).pipe(
          Effect.provideService(Database.Service, observed),
        )
        expect(acquisitions).toBe(1)
        expect(result.items.map((item) => item.info.id)).toEqual(ids)
        expect(result.items.map((item) => item.parts[0]?.type)).toEqual(["text", "text", "text"])
      }),
    ),
  )

  it.instance("fails with NotFoundError for non-existent session", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const fake = "non-existent-session" as SessionID
      const error = yield* Effect.flip(session.messages({ sessionID: fake }))
      expect(error).toBeInstanceOf(NotFoundError)
      expect(error.message).toBe(`Session not found: ${fake}`)
    }),
  )
})

describe("Session.findMessage", () => {
  it.instance("searches newest-first", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 3)
        const result = yield* session.findMessage(sessionID, () => true)
        expect(Option.isSome(result) ? result.value.info.id : undefined).toBe(ids.at(-1))
      }),
    ),
  )

  it.instance("fails with NotFoundError for non-existent session", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const fake = "non-existent-session" as SessionID
      const error = yield* Effect.flip(session.findMessage(fake, () => true))
      expect(error).toBeInstanceOf(NotFoundError)
      expect(error.message).toBe(`Session not found: ${fake}`)
    }),
  )
})

describe("MessageV2.filterCompacted", () => {
  it.instance("returns all messages when no compaction", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 5)

        const result = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))
        expect(result).toHaveLength(5)
        // reversed from newest-first to chronological
        expect(result.map((item) => item.info.id)).toEqual(ids)
      }),
    ),
  )

  it.instance("stops at compaction boundary and returns chronological order", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        // Chronological: u1(+compaction part), a1(summary, parentID=u1), u2, a2
        // Stream (newest first): a2, u2, a1(adds u1 to completed), u1(in completed + compaction) -> break
        const u1 = yield* addUser(sessionID, "first question")
        const a1 = yield* addAssistant(sessionID, u1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "summary",
        })
        yield* addCompactionPart(sessionID, u1)

        const u2 = yield* addUser(sessionID, "new question")
        const a2 = yield* addAssistant(sessionID, u2)
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "new response",
        })

        const result = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))
        // Includes compaction boundary: u1, a1, u2, a2
        expect(result[0].info.id).toBe(u1)
        expect(result.length).toBe(4)
      }),
    ),
  )

  it.live("handles empty iterable", () =>
    Effect.sync(() => {
      const result = MessageV2.filterCompacted([])
      expect(result).toEqual([])
    }),
  )

  it.instance("does not break on compaction part without matching summary", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "hello")
        yield* addCompactionPart(sessionID, u1)
        yield* addUser(sessionID, "world")

        const result = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))
        expect(result).toHaveLength(2)
      }),
    ),
  )

  it.instance("skips assistant with error even if marked as summary", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "hello")
        yield* addCompactionPart(sessionID, u1)

        const error = new SessionV1.APIError({
          message: "boom",
          isRetryable: true,
        }).toObject() as SessionV1.Assistant["error"]
        yield* addAssistant(sessionID, u1, { summary: true, finish: "end_turn", error })
        yield* addUser(sessionID, "retry")

        const result = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))
        // Error assistant doesn't add to completed, so compaction boundary never triggers
        expect(result).toHaveLength(3)
      }),
    ),
  )

  it.instance("skips assistant without finish even if marked as summary", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "hello")
        yield* addCompactionPart(sessionID, u1)

        // summary=true but no finish
        yield* addAssistant(sessionID, u1, { summary: true })
        yield* addUser(sessionID, "next")

        const result = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))
        expect(result).toHaveLength(3)
      }),
    ),
  )

  it.instance("retains original tail when compaction stores tail_start_id", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "first")
        const a1 = yield* addAssistant(sessionID, u1, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = yield* addUser(sessionID, "second")
        const a2 = yield* addAssistant(sessionID, u2, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "second reply",
        })

        const c1 = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, c1, u2)
        const s1 = yield* addAssistant(sessionID, c1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: s1,
          type: "text",
          text: "summary",
        })

        const u3 = yield* addUser(sessionID, "third")
        const a3 = yield* addAssistant(sessionID, u3, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a3,
          type: "text",
          text: "third reply",
        })

        const result = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))

        expect(result.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3, a3])
      }),
    ),
  )

  it.instance("fork remaps compaction tail_start_id for filterCompacted", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})

      const u1 = yield* addUser(created.id, "first")
      const a1 = yield* addAssistant(created.id, u1, { finish: "end_turn" })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: a1,
        type: "text",
        text: "first reply",
      })

      const u2 = yield* addUser(created.id, "second")
      const a2 = yield* addAssistant(created.id, u2, { finish: "end_turn" })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: a2,
        type: "text",
        text: "second reply",
      })

      const c1 = yield* addUser(created.id)
      yield* addCompactionPart(created.id, c1, u2)
      const s1 = yield* addAssistant(created.id, c1, { summary: true, finish: "end_turn" })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: s1,
        type: "text",
        text: "summary",
      })
      const marker = (yield* session.messages({ sessionID: created.id }))
        .find((msg) => msg.info.id === c1)?.parts.find((part) => part.type === "compaction")
      if (!marker || marker.type !== "compaction") throw new Error("Expected promoted source compaction marker")
      yield* session.updatePart({ ...marker, pending: false, checkpoint_message_id: s1 })

      const u3 = yield* addUser(created.id, "third")
      const a3 = yield* addAssistant(created.id, u3, { finish: "end_turn" })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: a3,
        type: "text",
        text: "third reply",
      })

      const parentFiltered = MessageV2.filterCompacted(yield* MessageV2.stream(created.id))
      expect(parentFiltered.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3, a3])

      const forked = yield* session.fork({ sessionID: created.id })
      const childFiltered = MessageV2.filterCompacted(yield* MessageV2.stream(forked.id))
      expect(childFiltered).toHaveLength(parentFiltered.length)

      const tailPart = childFiltered.flatMap((m) => m.parts).find((p) => p.type === "compaction")
      expect(tailPart?.type).toBe("compaction")
      if (!tailPart || tailPart.type !== "compaction") throw new Error("Expected forked compaction part")
      expect(tailPart.tail_start_id).toBeDefined()
      expect(childFiltered.some((m) => m.info.id === tailPart.tail_start_id)).toBe(true)
      const forkedSummary = childFiltered.find((m) => m.info.role === "assistant" && m.info.summary)
      expect(tailPart.checkpoint_message_id).toBe(forkedSummary?.info.id)
      expect(tailPart.checkpoint_message_id).not.toBe(s1)
      expect(tailPart.pending).toBe(false)

      // Forking at a marker before its promoted summary exists in the child
      // cannot inherit the parent session's forward checkpoint identity.
      const interruptedFork = yield* session.fork({ sessionID: created.id, messageID: c1, edge: "after" })
      const interrupted = MessageV2.filterCompacted(yield* MessageV2.stream(interruptedFork.id))
      const interruptedMarker = interrupted.flatMap((m) => m.parts).find((p) => p.type === "compaction")
      expect(interruptedMarker?.type === "compaction" ? interruptedMarker.pending : undefined).toBe(true)
      expect(interruptedMarker?.type === "compaction" ? interruptedMarker.checkpoint_message_id : undefined)
        .toBeUndefined()
      expect(interrupted.some((m) => m.parts.some((p) => p.type === "text" && p.text === "first reply")))
        .toBe(true)
      yield* session.remove(interruptedFork.id)

      yield* session.remove(forked.id)
      yield* session.remove(created.id)
    }),
  )

  it.instance("fork excludes finish-only assistant messages until durable completion", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})
      const user = yield* addUser(created.id, "work")
      const assistant = yield* addAssistant(created.id, user, { finish: "end_turn", completed: false })

      const source = yield* session.messages({ sessionID: created.id })
      expect(source.map((message) => message.info.id)).toEqual([user, assistant])

      const forked = yield* session.fork({ sessionID: created.id })
      const child = yield* session.messages({ sessionID: forked.id })
      expect(child).toHaveLength(1)
      expect(child[0]?.info.role).toBe("user")

      yield* session.remove(forked.id)
      yield* session.remove(created.id)
    }),
  )

  it.instance("fork remaps host causal provenance and never leaves cross-session lineage", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})
      const root = yield* addUser(created.id, "original request")
      const rootMessage = yield* MessageV2.get({ sessionID: created.id, messageID: root })
      if (rootMessage.info.role !== "user") throw new Error("Expected worker root")
      yield* session.updateMessage({
        ...rootMessage.info,
        provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
      })
      yield* addAssistant(created.id, root, { finish: "end_turn" })

      const continuation = yield* session.updateMessage({
        ...rootMessage.info,
        id: MessageID.ascending(),
        provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.GoalContinuation, {
          sourceMessageID: root,
          ref: "reservation-fork-lineage",
        }),
        time: { created: rootMessage.info.time.created + 2 },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: continuation.id,
        type: "text",
        text: "continue",
        synthetic: true,
      })
      yield* addAssistant(created.id, continuation.id, { finish: "end_turn" })

      // Imported/historical STATE-shaped history is non-authoritative but must
      // remain durable history in a fork. Its semantic kind stays structurally
      // transparent; only the live replaceable projection below is aggregate-local.
      const historicalState = yield* session.updateMessage({
        ...rootMessage.info,
        id: MessageID.ascending(),
        provenance: {
          ...SessionTurnProvenance.host(SessionTurnProvenance.Source.GoalProgress, {
            ref: `goal-state:v1:progress:historical:${"a".repeat(64)}`,
          }),
          lifetime: "historical",
        },
        time: { created: rootMessage.info.time.created + 3 },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: historicalState.id,
        type: "text",
        text: "historical imported Goal state",
        synthetic: true,
      })

      // Source-session STATE is physically newest but is neither a fork turn
      // boundary nor historical content to clone into the new aggregate.
      const state = yield* session.updateMessage({
        ...rootMessage.info,
        id: MessageID.ascending(),
        provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.GoalProgress, {
          ref: `goal-state:v1:progress:gol_fork:${"b".repeat(64)}`,
        }),
        time: { created: rootMessage.info.time.created + 4 },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: state.id,
        type: "text",
        text: "source-only Goal state",
        synthetic: true,
      })

      const forked = yield* session.fork({ sessionID: created.id })
      const child = yield* session.messages({ sessionID: forked.id })
      const childRoot = child.find(SessionTurnProvenance.isWorkerPromptTurn)
      const childContinuation = child.find(
        (message) =>
          message.info.role === "user" &&
          message.info.provenance?.owner === "host" &&
          message.info.provenance.source === SessionTurnProvenance.Source.GoalContinuation,
      )
      expect(childRoot).toBeDefined()
      expect(childContinuation).toBeDefined()
      expect(SessionTurnProvenance.causalRootMessageID(childContinuation)).toBe(childRoot!.info.id)
      expect(SessionTurnProvenance.causalRootMessageID(childContinuation)).not.toBe(root)
      const childContinuationAssistant = child.find(
        (message) => message.info.role === "assistant" && message.info.parentID === childContinuation!.info.id,
      )
      expect(childContinuationAssistant).toBeDefined()
      expect(child.some(SessionTurnProvenance.isStateProjectionTurn)).toBe(false)
      const childHistoricalState = child.find(
        (message) =>
          SessionTurnProvenance.hasStateSemanticsTurn(message) &&
          SessionTurnProvenance.resolve(message)?.lifetime === "historical",
      )
      expect(childHistoricalState).toBeDefined()
      expect(SessionTurnProvenance.isStateProjectionTurn(childHistoricalState!)).toBe(false)

      yield* session.remove(forked.id)
      yield* session.remove(created.id)
    }),
  )

  it.instance("retains an assistant tail when compaction starts inside a turn", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "first")
        const a1 = yield* addAssistant(sessionID, u1, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = yield* addUser(sessionID, "second")
        const a2 = yield* addAssistant(sessionID, u2, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "second reply",
        })
        const a3 = yield* addAssistant(sessionID, u2, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a3,
          type: "text",
          text: "tail reply",
        })

        const c1 = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, c1, a3)
        const s1 = yield* addAssistant(sessionID, c1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: s1,
          type: "text",
          text: "summary",
        })

        const u3 = yield* addUser(sessionID, "third")
        const a4 = yield* addAssistant(sessionID, u3, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a4,
          type: "text",
          text: "third reply",
        })

        const result = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))

        expect(result.map((item) => item.info.id)).toEqual([c1, s1, a3, u3, a4])
      }),
    ),
  )

  it.instance("prefers latest compaction boundary when repeated compactions exist", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "first")
        const a1 = yield* addAssistant(sessionID, u1, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = yield* addUser(sessionID, "second")
        const a2 = yield* addAssistant(sessionID, u2, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "second reply",
        })

        const c1 = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, c1, u2)
        const s1 = yield* addAssistant(sessionID, c1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: s1,
          type: "text",
          text: "summary one",
        })

        const u3 = yield* addUser(sessionID, "third")
        const a3 = yield* addAssistant(sessionID, u3, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a3,
          type: "text",
          text: "third reply",
        })

        const c2 = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, c2, u3)
        const s2 = yield* addAssistant(sessionID, c2, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: s2,
          type: "text",
          text: "summary two",
        })

        const u4 = yield* addUser(sessionID, "fourth")
        const a4 = yield* addAssistant(sessionID, u4, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a4,
          type: "text",
          text: "fourth reply",
        })

        const result = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))

        expect(result.map((item) => item.info.id)).toEqual([c2, s2, u3, a3, u4, a4])
      }),
    ),
  )

  test("works with array input", () => {
    // filterCompacted accepts any Iterable, not just generators
    const id = MessageID.ascending()
    const items: SessionV1.WithParts[] = [
      {
        info: {
          id,
          sessionID: "s1",
          role: "user",
          time: { created: 1 },
          agent: "test",
          model: { providerID: "test", modelID: "test" },
        } as unknown as SessionV1.Info,
        parts: [{ type: "text", text: "hello" }] as unknown as SessionV1.Part[],
      },
    ]
    const result = MessageV2.filterCompacted(items)
    expect(result).toHaveLength(1)
    expect(result[0].info.id).toBe(id)
  })
})

describe("MessageV2.cursor", () => {
  test("encode/decode roundtrip", () => {
    const input = { id: MessageID.ascending(), time: 1234567890 }
    const encoded = MessageV2.cursor.encode(input)
    const decoded = MessageV2.cursor.decode(encoded)
    expect(decoded.id).toBe(input.id)
    expect(decoded.time).toBe(input.time)
  })

  test("encode/decode with fractional time", () => {
    const input = { id: MessageID.ascending(), time: 1234567890.5 }
    const encoded = MessageV2.cursor.encode(input)
    const decoded = MessageV2.cursor.decode(encoded)
    expect(decoded.time).toBe(1234567890.5)
  })

  test("encoded cursor is base64url", () => {
    const encoded = MessageV2.cursor.encode({ id: MessageID.ascending(), time: 0 })
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
  })
})

describe("MessageV2 consistency", () => {
  it.instance("page hydration matches get for each message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        yield* fill(sessionID, 3)

        const paged = yield* MessageV2.page({ sessionID, limit: 10 })
        for (const item of paged.items) {
          const got = yield* MessageV2.get({ sessionID, messageID: item.info.id as MessageID })
          expect(got.info).toEqual(item.info)
          expect(got.parts).toEqual(item.parts)
        }
      }),
    ),
  )

  it.instance("parts from get match standalone parts call", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const [id] = yield* fill(sessionID, 1)

        const got = yield* MessageV2.get({ sessionID, messageID: id })
        const standalone = yield* MessageV2.parts(id)
        expect(got.parts).toEqual(standalone)
      }),
    ),
  )

  it.instance("stream collects same messages as exhaustive page iteration", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        yield* fill(sessionID, 7)

        const streamed = yield* MessageV2.stream(sessionID)

        const paged = [] as SessionV1.WithParts[]
        let cursor: string | undefined
        while (true) {
          const result = yield* MessageV2.page({ sessionID, limit: 3, before: cursor })
          for (let i = result.items.length - 1; i >= 0; i--) {
            paged.push(result.items[i])
          }
          if (!result.more || !result.cursor) break
          cursor = result.cursor
        }

        expect(streamed.map((m) => m.info.id)).toEqual(paged.map((m) => m.info.id))
      }),
    ),
  )

  it.instance("filterCompacted of full stream returns same as Array.from when no compaction", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        yield* fill(sessionID, 4)

        const stream = yield* MessageV2.stream(sessionID)
        const filtered = MessageV2.filterCompacted(stream)
        const all = stream.toReversed()

        expect(filtered.map((m) => m.info.id)).toEqual(all.map((m) => m.info.id))
      }),
    ),
  )
})
