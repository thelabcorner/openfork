import { describe, expect, test } from "bun:test"
import { BROWSER_PROTOCOL_VERSION, isBrokerRequest } from "./protocol"

const base = {
  requestId: "request-1",
  windowId: "window-1",
  timeoutMs: 15_000,
  operation: { name: "snapshot", input: { maxDepth: 4 } },
}

describe("Chrome native messaging browser principal envelope", () => {
  test("matches canonical browser protocol v3", () => {
    expect(BROWSER_PROTOCOL_VERSION).toBe(3)
  })

  test("accepts native Session and external OXP/OXFP principals without fabricating a Session", () => {
    expect(isBrokerRequest({ ...base, sessionId: "session-1" })).toBe(true)
    expect(
      isBrokerRequest({ ...base, sessionId: "session-1", principal: { kind: "session", sessionId: "session-1" } }),
    ).toBe(true)
    expect(
      isBrokerRequest({ ...base, principal: { kind: "external", principalId: "oxp:connector:conversation" } }),
    ).toBe(true)
    expect(
      isBrokerRequest({ ...base, principal: { kind: "external", principalId: "ofxp:peer" }, directory: "/repo" }),
    ).toBe(true)
  })

  test("rejects missing, conflicting and malformed principal authority before CDP", () => {
    for (const invalid of [
      { ...base },
      { ...base, sessionId: "native", principal: { kind: "external", principalId: "oxp:one" } },
      { ...base, sessionId: "native", principal: { kind: "session", sessionId: "other" } },
      { ...base, principal: { kind: "external", principalId: "" } },
      { ...base, principal: { kind: "session", sessionId: "" } },
      { ...base, principal: { kind: "other", sessionId: "native" } },
      { ...base, principal: { kind: "external", principalId: 42 } },
      { ...base, messageId: 42, principal: { kind: "external", principalId: "oxp:one" } },
    ])
      expect(isBrokerRequest(invalid)).toBe(false)
  })
  test("internal human assignment has an exact tab-bound broker-only envelope, not a synthetic Session", () => {
    const assignment = {
      ...base, control: { kind: "user-assignment" },
      tabId: "12",
      operation: { name: "set_tab_owner", input: {
        tabId: "12", owner: { kind: "external", principalId: "oxp:controller" },
      } },
    }
    expect(isBrokerRequest(assignment)).toBe(true)
    for (const unsafe of [
      { ...assignment, tabId: "13" },
      { ...assignment, tabId: undefined },
      { ...assignment, principal: { kind: "session", sessionId: "sess-1" } },
      { ...assignment, sessionId: "sess-1" },
      { ...assignment, control: { kind: "unknown" } },
      { ...assignment, operation: { name: "click", input: { tabId: "12" } } },
    ]) expect(isBrokerRequest(unsafe)).toBe(false)
  })
})
