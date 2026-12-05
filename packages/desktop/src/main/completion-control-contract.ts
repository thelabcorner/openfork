/** Desktop/private parent-channel wire shape. Not an HTTP or tool contract.
 * The sidecar independently validates the same intent against canonical data. */
type Target = { workerSessionID: string; supervisionID: string; epoch: number; expectedRevision: number }
export type CompletionIntent = Target & (({ rootMessageID: string } & (
  | { action: "grant"; acceptanceCriteria: string[]; allowOneCorrection: boolean }
  | { action: "revoke" }
  | { action: "end"; decisionID: string }
)) | { action: "queue"; task: string; acceptanceCriteria: string[]; allowOneCorrection: boolean })
export type CompletionTicket = { ticket: string; expiresAt: number; detail: string; action: CompletionIntent["action"] }
export type CompletionReceipt = { workerSessionID: string; revision: number; queuedRootMessageID?: string }
export type CompletionParentRequest =
  | { action: "prepare"; intent: CompletionIntent }
  | { action: "commit" | "cancel"; ticket: string }
export type CompletionParentResult = CompletionTicket | CompletionReceipt | null
export interface CompletionControlClient {
  prepare(intent: CompletionIntent): Promise<CompletionTicket>
  commit(ticket: string): Promise<CompletionReceipt>
  cancel(ticket: string): Promise<void>
}
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const exact = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k))
const identifier = (v: unknown, prefix: string, max = 128): v is string =>
  typeof v === "string" && v.startsWith(prefix) && v.length <= max && /^[a-zA-Z0-9_-]+$/.test(v)
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0
export const isCompletionTicketID = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v)
const action = (v: unknown): v is CompletionIntent["action"] => v === "grant" || v === "revoke" || v === "end" || v === "queue"
const boundedText = (v: unknown, max: number): v is string => typeof v === "string" &&
  v.trim().length > 0 && new TextEncoder().encode(v).length <= max &&
  !/[\p{Cc}\p{Cf}]/u.test(v.replace(/[\r\n\t]/g, ""))
const criteria = (v: unknown): v is string[] => Array.isArray(v) && v.length >= 1 &&
  v.length <= 4 && v.every(c => boundedText(c, 256))

export function parseCompletionIntent(raw: unknown): CompletionIntent | undefined {
  if (!record(raw) || !action(raw.action) || !identifier(raw.workerSessionID, "ses") ||
    !identifier(raw.supervisionID, "csm_", 80) ||
    !positive(raw.epoch) || !positive(raw.expectedRevision)) return
  if (raw.action === "queue") {
    if (!exact(raw, ["workerSessionID", "supervisionID", "epoch", "expectedRevision", "action", "task", "acceptanceCriteria", "allowOneCorrection"]) ||
      !boundedText(raw.task, 1200) || raw.task.trimStart().startsWith("/") ||
      !criteria(raw.acceptanceCriteria) || typeof raw.allowOneCorrection !== "boolean") return
    return { workerSessionID: raw.workerSessionID, supervisionID: raw.supervisionID, epoch: raw.epoch,
      expectedRevision: raw.expectedRevision, action: "queue", task: raw.task,
      acceptanceCriteria: [...raw.acceptanceCriteria], allowOneCorrection: raw.allowOneCorrection }
  }
  if (!identifier(raw.rootMessageID, "msg")) return
  const keys = ["workerSessionID", "supervisionID", "epoch", "expectedRevision", "rootMessageID", "action"]
  const base = { workerSessionID: raw.workerSessionID, supervisionID: raw.supervisionID,
    epoch: raw.epoch, expectedRevision: raw.expectedRevision, rootMessageID: raw.rootMessageID }
  if (raw.action === "grant") {
    if (!exact(raw, [...keys, "acceptanceCriteria", "allowOneCorrection"]) || typeof raw.allowOneCorrection !== "boolean" ||
      !Array.isArray(raw.acceptanceCriteria) || raw.acceptanceCriteria.length < 1 || raw.acceptanceCriteria.length > 4 ||
      !raw.acceptanceCriteria.every((v: unknown) => typeof v === "string" && v.trim().length > 0 &&
        new TextEncoder().encode(v).length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(v.replace(/[\r\n\t]/g, "")))) return
    return { ...base, action: "grant", acceptanceCriteria: [...raw.acceptanceCriteria], allowOneCorrection: raw.allowOneCorrection }
  }
  if (raw.action === "end") {
    if (!exact(raw, [...keys, "decisionID"]) || !identifier(raw.decisionID, "csd_", 80)) return
    return { ...base, action: "end", decisionID: raw.decisionID }
  }
  if (!exact(raw, keys)) return
  return { ...base, action: "revoke" }
}
export function parseCompletionParentRequest(raw: unknown): CompletionParentRequest | undefined {
  if (!record(raw)) return
  if (raw.action === "prepare" && exact(raw, ["action", "intent"])) {
    const intent = parseCompletionIntent(raw.intent)
    return intent ? { action: "prepare", intent } : undefined
  }
  if ((raw.action === "commit" || raw.action === "cancel") && exact(raw, ["action", "ticket"]) && isCompletionTicketID(raw.ticket))
    return { action: raw.action, ticket: raw.ticket }
}
export function isCompletionTicket(v: unknown): v is CompletionTicket {
  return record(v) && exact(v, ["ticket", "expiresAt", "detail", "action"]) && isCompletionTicketID(v.ticket) &&
    positive(v.expiresAt) && action(v.action) && typeof v.detail === "string" && v.detail.length > 0 &&
    new TextEncoder().encode(v.detail).length <= 5500 && !/[\p{Cf}]/u.test(v.detail)
}
export function isCompletionReceipt(v: unknown): v is CompletionReceipt {
  return record(v) && identifier(v.workerSessionID, "ses") && positive(v.revision) &&
    (exact(v, ["workerSessionID", "revision"]) ||
      (exact(v, ["workerSessionID", "revision", "queuedRootMessageID"]) && identifier(v.queuedRootMessageID, "msg_")))
}
