/**
 * M0/M6 E4: isolated, deterministic V1 drain-lifetime memory observation.
 *
 * Usage (from packages/opencode): bun run test/session/bench-v1-drain-memory.ts 6 1500 4096 3
 * Does NOT access a real DB, server, provider, renderer or production sessions.
 * GC normalization is benchmark-only. A closed listener is not itself proof of
 * object collection; compare after-wave plateaus with GC and verify via NodeService.
 */
import { Effect } from "effect"
import { EventSequenceTable } from "@opencode-ai/core/event/sql"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"

const [sessions, messagesPerSession, textSize, waves] = [
  Number(process.argv[2] ?? 6),
  Number(process.argv[3] ?? 1_500),
  Number(process.argv[4] ?? 4_096),
  Number(process.argv[5] ?? 3),
]
if (
  !Number.isSafeInteger(sessions) || sessions < 1 || sessions > 12 ||
  !Number.isSafeInteger(messagesPerSession) || messagesPerSession < 1 || messagesPerSession > 10_000 ||
  !Number.isSafeInteger(textSize) || textSize < 1 || textSize > 16_384 ||
  !Number.isSafeInteger(waves) || waves < 1 || waves > 10
) throw new RangeError("Invalid bounded synthetic V1 drain benchmark dimensions")

const gc = () => {
  // Do not force GC in a production runtime; this is an isolated test process.
  Bun.gc(true)
}
const measure = () => {
  const m = process.memoryUsage()
  return {
    heapUsedBytes: m.heapUsed,
    heapTotalBytes: m.heapTotal,
    rssBytes: m.rss,
    externalBytes: m.external,
    arrayBufferBytes: m.arrayBuffers,
  }
}

async function runWave(wave: number) {
  const counters = { subscribed: 0, closed: 0, messageReads: 0, partReads: 0 }
  const owners = Array.from({ length: sessions }, (_, index) => {
    const sessionID = SessionID.make(`ses_memory_wave_${wave}_${index}`)
    const messages = Array.from({ length: messagesPerSession }, (_, n) => ({
      id: MessageID.make(`msg_memory_${wave}_${index}_${n}`),
      session_id: sessionID,
      time_created: n + 1,
      data: {
        role: "user",
        time: { created: n + 1 },
        agent: "user",
        model: { providerID: "synthetic", modelID: "fixture" },
        tools: {},
        mode: "",
      },
    }))
    const parts = messages.map((message, n) => ({
      id: PartID.make(`prt_memory_${wave}_${index}_${n}`),
      session_id: sessionID,
      message_id: message.id,
      time_created: n + 1,
      data: {
        type: "text",
        text: `synthetic:${wave}:${index}:${n}:${"x".repeat(textSize)}`,
      },
    }))
    const tx: any = {
      select: () => {
        let table: unknown
        const query: any = {
          from: (t: unknown) => { table = t; return query },
          where: () => query,
          orderBy: () => query,
          all: () => {
            if (table === MessageTable) { counters.messageReads++; return Effect.succeed(messages) }
            if (table === PartTable) { counters.partReads++; return Effect.succeed(parts) }
            throw new Error("Unexpected benchmark reader")
          },
          get: () => Effect.succeed(table === EventSequenceTable ? { seq: 0 } : undefined),
        }
        return query
      },
    }
    tx.transaction = (f: (db: unknown) => Effect.Effect<unknown>) => f(tx)
    const events = {
      listenAggregate: (owner: string) => Effect.sync(() => {
        if (owner !== sessionID) throw new Error("Wrong session listener owner")
        counters.subscribed++
        let closed = false
        return Effect.sync(() => {
          if (!closed) { closed = true; counters.closed++ }
        })
      }),
    } as any
    return { sessionID, tx, events }
  })
  const drains = await Promise.all(
    owners.map((owner) => Effect.runPromise(MessageV2.makeDrainHistory({
      sessionID: owner.sessionID,
      db: owner.tx,
      events: owner.events,
    }))),
  )
  let projectedMessages = 0
  try {
    const histories = await Promise.all(drains.map((drain) => Effect.runPromise(drain.history())))
    projectedMessages = histories.reduce((sum, history) => sum + history.length, 0)
    if (projectedMessages !== sessions * messagesPerSession) {
      throw new Error(`History mismatch: ${projectedMessages}`)
    }
    gc()
    const active = measure()
    return { active, projectedMessages, counters }
  } finally {
    await Promise.all(drains.map((drain) => Effect.runPromise(drain.close)))
    if (counters.closed !== sessions) throw new Error("Leaked V1 event listener")
  }
}

gc()
const baseline = measure()
const observations = []
for (let wave = 0; wave < waves; wave++) {
  const { active, projectedMessages, counters } = await runWave(wave)
  gc()
  const afterClose = measure()
  observations.push({ wave: wave + 1, active, afterClose, projectedMessages, counters })
}
console.log(JSON.stringify({
  benchmark: "v1-drain-lifetime-synthetic",
  runtime: { bun: Bun.version, node: process.versions.node, v8: process.versions.v8 },
  dimensions: { sessions, messagesPerSession, textSize, waves },
  baseline,
  observations,
}))
