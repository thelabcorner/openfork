import type { CompletionParentRequest } from "./completion-control-contract"
import type { RuntimeBackendModule } from "./oxp/runtime-refresh"
import type { SidecarMessage } from "./sidecar-protocol"

type Owner = Pick<RuntimeBackendModule, "CompletionOperatorHost">
type Response = Extract<SidecarMessage, { type: "completion-control-response" }>

/** Real private sidecar command handler. A changing runtime never receives a
 * successful receipt from its predecessor. Uncertain commits are not retried. */
export async function dispatchCompletionControl(
  deps: {
    current: () => Owner | undefined
    stopping: () => boolean
    postMessage: (message: Response) => void
  },
  id: number,
  request: CompletionParentRequest,
) {
  try {
    const owner = deps.current()
    const host = owner?.CompletionOperatorHost
    if (deps.stopping() || !host) throw new Error("completion_control_unavailable")
    const result = request.action === "prepare" ? await host.prepare(request.intent)
      : request.action === "commit" ? await host.commit(request.ticket)
      : (host.cancel(request.ticket), null)
    if (deps.stopping() || deps.current() !== owner) throw new Error("completion_control_runtime_changed")
    deps.postMessage({ type: "completion-control-response", id, ok: true, result })
  } catch {
    // Never reflect task text, a ticket, or credentials in error messages.
    deps.postMessage({ type: "completion-control-response", id, ok: false })
  }
}
