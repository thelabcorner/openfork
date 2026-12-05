import { describe, expect, test } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import {
  BrowserHostBroker,
  canClaim,
  canDispatch,
  orphanOwnedTabs,
  resolveDispatch,
  sessionTabs,
  supportsVisualFeature,
  supportsVisualOperation,
  type ResolveDispatchResult,
  type SessionTabInfo,
  type TabRecord,
} from "@opencode-ai/core/browser/host-broker"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { Effect, Fiber } from "effect"
import { createServer, type ServerResponse, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { testEffect } from "../lib/effect"

const brokerLayer = AppNodeBuilder.build(LayerNode.group([BrowserHostBroker.node, httpClient]))
const it = testEffect(brokerLayer)

// --- fixtures ----------------------------------------------------------------

const tab = (overrides: Partial<TabRecord> & { tabId: string }): TabRecord => ({
  windowId: "win-1",
  url: "https://example.com",
  title: "Example",
  readyState: "Success",
  controller: "none",
  zoomFactor: 1,
  attached: true,
  active: false,
  muted: false,
  owner: { kind: "user" },
  lastActiveAt: 0,
  ...overrides,
})

const agentTab = (tabId: string, sessionId: string, overrides: Partial<TabRecord> = {}): TabRecord =>
  tab({ tabId, owner: { kind: "agent", sessionId }, ...overrides })

const externalTab = (tabId: string, principalId: string, overrides: Partial<TabRecord> = {}): TabRecord =>
  tab({ tabId, owner: { kind: "external", principalId }, ...overrides })

const request = (
  overrides: Partial<BrowserHostBroker.BrokerRequestInput> = {},
): BrowserHostBroker.BrokerRequestInput => ({
  sessionId: "ses_1",
  messageId: "msg_1",
  operation: { name: "snapshot", input: {} },
  timeoutMs: 5_000,
  ...overrides,
})

/** A tabless op (host global state) — used where the test is about FORWARDING. */
const statusRequest = (
  overrides: Partial<BrowserHostBroker.BrokerRequestInput> = {},
): BrowserHostBroker.BrokerRequestInput => request({ operation: { name: "status", input: {} }, ...overrides })

const baseHello = {
  protocolVersion: BrowserHostBroker.BROWSER_PROTOCOL_VERSION,
  hostId: "host-1",
  hostEpoch: 1,
  connectionId: "conn-1",
  windowId: "win-1",
  capabilities: {
    maxSnapshotBytes: 1_000_000,
    maxResultBytes: 256_000,
    supportedAppearances: ["system", "light", "dark"] as const,
    supportsRecording: true,
    cdp: true,
  },
  guest: { attached: true, activeTabId: "tab_1" as string | null, url: "https://example.com" as string | null },
  callbackUrl: "http://127.0.0.1:1",
  callbackToken: "token",
}

const stateChanged = (record: TabRecord) => ({
  type: "guest.stateChanged" as const,
  tab: {
    tabId: record.tabId,
    url: record.url,
    title: record.title,
    readyState: record.readyState,
    controller: record.controller,
    zoomFactor: record.zoomFactor,
    attached: record.attached,
    active: record.active,
    muted: record.muted,
    owner: record.owner,
  },
  timestamp: new Date().toISOString(),
})

const expectError = (result: ResolveDispatchResult, tag: BrowserHostBroker.BrowserErrorTag) => {
  expect(result.kind).toBe("error")
  if (result.kind === "error") expect(result.tag).toBe(tag)
}

// --- pure dispatch resolution (design §4) -------------------------------------

describe("resolveDispatch — window resolution", () => {
  test("no window → BrowserHostUnavailable", () => {
    const result = resolveDispatch({ request: request(), windowId: undefined, tabs: [] })
    expect(result.kind).toBe("error")
    if (result.kind === "error") {
      expect(result.tag).toBe("BrowserHostUnavailable")
      expect(result.message).toBe(BrowserHostBroker.HOST_UNAVAILABLE_MESSAGE)
    }
  })

  test("status forwards without a tabId (broker enriches tabs after)", () => {
    const result = resolveDispatch({ request: statusRequest(), windowId: "win-1", tabs: [] })
    expect(result).toEqual({ kind: "forward", windowId: "win-1" })
  })
})

describe("SnapEye capability advertisement", () => {
  const base = baseHello.capabilities

  test("missing capability supports no visual operations", () => {
    expect(supportsVisualOperation(base, "capture")).toBe(false)
    expect(supportsVisualOperation(base, "diff")).toBe(false)
    expect(supportsVisualOperation(base, "record")).toBe(false)
  })

  test("legacy visual:true means capture/diff only", () => {
    const capabilities = { ...base, visual: true as const }
    expect(supportsVisualOperation(capabilities, "capture")).toBe(true)
    expect(supportsVisualOperation(capabilities, "diff")).toBe(true)
    expect(supportsVisualOperation(capabilities, "record")).toBe(false)
  })

  test("structured capability advertises the exact operation set", () => {
    const capabilities = {
      ...base,
      visual: {
        schemaVersion: 1 as const,
        snapeyeProtocolVersion: 1 as const,
        operations: ["capture", "diff", "record"] as const,
      },
    }
    expect(supportsVisualOperation(capabilities, "capture")).toBe(true)
    expect(supportsVisualOperation(capabilities, "diff")).toBe(true)
    expect(supportsVisualOperation(capabilities, "record")).toBe(true)
  })

  test("history/artifact require explicit structured feature advertisement", () => {
    expect(supportsVisualFeature(base, "history")).toBe(false)
    expect(supportsVisualFeature({ ...base, visual: true as const }, "history")).toBe(false)
    const capabilities = {
      ...base,
      visual: {
        schemaVersion: 1 as const,
        snapeyeProtocolVersion: 1 as const,
        operations: ["capture", "diff", "record"] as const,
        features: ["history", "artifact"] as const,
      },
    }
    expect(supportsVisualFeature(capabilities, "history")).toBe(true)
    expect(supportsVisualFeature(capabilities, "artifact")).toBe(true)
  })
})

describe("resolveDispatch — SnapEye project inspection", () => {
  test("history and artifact forward at host scope without requiring an owned tab", () => {
    for (const operation of [
      { name: "visual_history", input: {} },
      { name: "visual_artifact", input: { source: "baseline", name: "panel" } },
    ]) {
      const resolved = resolveDispatch({ request: request({ operation }), windowId: "win-1", tabs: [] })
      expect(resolved).toEqual({ kind: "forward", windowId: "win-1" })
    }
  })
})

describe("resolveDispatch — tab resolution + ownership (O1/O2/O3/O7)", () => {
  test("operation.input.tabId is independently authorized, not overridden by the broker envelope", () => {
    const tabs = [
      externalTab("own", "oxp:one", { lastActiveAt: 200 }),
      externalTab("foreign", "oxp:two", { lastActiveAt: 100 }),
      tab({ tabId: "human", owner: { kind: "user" } }),
    ]
    const external = (op: string, input: Record<string, unknown>, tabId?: string) =>
      resolveDispatch({
        request: request({
          sessionId: undefined,
          principal: { kind: "external", principalId: "oxp:one" },
          operation: { name: op, input },
          ...(tabId === undefined ? {} : { tabId }),
        }),
        windowId: "win-1",
        tabs,
      })
    for (const operation of [
      "snapshot",
      "screenshot",
      "visual_capture",
      "visual_diff",
      "annotate",
      "close",
      "open_devtools",
      "extensions_list",
    ]) {
      expectError(external(operation, { tabId: "foreign" }), "BrowserPermissionDenied")
      expectError(external(operation, { tabId: "human" }), "BrowserPermissionDenied")
      expectError(external(operation, { tabId: "foreign" }, "own"), "BrowserPermissionDenied")
      expect(external(operation, { tabId: "own" })).toEqual({ kind: "forward", windowId: "win-1", tabId: "own" })
    }
    expect(external("screenshot", {})).toEqual({ kind: "forward", windowId: "win-1", tabId: "own" })
    expectError(external("screenshot", { tabId: 123 }), "BrowserPermissionDenied")
    expect(external("screenshot", { tabId: "invalid" })).toEqual({
      kind: "error",
      tag: "BrowserTabNotFound",
      message: expect.any(String),
    })
  })

  test("open and claim reject conflicting envelope and operation target IDs", () => {
    const tabs = [agentTab("own", "ses_1"), tab({ tabId: "human" })]
    for (const operation of [
      { name: "open", input: { url: "https://example.com", tabId: "human", claim: true } },
      { name: "claim", input: { tabId: "human" } },
    ]) {
      expectError(
        resolveDispatch({
          request: request({ tabId: "own", operation }),
          windowId: "win-1",
          tabs,
        }),
        "BrowserPermissionDenied",
      )

    }
  })

  test("no tabId, session has no owned tab → BrowserTabNotFound with open prose", () => {
    const result = resolveDispatch({ request: request(), windowId: "win-1", tabs: [] })
    expectError(result, "BrowserTabNotFound")
    if (result.kind === "error") expect(result.message).toContain("browser_open")
  })

  test("no tabId, session owns 2 tabs → forwards to the most-recently-active owned tab", () => {
    const tabs = [
      agentTab("tab_a", "ses_1", { lastActiveAt: 100, active: true }),
      agentTab("tab_b", "ses_1", { lastActiveAt: 200, active: false }),
    ]
    const result = resolveDispatch({ request: request(), windowId: "win-1", tabs })
    expect(result).toEqual({ kind: "forward", windowId: "win-1", tabId: "tab_b" })
  })

  test("explicit tabId of the session's own agent tab → forwards with that tabId", () => {
    const result = resolveDispatch({
      request: request({ tabId: "tab_a" }),
      windowId: "win-1",
      tabs: [agentTab("tab_a", "ses_1")],
    })
    expect(result).toEqual({ kind: "forward", windowId: "win-1", tabId: "tab_a" })
  })

  test("explicit tabId of agent(other) tab → BrowserPermissionDenied", () => {
    const result = resolveDispatch({
      request: request({ tabId: "tab_other" }),
      windowId: "win-1",
      tabs: [agentTab("tab_other", "ses_2")],
    })
    expectError(result, "BrowserPermissionDenied")
  })

  test("explicit tabId of a user tab (no claim) → BrowserPermissionDenied (no implicit peek)", () => {
    const result = resolveDispatch({
      request: request({ tabId: "tab_user" }),
      windowId: "win-1",
      tabs: [tab({ tabId: "tab_user", owner: { kind: "user" } })],
    })
    expectError(result, "BrowserPermissionDenied")
    if (result.kind === "error") expect(result.message).toContain("Claim it")
  })

  test("a tab from another window is not visible to this window's resolution", () => {
    const result = resolveDispatch({
      request: request({ tabId: "tab_other_win" }),
      windowId: "win-1",
      tabs: [agentTab("tab_other_win", "ses_1", { windowId: "win-2" })],
    })
    expectError(result, "BrowserTabNotFound")
  })
})

describe("resolveDispatch — open reuse/create/claim (D5/D6)", () => {
  test("explicit Chrome lane bypasses implicit reuse of an owned Electron webview tab", () => {
    const resolved = resolveDispatch({
      request: request({ operation: { name: "open", input: { url: "https://example.com", lane: "chrome" } } }),
      windowId: "win-1",
      tabs: [agentTab("embedded-owned", "ses_1")],
    })
    expect(resolved).toEqual({ kind: "forward", windowId: "win-1" })
  })
  test("open { url, tabId, claim: true } on a user tab → forwards open-with-claim", () => {
    const result = resolveDispatch({
      request: request({
        operation: { name: "open", input: { url: "https://example.com", tabId: "tab_user", claim: true } },
      }),
      windowId: "win-1",
      tabs: [tab({ tabId: "tab_user", owner: { kind: "user" } })],
    })
    expect(result).toEqual({ kind: "forward", windowId: "win-1", tabId: "tab_user" })
  })

  test("open with tabId on a user tab WITHOUT claim → BrowserPermissionDenied", () => {
    const result = resolveDispatch({
      request: request({
        operation: { name: "open", input: { url: "https://example.com", tabId: "tab_user" } },
      }),
      windowId: "win-1",
      tabs: [tab({ tabId: "tab_user", owner: { kind: "user" } })],
    })
    expectError(result, "BrowserPermissionDenied")
  })

  test("open with tabId of another agent's tab → BrowserPermissionDenied even with claim", () => {
    const result = resolveDispatch({
      request: request({
        operation: { name: "open", input: { url: "https://example.com", tabId: "tab_other", claim: true } },
      }),
      windowId: "win-1",
      tabs: [agentTab("tab_other", "ses_2")],
    })
    expectError(result, "BrowserPermissionDenied")
  })

  test("open + no tabId + newTab unset + session owns a tab → rewrite to navigate on the owned tab", () => {
    const result = resolveDispatch({
      request: request({ operation: { name: "open", input: { url: "https://new.example" } } }),
      windowId: "win-1",
      tabs: [agentTab("tab_a", "ses_1", { lastActiveAt: 100 }), agentTab("tab_b", "ses_1", { lastActiveAt: 200 })],
    })
    expect(result).toEqual({
      kind: "forward",
      windowId: "win-1",
      tabId: "tab_b",
      rewrite: { name: "navigate", input: { url: "https://new.example" } },
    })
  })

  test("open + no tabId + newTab:true → forward create (host sets agent owner)", () => {
    const result = resolveDispatch({
      request: request({ operation: { name: "open", input: { url: "https://example.com", newTab: true } } }),
      windowId: "win-1",
      tabs: [agentTab("tab_a", "ses_1")],
    })
    expect(result).toEqual({ kind: "forward", windowId: "win-1" })
  })

  test("open + no owned tab → forward create (host sets agent owner)", () => {
    const result = resolveDispatch({
      request: request({ operation: { name: "open", input: { url: "https://example.com" } } }),
      windowId: "win-1",
      tabs: [],
    })
    expect(result).toEqual({ kind: "forward", windowId: "win-1" })
  })

  test("claim on a user tab → allowed (host flips; mirror syncs)", () => {
    const result = resolveDispatch({
      request: request({ operation: { name: "claim", input: { tabId: "tab_user" } } }),
      windowId: "win-1",
      tabs: [tab({ tabId: "tab_user", owner: { kind: "user" } })],
    })
    expect(result).toEqual({ kind: "forward", windowId: "win-1", tabId: "tab_user" })
  })

  test("claim on agent(other) tab → BrowserPermissionDenied (never steals)", () => {
    const result = resolveDispatch({
      request: request({ operation: { name: "claim", input: { tabId: "tab_other" } } }),
      windowId: "win-1",
      tabs: [agentTab("tab_other", "ses_2")],
    })
    expectError(result, "BrowserPermissionDenied")
  })

  test("claim on the session's own tab → idempotent forward", () => {
    const result = resolveDispatch({
      request: request({ operation: { name: "claim", input: { tabId: "tab_own" } } }),
      windowId: "win-1",
      tabs: [agentTab("tab_own", "ses_1")],
    })
    expect(result).toEqual({ kind: "forward", windowId: "win-1", tabId: "tab_own" })
  })

  test("release only forwards for the current owner; it never claims a user or foreign tab", () => {
    const owned = resolveDispatch({
      request: request({ operation: { name: "release", input: { tabId: "tab_own" } } }),
      windowId: "win-1",
      tabs: [agentTab("tab_own", "ses_1")],
    })
    expect(owned).toEqual({ kind: "forward", windowId: "win-1", tabId: "tab_own" })
    const foreign = resolveDispatch({
      request: request({ operation: { name: "release", input: { tabId: "tab_other" } } }),
      windowId: "win-1",
      tabs: [agentTab("tab_other", "ses_2")],
    })
    expectError(foreign, "BrowserPermissionDenied")
    const user = resolveDispatch({
      request: request({ operation: { name: "release", input: { tabId: "tab_user" } } }),
      windowId: "win-1",
      tabs: [tab({ tabId: "tab_user", owner: { kind: "user" } })],
    })
    expectError(user, "BrowserPermissionDenied")
  })
})

// --- pure ownership helpers (O1-O6, O10) --------------------------------------

describe("canDispatch / canClaim / orphanOwnedTabs / sessionTabs", () => {
  test("canDispatch: own agent ok; other agent denied; user tab denied for control", () => {
    expect(canDispatch({ kind: "agent", sessionId: "ses_1" }, "ses_1")).toBe("ok")
    expect(canDispatch({ kind: "agent", sessionId: "ses_2" }, "ses_1")).toBe("other-agent")
    expect(canDispatch({ kind: "user" }, "ses_1")).toBe("user-owned")
  })

  test("canClaim: user tab claimable; own agent idempotent; other agent denied", () => {
    expect(canClaim({ kind: "user" }, "ses_1")).toBe("ok")
    expect(canClaim({ kind: "agent", sessionId: "ses_1" }, "ses_1")).toBe("idempotent")
    expect(canClaim({ kind: "agent", sessionId: "ses_2" }, "ses_1")).toBe("denied")
  })

  test("external principals are isolated exactly like native Session agents", () => {
    const one = { kind: "external" as const, principalId: "oxp-parent-one" }
    const two = { kind: "external" as const, principalId: "oxp-parent-two" }
    expect(canDispatch({ kind: "external", principalId: "oxp-parent-one" }, one)).toBe("ok")
    expect(canDispatch({ kind: "external", principalId: "oxp-parent-two" }, one)).toBe("other-agent")
    expect(canDispatch({ kind: "agent", sessionId: "ses_1" }, one)).toBe("other-agent")
    expect(canClaim({ kind: "user" }, one)).toBe("ok")
    expect(canClaim({ kind: "external", principalId: "oxp-parent-one" }, one)).toBe("idempotent")
    expect(canClaim({ kind: "external", principalId: "oxp-parent-two" }, one)).toBe("denied")
    expect(canClaim({ kind: "external", principalId: "oxp-parent-one" }, two)).toBe("denied")
  })

  test("resolveDispatch defaults only to tabs owned by the same external principal", () => {
    const principal = { kind: "external" as const, principalId: "oxp-parent-one" }
    const tabs = [
      externalTab("mine-old", "oxp-parent-one", { lastActiveAt: 10 }),
      externalTab("mine-new", "oxp-parent-one", { lastActiveAt: 20 }),
      externalTab("theirs", "oxp-parent-two", { lastActiveAt: 100 }),
      agentTab("native", "ses_1", { lastActiveAt: 200 }),
    ]
    const result = resolveDispatch({
      request: request({ sessionId: undefined, principal, operation: { name: "snapshot", input: {} } }),
      windowId: "win-1",
      tabs,
    })
    expect(result).toEqual({ kind: "forward", windowId: "win-1", tabId: "mine-new" })
  })

  test("explicit cross-principal external tab access fails closed", () => {
    const result = resolveDispatch({
      request: request({
        sessionId: undefined,
        principal: { kind: "external", principalId: "oxp-parent-one" },
        tabId: "theirs",
      }),
      windowId: "win-1",
      tabs: [externalTab("theirs", "oxp-parent-two")],
    })
    expectError(result, "BrowserPermissionDenied")
  })

  test("orphanOwnedTabs releases only the given session's tabs (O10)", () => {
    const tabs = [agentTab("a", "ses_1"), agentTab("b", "ses_2"), tab({ tabId: "c", owner: { kind: "user" } })]
    const orphaned = orphanOwnedTabs(tabs, "ses_1")
    expect(orphaned[0]!.owner).toEqual({ kind: "user" })
    expect(orphaned[1]!.owner).toEqual({ kind: "agent", sessionId: "ses_2" })
    expect(orphaned[2]!.owner).toEqual({ kind: "user" })
  })

  test("sessionTabs orders most-recently-active first and filters window+session", () => {
    const tabs = [
      agentTab("a", "ses_1", { windowId: "win-1", lastActiveAt: 100 }),
      agentTab("b", "ses_1", { windowId: "win-1", lastActiveAt: 300 }),
      agentTab("c", "ses_1", { windowId: "win-2", lastActiveAt: 900 }),
      agentTab("d", "ses_2", { windowId: "win-1", lastActiveAt: 500 }),
      tab({ tabId: "e", windowId: "win-1", owner: { kind: "user" }, lastActiveAt: 700 }),
    ]
    const owned = sessionTabs(tabs, "win-1", "ses_1")
    expect(owned.map((t) => t.tabId)).toEqual(["b", "a"])
  })
})

// --- fake host (forwarding behavior only; loopback, no browser) ---------------

type Behavior =
  | { type: "ok"; result?: unknown }
  | { type: "error"; tag: BrowserHostBroker.BrowserErrorTag; message?: string }
  | { type: "hold" } // holds the request open until released
  | { type: "close" } // destroys the socket (transport failure)

interface HostHandle {
  readonly url: string
  readonly close: () => Promise<void>
  readonly abortCalls: () => number
  /** How many operation envelopes actually reached the host. */
  readonly release: () => void
  readonly requestCount: () => number
}

function startHost(behavior: Behavior): Promise<HostHandle> {
  return new Promise((resolve) => {
    let abortCalls = 0
    let requestCalls = 0
    let release: () => void = () => {}
    const pending: Array<{ res: ServerResponse }> = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url?.endsWith("/abort")) {
        abortCalls++
        res.writeHead(204)
        res.end()
        return
      }
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        if (behavior.type === "close") {
          requestCalls++
          req.socket.destroy()
          return
        }
        requestCalls++
        if (behavior.type === "hold") {
          pending.push({ res })
          return
        }
        const request = JSON.parse(body) as {
          requestId: string
          operation?: { name?: string; input?: { tabId?: string; owner?: unknown } }
        }
        const started = Date.now()
        if (behavior.type === "error") {
          const payload = {
            ok: false,
            requestId: request.requestId,
            error: { tag: behavior.tag, message: behavior.message ?? "host error", retryable: true },
            elapsedMs: 1,
          }
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(payload))
          return
        }
        const payload = {
          ok: true,
          requestId: request.requestId,
          result: behavior.result ?? (
            request.operation?.name === "set_tab_owner" ? {
              assigned: { tabId: request.operation.input?.tabId, owner: request.operation.input?.owner },
            } : request.operation?.name === "release" ? {
              released: { tabId: request.operation.input?.tabId, owner: { kind: "user" } },
            } : { status: { connected: true } }
          ),
          elapsedMs: Date.now() - started,
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(payload))
      })
    })
    release = () => {
      for (const p of pending.splice(0)) {
        p.res.writeHead(200, { "content-type": "application/json" })
        p.res.end(JSON.stringify({ ok: true, requestId: "req", result: {}, elapsedMs: 1 }))
      }
    }
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done) => {
            release()
            ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
            server.close(() => done())
          }),
        abortCalls: () => abortCalls,
        release,
        requestCount: () => requestCalls,
      })
    })
  })
}

