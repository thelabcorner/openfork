import { getOwner, onCleanup, runWithOwner } from "solid-js"
import { render } from "solid-js/web"
import { useLanguage } from "@/context/language"
import { useGlobal } from "@/context/global"
import { ServerConnection, useServer } from "@/context/server"
import type { Session } from "@opencode-ai/sdk/v2"
import { showToast } from "@/utils/toast"
import { beginTitleRegeneration, endTitleRegeneration, isTitleRegenerationPending, type TabSessionApi } from "./titlebar-tab-actions"
import { titleModelRefFromSelection } from "./session-title-model-selection"
import { sessionTitleErrorMessage } from "./session-title-error"

/**
 * Shared one-shot title regeneration for commands, tab actions and menus.
 * The failure action opens the actual composer ModelSelectorPopoverV2 via the
 * session-scoped popover host, not the legacy standalone model-selection modal.
 *
 * Only an explicit selection retries the original session. The picker never
 * changes that session's prompt/composer model or the user's recent models.
 */
export function createSessionTitleRegeneration(input: {
  sessionID: () => string | undefined
  session: () => Session | undefined
  api: () => TabSessionApi | undefined
  server?: () => ServerConnection.Key | undefined
}) {
  const language = useLanguage()
  const global = useGlobal()
  const server = useServer()
  const owner = getOwner()
  let unmountPicker: (() => void) | undefined
  let pickerGeneration = 0
  let disposed = false

  const closePicker = () => {
    pickerGeneration++
    const unmount = unmountPicker
    unmountPicker = undefined
    unmount?.()
  }
  onCleanup(() => {
    disposed = true
    closePicker()
  })

  // A toast may be clicked after switching tabs or workspaces. Capture the
  // original API, server and Session together at request admission.
  type Target = {
    sessionID: string
    session: Session | undefined
    api: TabSessionApi
    server: ServerConnection.Key
  }
  const snapshot = (): Target | undefined => {
    const sessionID = input.sessionID()
    const api = input.api()
    if (!sessionID || !api) return
    return { sessionID, session: input.session(), api, server: input.server?.() ?? server.key }
  }

  const unavailable = () =>
    showToast({
      title: language.t("toast.title.failed"),
      description: language.t("toast.title.modelPickerUnavailable"),
      variant: "error",
    })

  const chooseModel = (target?: Target) => {
    const chosen = target ?? snapshot()
    const session = chosen?.session
    if (!chosen || !session || session.id !== chosen.sessionID || !owner) {
      unavailable()
      return
    }
    const connection = global.servers.list().find((item) => ServerConnection.key(item) === chosen.server)
    if (!connection) {
      unavailable()
      return
    }
    const scope = global.ensureServerSdk(connection).scope

    // The toast is normally in the lower-right corner. The exact composer
    // selector uses top-start placement, with viewport fitting and flipping.
    const anchor = {
      top: Math.max(48, window.innerHeight - 110),
      left: Math.max(12, window.innerWidth - 344),
    }
    closePicker()
    const generation = pickerGeneration
    void import("./session-menu/session-model-picker-runtime")
      .then(({ SessionModelPicker }) => {
        // Another toast click may have replaced this request while the heavy
        // composer selector was loading. Never open an orphaned picker.
        if (disposed || generation !== pickerGeneration) return
        const host = document.createElement("div")
        host.dataset.component = "session-title-model-picker-host"
        document.body.appendChild(host)
        try {
          // A detached host inherits the captured Solid owner (global,
          // language, server and model contexts), not the toast's DOM tree.
          const dispose = runWithOwner(owner, () =>
            render(
              () => (
                <SessionModelPicker
                  session={session}
                  server={chosen.server}
                  serverScope={scope}
                  anchor={anchor}
                  onActionSelect={(selection) => run(titleModelRefFromSelection(selection), chosen)}
                  onClose={closePicker}
                />
              ),
              host,
            ),
          )
          if (!dispose) throw new Error("Model selector could not mount")
          unmountPicker = () => {
            dispose()
            host.remove()
          }
        } catch (error) {
          host.remove()
          throw error
        }
      })
      .catch(() => unavailable())
  }

  const run = (model?: ReturnType<typeof titleModelRefFromSelection>, target?: Target) => {
    const pinned = target ?? snapshot()
    if (!pinned || isTitleRegenerationPending(pinned.sessionID)) return
    const { sessionID, api } = pinned
    beginTitleRegeneration(sessionID)
    void api.regenerateTitle({ sessionID, ...(model ? { model } : {}) })
      .then(() => showToast({ title: language.t("toast.title.regenerated"), variant: "success" }))
      .catch((error) =>
        showToast({
          title: language.t("toast.title.failed"),
          description: sessionTitleErrorMessage(error) ?? language.t("toast.title.pickAnotherModel"),
          variant: "error",
          actions: [{ label: language.t("toast.title.chooseModel"), onClick: () => chooseModel(pinned) }],
        }),
      )
      .finally(() => endTitleRegeneration(sessionID))
  }

  return { run, chooseModel }
}
