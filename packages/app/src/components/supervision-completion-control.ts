/** Renderer intent only. A native confirmation and the private backend
 * transaction own all authority; never fall back to an ordinary prompt send. */
type Target = { workerSessionID: string; supervisionID: string; epoch: number; expectedRevision: number }
export type CompletionControlIntent = Target & (
  | { action: "queue"; task: string; acceptanceCriteria: string[]; allowOneCorrection: boolean }
  | { action: "revoke"; rootMessageID: string }
  | { action: "end"; rootMessageID: string; decisionID: string }
)
export type CompletionControlResult = { state: "cancelled" } |
  { state: "applied"; revision: number; queuedRootMessageID?: string }
export interface CompletionControlPlatform {
  available(serverURL: string): Promise<boolean>
  confirm(serverURL: string, intent: CompletionControlIntent): Promise<CompletionControlResult>
}

const bounded = (value: string, max: number) => !!value.trim() &&
  new TextEncoder().encode(value).length <= max &&
  !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\r\n\t]/g, ""))

export function plainReviewDraft(parts: readonly { type: string; content?: string }[], contextCount: number) {
  if (contextCount !== 0 || !parts.length || parts.some(part => part.type !== "text" || typeof part.content !== "string")) return
  const task = parts.map(part => part.content).join("")
  return bounded(task, 1200) && !task.trimStart().startsWith("/") ? task : undefined
}

export function reviewCriteria(value: string) {
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return lines.length >= 1 && lines.length <= 4 && lines.every(line => bounded(line, 256)) ? lines : undefined
}

/** UX guard only; the backend validates the exact durable selection again. */
export function supportedReviewWorkerModel(model: {
  id?: string; providerID?: string; accountID?: string;
  routeIntent?: { kind: string; accountID?: string; pin?: string }
} | undefined) {
  if (!model?.id || !model.providerID) return false
  const account = model.accountID
  const route = model.routeIntent
  const validAccount = (id: string | undefined) => !!id?.trim() && id.length <= 256 && !id.startsWith("cred_")
  if (account !== undefined && !validAccount(account)) return false
  if (!route) return true
  return route.kind === "account" && (route.pin === undefined || route.pin === "hard") &&
    validAccount(route.accountID) && (account === undefined || account === route.accountID)
}

/** Clear only the exact submitted draft after a confirmed durable receipt.
 * No automatic retry, ordinary send fallback, or wake (which might override
 * a newer Stop/Pause). Unknown outcomes must be reconciled with status. */
export async function queueReviewedDraft(input: {
  platform: CompletionControlPlatform
  url: string
  intent: Extract<CompletionControlIntent, { action: "queue" }>
  clearIfUnchanged: () => void
}) {
  const result = await input.platform.confirm(input.url, structuredClone(input.intent))
  if (result.state === "cancelled") return result
  if (!result.queuedRootMessageID || !/^msg_[a-zA-Z0-9_-]+$/.test(result.queuedRootMessageID) ||
    result.revision !== input.intent.expectedRevision + 1)
    throw new Error("Completion queue outcome could not be confirmed")
  input.clearIfUnchanged()
  return result
}