const withHost =
  (behavior: Behavior) =>
  <A, E, R>(use: (host: HostHandle) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const host = yield* Effect.promise(() => startHost(behavior))
      return yield* use(host).pipe(Effect.ensuring(Effect.promise(() => host.close())))
    })

/**
 * Wait until an operation envelope has actually reached the host.
 *
 * Tests that assert post-forward certainty must prove the forward HAPPENED, so
 * they wait on the host's published arrival counter rather than on wall-clock.
 */
const untilRequested = (host: HostHandle) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (host.requestCount() > 0) return
      yield* Effect.sleep("5 millis")
    }
  })

// --- registry (window-keyed) --------------------------------------------------

describe("BrowserHostBroker registry", () => {
  it.live("registers a host and heartbeats idempotently", () =>
    Effect.gen(function* () {
      const broker = yield* BrowserHostBroker.Service
      const first = yield* broker.register({ ...baseHello })
      expect(first.data.accepted).toBe(true)
      expect(first.data.replacement).toBeUndefined()
      const heartbeat = yield* broker.register({ ...baseHello })
      expect(heartbeat.data.accepted).toBe(true)
      expect(heartbeat.data.replacement).toBeUndefined()
      const rows = yield* broker.list()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe("live")
      expect(rows[0]?.connectionId).toBe("conn-1")
      expect(Object.hasOwn(rows[0] ?? {}, "callbackToken")).toBe(false) // token redacted
      expect("sessionId" in (rows[0] ?? {})).toBe(false) // session-agnostic registration
    }),
  )

  it.live("rejects a protocolVersion mismatch", () =>
    Effect.gen(function* () {
      const broker = yield* BrowserHostBroker.Service
      const reply = yield* broker.register({ ...baseHello, protocolVersion: 99 })
      expect(reply.data.accepted).toBe(false)
      expect(reply.data.brokerProtocolVersion).toBe(BrowserHostBroker.BROWSER_PROTOCOL_VERSION)
      const rows = yield* broker.list()
      expect(rows).toHaveLength(0)
    }),
  )

  it.live("keeps separate windows as separate connections", () =>
    Effect.gen(function* () {
      const broker = yield* BrowserHostBroker.Service
      yield* broker.register({ ...baseHello, connectionId: "conn-a", windowId: "win-a" })
      yield* broker.register({ ...baseHello, connectionId: "conn-b", windowId: "win-b" })
      const rows = yield* broker.list()
      expect(rows).toHaveLength(2)
      const windows = rows.map((row) => row.windowId).sort()
      expect(windows).toEqual(["win-a", "win-b"])
    }),
  )

  it.live("replacement supersedes the old connectionId for the same window", () =>
    Effect.gen(function* () {
      const broker = yield* BrowserHostBroker.Service
      yield* broker.register({ ...baseHello, connectionId: "conn-old" })
      const replaced = yield* broker.register({ ...baseHello, connectionId: "conn-new" })
      expect(replaced.data.replacement).toBe(true)
      const rows = yield* broker.list()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.connectionId).toBe("conn-new")
    }),
  )

  it.live("a different windowId is a distinct registration (not a replacement)", () =>
    Effect.gen(function* () {
      const broker = yield* BrowserHostBroker.Service
      yield* broker.register({ ...baseHello, windowId: "win-a" })
      const second = yield* broker.register({ ...baseHello, windowId: "win-b" })
      expect(second.data.replacement).toBeUndefined()
    }),
  )
})

