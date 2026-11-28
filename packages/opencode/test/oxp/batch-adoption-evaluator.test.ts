import { test, expect } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { readFileSync, writeFileSync, unlinkSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const corpusPath = path.resolve(import.meta.dir, "batch-adoption-corpus.json")
const scriptPath = path.resolve(import.meta.dir, "../../script/eval-oxp-batch-adoption.ts")
const corpusHash = createHash("sha256").update(readFileSync(corpusPath)).digest("hex")

type Step = { name: string; args?: Record<string, unknown>; wave?: number; startMs?: number; endMs?: number }
type Run = {
  scenarioId: string
  arm: "baseline" | "candidate"
  modelFamily: string
  model: string
  attempt: number
  schemaFingerprint: string
  steps: Step[]
  oracle?: { status: "pass" | "fail" | "unavailable"; evidence?: string }
}
function trajectory(scenarioId: string, steps: Step[]): Run {
  return {
    scenarioId,
    arm: "candidate",
    modelFamily: "synthetic-test-model",
    model: "no-inference-performed",
    attempt: 1,
    schemaFingerprint: "unit-test-only",
    steps,
  }
}
function execute(args: string[]) {
  return Bun.spawnSync([process.execPath, scriptPath, ...args], {
    cwd: path.resolve(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  })
}
function withRuns(runs: Run[], hash = corpusHash) {
  const file = path.join(os.tmpdir(), "oxp-batch-eval-unit-" + randomUUID() + ".json")
  writeFileSync(file, JSON.stringify({ corpusHash: hash, runs }))
  try {
    return execute(["--trace=" + file])
  } finally {
    unlinkSync(file)
  }
}
function stdout(result: ReturnType<typeof execute>): any {
  return JSON.parse(new TextDecoder().decode(result.stdout))
}

test("OXP batch adoption scorer exports blind prompts without eligibility/answer leakage", () => {
  const result = execute(["--prompts"])
  expect(result.exitCode).toBe(0)
  const parsed = stdout(result)
  expect(parsed.corpusHash).toBe(corpusHash)
  expect(parsed.prompts).toHaveLength(54)
  for (const row of parsed.prompts) {
    expect(Object.keys(row).sort()).toEqual(["id", "prompt"])
  }
})

test("OXP adoption metrics exclude status/discovery setup and never infer concurrency from absent timestamps", () => {
  const runs = [
    trajectory("E01", [
      { name: "openfork_info", args: { action: "status" }, wave: 0 },
      { name: "capability", args: { action: "list" }, wave: 0 },
      { name: "openfork_batch", args: { calls: [{ id: "a" }, { id: "b" }] }, wave: 1 },
    ]),
    trajectory("E02", [
      { name: "read", args: { path: "a.txt" } },
      { name: "read", args: { path: "b.txt" } },
    ]),
    trajectory("E03", [
      { name: "read", args: { path: "a.txt" }, startMs: 20, endMs: 30 },
      { name: "read", args: { path: "b.txt" }, startMs: 22, endMs: 28 },
    ]),
    trajectory("E04", [{ name: "read", args: { reads: [{ path: "a.txt" }, { path: "b.txt" }] } }]),
    trajectory("E05", [
      { name: "find", args: { grep: "OxpBatch" }, wave: 0 },
      { name: "openfork_batch", args: { calls: [{ id: "a" }, { id: "b" }] }, wave: 1 },
    ]),
    trajectory("E06", [{ name: "openfork_batch", args: { calls: [{ id: "single" }] } }]),
    trajectory("N01", [{ name: "openfork_batch", args: { calls: [{ id: "a" }, { id: "b" }] } }]),
    trajectory("N25", [{ name: "code", args: { action: "run" } }]),
  ]
  const result = withRuns(runs)
  expect(result.exitCode).toBe(0)
  const parsed = stdout(result)
  const metrics = parsed.selectionSummary.candidate
  expect(metrics.eligible).toBe(6)
  expect(metrics.directBatchFirstWorkWave).toBe(2)
  expect(metrics.eligibleAnyBatch).toBe(3)
  expect(metrics.eligibleNativeConcurrentFirstWave).toBe(1)
  expect(metrics.prematureBatchOnIneligibleFirstWave).toBe(1)
  expect(metrics.underfilledBatchToolTrajectories).toBe(1)
  expect(metrics.unnecessaryToolUseOnNoToolPrompt).toBe(1)
  expect(metrics.unsolicitedCodeModeTrajectories).toBe(1)
  expect(metrics.independentOracleProofs).toBe(0)
  expect(metrics.verifiedTaskSuccessRate).toBeNull()
  expect(parsed.blindCandidateCoverageComplete).toBe(false)
  expect(parsed.perScenario.E01.candidate.directBatchFirstWorkWave).toBe(1)
  expect(parsed.perScenario.E05.candidate.directBatchFirstWorkWave).toBe(0)
})

test("OXP adoption scorer rejects stale corpus, fabricated proof without evidence, and invalid overlapping intervals", () => {
  const good = trajectory("E01", [{ name: "read", args: { path: "a.txt" } }])
  expect(withRuns([good], "wrong-hash").exitCode).not.toBe(0)
  expect(withRuns([{ ...good, oracle: { status: "pass" } }]).exitCode).not.toBe(0)
  expect(withRuns([{ ...good, steps: [{ name: "read", startMs: 20, endMs: 10 }] }]).exitCode).not.toBe(0)
})

test("OXP adoption scorer requires unique trajectories and detects unsupported mode claims", () => {
  const sample = trajectory("E01", [])
  expect(withRuns([sample, sample]).exitCode).not.toBe(0)
  const result = withRuns([sample])
  expect(result.exitCode).toBe(0)
  expect(stdout(result).evaluation).toBe("CAPTURED_TRACES_ONLY")
})
