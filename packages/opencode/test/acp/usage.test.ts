import { describe, expect, test } from "bun:test"
import type { SessionNotification } from "@agentclientprotocol/sdk"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { UsageService } from "@/acp/usage"
import { Provider } from "@/provider/provider"
import { Effect } from "effect"

const providerID = ProviderV2.ID.make("anthropic")
const modelID = ModelV2.ID.make("claude-sonnet")

const assistant = (input: Partial<UsageService.AssistantMessage> = {}): UsageService.AssistantMessage => ({
  role: "assistant",
  providerID: "anthropic",
  modelID: "claude-sonnet",
  cost: 1,
  tokens: {
    input: 10,
    output: 20,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  },
  ...input,
})

const model = (context: number): Provider.Model => ({
  id: modelID,
  providerID,
  api: { id: modelID, url: "https://example.com", npm: "@ai-sdk/openai-compatible" },
  name: modelID,
  family: "test",
  capabilities: {
    temperature: true,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context, output: 4096 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
})

const providers = (context = 128_000): Record<ProviderV2.ID, Provider.Info> => ({
  [providerID]: {
    id: providerID,
    name: "Anthropic",
    source: "config",
    env: [],
    options: {},
    models: { [modelID]: model(context) },
  },
})

const connection = (updates: SessionNotification[]) => ({
  sessionUpdate(params: SessionNotification) {
    updates.push(params)
    return Promise.resolve()
  },
})

const projection = (input?: UsageService.Projection) => ({
  load: () => Effect.succeed(input),
})

describe("acp usage", () => {
  test("builds ACP Usage from assistant token shape", () => {
    expect(
      UsageService.buildUsage({
        cost: 0.02,
        tokens: {
          input: 100,
          output: 40,
          reasoning: 7,
          cache: { read: 11, write: 13 },
        },
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 40,
      thoughtTokens: 7,
      cachedReadTokens: 11,
      cachedWriteTokens: 13,
      totalTokens: 171,
    })
  })

  test("finds the latest assistant and totals assistant cost", () => {
    const messages: UsageService.SessionMessage[] = [
      { info: assistant({ cost: 1.25, modelID: "older" }) },
      { info: { role: "user" } },
      { info: assistant({ cost: 2.5 }) },
    ]
    expect(UsageService.latestAssistantMessage(messages)).toMatchObject({ cost: 2.5 })
    expect(UsageService.totalSessionCost(messages)).toBe(3.75)
  })

  test("maps the compact route projection to the exact assistant shape", async () => {
    let sessionsMessagesCalls = 0
    const sdk: UsageService.SDK & { session: { messages: () => Promise<never> } } = {
      sessionUsage: async (sessionID) => ({
        data: {
          sessionID,
          totalCost: 9.5,
          timeUpdated: 1,
          latestAssistant: {
            messageID: "msg_1",
            providerID: "anthropic",
            modelID: "claude-sonnet",
            cost: 1.75,
            tokens: { input: 30, output: 4, reasoning: 2, cache: { read: 5, write: 6 } },
            completed: 10,
          },
        },
      }),
      session: {
        messages: async () => {
          sessionsMessagesCalls++
          throw new Error("session.messages must never be used for usage")
        },
      },
    }
    const loaded = await Effect.runPromise(
      UsageService.projectionLoaderFromSDK(sdk).load({ sessionID: "ses_1", directory: "/workspace" }),
    )
    expect(loaded).toMatchObject({
      totalCost: 9.5,
      latestAssistant: {
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet",
        cost: 1.75,
        tokens: { input: 30, output: 4, reasoning: 2, cache: { read: 5, write: 6 } },
      },
    })
    expect(sessionsMessagesCalls).toBe(0)
  })

  test("uses exact cumulative cost from the compact projection", async () => {
    const updates: SessionNotification[] = []
    const usage = UsageService.make({
      projection: projection({
        totalCost: 12.75,
        latestAssistant: assistant({
          providerID: "anthropic",
          modelID: "claude-sonnet",
          tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 5, write: 7 } },
        }),
      }),
      contextLimit: () => Effect.succeed(128_000),
    })
    await Effect.runPromise(
      usage.sendUpdate({ connection: connection(updates), sessionID: "ses_1", directory: "/workspace" }),
    )
    expect(updates).toEqual([
      {
        sessionId: "ses_1",
        update: {
          sessionUpdate: "usage_update",
          used: 22,
          size: 128_000,
          cost: { amount: 12.75, currency: "USD" },
        },
      },
    ])
  })

  test("prefers the revision-fenced snapshot limit and falls back when it is absent", async () => {
    const updates: SessionNotification[] = []
    let fallback = 0
    const usage = UsageService.make({
      projection: projection({ totalCost: 1, latestAssistant: assistant() }),
      contextLimit: () =>
        Effect.sync(() => {
          fallback++
          return 64_000
        }),
    })
    await Effect.runPromise(
      usage.sendUpdate({
        connection: connection(updates),
        sessionID: "ses_1",
        directory: "/workspace",
        revision: "rev-1",
        contextLimit: () => 200_000,
      }),
    )
    expect(updates[0]?.update).toMatchObject({ size: 200_000 })
    expect(fallback).toBe(0)

    updates.length = 0
    await Effect.runPromise(
      usage.sendUpdate({
        connection: connection(updates),
        sessionID: "ses_1",
        directory: "/workspace",
        revision: "rev-1",
        contextLimit: () => undefined,
      }),
    )
    expect(updates[0]?.update).toMatchObject({ size: 64_000 })
    expect(fallback).toBe(1)
  })

  test("skips updates when the compact projection is missing or fails", async () => {
    const updates: SessionNotification[] = []
    const missing = UsageService.make({
      projection: projection(undefined),
      contextLimit: () => Effect.succeed(128_000),
    })
    await Effect.runPromise(
      missing.sendUpdate({ connection: connection(updates), sessionID: "ses_1", directory: "/workspace" }),
    )
    const failed = UsageService.make({
      projection: { load: () => Effect.fail(new Error("boom")) },
      contextLimit: () => Effect.succeed(128_000),
    })
    await Effect.runPromise(
      failed.sendUpdate({ connection: connection(updates), sessionID: "ses_1", directory: "/workspace" }),
    )
    expect(updates).toEqual([])
  })

  test("skips updates without provider/model or a known context size", async () => {
    const updates: SessionNotification[] = []
    const noProvider = UsageService.make({
      projection: projection({ totalCost: 1, latestAssistant: assistant({ providerID: undefined }) }),
      contextLimit: () => Effect.succeed(128_000),
    })
    await Effect.runPromise(
      noProvider.sendUpdate({ connection: connection(updates), sessionID: "ses_1", directory: "/workspace" }),
    )
    const noSize = UsageService.make({
      projection: projection({ totalCost: 1, latestAssistant: assistant() }),
      contextLimit: () => Effect.succeed(0),
    })
    await Effect.runPromise(
      noSize.sendUpdate({ connection: connection(updates), sessionID: "ses_1", directory: "/workspace" }),
    )
    const lookupFailed = UsageService.make({
      projection: projection({ totalCost: 1, latestAssistant: assistant() }),
      contextLimit: () => Effect.succeed(undefined),
    })
    await Effect.runPromise(
      lookupFailed.sendUpdate({ connection: connection(updates), sessionID: "ses_1", directory: "/workspace" }),
    )
    expect(updates).toEqual([])
  })

  test("caches context limits only for an explicit catalog revision", async () => {
    let reads = 0
    const contextLimit = UsageService.makeContextLimit(() =>
      Effect.sync(() => {
        reads++
        return providers(200_000)
      }),
    )
    const input = { directory: "/workspace", providerID, modelID } as const
    expect(await Effect.runPromise(contextLimit({ ...input, revision: "rev-1" }))).toBe(200_000)
    expect(await Effect.runPromise(contextLimit({ ...input, revision: "rev-1" }))).toBe(200_000)
    expect(reads).toBe(1)
    expect(await Effect.runPromise(contextLimit({ ...input, revision: "rev-2" }))).toBe(200_000)
    expect(reads).toBe(2)
    expect(await Effect.runPromise(contextLimit(input))).toBe(200_000)
    expect(await Effect.runPromise(contextLimit(input))).toBe(200_000)
    expect(reads).toBe(4)
  })

  test("resolves context limits from a directory snapshot when the picker exposes them", () => {
    const snapshotProviders = {
      [providerID]: { id: providerID, name: "Anthropic", models: { [modelID]: model(200_000) } },
    }
    const snapshotWithoutLimit = {
      [providerID]: { id: providerID, name: "Anthropic", models: { [modelID]: { id: modelID } } },
    }
    expect(UsageService.snapshotContextLimit(snapshotProviders, providerID, modelID)).toBe(200_000)
    expect(UsageService.snapshotContextLimit(snapshotWithoutLimit, providerID, modelID)).toBeUndefined()
  })
})
