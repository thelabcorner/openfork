import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { BrowserHostBroker } from "@opencode-ai/core/browser/host-broker"
import { BrowserBatchTool } from "@/tool/browser/batch"
import { BrokerClient } from "@/browser/broker-client"
import * as Tool from "@/tool/tool"
import * as Truncate from "@/tool/truncate"
import type { SessionID, MessageID } from "@/session/schema"

type LeafOperation = "status" | "click" | "type" | "snapshot" | "query" | "wait_for" | "press" | "scroll"

function fixture(options: { denyAt?: number; ambiguousAt?: number; abortAt?: number } = {}) {
  const permissions: Array<{ permission: string; patterns: unknown }> = []
  const dispatched: Array<{ operation: string; tabId: string | undefined }> = []
  const aborted = new AbortController()
  const native = BrokerClient.Service.of({
    run: ((input: { operation: LeafOperation; tabId?: string }) => {
      dispatched.push({ operation: input.operation, tabId: input.tabId })
      if (options.abortAt === dispatched.length) aborted.abort()
      if (options.ambiguousAt === dispatched.length) {
        return Effect.fail(BrowserHostBroker.BrowserError.make("BrowserHostUnavailable", {
          message: "The browser host disconnected after dispatch",
          retryable: false,
          certainty: "dispatched_unconfirmed",
        }))
      }
      return Effect.succeed({
        requestId: `request-${dispatched.length}`,
        elapsedMs: 1,
        result: { status: { connected: true, appearance: "system", recording: { active: false } }, tabs: [] },
      })
    }) as BrokerClient.Interface["run"],
  })
  const context: Tool.Context = {
    sessionID: "test-session" as SessionID,
    messageID: "test-message" as MessageID,
    agent: "test",
    abort: aborted.signal,
    messages: [],
    metadata: () => Effect.void,
    ask: ((input: { permission: string; patterns: unknown }) => {
      permissions.push({ permission: input.permission, patterns: input.patterns })
      return options.denyAt === permissions.length ? Effect.fail(new Error("Permission denied")) : Effect.void
    }) as Tool.Context["ask"],
  }
  const retention = Truncate.Service.of({
    cleanup: () => Effect.void,
    write: (value: string) => Effect.succeed(value),
    writer: () => Effect.die("No writer used in native browser batch tests"),
    output: (value: string) => Effect.succeed({ content: value, truncated: false as const }),
    retainTimeline: () => Effect.succeed(false),
    limits: () => Effect.succeed({ maxLines: 2000, maxBytes: 50 * 1024 }),
  })
  const layer = Layer.merge(
    Layer.succeed(BrokerClient.Service, native),
    Layer.succeed(Truncate.Service, retention),
  )
  const execute = (steps: Array<{ operation: LeafOperation; args: unknown; assertTextContains?: string }>) =>
    Effect.gen(function* () {
      const info = yield* BrowserBatchTool
      const tool = yield* Tool.init(info)
      return yield* tool.semantic({ tabId: "owned-native", steps }, context)
    }).pipe(Effect.provide(layer), Effect.runPromise)
  return { execute, permissions, dispatched, aborted }
}

describe("native V1 browser.batch real semantic tool execution", () => {
  test("delegates each validated leaf through the BrokerClient and asks independently", async () => {
    const { execute, permissions, dispatched } = fixture()
    const result = await execute([
      { operation: "status", args: {} },
      { operation: "status", args: {}, assertTextContains: '"connected":true' },
    ])
    expect(result.data).toMatchObject({ complete: true, requestedSteps: 2, tabId: "owned-native" })
    expect(dispatched).toEqual([
      { operation: "status", tabId: "owned-native" },
      { operation: "status", tabId: "owned-native" },
    ])
    expect(permissions).toHaveLength(2)
    expect(permissions.every((item) => item.permission === "browser.read")).toBe(true)
  })

  test("permission denial prevents the denied leaf and all subsequent dispatches", async () => {
    const { execute, permissions, dispatched } = fixture({ denyAt: 2 })
    const result = await execute([
      { operation: "status", args: {} },
      { operation: "status", args: {} },
      { operation: "status", args: {} },
    ])
    expect((result.data as { complete: boolean }).complete).toBe(false)
    expect(result.output).toContain("Per-leaf authorization rejected")
    expect(permissions).toHaveLength(2)
    expect(dispatched).toHaveLength(1)
  })

  test("post-dispatch uncertainty is non-successful, not replayed, and stops later steps", async () => {
    const { execute, dispatched } = fixture({ ambiguousAt: 1 })
    const result = await execute([
      { operation: "click", args: { target: { x: 50, y: 50 } } },
      { operation: "status", args: {} },
    ])
    expect(result.data).toMatchObject({ complete: false, receipts: [{ status: "uncertain" }] })
    expect(result.output).toContain("Dispatched result unconfirmed")
    expect(dispatched).toHaveLength(1)
  })

  test("abort between steps prevents later dispatches", async () => {
    const { execute, dispatched } = fixture({ abortAt: 1 })
    const result = await execute([
      { operation: "status", args: {} },
      { operation: "status", args: {} },
    ])
    expect(result.data).toMatchObject({ complete: false })
    expect(result.output).toContain("cancelled")
    expect(dispatched).toHaveLength(1)
  })

  test("forbidden expression wait never requests authorization or dispatches", async () => {
    const { execute, permissions, dispatched } = fixture()
    await expect(execute([{ operation: "wait_for", args: {
      condition: { type: "expression", script: "document.cookie" },
    } }])).rejects.toThrow()
    expect(permissions).toHaveLength(0)
    expect(dispatched).toHaveLength(0)
  })
})
