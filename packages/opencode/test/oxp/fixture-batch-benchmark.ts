/**
 * Disposable local-OXP MCP performance fixture, invoked only by the isolated
 * measure-oxp-batch-runtime.ts parent. This is NOT an agent-choice benchmark.
 */
import fs from "node:fs/promises"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { OXP_STATIC_TRANSPORT } from "../../src/oxp/transport-manifest"

function envInt(name: string) {
  const value = Number(process.env[name])
  if (!Number.isSafeInteger(value)) throw new Error("Invalid isolated benchmark parameter " + name)
  return value
}

const root = process.env.OXP_BATCH_BENCH_ROOT
const config = process.env.XDG_CONFIG_HOME
const xdg = await import("xdg-basedir")
if (
  !root ||
  !config ||
  !path.basename(path.dirname(root)).startsWith("oxp-batch-bench-") ||
  path.resolve(path.dirname(root)) !== path.resolve(path.dirname(config)) ||
  path.resolve(xdg.xdgConfig ?? "") !== path.resolve(config)
) {
  throw new Error("Benchmark refused non-disposable or non-isolated configuration")
}
const trials = envInt("OXP_BATCH_BENCH_TRIALS")
const fileCount = envInt("OXP_BATCH_BENCH_FILES")
const workers = envInt("OXP_BATCH_BENCH_WORKERS")
const lines = envInt("OXP_BATCH_BENCH_LINES")
const limit = envInt("OXP_BATCH_BENCH_LIMIT")
const batchConcurrency = envInt("OXP_BATCH_BENCH_BATCH_CONCURRENCY")
const mixed = process.env.OXP_BATCH_BENCH_MIXED === "1"
const findOnly = process.env.OXP_BATCH_BENCH_FIND_ONLY === "1"
if (
  trials < 1 ||
  trials > 100 ||
  fileCount < 2 ||
  fileCount > 8 ||
  workers < 1 ||
  workers > 8 ||
  lines < 10 ||
  lines > 1000 ||
  limit < 1 ||
  limit > 200 ||
  batchConcurrency < 1 ||
  batchConcurrency > 8 ||
  (mixed && findOnly) ||
  (mixed && fileCount === 8)
) {
  throw new Error("Out-of-range isolated benchmark configuration")
}

const names = Array.from({ length: fileCount }, (_, index) => `source-${index}.txt`)
await fs.mkdir(root, { recursive: true })
for (const [index, name] of names.entries()) {
  const content =
    Array.from({ length: lines }, (_, line) => `benchmark_${index}_line_${line} inspection evidence`).join("\n") + "\n"
  await fs.writeFile(path.join(root, name), content)
}

const { OxpHost } = await import("../../src/oxp/host")
const approved = await OxpHost.approveRoot(root, "batchbench")
const rootID = approved.roots.find((item) => item.alias === "batchbench")?.id
if (!rootID) throw new Error("Disposable approved root missing")
await OxpHost.setGrant({ read: true })
const enabled = await OxpHost.setEnabled(true)
if (!enabled.endpoint.url) throw new Error("Disposable OXP listener did not start")

type Variant = "sequential" | "native-concurrent" | "specialized-read-reads" | "first-class-batch"
const labels: Variant[] = findOnly
  ? ["sequential", "native-concurrent", "first-class-batch"]
  : mixed
  ? ["sequential", "native-concurrent", "first-class-batch"]
  : ["sequential", "native-concurrent", "specialized-read-reads", "first-class-batch"]
