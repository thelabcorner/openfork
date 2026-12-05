import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { OxpBatch } from "../../src/oxp/batch"
import { OxpReadFanout } from "../../src/oxp/read-fanout"
import { OxpAuthority } from "../../src/oxp/authority"
import { OxpError } from "../../src/oxp/error"
import { OxpResult } from "../../src/oxp/result"
import { OxpSchema } from "../../src/oxp/schema"

const rootID = OxpSchema.RootID.make("11111111-1111-4111-8111-111111111111")
const location = (n: number) => ({
  id: "file_" + n,
  tool: "read" as const,
  args: { path: "file" + n + ".txt", offset: 1, limit: 12 },
})
const requests = (count: number, maxConcurrency = 3) =>
  ({ rootID, calls: Array.from({ length: count }, (_, i) => location(i)), maxConcurrency }) satisfies OxpBatch.Input
const read = (output = "hello"): OxpResult.CapabilityResult => ({ output, metadata: { offset: 1, nextOffset: 3 } })
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function authority(failEgress = false) {
  let admitted = 0
  let validated = 0
  const owner = {
    authorize: (req: unknown) => {
      admitted++
      return Effect.succeed({ request: req, revision: 1, connectorID: "test", authority: "read" })
    },
    revalidate: (value: unknown) => {
      validated++
      return failEgress
        ? Effect.fail(new OxpError.AuthRevoked({ detail: "Test egress revocation" }))
        : Effect.succeed(value)
    },
  } as unknown as OxpAuthority.Interface
  return { owner, counts: () => ({ admitted, validated }) }
}
const run = (
  input: OxpBatch.Input,
  leaf: Parameters<typeof OxpBatch.execute>[1],
  revoke = false,
  signal = new AbortController().signal,
) => {
  const fixture = authority(revoke)
  return { result: Effect.runPromise(OxpBatch.execute(input, leaf, fixture.owner, signal)), counts: fixture.counts }
}

describe("OXP first-class batch — pure whole-batch admission", () => {
  test("rejects duplicate IDs, unsafe child names, conflicting roots, and extra args without dispatch", () => {
    // Deliberately malformed wire inputs exercise rejection beyond the
    // compile-time discriminated tool schema.
    const cases = [
      { rootID, calls: [location(1), location(1)] },
      { rootID, calls: [{ id: "evil", tool: "process" as "read", args: { path: "p" } }] },
      { rootID, calls: [{ id: "__proto__", tool: "read", args: { path: "p" } }] },
      {
        rootID,
        calls: [{ id: "bad", tool: "read", args: { path: "p", rootID: "22222222-2222-4222-8222-222222222222" } }],
      },
      { rootID, calls: [{ id: "bad", tool: "read", args: { path: "p", reads: [{ path: "q" }] } }] },
      { rootID, calls: [{ id: "bad", tool: "read", args: { path: "p", action: "outline" } }] },
      { rootID, calls: [{ id: "bad", tool: "find", args: {} }] },
      { rootID, calls: [{ id: "bad", tool: "find", args: { glob: "a", unknown: 1 } }] },
      { rootID, calls: [{ id: "bad", tool: "read", args: JSON.parse('{"path":"x","__proto__":"bad"}') }] },
    ] as unknown as OxpBatch.Input[]
    for (const input of cases) expect(() => OxpBatch.plan(input)).toThrow()
  })

  test("an invalid last child never dispatches an earlier valid child", async () => {
    const input = {
      rootID,
      calls: [location(0), location(1), { id: "invalid", tool: "read", args: { path: "file2.txt", limit: "invalid" } }],
    } as unknown as OxpBatch.Input
    let runs = 0
    await expect(
      run(input, () => {
        runs++
        return Effect.succeed(read())
      }).result,
    ).rejects.toThrow()
    expect(runs).toBe(0)
  })

  test("strict schema cap and input-budget bound", () => {
    expect(() => OxpBatch.plan(requests(9))).toThrow()
    expect(() =>
      OxpBatch.plan({ rootID, calls: [{ id: "huge", tool: "read", args: { path: "x".repeat(18000) } }] }),
    ).toThrow()
  })
})

