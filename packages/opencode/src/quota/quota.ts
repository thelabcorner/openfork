export * as Quota from "./quota"

import { Context, Effect, Exit, Layer, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { HttpClient } from "effect/unstable/http"
import { Auth } from "@/auth"
import { Account } from "@/account/account"
import { AccountRepo } from "@/account/repo"
import { ForkCredentials } from "@/fork/credentials"
import { forkUsageSnapshot } from "@/fork/usage"
import { SessionUsage } from "@opencode-ai/core/session/usage"
import * as ZenFreeUsage from "@/usage/zen-free"
import type { ProviderResult, ProvidersResult, ResetAgendaResult } from "./schema"
import { buildResetAgenda } from "./resets"
import { createSingleFlight, resolveAdapter, type Adapter } from "./registry"
import { deepseek } from "./providers/deepseek"
import { genspark } from "./providers/genspark"
import { kimi } from "./providers/kimi"
import { opencodeGo } from "./providers/opencode-go"
import { consoleGoAccountSource } from "./providers/console-account"
import { opencodeZen } from "./providers/opencode-zen"
import { openrouter } from "./providers/openrouter"
import { claude } from "./providers/claude"
import { codex } from "./providers/codex"
import { xai } from "./providers/xai"
import { nvidia } from "./providers/nvidia"
import { workbuddy } from "./providers/workbuddy"

export {
  UsageWindow,
  ProviderUsage,
  ProviderResult,
  ProviderSummary,
  ProvidersResult,
  ResetSource,
  ResetWindow,
  ResetOccurrence,
  ResetFailure,
  ResetAgendaResult,
} from "./schema"

/**
 * Proactive provider-account quota reads, ported from OpenChamber's quota
 * tracker (MIT). Deliberately separate from the generic Usage.Service
 * historical analytics and from SessionRetry's authoritative provider-failure
 * handling: quota results are advisory display state only and never gate
 * inference. OpenCode Zen is the one local usage-backed quota source because
 * its anonymous free limit has no provider usage endpoint.
 */

export class QuotaProviderNotFoundError extends Schema.TaggedErrorClass<QuotaProviderNotFoundError>()(
  "QuotaProviderNotFoundError",
  { providerID: Schema.String },
) {}

export interface Interface {
  /** Lists every registered quota source with its cheap configured check. */
  readonly providers: () => Effect.Effect<ProvidersResult>
  /** Fetches one provider's account quota; same-ID calls single-flight. */
  readonly get: (input: { readonly providerID: string }) => Effect.Effect<ProviderResult, QuotaProviderNotFoundError>
  /** One provider's reset projection, including OpenCode Go's canonical shared usage snapshot path. */
  readonly resetsForProvider: (input: {
    readonly providerID: string
    readonly from: number
    readonly to: number
    readonly generatedAt?: number
  }) => Effect.Effect<ResetAgendaResult, QuotaProviderNotFoundError>
  /** Bounded calendar projection of currently-known provider/account reset deadlines. */
  readonly resets: (input: { readonly from: number; readonly to: number }) => Effect.Effect<ResetAgendaResult>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Quota") {}

const layer: Layer.Layer<
  Service,
  never,
  | Auth.Service
  | Account.Service
  | AccountRepo.Service
  | ForkCredentials.Service
  | SessionUsage.Service
  | HttpClient.HttpClient
  | ZenFreeUsage.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const account = yield* Account.Service
    const accountRepo = yield* AccountRepo.Service
    const credentials = yield* ForkCredentials.Service
    const sessionUsage = yield* SessionUsage.Service
    const http = yield* HttpClient.HttpClient
    const zenFreeUsage = yield* ZenFreeUsage.Service
    const consoleGo = consoleGoAccountSource(account, accountRepo)
    const adapters: readonly Adapter[] = [
      opencodeGo(auth, credentials, undefined, consoleGo),
      opencodeZen(zenFreeUsage),
      openrouter(http, auth),
      kimi(http, auth),
      deepseek(http, auth),
      genspark(http, auth),
      claude(http, auth),
      codex(http, auth),
      xai(http, auth),
      nvidia(auth),
      workbuddy(),
    ]
    const singleFlight = createSingleFlight()
    // 30s cache for provider list - configured checks involve file I/O (claude token file, workbuddy vault scan)
    // and the list rarely changes (only on auth add/remove). This makes second Limits open instant.
    let providersCache: { at: number; value: ProvidersResult } | undefined
    const PROVIDERS_TTL_MS = 30_000

    const providers = Effect.fn("Quota.providers")(function* () {
      const now = Date.now()
      if (providersCache && now - providersCache.at < PROVIDERS_TTL_MS) return providersCache.value
      const summaries = yield* Effect.forEach(
        adapters,
        (adapter) =>
          Effect.map(Effect.exit(adapter.configured()), (exit) => ({
            providerId: adapter.id,
            providerName: adapter.name,
            aliases: [...adapter.aliases],
            configured: Exit.isSuccess(exit) ? exit.value : false,
          })),
        { concurrency: 4 },
      )
      const result = { providers: summaries }
      providersCache = { at: now, value: result }
      return result
    })

    const get = Effect.fn("Quota.get")(function* (input: { readonly providerID: string }) {
      const adapter = resolveAdapter(adapters, input.providerID)
      if (!adapter) return yield* Effect.fail(new QuotaProviderNotFoundError({ providerID: input.providerID }))
      return yield* singleFlight(adapter.id, adapter.fetch())
    })

    const resetsForProvider = Effect.fn("Quota.resetsForProvider")(function* (input: {
      readonly providerID: string
      readonly from: number
      readonly to: number
      readonly generatedAt?: number
    }) {
      const adapter = resolveAdapter(adapters, input.providerID)
      if (!adapter) return yield* Effect.fail(new QuotaProviderNotFoundError({ providerID: input.providerID }))
      if (adapter.id === "opencode-go") {
        const goSnapshot = yield* forkUsageSnapshot({ credentials, usage: sessionUsage, auth }).pipe(Effect.option)
        return buildResetAgenda({
          from: input.from,
          to: input.to,
          generatedAt: input.generatedAt,
          providerResults: [],
          ...(goSnapshot._tag === "Some" ? { goSnapshot: goSnapshot.value } : {}),
        })
      }
      const result = yield* get({ providerID: adapter.id })
      return buildResetAgenda({
        from: input.from,
        to: input.to,
        generatedAt: input.generatedAt,
        providerResults: [result],
      })
    })

    const resets = Effect.fn("Quota.resets")(function* (input: { readonly from: number; readonly to: number }) {
      const configured = (yield* providers()).providers.filter((provider) => provider.configured)
      const providerResults = yield* Effect.forEach(
        configured.filter((provider) => provider.providerId !== "opencode-go"),
        (provider) =>
          Effect.map(Effect.exit(get({ providerID: provider.providerId })), (exit): ProviderResult =>
            Exit.isSuccess(exit)
              ? exit.value
              : {
                  providerId: provider.providerId,
                  providerName: provider.providerName,
                  ok: false,
                  configured: true,
                  error: "Usage data unavailable",
                  planLabel: null,
                  usage: null,
                  fetchedAt: Date.now(),
                },
          ),
        { concurrency: 4 },
      )

      const goConfigured = configured.some((provider) => provider.providerId === "opencode-go")
      const goSnapshot = goConfigured
        ? yield* forkUsageSnapshot({ credentials, usage: sessionUsage, auth }).pipe(Effect.option)
        : undefined
      const result = buildResetAgenda({
        from: input.from,
        to: input.to,
        providerResults,
        ...(goSnapshot && goSnapshot._tag === "Some" ? { goSnapshot: goSnapshot.value } : {}),
      })
      if (!goConfigured || (goSnapshot && goSnapshot._tag === "Some")) return result
      return {
        ...result,
        failures: [
          ...result.failures,
          {
            providerId: "opencode-go",
            providerName: "OpenCode Go",
            error: "Usage data unavailable",
          },
        ],
      }
    })

    return Service.of({ providers, get, resetsForProvider, resets })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [Auth.node, Account.node, AccountRepo.node, ForkCredentials.node, SessionUsage.node, httpClient, ZenFreeUsage.node],
})
