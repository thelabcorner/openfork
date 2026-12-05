import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { Flock } from "@opencode-ai/core/util/flock"
import {
  aaCacheFile,
  aaCanRequest,
  aaFailed,
  aaFresh,
  aaKeyId,
  aaObserveResponse,
  aaReserve,
  emptyAAState,
  readAAState,
  writeAAState,
  AA_FRESH_MS,
  AA_LOCAL_WINDOW_CAP,
  AA_WINDOW_MS,
} from "../../src/server/routes/instance/httpapi/handlers/artificial-analysis-cache"

const folders: string[] = []
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "aa-cache-policy-"))
  folders.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of folders.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe("Artificial Analysis weekly durable quota protection", () => {
  test("persists complete benchmark snapshots across new readers, never stores keys", async () => {
    const dir = await fixture()
    const secret = "AA-TEST-UNIQUE-PRIVATE-CREDENTIAL"
    const file = aaCacheFile(secret, dir)
    expect(file).not.toContain(secret)
    expect(file).toContain(aaKeyId(secret))
    const now = 1795000000000
    const snapshot = {
      indexVersion: 5,
      fetchedAt: now,
      models: [{ creator: "OpenAI", name: "Model", slug: "model", intelligenceIndex: 64 }],
    }
    const state = { ...emptyAAState(), windowStartedAt: now, used: 2, snapshot }
    await writeAAState(file, state)
    expect(await readFile(file, "utf8")).not.toContain(secret)
    const restored = await readAAState(file)
    expect(restored).toEqual(state)
    expect(aaFresh(restored.snapshot, now + AA_FRESH_MS - 1)).toBe(true)
    expect(aaFresh(restored.snapshot, now + AA_FRESH_MS)).toBe(false)
    expect(aaFresh(restored.snapshot, now + AA_FRESH_MS + 10 * AA_WINDOW_MS)).toBe(false)
  })

  test("fixed 24h local budget admits at most 12 calls (each page counts), even after restart", async () => {
    const dir = await fixture()
    const file = aaCacheFile("nonsecret-test-key", dir)
    const now = 1795000000000
    let state = emptyAAState()
    for (let index = 0; index < AA_LOCAL_WINDOW_CAP; index++) {
      expect(aaCanRequest(state, now + index)).toBe(true)
      state = aaReserve(state, now + index)
      // Every request is recorded BEFORE network dispatch, including failed
      // and interrupted paginated reads.
      await writeAAState(file, state)
      state = await readAAState(file)
    }
    expect(state.used).toBe(AA_LOCAL_WINDOW_CAP)
    expect(aaCanRequest(state, now + AA_WINDOW_MS - 1)).toBe(false)
    expect(() => aaReserve(state, now + AA_WINDOW_MS - 1)).toThrow("budget")
    expect(aaCanRequest(state, now + AA_WINDOW_MS)).toBe(true)
    expect(aaReserve(state, now + AA_WINDOW_MS).used).toBe(1)
    expect(aaCanRequest(state, now - 1)).toBe(false)
  })

  test("AA headers and 429 enforce shared-organization exhaustion and reset", () => {
    const now = 1795000000000
    const state = aaReserve(emptyAAState(), now)
    const reset = now + 22 * 60 * 60_000
    const observed = aaObserveResponse(
      state,
      429,
      {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.round(reset / 1000)),
        "retry-after": "3600",
      },
      now,
    )
    expect(aaCanRequest(observed, now + 12 * 60 * 60_000)).toBe(false)
    expect(aaCanRequest(observed, reset - 1)).toBe(false)
    expect(aaCanRequest(observed, reset)).toBe(true)
    expect(aaReserve(observed, reset).quotaRemaining).toBeUndefined()
    // AA documents Reset on authenticated responses, but missing headers
    // must not permanently wedge the client or repeatedly consume quota.
    const withoutReset = aaObserveResponse(state, 200, { "x-ratelimit-remaining": "1" }, now)
    expect(aaCanRequest(withoutReset, now + 60_000)).toBe(false)
    expect(aaCanRequest(withoutReset, now + AA_WINDOW_MS)).toBe(true)

    const unauthorized = aaObserveResponse(state, 401, {}, now)
    expect(aaCanRequest(unauthorized, now + 24 * 60 * 60_000)).toBe(false)
    expect(aaCanRequest(unauthorized, now + 8 * AA_WINDOW_MS)).toBe(true)
    const failed = aaFailed(state, now)
    expect(aaCanRequest(failed, now + 60_000)).toBe(false)
    expect(aaCanRequest(failed, now + 12 * 60 * 60_000)).toBe(true)
  })

  test("corrupt or truncated state fails closed instead of resetting request counters", async () => {
    const dir = await fixture()
    const file = aaCacheFile("nonsecret-key", dir)
    await writeAAState(file, aaReserve(emptyAAState(), 1795000000000))
    await writeFile(file, '{"version":1,"windowStartedAt":')
    await expect(readAAState(file)).rejects.toThrow()
    await writeFile(file, JSON.stringify({ version: 1, used: 0, windowStartedAt: 0 }))
    await expect(readAAState(file)).rejects.toThrow("incomplete")
  })

  test("cross-process style lock waits and reuses the other worker's committed result", async () => {
    const dir = await fixture()
    const file = aaCacheFile("cross-process-test-key", dir)
    const locks = path.join(dir, "locks")
    const key = "aa-lock-test"
    const one = Flock.withLock(
      key,
      async () => {
        const state = aaReserve(await readAAState(file), 1795000000000)
        await new Promise((resolve) => setTimeout(resolve, 100))
        await writeAAState(file, state)
        return state.used
      },
      { dir: locks, timeoutMs: 4_000, staleMs: 3_000, baseDelayMs: 10, maxDelayMs: 35 },
    )
    await new Promise((resolve) => setTimeout(resolve, 25))
    const two = Flock.withLock(
      key,
      async () => {
        const state = await readAAState(file)
        return { used: state.used, canSee: state.windowStartedAt > 0 }
      },
      { dir: locks, timeoutMs: 4_000, staleMs: 3_000, baseDelayMs: 10, maxDelayMs: 35 },
    )
    expect(await one).toBe(1)
    expect(await two).toEqual({ used: 1, canSee: true })
  })
})