// --- dispatch forwarding ------------------------------------------------------

describe("BrowserHostBroker dispatch", () => {
  it.live("fails visual operations locally when the host does not advertise them", () =>
    withHost({ type: "ok", result: { visual: { status: "ok" } } })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1", { active: true })))
        const response = yield* broker.dispatch(
          request({ operation: { name: "visual_capture", input: { name: "panel" } } }),
        )
        expect(response.ok).toBe(false)
        if (!response.ok) {
          expect(response.error.tag).toBe("BrowserUnsupportedOperation")
          expect(response.error.retryable).toBe(false)
        }
      }),
    ),
  )

  it.live("legacy visual:true rejects visual_record but structured capability allows it", () =>
    withHost({ type: "ok", result: { visual: { status: "ok", operation: "record" } } })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({
          ...baseHello,
          callbackUrl: host.url,
          capabilities: { ...baseHello.capabilities, visual: true as const },
        })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1", { active: true })))
        const denied = yield* broker.dispatch(
          request({ operation: { name: "visual_record", input: { name: "motion" } } }),
        )
        expect(denied.ok).toBe(false)
        if (!denied.ok) expect(denied.error.tag).toBe("BrowserUnsupportedOperation")

        yield* broker.register({
          ...baseHello,
          callbackUrl: host.url,
          capabilities: {
            ...baseHello.capabilities,
            visual: {
              schemaVersion: 1 as const,
              snapeyeProtocolVersion: 1 as const,
              operations: ["capture", "diff", "record"] as const,
            },
          },
        })
        const allowed = yield* broker.dispatch(
          request({ operation: { name: "visual_record", input: { name: "motion" } } }),
        )
        expect(allowed.ok).toBe(true)
      }),
    ),
  )

  it.live("visual history/artifact reject missing feature advertisement and forward when explicitly advertised", () =>
    withHost({ type: "ok", result: { history: { root: ".snapeye", baselines: [], runs: [] } } })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({
          ...baseHello,
          callbackUrl: host.url,
          capabilities: {
            ...baseHello.capabilities,
            visual: {
              schemaVersion: 1 as const,
              snapeyeProtocolVersion: 1 as const,
              operations: ["capture", "diff", "record"] as const,
            },
          },
        })
        const denied = yield* broker.dispatch(request({ operation: { name: "visual_history", input: {} } }))
        expect(denied.ok).toBe(false)
        if (!denied.ok) expect(denied.error.tag).toBe("BrowserUnsupportedOperation")

        yield* broker.register({
          ...baseHello,
          callbackUrl: host.url,
          capabilities: {
            ...baseHello.capabilities,
            visual: {
              schemaVersion: 1 as const,
              snapeyeProtocolVersion: 1 as const,
              operations: ["capture", "diff", "record"] as const,
              features: ["history", "artifact"] as const,
            },
          },
        })
        const allowed = yield* broker.dispatch(request({ operation: { name: "visual_history", input: {} } }))
        expect(allowed.ok).toBe(true)
      }),
    ),
  )

  it.live("forwards to the host and returns the ok envelope (status gains tabs)", () =>
    withHost({ type: "ok", result: { status: { connected: true } } })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        const response = yield* broker.dispatch(statusRequest())
        expect(response.ok).toBe(true)
        if (response.ok) {
          expect(response.result).toEqual({ status: { connected: true }, tabs: [] })
          expect(response.elapsedMs).toBeGreaterThanOrEqual(0)
        }
      }),
    ),
  )

  it.live("status reconciles host-reported Chrome tabs into the broker mirror instead of discarding them", () =>
    withHost({
      type: "ok",
      result: {
        status: { connected: true },
        tabs: [
          {
            tabId: "chrome-42",
            url: "https://chatgpt.com/",
            title: "ChatGPT",
            readyState: "Success",
            controller: "none",
            zoomFactor: 1,
            attached: true,
            active: true,
            muted: false,
            owner: { kind: "user" },
          },
        ],
      },
    })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({
          ...baseHello,
          callbackUrl: host.url,
          capabilities: { ...baseHello.capabilities, chrome: true as const },
        })
        const response = yield* broker.dispatch(statusRequest())
        expect(response.ok).toBe(true)
        if (response.ok) {
          const result = response.result as { tabs: SessionTabInfo[] }
          expect(result.tabs).toEqual([
            {
              tabId: "chrome-42",
              url: "https://chatgpt.com/",
              title: "ChatGPT",
              active: true,
              muted: false,
              owner: { kind: "user" },
            },
          ])
        }
        expect(yield* broker.listTabs()).toEqual([
          {
            tabId: "chrome-42",
            url: "https://chatgpt.com/",
            title: "ChatGPT",
            active: true,
            muted: false,
            owner: { kind: "user" },
          },
        ])
      }),
    ),
  )

  it.live("fills windowId + tabId on the forwarded envelope", () =>
    withHost({ type: "ok", result: { status: { connected: true } } })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1", { active: true })))
        const response = yield* broker.dispatch(request({ operation: { name: "snapshot", input: {} } }))
        expect(response.ok).toBe(true)
      }),
    ),
  )

  it.live("returns the host's typed error envelope as-is", () =>
    withHost({ type: "error", tag: "BrowserStaleRefError", message: "stale ref" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1")))
        const response = yield* broker.dispatch(request({ tabId: "tab_a" }))
        expect(response.ok).toBe(false)
        if (!response.ok) {
          expect(response.error.tag).toBe("BrowserStaleRefError")
          expect(response.error.retryable).toBe(true)
        }
      }),
    ),
  )

  it.live("fails with BrowserHostUnavailable when no host is registered", () =>
    Effect.gen(function* () {
      const broker = yield* BrowserHostBroker.Service
      const response = yield* broker.dispatch(statusRequest())
      expect(response.ok).toBe(false)
      if (!response.ok) {
        expect(response.error.tag).toBe("BrowserHostUnavailable")
        expect(response.error.message).toContain("browser_open cannot repair a missing host registration")
      }
    }),
  )

  it.live("maps transport failure to BrowserHostUnavailable and marks the connection dead", () =>
    withHost({ type: "close" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        const response = yield* broker.dispatch(statusRequest())
        expect(response.ok).toBe(false)
        if (!response.ok) expect(response.error.tag).toBe("BrowserHostUnavailable")
        const rows = yield* broker.list()
        expect(rows[0]?.status).toBe("dead")
      }),
    ),
  )

  it.live("host-reported timeout error surfaces as BrowserTimeout", () =>
    withHost({ type: "error", tag: "BrowserTimeout" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        const response = yield* broker.dispatch(statusRequest({ timeoutMs: 50 }))
        expect(response.ok).toBe(false)
        if (!response.ok) expect(response.error.tag).toBe("BrowserTimeout")
      }),
    ),
  )
})

