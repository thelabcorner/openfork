import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { SqliteBunWorkerClient } from "../../src/database/sqlite-bun-worker-client"
import { SqliteWorkerClient } from "../../src/database/sqlite-worker-client"

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]!

async function verifyWorkerTiming(
  backend: string,
  makeWorker: (options: any, onTiming: (sample: Record<string, any>) => void) => {
    ready: Promise<void>
    request(request: any): Promise<unknown>
    close(): Promise<void>
  },
) {
  const folder = await mkdtemp(join(tmpdir(), "openfork-sqlite-worker-timing-"))
  const filename = join(folder, "timing.sqlite")
  const samples: Array<Record<string, unknown>> = []
  const worker = makeWorker(
    { filename, permitLane: "timing-test", disableWAL: true, checkpointOnClose: false, workerTiming: true, workerTimingThresholdMs: 25 },
    (sample) => samples.push(sample),
  )
  try {
    await worker.ready
    for (let index = 0; index < 256; index++) {
      const rows = await worker.request({
        kind: "query", query: "SELECT 7 AS value", params: [], arrays: false, safeIntegers: false,
      })
      expect(rows).toEqual([{ value: 7 }])
    }
    const baseline = samples.slice()
    expect(baseline).toHaveLength(256)
    const pending = worker.request({
      kind: "query", query: "SELECT 7 AS value", params: [], arrays: false, safeIntegers: false,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const until = performance.now() + 150
    while (performance.now() < until) {}
    expect(await pending).toEqual([{ value: 7 }])
    expect(samples).toHaveLength(257)
    const delayed = samples[256]!
    if (!(Number(delayed.nativeExecuteMs) < 100)) throw new Error("Native SQLite timing did not stay below the injected stall")
    if (!(Number(delayed.roundTripMs) >= 125)) throw new Error("Worker round trip did not observe the injected stall")
    if (!(Number(delayed.deliveryMs) >= 100)) throw new Error("Delivery timing did not capture the parent event-loop stall")
    expect(JSON.stringify(delayed)).not.toContain("SELECT 7")
    expect(JSON.stringify(delayed)).not.toContain("value")
    const roundTrips = baseline.map((sample) => sample.roundTripMs as number)
    console.info(`[sqlite-worker-timing-test] ${backend} 256 SELECT round-trip p50=${percentile(roundTrips, 0.5).toFixed(3)}ms p95=${percentile(roundTrips, 0.95).toFixed(3)}ms; native-execute p50=${percentile(baseline.map((sample) => sample.nativeExecuteMs as number), 0.5).toFixed(3)}ms p95=${percentile(baseline.map((sample) => sample.nativeExecuteMs as number), 0.95).toFixed(3)}ms; injected delivery=${(delayed.deliveryMs as number).toFixed(1)}ms`)
  } finally {
    await worker.close()
    await rm(folder, { recursive: true, force: true })
  }
}

test("Bun worker timing separates native SQL from delayed main-thread acknowledgement", async () => {
  await verifyWorkerTiming("bun", (options, onTiming) => new SqliteBunWorkerClient(options, undefined, onTiming))
}, 15_000)

test("Node worker timing separates native SQL from delayed main-thread acknowledgement", async () => {
  await verifyWorkerTiming("node", (options, onTiming) => new SqliteWorkerClient(options, undefined, onTiming))
}, 15_000)
