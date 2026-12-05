export * as OptionalCredentialAttribution from "./optional-credential-attribution"

import { Cause, Effect } from "effect"
import { sqliteBusyCode } from "@opencode-ai/core/database/sqlite-busy"

/**
 * Credential usage is telemetry, never an inference/session correctness gate.
 * Catch the complete Effect Cause (including Drizzle failures promoted by
 * orDie), but preserve an explicit Session cancellation/interruption.
 * Do not include query parameters or credential secrets in diagnostics.
 */
export function settle<E, R>(
  attribution: Effect.Effect<void, E, R>,
  context: { readonly sessionID: string; readonly messageID: string },
) {
  return attribution.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("Optional fork credential attribution failed", {
            ...context,
            sqliteCode: sqliteBusyCode(Cause.squash(cause)) ?? "non_busy",
          }),
    ),
  )
}