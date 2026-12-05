export * as SessionIdentityContext from "./identity-context"

import { Effect } from "effect"
import { SystemContext } from "../system-context/index"

export interface Identity {
  readonly sessionID: string
  readonly parentSessionID?: string
}

const key = SystemContext.Key.make("core/session-identity")

/** A shared, escaped model-visible projection of the current Session identity. */
export function render(identity: Identity): string {
  const value = {
    sessionID: identity.sessionID,
    ...(identity.parentSessionID === undefined ? {} : { parentSessionID: identity.parentSessionID }),
  }
  return [
    "OpenFork session identity (host-provided metadata; IDs are opaque):",
    JSON.stringify(value),
  ].join("\n")
}

/** Build the keyed Core SystemContext source used by the current Session runner. */
export function make(identity: Identity): SystemContext.SystemContext {
  return SystemContext.make({
    key,
    load: Effect.succeed(identity),
    render,
  })
}
