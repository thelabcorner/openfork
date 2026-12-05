import { describe, expect, test } from "bun:test"
import { resolveSessionContextAccountLabel } from "./session-context-account"

describe("session context account labels", () => {
  test("resolves a routed account through its existing credential identity", () => {
    expect(
      resolveSessionContextAccountLabel(
        "zen-account-2",
        [{ id: "vault-2", label: "key2", active: false, timeCreated: 1 }],
        {
          aggregate: [],
          byCredential: [{ credentialID: "vault-2", accountID: "zen-account-2", windows: [] }],
        },
      ),
    ).toBe("key2")
  })

  test("uses a routed/default label only when its account ID matches", () => {
    const usage = {
      aggregate: [],
      byCredential: [],
      defaultAccountID: "zen-default",
      defaultAccountLabel: "default-key",
      routedAccountID: "zen-routed",
      routedAccountLabel: "routed-key",
    }
    expect(resolveSessionContextAccountLabel("zen-routed", [], usage)).toBe("routed-key")
    expect(resolveSessionContextAccountLabel("zen-default", [], usage)).toBe("default-key")
    expect(resolveSessionContextAccountLabel("zen-other", [], usage)).toBeUndefined()
  })

  test("does not fall back to a different active credential or empty label", () => {
    expect(
      resolveSessionContextAccountLabel(
        "account-used",
        [{ id: "active-account", label: "active", active: true, timeCreated: 1 }],
        { aggregate: [], byCredential: [] },
      ),
    ).toBeUndefined()
    expect(
      resolveSessionContextAccountLabel("account-empty", [
        { id: "account-empty", label: "  ", active: false, timeCreated: 1 },
      ]),
    ).toBeUndefined()
  })
})
