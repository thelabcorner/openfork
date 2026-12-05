import {
  isCompletionReceipt, isCompletionTicket, type CompletionControlClient,
  type CompletionParentRequest, type CompletionParentResult,
} from "./completion-control-contract"
import { isSidecarMessage, type SidecarCommand } from "./sidecar-protocol"

/** This correlation lane owns only private child-process completion controls,
 * not OXP grants, public HTTP, or renderer-selected transport destinations. */
export function createCompletionControlClient(transport: {
  send: (command: SidecarCommand) => void
  listen: (listener: (message: unknown) => void) => () => void
  exit: Promise<unknown>
}, timeoutMs = 15_000): CompletionControlClient {
  let closed = false
  let sequence = 0
  let pending: {
    id: number; timer: ReturnType<typeof setTimeout>
    resolve: (result: CompletionParentResult) => void; reject: (error: Error) => void
  } | undefined
  const unsubscribe = transport.listen(value => {
    if (!isSidecarMessage(value) || value.type !== "completion-control-response" ||
      pending?.id !== value.id) return
    const waiter = pending
    pending = undefined
    clearTimeout(waiter.timer)
    if (value.ok) waiter.resolve(value.result)
    else waiter.reject(new Error("Completion control refused or its outcome could not be confirmed. Refresh status."))
  })
  void transport.exit.then(() => {
    closed = true
    unsubscribe()
    if (pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error("Local runtime exited; completion control outcome unknown. Refresh status."))
      pending = undefined
    }
  })
  const request = (input: CompletionParentRequest) => {
    if (closed || pending) return Promise.reject(new Error("Local completion control unavailable or busy"))
    const id = ++sequence
    return new Promise<CompletionParentResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending?.id !== id) return
        pending = undefined
        reject(new Error("Completion control response unavailable. Refresh status; do not replay the confirmation."))
      }, timeoutMs)
      timer.unref?.()
      pending = { id, timer, resolve, reject }
      try {
        transport.send({ type: "completion-control", id, request: input })
      } catch {
        clearTimeout(timer)
        pending = undefined
        reject(new Error("Completion control could not be sent or confirmed. Refresh status."))
      }
    })
  }
  return {
    async prepare(intent) {
      const result = await request({ action: "prepare", intent })
      if (!isCompletionTicket(result) || result.action !== intent.action)
        throw new Error("Invalid completion confirmation preview")
      return result
    },
    async commit(ticket) {
      const result = await request({ action: "commit", ticket })
      if (!isCompletionReceipt(result)) throw new Error("Completion control receipt unavailable. Refresh status.")
      return result
    },
    async cancel(ticket) {
      if (await request({ action: "cancel", ticket }) !== null) throw new Error("Completion confirmation cancellation unavailable")
    },
  }
}
