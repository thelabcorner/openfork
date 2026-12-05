import { expect, test } from "bun:test"
import { Effect } from "effect"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import { EventSequenceTable } from "@opencode-ai/core/event/sql"
import { MessageTable } from "@opencode-ai/core/session/sql"
import { MessageV2 } from "../../src/session/message-v2"
import { v1DrainResidencyStats } from "../../src/session/v1-drain-residency"
import { MessageID, PartID, SessionID } from "../../src/session/schema"

/**
 * Deterministic six-drain regression fixture for the memory-residency track.
 * This exercises REAL V1 hydration/compaction projection, but uses synthetic
 * table readers and event listeners: no user DB, provider or sidecar is opened.
 *
 * It is deliberately not a heap benchmark or OOM reproduction. Do not mistake
 * a closed event listener for proof that all V8 objects have been collected.
 */
test("six independent long V1 history drains preserve exact parts and close listeners", async () => {
  const SESSIONS = 6
  const MESSAGES_PER_SESSION = 1_500
  const TEXT_SIZE = 1_024
  const transcriptSeed = "openfork-v1-drain-residency-v1"
  const total = { messageReads: 0, partReads: 0, listeners: 0, closed: 0 }

  const build = (index: number) => {
    const sessionID = SessionID.make(`ses_residency_fixture_${index}`)
    const messages = Array.from({ length: MESSAGES_PER_SESSION }, (_, n) => {
      const messageID = MessageID.make(`msg_residency_${index}_${n}`)
      return {
        id: messageID,
        session_id: sessionID,
        time_created: n + 1,
        data: {
          role: "user",
          time: { created: n + 1 },
          agent: "user",
          model: { providerID: "synthetic", modelID: "test" },
          tools: {},
          mode: "",
        },
      }
    })
    const parts = messages.map((message, n) => ({
      id: PartID.make(`prt_residency_${index}_${n}`),
      session_id: sessionID,
      message_id: message.id,
      time_created: n + 1,
      data: {
        type: "text",
        text: `${transcriptSeed}:${index}:${n}:${"x".repeat(TEXT_SIZE)}`,
      },
    }))
    const dialect = new SQLiteSyncDialect()
    const tx: any = {
      all: (statement: any) => {
        total.partReads++
        const rendered = dialect.sqlToQuery(statement)
        const args = rendered.params.map(String)
        const ids = new Set(args.slice(1, -1))
        const pageLimit = Number(args.at(-1))
        const selected = parts.filter((part) => ids.has(part.message_id))
          .sort((a, b) => a.message_id.localeCompare(b.message_id) || a.id.localeCompare(b.id))
          .slice(0, pageLimit)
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
          all: () => {
            if (table === MessageTable) {
              total.messageReads++
              return Effect.succeed(messages)
            }
            throw new Error("Unexpected fixture table")
          },
          get: () => Effect.succeed(table === EventSequenceTable ? { seq: 0 } : undefined),
        }
        return query
      },
    }
    tx.transaction = (fn: (database: unknown) => Effect.Effect<unknown>) => fn(tx)

    let subscribed = false
    const events = {
      listenAggregate: (owner: string) =>
        Effect.sync(() => {
          expect(owner).toBe(sessionID)
          subscribed = true
          total.listeners++
          return Effect.sync(() => {
            if (!subscribed) return
            subscribed = false
            total.closed++
          })
        }),
    } as any
    return { sessionID, tx, events, isSubscribed: () => subscribed }
  }

  const owners = Array.from({ length: SESSIONS }, (_, n) => build(n))
  const initialActive = v1DrainResidencyStats().activeDrains
  const drains = await Promise.all(
    owners.map(({ sessionID, tx, events }) =>
      Effect.runPromise(MessageV2.makeDrainHistory({ sessionID, db: tx, events })),
    ),
  )
  try {
    expect(total.listeners).toBe(SESSIONS)
    expect(v1DrainResidencyStats().activeDrains).toBe(initialActive + SESSIONS)
    const histories = await Promise.all(drains.map((drain) => Effect.runPromise(drain.history())))
    expect(v1DrainResidencyStats()).toMatchObject({
      activeDrains: initialActive + SESSIONS,
      hydratedSnapshotMessages: SESSIONS * MESSAGES_PER_SESSION,
      hydratedSnapshotParts: SESSIONS * MESSAGES_PER_SESSION,
    })
    expect(histories).toHaveLength(SESSIONS)
    expect(histories.reduce((sum, history) => sum + history.length, 0)).toBe(SESSIONS * MESSAGES_PER_SESSION)
    for (let i = 0; i < SESSIONS; i++) {
      const history = histories[i]!
      const first = history[0]!
      const last = history.at(-1)!
      expect(first.info.id).toBe(MessageID.make(`msg_residency_${i}_${MESSAGES_PER_SESSION - 1}`))
      expect(last.info.id).toBe(MessageID.make(`msg_residency_${i}_0`))
      expect(first.parts).toHaveLength(1)
      expect(last.parts).toHaveLength(1)
      if (first.parts[0]?.type !== "text" || last.parts[0]?.type !== "text") {
        throw new Error("Synthetic text part was not preserved")
      }
      expect(first.parts[0].text).toContain(`${transcriptSeed}:${i}:${MESSAGES_PER_SESSION - 1}:`)
      expect(last.parts[0].text).toContain(`${transcriptSeed}:${i}:0:`)
      expect(first.parts[0].text).toHaveLength(
        transcriptSeed.length + `:${i}:${MESSAGES_PER_SESSION - 1}:`.length + TEXT_SIZE,
      )
      expect(await Effect.runPromise(drains[i]!.history())).toBe(history)
    }
    expect(total.messageReads).toBe(SESSIONS)
    expect(total.partReads).toBe(SESSIONS * Math.ceil(MESSAGES_PER_SESSION / 128))
  } finally {
    await Promise.all(drains.map((drain) => Effect.runPromise(drain.close)))
  }
  expect(total.closed).toBe(SESSIONS)
  expect(owners.every((owner) => !owner.isSubscribed())).toBe(true)
  expect(v1DrainResidencyStats().activeDrains).toBe(initialActive)
})
