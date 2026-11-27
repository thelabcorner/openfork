import { describe, expect, test } from "bun:test"
import { createSidecarReadiness } from "./sidecar-readiness"

describe("sidecar readiness lease", () => {
  test("replays generation-fenced status without exposing sensitive endpoint value", () => {
    const readiness = createSidecarReadiness<{ url: string; password: string }>()
    const seen: Array<{ generation: number; state: string }> = []
    const unsubscribe = readiness.subscribe((status) => seen.push(status))
    const old = readiness.begin()
    expect(readiness.publish(old, { url: "http://127.0.0.1:4001", password: "do-not-broadcast" })).toBe(true)
    expect(readiness.invalidate(old)).toBe(true)
    const next = readiness.begin()
    expect(readiness.invalidate(old)).toBe(false)
    expect(readiness.publish(next, { url: "http://127.0.0.1:4002", password: "other-secret" })).toBe(true)
    expect(seen).toEqual([
      { generation: 0, state: "starting" },
      { generation: old, state: "starting" },
      { generation: old, state: "ready" },
      { generation: old, state: "stopped" },
      { generation: next, state: "starting" },
      { generation: next, state: "ready" },
    ])
    expect(JSON.stringify(seen)).not.toContain("do-not-broadcast")
    expect(JSON.stringify(seen)).not.toContain("other-secret")
    const replayed: unknown[] = []
    const offLate = readiness.subscribe((status) => replayed.push(status))
    expect(replayed).toEqual([{ generation: next, state: "ready" }])
    unsubscribe()
    offLate()
    expect(readiness.invalidate(next)).toBe(true)
    expect(seen).toHaveLength(6)
  })

  test("one dead observer cannot prevent publishing readiness to other observers", () => {
    const readiness = createSidecarReadiness<{ url: string }>()
    const generation = readiness.begin()
    const bad = readiness.subscribe(() => { throw new Error("window gone") })
    const received: string[] = []
    const good = readiness.subscribe(({ state }) => received.push(state))
    expect(readiness.publish(generation, { url: "http://127.0.0.1:4003" })).toBe(true)
    expect(readiness.invalidate(generation)).toBe(true)
    expect(received).toEqual(["starting", "ready", "stopped"])
    bad()
    good()
  })

  test("duplicate termination is idempotent and observer mutation cannot poison a future lease", () => {
    const readiness = createSidecarReadiness<{ url: string }>()
    const seen: Array<{ generation: number; state: string }> = []
    const off = readiness.subscribe((status) => {
      expect(Object.isFrozen(status)).toBe(true)
      seen.push(status)
    })
    const first = readiness.begin()
    expect(readiness.invalidate(first)).toBe(true)
    expect(readiness.invalidate(first)).toBe(false)
    const next = readiness.begin()
    expect(readiness.publish(next, { url: "http://127.0.0.1:4011" })).toBe(true)
    expect(readiness.status()).toEqual({ generation: next, state: "ready" })
    expect(seen.filter((state) => state.generation === first && state.state === "stopped")).toHaveLength(1)
    off()
  })

  test("invalidates the published endpoint when its owning process exits", () => {
    const readiness = createSidecarReadiness<{ url: string }>()
    const owner = readiness.begin()
    const endpoint = { url: "http://127.0.0.1:4096" }

    expect(readiness.publish(owner, endpoint)).toBe(true)
    expect(readiness.get()).toBe(endpoint)
    expect(readiness.invalidate(owner)).toBe(true)
    expect(readiness.get()).toBeNull()
    expect(readiness.publish(owner, endpoint)).toBe(false)
  })

  test("a delayed exit from an older process cannot invalidate the current endpoint", () => {
    const readiness = createSidecarReadiness<{ url: string }>()
    const oldOwner = readiness.begin()
    const nextOwner = readiness.begin()
    const endpoint = { url: "http://127.0.0.1:4097" }

    expect(readiness.publish(nextOwner, endpoint)).toBe(true)
    expect(readiness.invalidate(oldOwner)).toBe(false)
    expect(readiness.get()).toBe(endpoint)
  })
})
