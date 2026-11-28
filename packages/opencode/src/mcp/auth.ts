import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import path from "path"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Global } from "@opencode-ai/core/global"
import { Effect, Layer, Context, Option, Schema } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"

export const Tokens = Schema.Struct({
  accessToken: Schema.mutableKey(Schema.String),
  refreshToken: Schema.mutableKey(Schema.optional(Schema.String)),
  expiresAt: Schema.mutableKey(Schema.optional(Schema.Number)),
  scope: Schema.mutableKey(Schema.optional(Schema.String)),
})
export type Tokens = Schema.Schema.Type<typeof Tokens>

export const ClientInfo = Schema.Struct({
  clientId: Schema.mutableKey(Schema.String),
  clientSecret: Schema.mutableKey(Schema.optional(Schema.String)),
  clientIdIssuedAt: Schema.mutableKey(Schema.optional(Schema.Number)),
  clientSecretExpiresAt: Schema.mutableKey(Schema.optional(Schema.Number)),
})
export type ClientInfo = Schema.Schema.Type<typeof ClientInfo>

export const Entry = Schema.Struct({
  tokens: Schema.mutableKey(Schema.optional(Tokens)),
  clientInfo: Schema.mutableKey(Schema.optional(ClientInfo)),
  codeVerifier: Schema.mutableKey(Schema.optional(Schema.String)),
  oauthState: Schema.mutableKey(Schema.optional(Schema.String)),
  serverUrl: Schema.mutableKey(Schema.optional(Schema.String)),
})
export type Entry = Schema.Schema.Type<typeof Entry>

const decodeAuthData = Schema.decodeUnknownOption(Schema.Record(Schema.String, Entry))
type AuthData = Record<string, Entry>

/** Distinguish a changed server binding from a newer same-server credential
 * generation. Neither case authorizes a callback to overwrite the stored row.
 */
export type ScopedUpdateResult = "saved" | "url_changed" | "stale"

export interface CredentialSnapshot {
  readonly accessToken?: string
  readonly refreshToken?: string
  readonly clientId?: string
  readonly clientSecret?: string
}

const filepath = path.join(Global.Path.data, "mcp-auth.json")
const lockKey = `mcp-auth:${filepath}`

