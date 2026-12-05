/**
 * OXP ledger execution identity (source-only, not wired to the installed host).
 *
 * The durable admitted EventV2 request is sanitized for user-facing history:
 * redaction and truncation make it unsuitable as the identity of the actual
 * dispatched tool invocation. This owner captures original JSON arguments and
 * exact dispatch scope BEFORE a write permit is acquired.
 *
 * The only value suitable for the ledger is the domain-separated digest.
 * The immutable private snapshot remains memory-only and may be materialized
 * once the mandatory one-time dispatch CAS has durably acknowledged success
 * AND the host rechecks actual root/capability/Session authorization.
 *
 * A prepared intent is NOT itself an authority to execute anything.
 */
export * as OxpLedgerExecutionIntent from "./ledger-execution-intent"

import { createHash } from "node:crypto"
import { canonicalJson } from "./history-envelope"
import type { OxpActivitySchema } from "./schema"

const accepted = new WeakSet<object>()
const DIGEST = /^[a-f0-9]{64}$/
const identityMax = (s: string, limit: number) =>
  Buffer.byteLength(s, "utf8") > 0 && Buffer.byteLength(s, "utf8") <= limit

export class ExecutionIntentRejected extends Error {
  readonly _tag = "OXP_LEDGER_EXECUTION_INTENT_REJECTED"
  constructor(readonly reason: string) {
    super("OXP ledger execution intent refused: " + reason)
    this.name = "ExecutionIntentRejected"
  }
}

export interface Input {
  readonly hostRunID: string
  readonly plane: OxpActivitySchema.Plane
  readonly tool: string
  readonly action?: string
  readonly rootID?: string
  /** Complete original transport arguments, NEVER the redacted history projection. */
  readonly args: Readonly<Record<string, unknown>>
}

export function prepare(input: Input) {
  if (
    !identityMax(input.hostRunID, 128) ||
    !identityMax(input.tool, 128) ||
    !["augmentation", "delegation", "supervision"].includes(input.plane) ||
    (input.action !== undefined && !identityMax(input.action, 128)) ||
    (input.rootID !== undefined && !identityMax(input.rootID, 256)) ||
    typeof input.args !== "object" ||
    input.args === null ||
    Array.isArray(input.args)
  )
    throw new ExecutionIntentRejected("invalid exact execution scope or original JSON args")

  let argsJSON: string
  let identity: string
  try {
    // The canonicalizer refuses accessors, cycles, ambiguous JSON values,
    // excessive depth and non-plain prototypes. It does not redact secrets.
    argsJSON = canonicalJson(input.args)
    identity = canonicalJson({
      hostRunID: input.hostRunID,
      plane: input.plane,
      tool: input.tool,
      action: input.action ?? null,
      rootID: input.rootID ?? null,
      args: JSON.parse(argsJSON),
    })
  } catch {
    throw new ExecutionIntentRejected("executable arguments are not canonical JSON")
  }
  const digest = createHash("sha256").update("openfork:oxp-ledger-execution-intent:v1\0").update(identity).digest("hex")
  const prepared = Object.freeze({
    digest,
    hostRunID: input.hostRunID,
    plane: input.plane,
    tool: input.tool,
    action: input.action,
    rootID: input.rootID,
    /** Returns a fresh copy, never a reference to the caller's mutable object. */
    readArgs: (): Readonly<Record<string, unknown>> => JSON.parse(argsJSON),
  })
  accepted.add(prepared)
  return prepared
}
export type Prepared = ReturnType<typeof prepare>

export function prove(intent: Prepared, input?: Omit<Input, "args">) {
  if (!intent || !accepted.has(intent) || !Object.isFrozen(intent) || !DIGEST.test(intent.digest)) {
    throw new ExecutionIntentRejected("missing or forged prepared execution snapshot")
  }
  if (
    input &&
    (intent.hostRunID !== input.hostRunID ||
      intent.plane !== input.plane ||
      intent.tool !== input.tool ||
      intent.action !== input.action ||
      intent.rootID !== input.rootID)
  )
    throw new ExecutionIntentRejected("prepared execution scope differs from invocation")
  return { digest: intent.digest } as const
}
