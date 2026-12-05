import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AccountRegistry, AccountVault, parseCredentialFile } from "@/plugin/workbuddy-accounts"

test("object-valued desktop token fields fail closed and direct users to OAuth", () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-protected-desktop-"))
  try {
    const file = join(root, "protected-fixture.info")
    writeFileSync(file, JSON.stringify({
      account: { uid: "fixture-only-uid" },
      auth: {
        domain: "www.workbuddy.ai",
        accessToken: { kind: "protected", opaque: "NOT_A_TOKEN" },
        refreshToken: { kind: "protected", opaque: "NOT_A_REFRESH_TOKEN" },
      },
    }))
    expect(parseCredentialFile(file)).toBeUndefined()
    const registry = new AccountRegistry({
      authFiles: [file],
      vault: new AccountVault(join(root, "vault")),
      persistenceDir: join(root, "state"),
    })
    expect(() => registry.importCurrentDesktopAccount(file)).toThrow(/protected token format.*OAuth/)
    expect(registry.all()).toHaveLength(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
