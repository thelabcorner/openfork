import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { shouldEnableClaudeFirstParty } from "@/plugin/shared"
import { Credential } from "@opencode-ai/core/credential"
import { EventV2 } from "@opencode-ai/core/event"
import { GlobalIntegrationAuth } from "@opencode-ai/core/integration/global-auth"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { Integration } from "@opencode-ai/schema/integration"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/unstable/httpapi"
import { RootHttpApi } from "../api"
import { InvalidRequestError } from "../errors"

// Native Claude subscription identity. Its account and credentials belong to
// the official CLI, so this bootstrap-free projection must not turn a legacy
// auth.json marker into a visible/keyed connection.
const CLAUDE_NATIVE_ID = "claude"

const configSource = (
  value: { npm?: string; models?: Record<string, unknown> } | undefined,
): "custom" | "config" =>
  value?.npm === "@ai-sdk/openai-compatible" && Object.keys(value.models ?? {}).length > 0 ? "custom" : "config"

export const providerSettingsHandlers = HttpApiBuilder.group(RootHttpApi, "provider-settings", (handlers) =>
  Effect.gen(function* () {
    const changed = (events: EventV2.Interface, integrationID: Integration.ID) =>
      Effect.all(
        [
          events.publish(Integration.Event.ConnectionUpdated, { integrationID }),
          events.publish(Integration.Event.Updated, {}),
        ],
        { discard: true },
      )

    const list = Effect.fn("ProviderSettingsHttpApi.list")(function* () {
      const models = yield* ModelsDev.Service
      const config = yield* Config.Service
      const auth = yield* Auth.Service
      const credential = yield* Credential.Service
      const [catalog, globalConfig, legacyCredentials, storedCredentials] = yield* Effect.all(
        [models.get(), config.getGlobal(), auth.all().pipe(Effect.orDie), credential.all()],
        { concurrency: 4 },
      )
      const saved = Map.groupBy(storedCredentials, (item) => String(item.integrationID))
      const configured = globalConfig.provider ?? {}
      const disabled = new Set(globalConfig.disabled_providers ?? [])
      const enabled = globalConfig.enabled_providers ? new Set(globalConfig.enabled_providers) : undefined
      // Built-in plugin providers can have a saved legacy Auth record without
      // a Models.dev or config row. Include those identities in this global,
      // bootstrap-free settings projection without initializing plugin runtime.
      const ids = new Set([...Object.keys(catalog), ...Object.keys(configured), ...Object.keys(legacyCredentials)])
      if (shouldEnableClaudeFirstParty()) ids.add(CLAUDE_NATIVE_ID)
      else ids.delete(CLAUDE_NATIVE_ID)

      return {
        providers: [...ids]
          .filter((id) => !disabled.has(id) && (!enabled || enabled.has(id)))
          .map((id) => {
            const nativeClaude = id === CLAUDE_NATIVE_ID
            const modelProvider = catalog[id]
            const configuredProvider = configured[id]
            const env = configuredProvider?.env ?? modelProvider?.env ?? []
            const hasEnvironment = env.some((name) => !!process.env[name])
            const hasConfig = configuredProvider !== undefined
            // The native Claude account is CLI-owned. A stored auth.json entry
            // is never a visible connection and never contributes to keyed
            // source/connected state.
            const hasLegacyAuth = !nativeClaude && legacyCredentials[id] !== undefined
            const credentialConnections = nativeClaude
              ? []
              : (saved.get(id) ?? [])
                  .toReversed()
                  .map((item) => ({
                    type: "credential" as const,
                    id: item.id,
                    label: item.label,
                    ...(item.active ? { active: true as const } : {}),
                  }))
            const envConnections = env.filter((name) => !!process.env[name]).map((name) => ({ type: "env" as const, name }))
            const connections = nativeClaude ? [] : [...credentialConnections, ...envConnections]
            const source = nativeClaude
              ? hasConfig
                ? configSource(configuredProvider)
                : ("custom" as const)
              : hasConfig
                ? configSource(configuredProvider)
                : hasEnvironment
                  ? ("env" as const)
                  : hasLegacyAuth
                    ? ("custom" as const)
                    : ("api" as const)
            const hasPaidModels = Object.values(modelProvider?.models ?? {}).some(
              (model) => (model.cost?.input ?? 0) > 0 || (model.cost?.output ?? 0) > 0,
            )
            return {
              id,
              name: nativeClaude
                ? (configuredProvider?.name ?? "Claude Subscription")
                : (configuredProvider?.name ?? modelProvider?.name ?? (id === "workbuddy" ? "WorkBuddy" : id)),
              source,
              // CLI login is not observable without spawning the CLI, so this
              // Tier-0 projection fails closed instead of claiming a connection.
              connected: nativeClaude ? false : connections.length > 0 || legacyCredentials[id] !== undefined || hasConfig,
              hasPaidModels,
              connections,
            }
          })
          .sort((a, b) => a.id.localeCompare(b.id)),
      }
    })

    const modelList = Effect.fn("ProviderSettingsHttpApi.models")(function* () {
      const models = yield* ModelsDev.Service
      const config = yield* Config.Service
      const auth = yield* Auth.Service
      const credential = yield* Credential.Service
      const [catalog, globalConfig, legacyCredentials, storedCredentials] = yield* Effect.all(
        [models.get(), config.getGlobal(), auth.all().pipe(Effect.orDie), credential.all()],
        { concurrency: 4 },
      )
      const saved = Map.groupBy(storedCredentials, (item) => String(item.integrationID))
      const configured = globalConfig.provider ?? {}
      const disabled = new Set(globalConfig.disabled_providers ?? [])
      const enabled = globalConfig.enabled_providers ? new Set(globalConfig.enabled_providers) : undefined
      const ids = new Set([...Object.keys(catalog), ...Object.keys(configured)])
      const output: Array<{
        providerID: string
        providerName: string
        modelID: string
        name: string
        family?: string
        releaseDate: string
      }> = []

      for (const id of ids) {
        if (disabled.has(id) || (enabled && !enabled.has(id))) continue
        const modelProvider = catalog[id]
        const configuredProvider = configured[id]
        const env = configuredProvider?.env ?? modelProvider?.env ?? []
        const connected =
          env.some((name) => !!process.env[name]) ||
          legacyCredentials[id] !== undefined ||
          (saved.get(id)?.length ?? 0) > 0 ||
          configuredProvider !== undefined
        if (!connected) continue

        const providerName = configuredProvider?.name ?? modelProvider?.name ?? id
        const seen = new Set<string>()
        for (const [modelID, model] of Object.entries(modelProvider?.models ?? {})) {
          seen.add(modelID)
          output.push({
            providerID: id,
            providerName,
            modelID,
            name: model.name ?? modelID,
            family: model.family,
            releaseDate: model.release_date ?? "",
          })
        }
        for (const [modelID, model] of Object.entries(configuredProvider?.models ?? {})) {
          if (seen.has(modelID)) continue
          output.push({
            providerID: id,
            providerName,
            modelID,
            name: model.name ?? modelID,
            releaseDate: model.release_date ?? "",
          })
        }
      }

      output.sort(
        (a, b) =>
          a.providerName.localeCompare(b.providerName) ||
          a.name.localeCompare(b.name) ||
          a.modelID.localeCompare(b.modelID),
      )
      return { models: output }
    })

    const connectKey = Effect.fn("ProviderSettingsHttpApi.connectKey")(function* (ctx: {
      params: { providerID: Integration.ID }
      payload: { key: string; label?: string }
    }) {
      const credential = yield* Credential.Service
      const events = yield* EventV2.Service
      yield* credential.add({
        integrationID: ctx.params.providerID,
        label: ctx.payload.label,
        value: Credential.Key.make({ type: "key", key: ctx.payload.key }),
      })
      yield* changed(events, ctx.params.providerID)
      return HttpApiSchema.NoContent.make()
    })

    const auth = Effect.fn("ProviderSettingsHttpApi.auth")(function* (ctx: {
      params: { providerID: Integration.ID }
    }) {
      const service = yield* GlobalIntegrationAuth.Service
      return { methods: yield* service.methods(ctx.params.providerID) }
    })

    const connectOauth = Effect.fn("ProviderSettingsHttpApi.connectOauth")(function* (ctx: {
      params: { providerID: Integration.ID }
      payload: { methodID: Integration.MethodID; inputs: Integration.Inputs; label?: string }
    }) {
      const service = yield* GlobalIntegrationAuth.Service
      return yield* service
        .oauth({
          integrationID: ctx.params.providerID,
          methodID: ctx.payload.methodID,
          inputs: ctx.payload.inputs,
          label: ctx.payload.label,
        })
        .pipe(
          Effect.mapError(
            () =>
              new InvalidRequestError({
                message: "Authentication failed",
                kind: "integration_authorization",
              }),
          ),
        )
    })

    const oauthStatus = Effect.fn("ProviderSettingsHttpApi.oauthStatus")(function* (ctx: {
      params: { attemptID: Integration.AttemptID }
    }) {
      const service = yield* GlobalIntegrationAuth.Service
      return yield* service.attempt.status(ctx.params.attemptID)
    })

    const oauthComplete = Effect.fn("ProviderSettingsHttpApi.oauthComplete")(function* (ctx: {
      params: { attemptID: Integration.AttemptID }
      payload: { code?: string }
    }) {
      const service = yield* GlobalIntegrationAuth.Service
      yield* service.attempt
        .complete({ attemptID: ctx.params.attemptID, code: ctx.payload.code })
        .pipe(
          Effect.mapError(
            (error) =>
              new InvalidRequestError({
                message:
                  error._tag === "Integration.CodeRequired"
                    ? "Authorization code is required"
                    : "Authentication failed",
                kind:
                  error._tag === "Integration.CodeRequired"
                    ? "integration_code_required"
                    : "integration_authorization",
              }),
          ),
        )
      return HttpApiSchema.NoContent.make()
    })

    const oauthCancel = Effect.fn("ProviderSettingsHttpApi.oauthCancel")(function* (ctx: {
      params: { attemptID: Integration.AttemptID }
    }) {
      const service = yield* GlobalIntegrationAuth.Service
      yield* service.attempt.cancel(ctx.params.attemptID)
      return HttpApiSchema.NoContent.make()
    })

    const credentialUpdate = Effect.fn("ProviderSettingsHttpApi.credentialUpdate")(function* (ctx: {
      params: { credentialID: Credential.ID }
      payload: { label: string }
    }) {
      const credential = yield* Credential.Service
      const events = yield* EventV2.Service
      const current = yield* credential.get(ctx.params.credentialID)
      yield* credential.update(ctx.params.credentialID, { label: ctx.payload.label })
      if (current) yield* changed(events, current.integrationID)
      return HttpApiSchema.NoContent.make()
    })

    const credentialRemove = Effect.fn("ProviderSettingsHttpApi.credentialRemove")(function* (ctx: {
      params: { credentialID: Credential.ID }
    }) {
      const credential = yield* Credential.Service
      const events = yield* EventV2.Service
      const current = yield* credential.get(ctx.params.credentialID)
      yield* credential.remove(ctx.params.credentialID)
      if (current) yield* changed(events, current.integrationID)
      return HttpApiSchema.NoContent.make()
    })

    const credentialSelect = Effect.fn("ProviderSettingsHttpApi.credentialSelect")(function* (ctx: {
      params: { credentialID: Credential.ID }
    }) {
      const credential = yield* Credential.Service
      const events = yield* EventV2.Service
      const current = yield* credential.get(ctx.params.credentialID)
      yield* credential.select(ctx.params.credentialID)
      if (current) yield* changed(events, current.integrationID)
      return HttpApiSchema.NoContent.make()
    })

    return handlers
      .handle("list", list)
      .handle("models", modelList)
      .handle("connectKey", connectKey)
      .handle("auth", auth)
      .handle("connectOauth", connectOauth)
      .handle("oauthStatus", oauthStatus)
      .handle("oauthComplete", oauthComplete)
      .handle("oauthCancel", oauthCancel)
      .handle("credentialUpdate", credentialUpdate)
      .handle("credentialRemove", credentialRemove)
      .handle("credentialSelect", credentialSelect)
  }),
)
