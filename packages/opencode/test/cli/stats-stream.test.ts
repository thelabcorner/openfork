import { afterAll, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import type { SessionID } from "@/session/schema"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { aggregateSessionStats, readSessionFacts } from "@/cli/cmd/stats"
import { testEffect } from "../lib/effect"

const isolatedDirectory = await mkdtemp(join(tmpdir(), "openfork-stats-stream-"))
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node]), [
    [Database.node, Database.layerFromPath(join(isolatedDirectory, "stats.sqlite"))],
  ]),
)
const benchIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node]), [
    [Database.node, Database.layerFromPath(join(isolatedDirectory, "stats-bench.sqlite"), { scanReaders: 4 })],
  ]),
)
const memoryBench = process.env.OPENFORK_STATS_MEMORY_BENCH === "1"
afterAll(async () => {
  await rm(isolatedDirectory, { recursive: true, force: true }).catch(() => {})
})

const DAY = 24 * 60 * 60 * 1000
const BASE = Date.now() - 40 * DAY

type MessageSeed = {
  role: "user" | "assistant"
  providerID?: string
  modelID?: string
  cost?: number
  tokens?: SessionV1.Assistant["tokens"]
  tools?: readonly string[]
}

const seed = Effect.fnUntraced(function* (db: Database.Interface["db"]) {
  yield* db
    .run(
      sql`INSERT INTO project (id, time_created, time_updated, worktree, sandboxes)
          VALUES (${"prj_a"}, ${1}, ${1}, ${"C:/tmp/a"}, ${JSON.stringify(["C:/tmp/a"])}),
                 (${"prj_b"}, ${1}, ${1}, ${"C:/tmp/b"}, ${JSON.stringify(["C:/tmp/b"])})`,
    )
    .pipe(Effect.orDie)

  const session = (id: string, project: string, created: number, updated: number) =>
    db
      .run(
        sql`INSERT INTO session (
              id, project_id, slug, directory, title, version, time_created, time_updated,
              cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
            ) VALUES (
              ${id}, ${project}, ${id}, ${"C:/tmp/stats"}, ${id}, ${"test"}, ${created}, ${updated},
              ${1.5}, ${10}, ${20}, ${5}, ${3}, ${2}
            )`,
      )
      .pipe(Effect.orDie)

  const messages = (sessionID: string, rows: readonly MessageSeed[], start: number, step = 1000) =>
    Effect.gen(function* () {
      for (const [index, row] of rows.entries()) {
        const created = start + index * step
        const id = `msg_${sessionID}_${String(index).padStart(6, "0")}`
        const data =
          row.role === "assistant"
            ? {
                id,
                sessionID,
                role: "assistant",
                providerID: row.providerID,
                modelID: row.modelID,
                cost: row.cost ?? 0,
                time: { created },
                tokens: row.tokens,
              }
            : { id, sessionID, role: "user", time: { created }, model: { providerID: "test", modelID: "test" } }
        yield* db
          .run(
            sql`INSERT INTO message (id, session_id, time_created, time_updated, data)
                VALUES (${id}, ${sessionID}, ${created}, ${created}, ${JSON.stringify(data)})`,
          )
          .pipe(Effect.orDie)
        for (const [partIndex, tool] of (row.tools ?? []).entries()) {
          const partID = `prt_${sessionID}_${String(index).padStart(6, "0")}_${partIndex}`
          const part = {
            id: partID,
            sessionID,
            messageID: id,
            type: "tool",
            callID: `call_${partID}`,
            tool,
            state: { status: "completed", input: {}, output: "x", title: tool, metadata: {}, time: { start: created, end: created } },
          }
          yield* db
            .run(
              sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
                  VALUES (${partID}, ${id}, ${sessionID}, ${created}, ${created}, ${JSON.stringify(part)})`,
            )
            .pipe(Effect.orDie)
        }
      }
    })

  // Older than a 5-day window; exercises --days filtering.
  yield* session("ses_old", "prj_a", BASE, BASE + 1000)
  yield* messages(
    "ses_old",
    [
      { role: "user" },
      {
        role: "assistant",
        providerID: "alpha",
        modelID: "m1",
        cost: 0.1,
        tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
        tools: ["read"],
      },
    ],
    BASE,
  )

  // Fresh project A session with 120 messages: crosses multiple 50-row pages.
  // Costs use values whose addition is order-sensitive; models/tools tie.
  yield* session("ses_fresh_a", "prj_a", BASE + 36 * DAY, BASE + 36 * DAY + 120_000)
  const freshA = [] as MessageSeed[]
  for (let index = 0; index < 120; index++) {
    if (index % 10 === 0) {
      freshA.push({ role: "user", tools: index === 100 ? ["bash"] : undefined })
      continue
    }
    freshA.push({
      role: "assistant",
      providerID: index % 2 === 0 ? "alpha" : "beta",
      modelID: index % 3 === 0 ? "m1" : "m2",
      cost: index % 2 === 0 ? 0.1 : 0.2,
      tokens: { input: index, output: 2, reasoning: 1, cache: { read: index % 4, write: index % 5 } },
      tools: index % 4 === 0 ? ["read", "grep"] : index % 3 === 0 ? ["bash"] : ["read"],
    })
  }
  // One legacy assistant row without tokens must be counted but add no token fields.
  freshA[90] = { role: "assistant", providerID: "beta", modelID: "m2", cost: 0.3, tools: ["grep"] }
  yield* messages("ses_fresh_a", freshA, BASE + 36 * DAY)

  // Fresh project B session: empty and user-only boundaries.
  yield* session("ses_empty", "prj_b", BASE + 37 * DAY, BASE + 37 * DAY + 1)
  yield* session("ses_user_only", "prj_b", BASE + 38 * DAY, BASE + 38 * DAY + 1000)
  yield* messages(
    "ses_user_only",
    [
      { role: "user", tools: ["bash", "bash"] },
      { role: "user" },
    ],
    BASE + 38 * DAY,
  )
})

const readAllMessages = Effect.fnUntraced(function* (sessionID: SessionID) {
  const result: SessionV1.WithParts[] = []
  let before: string | undefined
  while (true) {
    const page = yield* MessageV2.historyPage({ sessionID, limit: 50, before })
    if (page.items.length === 0) break
    for (let index = page.items.length - 1; index >= 0; index--) result.push(page.items[index]!)
    if (!page.more || !page.cursor) break
    before = page.cursor
  }
  return result.reverse()
})

/**
 * Reference: the pre-change aggregation. `readAllMessages` is byte-for-byte the
 * paging/accumulation body of `Session.Service.messages`; the loops below are
 * the previous stats implementation.
 */
const referenceAggregate = Effect.fnUntraced(function* (
  days?: number,
  projectFilter?: string,
  currentProject?: { readonly id: string },
) {
  const { db } = yield* Database.Service
  const sessions = (yield* db.select().from(SessionTable).all().pipe(Effect.orDie)).map((row) => Session.fromRow(row))
  const MS_IN_DAY = DAY
  const cutoffTime = (() => {
    if (days === undefined) return 0
    if (days === 0) {
      const now = new Date()
      now.setHours(0, 0, 0, 0)
      return now.getTime()
    }
    return Date.now() - days * MS_IN_DAY
  })()
  const windowDays = (() => {
    if (days === undefined) return
    if (days === 0) return 1
    return days
  })()
  let filtered = cutoffTime > 0 ? sessions.filter((session) => session.time.updated >= cutoffTime) : sessions
  if (projectFilter !== undefined) {
    filtered =
      projectFilter === ""
        ? filtered.filter((session) => session.projectID === currentProject?.id)
        : filtered.filter((session) => session.projectID === projectFilter)
  }
  const stats = {
    totalSessions: filtered.length,
    totalMessages: 0,
    totalCost: 0,
    totalTokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    toolUsage: {} as Record<string, number>,
    modelUsage: {} as Record<
      string,
      { messages: number; tokens: { input: number; output: number; cache: { read: number; write: number } }; cost: number }
    >,
    dateRange: { earliest: Date.now(), latest: Date.now() },
    days: 0,
    costPerDay: 0,
    tokensPerSession: 0,
    medianTokensPerSession: 0,
  }
  if (filtered.length === 0) {
    stats.days = windowDays ?? 0
    return stats
  }
  let earliestTime = Date.now()
  let latestTime = 0
  const sessionTotalTokens: number[] = []
  const results = yield* Effect.forEach(
    filtered,
    (session) =>
      Effect.gen(function* () {
        const messages = yield* readAllMessages(session.id)
        const sessionCost = session.cost ?? 0
        const sessionTokens = session.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
        const sessionToolUsage: Record<string, number> = {}
        const sessionModelUsage: Record<
          string,
          { messages: number; tokens: { input: number; output: number; cache: { read: number; write: number } }; cost: number }
        > = {}
        for (const message of messages) {
          if (message.info.role === "assistant") {
            const modelKey = `${message.info.providerID}/${message.info.modelID}`
            if (!sessionModelUsage[modelKey]) {
              sessionModelUsage[modelKey] = {
                messages: 0,
                tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } },
                cost: 0,
              }
            }
            sessionModelUsage[modelKey].messages++
            sessionModelUsage[modelKey].cost += message.info.cost || 0
            if (message.info.tokens) {
              sessionModelUsage[modelKey].tokens.input += message.info.tokens.input || 0
              sessionModelUsage[modelKey].tokens.output +=
                (message.info.tokens.output || 0) + (message.info.tokens.reasoning || 0)
              sessionModelUsage[modelKey].tokens.cache.read += message.info.tokens.cache?.read || 0
              sessionModelUsage[modelKey].tokens.cache.write += message.info.tokens.cache?.write || 0
            }
          }
          for (const part of message.parts) {
            if (part.type === "tool" && part.tool) sessionToolUsage[part.tool] = (sessionToolUsage[part.tool] || 0) + 1
          }
        }
        return {
          messageCount: messages.length,
          sessionCost,
          sessionTokens,
          sessionTotalTokens:
            sessionTokens.input +
            sessionTokens.output +
            sessionTokens.reasoning +
            sessionTokens.cache.read +
            sessionTokens.cache.write,
          sessionToolUsage,
          sessionModelUsage,
          earliestTime: cutoffTime > 0 ? session.time.updated : session.time.created,
          latestTime: session.time.updated,
        }
      }),
    { concurrency: 20 },
  )
  for (const result of results) {
    earliestTime = Math.min(earliestTime, result.earliestTime)
    latestTime = Math.max(latestTime, result.latestTime)
    sessionTotalTokens.push(result.sessionTotalTokens)
    stats.totalMessages += result.messageCount
    stats.totalCost += result.sessionCost
    stats.totalTokens.input += result.sessionTokens.input
    stats.totalTokens.output += result.sessionTokens.output
    stats.totalTokens.reasoning += result.sessionTokens.reasoning
    stats.totalTokens.cache.read += result.sessionTokens.cache.read
    stats.totalTokens.cache.write += result.sessionTokens.cache.write
    for (const [tool, count] of Object.entries(result.sessionToolUsage)) {
      stats.toolUsage[tool] = (stats.toolUsage[tool] || 0) + count
    }
    for (const [model, usage] of Object.entries(result.sessionModelUsage)) {
      if (!stats.modelUsage[model]) {
        stats.modelUsage[model] = { messages: 0, tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } }, cost: 0 }
      }
      stats.modelUsage[model].messages += usage.messages
      stats.modelUsage[model].tokens.input += usage.tokens.input
      stats.modelUsage[model].tokens.output += usage.tokens.output
      stats.modelUsage[model].tokens.cache.read += usage.tokens.cache.read
      stats.modelUsage[model].tokens.cache.write += usage.tokens.cache.write
      stats.modelUsage[model].cost += usage.cost
    }
  }
  const rangeDays = Math.max(1, Math.ceil((latestTime - earliestTime) / MS_IN_DAY))
  stats.days = windowDays ?? rangeDays
  stats.dateRange = { earliest: earliestTime, latest: latestTime }
  stats.costPerDay = stats.totalCost / stats.days
  const totalTokens =
    stats.totalTokens.input +
    stats.totalTokens.output +
    stats.totalTokens.reasoning +
    stats.totalTokens.cache.read +
    stats.totalTokens.cache.write
  stats.tokensPerSession = filtered.length > 0 ? totalTokens / filtered.length : 0
  sessionTotalTokens.sort((a, b) => a - b)
  const mid = Math.floor(sessionTotalTokens.length / 2)
  stats.medianTokensPerSession =
    sessionTotalTokens.length === 0
      ? 0
      : sessionTotalTokens.length % 2 === 0
        ? (sessionTotalTokens[mid - 1]! + sessionTotalTokens[mid]!) / 2
        : sessionTotalTokens[mid]!
  return stats
})

describe("stats streaming aggregation exact parity", () => {
  it.live("matches the pre-change full-hydration aggregation", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* seed(db)

      const cases: Array<{
        label: string
        days?: number
        project?: string
        currentProject?: { id: string }
      }> = [
        { label: "all projects, all time" },
        { label: "last 5 days", days: 5 },
        { label: "last 1 day (empty window)", days: 1 },
        { label: "project a by id", project: "prj_a" },
        { label: "project b by id", project: "prj_b" },
        { label: "current project empty-string filter", project: "", currentProject: { id: "prj_a" } },
      ]

      for (const item of cases) {
        const candidate = yield* aggregateSessionStats(item.days, item.project, item.currentProject as never)
        const reference = yield* referenceAggregate(item.days, item.project, item.currentProject)
        expect(candidate.totalSessions, item.label).toBe(reference.totalSessions)
        if (reference.totalSessions === 0) {
          // An empty window leaves the initial `Date.now()` placeholder in place;
          // that value is intentionally non-deterministic, so normalize it and
          // certify both are fresh rather than comparing wall-clock ms.
          const now = Date.now()
          for (const stats of [candidate, reference]) {
            expect(Math.abs(stats.dateRange.earliest - now), item.label).toBeLessThanOrEqual(10)
            expect(Math.abs(stats.dateRange.latest - now), item.label).toBeLessThanOrEqual(10)
          }
          const normalize = (stats: typeof candidate) =>
            JSON.stringify({ ...stats, dateRange: { earliest: 0, latest: 0 } })
          expect(normalize(candidate), item.label).toBe(normalize(reference))
          continue
        }
        // JSON.stringify also asserts model/tool key insertion (display tie order).
        expect(JSON.stringify(candidate), item.label).toBe(JSON.stringify(reference))
      }
    }),
  )
})

const BENCH_SESSIONS = 24
const BENCH_MESSAGES_PER_SESSION = 400
// 24 * 400 assistant-ish tool Parts * 8 KiB = ~75 MiB total synthetic payload.
const BENCH_TOOL_BYTES = 8 * 1024

const seedBench = Effect.fnUntraced(function* (db: Database.Interface["db"]) {
  const output = "x".repeat(BENCH_TOOL_BYTES)
  const now = Date.now()
  let toolParts = 0
  yield* db.transaction(
    (tx) =>
      Effect.gen(function* () {
        yield* tx
          .run(
            sql`INSERT INTO project (id, time_created, time_updated, worktree, sandboxes)
                VALUES (${"prj_bench"}, ${1}, ${1}, ${"C:/tmp/bench"}, ${JSON.stringify(["C:/tmp/bench"])})`,
          )
          .pipe(Effect.orDie)
        for (let s = 0; s < BENCH_SESSIONS; s++) {
          const sessionID = `ses_bench_${String(s).padStart(4, "0")}`
          const created = now - (BENCH_SESSIONS - s) * 1000
          yield* tx
            .run(
              sql`INSERT INTO session (
                    id, project_id, slug, directory, title, version, time_created, time_updated,
                    cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
                  ) VALUES (
                    ${sessionID}, ${"prj_bench"}, ${sessionID}, ${"C:/tmp/bench"}, ${sessionID}, ${"test"},
                    ${created}, ${created + BENCH_MESSAGES_PER_SESSION * 10},
                    ${1.5}, ${10}, ${20}, ${5}, ${3}, ${2}
                  )`,
            )
            .pipe(Effect.orDie)
          for (let m = 0; m < BENCH_MESSAGES_PER_SESSION; m++) {
            const time = created + m * 10
            const messageID = `msg_${sessionID}_${String(m).padStart(6, "0")}`
            const assistant = m % 10 !== 0
            const data = assistant
              ? {
                  id: messageID,
                  sessionID,
                  role: "assistant",
                  providerID: m % 2 === 0 ? "alpha" : "beta",
                  modelID: m % 3 === 0 ? "m1" : "m2",
                  cost: m % 2 === 0 ? 0.1 : 0.2,
                  time: { created: time },
                  tokens: { input: m, output: 2, reasoning: 1, cache: { read: m % 4, write: m % 5 } },
                }
              : {
                  id: messageID,
                  sessionID,
                  role: "user",
                  time: { created: time },
                  model: { providerID: "test", modelID: "test" },
                }
            yield* tx
              .run(
                sql`INSERT INTO message (id, session_id, time_created, time_updated, data)
                    VALUES (${messageID}, ${sessionID}, ${time}, ${time}, ${JSON.stringify(data)})`,
              )
              .pipe(Effect.orDie)
            if (!assistant) continue
            const partID = `prt_${sessionID}_${String(m).padStart(6, "0")}`
            const part = {
              id: partID,
              sessionID,
              messageID,
              type: "tool",
              callID: `call_${partID}`,
              tool: m % 4 === 0 ? "read" : m % 3 === 0 ? "bash" : "grep",
              state: {
                status: "completed",
                input: {},
                output,
                title: "t",
                metadata: {},
                time: { start: time, end: time },
              },
            }
            yield* tx
              .run(
                sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
                    VALUES (${partID}, ${messageID}, ${sessionID}, ${time}, ${time}, ${JSON.stringify(part)})`,
              )
              .pipe(Effect.orDie)
            toolParts++
          }
        }
      }),
    { behavior: "immediate" },
  )
  return {
    sessions: BENCH_SESSIONS,
    messages: BENCH_SESSIONS * BENCH_MESSAGES_PER_SESSION,
    toolParts,
    toolPayloadBytes: toolParts * BENCH_TOOL_BYTES,
  }
})

