/**
 * Reproducible ChunkDB compression fallback benchmark.
 *
 * Run from the repository root:
 *   bun run packages/core/test/bench-compress-fallback.ts
 *   bun run packages/core/test/bench-compress-fallback.ts healthy 8388608
 *   bun run packages/core/test/bench-compress-fallback.ts saturation 262144 24
 *   bun run packages/core/test/bench-compress-fallback.ts crash 8388608
 *   bun run packages/core/test/bench-compress-fallback.ts crash-poison-large 8388608
 *
 * The parent and worker are BOTH bundled to JavaScript under
 * node_modules/.cache/openfork-performance and executed by Node v24 with a
 * sibling compress-worker.js, matching build-node.ts's sidecar artifact shape.
 * No production database, sidecar process, or Session is opened or mutated.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const cache = path.join(root, "node_modules", ".cache", "openfork-performance", "compress-fallback-bench")
const entry = path.join(import.meta.dir, "bench-compress-fallback-entry.ts")
const worker = path.join(import.meta.dir, "../src/database/compress-worker.ts")

rmSync(cache, { recursive: true, force: true })
mkdirSync(cache, { recursive: true })

const built = await Bun.build({
  entrypoints: [entry],
  outdir: cache,
  target: "node",
  format: "esm",
  splitting: false,
  define: {
    OPENCODE_CHUNKDB_COMPRESS_WORKER_PATH: JSON.stringify("./compress-worker.js"),
  },
})
if (!built.success) {
  console.error(built.logs)
  throw new Error("Failed to bundle compress fallback benchmark entry")
}
const builtWorker = await Bun.build({
  entrypoints: [worker],
  outdir: cache,
  target: "node",
  format: "esm",
})
if (!builtWorker.success) {
  console.error(builtWorker.logs)
  throw new Error("Failed to bundle compress worker")
}

type Scenario = { mode: string; size: number; count?: number; label: string }
const scenarios: Scenario[] = process.argv[2]
  ? [
      {
        mode: process.argv[2],
        size: Number(process.argv[3] ?? 8 * 1024 * 1024),
        count: process.argv[4] === undefined ? undefined : Number(process.argv[4]),
        label: process.argv.slice(2).join(" "),
      },
    ]
  : [
      { mode: "healthy", size: 4 * 1024, label: "healthy 4KiB" },
      { mode: "healthy", size: 64 * 1024, label: "healthy 64KiB" },
      { mode: "healthy", size: 1024 * 1024, label: "healthy 1MiB" },
      { mode: "healthy", size: 8 * 1024 * 1024, label: "healthy 8MiB" },
      { mode: "healthy", size: 16 * 1024 * 1024, label: "healthy 16MiB" },
      { mode: "healthy", size: 32 * 1024 * 1024, label: "healthy 32MiB" },
      { mode: "oversize", size: 34_000_000, label: "oversize 34M chars (> prior 64MiB admission estimate)" },
      { mode: "saturation", size: 256 * 1024, count: 24, label: "saturation 24 x 256KiB" },
      { mode: "crash", size: 8 * 1024 * 1024, label: "worker crash then 8MiB" },
      { mode: "crash-poison-large", size: 8 * 1024 * 1024, label: "large poison (no inline) then 8MiB" },
    ]

const output: unknown[] = []
for (const scenario of scenarios) {
  const args = [path.join(cache, "bench-compress-fallback-entry.js"), scenario.mode, String(scenario.size)]
  if (scenario.count !== undefined) args.push(String(scenario.count))
  const result = spawnSync("node", args, { cwd: cache, encoding: "utf8", timeout: 300_000 })
  if (result.error) throw result.error
  if (result.status !== 0) {
    console.error(result.stderr)
    throw new Error(`Scenario failed (${scenario.label}) with exit ${result.status}`)
  }
  const line = result.stdout.trim().split(/\r?\n/).at(-1) ?? ""
  const parsed = JSON.parse(line) as Record<string, unknown>
  parsed.scenario = scenario.label
  parsed.runtime = `node ${String(parsed.nodeVersion)}`
  if (parsed.roundTripExact !== true) {
    console.error(JSON.stringify(parsed, null, 2))
    throw new Error(`Round-trip or expected-failure assertion failed for ${scenario.label}`)
  }
  output.push(parsed)
}
console.log(
  JSON.stringify(
    {
      benchmark: "chunkdb-compress-fallback",
      runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
      scenarios: output,
    },
    null,
    2,
  ),
)
