import { describe, expect, test } from "bun:test"
import { isOpenForkSourceElectron, shouldRetireCollidingElectronShortcut, shouldRepairPackagedNotificationShortcut } from "./notification-identity-policy"

const source = String.raw`C:\Users\slooshied\WebstormProjects\opencode\node_modules\.bun\electron@42.3.3+3844822a191571ee\node_modules\electron\dist\electron.exe`
describe("Windows OpenFork toast shortcut identity migration policy", () => {
  test("recognizes only the source Electron launcher inside the OpenFork Bun tree", () => {
    expect(isOpenForkSourceElectron(source)).toBe(true)
    expect(isOpenForkSourceElectron("C:/Apps/Electron/electron.exe")).toBe(false)
    expect(isOpenForkSourceElectron("C:/Users/X/other/node_modules/.bun/electron@42/node_modules/electron/dist/electron.exe")).toBe(false)
  })
  test("never modifies another shortcut, app id, or nonpackaged environment", () => {
    const input = { packaged: true, installedAppID: "ai.openfork.desktop.dev", shortcutAppID: "ai.openfork.desktop.dev", target: source }
    expect(shouldRetireCollidingElectronShortcut(input)).toBe(true)
    expect(shouldRetireCollidingElectronShortcut({ ...input, packaged: false })).toBe(false)
    expect(shouldRetireCollidingElectronShortcut({ ...input, shortcutAppID: "app.other" })).toBe(false)
    expect(shouldRetireCollidingElectronShortcut({ ...input, target: "C:/Apps/Electron/electron.exe" })).toBe(false)
  })
  test("repairs only the exact packaged executable's shortcut and refuses foreign identities", () => {
    const input = {
      executable: String.raw`C:\Apps\OpenFork Dev\OpenFork Dev.exe`,
      shortcutTarget: "c:/apps/openfork dev/openfork dev.exe",
      appId: "ai.openfork.desktop.dev",
    }
    expect(shouldRepairPackagedNotificationShortcut(input)).toBe(true)
    expect(shouldRepairPackagedNotificationShortcut({ ...input, shortcutAppID: input.appId })).toBe(true)
    expect(shouldRepairPackagedNotificationShortcut({ ...input, shortcutAppID: "ai.other.desktop" })).toBe(false)
    expect(shouldRepairPackagedNotificationShortcut({ ...input, shortcutTarget: "C:/Apps/Electron/electron.exe" })).toBe(false)
    expect(shouldRepairPackagedNotificationShortcut({ ...input, shortcutTarget: undefined })).toBe(false)
  })
})
