/**
 * Durable T10 tool-call claim identity.
 *
 * The host derives both hashes from a *validated* ActionKey. A model may only
 * choose an opaque offered targetID; it never chooses these names or hashes.
 * callKey deliberately EXCLUDES args, leaf, nonce and verdict ID so one
 * physical call can never be admitted twice under modified proposals.
 */
import { createHash } from "node:crypto"
import { Schema } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"

export function validateActionKey(raw: unknown): Supervision.ActionKey | null {
  try {
    return Schema.decodeUnknownSync(Supervision.ActionKey)(raw, { onExcessProperty: "error" })
  } catch {
    return null
  }
}

const fields = [
  "workerSessionID", "supervisionID", "epoch", "objectiveRevision",
  "workerRootMessageID", "executionGeneration", "attemptID", "sequence",
  "callID", "leaf", "argsDigest", "proposalNonce",
] as const

export function sameExactAction(left: Supervision.ActionKey, right: Supervision.ActionKey): boolean {
  return fields.every((key) => left[key] === right[key])
}

function digest(fields: readonly (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex")
}

export function physicalCallKey(action: Supervision.ActionKey): string {
  return digest([
    "supervision-action-physical-v1",
    action.workerSessionID, action.supervisionID, action.epoch,
    action.objectiveRevision, action.workerRootMessageID,
    action.executionGeneration, action.attemptID, action.callID,
  ])
}

export function exactActionDigest(action: Supervision.ActionKey): string {
  return digest([
    "supervision-action-exact-v1",
    ...fields.map((key) => action[key]),
  ])
}
