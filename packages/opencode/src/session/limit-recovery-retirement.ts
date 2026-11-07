import { Effect } from "effect"
import type { Session } from "./session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import type { SessionID } from "./schema"

/**
 * Never retire all synthetic recovery turns during a generation-fenced Cancel.
 * A newer cursor may have been created after the old generation was cleared.
 * Only the exact structural continuation tied to the cancelled cursor may be
 * marked historical, and only after the generation CAS actually succeeded.
 */
export function isRecoveryContinuationFor(
  info: { id: string; role: string; provenance?: { owner: string; source: string; lifetime?: string } },
  continuationID: string,
) {
  const provenance = info.provenance
  return info.id === continuationID && info.role === "user" &&
    provenance?.owner === "host" &&
    provenance.source === SessionTurnProvenance.Source.RecoveryContinuation &&
    provenance.lifetime !== "historical"
}

export const retireSpecificRecoveryContinuation = Effect.fn("SessionLimitRecovery.retireSpecificContinuation")(
  function* (sessions: Session.Interface, sessionID: SessionID, continuationID: string) {
    const messages = yield* sessions.messages({ sessionID }).pipe(Effect.orDie)
    const selected = messages.find((message) => isRecoveryContinuationFor(message.info, continuationID))
    if (!selected || selected.info.role !== "user") return false
    yield* sessions.updateMessage({
      ...selected.info,
      provenance: { ...selected.info.provenance!, lifetime: "historical" as const },
    })
    return true
  },
)
