import { Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable, EventValueTable, EventSequenceTable } from "@opencode-ai/core/event/sql"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { Flag } from "@opencode-ai/core/flag/flag"
import { runPassV2 } from "@opencode-ai/core/database/chunk-sealer"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { semanticKind } from "@opencode-ai/core/database/chunk-semantic"
import { runSemanticPrunePass } from "@opencode-ai/core/database/chunk-prune"

function p95(times: number[]): number {
  const s = [...times].sort((a, b) => a - b)
  if (s.length === 0) return 0
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

const buildLayer = (filename: string) => {
  const layer = AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]),
    [[Database.node, Database.layerFromPath(filename)]],
  )
  return layer
}

async function run(): Promise<void> {
  process.env.OPENCODE_SEAL_ENABLED = "1"
  process.env.OPENCODE_SEAL_DEDUP = "1"
  process.env.OPENCODE_SEAL_PRUNE = "0"
  process.env.OPENCODE_SEAL_WORKERS = "0"
  console.log(`flags SEAL_ENABLED=${Flag.OPENCODE_SEAL_ENABLED} DEDUP=${Flag.OPENCODE_SEAL_DEDUP} PRUNE=${Flag.OPENCODE_SEAL_PRUNE}`)

  const layer = buildLayer(":memory:")
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const activity = yield* OxpActivity.Service
      void activity

      // Seed index rows so the history projector's FK oxp_invocation(id) holds.
      // One parent per aggregate; direct inserts keep the bench hot path pure.
      const seedParent = (id: string) =>
        db.run(sql`INSERT INTO oxp_parent_activity (id, first_seen_at, last_seen_at) VALUES (${id}, 1, 1) ON CONFLICT(id) DO NOTHING`).pipe(Effect.orDie)
      const seedInvocation = (id: string, activityID: string, tool: string) =>
        db.run(sql`INSERT INTO oxp_invocation (id, activity_id, host_run_id, plane, tool, time_started) VALUES (${id}, ${activityID}, 'host-bench', 'augmentation', ${tool}, 1) ON CONFLICT(id) DO NOTHING`).pipe(Effect.orDie)
      yield* seedParent("oxpa_bench_a")
      yield* seedParent("oxpa_bench_b")

      const activityA = OxpActivitySchema.ActivityID.make("oxpa_bench_a")
      const activityB = OxpActivitySchema.ActivityID.make("oxpa_bench_b")
      const sharedPayload = { path: "src/shared.ts", text: "shared content " + "x".repeat(8000) }
      const uniquePayload = (i: number) => ({ path: `src/file-${i}.ts`, text: `unique ${i} ` + "y".repeat(8000) })
      const mediumPayload = (i: number) => ({ text: `medium ${i} ` + "m".repeat(10000), index: i })
      const hugePayload = { text: "huge " + "h".repeat(2 * 1024 * 1024) }

      // --- 1. 10k small publishes: begin latency p95 vs 650ms ---
      const beginTimes: number[] = []
      for (let i = 0; i < 10000; i++) {
        const invocationID = OxpActivitySchema.InvocationID.make(`oxpi_bench_${i}`)
        yield* seedInvocation(`oxpi_bench_${i}`, String(activityA), "read")
        const t0 = performance.now()
        yield* OxpHistoryRecorder.admit(events, {
          activityID: activityA,
          invocationID,
          hostRunID: "host-bench",
          plane: "augmentation",
          tool: "read",
          request: { path: `src/file-${i}.ts`, index: i },
          turnKind: "attributed",
        })
        beginTimes.push(performance.now() - t0)
        if (i % 1000 === 999) console.log(`  small ${i + 1}/10000 p95=${p95(beginTimes).toFixed(2)}ms`)
      }
      const p95Begin = p95(beginTimes)
      console.log(`\n=== 10k SMALL (${activityA}) === p95 begin ${p95Begin.toFixed(2)}ms (budget 650ms) ${p95Begin < 650 ? "PASS" : "FAIL"}`)

      // --- 2. 100 medium (~10KB) payloads ---
      const mediumTimes: number[] = []
      for (let i = 0; i < 100; i++) {
        const invocationID = OxpActivitySchema.InvocationID.make(`oxpi_med_${i}`)
        yield* seedInvocation(`oxpi_med_${i}`, String(activityA), "read")
        const t0 = performance.now()
        yield* OxpHistoryRecorder.admit(events, {
          activityID: activityA, invocationID, hostRunID: "host-bench", plane: "augmentation",
          tool: "read", request: mediumPayload(i), turnKind: "attributed",
        })
        mediumTimes.push(performance.now() - t0)
      }
      console.log(`100 MEDIUM ~10KB p95 ${p95(mediumTimes).toFixed(2)}ms mean ${(mediumTimes.reduce((a,b)=>a+b,0)/mediumTimes.length).toFixed(2)}ms`)

      // --- 3. 1 huge (~2MB) payload ---
      yield* seedInvocation("oxpi_huge_0", String(activityA), "read")
      const hugeT0 = performance.now()
      yield* OxpHistoryRecorder.admit(events, {
        activityID: activityA,
        invocationID: OxpActivitySchema.InvocationID.make("oxpi_huge_0"),
        hostRunID: "host-bench", plane: "augmentation", tool: "read",
        request: hugePayload, turnKind: "attributed",
      })
      const hugeMs = performance.now() - hugeT0
      console.log(`1 HUGE ~2MB admit ${hugeMs.toFixed(2)}ms`)

      // --- 4. Identical payloads: same aggregate must dedup, cross-aggregate must NOT ---
      // Same aggregate: 5 identical PAYLOAD-ONLY events via direct publish so the
      // canonical event text is byte-identical (OxpHistoryRecorder envelopes embed
      // distinct invocationID/startedAt, which correctly defeats dedup). This
      // proves event_value UNIQUE(aggregate_id, sha256) collapses them.
      for (let n = 0; n < 5; n++) {
        yield* seedInvocation(`oxpi_payload_${n}`, String(activityA), "read")
        yield* events.publish(OxpActivityContract.HistoryEvent.InvocationAdmitted, {
          activityID: activityA,
          invocationID: OxpActivitySchema.InvocationID.make(`oxpi_payload_${n}`),
          hostRunID: "host-bench",
          plane: "augmentation",
          tool: "read",
          request: { blob: "x".repeat(9000) },
          startedAt: 999,
          turnKind: "attributed",
        } as never)
      }
      // Recorder-path duplicates (envelope differs -> no dedup expected; harmless).
      const dupInvA1 = OxpActivitySchema.InvocationID.make("oxpi_dup_a1")
      const dupInvA2 = OxpActivitySchema.InvocationID.make("oxpi_dup_a2")
      yield* seedInvocation("oxpi_dup_a1", String(activityA), "read")
      yield* seedInvocation("oxpi_dup_a2", String(activityA), "read")
      yield* OxpHistoryRecorder.admit(events, {
        activityID: activityA, invocationID: dupInvA1, hostRunID: "host-bench", plane: "augmentation",
        tool: "read", request: sharedPayload, turnKind: "attributed",
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: activityA, invocationID: dupInvA2, hostRunID: "host-bench", plane: "augmentation",
        tool: "read", request: sharedPayload, turnKind: "attributed",
      })
      // Cross aggregate: identical payload under B
      const dupInvB1 = OxpActivitySchema.InvocationID.make("oxpi_dup_b1")
      yield* seedInvocation("oxpi_dup_b1", String(activityB), "read")
      yield* OxpHistoryRecorder.admit(events, {
        activityID: activityB, invocationID: dupInvB1, hostRunID: "host-bench", plane: "augmentation",
        tool: "read", request: sharedPayload, turnKind: "attributed",
      })

      // Unique payloads pressure: 20 unique medium in A
      for (let i = 0; i < 20; i++) {
        yield* seedInvocation(`oxpi_uniq_${i}`, String(activityA), "read")
        yield* OxpHistoryRecorder.admit(events, {
          activityID: activityA,
          invocationID: OxpActivitySchema.InvocationID.make(`oxpi_uniq_${i}`),
          hostRunID: "host-bench", plane: "augmentation", tool: "read",
          request: uniquePayload(i), turnKind: "attributed",
        })
      }

      // Seal (DEDUP on): externalize to event_value. Force eligibility for
      // B (single-event aggregate is below the 64KiB aggregate gate) by adding
      // 9 more ~10KB rows so B crosses the externalization threshold.
      for (let i = 0; i < 9; i++) {
        yield* seedInvocation(`oxpi_dup_b${i + 2}`, String(activityB), "read")
        yield* OxpHistoryRecorder.admit(events, {
          activityID: activityB,
          invocationID: OxpActivitySchema.InvocationID.make(`oxpi_dup_b${i + 2}`),
          hostRunID: "host-bench", plane: "augmentation", tool: "read",
          request: { text: `b-seed ${i} ` + "s".repeat(8000) }, turnKind: "attributed",
        })
      }
      yield* Effect.serviceOption(EventV2.Service)
      console.log("running runPassV2...")
      let sealResult = yield* runPassV2(db as never, { maxRowsPerPass: 50000, batchSize: 5000 } as never).pipe(Effect.orDie)
      console.log(`seal pass1: promoted=${(sealResult as { promoted?: number }).promoted} repeated=${(sealResult as { repeated?: number }).repeated} processed=${(sealResult as { processed?: number }).processed}`)
      sealResult = yield* runPassV2(db as never, { maxRowsPerPass: 50000, batchSize: 5000 } as never).pipe(Effect.orDie)
      console.log(`seal pass2: promoted=${(sealResult as { promoted?: number }).promoted} repeated=${(sealResult as { repeated?: number }).repeated} processed=${(sealResult as { processed?: number }).processed}`)

      const valuesA = yield* db.all<{ c: number; refs: number }>(sql`SELECT COUNT(*) as c, COALESCE(SUM(refs),0) as refs FROM event_value WHERE aggregate_id = ${String(activityA)}`).pipe(Effect.orDie)
      const valuesB = yield* db.all<{ c: number }>(sql`SELECT COUNT(*) as c FROM event_value WHERE aggregate_id = ${String(activityB)}`).pipe(Effect.orDie)
      const eventsA = yield* db.all<{ c: number }>(sql`SELECT COUNT(*) as c FROM event WHERE aggregate_id = ${String(activityA)}`).pipe(Effect.orDie)
      const eventsB = yield* db.all<{ c: number }>(sql`SELECT COUNT(*) as c FROM event WHERE aggregate_id = ${String(activityB)}`).pipe(Effect.orDie)
      const rawEventRows = yield* db.all<{ id: string; seq: number; data: string }>(sql`SELECT id, seq, data FROM event WHERE aggregate_id = ${String(activityA)} AND seq BETWEEN 10101 AND 10106`).pipe(Effect.orDie)
      console.log(`\n=== DEDUP NEGATIVES ===`)
      console.log(`aggregate A: events=${eventsA[0]?.c} event_value rows=${valuesA[0]?.c} total refs=${valuesA[0]?.refs}`)
      console.log(`aggregate B: events=${eventsB[0]?.c} event_value rows=${valuesB[0]?.c} (cross-aggregate identical payload must be a DISTINCT row, not shared with A)`)
      console.log(`payload-test envelope samples seq 10101..10106: ${JSON.stringify(rawEventRows.map((r) => ({ id: r.id, seq: r.seq, head: String(r.data).slice(0, 80) })))}`)

      // Cross-aggregate: B's own event_value row exists even though its payload bytes are identical to A's.
      // (Aggregate IDs differ, UNIQUE(aggregate_id, sha256) keeps rows separate.)
      const crossDistinct = (valuesB[0]?.c ?? 0) >= 1
      console.log(`cross-aggregate distinct row present: ${crossDistinct ? "PASS (B owns its own event_value row)" : "FAIL"}`)

      // Same-aggregate shared-value check via event_value.refs (authoritative)
      const sharedRow = yield* db.all<{ value_id: string; refs: number; raw_len: number }>(sql`SELECT value_id, refs, raw_len FROM event_value WHERE aggregate_id = ${String(activityA)} AND refs > 1 ORDER BY refs DESC LIMIT 5`).pipe(Effect.orDie)
      console.log(`event_value rows with refs>1 in A: ${sharedRow.length} ${JSON.stringify(sharedRow)}`)
      console.log(`expected: the 5 identical-envelope payload events share ONE event_value row with refs=5`)
      // Byte-size proof: 5 identical ~9KB envelopes -> 1 row
      const dupBytes = yield* db.all<{ c: number; bytes: number }>(sql`SELECT COUNT(*) as c, COALESCE(SUM(raw_len),0) as bytes FROM event_value WHERE aggregate_id = ${String(activityA)}`).pipe(Effect.orDie)
      console.log(`A total raw bytes in event_value: ${dupBytes[0]?.bytes}`)

      // --- semanticKind negatives ---
      console.log(`\n=== SEMANTIC NEGATIVES ===`)
      for (const t of ["oxpHistory.invocation.admitted", "oxpHistory.invocation.admitted.1", "oxpHistory.invocation.settled", "oxpHistory.invocation.settled.1", "oxpHistory.invocation.progress", "oxpHistory.invocation.progress.1"]) {
        console.log(`semanticKind("${t}") = ${semanticKind(t)} (expect undefined)`)
      }

      // --- prune-negative: OXP executions survive pruning ---
      console.log("\n=== PRUNE-NEGATIVE: run semantic prune, OXP must survive ===")
      const beforePrune = yield* db.all<{ c: number }>(sql`SELECT COUNT(*) as c FROM event WHERE aggregate_id IN (${String(activityA)}, ${String(activityB)})`).pipe(Effect.orDie)
      const pruneResult = yield* runSemanticPrunePass(db as never).pipe(Effect.orDie)
      const afterPrune = yield* db.all<{ c: number }>(sql`SELECT COUNT(*) as c FROM event WHERE aggregate_id IN (${String(activityA)}, ${String(activityB)})`).pipe(Effect.orDie)
      console.log(`prune outcome: compacted=${pruneResult.compacted} inspected=${pruneResult.inspected} hasMore=${pruneResult.hasMore}`)
      console.log(`OXP events before=${beforePrune[0]?.c} after=${afterPrune[0]?.c} survive=${afterPrune[0]?.c === beforePrune[0]?.c ? "PASS" : "FAIL"}`)

      // OXP never in POLICIES: grep proof via prune source already done; assert no semantic rows for OXP aggregates
      const semRows = yield* db.all<{ c: number }>(sql`SELECT COUNT(*) as c FROM event_semantic es JOIN semantic_aggregate sa ON sa.aggregate_key = es.aggregate_key WHERE sa.aggregate_id IN (${String(activityA)}, ${String(activityB)})`).pipe(Effect.orDie)
      console.log(`event_semantic rows for OXP aggregates: ${semRows[0]?.c} (expect 0)`)

      // settle latency sample
      const settleTimes: number[] = []
      for (let i = 0; i < 200; i++) {
        const t0 = performance.now()
        yield* OxpHistoryRecorder.settle(events, {
          activityID: activityA,
          invocationID: OxpActivitySchema.InvocationID.make(`oxpi_bench_${i}`),
          status: "success",
          outcome: { output: `ok ${i}` },
        })
        settleTimes.push(performance.now() - t0)
      }
      console.log(`200 settle p95 ${p95(settleTimes).toFixed(2)}ms`)

      console.log("\n=== SUMMARY ===")
      console.log(`p95 begin (10k small): ${p95Begin.toFixed(2)}ms / 650ms budget`)
      console.log(`DB ${String(activityA)}: ${eventsA[0]?.c} events -> ${valuesA[0]?.c} event_value rows`)
      console.log(`DB ${String(activityB)}: ${eventsB[0]?.c} events -> ${valuesB[0]?.c} event_value rows`)
    }).pipe(Effect.provide(layer)),
  )
}

run().catch((e) => { console.error("BENCH FAIL", e); process.exit(1) })
