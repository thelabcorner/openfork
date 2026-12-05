import { describe, expect, it } from "bun:test"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import type { OpencodeClient } from "@opencode-ai/sdk/v2"
import * as ACPService from "@/acp/service"
import { DirectoryCatalog } from "@/directory/catalog"
import type { Provider } from "@/provider/provider"
import { Effect } from "effect"

const providerID = ProviderV2.ID.make("test")
const modelID = ModelV2.ID.make("test-model")

const model = (): Provider.Model => ({
  id: modelID,
  providerID,
  api: { id: "test-model", url: "https://example.invalid", npm: "@ai-sdk/openai-compatible" },
  name: "Test Model",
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
  limit: { context: 128000, output: 4096 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
})

const metadata = (directory: string): DirectoryCatalog.Metadata => ({
  directory,
  providers: {
    [providerID]: {
      id: providerID,
      name: "Test",
      source: "config",
      env: [],
      options: {},
      models: { [modelID]: model() },
    },
  },
  modes: [{ id: "build", name: "build" }],
  defaultModeID: "build",
  commands: [{ name: "init", source: "command", hints: ["$ARGUMENTS"] }],
  skills: [],
  defaultModel: { providerID, modelID },
  revision: "rev-1",
  mcpPrompts: "tier3",
})

describe("ACP directory SDK integration", () => {
  it("uses one Tier-2 directory.metadata call instead of the five-way fallback", async () => {
    let metadataCalls = 0
    const legacyCalls: string[] = []
    const sdk = {
      directory: {
        metadata: (input: { directory: string }) => {
          metadataCalls++
          return Promise.resolve({ data: DirectoryCatalog.pickMetadata(metadata(input.directory)) })
        },
      },
      config: {
        providers: () => {
          legacyCalls.push("config.providers")
          return Promise.reject(new Error("legacy path must not run"))
        },
        get: () => {
          legacyCalls.push("config.get")
          return Promise.reject(new Error("legacy path must not run"))
        },
      },
      app: {
        agents: () => {
          legacyCalls.push("app.agents")
          return Promise.reject(new Error("legacy path must not run"))
        },
        skills: () => {
          legacyCalls.push("app.skills")
          return Promise.reject(new Error("legacy path must not run"))
        },
      },
      command: {
        list: () => {
          legacyCalls.push("command.list")
          return Promise.reject(new Error("legacy path must not run"))
        },
      },
      session: {
        create: () => Promise.resolve({ data: { id: "ses_metadata_test" }, error: undefined }),
      },
      mcp: { add: () => Promise.resolve({ data: true }) },
    } as unknown as OpencodeClient

    const service = ACPService.make({ sdk })
    const result = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    expect(result.sessionId).toBe("ses_metadata_test")
    expect(metadataCalls).toBe(1)
    expect(legacyCalls).toEqual([])
  })

  it("falls back to the legacy five-call path when a new client hits an old server 404", async () => {
    const calls: string[] = []
    const sdk = {
      directory: {
        metadata: () => {
          calls.push("directory.metadata")
          return Promise.resolve({ response: { status: 404 } })
        },
      },
      config: {
        providers: () => {
          calls.push("config.providers")
          return Promise.resolve({
            data: { providers: [metadata("/workspace").providers[providerID]], default: { test: modelID } },
          })
        },
        get: () => {
          calls.push("config.get")
          return Promise.resolve({ data: {} })
        },
      },
      app: {
        agents: () => {
          calls.push("app.agents")
          return Promise.resolve({ data: [{ name: "build", mode: "primary" }] })
        },
        skills: () => {
          calls.push("app.skills")
          return Promise.resolve({ data: [] })
        },
      },
      command: {
        list: () => {
          calls.push("command.list")
          return Promise.resolve({ data: [{ name: "init", source: "command", template: "init", hints: [] }] })
        },
      },
      session: { create: () => Promise.resolve({ data: { id: "ses_fallback" }, error: undefined }) },
      mcp: { add: () => Promise.resolve({ data: true }) },
    } as unknown as OpencodeClient

    const service = ACPService.make({ sdk })
    const result = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    expect(result.sessionId).toBe("ses_fallback")
    expect(calls).toContain("directory.metadata")
    expect(calls).toContain("config.providers")
    expect(calls).toContain("command.list")
  })
})
