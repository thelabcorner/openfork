import { isCompletionTicket, parseCompletionIntent, type CompletionControlClient, type CompletionIntent } from "./completion-control-contract"

export type CompletionConfirmationResult =
  | { state: "cancelled" }
  | { state: "applied"; revision: number; queuedRootMessageID?: string }
export type LocalCompletionTarget = { url: string; client: CompletionControlClient }

/** Main-owned confirmation orchestration. Only request intent is renderer
 * input; neither the private ticket nor the confirmation result is an input.
 * A positive native dialog response can commit only the exact captured
 * target/intent, once, before expiration. */
export function makeNativeCompletionConfirmation(deps: {
  localTarget: () => LocalCompletionTarget | undefined
  confirm: (intent: CompletionIntent, detail: string) => Promise<boolean>
  now?: () => number
}) {
  let busy = false
  const now = deps.now ?? Date.now
  return async (serverURL: unknown, raw: unknown, stillTrusted: () => boolean): Promise<CompletionConfirmationResult> => {
    if (busy || !stillTrusted()) throw new Error("Completion confirmation unavailable")
    const target = deps.localTarget()
    if (!target || typeof serverURL !== "string" || serverURL !== target.url)
      throw new Error("Completion confirmation requires the current local desktop runtime")
    const intent = parseCompletionIntent(raw)
    if (!intent) throw new Error("Invalid completion confirmation intent")
    const current = () => {
      const value = deps.localTarget()
      return stillTrusted() && value?.client === target.client && value.url === target.url
    }
    busy = true
    let ticket: string | undefined
    let attemptedCommit = false
    try {
      const preview = await target.client.prepare(intent)
      if (!isCompletionTicket(preview) || preview.action !== intent.action ||
        preview.expiresAt <= now() || preview.expiresAt > now() + 60_000)
        throw new Error("Completion confirmation expired or invalid")
      ticket = preview.ticket
      if (!current()) return { state: "cancelled" }
      const confirmed = await deps.confirm(intent, preview.detail)
      if (confirmed !== true || !current() || now() >= preview.expiresAt)
        return { state: "cancelled" }
      attemptedCommit = true
      const receipt = await target.client.commit(ticket)
      if (receipt.workerSessionID !== intent.workerSessionID || receipt.revision !== intent.expectedRevision + 1 ||
        (intent.action === "queue") !== (typeof receipt.queuedRootMessageID === "string"))
        throw new Error("Completion control receipt does not match intent; refresh status")
      return { state: "applied", revision: receipt.revision,
        ...(receipt.queuedRootMessageID ? { queuedRootMessageID: receipt.queuedRootMessageID } : {}) }
    } finally {
      // No automatic retry after a possible commit. Cancel is a best-effort
      // destruction of an unused private ticket, never an undo of committed DB work.
      if (ticket && !attemptedCommit) await target.client.cancel(ticket).catch(() => undefined)
      busy = false
    }
  }
}