describe("OXP first-class batch — concurrency and results", () => {
  test("preserves a complete partial-line continuation without a skipping nextOffset", async () => {
    const continuation = { offset: 1, columnOffset: 2001, limit: 1, expectedFingerprint: "1:3000" }
    const { result } = run(requests(1), () => Effect.succeed({
      output: "prefix (incomplete line)",
      metadata: { offset: 1, truncated: true, continuation },
    }))
    const returned = (await result).structured as any
    expect(returned.results[0]?.metadata).toMatchObject({ continuation, truncated: true })
    expect(returned.results[0]?.metadata).not.toHaveProperty("nextOffset")
  })
  test("overlaps 3 delayed reads, retains input order despite reverse completion", async () => {
    let active = 0,
      peak = 0
    const order: string[] = []
    const { result, counts } = run(requests(3, 3), (_tool, args) =>
      Effect.promise(async () => {
        active++
        peak = Math.max(peak, active)
        const path = String(args.path)
        await delay(path.includes("file0") ? 70 : path.includes("file1") ? 35 : 8)
        order.push(path)
        active--
        return read(path)
      }),
    )
    const response = (await result).structured as any
    expect(response.summary).toMatchObject({ requested: 3, started: 3, succeeded: 3 })
    expect(response.results.map((r: any) => r.id)).toEqual(["file_0", "file_1", "file_2"])
    expect(response.results.map((r: any) => r.output)).toEqual(["file0.txt", "file1.txt", "file2.txt"])
    expect(order).toEqual(["file2.txt", "file1.txt", "file0.txt"])
    expect(peak).toBe(3)
    expect(counts()).toEqual({ admitted: 1, validated: 1 })
  })

  test("per-batch 2 and process-wide 6 limits across two concurrent batches", async () => {
    let active = 0,
      peak = 0
    const leaf = () =>
      Effect.promise(async () => {
        active++
        peak = Math.max(peak, active)
        await delay(25)
        active--
        return read()
      })
    await Promise.all([run(requests(8, 8), leaf).result, run(requests(8, 8), leaf).result])
    expect(peak).toBeLessThanOrEqual(6)
    expect(peak).toBeGreaterThan(1)
    active = 0
    peak = 0
    await run(requests(5, 2), leaf).result
    expect(peak).toBe(2)
  })

  test("keeps the three-leaf default for find and mixed batches under the shared six-leaf cap", async () => {
    let active = 0
    let peak = 0
    const leaf = () =>
      Effect.promise(async () => {
        active++
        peak = Math.max(peak, active)
        try {
          await delay(25)
          return read("needle")
        } finally {
          active--
        }
      })
    const findCalls = Array.from({ length: 8 }, (_, index) => ({
      id: `find_${index}`,
      tool: "find" as const,
      args: { grep: "needle", syntax: "literal" as const },
    }))

    const found = (await run({ rootID, calls: findCalls }, leaf).result).structured as any
    expect(found.summary).toMatchObject({ requested: 8, started: 8, succeeded: 8 })
    expect(peak).toBe(3)

    active = 0
    peak = 0
    const mixedCalls = [
      ...Array.from({ length: 4 }, (_, index) => location(index)),
      ...findCalls.slice(0, 4),
    ]
    const mixed = (await run({ rootID, calls: mixedCalls }, leaf).result).structured as any
    expect(mixed.summary).toMatchObject({ requested: 8, started: 8, succeeded: 8 })
    expect(peak).toBe(3)
  })

  test("shares the six-leaf process budget with concurrent specialized multi-reads", async () => {
    let active = 0
    let peak = 0
    const leaf = () =>
      Effect.promise(async () => {
        active++
        peak = Math.max(peak, active)
        try {
          await delay(25)
          return read()
        } finally {
          active--
        }
      })

    const specialized = () =>
      Effect.runPromise(
        OxpReadFanout.readWindows(Array.from({ length: 8 }, (_, index) => index), () => leaf()),
      )
    const [first, second, directA, directB] = await Promise.all([
      run(requests(8, 8), leaf).result,
      run(requests(8, 8), leaf).result,
      specialized(),
      specialized(),
    ])
    expect(first.structured).toMatchObject({ summary: { succeeded: 8 } })
    expect(second.structured).toMatchObject({ summary: { succeeded: 8 } })
    expect(directA).toHaveLength(8)
    expect(directB).toHaveLength(8)
    expect(peak).toBeGreaterThan(3)
    expect(peak).toBeLessThanOrEqual(OxpReadFanout.GLOBAL_CONCURRENCY)
  })

  test("independent failures preserve other siblings and stable child IDs", async () => {
    const response = (
      await run(requests(3), (_tool, args) =>
        String(args.path) === "file1.txt"
          ? Effect.fail(new OxpError.NotFound({ detail: "missing.txt" }))
          : Effect.succeed(read(String(args.path))),
      ).result
    ).structured as any
    expect(response.status).toBe("partial")
    expect(response.results.map((r: any) => r.status)).toEqual(["success", "error", "success"])
    expect(response.results[1].error.code).toBe("OXP_NOT_FOUND")
  })

  test("large output never invents a nextOffset after aggregate projection", async () => {
    const response = (await run(requests(1), () => Effect.succeed(read("a".repeat(48000)))).result).structured as any
    const item = response.results[0]
    expect(item.truncated).toBe(true)
    expect(item.output.length).toBeLessThan(25000)
    expect(item.metadata?.nextOffset).toBeUndefined()
    expect(item.retry.args.offset).toBe(1)
    expect(item.retry.args.limit).toBeLessThanOrEqual(40)
  })

  test("preserves a leaf's projected-window recovery even when the batch does not clip it again", async () => {
    const response = (await run(requests(1), () => Effect.succeed({
      output: "leaf projection",
      metadata: { offset: 7, truncated: true, projectionTruncated: true, retryOffset: 7, recommendedLimit: 3 },
    })).result).structured as any
    const item = response.results[0]
    expect(item.metadata).toMatchObject({ projectionTruncated: true, retryOffset: 7, recommendedLimit: 3 })
    expect(item.metadata.nextOffset).toBeUndefined()
    expect(item.retry.args).toMatchObject({ offset: 7, limit: 3 })
  })

  test("does not recommend expanding or repeating a minimum-size batch window", async () => {
    const response = (await run({ rootID, calls: [{ ...location(0), args: { path: "file0.txt", offset: 1, limit: 1 } }] },
      () => Effect.succeed(read("x".repeat(48000)))).result).structured as any
    const item = response.results[0]
    expect(item.truncated).toBe(true)
    expect(item.metadata.nextOffset).toBeUndefined()
    expect(item.retry.args.limit).toBe(1)
    expect(item.retry.reason).toContain("direct")
    expect(item.output).not.toContain("narrower window")
  })

  test("distinguishes normal continuation from a leaf that cannot recover by shrinking", async () => {
    const response = (await run({ rootID, calls: [location(0), { ...location(1), args: { path: "file1.txt", offset: 7, limit: 1 } }] },
      (_tool, args) => Effect.succeed(args.path === "file0.txt"
        ? { output: "ordinary page", metadata: { offset: 1, nextOffset: 13, truncated: true } }
        : { output: "leaf projection", metadata: { offset: 7, projectionTruncated: true, retryOffset: 7, recommendedLimit: 1 } })).result).structured as any
    expect(response.results[0].metadata.nextOffset).toBe(13)
    expect(response.results[0].retry).toBeUndefined()
    expect(response.results[1].truncated).toBe(true)
    expect(response.results[1].retry).toBeUndefined()
    expect(response.results[1].metadata.recoveryUnavailable).toContain("one-entry")
    expect(response.results[1].metadata.nextOffset).toBeUndefined()
    expect(response.results[1].metadata.recommendedLimit).toBeUndefined()
  })

  test("eight large Unicode children respect an aggregate byte budget without skipping continuations", async () => {
    const response = (await run(requests(8, 8), () => Effect.succeed(read("αβγ\\n".repeat(32000)))).result)
      .structured as any
    const outputs = response.results.map((item: any) => item.output ?? "")
    expect(Buffer.byteLength(outputs.join(""), "utf8")).toBeLessThanOrEqual(112 * 1024)
    for (const item of response.results) {
      expect(item.status).toBe("success")
      expect(item.truncated).toBe(true)
      expect(item.retry.args.offset).toBe(1)
      expect(item.metadata?.nextOffset).toBeUndefined()
    }
    expect(Buffer.byteLength(JSON.stringify(response), "utf8")).toBeLessThanOrEqual(160 * 1024)
  })

  test("media and afterResponse results fail per child rather than being silently dropped", async () => {
    const response = (
      await run(requests(2), (_tool, args) =>
        Effect.succeed(
          String(args.path).includes("file0")
            ? { output: "media", mediaContent: [{ type: "image" as const, data: "AAAA", mimeType: "image/png" }] }
            : read(),
        ),
      ).result
    ).structured as any
    expect(response.results.map((r: any) => r.status)).toEqual(["error", "success"])
    expect(response.results[0].error.code).toBe("OXP_BATCH_MEDIA_UNSUPPORTED")
  })

  test("egress revocation suppresses all previously completed sibling payloads", async () => {
    await expect(run(requests(2), () => Effect.succeed(read("private")), true).result).rejects.toThrow()
  })

  test("fail_fast does not admit all queued children and marks unfinished siblings", async () => {
    let starts = 0
    const response = (
      await run(
        {
          ...requests(8, 2),
          failurePolicy: "fail_fast",
        },
        (_tool, args) => {
          starts++
          return args.path === "file0.txt"
            ? Effect.fail(new OxpError.NotFound({ detail: "first failed" }))
            : Effect.promise(async () => {
                await delay(30)
                return read()
              })
        },
      ).result
    ).structured as any
    expect(starts).toBeLessThanOrEqual(2)
    expect(response.status).toBe("failed")
    expect(response.results[0].status).toBe("error")
    expect(response.results[0].error.code).toBe("OXP_NOT_FOUND")
    expect(response.results.length).toBe(8)
    expect(
      response.summary.succeeded + response.summary.failed + response.summary.skipped + response.summary.cancelled,
    ).toBe(8)
  })

  test("fail_fast distinguishes an already dispatched sibling from queued work", async () => {
    let release!: () => void
    const secondStarted = new Promise<void>((resolve) => { release = resolve })
    const response = (await run({ ...requests(5, 2), failurePolicy: "fail_fast" }, (_tool, args) =>
      args.path === "file0.txt"
        ? Effect.promise(() => secondStarted).pipe(Effect.flatMap(() => Effect.fail(new OxpError.NotFound({ detail: "first failed" }))))
        : Effect.sync(() => release()).pipe(Effect.andThen(Effect.never)),
    ).result).structured as any
    expect(response.results.map((item: any) => item.status)).toEqual(["error", "cancelled", "skipped", "skipped", "skipped"])
    expect(response.results[1].durationMs).toBeGreaterThanOrEqual(0)
    expect(response.results[2].durationMs).toBeUndefined()
    expect(response.summary).toMatchObject({ started: 2, failed: 1, cancelled: 1, skipped: 3 })
  })

  test("parent cancellation prevents unstarted work", async () => {
    const controller = new AbortController()
    let starts = 0
    const { result } = run(
      requests(8, 2),
      () =>
        Effect.promise(async () => {
          starts++
          await delay(70)
          return read()
        }),
      false,
      controller.signal,
    )
    await delay(10)
    controller.abort()
    const response = (await result).structured as any
    expect(response.status).toBe("cancelled")
    expect(starts).toBeLessThanOrEqual(2)
  })
})
