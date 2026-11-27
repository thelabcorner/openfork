/**
 * Stable, globally unique logical identity of a durable OXP invocation phase.
 *
 * This uses EventV2.event.id as an interim same-database uniqueness fence
 * without materializing a second unapproved schema. The hash is SHA-256 over
 * an explicit namespace, phase, and invocation ID. Retries must keep this ID;
 * new schema/protocol versions must not mint a new ID for the same phase.
 *
 * Historical records written with random IDs still require audited global
 * reindex/quarantine and pointer repair. This does not fence old binaries or
 * separately owned host databases; the canonical phase claim remains P0.
 */
import { createHash } from "node:crypto"
import { EventV2 } from "../event"

export type OxpHistoryPhase = "admitted" | "settled"

export const phaseEventID = (invocationID: string, phase: OxpHistoryPhase): EventV2.ID => {
  const identity = JSON.stringify(["openfork-oxp-history-v1", invocationID, phase])
  const digest = createHash("sha256").update(identity, "utf8").digest("hex")
  return EventV2.ID.make(`evt_oxp_${phase}_${digest}`)
}