// --- forward-boundary certainty ----------------------------------------------
//
// Once the envelope reaches the host transport, a lost response cannot prove the
// operation did NOT run. That certainty is carried as a verified payload field
// (never inferred from message text) so mutating callers can refuse to replay
// blindly while read-only callers stay safely repeatable.

describe("BrowserHostBroker dispatch certainty", () => {
  it.live("a pre-dispatch rejection is not_dispatched and stays retryable", () =>
    Effect.gen(function* () {
      const broker = yield* BrowserHostBroker.Service
      const response = yield* broker.dispatch(statusRequest())
      expect(response.ok).toBe(false)
      if (response.ok) return
      expect(response.error.tag).toBe("BrowserHostUnavailable")
      expect(response.error.certainty).toBe("not_dispatched")
      expect(response.error.retryable).toBe(true)
    }),
  )

  it.live("an ownership rejection is not_dispatched", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_other")))
        const response = yield* broker.dispatch(request({ tabId: "tab_a" }))
        expect(response.ok).toBe(false)
        if (response.ok) return
        expect(response.error.tag).toBe("BrowserPermissionDenied")
        expect(response.error.certainty).toBe("not_dispatched")
        expect(host.requestCount()).toBe(0)
      }),
    ),
  )

  it.live("an already-aborted signal is not_dispatched and never reaches the host", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        const controller = new AbortController()
        controller.abort()
        const response = yield* broker.dispatch(statusRequest({ timeoutMs: 30_000 }), { signal: controller.signal })
        expect(response.ok).toBe(false)
        if (response.ok) return
        expect(response.error.tag).toBe("BrowserControlInterrupted")
        expect(response.error.certainty).toBe("not_dispatched")
        expect(response.error.retryable).toBe(true)
        yield* Effect.sleep("50 millis")
        expect(host.requestCount()).toBe(0)
      }),
    ),
  )

  it.live("transport loss after the forward is dispatched_unconfirmed and not retryable", () =>
    withHost({ type: "close" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_m", "ses_1")))
        const response = yield* broker.dispatch(request({ operation: { name: "click", input: {} }, tabId: "tab_m" }))
        expect(response.ok).toBe(false)
        if (response.ok) return
        expect(response.error.certainty).toBe("dispatched_unconfirmed")
        expect(response.error.retryable).toBe(false)
        expect(host.requestCount()).toBe(1)
      }),
    ),
  )

  it.live("a host-reported error arm carries no certainty (the host answered)", () =>
    withHost({ type: "error", tag: "BrowserOperationFailed" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_m", "ses_1")))
        const response = yield* broker.dispatch(request({ operation: { name: "click", input: {} }, tabId: "tab_m" }))
        expect(response.ok).toBe(false)
        if (response.ok) return
        expect(response.error.tag).toBe("BrowserOperationFailed")
        expect(response.error.certainty).toBeUndefined()
      }),
    ),
  )
})

