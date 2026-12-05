import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Database } from "@opencode-ai/core/database/database"
import { Effect, Exit, Option } from "effect"
import { sql } from "drizzle-orm"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { NotFoundError } from "@/storage/storage"
import { childTailText, hasChildTailText } from "../../src/session/subagent-delegation"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([SessionNs.node, MessageV2.node, SessionProjector.node])))

/**
 * The original childTail selection, kept only as the test oracle: walk the
 * complete chronological history backward and return the last non-empty Text
 * part of the newest message that has one.
 */
function legacyChildTail(history: SessionV1.WithParts[]): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const text = legacyLastTextPart(history[i]!.parts)
    if (text) return legacyTruncatePartial(text)
  }
  return undefined
}

function legacyLastTextPart(parts: SessionV1.WithParts["parts"]) {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]
    if (part?.type === "text" && part.text.trim() !== "") return part.text
  }
  return undefined
}

function legacyTruncatePartial(text: string) {
  const clean = text.trim()
  if (clean.length <= 600) return clean
  return `${clean.slice(0, 600)}… [truncated]`
}

const withSession = <A, E, R>(fn: (input: { session: SessionNs.Interface; sessionID: SessionID }) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})
      return { session, sessionID: created.id }
    }),
    fn,
    (input) => input.session.remove(input.sessionID).pipe(Effect.ignore),
  )

type FixturePart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool" }
  | { type: "compaction" }

function partRows(sessionID: SessionID, messageID: MessageID, created: number, parts: FixturePart[]) {
  return parts.map((part, index) => ({
    id: PartID.make(`prt_child_tail_${messageID}_${String(index).padStart(4, "0")}`),
    message_id: messageID,
    session_id: sessionID,
    time_created: created,
    time_updated: created,
    data:
      part.type === "text" || part.type === "reasoning"
        ? { type: part.type, text: part.text }
        : part.type === "tool"
          ? {
              type: "tool" as const,
              tool: "bash",
              callID: `call_child_tail_${messageID}`,
              state: {
                status: "completed" as const,
                input: {},
                output: "",
                time: { start: created, end: created },
              },
            }
          : { type: "compaction" as const, auto: true },
  }))
}

/**
 * Persist a synthetic V1 child message exactly as the canonical read layer
 * expects it. Raw rows are used so ordering is controlled by time_created and
 * so the malformed-legacy cases below can persist non-canonical Part bytes.
 */
const insertChildMessage = (
  sessionID: SessionID,
  input: { id?: MessageID; created: number; parts: FixturePart[]; parentID?: MessageID },
) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const id = input.id ?? MessageID.make(`msg_child_tail_${input.created}`)
    yield* database.db
      .run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES (${id},${sessionID},${input.created},${input.created},
          ${JSON.stringify({
            role: input.parentID ? "assistant" : "user",
            ...(input.parentID ? { parentID: input.parentID } : {}),
            time: { created: input.created },
          })})`)
      .pipe(Effect.orDie)
    for (const row of partRows(sessionID, id, input.created, input.parts)) {
      yield* database.db
        .run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
          VALUES (${row.id},${row.message_id},${row.session_id},${row.time_created},${row.time_updated},${JSON.stringify(row.data)})`)
        .pipe(Effect.orDie)
    }
    return id
  })

/** Assert the bounded production selector equals the exact full-history oracle. */
const expectExact = (session: SessionNs.Interface, sessionID: SessionID, expected: string | undefined) =>
  Effect.gen(function* () {
    const history = yield* session.messages({ sessionID })
    expect(legacyChildTail(history)).toBe(expected)
    expect(yield* childTailText(session, sessionID)).toBe(expected)
  })

const withParts = (parts: unknown[]) => ({ parts }) as SessionV1.WithParts

