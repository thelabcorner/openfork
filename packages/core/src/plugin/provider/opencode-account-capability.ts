import { Hash } from "../../util/hash"
import type { Snapshot } from "./opencode-account-config"
import type { ConsoleV2Config, ConsoleV2Model } from "./opencode-console-v2"

const SENSITIVE_OPTION_KEYS = new Set([
  "apikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "secret",
  "password",
  "authorization",
  "proxyauthorization",
  "xapikey",
  "credential",
  "credentials",
])

const SENSITIVE_HEADER_KEYS = new Set(["authorization", "proxy-authorization", "x-api-key", "api-key"])

function sanitize(value: unknown, key?: string): unknown {
  const normalized = key?.replaceAll(/[-_]/g, "").toLowerCase()
  if (normalized && SENSITIVE_OPTION_KEYS.has(normalized)) return undefined
  if (Array.isArray(value)) return value.map((item) => sanitize(item))
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value).flatMap(([childKey, child]) => {
      const next = sanitize(child, childKey)
      return next === undefined ? [] : [[childKey, next]]
    }),
  )
}

function sanitizeHeaders(headers: Readonly<Record<string, string>> | undefined) {
  if (!headers) return undefined
  const result = Object.fromEntries(
    Object.entries(headers).filter(([key]) => !SENSITIVE_HEADER_KEYS.has(key.toLowerCase())),
  )
  return Object.keys(result).length > 0 ? result : undefined
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, canonical(child)]),
  )
}

export interface AccountModelCapability {
  /** Account-neutral V1 selection key from the provider's models record. */
  readonly id: string
  /** Provider-wire model id; may differ from the selection key. */
  readonly apiID: string
  readonly providerID: string
  readonly config: Readonly<Record<string, unknown>>
  /** Raw modern direct request overlays; not legacy provider options. */
  readonly modern?: {
    readonly body?: Readonly<Record<string, unknown>>
    readonly settings?: Readonly<Record<string, unknown>>
    readonly variants?: ReadonlyArray<{
      readonly id: string
      readonly headers?: Readonly<Record<string, string>>
      readonly body?: Readonly<Record<string, unknown>>
      readonly settings?: Readonly<Record<string, unknown>>
    }>
  }
}

export interface AccountProviderCapability {
  /** Account-neutral V1 provider selection key from the config record. */
  readonly id: string
  readonly name?: string
  /** V2 canonical model donor; not an account selector or a route witness. */
  readonly canonical?: string
  readonly configuredID?: string
  readonly api?: string
  readonly npm?: string
  readonly options: Readonly<Record<string, unknown>>
  readonly headers?: Readonly<Record<string, string>>
  readonly models: Readonly<Record<string, AccountModelCapability>>
  /** Stable, secret-free identity of this account-specific transport definition. */
  readonly configIdentity: string
  readonly modern?: { readonly body?: Readonly<Record<string, unknown>> }
}

const modernRecord = (value: unknown): Readonly<Record<string, unknown>> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Readonly<Record<string, unknown>>) : {}

const modernFinite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

/** Upstream V2 uses aisdk-prefixed package specifiers, while V1 SDK
 * construction expects the real import. Unknown protocols fail closed.
 */
function sdkPackage(value: string | undefined): string | undefined {
  if (!value) return undefined
  if (value.startsWith("aisdk:")) {
    const name = value.slice("aisdk:".length)
    if (!name) throw new Error("OpenCode Console V2 provider has an empty SDK package")
    return name
  }
  if (value.includes(":")) throw new Error("OpenCode Console V2 provider uses an unsupported package protocol")
  return value
}

/** V2 may publish context pricing tiers. Do not misstate a variable schedule as one flat V1 cost. */
function modernCost(model: ConsoleV2Model) {
  const price = Array.isArray(model.cost) ? (model.cost.length === 1 ? model.cost[0] : undefined) : model.cost
  const cost = modernRecord(price)
  const input = modernFinite(cost.input)
  const output = modernFinite(cost.output)
  if (input === undefined || output === undefined) return undefined
  const cache = modernRecord(cost.cache)
  return {
    input,
    output,
    ...(modernFinite(cache.read) === undefined ? {} : { cache_read: modernFinite(cache.read) }),
    ...(modernFinite(cache.write) === undefined ? {} : { cache_write: modernFinite(cache.write) }),
  }
}

