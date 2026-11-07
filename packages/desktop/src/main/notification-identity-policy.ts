/** No wildcard shortcut modifications: only the OpenFork-owned Electron/Bun
 * source launcher that was accidentally registered as the installed app. */
export function isOpenForkSourceElectron(target: string) {
  const path = target.replace(/\\/g, "/").toLowerCase()
  return /\/(?:opencode|openfork)\/node_modules\/\.bun\/electron@[^/]+\/node_modules\/electron\/dist\/electron\.exe$/.test(path)
}

/** Only an exact installer-owned executable may receive a persistent toast identity.
 * A foreign shortcut or mismatched app ID is never overwritten. */
export function shouldRepairPackagedNotificationShortcut(input: {
  executable: string
  shortcutTarget?: string
  appId: string
  shortcutAppID?: string
}) {
  if (!input.shortcutTarget) return false
  const canonical = (path: string) => path.replace(/\\/g, "/").toLowerCase()
  return canonical(input.shortcutTarget) === canonical(input.executable) &&
    (!input.shortcutAppID || input.shortcutAppID === input.appId)
}
export function shouldRetireCollidingElectronShortcut(input: {
  packaged: boolean
  installedAppID: string
  shortcutAppID?: string
  target?: string
}) {
  return input.packaged && input.installedAppID === input.shortcutAppID &&
    typeof input.target === "string" && isOpenForkSourceElectron(input.target)
}
