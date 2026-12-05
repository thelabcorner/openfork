import { expect, test } from "bun:test"
import { retry } from "../src/util/retry"

test("abort before admission does not invoke the task", async () => {
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  await expect(retry(async () => ++calls, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" })
  expect(calls).toBe(0)
})

test("aborting transient retry backoff clears its timer and prevents another attempt", async () => {
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  let calls = 0
  const pending = retry(async () => {
    calls++
    entered.resolve()
    throw new Error("failed to fetch")
  }, { signal: controller.signal, delay: 10_000 })
  void pending.catch(() => {})
  await entered.promise
  // The failed attempt has entered the retry delay before this continuation.
  await Promise.resolve()
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  expect(calls).toBe(1)
}, 1000)

test("a result returned after cancellation is not delivered to the owner", async () => {
  const controller = new AbortController()
  const task = Promise.withResolvers<string>()
  const pending = retry(() => task.promise, { signal: controller.signal })
  controller.abort()
  task.resolve("stale")
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
})

test("ordinary transient retry semantics are preserved without a signal", async () => {
  let calls = 0
  expect(await retry(async () => {
    if (++calls === 1) throw new Error("failed to fetch")
    return "ok"
  }, { delay: 1 })).toBe("ok")
  expect(calls).toBe(2)
})