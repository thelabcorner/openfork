import { describe, expect, test } from "bun:test"
import { plainReviewDraft, reviewCriteria, queueReviewedDraft, supportedReviewWorkerModel, type CompletionControlResult, type CompletionControlIntent } from "./supervision-completion-control"

const intent: Extract<CompletionControlIntent, { action: "queue" }> = {
  action: "queue", workerSessionID: "ses_worker", supervisionID: "csm_pair", epoch: 1,
  expectedRevision: 2, task: "  Exact task.\nReport result.  ",
  acceptanceCriteria: ["Actual result"], allowOneCorrection: false,
}

describe("completion queue renderer boundary", () => {
  test("supports stable hard account pins without weakening the staged route restrictions", () => {
    const model = { providerID: "opencode", id: "fixture" }
    expect(supportedReviewWorkerModel(model)).toBe(true)
    expect(supportedReviewWorkerModel({ ...model, accountID: "account-B" })).toBe(true)
    expect(supportedReviewWorkerModel({ ...model, routeIntent: { kind: "account", accountID: "account-B" } })).toBe(true)
    expect(supportedReviewWorkerModel({ ...model, accountID: "account-B", routeIntent: { kind: "account", accountID: "account-B", pin: "hard" } })).toBe(true)
    for (const invalid of [
      { ...model, accountID: "cred_opaque" },
      { ...model, accountID: "account-A", routeIntent: { kind: "account", accountID: "account-B" } },
      { ...model, routeIntent: { kind: "account", accountID: "account-B", pin: "soft" } },
      { ...model, routeIntent: { kind: "strategy" } },
      { ...model, routeIntent: { kind: "public" } },
      { ...model, accountID: "" }, { ...model, routeIntent: { kind: "account" } },
    ]) expect(supportedReviewWorkerModel(invalid)).toBe(false)
  })
  test("accepts only the exact bounded plain-text draft", () => {
    expect(plainReviewDraft([{ type: "text", content: "  Exact task.\n" }, { type: "text", content: "Report result.  " }], 0)).toBe(intent.task)
    for (const value of ["", "  ", " /command", "x".repeat(1201), "\u202eunsafe", "\u0000bad"])
      expect(plainReviewDraft([{ type: "text", content: value }], 0)).toBeUndefined()
    expect(plainReviewDraft([{ type: "text", content: "ok" }], 1)).toBeUndefined()
    expect(plainReviewDraft([{ type: "text", content: "ok" }, { type: "file" }], 0)).toBeUndefined()
    expect(plainReviewDraft([{ type: "image" }], 0)).toBeUndefined()
  })
  test("criteria must contain one to four bounded lines", () => {
    expect(reviewCriteria("  Result  \r\n\n Test result ")).toEqual(["Result", "Test result"])
    for (const value of ["", "a\nb\nc\nd\ne", "x".repeat(257), "\u202eunsafe"])
      expect(reviewCriteria(value)).toBeUndefined()
  })
  test("cancel and uncertain or mismatched receipts never clear or retry", async () => {
    for (const result of [{ state: "cancelled" }, { state: "applied", revision: 4, queuedRootMessageID: "msg_root" },
      { state: "applied", revision: 3 }, { state: "applied", revision: 3, queuedRootMessageID: "bad" }, new Error("unknown")] as const) {
      let calls = 0
      let clears = 0
      const run = queueReviewedDraft({ url: "local", intent, platform: {
        available: async () => true,
        confirm: async () => { calls++; if (result instanceof Error) throw result; return result as CompletionControlResult },
      }, clearIfUnchanged: () => { clears++ } })
      if (!(result instanceof Error) && result.state === "cancelled") expect(await run).toEqual(result)
      else await expect(run).rejects.toThrow()
      expect(calls).toBe(1)
      expect(clears).toBe(0)
    }
  })
  test("only the exact applied queue receipt authorizes draft clearance", async () => {
    let cleared = 0
    const result = { state: "applied", revision: 3, queuedRootMessageID: "msg_root" } as const
    expect(await queueReviewedDraft({ url: "local", intent, platform: {
      available: async () => true,
      confirm: async (url, captured) => {
        expect(url).toBe("local")
        expect(captured).toEqual(intent)
        expect(captured).not.toBe(intent)
        expect(cleared).toBe(0)
        return result
      },
    }, clearIfUnchanged: () => { cleared++ } })).toEqual(result)
    expect(cleared).toBe(1)
  })
})