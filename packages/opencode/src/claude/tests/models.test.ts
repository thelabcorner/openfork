import { describe, it, expect, test } from "bun:test"
import {
  ClaudeModels,
  MODEL_IDS,
  MODEL_METADATA,
  ALIASES,
  FAST_MODEL_SUFFIX,
  ClaudeModelStatus,
  claudeSubscriptionModelsFromSdk,
  claudeRuntimeModelSelection,
  bindClaudeSubscriptionAccount,
  claudeSubscriptionAccountBinding,
  claudeSubscriptionCatalogNeedsRefresh,
  getClaudeSubscriptionModelMetadata,
  recordClaudeSubscriptionModels,
  resetClaudeSubscriptionModelCacheForTest,
  resolveAlias,
} from "../models"
import {
  refreshClaudeSubscriptionModelsFromHandle,
  resetClaudeModelDiscoveryForTest,
} from "../model-discovery"

describe("claude model metadata", () => {
  it("all canonical model IDs have metadata", () => {
    for (const id of MODEL_IDS) {
      expect(MODEL_METADATA[id]).toBeDefined()
      expect(MODEL_METADATA[id]!.id).toBe(id)
      expect(typeof MODEL_METADATA[id]!.name).toBe("string")
      expect(typeof MODEL_METADATA[id]!.family).toBe("string")
    }
  })

  it("aliases cover common reference forms", () => {
    expect(ALIASES["claude/sonnet"]).toBeDefined()
    expect(ALIASES["claude/opus"]).toBeDefined()
    expect(ALIASES["claude/haiku"]).toBeDefined()
    expect(ALIASES["claude/codex"]).toBeDefined()
    // plugin-ported short forms now supported for first-party subscription
    expect(ALIASES["sonnet"]).toBeDefined()
    expect(ALIASES["opus"]).toBeDefined()
    expect(ALIASES["haiku"]).toBeDefined()
    expect(ALIASES["fable"]).toBeDefined()
  })

  it("model status values are from the allowed set", () => {
    for (const id of MODEL_IDS) {
      const meta = MODEL_METADATA[id]!
      const allowed: ClaudeModelStatus[] = ["active", "unavailable", "setup-required", "deprecated"]
      expect(allowed).toContain(meta.status)
    }
  })

  it("capabilities match Claude SDK profile", () => {
    const meta = MODEL_METADATA["claude-sonnet-4-5-20251101"]!
    expect(meta.capabilities.reasoning).toBe(true)
    expect(meta.capabilities.attachment).toBe(true)
    expect(meta.capabilities.toolcall).toBe(true)
    expect(meta.capabilities.input.text).toBe(true)
    expect(meta.capabilities.input.image).toBe(true)
    expect(meta.capabilities.input.pdf).toBe(true)
  })

  it("effort variants are defined for active reasoning models", () => {
    const meta = MODEL_METADATA["claude-opus-4-6"]!
    expect(meta.variants).toBeDefined()
    expect(meta.variants.low).toBeDefined()
    expect(meta.variants.high).toBeDefined()
    expect(meta.variants.max).toBeDefined()
  })

  it("unavailable model has empty variants and zero limits", () => {
    const meta = MODEL_METADATA["claude-codex-4-5"]!
    expect(meta.status).toBe("unavailable")
    expect(meta.variants).toBeDefined()
    expect(meta.contextLimit).toBe(0)
    expect(meta.outputLimit).toBe(0)
  })

  it("keeps moving aliases out of the canonical static model list", () => {
    expect(MODEL_IDS).not.toContain("fable")
    expect(MODEL_IDS).not.toContain("sonnet")
    expect(MODEL_IDS).not.toContain("opus")
    expect(MODEL_IDS).not.toContain("haiku")
    expect(MODEL_IDS).toContain("claude-opus-5-5")
    expect(MODEL_IDS).toContain("claude-sonnet-5-5")
    expect(MODEL_IDS).toContain("claude-haiku-5-5")
    expect(MODEL_IDS).not.toContain("fable")
  })

  it("family aliases choose the newest available generation ahead of older base-window rows", () => {
    resetClaudeSubscriptionModelCacheForTest()
    try {
      recordClaudeSubscriptionModels([
        { value: "claude-opus-4-8", resolvedModel: "claude-opus-4-8" },
        { value: "opus", resolvedModel: "claude-opus-5-5" },
        { value: "sonnet", resolvedModel: "claude-sonnet-5-5" },
      ])
      expect(resolveAlias("opus")).toBe("claude-opus-5-5")
      expect(resolveAlias("claude/opus")).toBe("claude-opus-5-5")
      expect(resolveAlias("sonnet")).toBe("claude-sonnet-5-5")
      expect(resolveAlias("claude/sonnet")).toBe("claude-sonnet-5-5")
    } finally {
      resetClaudeSubscriptionModelCacheForTest()
    }
  })

  it("normalizes SDK supportedModels into concrete stable IDs and 1M rules", () => {
    const models = claudeSubscriptionModelsFromSdk([
      {
        value: "opus",
        resolvedModel: "claude-opus-5-5",
        supportedEffortLevels: ["low", "high", "not-real"],
      },
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5",
        supportedEffortLevels: ["medium", "high"],
      },
      {
        value: "claude-opus-4-8",
        resolvedModel: "claude-opus-4-8",
        supportedEffortLevels: ["high"],
      },
      { value: "default", resolvedModel: "claude-sonnet-5" },
    ])

    expect(models["claude-opus-5-5"]?.contextLimit).toBe(1_000_000)
    expect(Object.keys(models["claude-opus-5-5"]?.variants ?? {})).toEqual(["low", "high"])
    expect(models["claude-sonnet-5"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-sonnet-5[1m]"]).toBeUndefined()
    expect(models["claude-opus-4-8"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-opus-4-8[1m]"]).toBeUndefined()
    const fable = claudeSubscriptionModelsFromSdk([{ value: "fable", resolvedModel: "claude-fable-5-1" }])
    expect(fable["claude-fable-5-1"]?.contextLimit).toBe(1_000_000)
    const haiku = claudeSubscriptionModelsFromSdk([{ value: "haiku", resolvedModel: "claude-haiku-5-5" }])
    expect(haiku["claude-haiku-5-5"]?.contextLimit).toBe(1_000_000)
    expect(haiku["claude-haiku-5-5[1m]"]).toBeUndefined()
    expect(models.default).toBeUndefined()
  })

  it("does not invent effort variants when the SDK reports none", () => {
    const models = claudeSubscriptionModelsFromSdk([
      {
        value: "haiku",
        resolvedModel: "claude-haiku-4-5",
        supportedEffortLevels: [],
      },
    ])
    expect(models["claude-haiku-4-5"]).toBeDefined()
    expect(models["claude-haiku-4-5"]?.variants).toEqual({})
    expect(models["claude-haiku-4-5"]?.capabilities.reasoning).toBe(false)
  })

  it("does not let 200K models.dev metadata collapse an SDK-advertised 1M window", () => {
    const models = claudeSubscriptionModelsFromSdk(
      [
        {
          value: "sonnet",
          resolvedModel: "claude-sonnet-5-5",
          supportedEffortLevels: ["high"],
        },
      ],
      {
        id: "anthropic",
        name: "Anthropic",
        env: [],
        models: {
          "claude-sonnet-5-5": {
            id: "claude-sonnet-5-5",
            name: "Claude Sonnet 5",
            release_date: "2026-01-01",
            attachment: true,
            reasoning: true,
            temperature: false,
            tool_call: true,
            limit: { context: 200_000, output: 64_000 },
          },
        },
      } as any,
    )
    expect(models["claude-sonnet-5-5"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-sonnet-5-5"]?.outputLimit).toBe(128_000)
    expect(models["claude-sonnet-5-5[1m]"]).toBeUndefined()
  })

  it("uses only concrete current models for emergency subscription bootstrap", () => {
    resetClaudeSubscriptionModelCacheForTest()
    const models = getClaudeSubscriptionModelMetadata()
    expect(models["claude-opus-5-5"]).toBeDefined()
    expect(models["claude-sonnet-5-5"]).toBeDefined()
    expect(models["claude-sonnet-5-5[1m]"]).toBeUndefined()
    expect(models["claude-haiku-5-5"]).toBeDefined()
    expect(models["claude-opus-4-8"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-fable-5-1"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-sonnet-5"]).toBeDefined()
    expect(models["claude-haiku-4-5"]).toBeDefined()
    expect(models.sonnet).toBeUndefined()
    expect(models.opus).toBeUndefined()
    expect(models.haiku).toBeUndefined()
    expect(models.fable).toBeUndefined()
    expect(models["claude-opus-5-5"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-sonnet-5-5"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-haiku-5-5"]?.contextLimit).toBe(1_000_000)
  })

  it("does not let models.dev expand the subscription entitlement catalog", () => {
    resetClaudeSubscriptionModelCacheForTest()
    const models = getClaudeSubscriptionModelMetadata({
      id: "anthropic",
      name: "Anthropic",
      env: [],
      models: {
        "claude-sonnet-2": {
          id: "claude-sonnet-2",
          name: "Legacy Sonnet",
          release_date: "2024-01-01",
          attachment: true,
          reasoning: false,
          temperature: true,
          tool_call: true,
          limit: { context: 123_456, output: 7_777 },
        },
        "claude-sonnet-5-5": {
          id: "claude-sonnet-5-5",
          name: "Claude Sonnet 5 API metadata",
          release_date: "2026-01-01",
          attachment: true,
          reasoning: true,
          temperature: false,
          tool_call: true,
          limit: { context: 999_999, output: 1 },
        },
      },
    } as any)
    expect(models["claude-sonnet-2"]).toBeUndefined()
    expect(models["claude-sonnet-5-5"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-sonnet-5-5"]?.outputLimit).toBe(128_000)
    expect(models["claude-sonnet-5-5"]?.releaseDate).toBe("2026-01-01")
  })

  it("uses recorded SDK discovery as the subscription catalog and resolves family aliases", () => {
    resetClaudeSubscriptionModelCacheForTest()
    expect(
      recordClaudeSubscriptionModels([
        {
          value: "sonnet",
          resolvedModel: "claude-sonnet-5",
          supportedEffortLevels: ["low", "high"],
        },
        {
          value: "opus",
          resolvedModel: "claude-opus-5-5",
          supportedEffortLevels: ["high"],
        },
      ]),
    ).toBe(true)

    const models = getClaudeSubscriptionModelMetadata()
    expect(models["claude-sonnet-5"]).toBeDefined()
    expect(models["claude-sonnet-5[1m]"]).toBeUndefined()
    expect(models["claude-opus-5-5"]).toBeDefined()
    expect(resolveAlias("sonnet")).toBe("claude-sonnet-5")
    expect(resolveAlias("claude/opus")).toBe("claude-opus-5-5")
    resetClaudeSubscriptionModelCacheForTest()
  })

  it("matches final OpenChamber subscription 1M model semantics", () => {
    const models = claudeSubscriptionModelsFromSdk([
      { value: "opus", resolvedModel: "claude-opus-5-5", supportedEffortLevels: ["high"] },
      { value: "fable", resolvedModel: "claude-fable-5-1", supportedEffortLevels: ["high"] },
      { value: "claude-opus-4-6", resolvedModel: "claude-opus-4-6", supportedEffortLevels: ["high"] },
      { value: "claude-sonnet-4-6", resolvedModel: "claude-sonnet-4-6", supportedEffortLevels: ["high"] },
    ])
    expect(models["claude-opus-5-5"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-fable-5-1"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-opus-5-5[1m]"]).toBeUndefined()
    expect(models["claude-fable-5-1[1m]"]).toBeUndefined()
    expect(models["claude-opus-4-6"]?.contextLimit).toBe(200_000)
    expect(models["claude-opus-4-6[1m]"]?.contextLimit).toBe(1_000_000)
    expect(models["claude-sonnet-4-6"]?.contextLimit).toBe(200_000)
    expect(models["claude-sonnet-4-6[1m]"]).toBeUndefined()
  })

  it("migrates saved pre-1.7 Opus and Fable model selections without losing fast mode", () => {
    resetClaudeSubscriptionModelCacheForTest()
    try {
      recordClaudeSubscriptionModels([
        { value: "opus", resolvedModel: "claude-opus-5-5", supportsFastMode: true },
        { value: "fable", resolvedModel: "claude-fable-5-1" },
        { value: "claude-opus-4-6", resolvedModel: "claude-opus-4-6" },
      ])
      expect(resolveAlias("claude-opus-5-5[1m]")).toBe("claude-opus-5-5")
      expect(resolveAlias("claude-fable-5-1[1m]")).toBe("claude-fable-5-1")
      expect(resolveAlias("claude-opus-5-5[1m]:fast")).toBe("claude-opus-5-5:fast")
      expect(claudeRuntimeModelSelection("claude-opus-5-5[1m]:fast")).toEqual({
        modelID: "claude-opus-5-5",
        fast: true,
      })
      // An optional legacy context window remains a distinct, valid model.
      expect(resolveAlias("claude-opus-4-6[1m]")).toBe("claude-opus-4-6[1m]")
      expect(claudeRuntimeModelSelection("claude-opus-4-6[1m]")).toEqual({
        modelID: "claude-opus-4-6[1m]",
        fast: false,
      })
    } finally {
      resetClaudeSubscriptionModelCacheForTest()
    }
  })

  it("maps supported fast-mode rows to separate catalog entries", () => {
    const models = claudeSubscriptionModelsFromSdk([
      {
        value: "opus",
        resolvedModel: "claude-opus-5-5",
        supportedEffortLevels: ["high"],
        supportsFastMode: true,
      },
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5",
        supportedEffortLevels: ["high"],
        supportsFastMode: false,
      },
    ])

    const fast = models[`claude-opus-5-5${FAST_MODEL_SUFFIX}`]
    expect(fast).toBeDefined()
    expect(fast?.fast).toBe(true)
    expect(fast?.resolvedId).toBe("claude-opus-5-5")
    expect(fast?.name).toBe("Opus 5.5 Fast")
    expect(fast?.contextLimit).toBe(1_000_000)
    expect(models[`claude-sonnet-5${FAST_MODEL_SUFFIX}`]).toBeUndefined()
  })

  it("resolves fast rows to the plain SDK model without letting aliases pick them", () => {
    resetClaudeSubscriptionModelCacheForTest()
    recordClaudeSubscriptionModels([
      {
        value: "opus",
        resolvedModel: "claude-opus-5-5",
        supportedEffortLevels: ["high"],
        supportsFastMode: true,
      },
    ])

    expect(claudeRuntimeModelSelection(`claude-opus-5-5${FAST_MODEL_SUFFIX}`)).toEqual({
      modelID: "claude-opus-5-5",
      fast: true,
    })
    expect(claudeRuntimeModelSelection("claude-opus-5-5")).toEqual({
      modelID: "claude-opus-5-5",
      fast: false,
    })
    expect(resolveAlias("opus")).toBe("claude-opus-5-5")
    expect(resolveAlias(`claude-opus-5-5${FAST_MODEL_SUFFIX}`)).toBe(`claude-opus-5-5${FAST_MODEL_SUFFIX}`)
    resetClaudeSubscriptionModelCacheForTest()
  })

  it("binds the persisted account catalog to the observed CLI account", () => {
    resetClaudeSubscriptionModelCacheForTest()
    const accountA = "a".repeat(24)
    const accountB = "b".repeat(24)

    bindClaudeSubscriptionAccount({ loggedIn: true, fingerprint: accountA })
    expect(claudeSubscriptionAccountBinding()).toEqual({ state: "account", fingerprint: accountA })
    recordClaudeSubscriptionModels([
      { value: "claude-opus-6-6", resolvedModel: "claude-opus-6-6", supportedEffortLevels: ["high"] },
    ])
    expect(getClaudeSubscriptionModelMetadata()["claude-opus-6-6"]).toBeDefined()

    // A different CLI account must not inherit account A's discoverable rows.
    bindClaudeSubscriptionAccount({ loggedIn: true, fingerprint: accountB })
    expect(getClaudeSubscriptionModelMetadata()["claude-opus-6-6"]).toBeUndefined()
    expect(claudeSubscriptionCatalogNeedsRefresh()).toBe(true)

    recordClaudeSubscriptionModels([
      { value: "claude-sonnet-6-6", resolvedModel: "claude-sonnet-6-6", supportedEffortLevels: ["high"] },
    ])
    const accountBModels = getClaudeSubscriptionModelMetadata()
    expect(accountBModels["claude-sonnet-6-6"]).toBeDefined()
    expect(accountBModels["claude-opus-6-6"]).toBeUndefined()

    // Signing out invalidates even the current account's cached catalog.
    bindClaudeSubscriptionAccount({ loggedIn: false })
    const signedOutModels = getClaudeSubscriptionModelMetadata()
    expect(signedOutModels["claude-sonnet-6-6"]).toBeUndefined()
    expect(signedOutModels["claude-opus-6-6"]).toBeUndefined()
    expect(claudeSubscriptionCatalogNeedsRefresh()).toBe(true)
    resetClaudeSubscriptionModelCacheForTest()
  })

  it("keeps an unknown account binding permissive until status is observed", () => {
    resetClaudeSubscriptionModelCacheForTest()
    recordClaudeSubscriptionModels([
      { value: "claude-sonnet-6-7", resolvedModel: "claude-sonnet-6-7", supportedEffortLevels: ["high"] },
    ])
    expect(claudeSubscriptionAccountBinding()).toEqual({ state: "unknown" })
    expect(getClaudeSubscriptionModelMetadata()["claude-sonnet-6-7"]).toBeDefined()
    resetClaudeSubscriptionModelCacheForTest()
  })

  it("throttles failed live-handle discovery instead of retrying every turn", async () => {
    resetClaudeSubscriptionModelCacheForTest()
    resetClaudeModelDiscoveryForTest()
    let calls = 0
    const handle = {
      supportedModels: async () => {
        calls += 1
        return []
      },
    }
    expect(await refreshClaudeSubscriptionModelsFromHandle(handle)).toBe(false)
    expect(await refreshClaudeSubscriptionModelsFromHandle(handle)).toBe(false)
    expect(calls).toBe(1)
    resetClaudeModelDiscoveryForTest()
    resetClaudeSubscriptionModelCacheForTest()
  })

  it("single-flights concurrent live-handle discovery", async () => {
    resetClaudeSubscriptionModelCacheForTest()
    resetClaudeModelDiscoveryForTest()
    let calls = 0
    let release!: (rows: unknown[]) => void
    const pending = new Promise<unknown[]>((resolve) => {
      release = resolve
    })
    const handle = {
      supportedModels: async () => {
        calls += 1
        return pending
      },
    }
    const first = refreshClaudeSubscriptionModelsFromHandle(handle)
    const second = refreshClaudeSubscriptionModelsFromHandle(handle)
    expect(calls).toBe(1)
    release([
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5",
        supportedEffortLevels: ["high"],
      },
    ])
    await Promise.all([first, second])
    expect(calls).toBe(1)
    resetClaudeModelDiscoveryForTest()
    resetClaudeSubscriptionModelCacheForTest()
  })

  it("does not replace a known catalog when supportedModels returns no rows", async () => {
    resetClaudeSubscriptionModelCacheForTest()
    resetClaudeModelDiscoveryForTest()
    recordClaudeSubscriptionModels(
      [{ value: "opus", resolvedModel: "claude-opus-5-5", supportedEffortLevels: ["high"] }],
      0,
    )
    const changed = await refreshClaudeSubscriptionModelsFromHandle({
      supportedModels: async () => [],
    })
    expect(changed).toBe(false)
    expect(getClaudeSubscriptionModelMetadata()["claude-opus-5-5"]).toBeDefined()
    resetClaudeModelDiscoveryForTest()
    resetClaudeSubscriptionModelCacheForTest()
  })
})


describe("native OpenCode SDK context capacity discovery", () => {
  test("requires compatible CLI version before issuing control requests", () => {
    const { supportsClaudeContextDiscovery } = require("../model-discovery")
    expect(supportsClaudeContextDiscovery(undefined)).toBe(false)
    expect(supportsClaudeContextDiscovery("2.1.248")).toBe(false)
    expect(supportsClaudeContextDiscovery("2.1.256")).toBe(false)
    expect(supportsClaudeContextDiscovery("2.1.257")).toBe(true)
    expect(supportsClaudeContextDiscovery("2.1.316+build")).toBe(true)
    expect(supportsClaudeContextDiscovery("2.2.3")).toBe(true)
    expect(supportsClaudeContextDiscovery("0.invalid.7")).toBe(false)
  })

  test("probes rawMaxTokens and preserves SDK-sourced model windows", async () => {
    const { measureContextWindows } = await import("../model-discovery")
    const calls: string[] = []
    let current = ""
    const rows = [
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5" },
      { value: "opus", resolvedModel: "claude-opus-5-5" },
    ]
    const result = await measureContextWindows({
      initializationResult: async () => ({ claude_code_version: "2.1.316" }),
      setModel: async (model: string) => { current = model; calls.push(model) },
      getContextUsage: async () => ({ rawMaxTokens: current === "sonnet" ? 700000 : 200000 }),
    }, rows, Date.now() + 10000)
    expect(calls).toEqual(["sonnet", "opus"])
    expect(result.map((model) => model.contextWindow)).toEqual([700000, 200000])
    const modeled = claudeSubscriptionModelsFromSdk(result)
    expect(modeled["claude-sonnet-5-5"]?.contextLimit).toBe(700000)
    expect(modeled["claude-opus-5-5"]?.contextLimit).toBe(200000)
  })

  test("ignores invalid capacities and never probes an older CLI", async () => {
    const { measureContextWindows } = await import("../model-discovery")
    const rows = [{ value: "sonnet", resolvedModel: "claude-sonnet-5-5" }]
    const oldCalls: string[] = []
    expect(await measureContextWindows({
      initializationResult: async () => ({ claude_code_version: "2.1.250" }),
      setModel: async () => { oldCalls.push("called") },
      getContextUsage: async () => ({ rawMaxTokens: 250000 }),
    }, rows, Date.now() + 10000)).toEqual(rows)
    expect(oldCalls).toEqual([])
    const probed = await measureContextWindows({
      initializationResult: async () => ({ claude_code_version: "2.1.316" }),
      setModel: async () => {},
      getContextUsage: async () => ({ rawMaxTokens: 0 }),
    }, rows, Date.now() + 10000)
    expect(probed).toEqual(rows)
    expect(claudeSubscriptionModelsFromSdk(probed)["claude-sonnet-5-5"]?.contextLimit).toBe(1000000)
  })
})
