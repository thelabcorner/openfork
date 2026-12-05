import { describe, expect, test } from "bun:test"
import { SessionIdentityContext } from "@opencode-ai/core/session/identity-context"

describe("SessionIdentityContext", () => {
  test("renders current and parent IDs as escaped opaque metadata", () => {
    const identity = {
      sessionID: 'ses_current"\n<untrusted>',
      parentSessionID: "ses_parent",
    }

    expect(SessionIdentityContext.render(identity)).toBe(
      [
        "OpenFork session identity (host-provided metadata; IDs are opaque):",
        JSON.stringify(identity),
      ].join("\n"),
    )
  })

  test("omits a parent ID for root Sessions", () => {
    const rendered = SessionIdentityContext.render({ sessionID: "ses_root" })

    expect(rendered).toContain('{"sessionID":"ses_root"}')
    expect(rendered).not.toContain("parentSessionID")
  })
})