export function projectConsoleV2Providers(modern: ConsoleV2Config): Record<string, AccountProviderCapability> {
  const providers: Record<string, AccountProviderCapability> = Object.create(null)
  for (const [providerID, source] of Object.entries(modern.providers)) {
    if (!providerID || ["__proto__", "prototype", "constructor"].includes(providerID)) continue
    const options = (sanitize(source.settings ?? {}) ?? {}) as Record<string, unknown>
    const npm = sdkPackage(source.package)
    const headers = sanitizeHeaders(source.headers)
    const body = (sanitize(source.body ?? {}) ?? {}) as Record<string, unknown>
    const models: Record<string, AccountModelCapability> = Object.create(null)

    for (const [modelID, raw] of Object.entries(source.models ?? {})) {
      if (raw.disabled || !modelID || ["__proto__", "prototype", "constructor"].includes(modelID)) continue
      // V2's non-language primitives have different transport contracts.
      // A V1 language adapter must not present them as ordinary chat models.
      if (raw.type !== undefined && raw.type !== "chat" && raw.type !== "decision") continue
      const settings = (sanitize(raw.settings ?? {}) ?? {}) as Record<string, unknown>
      const modelHeaders = sanitizeHeaders(raw.headers)
      const modelBody = (sanitize(raw.body ?? {}) ?? {}) as Record<string, unknown>
      const modelNpm = sdkPackage(raw.package) ?? npm
      const choices = raw.variants?.map((variant) => ({
        id: variant.id,
        headers: sanitizeHeaders(variant.headers),
        body: (sanitize(variant.body ?? {}) ?? {}) as Record<string, unknown>,
        settings: (sanitize(variant.settings ?? {}) ?? {}) as Record<string, unknown>,
      }))
      const wireID = raw.modelID?.trim() || modelID
      const api =
        typeof settings.baseURL === "string" && settings.baseURL.trim()
          ? settings.baseURL
          : typeof options.baseURL === "string"
            ? options.baseURL
            : undefined
      const cost = modernCost(raw)
      const limit = modernRecord(raw.limit)
      const supports = modernRecord(raw.capabilities)
      const input = Array.isArray(supports.input) ? supports.input : undefined
      const output = Array.isArray(supports.output) ? supports.output : undefined
      const reasoning = modernRecord(supports.reasoning)
      const modelConfig: Record<string, unknown> = {
        id: wireID,
        ...(raw.name ? { name: raw.name } : {}),
        ...(raw.family ? { family: raw.family } : {}),
        ...(raw.releaseDate ? { release_date: raw.releaseDate } : {}),
        ...(raw.type === "decision" ? { primitive: "system-one" } : {}),
        ...(cost ? { cost } : {}),
        ...(modernFinite(limit.context) !== undefined && modernFinite(limit.output) !== undefined
          ? {
              limit: {
                context: modernFinite(limit.context),
                output: modernFinite(limit.output),
                ...(modernFinite(limit.input) === undefined ? {} : { input: modernFinite(limit.input) }),
              },
            }
          : {}),
        ...(typeof supports.tools === "boolean" ? { tool_call: supports.tools } : {}),
        ...(typeof supports.temperature === "boolean" ? { temperature: supports.temperature } : {}),
        ...(typeof reasoning.supported === "boolean" ? { reasoning: reasoning.supported } : {}),
        ...(input || output
          ? {
              modalities: {
                ...(input ? { input: input.filter((item): item is string => typeof item === "string") } : {}),
                ...(output ? { output: output.filter((item): item is string => typeof item === "string") } : {}),
              },
            }
          : {}),
        provider: {
          ...(modelNpm ? { npm: modelNpm } : {}),
          ...(api ? { api } : {}),
        },
        options: settings,
        ...(modelHeaders ? { headers: modelHeaders } : {}),
        variants: Object.fromEntries(
          (choices ?? []).map((variant) => [
            variant.id,
            {
              options: variant.settings,
              ...(variant.headers ? { headers: variant.headers } : {}),
            },
          ]),
        ),
      }
      models[modelID] = {
        id: modelID,
        apiID: wireID,
        providerID,
        config: modelConfig,
        modern: {
          settings,
          body: modelBody,
          variants: choices,
        },
      }
    }

    const transport = { providerID, package: npm, options, headers, body, models }
    providers[providerID] = {
      id: providerID,
      ...(source.name ? { name: source.name } : {}),
      ...(source.canonical ? { canonical: source.canonical } : {}),
      ...(npm ? { npm } : {}),
      ...(typeof options.baseURL === "string" ? { api: options.baseURL } : {}),
      options,
      ...(headers ? { headers } : {}),
      models,
      modern: { body },
      configIdentity: Hash.fast(JSON.stringify(canonical(transport))),
    }
  }
  return providers
}

