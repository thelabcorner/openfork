import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import type { ModelsDev } from "@opencode-ai/core/models-dev"
import { cachedModelCatalog, recoverCachedCatalog } from "@/oxp/model-catalog-v1"
import { OxpModelCatalog } from "@/oxp/model-catalog"

const provider = (id: string, name: string, models: Record<string, unknown>) =>
  ({ id, name, env: [], models }) as unknown as ModelsDev.Provider

describe("OXP cached model catalog (degraded discovery)", () => {
  test("orders models deterministically and retains only informational metadata", () => {
    const result = cachedModelCatalog({
      zed: provider("zed", "Zed", {
        "z-b": {
          id: "z-b",
          name: "Beta",
          primitive: "language",
          family: "custom",
          status: "active",
          variants: { high: {}, low: {} },
        },
      }),
      acme: provider("acme", "Acme", {
        "a-c": { id: "a-c", name: "Charlie", primitive: "language" },
        "a-a": { id: "a-a", name: "Alpha", primitive: "language", variants: { medium: {} } },
      }),
    })
    expect(result.map(({ providerID, modelID }) => [providerID, modelID])).toEqual([
      ["acme", "a-a"],
      ["acme", "a-c"],
      ["zed", "z-b"],
    ])
    expect(result[2]).toEqual({
      providerID: "zed",
      providerName: "Zed",
      modelID: "z-b",
      name: "Beta",
      family: "custom",
      status: "active",
      // Cache-only discovery cannot certify native reasoning variants.
      variants: [],
    })
    expect(Object.keys(result[0] ?? {})).not.toContain("apiKey")
  })

  test("does not advertise system-one or non-text-output models", () => {
    const result = cachedModelCatalog({
      acme: provider("acme", "Acme", {
        embedding: { primitive: "language", modalities: { output: ["embedding"] } },
        semantic: { primitive: "system-one" },
        legacyDecision: { type: "decision" },
        chat: { primitive: "language", modalities: { output: ["text"] } },
      }),
    })
    expect(result.map((item) => item.modelID)).toEqual(["chat"])
  })

  test("returns no pretend models when no catalog cache exists", () => {
    expect(cachedModelCatalog({})).toEqual([])
  })

  test("allows explicitly degraded metadata when the native provider fails", async () => {
    const result = await Effect.runPromise(
      recoverCachedCatalog(
        Cause.fail(new Error("provider-list failed")),
        Effect.succeed({
          acme: provider("acme", "Acme", { chat: { name: "Chat", primitive: "language" } }),
        }),
        undefined,
        "provider-enumeration",
      ),
    )
    expect(result).toMatchObject({
      models: [{ providerID: "acme", modelID: "chat" }],
      degraded: {
        source: "models.dev-cache",
        reason: "provider-runtime-unavailable",
        failedStage: "provider-enumeration",
      },
    })
  })

  test("marks a pre-enumeration runtime-entry failure without claiming an execution route", async () => {
    const result = await Effect.runPromise(
      recoverCachedCatalog(
        Cause.fail(new Error("native instance not ready")),
        Effect.succeed({
          acme: provider("acme", "Acme", { chat: { name: "Chat" } }),
        }),
      ),
    )
    expect(result.degraded).toEqual({
      source: "models.dev-cache",
      reason: "provider-runtime-unavailable",
      failedStage: "runtime-entry",
    })
    expect(result.models[0]).not.toHaveProperty("accountID")
  })

  test("returns a sanitized, stage-specific failure for empty or unreadable cache", async () => {
    const original = new Error("native-provider-secret-marker")
    const cases = [
      { cache: Effect.succeed({}), state: "empty" },
      { cache: Effect.fail(new Error("cache-secret-marker")), state: "read-failed" },
    ] as const
    for (const item of cases) {
      const result = await Effect.runPromiseExit(
        recoverCachedCatalog(Cause.fail(original), item.cache, undefined, "provider-enumeration"),
      )
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) {
        const failure = Cause.squash(result.cause)
        expect(failure).toBeInstanceOf(OxpModelCatalog.Unavailable)
        expect(failure).toMatchObject({
          failedStage: "provider-enumeration",
          cacheState: item.state,
        })
        expect(String(failure)).not.toContain("secret-marker")
      }
    }
  })

  test("never masks a cache fiber interruption with catalog-unavailable metadata", async () => {
    const result = await Effect.runPromiseExit(
      recoverCachedCatalog(Cause.fail(new Error("native failed")), Effect.interrupt),
    )
    expect(Exit.isFailure(result)).toBe(true)
    if (Exit.isFailure(result)) expect(Cause.hasInterrupts(result.cause)).toBe(true)
  })

  test("never reads the cache after an external cancellation", async () => {
    const controller = new AbortController()
    controller.abort()
    let reads = 0
    const cache = Effect.sync(() => {
      reads++
      return { acme: provider("acme", "Acme", { chat: { name: "Chat" } }) }
    })
    const result = await Effect.runPromiseExit(
      recoverCachedCatalog(Cause.fail(new Error("native failed")), cache, controller.signal),
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(reads).toBe(0)
  })

  test("fails closed if the caller cancels while the cache is being read", async () => {
    const controller = new AbortController()
    const cache = Effect.sync(() => {
      controller.abort()
      return { acme: provider("acme", "Acme", { chat: { name: "Chat" } }) }
    })
    const result = await Effect.runPromiseExit(
      recoverCachedCatalog(Cause.fail(new Error("native failed")), cache, controller.signal),
    )
    expect(Exit.isFailure(result)).toBe(true)
  })

  test("does not replace a native interruption with stale cached metadata", async () => {
    let reads = 0
    const result = await Effect.runPromiseExit(
      recoverCachedCatalog(
        Cause.interrupt(1),
        Effect.sync(() => {
          reads++
          return { acme: provider("acme", "Acme", { chat: { name: "Chat" } }) }
        }),
      ),
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(reads).toBe(0)
  })
})
