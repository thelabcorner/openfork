import { test, expect } from "bun:test"
import path from "node:path"

test("isolated real-MCP OXP batch benchmark exits cleanly and verifies mixed evidence", async () => {
  const script = path.resolve(import.meta.dir, "../../script/measure-oxp-batch-runtime.ts")
  const child = Bun.spawn(
    [process.execPath, script, "--trials=2", "--files=2", "--workers=2", "--lines=20", "--limit=5", "--mixed"],
    {
      cwd: path.resolve(import.meta.dir, "../.."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  let expired = false
  const deadline = setTimeout(() => {
    expired = true
    child.kill()
  }, 30_000)
  try {
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(expired).toBe(false)
    expect(exit, err.slice(-2000)).toBe(0)
    const data: unknown = JSON.parse(out)
    expect(data).toMatchObject({
      source: "actual-disposable-OXP-modern-MCP",
      trialCount: 2,
      workers: 2,
      mixed: true,
    })
    if (!data || typeof data !== "object" || !("results" in data) ||
      !data.results || typeof data.results !== "object" || Array.isArray(data.results)) {
      throw new Error("Benchmark receipt is missing structured results")
    }
    const entries = Object.entries(data.results)
    expect(entries.map(([name]) => name).sort()).toEqual(["first-class-batch", "native-concurrent", "sequential"])
    for (const [, value] of entries) {
      expect(value).toMatchObject({ trials: 2, errors: 0, completeEvidenceTrials: 2 })
      if (!value || typeof value !== "object" || !("medianMs" in value) || typeof value.medianMs !== "number") {
        throw new Error("Benchmark receipt has no numeric median")
      }
      expect(value.medianMs).toBeGreaterThan(0)
    }
  } finally {
    clearTimeout(deadline)
    if (child.exitCode === null) child.kill()
  }
}, 45_000)

test("isolated real-MCP benchmark verifies multiple independent find calls and batch receipts", async () => {
  const script = path.resolve(import.meta.dir, "../../script/measure-oxp-batch-runtime.ts")
  const child = Bun.spawn(
    [process.execPath, script, "--trials=2", "--files=3", "--workers=1", "--lines=20", "--limit=5", "--find-only"],
    {
      cwd: path.resolve(import.meta.dir, "../.."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  let expired = false
  const deadline = setTimeout(() => {
    expired = true
    child.kill()
  }, 30_000)
  try {
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(expired).toBe(false)
    expect(exit, err.slice(-2000)).toBe(0)
    const data: unknown = JSON.parse(out)
    expect(data).toMatchObject({
      source: "actual-disposable-OXP-modern-MCP",
      trialCount: 2,
      files: 3,
      workers: 1,
      batchConcurrency: 3,
      findOnly: true,
      results: {
        sequential: { trials: 2, errors: 0, completeEvidenceTrials: 2 },
        "native-concurrent": { trials: 2, errors: 0, completeEvidenceTrials: 2 },
        "first-class-batch": { trials: 2, errors: 0, completeEvidenceTrials: 2 },
      },
    })
    const batch = (data as { results: Record<string, { meanBatchElapsedMs?: number }> }).results["first-class-batch"]
    expect(batch.meanBatchElapsedMs).toBeGreaterThan(0)
  } finally {
    clearTimeout(deadline)
    if (child.exitCode === null) child.kill()
  }
}, 45_000)
