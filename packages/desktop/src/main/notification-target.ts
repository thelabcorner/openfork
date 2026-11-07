import { Notification } from "electron"
import { nativeNotificationTarget, windowsNotificationToastXml } from "./notification-target-policy"
import { createNativeNotificationDeduper } from "./notification-dedupe"

type Input = { title: string; body?: string; deepLink?: string; identity?: string }

export function createDesktopNotifications(onOpen: (deepLink: string) => void) {
  const active = new Set<Notification>()
  const deduper = createNativeNotificationDeduper()
  let last: { deepLink: string; time: number } | undefined
  const activate = (value: unknown) => {
    const deepLink = nativeNotificationTarget(value)
    if (!deepLink) return
    const now = Date.now()
    // Some Electron/Windows versions deliver both object click and the global
    // activation callback for the same toast. Never open two tabs for one click.
    if (last?.deepLink === deepLink && now - last.time < 800) return
    last = { deepLink, time: now }
    onOpen(deepLink)
  }
  if (process.platform === "win32") {
    // Handles Action Center clicks and cold-start activation, even after the
    // originating renderer has been destroyed or the app has restarted.
    try {
      Notification.handleActivation((details) => {
        if (details.type !== "click") return
        activate(details.arguments)
      })
    } catch {
      // Unsupported or unavailable toast activation must not prevent startup.
    }
  }

  return {
    show(input: Input) {
      if (!Notification.isSupported()) return false
      if (!input || typeof input.title !== "string" || input.title.length === 0 || input.title.length > 200) return false
      if (input.body !== undefined && (typeof input.body !== "string" || input.body.length > 600)) return false
      if (input.identity !== undefined && (typeof input.identity !== "string" || input.identity.length === 0 || input.identity.length > 512)) return false
      if (deduper.has(input.identity)) return true
      const deepLink = nativeNotificationTarget(input.deepLink)
      if (input.deepLink !== undefined && !deepLink) return false
      const notification = new Notification({
        title: input.title,
        body: input.body ?? "",
        ...(process.platform === "win32" && deepLink
          ? { toastXml: windowsNotificationToastXml({ title: input.title, body: input.body ?? "", deepLink }) }
          : {}),
      })
      // Windows can retain an Action Center toast long after it stops being
      // visible. handleActivation owns late clicks, so retain at most 64 objects.
      if (active.size >= 64) active.delete(active.values().next().value!)
      active.add(notification)
      notification.on("click", () => activate(deepLink))
      notification.on("close", () => active.delete(notification))
      notification.on("failed", () => active.delete(notification))
      try {
        notification.show()
        deduper.mark(input.identity)
        return true
      } catch {
        active.delete(notification)
        return false
      }
    },
  }
}
