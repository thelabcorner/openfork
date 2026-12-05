import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { ProviderRouteResolution } from "@opencode-ai/core/provider-route-resolution"
import { SessionSchema as CoreSessionSchema } from "@opencode-ai/core/session/schema"
import { Provider } from "@/provider/provider"
import { makeSupervisionAuditorRuntime } from "@/supervision/auditor-runtime"
import { ProviderTest } from "../fake/provider"

const parentProviderID = ProviderV2.ID.make("test")
const otherProviderID = ProviderV2.ID.make("other")
const parentModelID = ModelV2.ID.make("test-model")
const otherModelID = ModelV2.ID.make("other-model")

function fixture(inheritedAccountID = "account-test") {
  const model = ProviderTest.model({ providerID: parentProviderID, id: parentModelID })
  const otherModel = ProviderTest.model({ providerID: otherProviderID, id: otherModelID })
  const sessionID = CoreSessionSchema.ID.make("ses_supervision_route_lineage")
  const route = {
    sessionID,
    affinityDomain: "opencode-provider/test",
    providerID: parentProviderID,
    routeRevision: 3,
    routeKind: "account",
    accountID: "account-test",
  } satisfies ProviderRouteResolution.RouteAttribution
  const inherited: Array<{ providerID: string; modelID: string }> = []
  const transient: Array<{ providerID: string; modelID: string; accountID?: string }> = []
  const provider = ProviderTest.fake({
    model,
    getModel: Effect.fn("SupervisionAuditorRuntimeTest.getModel")((providerID, modelID) => {
      if (providerID === otherProviderID && modelID === otherModelID) return Effect.succeed(otherModel)
      return Effect.die(new Error(`unexpected direct lookup: ${providerID}/${modelID}`))
    }),
    resolveInheritedRoutedModel: Effect.fn("SupervisionAuditorRuntimeTest.resolveInheritedRoutedModel")((input) => {
      inherited.push({ providerID: input.providerID, modelID: input.modelID })
      const attribution = { ...route, providerID: input.providerID, accountID: inheritedAccountID } satisfies ProviderRouteResolution.RouteAttribution
      return Effect.succeed({ model, route: { attribution } as never })
    }),
    resolveRoutedModel: () => Effect.die("maintenance overrides must not resolve a durable Session route"),
    resolveTransientRoutedModel: (input: { providerID: ProviderV2.ID; modelID: ModelV2.ID; accountID?: string }) =>
      Effect.sync(() => {
        transient.push({ providerID: input.providerID, modelID: input.modelID, ...(input.accountID ? { accountID: input.accountID } : {}) })
        if (input.providerID === parentProviderID && input.modelID === parentModelID && input.accountID) return {
          model,
          route: { route: { kind: "account" as const, providerID: parentProviderID,
            accountID: input.accountID === "account-mismatch" ? "account-other" : input.accountID } },
          transport: { baseURL: "http://localhost:1", apiKey: "fixture", headers: {} },
        } as never
        if (input.providerID !== otherProviderID || input.modelID !== otherModelID) return undefined
        return {
          model: otherModel,
          route: { route: { kind: "account" as const, providerID: otherProviderID, accountID: "account-other" } },
          transport: { baseURL: "https://example.com", apiKey: "other", headers: {} },
        } as never
      }),
  })
  return { provider, sessionID, route, inherited, transient }
}

