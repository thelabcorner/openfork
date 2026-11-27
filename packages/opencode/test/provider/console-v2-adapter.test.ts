import { expect, test } from "bun:test"
import { Credential } from "@opencode-ai/core/credential"
import type { Snapshot } from "@opencode-ai/core/plugin/provider/opencode-account-config"
import { projectAccountCapabilities } from "@opencode-ai/core/plugin/provider/opencode-account-capability"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { consoleModel, consoleProviderInfo } from "@/provider/provider"
import { ProviderTest } from "../fake/provider"

const providerID = ProviderV2.ID.make("remote")
const modelID = ModelV2.ID.make("alpha")
const base = ProviderTest.model({
  id: modelID,
  providerID,
  api: { id: "ambient-model", npm: "@ai-sdk/openai", url: "https://ambient.invalid/v1" },
  options: { apiKey: "ambient-credential", temperature: 0.9 },
  headers: { Authorization: "Bearer ambient-credential" },
  variants: { stale: { apiKey: "ambient-credential", temperature: 0.9 } },
})

const snapshot = (account: string, org: string, wireID: string): Snapshot => ({
  scope: "realm-v2",
  credentialID: Credential.ID.make(account),
  credentialRevision: 8,
  server: "https://opencode.ai/console",
  orgID: org,
  version: 2,
  fetchedAt: 100,
  expiresAt: 200,
  modern: {
    format: "console-v2",
    providers: {
      remote: {
        name: "Workspace remote",
        canonical: "openai",
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { baseURL: "https://opencode.ai/inference/openai/v1", apiKey: "remote-ignored-key" },
        headers: { "x-account-org": org, Authorization: "Bearer remote-ignored-key" },
        models: {
          alpha: {
            modelID: wireID,
            type: "chat",
            name: "Account model",
            cost: { input: 0.5, output: 1.25, cache: { read: 0.1, write: 0.2 } },
            limit: { context: 80_000, output: 8_000 },
            capabilities: { tools: false, input: ["text"], output: ["text"] },
            body: { temperature: 0.2 },
          },
        },
      },
    },
  },
})

test("V2 account-scoped descriptor reaches V1 console model without ambient credentials or model identity", () => {
  const a = projectAccountCapabilities(snapshot("cred-a", "org-a", "wire-a"))
  const b = projectAccountCapabilities(snapshot("cred-b", "org-b", "wire-b"))
  const selectedA = consoleModel(providerID, modelID, a.providers.remote!, base)
  const selectedB = consoleModel(providerID, modelID, b.providers.remote!, base)
  expect(selectedA).toBeDefined()
  expect(selectedB).toBeDefined()
  expect(selectedA?.api).toEqual({
    id: "wire-a",
    url: "https://opencode.ai/inference/openai/v1",
    npm: "@ai-sdk/openai-compatible",
  })
  expect(selectedB?.api.id).toBe("wire-b")
  expect(selectedA?.headers).toEqual({ "x-account-org": "org-a" })
  expect(selectedB?.headers).toEqual({ "x-account-org": "org-b" })
  expect(selectedA?.cost).toEqual({ input: 0.5, output: 1.25, cache: { read: 0.1, write: 0.2 } })
  expect(selectedA?.limit).toMatchObject({ context: 80_000, output: 8_000 })
  expect(selectedA?.capabilities.toolcall).toBe(false)
  expect(selectedA?.variants).toEqual({})

  const providerA = consoleProviderInfo(providerID, a.providers.remote!, selectedA!)
  expect(providerA.env).toEqual([])
  expect(providerA.options).toEqual({ baseURL: "https://opencode.ai/inference/openai/v1" })
  for (const secret of ["ambient-credential", "remote-ignored-key", "Bearer"]) {
    expect(JSON.stringify([selectedA, selectedB, providerA])).not.toContain(secret)
  }
})
