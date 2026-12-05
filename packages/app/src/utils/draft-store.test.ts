import { describe, expect, test } from "bun:test"
import { createDraftStore } from "./draft-store"

function harness(options?: { failSet?: boolean }) {
  const values = new Map<string, string>()
  let sets = 0
  const store = createDraftStore({
    get: async (key) => values.get(key) ?? null,
    set: async (key, value) => {
      sets += 1
      if (options?.failSet) throw new Error("synthetic durable write failure")
      values.set(key, value)
    },
    remove: async (key) => {
      values.delete(key)
    },
    putBlob: async () => "blob",
    getBlob: async () => null,
  })
  return { store, values, sets: () => sets }
}

describe("draft store flush barrier", () => {
  test("forces the latest coalesced write to durable storage immediately", async () => {
    const { store, values, sets } = harness()
    await store.setItem("prompt", JSON.stringify({ value: "first" }))
    await store.setItem("prompt", JSON.stringify({ value: "revision" }))

    expect(sets()).toBe(0)
    await store.flush()

    expect(sets()).toBe(1)
    expect(JSON.parse(values.get("prompt")!)).toEqual({ value: "revision" })
  })

  test("propagates durable write failure to explicit callers", async () => {
    const { store } = harness({ failSet: true })
    await store.setItem("prompt", JSON.stringify({ value: "revision" }))

    await expect(store.flush()).rejects.toThrow("synthetic durable write failure")
  })

  test("failed writes remain recoverable and can be flushed again", async () => {
    const options = { failSet: true }
    const { store, values, sets } = harness(options)
    const value = JSON.stringify({ value: "revision" })
    await store.setItem("prompt", value)
    await expect(store.flush()).rejects.toThrow("synthetic durable write failure")
    expect(await store.getItem("prompt")).toBe(value)
    options.failSet = false
    await store.flush()
    expect(sets()).toBe(2)
    expect(values.get("prompt")).toBe(value)
  })

  test("a second flush waits for an in-flight driver write and cannot reorder a newer edit", async () => {
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const commits: string[] = []
    const store = createDraftStore({
      get: async () => commits.at(-1) ?? null,
      set: async (_key, value) => {
        if (!commits.length) { enter(); await blocked }
        commits.push(value)
      },
      remove: async () => {},
      putBlob: async () => "blob",
      getBlob: async () => null,
    })
    await store.setItem("prompt", JSON.stringify({ value: "older" }))
    const first = store.flush()
    await entered
    const newer = JSON.stringify({ value: "revision" })
    await store.setItem("prompt", newer)
    let flushed = false
    const second = store.flush().then(() => { flushed = true })
    await Promise.resolve()
    expect(flushed).toBe(false)
    expect(await store.getItem("prompt")).toBe(newer)
    release()
    await Promise.all([first, second])
    expect(commits.map((value) => JSON.parse(value).value)).toEqual(["older", "revision"])
  })

  test("delete is ordered after an already-started write and cannot resurrect the draft", async () => {
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const blocked = new Promise<void>((resolve) => { release = resolve })
    let saved: string | null = null
    const store = createDraftStore({
      get: async () => saved,
      set: async (_key, value) => { enter(); await blocked; saved = value },
      remove: async () => { saved = null },
      putBlob: async () => "blob",
      getBlob: async () => null,
    })
    await store.setItem("prompt", JSON.stringify({ value: "old" }))
    const first = store.flush()
    await entered
    const removing = store.removeItem("prompt")
    expect(await store.getItem("prompt")).toBeNull()
    release()
    await Promise.all([first, removing])
    expect(saved).toBeNull()
  })
})