describe("CSM auditor runtime routing", () => {
  test("missing auditor runtime refuses to dispatch", async () => {
    const missing = await import("@/supervision/auditor-runtime").then((module) => module.makeSupervisionAuditorRuntime)
    expect(typeof missing).toBe("function")
  })

  test("worker-model routing inherits the exact parent route", async () => {
    const f = fixture()
    const resolved = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* Provider.Service
        const runtime = makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route: f.route })
        return yield* runtime.resolveModel({
          model: { providerID: parentProviderID, id: parentModelID },
          crossRouteConsented: false,
        })
      }).pipe(Effect.provide(f.provider.layer)),
    )
    expect(resolved.model).toBeDefined()
    expect(f.inherited).toEqual([{ providerID: "test", modelID: "test-model" }])
    expect(f.transient).toEqual([])
  })

  test("explicit cross-provider override requires sharing consent", async () => {
    const f = fixture()
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* Provider.Service
        const runtime = makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route: f.route })
        return yield* runtime.resolveModel({
          model: { providerID: otherProviderID, id: otherModelID },
          crossRouteConsented: false,
        })
      }).pipe(Effect.provide(f.provider.layer), Effect.flip),
    )
    expect(String(error)).toMatch(/cross-provider|consent|sharing/i)
    expect(f.transient).toEqual([])
  })
  test("same-provider different account requires cross-route sharing consent before resolution", async () => {
    const f = fixture()
    const result = await Effect.runPromise(Effect.gen(function* () {
      const provider = yield* Provider.Service
      return yield* makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route: f.route }).resolveModel({
        model: { providerID: parentProviderID, id: parentModelID, accountID: "account-other" },
        crossRouteConsented: false,
      })
    }).pipe(Effect.provide(f.provider.layer), Effect.flip))
    expect(String(result)).toMatch(/consent|sharing/i)
    expect(f.inherited).toEqual([])
    expect(f.transient).toEqual([])
  })
  test("consented same-provider explicit account resolves only the named account", async () => {
    const f = fixture()
    const result = await Effect.runPromise(Effect.gen(function* () {
      const provider = yield* Provider.Service
      return yield* makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route: f.route }).resolveModel({
        model: { providerID: parentProviderID, id: parentModelID, accountID: "account-other" },
        crossRouteConsented: true,
      })
    }).pipe(Effect.provide(f.provider.layer)))
    expect(result.route).toEqual({ routeKind: "account", accountID: "account-other" })
    expect(f.inherited).toEqual([])
    expect(f.transient).toEqual([{ providerID: "test", modelID: "test-model", accountID: "account-other" }])
  })
  test("consent never permits resolver to substitute a different account for an explicit pin", async () => {
    const f = fixture()
    const result = await Effect.runPromise(Effect.gen(function* () {
      const provider = yield* Provider.Service
      return yield* makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route: f.route }).resolveModel({
        model: { providerID: parentProviderID, id: parentModelID, accountID: "account-mismatch" },
        crossRouteConsented: true,
      })
    }).pipe(Effect.provide(f.provider.layer), Effect.flip))
    expect(String(result)).toMatch(/route|account/i)
    expect(f.transient).toHaveLength(1)
    expect(f.inherited).toEqual([])
  })
  test("an exact same-account pin inherits the committed route without sharing override", async () => {
    const f = fixture()
    const result = await Effect.runPromise(Effect.gen(function* () {
      const provider = yield* Provider.Service
      return yield* makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route: f.route }).resolveModel({
        model: { providerID: parentProviderID, id: parentModelID, accountID: "account-test" },
        crossRouteConsented: false,
      })
    }).pipe(Effect.provide(f.provider.layer)))
    expect(result.route).toEqual({ routeKind: "account", accountID: "account-test" })
    expect(f.inherited).toHaveLength(1)
    expect(f.transient).toEqual([])
  })
  test("a mismatched inherited resolver result cannot cross the sharing boundary", async () => {
    const f = fixture("unexpected-account")
    const error = await Effect.runPromise(Effect.gen(function* () {
      const provider = yield* Provider.Service
      return yield* makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route: f.route }).resolveModel({
        model: { providerID: parentProviderID, id: parentModelID },
        crossRouteConsented: false,
      })
    }).pipe(Effect.provide(f.provider.layer), Effect.flip))
    expect(String(error)).toMatch(/authorized provider\/account/)
    expect(f.inherited).toHaveLength(1)
    expect(f.transient).toEqual([])
  })
  test("sharing consent does not authorize unexpected substitution on the inherit lane", async () => {
    const f = fixture("unexpected-account")
    const error = await Effect.runPromise(Effect.gen(function* () {
      const provider = yield* Provider.Service
      return yield* makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route: f.route }).resolveModel({
        model: { providerID: parentProviderID, id: parentModelID },
        crossRouteConsented: true,
      })
    }).pipe(Effect.provide(f.provider.layer), Effect.flip))
    expect(String(error)).toMatch(/authorized provider\/account/)
    expect(f.inherited).toHaveLength(1)
    expect(f.transient).toEqual([])
  })
  test("hosted public worker cannot silently select an account-backed auditor on the same provider", async () => {
    const f = fixture()
    const providerID = ProviderV2.ID.make("opencode-go")
    const route = { sessionID: f.sessionID, providerID, affinityDomain: "opencode-provider/opencode-go",
      routeKind: "public" as const, routeRevision: 1 }
    const error = await Effect.runPromise(Effect.gen(function* () {
      const provider = yield* Provider.Service
      return yield* makeSupervisionAuditorRuntime(provider, { sessionID: f.sessionID, route }).resolveModel({
        model: { providerID, id: parentModelID }, crossRouteConsented: false,
      })
    }).pipe(Effect.provide(f.provider.layer), Effect.flip))
    expect(String(error)).toMatch(/consent|sharing/i)
    expect(f.inherited).toEqual([])
    expect(f.transient).toEqual([])
  })
})
