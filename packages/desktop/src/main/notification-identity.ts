import { existsSync } from "node:fs"
import { join, normalize } from "node:path"
import { shell } from "electron"
import { isOpenForkSourceElectron, shouldRepairPackagedNotificationShortcut, shouldRetireCollidingElectronShortcut } from "./notification-identity-policy"

type Options = {
  packaged: boolean
  appId: string
  sourceAppId: string
  toastClsid: string
  shortcutName: string
  executable: string
  appPath: string
  appData: string
}

/**
 * Preserve installed OpenFork shortcuts and repair only the historically
 * misregistered bare Electron source shortcut. Never delete/recreate shortcuts.
 *
 * Installed builds own ai.openfork.desktop.dev; unpackaged Electron source runs
 * use an independent identity and a real app-argument shortcut, so a toast click
 * cannot launch electron.exe without an OpenFork entrypoint.
 */
export function reconcileWindowsNotificationIdentity(options: Options) {
  const startMenu = join(options.appData, "Microsoft", "Windows", "Start Menu", "Programs")
  try {
    if (options.packaged) {
      const own = join(startMenu, `${options.shortcutName}.lnk`)
      if (existsSync(own)) {
        const details = shell.readShortcutLink(own)
        if (shouldRepairPackagedNotificationShortcut({
          executable: options.executable,
          shortcutTarget: details.target,
          appId: options.appId,
          shortcutAppID: details.appUserModelId,
        }) && (details.appUserModelId !== options.appId ||
          details.toastActivatorClsid?.toLowerCase() !== options.toastClsid.toLowerCase())) {
          // Update identity metadata without replacing installer-managed target,
          // icon, arguments, or the user's shortcut with a new launcher.
          const updated = shell.writeShortcutLink(own, "update", {
            target: details.target,
            appUserModelId: options.appId,
            toastActivatorClsid: options.toastClsid,
          })
          if (!updated) return "packaged-shortcut-update-failed"
        }
      }
      const legacy = join(startMenu, "Electron.lnk")
      if (!existsSync(legacy)) return "none"
      const details = shell.readShortcutLink(legacy)
      if (!shouldRetireCollidingElectronShortcut({
        packaged: true,
        installedAppID: options.appId,
        shortcutAppID: details.appUserModelId,
        target: details.target,
      })) return "none"
      // An identity for the legacy bare source launcher, not the packaged app
      // and not the dedicated source-dev shortcut created below.
      const changed = shell.writeShortcutLink(legacy, "update", {
        target: details.target,
        appUserModelId: "ai.openfork.desktop.legacy-electron",
      })
      return changed ? "legacy-electron-identity-repaired" : "legacy-electron-update-failed"
    }

    const own = join(startMenu, "OpenFork Source Dev.lnk")
    const source = existsSync(own) ? shell.readShortcutLink(own) : undefined
    // Never overwrite a Start Menu shortcut whose executable is not the current
    // Electron source runtime; it may be user-managed or from another install.
    if (
      source &&
      normalize(source.target).toLowerCase() !== normalize(options.executable).toLowerCase() &&
      !(isOpenForkSourceElectron(source.target) && isOpenForkSourceElectron(options.executable))
    ) return "source-shortcut-owned-elsewhere"

    const changed = shell.writeShortcutLink(own, source ? "update" : "create", {
      target: options.executable,
      args: `"${options.appPath.replace(/"/g, '\\"')}"`,
      description: "OpenFork source development runtime",
      appUserModelId: options.sourceAppId,
      toastActivatorClsid: options.toastClsid,
    })
    return changed ? "source-shortcut-ready" : "source-shortcut-create-failed"
  } catch {
    // Notification identity is best effort; it must never block desktop start.
    return "shortcut-registration-unavailable"
  }
}
