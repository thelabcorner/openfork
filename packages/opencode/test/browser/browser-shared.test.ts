import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { Session } from "@opencode-ai/schema/session"
import { BrowserError } from "@opencode-ai/core/browser/host-broker"
import {
  DEFAULT_TIMEOUT_MS,
  ERROR_MESSAGE,
  FAMILY,
  OperationInput,
  OperationOutput,
  formatOwner,
  permissionPattern,
  toBrowserError,
} from "../../src/browser/shared"

const decode = <A>(schema: Schema.Schema<A>, input: unknown): A => {
  const option = Schema.decodeUnknownOption(schema as unknown as Schema.Decoder<unknown>)(input)
  if (Option.isNone(option)) throw new Error(`decode failed for ${String(input)}`)
  return option.value as A
}

import { Option } from "effect"

describe("BrowserShared permission families", () => {
  it("maps every operation to the design §5 + premium families", () => {
    expect(FAMILY.status).toBe("browser.read")
    expect(FAMILY.snapshot).toBe("browser.read")
    expect(FAMILY.query).toBe("browser.read")
    expect(FAMILY.profiler_start).toBe("browser.read")
    expect(FAMILY.profiler_stop).toBe("browser.read")
    expect(FAMILY.open).toBe("browser.navigate")
    expect(FAMILY.navigate).toBe("browser.navigate")
    expect(FAMILY.claim).toBe("browser.navigate")
    expect(FAMILY.close).toBe("browser.navigate")
    expect(FAMILY.click).toBe("browser.interact")
    expect(FAMILY.type).toBe("browser.interact")
    expect(FAMILY.press).toBe("browser.interact")
    expect(FAMILY.scroll).toBe("browser.interact")
    expect(FAMILY.wait_for).toBe("browser.interact")
    expect(FAMILY.highlight).toBe("browser.interact")
    expect(FAMILY.evaluate).toBe("browser.evaluate")
    expect(FAMILY.recording_start).toBe("browser.record")
    expect(FAMILY.recording_stop).toBe("browser.record")
  })
})

describe("BrowserShared permissionPattern", () => {
  it("uses the target origin for navigate/open", () => {
    expect(permissionPattern("navigate", "https://example.com/path")).toBe("https://example.com")
    expect(permissionPattern("open", "https://example.com")).toBe("https://example.com")
  })

  it("falls back to '*' for non-navigate ops and unparseable URLs", () => {
    expect(permissionPattern("click")).toBe("*")
    expect(permissionPattern("snapshot")).toBe("*")
    expect(permissionPattern("navigate", "not a url")).toBe("*")
  })
})

describe("BrowserShared ERROR_MESSAGE", () => {
  it("covers the base taxonomy and premium tags", () => {
    expect(ERROR_MESSAGE.BrowserHostUnavailable).toBeTruthy()
    expect(ERROR_MESSAGE.BrowserHostUnavailable).toContain("browser_open cannot repair a missing host registration")
    expect(ERROR_MESSAGE.BrowserStaleRefError).toBeTruthy()
    expect(ERROR_MESSAGE.BrowserNotAReactAppError).toBeTruthy()
    expect(ERROR_MESSAGE.BrowserControlInterrupted).toContain("interrupted")
  })
})

describe("BrowserShared toBrowserError", () => {
  it("maps a payload tag onto the typed class (payload message wins)", () => {
    const error = toBrowserError({ tag: "BrowserHostUnavailable", message: "x", retryable: true })
    expect(error._tag).toBe("BrowserHostUnavailable")
    expect(error.retryable).toBe(true)
    expect(error.message).toBe("x")
  })

  it("builds an error without an override using the default prose", () => {
    const error = BrowserError.make("BrowserStaleRefError")
    expect(error._tag).toBe("BrowserStaleRefError")
    expect(error.message).toContain("Re-snapshot")
  })
})

describe("BrowserShared per-operation input schemas (premium targeting)", () => {
  it("click accepts a versioned ref", () => {
    const decoded = decode(OperationInput.click, { target: { ref: "e7", snapshotVersion: 4 }, button: "left" })
    expect(decoded.target).toEqual({ ref: "e7", snapshotVersion: 4 })
  })

  it("type accepts a ref target and defaults", () => {
    const decoded = decode(OperationInput.type, { text: "hello", target: { ref: "e2", snapshotVersion: 1 } })
    expect(decoded.text).toBe("hello")
    expect(decoded.clear).toBeUndefined()
  })

  it("query requires a locator target", () => {
    const decoded = decode(OperationInput.query, { target: { type: "css", value: "button" } })
    expect(decoded.target.value).toBe("button")
  })

  it("wait_for accepts a selector condition", () => {
    const decoded = decode(OperationInput.wait_for, {
      condition: { type: "selector", selector: { type: "css", value: "#go" } },
    })
    expect(decoded.condition?.type).toBe("selector")
  })

  it("scroll output preserves measured scroller offsets", () => {
    const decoded = decode(OperationOutput.scroll, {
      scrolled: {
        viewport: { width: 1280, height: 800, dpr: 1, scrollX: 0, scrollY: 0 },
        scrollX: 0,
        scrollY: 8899,
      },
    })
    expect(decoded.scrolled.scrollX).toBe(0)
    expect(decoded.scrolled.scrollY).toBe(8899)
  })

  it("rejects click without any target", () => {
    expect(() => decode(OperationInput.click, {})).toThrow()
  })
})

describe("BrowserShared ownership + claim surface", () => {
  it("maps claim in OperationInput/Output with a default timeout", () => {
    expect(OperationInput.claim).toBeDefined()
    expect(OperationOutput.claim).toBeDefined()
    expect(DEFAULT_TIMEOUT_MS.claim).toBe(10_000)
  })

  it("browser_open accepts tabId + claim (claim-and-navigate, D6)", () => {
    const decoded = decode(OperationInput.open, { url: "https://example.com", tabId: "tab_1", claim: true })
    expect(decoded.tabId).toBe("tab_1")
    expect(decoded.claim).toBe(true)
  })

  it("SetTabOwnerInput/Output are NOT agent-facing (no tool mapping)", () => {
    expect("set_tab_owner" in OperationInput).toBe(false)
    expect("set_tab_owner" in OperationOutput).toBe(false)
  })

  it("formatOwner renders user vs agent(sessionId)", () => {
    expect(formatOwner({ kind: "user" })).toBe("user")
    expect(formatOwner({ kind: "agent", sessionId: Session.ID.make("ses_1") })).toBe("agent(ses_1)")
  })

  it("ownership prose: TabNotFound/PermissionDenied/HostUnavailable", () => {
    expect(ERROR_MESSAGE.BrowserTabNotFound).toContain("browser_open")
    expect(ERROR_MESSAGE.BrowserTabNotFound).toContain("for this session")
    expect(ERROR_MESSAGE.BrowserPermissionDenied).toContain("browser_claim")
    expect(ERROR_MESSAGE.BrowserHostUnavailable).not.toContain("for this session")
  })
})
