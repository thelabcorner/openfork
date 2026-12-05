import { Effect } from "effect"
import type { Session } from "./session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { MessageID, type SessionID } from "./schema"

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
    // The recovery cursor contains its exact producer message ID. Hydrating
    // every Part in a long Session to verify that one ID is unnecessary.
    const selected = yield* sessions.messageInfo({ sessionID, messageID: MessageID.make(continuationID) })
    if (!selected || !isRecoveryContinuationFor(selected, continuationID) || selected.role !== "user") return false
    yield* sessions.updateMessage({
      ...selected,
      provenance: { ...selected.provenance!, lifetime: "historical" as const },
    })
    return true
  },
)