const clients = Array.from(
  { length: workers },
  (_, index) =>
    new Client(
      { name: `oxp-batch-benchmark-${index}`, version: "1.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    ),
)
const windows = names.map((name) => ({ path: name, offset: 1, limit }))
const findCalls = names.map((_, index) => ({
  name: "find",
  arguments: { rootID, grep: `benchmark_${index}_line_0`, syntax: "literal", limit },
}))
const batchCalls = findOnly
  ? names.map((_, index) => ({
      id: `search_${index}`,
      tool: "find",
      args: { grep: `benchmark_${index}_line_0`, syntax: "literal", limit },
    }))
  : [
  ...names.map((name, index) => ({ id: `source_${index}`, tool: "read", args: { path: name, offset: 1, limit } })),
  ...(mixed ? [{ id: "matches", tool: "find", args: { glob: "*.txt", limit: Math.max(20, fileCount) } }] : []),
]
const individual = findOnly
  ? findCalls
  : [
  ...names.map((name) => ({ name: "read", arguments: { rootID, path: name, offset: 1, limit } })),
  ...(mixed ? [{ name: "find", arguments: { rootID, glob: "*.txt", limit: Math.max(20, fileCount) } }] : []),
]
const variants: Record<Variant, (client: Client) => Promise<unknown[]>> = {
  sequential: async (client) => {
    const results: unknown[] = []
    for (const target of individual) results.push(await client.callTool(target))
    return results
  },
  "native-concurrent": (client) => Promise.all(individual.map((target) => client.callTool(target))),
  "specialized-read-reads": async (client) => [
    await client.callTool({ name: "read", arguments: { rootID, reads: windows } }),
  ],
  "first-class-batch": async (client) => [
    await client.callTool({
      name: "openfork_batch",
      arguments: {
        rootID,
        calls: batchCalls,
        maxConcurrency: batchConcurrency,
      },
    }),
  ],
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}
}

function completeEvidence(label: Variant, results: unknown[]): boolean {
  const lastLine = Math.min(limit, lines) - 1
  if (label === "first-class-batch") {
    const data = record(record(results[0]).structuredContent).data
    const receipts = record(data).results
    if (findOnly) {
      return Array.isArray(receipts) && names.every((_, index) =>
        String(record(receipts[index]).output).includes(`benchmark_${index}_line_0`),
      )
    }
    return (
      Array.isArray(receipts) &&
      names.every((_, index) => String(record(receipts[index]).output).includes(`benchmark_${index}_line_${lastLine}`))
    )
  }
  if (label === "specialized-read-reads") {
    return names.every((_, index) => JSON.stringify(results[0]).includes(`benchmark_${index}_line_${lastLine}`))
  }
  if (findOnly) {
    return names.every((_, index) => JSON.stringify(results[index]).includes(`benchmark_${index}_line_0`))
  }
  return names.every((_, index) => JSON.stringify(results[index]).includes(`benchmark_${index}_line_${lastLine}`))
}

function verify(label: Variant, results: unknown[]): boolean {
  if (results.some((value) => record(value).isError === true)) return false
  if (label === "first-class-batch") {
    const data = record(record(results[0]).structuredContent).data
    const output = record(data)
    const receipts = output.results
    if (!Array.isArray(receipts) || receipts.length !== batchCalls.length) return false
    if (record(output.summary).succeeded !== batchCalls.length) return false
    if (findOnly) {
      return names.every((_, index) => {
        const receipt = record(receipts[index])
        return receipt.id === `search_${index}` && receipt.status === "success" &&
          String(receipt.output).includes(`benchmark_${index}_line_0`)
      })
    }
    for (const [index] of names.entries()) {
      const receipt = record(receipts[index])
      if (receipt.id !== `source_${index}` || receipt.status !== "success") return false
      if (!String(receipt.output).includes(`benchmark_${index}_line_0`)) return false
    }
    if (mixed) {
      const found = record(receipts.at(-1))
      if (found.id !== "matches" || found.status !== "success") return false
      if (!names.every((name) => String(found.output).includes(name))) return false
    }
    return true
  }
  if (label === "specialized-read-reads") {
    if (results.length !== 1) return false
    const combined = JSON.stringify(results[0])
    return names.every((_, index) => combined.includes(`benchmark_${index}_line_0`))
  }
  if (results.length !== individual.length) return false
  if (findOnly) {
    return names.every((_, index) => JSON.stringify(results[index]).includes(`benchmark_${index}_line_0`))
  }
  for (let index = 0; index < names.length; index++) {
    if (!JSON.stringify(results[index]).includes(`benchmark_${index}_line_0`)) return false
  }
  return !mixed || names.every((name) => JSON.stringify(results.at(-1)).includes(name))
}

const measurements = new Map<
  Variant,
  {
    ms: number[]
    errors: number
    completeEvidenceTrials: number
    resultBytes: number
    batchElapsedMs: number[]
    maxLeafMs: number[]
    beyondLongestLeafMs: number[]
  }
>()
for (const label of labels) {
  measurements.set(label, {
    ms: [],
    errors: 0,
    completeEvidenceTrials: 0,
    resultBytes: 0,
    batchElapsedMs: [],
    maxLeafMs: [],
    beyondLongestLeafMs: [],
  })
}
function percentile(values: readonly number[], p: number) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return Math.round(sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))] * 100) / 100
}