const forceGc = () => {
  const candidate = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun
  candidate?.gc?.(true)
}

const memoryBenchName = "memory bench: retained slim facts vs full transcripts (opt-in)"
const memoryBenchBody = () =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const seed = yield* seedBench(db)
    const nodes = (yield* db.select({ id: SessionTable.id }).from(SessionTable).all().pipe(Effect.orDie)).map(
      (row) => row.id,
    )

    // Warm both paths once so JIT and SQLite page cache do not skew retention.
    yield* Effect.forEach(nodes, (id) => readAllMessages(id), { concurrency: 20, discard: true })
    yield* Effect.forEach(nodes, (id) => readSessionFacts(id), { concurrency: 20, discard: true })

    forceGc()
    const baselineBase = process.memoryUsage().heapUsed
    const fullHeld: SessionV1.WithParts[][] = yield* Effect.forEach(nodes, (id) => readAllMessages(id), {
      concurrency: 20,
    })
    forceGc()
    const fullHeap = process.memoryUsage().heapUsed
    expect(fullHeld.reduce((total, messages) => total + messages.length, 0)).toBe(seed.messages)

    // Drop the only strong references and measure the slim fact arrays the
    // patched reader retains for the same sessions.
    fullHeld.length = 0
    forceGc()
    const slimBase = process.memoryUsage().heapUsed
    const slimHeld = yield* Effect.forEach(nodes, (id) => readSessionFacts(id), { concurrency: 20 })
    forceGc()
    const slimHeap = process.memoryUsage().heapUsed
    expect(
      slimHeld.reduce((total, pages) => total + pages.reduce((count, page) => count + page.length, 0), 0),
    ).toBe(seed.messages)

    const fullRetained = fullHeap - baselineBase
    // Slim fact retention is within forced-GC noise (< 1 MiB); clamp negatives
    // to zero so the reported ratio is not a GC artifact.
    const slimRetained = Math.max(0, slimHeap - slimBase)
    const retentionRatio = slimRetained / fullRetained

    // Wall time: alternate both full aggregates. Report only; exact output
    // parity is asserted, and a hard timing threshold would be CI-flaky.
    const wallTimesMs: Array<{ mode: "baseline" | "candidate"; ms: number }> = []
    for (let round = 0; round < 2; round++) {
      const order = round % 2 === 0 ? (["candidate", "baseline"] as const) : (["baseline", "candidate"] as const)
      for (const mode of order) {
        const started = performance.now()
        yield* (mode === "baseline" ? referenceAggregate() : aggregateSessionStats())
        wallTimesMs.push({ mode, ms: performance.now() - started })
      }
    }

    const candidate = yield* aggregateSessionStats()
    const reference = yield* referenceAggregate()
    expect(JSON.stringify(candidate)).toBe(JSON.stringify(reference))

    console.log(
      JSON.stringify({
        benchmark: "stats-stream-retention",
        seed,
        sessionsHeld: nodes.length,
        retainedFullTranscriptBytes: fullRetained,
        retainedSlimFactBytes: slimRetained,
        retentionRatio,
        wallTimesMs,
        note: "retained heap with strong references; not CLI peak/RSS",
      }),
    )
    expect(fullRetained).toBeGreaterThan(0)
    // Structural retained-memory gate; no timing assertion.
    expect(retentionRatio).toBeLessThanOrEqual(0.8)
  })

if (memoryBench) benchIt.live(memoryBenchName, memoryBenchBody, 300_000)
else benchIt.live.skip(memoryBenchName, memoryBenchBody, 300_000)