export interface AccountCapabilitySnapshot {
  readonly scope: string
  readonly credentialID: Snapshot["credentialID"]
  readonly credentialRevision: number
  readonly configVersion: number
  readonly providers: Readonly<Record<string, AccountProviderCapability>>
  readonly servesModel: (providerID: string, modelID: string) => boolean
}

/**
 * Compile a secret-free routing/execution capability index from one account's
 * decoded Console config. This is not the user-facing merged discovery catalog:
 * it remains account-specific and is safe to attach to a router Candidate.
 */
export function projectAccountCapabilities(snapshot: Snapshot): AccountCapabilitySnapshot {
  if (snapshot.modern) {
    const providers = projectConsoleV2Providers(snapshot.modern)
    return {
      scope: snapshot.scope,
      credentialID: snapshot.credentialID,
      credentialRevision: snapshot.credentialRevision,
      configVersion: snapshot.version,
      providers,
      servesModel: (providerID, modelID) => providers[providerID]?.models[modelID] !== undefined,
    }
  }
  const providers: Record<string, AccountProviderCapability> = {}

  for (const [providerKey, rawProvider] of Object.entries(snapshot.config?.provider ?? {})) {
    const providerID = providerKey
    const configuredID = rawProvider.id?.trim()
    const options = (sanitize(rawProvider.options ?? {}) ?? {}) as Record<string, unknown>
    const providerHeaders = sanitizeHeaders(
      rawProvider.options && typeof rawProvider.options === "object"
        ? ((rawProvider.options as Record<string, unknown>).headers as Record<string, string> | undefined)
        : undefined,
    )

    const models: Record<string, AccountModelCapability> = {}
    for (const [modelKey, rawModel] of Object.entries(rawProvider.models ?? {})) {
      const apiID = rawModel.id?.trim() || modelKey
      const modelConfig = sanitize({
        ...rawModel,
        ...(rawModel.id ? { id: apiID } : {}),
        headers: sanitizeHeaders(rawModel.headers),
      }) as Record<string, unknown>
      models[modelKey] = { id: modelKey, apiID, providerID, config: modelConfig }
    }

    const transport = {
      providerID,
      configuredID,
      api: rawProvider.api,
      npm: rawProvider.npm,
      options,
      headers: providerHeaders,
      models: Object.fromEntries(Object.entries(models).map(([id, model]) => [id, model.config])),
    }
    providers[providerID] = {
      id: providerID,
      ...(rawProvider.name ? { name: rawProvider.name } : {}),
      ...(configuredID ? { configuredID } : {}),
      ...(rawProvider.api ? { api: rawProvider.api } : {}),
      ...(rawProvider.npm ? { npm: rawProvider.npm } : {}),
      options,
      ...(providerHeaders ? { headers: providerHeaders } : {}),
      models,
      configIdentity: Hash.fast(JSON.stringify(canonical(transport))),
    }
  }

  return {
    scope: snapshot.scope,
    credentialID: snapshot.credentialID,
    credentialRevision: snapshot.credentialRevision,
    configVersion: snapshot.version,
    providers,
    servesModel: (providerID, modelID) => providers[providerID]?.models[modelID] !== undefined,
  }
}
