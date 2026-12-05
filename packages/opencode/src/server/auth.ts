export * as ServerAuth from "./auth"

import { ConfigService } from "@/effect/config-service"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Config as EffectConfig, Context, Option, Redacted } from "effect"
import { isIP } from "node:net"

export type Credentials = {
  password?: string
  username?: string
}

export type DecodedCredentials = {
  readonly username: string
  readonly password: Redacted.Redacted
}

export class Config extends ConfigService.Service<Config>()("@opencode/ServerAuthConfig", {
  password: EffectConfig.string("OPENCODE_SERVER_PASSWORD").pipe(EffectConfig.option),
  username: EffectConfig.string("OPENCODE_SERVER_USERNAME").pipe(EffectConfig.withDefault("opencode")),
  publicUrl: EffectConfig.string("OPENCODE_PUBLIC_URL").pipe(EffectConfig.withDefault("")),
}) {}

export type Info = Context.Service.Shape<typeof Config>

export function required(config: Info) {
  return Option.isSome(config.password) && config.password.value !== ""
}

export function publiclyExposed(config: Info) {
  return !!config.publicUrl?.trim()
}

/**
 * In an unprotected process, a listener must not accidentally expose the
 * workspace, credentials, terminal or pairing routes to the network. This
 * checks the real password source consumed by the HTTP AuthConfig layer,
 * rather than a CLI flag or CORS option that does not authenticate requests.
 *
 * A caller may still use the intentionally unauthenticated loopback server;
 * a remote listener requires OPENCODE_SERVER_PASSWORD before any socket binds.
 */
export function assertSafeListenHost(hostname: string, password: string | undefined) {
  const host = hostname.trim().toLowerCase()
  if (password?.trim()) return
  if (host === "localhost" || host === "localhost." || host === "::1" || host === "[::1]") return
  if (isIP(host) === 4 && host.split(".")[0] === "127") return
  throw new Error(
    `Refusing unauthenticated non-loopback OpenFork server bind to "${hostname}". Set OPENCODE_SERVER_PASSWORD or use --hostname 127.0.0.1.`,
  )
}

export function authorized(credentials: DecodedCredentials, config: Info) {
  return (
    Option.isSome(config.password) &&
    credentials.username === config.username &&
    Redacted.value(credentials.password) === config.password.value
  )
}

export function header(credentials?: Credentials) {
  const password = credentials?.password ?? Flag.OPENCODE_SERVER_PASSWORD
  if (!password) return undefined

  const username = credentials?.username ?? Flag.OPENCODE_SERVER_USERNAME ?? "opencode"
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
}

export function headers(credentials?: Credentials) {
  const authorization = header(credentials)
  if (!authorization) return undefined
  return { Authorization: authorization }
}
