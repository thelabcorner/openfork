/** No wildcard shortcut modifications: only the OpenFork-owned Electron/Bun
 * source launcher that was accidentally registered as the installed app. */
export function isOpenForkSourceElectron(target: string) {
  const path = target.replace(/\\/g, "/").toLowerCase()
  return /\/(?:opencode|openfork)\/node_modules\/\.bun\/electron@[^/]+\/node_modules\/electron\/dist\/electron\.exe$/.test(path)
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