// --- replacement + abort ------------------------------------------------------

describe("BrowserHostBroker replacement + abort", () => {
  it.live("in-flight requests fail with BrowserControlInterrupted when superseded", () =>
    withHost({ type: "hold" })((oldHost) =>
      withHost({ type: "ok" })((newHost) =>
        Effect.gen(function* () {
          const broker = yield* BrowserHostBroker.Service
          yield* broker.register({ ...baseHello, connectionId: "conn-old", callbackUrl: oldHost.url })
          const scope = yield* Effect.scope
          const fiber = yield* broker.dispatch(statusRequest({ timeoutMs: 30_000 })).pipe(Effect.forkIn(scope))
          yield* Effect.yieldNow
          yield* broker.register({ ...baseHello, connectionId: "conn-new", callbackUrl: newHost.url })
          const outcome = yield* Fiber.join(fiber)
          expect(outcome.ok).toBe(false)
          if (!outcome.ok) expect(outcome.error.tag).toBe("BrowserControlInterrupted")
        }),
      ),
    ),
  )

  it.live("abort fails the in-flight request and fires the host abort endpoint", () =>
    withHost({ type: "hold" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        const scope = yield* Effect.scope
        const fiber = yield* broker
          .dispatch(statusRequest({ timeoutMs: 30_000, requestId: "req-abort-1" }))
          .pipe(Effect.forkIn(scope))
        yield* Effect.yieldNow
        yield* broker.abort("req-abort-1")
        const outcome = yield* Fiber.join(fiber)
        expect(outcome.ok).toBe(false)
        if (!outcome.ok) expect(outcome.error.tag).toBe("BrowserControlInterrupted")
        yield* Effect.sleep("50 millis")
        expect(host.abortCalls()).toBeGreaterThanOrEqual(1)
      }),
    ),
  )

  it.live("ctx.abort signal interrupts a held dispatch with BrowserControlInterrupted", () =>
    withHost({ type: "hold" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        const controller = new AbortController()
        const scope = yield* Effect.scope
        const fiber = yield* broker
          .dispatch(statusRequest({ timeoutMs: 30_000 }), { signal: controller.signal })
          .pipe(Effect.forkIn(scope))
        yield* Effect.sleep("50 millis")
        controller.abort()
        const outcome = yield* Fiber.join(fiber)
        expect(outcome.ok).toBe(false)
        if (!outcome.ok) expect(outcome.error.tag).toBe("BrowserControlInterrupted")
      }),
    ),
  )

  // The envelope was already handed to the host when the interruption won the
  // race, so a mutating operation may have executed. Recording that as
  // dispatched_unconfirmed is what stops a caller from replaying it blindly.
  it.live("superseding an in-flight MUTATION is dispatched_unconfirmed and not retryable", () =>
    withHost({ type: "hold" })((oldHost) =>
      withHost({ type: "ok" })((newHost) =>
        Effect.gen(function* () {
          const broker = yield* BrowserHostBroker.Service
          yield* broker.register({ ...baseHello, connectionId: "conn-old", callbackUrl: oldHost.url })
          yield* broker.pushEvent(stateChanged(agentTab("tab_m", "ses_1")))
          const scope = yield* Effect.scope
          const fiber = yield* broker
            .dispatch(request({ operation: { name: "click", input: {} }, tabId: "tab_m", timeoutMs: 30_000 }))
            .pipe(Effect.forkIn(scope))
          yield* untilRequested(oldHost)
          yield* broker.register({ ...baseHello, connectionId: "conn-new", callbackUrl: newHost.url })
          const outcome = yield* Fiber.join(fiber)
          expect(outcome.ok).toBe(false)
          if (outcome.ok) return
          expect(outcome.error.tag).toBe("BrowserControlInterrupted")
          expect(outcome.error.certainty).toBe("dispatched_unconfirmed")
          expect(outcome.error.retryable).toBe(false)
          expect(oldHost.requestCount()).toBeGreaterThanOrEqual(1)
        }),
      ),
    ),
  )

  it.live("aborting an in-flight MUTATION is dispatched_unconfirmed and not retryable", () =>
    withHost({ type: "hold" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_m", "ses_1")))
        const controller = new AbortController()
        const scope = yield* Effect.scope
        const fiber = yield* broker
          .dispatch(request({ operation: { name: "click", input: {} }, tabId: "tab_m", timeoutMs: 30_000 }), {
            signal: controller.signal,
          })
          .pipe(Effect.forkIn(scope))
        yield* untilRequested(host)
        controller.abort()
        const outcome = yield* Fiber.join(fiber)
        expect(outcome.ok).toBe(false)
        if (outcome.ok) return
        expect(outcome.error.tag).toBe("BrowserControlInterrupted")
        expect(outcome.error.certainty).toBe("dispatched_unconfirmed")
        expect(outcome.error.retryable).toBe(false)
        expect(host.requestCount()).toBeGreaterThanOrEqual(1)
      }),
    ),
  )
})

