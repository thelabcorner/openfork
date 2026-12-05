import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron"
import type { RendererTrust } from "./browser/renderer-trust"
import { makeNativeCompletionConfirmation, type LocalCompletionTarget } from "./completion-confirmation"

/** Local Desktop V1 only. Not a generic IPC dispatch or a secret-bearing
 * renderer API. Native modal text/labels are main-owned and Cancel is default.
 * OS-level code execution/UI automation by the same user is outside this
 * application-level trust boundary. */
export function registerCompletionConfirmationIpc(trust: RendererTrust, localTarget: () => LocalCompletionTarget | undefined) {
  let parent: BrowserWindow | undefined
  ipcMain.handle("supervision-completion-local-available", (event: IpcMainInvokeEvent, serverURL: unknown) =>
    trust.isTrusted(event) && typeof serverURL === "string" && localTarget()?.url === serverURL)
  const run = makeNativeCompletionConfirmation({
    localTarget,
    async confirm(intent, detail) {
      const win = parent
      if (!win || win.isDestroyed() || !win.isFocused()) return false
      const grant = intent.action === "grant" || intent.action === "queue"
      const message = intent.action === "queue" ? "Queue this exact task with completion review?"
        : grant ? "Authorize completion review for this exact task?"
        : intent.action === "revoke" ? "Withdraw completion-review consent?" : "End this task despite the auditor's objection?"
      const explanation = grant
        ? (intent.action === "queue" ? "Confirming admits the task and its review permission together. It becomes runnable; this dialog does not itself start execution. " : "") +
          "The reviewer receives visible task and answer evidence on the configured route. " +
          (intent.allowOneCorrection ? "Allow at most one additional worker turn, with its existing tool permissions." : "No automatic corrective worker turn is authorized.")
        : "This withdraws future review and correction authority. It does not remove a queued user task, undo an already executed turn, or certify task success."
      const action = intent.action === "queue" ? intent.allowOneCorrection ? "Queue + allow one correction" : "Queue with review"
        : grant ? intent.allowOneCorrection ? "Allow review + one correction" : "Allow review only"
        : intent.action === "end" ? "End despite objection" : "Withdraw consent"
      const result = await dialog.showMessageBox(win, {
        type: "warning", title: "OpenFork completion supervision", message,
        detail: explanation + "\n\n" + detail,
        buttons: ["Cancel", action], defaultId: 0, cancelId: 0, noLink: true,
      })
      return result.response === 1
    },
  })
  ipcMain.handle("supervision-confirm-completion", async (event: IpcMainInvokeEvent, serverURL: unknown, intent: unknown) => {
    if (!trust.isTrusted(event) || parent) throw new Error("Completion confirmation unavailable")
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed() || !win.isFocused()) throw new Error("A focused trusted OpenFork window is required")
    const frame = event.senderFrame
    const valid = () => !win.isDestroyed() && !event.sender.isDestroyed() &&
      event.sender.mainFrame === frame && trust.isTrusted(event)
    parent = win
    try {
      return await run(serverURL, intent, valid)
    } finally {
      parent = undefined
    }
  })
}
