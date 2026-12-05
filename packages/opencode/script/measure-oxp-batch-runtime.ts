/**
 * End-to-end local MCP benchmarking for OXP read-only batching.
 *
 * Run from the repository root:
 *   bun packages/opencode/script/measure-oxp-batch-runtime.ts --trials=30
 *   bun packages/opencode/script/measure-oxp-batch-runtime.ts --files=8 --workers=4 --trials=15
 *   bun packages/opencode/script/measure-oxp-batch-runtime.ts --mixed --files=3 --trials=30
 *
 * Every invocation starts an isolated OXP test process with disposable XDG
 * configuration and approved roots. No existing Sessions/workspace are touched.
 */
import os from "node:os"
import fs from "node:fs/promises"
import path from "node:path"

function numberOption(name: string, fallback: number, min: number, max: number) {
  const arg = process.argv.find((value) => value.startsWith(`--${name}=`))
  const value = arg ? Number(arg.split("=", 2)[1]) : fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

const trials = numberOption("trials", 30, 1, 100)
const files = numberOption("files", 3, 2, 8)
const workers = numberOption("workers", 1, 1, 8)
const lines = numberOption("lines", 40, 10, 1000)
const limit = numberOption("limit", 20, 1, 200)
const mixed = process.argv.includes("--mixed")
const findOnly = process.argv.includes("--find-only")
const batchConcurrency = numberOption("batch-concurrency", 3, 1, 8)

if (mixed && findOnly) throw new Error("Choose either --mixed or --find-only")
if (mixed && files === 8) {
  throw new Error("Mixed read/find has a maximum of seven file reads plus one search")
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oxp-batch-bench-"))
const env = {
  ...process.env,
  XDG_CONFIG_HOME: path.join(dir, "config"),
  XDG_DATA_HOME: path.join(dir, "data"),
  XDG_STATE_HOME: path.join(dir, "state"),
  XDG_CACHE_HOME: path.join(dir, "cache"),
  OPENCODE_TEST_HOME: path.join(dir, "home"),
  OXP_BATCH_BENCH_ROOT: path.join(dir, "workspace"),
  OXP_BATCH_BENCH_TRIALS: String(trials),
  OXP_BATCH_BENCH_FILES: String(files),
  OXP_BATCH_BENCH_WORKERS: String(workers),
  OXP_BATCH_BENCH_LINES: String(lines),
  OXP_BATCH_BENCH_LIMIT: String(limit),
  OXP_BATCH_BENCH_BATCH_CONCURRENCY: String(batchConcurrency),
  OXP_BATCH_BENCH_MIXED: mixed ? "1" : "0",
  OXP_BATCH_BENCH_FIND_ONLY: findOnly ? "1" : "0",
}

const fixture = path.resolve(import.meta.dir, "../test/oxp/fixture-batch-benchmark.ts")
const child = Bun.spawn([process.execPath, fixture], {
  cwd: path.resolve(import.meta.dir, ".."),
  env,
  stdin: "ignore",
  stdout: "pipe",
  stderr: "pipe",
})

// Always bound isolated child lifetime, including stuck test-only cleanup.
// The wrapper does not touch an existing production service or worker.
const deadlineMs = Math.min(300_000, Math.max(45_000, 15_000 + trials * workers * files * 450))
let timedOut = false
const deadline = setTimeout(() => {
  timedOut = true
  child.kill()
}, deadlineMs)

try {
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  if (timedOut || exit !== 0) {
    throw new Error(
      `Disposable OXP batch benchmark ${timedOut ? "timed out" : "failed (exit " + exit + ")"}:\n` +
        stderr.slice(-12_000) +
        "\n" +
        stdout.slice(-3_000),
    )
  }
  const receipt = stdout.split(/\r?\n/).find((line) => line.startsWith("OXP_BATCH_BENCH "))
  if (!receipt) {
    throw new Error("Disposable OXP batch benchmark finished without a structured receipt:\n" + stdout.slice(-2_000))
  }
  // Output one JSON object, not the child process's maintenance logs.
  console.log(receipt.slice("OXP_BATCH_BENCH ".length))
} finally {
  clearTimeout(deadline)
  if (child.exitCode === null) child.kill()
  await fs.rm(dir, { recursive: true, force: true })
}
