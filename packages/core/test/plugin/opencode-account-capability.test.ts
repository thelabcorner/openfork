import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Credential } from "@opencode-ai/core/credential"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { projectAccountCapabilities } from "@opencode-ai/core/plugin/provider/opencode-account-capability"
import type { Snapshot } from "@opencode-ai/core/plugin/provider/opencode-account-config"

const snapshot = (config: unknown, overrides: Partial<Snapshot> = {}): Snapshot => ({
  scope: "realm-a",
  credentialID: Credential.ID.make("cred_a"),
  credentialRevision: 4,
  server: "https://console.example",
  orgID: "org-a",
  version: 9,
  fetchedAt: 100,
  expiresAt: 200,
  config: Schema.decodeUnknownSync(ConfigV1.Info)(config),
  ...overrides,
})

describe("OpenCode account capability projection", () => {
  test("indexes account-specific providers and models without collapsing transport definitions", () => {
    const result = projectAccountCapabilities(
      snapshot({
        provider: {
          opencode: {
            api: "https://api-a.example/v1",
            npm: "@ai-sdk/openai-compatible",
            models: {
              alpha: { id: "served-alpha", cost: { input: 1, output: 2 } },
              beta: { cost: { input: 3, output: 4 } },
            },
          },
        },
      }),
    )

    expect(result.scope).toBe("realm-a")
    expect(result.credentialRevision).toBe(4)
    expect(result.configVersion).toBe(9)
    expect(result.servesModel("opencode", "alpha")).toBe(true)
    expect(result.servesModel("opencode", "beta")).toBe(true)
    expect(result.providers.opencode?.models.alpha?.apiID).toBe("served-alpha")
    expect(result.providers.opencode?.api).toBe("https://api-a.example/v1")
  })

  test("removes credential-bearing options and headers from the retained capability snapshot", () => {
    const result = projectAccountCapabilities(
      snapshot({
        provider: {
          opencode: {
            options: {
              apiKey: "{env:OPENCODE_CONSOLE_TOKEN}",
              access_token: "do-not-retain",
              baseURL: "https://safe.example/v1",
              headers: {
                Authorization: "Bearer do-not-retain",
                "x-api-key": "do-not-retain",
                "x-safe": "safe",
              },
            },
            models: {
              alpha: {
                headers: {
                  authorization: "Bearer do-not-retain",
                  "x-safe-model": "safe-model",
                },
              },
            },
          },
        },
      }),
    )

    const provider = result.providers.opencode!
    const serialized = JSON.stringify(provider)
    expect(serialized).not.toContain("OPENCODE_CONSOLE_TOKEN")
    expect(serialized).not.toContain("do-not-retain")
    expect(provider.options.baseURL).toBe("https://safe.example/v1")
    expect(provider.headers).toEqual({ "x-safe": "safe" })
    expect(provider.models.alpha?.config.headers).toEqual({ "x-safe-model": "safe-model" })
  })

  test("config identity is deterministic for semantically identical object key ordering", () => {
    const a = projectAccountCapabilities(
      snapshot({
        provider: {
          opencode: {
            api: "https://same.example/v1",
            options: { z: 1, a: 2 },
            models: { alpha: { options: { z: true, a: false } } },
          },
        },
      }),
    )
    const b = projectAccountCapabilities(
      snapshot({
        provider: {
          opencode: {
            models: { alpha: { options: { a: false, z: true } } },
            options: { a: 2, z: 1 },
            api: "https://same.example/v1",
          },
        },
      }),
    )

    expect(a.providers.opencode?.configIdentity).toBe(b.providers.opencode?.configIdentity)
  })

  test("different account transport definitions produce different non-secret config identities", () => {
    const a = projectAccountCapabilities(
      snapshot({
        provider: {
          opencode: {
            api: "https://account-a.example/v1",
            models: { alpha: { cost: { input: 1, output: 2 } } },
          },
        },
      }),
    )
    const b = projectAccountCapabilities(
      snapshot(
        {
          provider: {
            opencode: {
              api: "https://account-b.example/v1",
              models: { alpha: { cost: { input: 5, output: 8 } } },
            },
          },
        },
        { credentialID: Credential.ID.make("cred_b") },
      ),
    )

    expect(a.providers.opencode?.configIdentity).not.toBe(b.providers.opencode?.configIdentity)
    expect(a.servesModel("opencode", "alpha")).toBe(true)
    expect(b.servesModel("opencode", "alpha")).toBe(true)
  })

  test("empty or absent account config advertises no route capability", () => {
    const result = projectAccountCapabilities(snapshot({}))
    expect(result.providers).toEqual({})
    expect(result.servesModel("opencode", "anything")).toBe(false)
  })

  test("projects v2 scoped providers and model overlays without retaining auth-bearing settings", () => {
    const result = projectAccountCapabilities(
      snapshot(
        {},
        {
          config: undefined,
          modern: {
            format: "console-v2",
            providers: {
              opencode: {
                name: "Workspace models",
                package: "@ai-sdk/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/openai/v1", apiKey: "untrusted-api-key" },
                headers: { "x-workspace": "one", authorization: "stale-credential" },
                body: { response_format: { type: "json_object" } },
                models: {
                  alpha: {
                    modelID: "wire-alpha",
                    name: "Workspace Alpha",
                    settings: { temperature: 0.2, accessToken: "untrusted-access-token" },
                    headers: { "x-model": "alpha", "x-api-key": "bad" },
                    body: { temperature: 0.2 },
                    variants: [
                      {
                        id: "precise",
                        settings: { maxTokens: 100 },
                        headers: { "x-variant": "yes" },
                        body: { top_p: 0.2 },
                      },
                    ],
                  },
                  hidden: { modelID: "wire-hidden", disabled: true },
                },
              },
            },
          },
        },
      ),
    )
    expect(result.servesModel("opencode", "alpha")).toBe(true)
    expect(result.servesModel("opencode", "hidden")).toBe(false)
    const provider = result.providers.opencode!
    expect(provider.npm).toBe("@ai-sdk/openai-compatible")
    expect(provider.models.alpha?.apiID).toBe("wire-alpha")
    expect(provider.headers).toEqual({ "x-workspace": "one" })
    expect(provider.modern?.body).toEqual({ response_format: { type: "json_object" } })
    expect(provider.models.alpha?.modern?.body).toEqual({ temperature: 0.2 })
    const serialized = JSON.stringify(provider)
    for (const secret of ["untrusted-api-key", "untrusted-access-token", "stale-credential", '"x-api-key"']) {
      expect(serialized).not.toContain(secret)
    }
  })

  test("normalizes upstream aisdk package IDs within only this account's provider descriptor", () => {
    const result = projectAccountCapabilities(
      snapshot(
        {},
        {
          config: undefined,
          modern: {
            format: "console-v2",
            providers: {
              remote: {
                canonical: "openai",
                package: "aisdk:@ai-sdk/openai-compatible",
                models: { alpha: { modelID: "wire-alpha", package: "aisdk:@ai-sdk/openai" } },
              },
            },
          },
        },
      ),
    )
    expect(result.providers.remote?.npm).toBe("@ai-sdk/openai-compatible")
    expect(result.providers.remote?.canonical).toBe("openai")
    expect(result.providers.remote?.models.alpha?.config.provider).toMatchObject({ npm: "@ai-sdk/openai" })
    expect(result.servesModel("remote", "alpha")).toBe(true)
    expect(result.servesModel("openai", "alpha")).toBe(false)
  })

  test("does not infer access to the whole local model catalog from a v2 canonical-only provider", () => {
    const result = projectAccountCapabilities(
      snapshot(
        {},
        {
          config: undefined,
          modern: {
            format: "console-v2",
            providers: {
              remote: { canonical: "openai", name: "Provider without an explicit V1 model roster" },
            },
          },
        },
      ),
    )
    expect(result.providers.remote?.canonical).toBe("openai")
    expect(result.providers.remote?.models).toEqual({})
    expect(result.servesModel("remote", "paid-model")).toBe(false)
  })

  test("unknown v2 package protocols refuse execution rather than reinterpreting a language SDK", () => {
    expect(() =>
      projectAccountCapabilities(
        snapshot(
          {},
          {
            config: undefined,
            modern: {
              format: "console-v2",
              providers: { remote: { package: "unknown:provider", models: { alpha: {} } } },
            },
          },
        ),
      ),
    ).toThrow(/unsupported package protocol/)
  })

  test("maps upstream V2 chat and decision models but never projects image/video as chat", () => {
    const result = projectAccountCapabilities(
      snapshot(
        {},
        {
          config: undefined,
          modern: {
            format: "console-v2",
            providers: {
              remote: {
                models: {
                  chat: { type: "chat" },
                  decision: { type: "decision" },
                  image: { type: "image" },
                  video: { type: "video" },
                },
              },
            },
          },
        },
      ),
    )
    expect(result.servesModel("remote", "chat")).toBe(true)
    expect(result.servesModel("remote", "decision")).toBe(true)
    expect(result.providers.remote?.models.decision?.config.primitive).toBe("system-one")
    expect(result.servesModel("remote", "image")).toBe(false)
    expect(result.servesModel("remote", "video")).toBe(false)
  })
})
