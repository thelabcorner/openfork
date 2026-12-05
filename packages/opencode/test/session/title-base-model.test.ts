import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { titleBaseModel } from "@/session/title-base-model"

describe("manual title model selection", () => {
  test("reuses opening model without consulting an unrelated default-model catalog", async () => {
    let called = 0
    const chosen = await Effect.runPromise(
      titleBaseModel({
        opening: "opening",
        session: "session",
        explicit: "explicit",
        fallback: () =>
          Effect.sync(() => {
            called++
            throw new Error("Unrelated Genspark catalog HTTP 401")
          }),
      }),
    )
    expect(chosen).toBe("opening")
    expect(called).toBe(0)
  })

  test("uses session identity when opening model is unavailable", async () => {
    let called = false
    const chosen = await Effect.runPromise(
      titleBaseModel({
        session: "session",
        fallback: () =>
          Effect.sync(() => {
            called = true
            return "default"
          }),
      }),
    )
    expect(chosen).toBe("session")
    expect(called).toBe(false)
  })

  test("explicit model works without global provider discovery on a metadata-sparse session", async () => {
    const chosen = await Effect.runPromise(
      titleBaseModel({
        explicit: "explicit",
        fallback: () => Effect.fail(new Error("Catalog authentication rejected")),
      }),
    )
    expect(chosen).toBe("explicit")
  })

  test("uses the global default only for legacy sessions without any model identity", async () => {
    let calls = 0
    const chosen = await Effect.runPromise(
      titleBaseModel({
        fallback: () => Effect.sync(() => (++calls, "default")),
      }),
    )
    expect(chosen).toBe("default")
    expect(calls).toBe(1)
  })
})