let succeeded = false
try {
  await Promise.all(
    clients.map((client) => client.connect(new StreamableHTTPClientTransport(new URL(enabled.endpoint.url!)))),
  )
  const listed = (await clients[0].listTools()).tools.map((item) => item.name)
  if (listed.length !== OXP_STATIC_TRANSPORT.tools.length || !listed.includes("openfork_batch")) {
    throw new Error("Benchmark listener is not serving the expected source manifest")
  }

  // Trigger cold activation and warm each variant before gathering timings.
  for (const label of labels) {
    for (let round = 0; round < 2; round++) {
      const outcomes = await Promise.all(clients.map((client) => variants[label](client)))
      if (outcomes.some((rows) => !verify(label, rows))) {
        throw new Error(
          `Warmup failed for ${label}: ` + JSON.stringify(outcomes.find((rows) => !verify(label, rows))).slice(0, 900),
        )
      }
    }
  }

  for (let trial = 0; trial < trials; trial++) {
    const shift = trial % labels.length
    const order = [...labels.slice(shift), ...labels.slice(0, shift)]
    for (const label of order) {
      const started = performance.now()
      const outcomes = await Promise.all(clients.map((client) => variants[label](client)))
      const elapsed = performance.now() - started
      const row = measurements.get(label)!
      if (outcomes.some((results) => !verify(label, results))) row.errors++
      if (outcomes.every((results) => completeEvidence(label, results))) row.completeEvidenceTrials++
      row.ms.push(elapsed)
      row.resultBytes += Buffer.byteLength(JSON.stringify(outcomes), "utf8")
      if (label === "first-class-batch") {
        for (const outcome of outcomes) {
          const data = record(record(outcome[0]).structuredContent).data
          const batchElapsedMs = Number(record(data).elapsedMs)
          const receipts = record(data).results
          const leafMs = Array.isArray(receipts)
            ? receipts.map((receipt) => Number(record(receipt).durationMs)).filter(Number.isFinite)
            : []
          if (!Number.isFinite(batchElapsedMs) || leafMs.length === 0) continue
          const maxLeafMs = Math.max(...leafMs)
          row.batchElapsedMs.push(batchElapsedMs)
          row.maxLeafMs.push(maxLeafMs)
          row.beyondLongestLeafMs.push(Math.max(0, batchElapsedMs - maxLeafMs))
        }
      }
    }
  }

  const results = Object.fromEntries(
    [...measurements.entries()].map(([label, row]) => [
      label,
      {
        trials: row.ms.length,
        errors: row.errors,
        completeEvidenceTrials: row.completeEvidenceTrials,
        medianMs: percentile(row.ms, 0.5),
        p90Ms: percentile(row.ms, 0.9),
        p95Ms: percentile(row.ms, 0.95),
        meanMs: Math.round((row.ms.reduce((sum, time) => sum + time, 0) / row.ms.length) * 100) / 100,
        avgResultBytes: Math.round(row.resultBytes / row.ms.length),
        ...(row.batchElapsedMs.length
          ? {
              meanBatchElapsedMs: Math.round(row.batchElapsedMs.reduce((sum, time) => sum + time, 0) / row.batchElapsedMs.length * 100) / 100,
              meanLongestLeafMs: Math.round(row.maxLeafMs.reduce((sum, time) => sum + time, 0) / row.maxLeafMs.length * 100) / 100,
              meanBeyondLongestLeafMs: Math.round(row.beyondLongestLeafMs.reduce((sum, time) => sum + time, 0) / row.beyondLongestLeafMs.length * 100) / 100,
            }
          : {}),
      },
    ]),
  )
  if ([...measurements.values()].some((row) => row.errors !== 0)) {
    throw new Error("Benchmark detected unsuccessful or semantically invalid tool outputs: " + JSON.stringify(results))
  }
  console.log(
    "OXP_BATCH_BENCH",
    JSON.stringify({
      source: "actual-disposable-OXP-modern-MCP",
      schemaFingerprint: OXP_STATIC_TRANSPORT.fingerprint,
      trialCount: trials,
      files: fileCount,
      workers,
      batchConcurrency,
      mixed,
      findOnly,
      lines,
      readLimit: limit,
      sourceVersion: process.versions.bun,
      results,
      note: "Rotated, warm local MCP waves. Complete-evidence counts verify the last requested line survives projection. Different payload sizes are not full-equivalence claims; not ChatGPT RTT, model selection, or causal inference.",
    }),
  )
  succeeded = true
} catch (error) {
  console.error("Disposable OXP benchmark failed", error)
  // Diagnostics are safe, bounded, sanitized, and process-local. Never dump
  // full prompts, credentials, real paths, or arbitrary user documents here.
  try {
    const { OxpDiagnostics } = await import("../../src/oxp/diagnostics")
    console.error("OXP_BATCH_BENCH_INCIDENTS", JSON.stringify(OxpDiagnostics.list({ limit: 8 })).slice(-4_000))
  } catch {
    /* The original benchmark failure remains authoritative. */
  }
} finally {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)))
  try {
    await OxpHost.stop()
    await OxpHost.dispose()
  } catch (error) {
    console.error("Disposable OXP benchmark failed to dispose OXP host", error)
    succeeded = false
  }
  // This is a verified disposable subprocess, not the user host. OpenFork's
  // background ChunkDB maintenance may outlive OXP after full host disposal.
  process.exit(succeeded ? 0 : 1)
}