describe("subagent child tail", () => {
  it.effect("keeps the exact text predicate and performs one newest-first owner lookup", () => {
    const message = {
      info: { id: MessageID.make("msg_child_tail_unit") },
      parts: [
        { type: "text", text: "first" },
        { type: "tool" },
        { type: "text", text: "  final answer  " },
        { type: "text", text: "   " },
      ],
    } as unknown as SessionV1.WithParts
    const calls: Array<{ sessionID: SessionID; predicate: (item: SessionV1.WithParts) => boolean }> = []
    const fake = {
      findMessage: (sessionID: SessionID, predicate: (item: SessionV1.WithParts) => boolean) => {
        calls.push({ sessionID, predicate })
        return Effect.succeed(Option.some(message))
      },
    }

    expect(hasChildTailText(withParts([{ type: "text", text: "kept" }, { type: "text", text: "  " }]))).toBe(true)
    expect(hasChildTailText(withParts([{ type: "text", text: " \n\t " }]))).toBe(false)
    expect(hasChildTailText(withParts([{ type: "reasoning", text: "why" }]))).toBe(false)
    expect(hasChildTailText(withParts([{ type: "tool" }]))).toBe(false)
    expect(hasChildTailText(withParts([]))).toBe(false)

    return Effect.gen(function* () {
      const tail = yield* childTailText(fake, SessionID.make("ses_child_tail_unit"))
      expect(tail).toBe("final answer")
      expect(Object.keys(fake)).toEqual(["findMessage"])
      expect(calls).toHaveLength(1)
      expect(calls[0]!.sessionID).toBe(SessionID.make("ses_child_tail_unit"))
      expect(calls[0]!.predicate(message)).toBe(true)
    })
  })

  it.effect("maps a typed history failure to the previous no-tail fallback", () =>
    Effect.gen(function* () {
      const failing = {
        findMessage: () => Effect.fail(new NotFoundError({ message: "Session not found: missing" })),
      }
      expect(yield* childTailText(failing, SessionID.make("ses_child_tail_missing"))).toBeUndefined()
    }))

  it.instance("matches the full-history scan for non-text, multi-part, orphan, removal, revert, compaction and truncation", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        yield* insertChildMessage(sessionID, { created: 100, parts: [{ type: "text", text: "earlier tail" }] })
        yield* expectExact(session, sessionID, "earlier tail")

        // The newest message is not text; selection must keep walking older.
        yield* insertChildMessage(sessionID, { created: 200, parts: [{ type: "reasoning", text: "thinking" }] })
        yield* expectExact(session, sessionID, "earlier tail")

        // Multi-part: the last *non-empty* Text part wins; trailing whitespace
        // is skipped exactly like the original lastTextPart scan.
        yield* insertChildMessage(sessionID, {
          created: 300,
          parts: [
            { type: "text", text: "multi first" },
            { type: "text", text: "multi second" },
            { type: "text", text: "   " },
          ],
        })
        yield* expectExact(session, sessionID, "multi second")

        // Orphan: an assistant whose parent no longer exists still owns text.
        yield* insertChildMessage(sessionID, {
          created: 400,
          parentID: MessageID.make("msg_child_tail_missing_parent"),
          parts: [{ type: "text", text: "orphan tail" }],
        })
        yield* expectExact(session, sessionID, "orphan tail")

        // Removal deletes the newest text message; the older orphan tail wins.
        const removable = yield* insertChildMessage(sessionID, { created: 500, parts: [{ type: "text", text: "removable tail" }] })
        yield* expectExact(session, sessionID, "removable tail")
        yield* session.removeMessage({ sessionID, messageID: removable })
        yield* expectExact(session, sessionID, "orphan tail")

        // Compaction/host-authored text is eligible exactly as before: the
        // reader never filtered by provenance or synthetic status.
        const compactionMessage = yield* insertChildMessage(sessionID, {
          created: 600,
          parts: [{ type: "compaction" }, { type: "text", text: "compaction tail" }],
        })
        yield* expectExact(session, sessionID, "compaction tail")

        // Revert state does not hide persisted messages from either reader.
        yield* session.setRevert({ sessionID, revert: { messageID: compactionMessage }, summary: undefined })
        yield* expectExact(session, sessionID, "compaction tail")

        // Truncation stays byte-identical: trim, then 600 chars + marker.
        const long = "  " + "x".repeat(800) + "  "
        yield* insertChildMessage(sessionID, { created: 700, parts: [{ type: "text", text: long }] })
        yield* expectExact(session, sessionID, `${"x".repeat(600)}… [truncated]`)
        expect(yield* childTailText(session, sessionID)).toHaveLength(613)
      }),
    ),
  )

  it.instance("returns undefined when no message has non-empty text anywhere", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        yield* insertChildMessage(sessionID, { created: 100, parts: [{ type: "text", text: "   " }] })
        yield* insertChildMessage(sessionID, { created: 200, parts: [{ type: "reasoning", text: "thinking" }] })
        yield* insertChildMessage(sessionID, { created: 300, parts: [{ type: "tool" }] })
        yield* insertChildMessage(sessionID, { created: 400, parts: [] })
        yield* expectExact(session, sessionID, undefined)
      }),
    ),
  )

  it.instance("returns undefined for an empty child Session", () =>
    withSession(({ session, sessionID }) => expectExact(session, sessionID, undefined)),
  )

  it.instance("returns undefined for a missing child Session", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      expect(yield* childTailText(session, SessionID.make("ses_child_tail_does_not_exist"))).toBeUndefined()
    }),
  )

  it.instance("continues newest-first across more than one canonical history page", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        // 50-item owner pages: the only text sits in the second page, so the
        // scan must continue past the newest 50 messages in exact order.
        yield* insertChildMessage(sessionID, { created: 1_000, parts: [{ type: "text", text: "oldest page tail" }] })
        for (let index = 1; index <= 60; index++) {
          yield* insertChildMessage(sessionID, { created: 1_000 + index, parts: [{ type: "reasoning", text: "step" }] })
        }
        const history = yield* session.messages({ sessionID })
        expect(history).toHaveLength(61)
        yield* expectExact(session, sessionID, "oldest page tail")
      }),
    ),
  )

  it.instance("does not hydrate unreachable malformed legacy parts, but still fails when a scanned page is malformed", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        // A malformed Part on the oldest message is outside the first owner
        // page. A head match must be returned without touching it, while the
        // legacy whole-history read necessarily fails on the same fixture.
        yield* insertChildMessage(sessionID, {
          created: 1_000,
          id: MessageID.make("msg_child_tail_malformed_unreachable"),
          parts: [{ type: "reasoning", text: "corrupt below" }],
        })
        yield* database.db
          .run(sql`UPDATE part SET data='invalid-json'
            WHERE message_id='msg_child_tail_malformed_unreachable'`)
          .pipe(Effect.orDie)
        for (let index = 1; index <= 60; index++) {
          yield* insertChildMessage(sessionID, { created: 1_000 + index, parts: [{ type: "reasoning", text: "step" }] })
        }
        yield* insertChildMessage(sessionID, { created: 1_100, parts: [{ type: "text", text: "head tail" }] })

        expect(yield* childTailText(session, sessionID)).toBe("head tail")
        const legacy = yield* Effect.exit(session.messages({ sessionID }))
        expect(Exit.isFailure(legacy)).toBe(true)

        // A malformed row inside the page the bounded reader must inspect is
        // still a hard canonical-reader failure; it is never silently skipped.
        const scanned = yield* session.create({})
        yield* insertChildMessage(scanned.id, {
          created: 2_000,
          id: MessageID.make("msg_child_tail_malformed_scanned"),
          parts: [{ type: "reasoning", text: "corrupt here" }],
        })
        yield* database.db
          .run(sql`UPDATE part SET data='invalid-json'
            WHERE message_id='msg_child_tail_malformed_scanned'`)
          .pipe(Effect.orDie)
        for (let index = 1; index <= 40; index++) {
          yield* insertChildMessage(scanned.id, { created: 2_000 + index, parts: [{ type: "reasoning", text: "step" }] })
        }
        yield* insertChildMessage(scanned.id, { created: 2_100, parts: [{ type: "text", text: "scanned head" }] })

        expect(Exit.isFailure(yield* Effect.exit(childTailText(session, scanned.id)))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(session.messages({ sessionID: scanned.id })))).toBe(true)
        yield* session.remove(scanned.id).pipe(Effect.ignore)
      }),
    ),
  )
})
