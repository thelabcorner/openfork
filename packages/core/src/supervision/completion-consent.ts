/** Host-only, task-root-scoped completion-review grant; never a model instruction
 * or a general CSM enable flag. Public grant/revoke authority remains unwired. */
import { Schema } from "effect"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { PositiveInt } from "@opencode-ai/schema/schema"

export const CompletionConsent = Schema.Struct({
  rootMessageID: SessionMessage.ID,
  humanAdmittedSeq: PositiveInt,
  epoch: PositiveInt,
  objectiveRevision: PositiveInt,
  /** Monotonic pair revision assigned by the grant transaction. */
  grantRevision: PositiveInt,
  objective: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  /** Separate explicit permission, absent on legacy review-only grants. */
  allowOneCorrection: Schema.optionalKey(Schema.Boolean),
  /** Production operator grant binds the exact durable canonical task bytes. */
  operatorTaskDigest: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  /** Atomic new queued task, rather than a grant against an existing root. */
  atomicTaskAdmission: Schema.optionalKey(Schema.Literal(true)),
})
export type CompletionConsent = typeof CompletionConsent.Type

const utf8 = new TextEncoder()
const bounded = (s: string, n: number) => s.trim().length > 0 && utf8.encode(s).length <= n

export function decodeCompletionConsent(raw: unknown): CompletionConsent | undefined {
  const decoded = Schema.decodeUnknownOption(CompletionConsent)(raw, { onExcessProperty: "error" })
  if (decoded._tag !== "Some") return undefined
  const value = decoded.value
  if (!bounded(value.objective, 8192) || value.acceptanceCriteria.length === 0 ||
      value.acceptanceCriteria.length > 8 || value.acceptanceCriteria.some((c) => !bounded(c, 1024)))
    return undefined
  return value
}
