/**
 * Opt-in, disposable file-backed V1 PartUpdated contention benchmark.
 * No production DB, model, desktop process, agent, or shared runtime is used.
 *
 * From packages/core: bun test/bench-v1-part-writer.ts [sessions=12] [rounds=6] [partKiB=128]
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { EventTrace } from "../src/event-trace"
import { Project } from "../src/project"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionV1 } from "../src/v1/session"
import { SessionSchema } from "../src/session/schema"
import { SessionProjector } from "../src/session/projector"
import { SessionTable } from "../src/session/sql"

const count = Number(process.argv[2] ?? 12)
const rounds = Number(process.argv[3] ?? 6)
const kib = Number(process.argv[4] ?? 128)
if (![count, rounds, kib].every(Number.isSafeInteger) || count < 1 || count > 64 ||
  rounds < 1 || rounds > 64 || kib < 1 || kib > 512)
  throw new Error("Expected 1..64 sessions, 1..64 rounds, 1..512 KiB")

const folder = mkdtempSync(join(tmpdir(), "openfork-v1-writer-bench-"))
const databaseFile = join(folder, "isolated-bench.db")
const layer = AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node]), [
  [Database.node, Database.layerFromPath(databaseFile)],
])
const p95 = (xs: number[]) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * .95))] ?? 0
const messageIds = Array.from({ length: count }, (_, i) => SessionV1.MessageID.make(`msg_v1_bench_${i}`))
const sessionIds = Array.from({ length: count }, (_, i) => SessionSchema.ID.make(`ses_v1_bench_${i}`))
const partIds = Array.from({ length: count }, (_, i) => SessionV1.PartID.make(`prt_v1_bench_${i}`))
const textPayload = "P".repeat(kib * 1024)
const program = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const events = yield* EventV2.Service
  yield* db.insert(ProjectTable).values({
    id: Project.ID.global,
    worktree: AbsolutePath.make("/isolated-writer-bench"),
    sandboxes: [],
  }).onConflictDoNothing().run()
  for (let index = 0; index < count; index++) {
    const sessionID = sessionIds[index]!
    yield* db.insert(SessionTable).values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: sessionID,
      directory: AbsolutePath.make("/isolated-writer-bench"),
      title: "isolated",
      version: "bench",
    }).run()
    yield* events.publish(SessionV1.Event.MessageUpdated, {
      sessionID,
      info: {
        id: messageIds[index]!,
        sessionID,
        role: "user",
        agent: "build",
        time: { created: 1700000000000 + index },
        model: { providerID: "test", modelID: "test" },
      } as SessionV1.User,
    })
    yield* events.publish(SessionV1.Event.PartUpdated, {
      sessionID,
      time: 1700000000000 + index,
      part: {
        id: partIds[index]!,
        messageID: messageIds[index]!,
        sessionID,
        type: "text",
        text: textPayload,
      } as SessionV1.Part,
    })
  }
  EventTrace.configure({ directory: folder, enabled: true })
  EventTrace.reset()
  const measured = yield* Effect.forEach(Array.from({ length: count * rounds }, (_, i) => i),
    (n) => Effect.gen(function* () {
      const index = n % count
      const started = performance.now()
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID: sessionIds[index]!,
        time: 1700000100000 + n,
        part: {
          id: partIds[index]!,
          messageID: messageIds[index]!,
          sessionID: sessionIds[index]!,
          type: "text",
          text: textPayload,
          // Non-searchable state changes; an unchanged FTS body should not be rewritten.
          synthetic: (n % 2) === 0,
        } as SessionV1.Part,
      })
      return performance.now() - started
    }), { concurrency: count })
  const trace = EventTrace.state()
  const body = trace.timings["durable.transaction"]
  const projections = trace.timings[`durable.projectors.${SessionV1.Event.PartUpdated.type}`]
  const begin = trace.timings["durable.begin.wait"]
  return {
    sessions: count, rounds, partKiB: kib, updates: measured.length,
    publishP50Ms: +measured.slice().sort((a, b) => a - b)[Math.floor(measured.length / 2)]!.toFixed(2),
    publishP95Ms: +p95(measured).toFixed(2),
    publishMaxMs: +Math.max(...measured).toFixed(2),
    writerBodyAvgMs: body?.avgMs, writerBodyMaxMs: body?.maxMs,
    projectorAvgMs: projections?.avgMs, projectorMaxMs: projections?.maxMs,
    beginAvgMs: begin?.avgMs, beginMaxMs: begin?.maxMs,
  }
}).pipe(Effect.scoped, Effect.provide(layer))

try {
  console.log(JSON.stringify(await Effect.runPromise(program)))
} finally {
  EventTrace.configure({ enabled: false })
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }) }
  catch (e) { console.error("Temporary isolated benchmark cleanup deferred", String(e)) }
}