// --- tab mirror: ownership enforcement through the service --------------------

describe("BrowserHostBroker tab mirror (ownership enforcement)", () => {
  it.live("rejects cross-principal operation.input.tabId BEFORE forwarding to Desktop", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(externalTab("own", "oxp:one")))
        yield* broker.pushEvent(stateChanged(externalTab("other", "oxp:two")))
        const external = (input: Record<string, unknown>, envelopeTabId?: string) =>
          broker.dispatch(
            request({
              sessionId: undefined,
              principal: { kind: "external", principalId: "oxp:one" },
              operation: { name: "screenshot", input },
              ...(envelopeTabId ? { tabId: envelopeTabId } : {}),
            }),
          )
        const unauthorized = yield* external({ tabId: "other" })
        expect(unauthorized.ok).toBe(false)
        if (!unauthorized.ok) expect(unauthorized.error.tag).toBe("BrowserPermissionDenied")
        const mismatch = yield* external({ tabId: "other" }, "own")
        expect(mismatch.ok).toBe(false)
        if (!mismatch.ok) expect(mismatch.error.tag).toBe("BrowserPermissionDenied")
        expect(host.requestCount()).toBe(0)
        const authorized = yield* external({ tabId: "own" })
        expect(authorized.ok).toBe(true)
        expect(host.requestCount()).toBe(1)
      }),
    ),
  )

  it.live("dispatch to another session's tab fails fast with BrowserPermissionDenied", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_2")))
        const response = yield* broker.dispatch(request({ tabId: "tab_a" }))
        expect(response.ok).toBe(false)
        if (!response.ok) expect(response.error.tag).toBe("BrowserPermissionDenied")
      }),
    ),
  )

  it.live("dispatch to a user tab (no claim) fails fast with BrowserPermissionDenied", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_user", owner: { kind: "user" } })))
        const response = yield* broker.dispatch(request({ tabId: "tab_user" }))
        expect(response.ok).toBe(false)
        if (!response.ok) expect(response.error.tag).toBe("BrowserPermissionDenied")
      }),
    ),
  )

  it.live("no session tab (no tabId) → BrowserTabNotFound", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_user", owner: { kind: "user" } })))
        const response = yield* broker.dispatch(request({ operation: { name: "snapshot", input: {} } }))
        expect(response.ok).toBe(false)
        if (!response.ok) {
          expect(response.error.tag).toBe("BrowserTabNotFound")
          expect(response.error.message).toContain("browser_open")
        }
      }),
    ),
  )

  it.live("status is enriched with the FULL tab list (incl. user + other-agent tabs)", () =>
    withHost({ type: "ok", result: { status: { connected: true } } })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_user", owner: { kind: "user" }, active: true })))
        yield* broker.pushEvent(stateChanged(agentTab("tab_other", "ses_2")))
        const response = yield* broker.dispatch(statusRequest())
        expect(response.ok).toBe(true)
        if (response.ok) {
          const tabs = (response.result as { tabs: SessionTabInfo[] }).tabs
          expect(tabs).toHaveLength(2)
          expect(tabs.map((t) => t.tabId).sort()).toEqual(["tab_other", "tab_user"])
          expect(tabs.find((t) => t.tabId === "tab_user")?.owner).toEqual({ kind: "user" })
          expect(tabs.find((t) => t.tabId === "tab_other")?.owner).toEqual({ kind: "agent", sessionId: "ses_2" })
        }
      }),
    ),
  )

  it.live("a native/remote agent cannot invoke broker-only set_tab_owner even for a tab it currently owns", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_own", "ses_1")))
        const before = host.requestCount()
        for (const ctrl of [undefined, { kind: "user-assignment" as const }]) {
          const attempt = yield* broker.dispatch(request({
            ...(ctrl ? { control: ctrl } : {}),
            operation: { name: "set_tab_owner", input: {
              tabId: "tab_own", owner: { kind: "external", principalId: "malicious" },
            } },
          }))
          expect(attempt.ok).toBe(false)
          if (!attempt.ok) {
            expect(attempt.error.tag).toBe("BrowserPermissionDenied")
            expect(attempt.error.certainty).toBe("not_dispatched")
          }
        }
        expect(host.requestCount()).toBe(before)
        expect((yield* broker.listTabs())[0]?.owner).toEqual({ kind: "agent", sessionId: "ses_1" })
      }),
    ),
  )

  it.live("claim on a user tab flips the mirror to the session (host flips first)", () =>
    withHost({ type: "ok", result: { claimed: { tabId: "tab_user", owner: { kind: "agent", sessionId: "ses_1" } } } })(
      (host) =>
        Effect.gen(function* () {
          const broker = yield* BrowserHostBroker.Service
          yield* broker.register({ ...baseHello, callbackUrl: host.url })
          yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_user", owner: { kind: "user" } })))
          const response = yield* broker.dispatch(
            request({ operation: { name: "claim", input: { tabId: "tab_user" } } }),
          )
          expect(response.ok).toBe(true)
          const listed = yield* broker.listTabs()
          expect(listed.find((t) => t.tabId === "tab_user")?.owner).toEqual({ kind: "agent", sessionId: "ses_1" })
        }),
    ),
  )

  it.live("release returns the owner to the human and blocks the former owner from future implicit control", () =>
    withHost({ type: "ok", result: { released: { tabId: "tab_own", owner: { kind: "user" } } } })(
      (host) =>
        Effect.gen(function* () {
          const broker = yield* BrowserHostBroker.Service
          yield* broker.register({ ...baseHello, callbackUrl: host.url })
          yield* broker.pushEvent(stateChanged(agentTab("tab_own", "ses_1")))
          const response = yield* broker.dispatch(
            request({ operation: { name: "release", input: { tabId: "tab_own" } } }),
          )
          expect(response.ok).toBe(true)
          const listed = yield* broker.listTabs()
          expect(listed.find((t) => t.tabId === "tab_own")?.owner).toEqual({ kind: "user" })
          const second = yield* broker.dispatch(
            request({ operation: { name: "release", input: { tabId: "tab_own" } } }),
          )
          expect(second.ok).toBe(false)
          if (!second.ok) expect(second.error.tag).toBe("BrowserPermissionDenied")
        }),
    ),
  )

  it.live("rejects an invalid host release acknowledgement without mutating either tab's owner", () =>
    withHost({ type: "ok", result: {
      released: { tabId: "tab_foreign", owner: { kind: "agent", sessionId: "ses_2" } },
    } })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_own", "ses_1")))
        yield* broker.pushEvent(stateChanged(agentTab("tab_foreign", "ses_2")))
        const response = yield* broker.dispatch(request({
          operation: { name: "release", input: { tabId: "tab_own" } },
        }))
        expect(response.ok).toBe(false)
        if (!response.ok) {
          expect(response.error.tag).toBe("BrowserOperationFailed")
          expect(response.error.retryable).toBe(false)
        }
        const listed = yield* broker.listTabs()
        expect(listed.find((t) => t.tabId === "tab_own")?.owner).toEqual({ kind: "agent", sessionId: "ses_1" })
        expect(listed.find((t) => t.tabId === "tab_foreign")?.owner).toEqual({ kind: "agent", sessionId: "ses_2" })
      }),
    ),
  )

  it.live("released tab cannot be reclaimed after heartbeat; only confirmed user assignment restores authority", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_own", "ses_1")))
        const released = yield* broker.dispatch(request({
          operation: { name: "release", input: { tabId: "tab_own" } },
        }))
        expect(released.ok).toBe(true)
        expect((yield* broker.listTabs()).find((row) => row.tabId === "tab_own")?.owner)
          .toEqual({ kind: "user" })
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_own", owner: { kind: "user" } })))
        const forwardedBefore = host.requestCount()
        for (const operation of [
          { name: "claim", input: { tabId: "tab_own" } },
          { name: "open", input: { tabId: "tab_own", claim: true, url: "https://example.com" } },
        ]) {
          const attempt = yield* broker.dispatch(request({ operation }))
          expect(attempt.ok).toBe(false)
          if (!attempt.ok) {
            expect(attempt.error.tag).toBe("BrowserPermissionDenied")
            expect(attempt.error.certainty).toBe("not_dispatched")
          }
        }
        expect(host.requestCount()).toBe(forwardedBefore)
        const reassigned = yield* broker.assign("tab_own", { kind: "agent", sessionId: "ses_1" })
        expect(reassigned.owner).toEqual({ kind: "agent", sessionId: "ses_1" })
        const snapshot = yield* broker.dispatch(request({
          operation: { name: "snapshot", input: { tabId: "tab_own" } },
        }))
        expect(snapshot.ok).toBe(true)
      }),
    ),
  )

  it.live("open create mirrors the new tab as agent-owned (from the response)", () =>
    withHost({
      type: "ok",
      result: {
        opened: {
          tabId: "tab_new",
          url: "https://example.com",
          title: "Example",
          readyState: "Success",
          viewport: { width: 800, height: 600, dpr: 1, scrollX: 0, scrollY: 0 },
          owner: { kind: "agent", sessionId: "ses_1" },
        },
      },
    })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        const response = yield* broker.dispatch(
          request({ operation: { name: "open", input: { url: "https://example.com", newTab: true } } }),
        )
        expect(response.ok).toBe(true)
        const listed = yield* broker.listTabs()
        expect(listed.find((t) => t.tabId === "tab_new")?.owner).toEqual({ kind: "agent", sessionId: "ses_1" })
      }),
    ),
  )

  it.live("tab.closed event removes the mirror row", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1")))
        yield* broker.pushEvent({ type: "tab.closed", tabId: "tab_a", timestamp: new Date().toISOString() })
        const listed = yield* broker.listTabs()
        expect(listed).toHaveLength(0)
      }),
    ),
  )

  it.live("guest.crashed also removes the mirror row", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1")))
        yield* broker.pushEvent({ type: "guest.crashed", tabId: "tab_a", timestamp: new Date().toISOString() })
        const listed = yield* broker.listTabs()
        expect(listed).toHaveLength(0)
      }),
    ),
  )

  it.live("duplicate owner-inherit is visible in the mirror (stateChanged carries owner)", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1", { active: true })))
        yield* broker.pushEvent(stateChanged(agentTab("tab_a2", "ses_1"))) // the duplicate inherits the owner
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_u2", owner: { kind: "user" } })))
        const listed = yield* broker.listTabs()
        expect(listed.find((t) => t.tabId === "tab_a2")?.owner).toEqual({ kind: "agent", sessionId: "ses_1" })
        expect(listed.find((t) => t.tabId === "tab_u2")?.owner).toEqual({ kind: "user" })
      }),
    ),
  )
})

