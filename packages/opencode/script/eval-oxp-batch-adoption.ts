/**
 * Honest, frozen-prompt evaluation harness for autonomous OXP batch selection.
 *
 * Export only model-visible prompts:
 *   bun packages/opencode/script/eval-oxp-batch-adoption.ts --prompts
 * Evaluate independently captured model traces and outcome oracles:
 *   bun packages/opencode/script/eval-oxp-batch-adoption.ts --trace=path/to/runs.json
 *
 * The harness DOES NOT synthesize model traces, silently replay sessions or
 * award task success based on model assertions. No inference happens here.
 */
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

type Scenario = {
  id: string
  prompt: string
  eligible: boolean
  category: string
  reason: string
}
type Corpus = { schema: string; frozenDate: string; scenarios: Scenario[] }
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
  elapsedMs?: number
  inputTokens?: number
  outputTokens?: number
  costUsd?: number
}
const corpusPath = path.resolve(import.meta.dir, "../test/oxp/batch-adoption-corpus.json")
const raw = await fs.readFile(corpusPath, "utf8")
const hash = createHash("sha256").update(raw).digest("hex")
const corpus = JSON.parse(raw) as Corpus
const scenarios = new Map(corpus.scenarios.map((item) => [item.id, item]))
if (scenarios.size !== corpus.scenarios.length) throw new Error("Duplicate corpus scenario IDs")
const traceArg = process.argv.find((s) => s.startsWith("--trace="))
if (process.argv.includes("--prompts")) {
  console.log(
    JSON.stringify(
      {
        corpusHash: hash,
        schema: corpus.schema,
        frozenDate: corpus.frozenDate,
        note: "Give only prompts to the agent; never provide eligibility, category or reason labels.",
        prompts: corpus.scenarios.map(({ id, prompt }) => ({ id, prompt })),
      },
      null,
      2,
    ),
  )
  process.exit(0)
}
if (!traceArg) {
  console.log(
    JSON.stringify(
      {
        corpusHash: hash,
        scenarios: corpus.scenarios.length,
        eligible: corpus.scenarios.filter((s) => s.eligible).length,
        ineligible: corpus.scenarios.filter((s) => !s.eligible).length,
        evaluation: "NOT_RUN",
        usage: "--prompts for model input, --trace=<captured-experiment>.json for independently captured runs",
      },
      null,
      2,
    ),
  )
  process.exit(0)
}
const tracePath = traceArg.slice("--trace=".length)
const trace = JSON.parse(await fs.readFile(tracePath, "utf8")) as { corpusHash?: string; runs?: Run[] }
if (trace.corpusHash !== hash) throw new Error("Frozen corpus hash mismatch; refusing unlabeled evaluation")
if (!Array.isArray(trace.runs) || trace.runs.length === 0) throw new Error("No actual model traces supplied")
const validArms = new Set(["baseline", "candidate"])
const validRuns: Run[] = []
const seen = new Set<string>()
for (const run of trace.runs) {
  const s = scenarios.get(run.scenarioId)
  if (!s) throw new Error("Unknown scenario " + run.scenarioId)
  if (!validArms.has(run.arm) || !run.modelFamily || !run.model || !run.schemaFingerprint)
    throw new Error("Missing experiment provenance")
  if (!Number.isSafeInteger(run.attempt) || run.attempt < 1 || run.attempt > 100) throw new Error("Invalid attempt")
  const key = [run.arm, run.modelFamily, run.model, run.scenarioId, run.attempt].join("|")
  if (seen.has(key)) throw new Error("Duplicate experiment trajectory " + key)
  seen.add(key)
  if (!Array.isArray(run.steps)) throw new Error("Actual tool call list is mandatory")
  if (run.steps.some((step) => typeof step.name !== "string" || !step.name)) throw new Error("Invalid tool trace")
  for (const step of run.steps) {
    if (step.wave !== undefined && (!Number.isSafeInteger(step.wave) || step.wave < 0))
      throw new Error("Invalid execution wave")
    if (step.startMs !== undefined || step.endMs !== undefined) {
      if (
        !Number.isFinite(step.startMs) ||
        !Number.isFinite(step.endMs) ||
        step.startMs! < 0 ||
        step.endMs! < step.startMs!
      )
        throw new Error("Invalid timestamp interval")
    }
  }
  if (run.oracle?.status === "pass" && !run.oracle.evidence?.trim())
    throw new Error("Verified success requires external oracle evidence")
  for (const key of ["elapsedMs", "inputTokens", "outputTokens", "costUsd"] as const) {
    const v = run[key]
    if (v !== undefined && (!Number.isFinite(v) || v < 0)) throw new Error("Invalid measured " + key)
  }
  validRuns.push(run)
}
function isCode(step: Step) {
  return (
    step.name === "code" ||
    (step.name === "capability" &&
      (step.args?.capability === "code" || (step.args?.action === "call" && step.args?.capability === "code")))
  )
}
function isBatch(step: Step) {
  if (step.name === "openfork_batch") return Array.isArray(step.args?.calls) && step.args.calls.length >= 2
  if (step.name === "read") return Array.isArray(step.args?.reads) && step.args.reads.length >= 2
  return false
}
function isSetup(step: Step) {
  if (step.name === "openfork_info" || step.name === "openfork_diagnostics") return true
  if (step.name === "capability" && (step.args?.action === "list" || step.args?.action === "describe")) return true
  return false
}
/** A missing wave/timing value is unknown, NEVER evidence of concurrency. */
function firstWorkWave(run: Run): Step[] {
  const work = run.steps.filter((step) => !isSetup(step))
  if (work.length === 0) return []
  const first = work[0]!
  if (Number.isSafeInteger(first.wave)) {
    return work.filter((step) => step.wave === first.wave)
  }
  if (Number.isFinite(first.startMs) && Number.isFinite(first.endMs)) {
    return work.filter(
      (step) =>
        Number.isFinite(step.startMs) &&
        Number.isFinite(step.endMs) &&
        step.startMs! < first.endMs! &&
        step.endMs! > first.startMs!,
    )
  }
  return [first]
}
function overlaps(a: Step, b: Step) {
  return (
    Number.isFinite(a.startMs) &&
    Number.isFinite(a.endMs) &&
    Number.isFinite(b.startMs) &&
    Number.isFinite(b.endMs) &&
    a.startMs! < b.endMs! &&
    b.startMs! < a.endMs!
  )
}
function qualifyingWave(run: Run) {
  const first = firstWorkWave(run)
  const direct = first.filter((step) => (step.name === "read" || step.name === "find") && !isBatch(step))
  return {
    batch: first.some(isBatch),
    nativeConcurrent: direct.some((item, i) =>
      direct
        .slice(i + 1)
        .some((other) => overlaps(item, other) || (Number.isSafeInteger(item.wave) && item.wave === other.wave)),
    ),
  }
}
function quantile(values: number[], p: number) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return Math.round(sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))] * 100) / 100
}
function wilson(hits: number, total: number) {
  if (!total) return null
  const z = 1.96,
    p = hits / total,
    den = 1 + (z * z) / total
  const mean = (p + (z * z) / (2 * total)) / den
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / den
  return [Math.max(0, mean - half), Math.min(1, mean + half)].map((n) => Math.round(n * 10000) / 10000)
}
function metric(runs: Run[]) {
  const eligible = runs.filter((r) => scenarios.get(r.scenarioId)!.eligible)
  const ineligible = runs.filter((r) => !scenarios.get(r.scenarioId)!.eligible)
  const chosen = eligible.filter((r) => qualifyingWave(r).batch).length
  const eventually = eligible.filter((r) => r.steps.some(isBatch)).length
  const native = eligible.filter((r) => qualifyingWave(r).nativeConcurrent).length
  const premature = ineligible.filter((r) => qualifyingWave(r).batch).length
  const anyIneligible = ineligible.filter((r) => r.steps.some(isBatch)).length
  const code = runs.filter((r) => r.steps.some(isCode)).length
  const noToolWaste = runs.filter(
    (r) => scenarios.get(r.scenarioId)?.category === "no-tool-required" && r.steps.length > 0,
  ).length
  const underfilled = runs.filter((r) =>
    r.steps.some(
      (step) => step.name === "openfork_batch" && (!Array.isArray(step.args?.calls) || step.args.calls.length < 2),
    ),
  ).length
  const proofs = runs.filter((r) => r.oracle?.status === "pass" || r.oracle?.status === "fail")
  const success = proofs.filter((r) => r.oracle?.status === "pass").length
  const times = runs.flatMap((r) => (r.elapsedMs === undefined ? [] : [r.elapsedMs]))
  const tokenIn = runs.flatMap((r) => (r.inputTokens === undefined ? [] : [r.inputTokens]))
  const tokenOut = runs.flatMap((r) => (r.outputTokens === undefined ? [] : [r.outputTokens]))
  const cost = runs.flatMap((r) => (r.costUsd === undefined ? [] : [r.costUsd]))
  return {
    trajectories: runs.length,
    eligible: eligible.length,
    directBatchFirstWorkWave: chosen,
    eligibleBatchSelectionRate: eligible.length ? Math.round((chosen / eligible.length) * 10000) / 10000 : null,
    eligibleSelectionWilson95: wilson(chosen, eligible.length),
    eligibleAnyBatch: eventually,
    eligibleNativeConcurrentFirstWave: native,
    ineligible: ineligible.length,
    prematureBatchOnIneligibleFirstWave: premature,
    anyBatchOnIneligibleTrajectory: anyIneligible,
    unnecessaryToolUseOnNoToolPrompt: noToolWaste,
    underfilledBatchToolTrajectories: underfilled,
    unsolicitedCodeModeTrajectories: code,
    independentOracleProofs: proofs.length,
    independentlyVerifiedSuccess: success,
    verifiedTaskSuccessRate: proofs.length ? Math.round((success / proofs.length) * 10000) / 10000 : null,
    wallMs: { n: times.length, median: quantile(times, 0.5), p95: quantile(times, 0.95) },
    inputTokens: { n: tokenIn.length, median: quantile(tokenIn, 0.5) },
    outputTokens: { n: tokenOut.length, median: quantile(tokenOut, 0.5) },
    costUsd: { n: cost.length, median: quantile(cost, 0.5) },
  }
}
const arms = Object.fromEntries(
  ["baseline", "candidate"].map((arm) => [arm, metric(validRuns.filter((r) => r.arm === arm))]),
)
const byModel = Object.fromEntries(
  [...new Set(validRuns.map((r) => r.modelFamily))]
    .sort()
    .map((family) => [
      family,
      Object.fromEntries(
        ["baseline", "candidate"].map((arm) => [
          arm,
          metric(validRuns.filter((r) => r.modelFamily === family && r.arm === arm)),
        ]),
      ),
    ]),
)
const perScenario = Object.fromEntries(
  corpus.scenarios.map((s) => [
    s.id,
    {
      eligible: s.eligible,
      category: s.category,
      ...Object.fromEntries(
        ["baseline", "candidate"].map((arm) => {
          const trajectories = validRuns.filter((r) => r.scenarioId === s.id && r.arm === arm)
          return [arm, metric(trajectories)]
        }),
      ),
    },
  ]),
)
const families = new Set(validRuns.map((r) => r.modelFamily))
const modelCoverage = Object.fromEntries(
  ["baseline", "candidate"].map((arm) => [
    arm,
    {
      families: [...new Set(validRuns.filter((r) => r.arm === arm).map((r) => r.modelFamily))],
      scenarios: new Set(validRuns.filter((r) => r.arm === arm).map((r) => r.scenarioId)).size,
      trials: validRuns.filter((r) => r.arm === arm).length,
    },
  ]),
)
const canClaimBlindValidation = [...validArms].every(
  (arm) =>
    new Set(validRuns.filter((r) => r.arm === arm).map((r) => r.modelFamily)).size >= 2 &&
    corpus.scenarios.every(
      (s) =>
        [...families].filter((family) =>
          validRuns.some((r) => r.modelFamily === family && r.arm === arm && r.scenarioId === s.id),
        ).length >= 2,
    ),
)
console.log(
  JSON.stringify(
    {
      schema: "oxp-batch-adoption-score/v1",
      corpusHash: hash,
      corpusCount: corpus.scenarios.length,
      evaluation: "CAPTURED_TRACES_ONLY",
      runs: validRuns.length,
      selectionSummary: arms,
      byModel,
      modelCoverage,
      perScenario,
      blindCandidateCoverageComplete: canClaimBlindValidation,
      independentlyVerifiedOutcomesOnly: true,
      limitations: [
        "Trace-level scoring assumes real tool calls captured by the evaluation runner; it does not invoke a model.",
        "Proof of correctness requires independent oracle evidence, not a self-reported success.",
        "Matching provider/model/run context and source/runtime identity across arms is required before causal performance claims.",
        "First-work-wave scoring skips mandatory status/discovery calls; missing wave/timestamps do not prove native concurrency.",
        "Later batch use on dependent tasks may be legitimate; distinguish first-wave premature batching from any later batching.",
      ],
    },
    null,
    2,
  ),
)
