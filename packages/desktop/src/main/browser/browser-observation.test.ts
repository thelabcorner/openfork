import { describe, expect, test } from "bun:test"
import { BrowserObservationCapture, redactedUrl } from "./browser-observation"

describe("privacy-first browser console/network capture", () => {
  test("URL redaction strips credentials, paths, search secrets and fragments", () => {
    const redacted = redactedUrl("https://alice:pw@example.com/accounts/alice@example.com?token=SECRET_CANARY#access_token=SECRET_CANARY")
    expect(redacted).toBe("https://example.com/[path-redacted]")
    expect(JSON.stringify(redacted)).not.toContain("SECRET_CANARY")
    expect(redactedUrl("data:text/plain,secret")).toBe("[redacted-url]")
  })

  test("sanitizes before retaining any CDP event, including header values and console text", () => {
    let now = 1_700_000_000_000
    const recorder = new BrowserObservationCapture(() => now)
    recorder.start("tab-a", "cap-a", { kind: "both", maxEvents: 5, durationMs: 2000 })
    recorder.accept("tab-a", "Network.requestWillBeSent", {
      requestId: "42", type: "XHR",
      request: {
        method: "POST",
        url: "https://admin:pass@example.com/api/users/jane?api_key=SECRET_CANARY",
        headers: { Authorization: "Bearer SECRET_CANARY", Cookie: "secret=SECRET_CANARY", "Content-Type": "application/json" },
        postData: "SECRET_CANARY",
      },
    })
    now += 20
    recorder.accept("tab-a", "Runtime.exceptionThrown", {
      exceptionDetails: { text: "password=SECRET_CANARY", exception: { description: "SECRET_CANARY" } },
    })
    now += 20
    recorder.accept("tab-a", "Network.responseReceived", {
      requestId: "42",
      response: { status: 401, url: "https://example.com/api/users/jane?token=SECRET_CANARY",
        headers: { "Set-Cookie": "SECRET_CANARY", "Content-Type": "application/json" }, body: "SECRET_CANARY" },
    })
    const status = recorder.stop("tab-a", "cap-a")
    expect(status?.count).toBe(3)
    expect(JSON.stringify(status)).not.toContain("SECRET_CANARY")
    expect(JSON.stringify(status)).not.toContain("jane")
    expect(JSON.stringify(status)).not.toContain("Bearer")
    expect(status?.events[0]).toMatchObject({ kind: "request", method: "POST", headerNames: ["content-type"] })
    expect(status?.events[0]?.requestID).toBe("r1")
    expect(status?.events[2]?.requestID).toBe("r1")
    expect(JSON.stringify(status)).not.toContain('"requestID":"42"')
    const exported = recorder.exportHar("tab-a", "cap-a")
    expect(exported).not.toBeNull()
    expect(JSON.stringify(exported)).not.toContain("SECRET_CANARY")
    expect((exported?.har as { log: { entries: unknown[] } }).log.entries).toHaveLength(1)
    expect(exported!.bytes).toBeLessThan(48_000)
  })

  test("bounds event memory and duration and rejects invalid/unbounded capture requests", () => {
    let now = 1000
    const recorder = new BrowserObservationCapture(() => now)
    expect(() => recorder.start("tab", "bad", { kind: "network", maxEvents: 10000 })).toThrow("maxEvents")
    expect(() => recorder.start("tab", "bad", { kind: "console", durationMs: 200_000 })).toThrow("durationMs")
    recorder.start("tab", "cap", { kind: "network", maxEvents: 2, durationMs: 100 })
    expect(() => recorder.start("tab", "conflict", { kind: "network" })).toThrow("already active")
    for (let i = 0; i < 10; i++) {
      recorder.accept("tab", "Network.requestWillBeSent", {
        requestId: String(i), request: { method: "GET", url: "https://example.com/a?token=bad" },
      })
    }
    expect(recorder.status("tab", "cap")).toMatchObject({ count: 2, dropped: 8, truncated: true, active: true })
    now += 101
    expect(recorder.status("tab", "cap")).toMatchObject({ active: false, stoppedReason: "deadline" })
    now += 5 * 60_000
    expect(recorder.status("tab", "cap")).toBeNull()
  })

  test("cannot read, stop or export another tab's capture", () => {
    const recorder = new BrowserObservationCapture(() => 2000)
    recorder.start("owned", "opaque123", { kind: "network" })
    recorder.accept("owned", "Network.requestWillBeSent", {
      requestId: "1", request: { url: "https://example.com/path?secret=no", method: "GET" },
    })
    expect(recorder.status("foreign", "opaque123")).toBeNull()
    expect(recorder.stop("foreign", "opaque123")).toBeNull()
    expect(recorder.exportHar("foreign", "opaque123")).toBeNull()
    expect(recorder.cancel("foreign", "opaque123")).toBe(false)
    expect(recorder.cancel("owned", "opaque123")).toBe(true)
    expect(recorder.status("owned", "opaque123")).toBeNull()
  })

  test("only selected CDP domains and diagnostic fields can be retained", () => {
    const recorder = new BrowserObservationCapture(() => 3000)
    recorder.start("tab", "events", { kind: "console", maxEvents: 3 })
    recorder.accept("tab", "Runtime.consoleAPICalled", { type: "log", args: [{ value: "SECRET_CANARY" }] })
    recorder.accept("tab", "Runtime.consoleAPICalled", { type: "error", args: [{ value: "SECRET_CANARY" }] })
    recorder.accept("tab", "Network.requestWillBeSent", { request: { url: "https://secret.example/SECRET_CANARY" } })
    const capture = recorder.stop("tab", "events")
    expect(capture?.events).toMatchObject([{ kind: "console", severity: "error" }])
    expect(JSON.stringify(capture)).not.toContain("SECRET_CANARY")
    expect(recorder.exportHar("tab", "events")).toBeNull()
  })

  test("malformed CDP metadata cannot smuggle secrets through request IDs, resource types or method names", () => {
    const recorder = new BrowserObservationCapture(() => 5000)
    recorder.start("tab", "canary", { kind: "both" }, "agent:owner-A")
    recorder.accept("tab", "Network.requestWillBeSent", {
      requestId: "SECRET_CANARY request-id", type: "SECRET_CANARY",
      request: { method: "SECRET_CANARY", url: "https://example.com/private",
        headers: { "Secret-Canary": "SECRET_CANARY", "Content-Type": "text/plain" } },
    })
    recorder.accept("tab", "Runtime.exceptionThrown", {
      exceptionDetails: { text: "SECRET_CANARY", exception: { className: "TypeError", description: "SECRET_CANARY" } },
    })
    const status = recorder.stop("tab", "canary", "user", "agent:owner-A")
    expect(status?.events).toMatchObject([
      { kind: "request", requestID: "r1", method: "OTHER", resourceType: "Other" },
      { kind: "console", errorName: "TypeError" },
    ])
    expect(JSON.stringify(status)).not.toContain("SECRET_CANARY")
    expect(recorder.status("tab", "canary", "agent:other")).toBeNull()
    expect(recorder.exportHar("tab", "canary", "agent:other")).toBeNull()
  })
  test("a syntactically valid secret requestId is never exposed as a public correlation label", () => {
    const recorder = new BrowserObservationCapture(() => 6000)
    recorder.start("tab", "opaque-key", { kind: "network" })
    recorder.accept("tab", "Network.requestWillBeSent", {
      requestId: "BearerSecretCanary1234567890", type: "Fetch",
      request: { method: "GET", url: "https://example.com/path" },
    })
    recorder.accept("tab", "Network.responseReceived", {
      requestId: "BearerSecretCanary1234567890", type: "Fetch",
      response: { status: 200, url: "https://example.com/path" },
    })
    const result = recorder.stop("tab", "opaque-key")
    expect(result?.events.map((event) => event.requestID)).toEqual(["r1", "r1"])
    expect(JSON.stringify(result)).not.toContain("BearerSecretCanary")
    expect(JSON.stringify(recorder.exportHar("tab", "opaque-key"))).not.toContain("BearerSecretCanary")
  })
  test("tab revocation purges active and historical capture IDs before re-assignment", () => {
    const recorder = new BrowserObservationCapture(() => 7000)
    recorder.start("tab", "historic", { kind: "network" }, "agent:a")
    recorder.stop("tab", "historic", "user", "agent:a")
    recorder.start("tab", "active", { kind: "network" }, "agent:a")
    recorder.clearTab("tab")
    expect(recorder.status("tab", "historic", "agent:a")).toBeNull()
    expect(recorder.exportHar("tab", "historic", "agent:a")).toBeNull()
    expect(recorder.status("tab", "active", "agent:a")).toBeNull()
    expect(recorder.status("tab", "active", "agent:b")).toBeNull()
    expect(recorder.start("tab", "new", { kind: "network" }, "agent:b")).toMatchObject({ count: 0 })
  })
})