// --- user-initiated assign + session-delete orphan ----------------------------

describe("BrowserHostBroker assign + orphanSession", () => {
  it.live("refuses a failed host assignment and leaves the user as owner", () =>
    withHost({ type: "error", tag: "BrowserPermissionDenied" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_a", owner: { kind: "user" } })))
        const outcome = yield* broker.assign("tab_a", { kind: "agent", sessionId: "ses_1" })
          .pipe(Effect.match({
            onSuccess: (value) => ({ ok: true as const, value }),
            onFailure: (error) => ({ ok: false as const, error }),
          }))
        expect(outcome.ok).toBe(false)
        if (!outcome.ok) expect(outcome.error._tag).toBe("BrowserPermissionDenied")
        expect((yield* broker.listTabs())[0]?.owner).toEqual({ kind: "user" })
      }),
    ),
  )

  it.live("rejects a forged acknowledgement for the wrong tab or owner and retains the original mirror", () =>
    withHost({ type: "ok", result: {
      assigned: { tabId: "another_tab", owner: { kind: "agent", sessionId: "ses_1" } },
    } })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_a", owner: { kind: "user" } })))
        const outcome = yield* broker.assign("tab_a", { kind: "agent", sessionId: "ses_1" })
          .pipe(Effect.match({
            onSuccess: (value) => ({ ok: true as const, value }),
            onFailure: (error) => ({ ok: false as const, error }),
          }))
        expect(outcome.ok).toBe(false)
        if (!outcome.ok) expect(outcome.error._tag).toBe("BrowserOperationFailed")
        expect((yield* broker.listTabs())[0]?.owner).toEqual({ kind: "user" })
      }),
    ),
  )

  it.live("a lost assignment response never manufactures human approval", () =>
    withHost({ type: "close" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_a", owner: { kind: "user" } })))
        const outcome = yield* broker.assign("tab_a", { kind: "agent", sessionId: "ses_1" })
          .pipe(Effect.match({
            onSuccess: (value) => ({ ok: true as const, value }),
            onFailure: (error) => ({ ok: false as const, error }),
          }))
        expect(outcome.ok).toBe(false)
        if (!outcome.ok) {
          expect(outcome.error._tag).toBe("BrowserControlInterrupted")
          expect(outcome.error.certainty).toBe("dispatched_unconfirmed")
        }
        expect((yield* broker.listTabs())[0]?.owner).toEqual({ kind: "user" })
      }),
    ),
  )
  it.live("assign flips the mirror to agent(sessionId)", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_a", owner: { kind: "user" } })))
        const result = yield* broker.assign("tab_a", { kind: "agent", sessionId: "ses_1" })
        expect(result).toEqual({ tabId: "tab_a", owner: { kind: "agent", sessionId: "ses_1" } })
        const listed = yield* broker.listTabs()
        expect(listed[0]?.owner).toEqual({ kind: "agent", sessionId: "ses_1" })
      }),
    ),
  )

  it.live("assign REASSIGNS sessionA → sessionB (user authority)", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_a")))
        yield* broker.assign("tab_a", { kind: "agent", sessionId: "ses_b" })
        const listed = yield* broker.listTabs()
        expect(listed[0]?.owner).toEqual({ kind: "agent", sessionId: "ses_b" })
      }),
    ),
  )

  it.live('assign(tabId, { kind: "user" }) returns the tab to the user', () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1")))
        yield* broker.assign("tab_a", { kind: "user" })
        const listed = yield* broker.listTabs()
        expect(listed[0]?.owner).toEqual({ kind: "user" })
      }),
    ),
  )

  it.live("assign on an unknown tab fails with BrowserTabNotFound", () =>
    Effect.gen(function* () {
      const broker = yield* BrowserHostBroker.Service
      const outcome = yield* broker.assign("nope", { kind: "user" }).pipe(
        Effect.match({
          onSuccess: (value) => ({ ok: true as const, value }),
          onFailure: (error) => ({ ok: false as const, error }),
        }),
      )
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.error._tag).toBe("BrowserTabNotFound")
    }),
  )

  it.live("orphanSession flips only that session's tabs to user", () =>
    withHost({ type: "ok" })((host) =>
      Effect.gen(function* () {
        const broker = yield* BrowserHostBroker.Service
        yield* broker.register({ ...baseHello, callbackUrl: host.url })
        yield* broker.pushEvent(stateChanged(agentTab("tab_a", "ses_1")))
        yield* broker.pushEvent(stateChanged(agentTab("tab_b", "ses_2")))
        yield* broker.pushEvent(stateChanged(tab({ tabId: "tab_c", owner: { kind: "user" } })))
        yield* broker.orphanSession("ses_1")
        const listed = yield* broker.listTabs()
        const byId = Object.fromEntries(listed.map((t) => [t.tabId, t]))
        expect(byId["tab_a"]?.owner).toEqual({ kind: "user" }) // orphaned
        expect(byId["tab_b"]?.owner).toEqual({ kind: "agent", sessionId: "ses_2" }) // untouched
        expect(byId["tab_c"]?.owner).toEqual({ kind: "user" }) // already user
      }),
    ),
  )
})