export interface Interface {
  readonly all: () => Effect.Effect<Record<string, Entry>>
  readonly get: (mcpName: string) => Effect.Effect<Entry | undefined>
  readonly getForUrl: (mcpName: string, serverUrl: string) => Effect.Effect<Entry | undefined>
  readonly set: (mcpName: string, entry: Entry, serverUrl?: string) => Effect.Effect<void>
  readonly remove: (mcpName: string) => Effect.Effect<void>
  readonly updateTokens: (mcpName: string, tokens: Tokens, serverUrl?: string) => Effect.Effect<void>
  readonly updateClientInfo: (mcpName: string, clientInfo: ClientInfo, serverUrl?: string) => Effect.Effect<void>
  /**
   * OAuth transport callbacks can outlive a change to the configured server
   * URL. These compare the current binding and write under the same file lock
   * so obsolete clients cannot transplant tokens/client IDs across servers.
   * Unbound legacy entries cannot be adopted by an old transport.
   */
  readonly updateTokensForUrl: (
    mcpName: string,
    tokens: Tokens,
    serverUrl: string,
    expected?: CredentialSnapshot,
  ) => Effect.Effect<ScopedUpdateResult>
  readonly updateClientInfoForUrl: (
    mcpName: string,
    clientInfo: ClientInfo,
    serverUrl: string,
    expected?: CredentialSnapshot,
  ) => Effect.Effect<ScopedUpdateResult>
  readonly invalidateForUrl: (
    mcpName: string,
    serverUrl: string,
    type: "all" | "client" | "tokens",
    expected?: CredentialSnapshot,
  ) => Effect.Effect<void>
  readonly updateCodeVerifier: (mcpName: string, codeVerifier: string) => Effect.Effect<void>
  readonly clearCodeVerifier: (mcpName: string) => Effect.Effect<void>
  readonly updateOAuthState: (mcpName: string, oauthState: string) => Effect.Effect<void>
  readonly getOAuthState: (mcpName: string) => Effect.Effect<string | undefined>
  readonly clearOAuthState: (mcpName: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/McpAuth") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const flock = yield* EffectFlock.Service

    const read = Effect.fn("McpAuth.read")(function* () {
      return yield* fs.readJson(filepath).pipe(
        Effect.map((data): AuthData => Option.getOrElse(decodeAuthData(data), () => ({}) as AuthData) as AuthData),
        Effect.catch(() => Effect.succeed({} as AuthData)),
      )
    })

    const all = Effect.fn("McpAuth.all")(function* () {
      return yield* read().pipe(flock.withLock(lockKey), Effect.orDie)
    })

    const mutate = Effect.fn("McpAuth.mutate")(function* (update: (data: AuthData) => AuthData | undefined) {
      yield* Effect.gen(function* () {
        const next = update(yield* read())
        if (!next) return
        yield* fs.writeJson(filepath, next, 0o600).pipe(Effect.orDie)
      }).pipe(flock.withLock(lockKey), Effect.orDie)
    })

    const get = Effect.fn("McpAuth.get")(function* (mcpName: string) {
      const data = yield* all()
      return data[mcpName]
    })

    const getForUrl = Effect.fn("McpAuth.getForUrl")(function* (mcpName: string, serverUrl: string) {
      const entry = yield* get(mcpName)
      if (!entry) return undefined
      if (!entry.serverUrl) return undefined
      if (entry.serverUrl !== serverUrl) return undefined
      return entry
    })

    const set = Effect.fn("McpAuth.set")(function* (mcpName: string, entry: Entry, serverUrl?: string) {
      yield* mutate((data) => ({
        ...data,
        [mcpName]: serverUrl ? { ...entry, serverUrl } : entry,
      }))
    })

    const remove = Effect.fn("McpAuth.remove")(function* (mcpName: string) {
      yield* mutate((data) => {
        const next = { ...data }
        delete next[mcpName]
        return next
      })
    })

    const updateField = <K extends keyof Entry>(field: K, spanName: string) =>
      Effect.fn(`McpAuth.${spanName}`)(function* (mcpName: string, value: NonNullable<Entry[K]>, serverUrl?: string) {
        yield* mutate((data) => {
          const entry = data[mcpName] ?? {}
          entry[field] = value
          if (serverUrl) entry.serverUrl = serverUrl
          return { ...data, [mcpName]: entry }
        })
      })

    const clearField = (field: keyof Entry, spanName: string) =>
      Effect.fn(`McpAuth.${spanName}`)(function* (mcpName: string) {
        yield* mutate((data) => {
          const entry = data[mcpName]
          if (!entry) return undefined
          delete entry[field]
          return { ...data, [mcpName]: entry }
        })
      })

    const updateTokens = updateField("tokens", "updateTokens")
    const updateClientInfo = updateField("clientInfo", "updateClientInfo")
    const updateForUrl = <K extends "tokens" | "clientInfo">(field: K) =>
      Effect.fn(`McpAuth.updateForUrl.${field}`)(function* (
        mcpName: string,
        value: NonNullable<Entry[K]>,
        serverUrl: string,
        expected?: CredentialSnapshot,
      ) {
        // Validation, mutation and disk write are one operation under the
        // same named file lock as every other credential update. Checking
        // getForUrl() before a separate update would leave a TOCTOU gap.
        return yield* Effect.gen(function* () {
          const data = yield* read()
          const entry = data[mcpName]
          if (entry && entry.serverUrl !== serverUrl) return "url_changed" as const
          // SDK auth() can refresh the same one-time token concurrently from
          // multiple clients. The current credential must still be the one
          // returned by provider.tokens()/clientInformation() before exchange.
          // Compare under the file lock; no read-then-write race is allowed.
          const stale =
            field === "tokens"
              ? entry?.tokens?.accessToken !== expected?.accessToken ||
                entry?.tokens?.refreshToken !== expected?.refreshToken
              : entry?.clientInfo?.clientId !== expected?.clientId ||
                entry?.clientInfo?.clientSecret !== expected?.clientSecret
          if (stale) return "stale" as const
          const next = { ...entry, [field]: value, serverUrl }
          yield* fs.writeJson(filepath, { ...data, [mcpName]: next }, 0o600).pipe(Effect.orDie)
          return "saved" as const
        }).pipe(flock.withLock(lockKey), Effect.orDie)
      })
    const updateTokensForUrl = updateForUrl("tokens")
    const updateClientInfoForUrl = updateForUrl("clientInfo")
    const invalidateForUrl = Effect.fn("McpAuth.invalidateForUrl")(function* (
      mcpName: string,
      serverUrl: string,
      type: "all" | "client" | "tokens",
      expected?: CredentialSnapshot,
    ) {
      yield* mutate((data) => {
        const entry = data[mcpName]
        if (!entry || entry.serverUrl !== serverUrl) return undefined
        // Invalidation must also compare the generation which the failing
        // transport actually observed. Otherwise an older 401/refresh error
        // would erase a successful refresh by another process/connection.
        if (
          ((type === "tokens" || type === "all") &&
            (entry.tokens?.accessToken !== expected?.accessToken ||
              entry.tokens?.refreshToken !== expected?.refreshToken)) ||
          ((type === "client" || type === "all") &&
            (entry.clientInfo?.clientId !== expected?.clientId ||
              entry.clientInfo?.clientSecret !== expected?.clientSecret))
        )
          return undefined
        if (type === "all") {
          const next = { ...data }
          delete next[mcpName]
          return next
        }
        const next = { ...entry }
        if (type === "tokens") delete next.tokens
        if (type === "client") delete next.clientInfo
        return { ...data, [mcpName]: next }
      })
    })
    const updateCodeVerifier = updateField("codeVerifier", "updateCodeVerifier")
    const updateOAuthState = updateField("oauthState", "updateOAuthState")
    const clearCodeVerifier = clearField("codeVerifier", "clearCodeVerifier")
    const clearOAuthState = clearField("oauthState", "clearOAuthState")

    const getOAuthState = Effect.fn("McpAuth.getOAuthState")(function* (mcpName: string) {
      const entry = yield* get(mcpName)
      return entry?.oauthState
    })

    return Service.of({
      all,
      get,
      getForUrl,
      set,
      remove,
      updateTokens,
      updateClientInfo,
      updateTokensForUrl,
      updateClientInfoForUrl,
      invalidateForUrl,
      updateCodeVerifier,
      clearCodeVerifier,
      updateOAuthState,
      getOAuthState,
      clearOAuthState,
    })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [FSUtil.node, EffectFlock.node] })

export * as McpAuth from "./auth"
