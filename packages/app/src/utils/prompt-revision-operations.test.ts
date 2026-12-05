import { describe, expect, test } from "bun:test"
import type { CompatibleApi } from "./server-compat"
import { createPromptRevisionOperations, waitForPromptRevision } from "./prompt-revision-operations"

type Api = CompatibleApi["promptRevisor"]
type Request = Parameters<Api["revise"]>[0]
type Result = Awaited<ReturnType<Api["revise"]>>

function gate<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const revision = (prompt: string): Result => ({ type: "revision", prompt, references: [], tools: [], rounds: 1, artifactID: "artifact-" + prompt })
const input = (name: string) => ({
  key: "session:" + name, directory: "/repo/" + name, promptFingerprint: "parts-" + name,
  operationID: "operation-" + name, sessionID: name, prompt: "draft " + name, guidance: "guidance " + name,
})
const api = (revise: Api["revise"], cancel: Api["cancel"] = async () => true): Api => ({
  revise, cancel, progress: async () => null, runStatus: async () => null,
})

describe("connection-owned prompt revision operations", () => {
  test("navigation before hashing completes does not lose submission; concurrent sessions and returning observers share exactly one run each", async () => {
    const hashA = gate<string>()
    const admittedA = gate<Request>()
    const admittedB = gate<Request>()
    const resultA = gate<Result>()
    const resultB = gate<Result>()
    const calls: Request[] = []
    const owner = createPromptRevisionOperations(api(async (request) => {
      calls.push(request)
      if (request.sessionID === "A") { admittedA.resolve(request); return resultA.promise }
      admittedB.resolve(request)
      return resultB.promise
    }), ({ directory }) => directory.endsWith("/A") ? hashA.promise : Promise.resolve("hash-B"))
    const a = owner.start(input("A"))!
    expect(owner.find("session:A")).toBe(a)
    expect(owner.start(input("A"))).toBeUndefined()
    const observerA = new AbortController()
    const abandoned = waitForPromptRevision(a, observerA.signal)
    observerA.abort()
    expect(await abandoned).toBeUndefined()
    expect(calls).toHaveLength(0)
    const b = owner.start(input("B"))!
    const requestB = await admittedB.promise
    expect(requestB.target).toEqual({ kind: "prompt", key: "session:B", sourceFingerprint: "hash-B" })
    hashA.resolve("hash-A")
    const requestA = await admittedA.promise
    expect(requestA.target).toEqual({ kind: "prompt", key: "session:A", sourceFingerprint: "hash-A" })
    expect(requestA.location).toEqual({ directory: "/repo/A" })
    expect(requestA.sessionID).toBe("A")
    expect(requestA.prompt).toBe("draft A")
    expect(requestA.guidance).toBe("guidance A")
    expect(requestA.operationID).toBe("operation-A")
    expect(requestA.signal?.aborted).toBe(false)
    const observerB = new AbortController()
    const abandonedB = waitForPromptRevision(b, observerB.signal)
    observerB.abort()
    expect(await abandonedB).toBeUndefined()
    expect(requestB.signal?.aborted).toBe(false)
    const returning = waitForPromptRevision(owner.find("session:A")!, new AbortController().signal)
    resultB.resolve(revision("B"))
    resultA.resolve(revision("A"))
    expect(await returning).toEqual({ type: "result", result: revision("A") })
    expect(await b.outcome).toEqual({ type: "result", result: revision("B") })
    expect(owner.find("session:A")).toBeUndefined()
    expect(owner.find("session:B")).toBeUndefined()
    expect(calls).toHaveLength(2)
  })

  test("explicit stop before admission prevents any POST", async () => {
    const hash = gate<string>()
    let posted = 0
    let cancelled = 0
    const owner = createPromptRevisionOperations(api(async () => { posted++; return revision("A") }, async () => { cancelled++; return true }), () => hash.promise)
    const operation = owner.start(input("A"))!
    expect(await operation.cancel()).toBe(true)
    hash.resolve("hash")
    expect(await operation.outcome).toEqual({ type: "cancelled" })
    expect(posted).toBe(0)
    expect(cancelled).toBe(0)
    expect(owner.find(operation.key)).toBeUndefined()
  })

  test("only explicit stop cancels the exact admitted run, then aborts its transport", async () => {
    const admitted = gate<Request>()
    const result = gate<Result>()
    const ack = gate<boolean>()
    const cancels: Parameters<Api["cancel"]>[0][] = []
    const owner = createPromptRevisionOperations(api(async (request) => {
      admitted.resolve(request)
      request.signal?.addEventListener("abort", () => result.reject(new Error("aborted")), { once: true })
      return result.promise
    }, async (request) => { cancels.push(request); return ack.promise }), async () => "hash")
    const operation = owner.start(input("A"))!
    const request = await admitted.promise
    const observer = new AbortController()
    const waiting = waitForPromptRevision(operation, observer.signal)
    observer.abort()
    expect(await waiting).toBeUndefined()
    expect(request.signal?.aborted).toBe(false)
    const stopping = operation.cancel()
    expect(operation.cancel()).toBe(stopping)
    expect(cancels).toEqual([{ kind: "prompt", key: "session:A", operationID: "operation-A" }])
    expect(request.signal?.aborted).toBe(false)
    ack.resolve(true)
    expect(await stopping).toBe(true)
    expect(await operation.outcome).toEqual({ type: "cancelled" })
    expect(request.signal?.aborted).toBe(true)
    expect(owner.find(operation.key)).toBeUndefined()
  })

  test("server owners isolate identical session keys; failed operations release their slot", async () => {
    const failure = new Error("provider failed")
    const first = createPromptRevisionOperations(api(async () => { throw failure }), async () => "hash", async () => {})
    const second = createPromptRevisionOperations(api(async () => revision("B")), async () => "hash")
    const a = first.start(input("A"))!
    const b = second.start(input("A"))!
    expect(await a.outcome).toEqual({ type: "error", error: failure })
    expect(await b.outcome).toEqual({ type: "result", result: revision("B") })
    expect(first.find(a.key)).toBeUndefined()
    expect(second.find(b.key)).toBeUndefined()
  })

  test("Stop before a stalled digest releases the slot without waiting for the digest", async () => {
    const hash = gate<string>()
    let posted = 0
    const owner = createPromptRevisionOperations(api(async () => { posted++; return revision("unexpected") }), () => hash.promise)
    const operation = owner.start(input("A"))!
    await Promise.resolve()
    expect(await operation.cancel()).toBe(true)
    expect(await operation.outcome).toEqual({ type: "cancelled" })
    expect(owner.find(operation.key)).toBeUndefined()
    expect(posted).toBe(0)
    hash.resolve("hash")
    await Promise.resolve()
    expect(posted).toBe(0)
  })

  test("a failed Stop keeps transport and result alive and allows an explicit retry", async () => {
    const admitted = gate<Request>()
    const result = gate<Result>()
    const ack = gate<boolean>()
    let attempts = 0
    const owner = createPromptRevisionOperations(api(async (request) => {
      admitted.resolve(request)
      return result.promise
    }, async () => ++attempts === 1 ? false : ack.promise), async () => "hash")
    const operation = owner.start(input("A"))!
    const request = await admitted.promise
    expect(await operation.cancel()).toBe(false)
    expect(request.signal?.aborted).toBe(false)
    expect(owner.find(operation.key)).toBe(operation)
    const retry = operation.cancel()
    expect(attempts).toBe(2)
    result.resolve(revision("A"))
    ack.resolve(false)
    expect(await retry).toBe(false)
    expect(await operation.outcome).toEqual({ type: "result", result: revision("A") })
    expect(request.signal?.aborted).toBe(false)
  })

  test("an interrupted POST reconciles exact running and completed receipts without another POST", async () => {
    const reads: string[] = []
    let posts = 0
    let tick = 0
    const revisor = api(async () => { posts++; throw new Error("response lost") })
    revisor.runStatus = async (request) => {
      reads.push(request.operationID!)
      if (++tick === 1) return null
      if (tick === 2) return { state: "running", sourceFingerprint: "hash", operationID: "operation-A", startedAt: 1 }
      if (tick === 3) throw new Error("temporarily offline")
      return { state: "completed", sourceFingerprint: "hash", operationID: "operation-A", artifactID: "artifact-A", at: 2 }
    }
    const owner = createPromptRevisionOperations(revisor, async () => "hash", async () => {})
    const operation = owner.start(input("A"))!
    expect(await operation.outcome).toEqual({ type: "recovered", artifactID: "artifact-A" })
    expect(posts).toBe(1)
    expect(reads).toEqual(Array(4).fill("operation-A"))
    expect(owner.find(operation.key)).toBeUndefined()
  })

  test("a different generation's receipt is never accepted as completion", async () => {
    const error = new Error("response lost")
    const revisor = api(async () => { throw error })
    let reads = 0
    revisor.runStatus = async () => {
      reads++
      return { state: "completed", sourceFingerprint: "hash", operationID: "newer-operation", artifactID: "wrong", at: 1 }
    }
    const owner = createPromptRevisionOperations(revisor, async () => "hash", async () => {})
    expect(await owner.start(input("A"))!.outcome).toEqual({ type: "error", error })
    expect(reads).toBe(3)
  })

  test("repeated detach removes subscriptions rather than retaining a continuation for each tab visit", async () => {
    const result = gate<Result>()
    const owner = createPromptRevisionOperations(api(() => result.promise), async () => "hash")
    const operation = owner.start(input("A"))!
    let subscriptions = 0
    const subscribe = operation.subscribe.bind(operation)
    const instrumented = { ...operation, subscribe: (listener: Parameters<typeof subscribe>[0]) => {
      subscriptions++
      const release = subscribe(listener)
      return () => { subscriptions--; release() }
    } }
    for (let i = 0; i < 100; i++) {
      const observer = new AbortController()
      const waiting = waitForPromptRevision(instrumented, observer.signal)
      observer.abort()
      expect(await waiting).toBeUndefined()
    }
    expect(subscriptions).toBe(0)
    const returning = waitForPromptRevision(instrumented, new AbortController().signal)
    result.resolve(revision("A"))
    expect(await returning).toEqual({ type: "result", result: revision("A") })
    expect(subscriptions).toBe(0)
  })
})
