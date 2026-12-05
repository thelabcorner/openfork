import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { randomUUID } from "crypto"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BrowserHostBroker } from "@opencode-ai/core/browser/host-broker"
import { Global } from "@opencode-ai/core/global"
import { OxpBrowser } from "@/oxp/browser"
import { Parameters as BrowserParameters } from "@/oxp/browser"
import { OperationInput } from "@/browser/shared"
import { OxpConfig } from "@/oxp/config"
import { OxpError } from "@/oxp/error"
import { OxpResult } from "@/oxp/result"
import { OxpRoot } from "@/oxp/root"
import { testEffect } from "../lib/effect"

const suite = path.join(os.tmpdir(), `opencode-oxp-browser-${randomUUID()}`)
const configDir = path.join(suite, ".config")
const stateDir = path.join(suite, ".state")
const requests: BrowserHostBroker.BrokerRequestInput[] = []
/** Broker-detected post-forward failure injected by the certainty tests. */
let injected:
  | { readonly certainty: BrowserHostBroker.BrowserErrorCertainty; readonly tag: BrowserHostBroker.BrowserErrorTag }
  | undefined
let injectedStatus: unknown

const injectedFailure = (): Effect.Effect<BrowserHostBroker.BrokerResponse> =>
  Effect.succeed({
    ok: false as const,
    requestId: "browser-uncertain",
    elapsedMs: 1,
    error: {
      tag: injected?.tag ?? "BrowserControlInterrupted",
      message:
        injected?.tag === "BrowserHostUnavailable"
          ? "Host transport failure: socket closed"
          : "Browser control was interrupted",
      // The broker never marks a dispatched_unconfirmed failure retryable.
      retryable: injected?.certainty !== "dispatched_unconfirmed",
      ...(injected === undefined ? {} : { certainty: injected.certainty }),
    },
  })

const brokerLayer = Layer.succeed(
  BrowserHostBroker.Service,
  BrowserHostBroker.Service.of({
    register: () => Effect.die("browser test does not register hosts"),
    dispatch: (request) => {
      requests.push(request)
      if (injected !== undefined) return injectedFailure()
      if (request.operation.name === "status") {
        return Effect.succeed({
          ok: true as const,
          requestId: "browser-status",
          elapsedMs: 1,
          result: injectedStatus ?? {
            status: { connected: false, appearance: "system", recording: { active: false } },
            tabs: [],
          },
        })
      }
       if (request.operation.name === "webmcp_list") {
         return Effect.succeed({
           ok: true as const, requestId: "browser-webmcp-list", elapsedMs: 2,
           result: { webmcp: {
             tabId: "owned", documentId: "loader-1", url: "https://example.com",
             origin: "https://example.com", supported: true,
             tools: [{ name: "search", description: "Search website docs",
               signature: "wm1-12345678-10", inputSchema: { type: "object" } }],
             total: 1, truncated: false,
           } },
         })
       }
       if (request.operation.name === "webmcp_call") {
         return Effect.succeed({
           ok: true as const, requestId: "browser-webmcp-call", elapsedMs: 2,
           result: { webmcp: {
             tabId: "owned", documentId: "loader-1", url: "https://example.com",
             origin: "https://example.com", supported: true,
             status: "returned", output: "Found it", executionMayHaveOccurred: true,
           } },
         })
       }
       if (request.operation.name === "observe") {
        return Effect.succeed({
          ok: true as const, requestId: "browser-observe", elapsedMs: 2,
          result: { observation: {
            tabId: request.tabId ?? "owned", captureId: "capture-owned",
            startedAt: 100, endsAt: 400, active: false, stoppedReason: "user",
            events: [{ kind: "request", at: 200, method: "GET",
              url: "https://example.com/[path-redacted]", resourceType: "XHR", requestID: "1" }],
            count: 1, dropped: 0, truncated: false,
          } },
        })
      }
      if (request.operation.name === "release") {
        return Effect.succeed({
          ok: true as const, requestId: "browser-release", elapsedMs: 2,
          result: { released: { tabId: "owned", owner: { kind: "user" } } },
        })
      }
      if (request.operation.name === "screenshot") {
        return Effect.succeed({
          ok: true as const,
          requestId: "browser-screenshot",
          elapsedMs: 3,
          result: {
            screenshot: {
              tabId: "owned",
              url: "https://example.com",
              title: "Example",
              mime: "image/png",
              data: "aGVsbG8=",
              width: 800,
              height: 600,
              viewport: { width: 800, height: 600, dpr: 1, scrollX: 0, scrollY: 0 },
              capturedAt: 123,
            },
          },
        })
      }
      if (request.operation.name === "snapshot") {
        return Effect.succeed({
          ok: true as const,
          requestId: "browser-snapshot",
          elapsedMs: 3,
          result: {
            snapshot: {
              tabId: "owned",
              url: "https://example.com",
              snapshotVersion: 7,
              tree: [],
              elements: Array.from({ length: 90 }, (_, i) => ({
                ref: `e${i + 1}`,
                role: "button",
                name: `Button ${i + 1}`,
                selector: { kind: "id", value: `button-${i + 1}`, confidence: "high" },
                rect: { x: 0, y: 0, width: 10, height: 10 },
                center: { x: 5, y: 5 },
                state: { visible: true, enabled: true, checked: false, focused: false, readonly: false },
              })),
              text: "hello world ".repeat(600),
              truncated: false,
              count: 90,
              viewport: { width: 800, height: 600, dpr: 1, scrollX: 0, scrollY: 0 },
            },
          },
        })
      }
      if (request.operation.name === "visual_history") {
        return Effect.succeed({
          ok: true as const,
          requestId: "browser-history",
          elapsedMs: 2,
          result: { history: { root: ".snapeye", baselines: [], runs: [] } },
        })
      }
      return Effect.die(`unexpected browser operation ${request.operation.name}`)
    },
    abort: () => Effect.void,
    pushEvent: () => Effect.void,
    list: () => Effect.succeed([]),
    listTabs: () => Effect.succeed([]),
    assign: () => Effect.die("browser test does not assign tabs"),
    orphanSession: () => Effect.void,
  }),
)

const layer = AppNodeBuilder.build(LayerNode.group([OxpBrowser.node, OxpConfig.node, OxpRoot.node]), [
  [Global.node, Global.layerWith({ config: configDir, state: stateDir })],
  [BrowserHostBroker.node, brokerLayer],
])
const it = testEffect(layer)

beforeEach(async () => {
  requests.length = 0
  injected = undefined
  injectedStatus = undefined
  await fs.rm(suite, { recursive: true, force: true })
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })
})
afterAll(async () => fs.rm(suite, { recursive: true, force: true }))

describe("OxpBrowser", () => {
  test("all 34 browser leaf operations carry authored AX guidance with canonical input contracts", () => {
    const rendered = JSON.stringify(Schema.toJsonSchemaDocument(BrowserParameters).schema)
    expect(Object.keys(OperationInput)).toHaveLength(34)
    const schema = Schema.toJsonSchemaDocument(BrowserParameters).schema as {
      anyOf: Array<{ properties?: { operation?: { enum?: string[] }; args?: { properties?: { lane?: { anyOf?: Array<{ enum?: string[] }> } } } } }>
    }
    const open = schema.anyOf.find((branch) => branch.properties?.operation?.enum?.includes("open"))
    expect(open?.properties?.args?.properties?.lane?.anyOf?.[0]?.enum).toEqual(["auto", "chrome", "webview"])
    const discovery = schema.anyOf.find((branch) => branch.properties?.operation?.enum?.includes("status"))
    expect(JSON.stringify(discovery?.properties?.args)).toContain("includeUserTabs")
    expect(JSON.stringify(discovery?.properties?.args)).toContain("listed automatically")
    expect(JSON.stringify(discovery?.properties?.args)).toContain("Pass false")
    expect(JSON.stringify(discovery?.properties?.args)).toContain("AUTOMATICALLY")
    for (const operation of ["navigate", "click", "type", "press", "scroll", "evaluate", "wait_for"]) {
      const branch = schema.anyOf.find((item) => item.properties?.operation?.enum?.includes(operation))
      expect(JSON.stringify(branch?.properties?.args)).toContain('"tabId"')
    }
    for (const phrase of [
      "A live Desktop host is required",
      "snapshotVersion",
      "an MCP image",
      "foreign agents",
      "approved rootID",
      "page JavaScript",
      "temporarily detaches",
    ])
      expect(rendered).toContain(phrase)
  })

  it.live("WebMCP list/call preserves external OXP ownership, document signature, and mutation classification", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const browser = yield* OxpBrowser.Service
    yield* config.setEnabled(true)
    const grant = yield* config.setGrant({ browser: true })
    const discovery = yield* browser.execute({
      operation: "webmcp_list", args: { tabId: "owned" },
    }, "parent-digest-one")
    expect(discovery.structured).toMatchObject({ webmcp: {
      tabId: "owned", documentId: "loader-1", tools: [{ name: "search" }],
    } })
    expect(discovery.mutation).toEqual({ attempted: false, committed: true })
    const invocation = yield* browser.execute({
      operation: "webmcp_call",
      args: { tabId: "owned", documentId: "loader-1", name: "search",
        signature: "wm1-12345678-10", input: { query: "WebMCP" } },
    }, "parent-digest-one")
    expect(invocation.structured).toMatchObject({ webmcp: {
      status: "returned", executionMayHaveOccurred: true, output: "Found it",
    } })
    expect(invocation.mutation).toEqual({ attempted: true, committed: true })
    expect(requests.map(x => x.operation.name)).toEqual(["webmcp_list", "webmcp_call"])
    expect(requests.every(x => x.principal?.kind === "external" && x.sessionId === undefined)).toBe(true)
    expect(requests[1]?.principal).toEqual({
      kind: "external", principalId: "oxp:" + grant.connector.id + ":parent-digest-one",
    })
  }))

  it.live(
    "scopes host-wide status and active-guest detail to the calling external principal",
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const browser = yield* OxpBrowser.Service
      yield* config.setEnabled(true)
      const granted = yield* config.setGrant({ browser: true })
      const principalId = `oxp:${granted.connector.id}:parent-digest-one`
      injectedStatus = {
        status: {
          connected: true,
          host: { hostId: "desktop", protocolVersion: 3, hostEpoch: 1 },
          guest: {
            windowId: "win",
            state: "attached",
            activeTab: {
              tabId: "private",
              url: "https://sensitive.example/secret",
              title: "Private page",
              readyState: "Success",
              viewport: { width: 800, height: 600, dpr: 1, scrollX: 0, scrollY: 0 },
            },
          },
          appearance: "system",
          recording: { active: true, recordingId: "private-rec" },
        },
        tabs: [
          {
            tabId: "mine",
            url: "https://example.com",
            title: "Mine",
            active: false,
            owner: { kind: "external", principalId },
            muted: false,
          },
          {
            tabId: "private",
            url: "https://sensitive.example/secret",
            title: "Private page",
            active: true,
            owner: { kind: "user" },
            muted: false,
          },
          {
            tabId: "other",
            url: "https://other.example",
            title: "Other",
            active: false,
            owner: { kind: "external", principalId: "oxp:other" },
            muted: false,
          },
        ],
        chrome: {
          attached: true,
          activeTabId: "chrome-private",
          url: "https://chrome-private.example",
          tabs: [{ tabId: "chrome-private", url: "https://chrome-private.example", title: "Private Chrome" }],
        },
      }
      const result = yield* browser.execute({ operation: "status", args: {} }, "parent-digest-one")
      expect((result.structured as { tabs: Array<{ tabId: string }> }).tabs.map((tab) => tab.tabId)).toEqual(["mine", "private"])
      expect(result.structured).toMatchObject({
        discovery: { userTabCount: 1, userTabsListed: 1, remaining: 0 },
      })
      expect(result.output).toContain('"url":"https://sensitive.example"')
      expect(result.output).not.toContain("sensitive.example/secret")
      expect(result.output).toContain("browser.claim")
      expect(result.output).not.toContain("private-rec")
      expect(result.output).not.toContain("other.example")
      expect(result.output).not.toContain("chrome-private.example")
      // Canonical status retains only extension connectivity, never Chrome's
      // host-global active URL or another principal's tab list.
      expect((result.structured as { chrome: unknown }).chrome).toEqual({ attached: true, activeTabId: null, url: null, tabs: [] })
      expect(result.output).toContain('"state":"detached"')
      expect(result.output).toContain('"active":false')

      // Explicit false is a narrow opt-out, not a required discovery switch.
      // It does not affect the other agents' privacy or grant tab control.
      const discover = yield* browser.execute({
        operation: "status", args: { includeUserTabs: false },
      }, "parent-digest-one")
      const visible = discover.structured as {
        tabs: Array<{ tabId: string; title: string; url: string; owner: { kind: string } }>
        discovery: { userTabCount: number; userTabsListed: number }
      }
      expect(visible.tabs.map((tab) => tab.tabId)).toEqual(["mine"])
      expect(visible.discovery).toMatchObject({ userTabCount: 1, userTabsListed: 0 })
      expect(discover.output).not.toContain("sensitive.example")
      expect(discover.output).not.toContain("sensitive.example/secret")
      expect(discover.output).not.toContain("private-rec")
      expect(discover.output).not.toContain("other.example")
      expect(discover.output).not.toContain("chrome-private.example")
      expect(discover.output).toContain("explicitly claim")
      expect(requests.map((request) => request.operation.name)).toEqual(["status", "status"])
      expect(requests.every((request) => request.principal?.kind === "external")).toBe(true)
    }),
  )

  it.live(
    "returns screenshot pixels as MCP image content rather than base64 JSON",
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const browser = yield* OxpBrowser.Service
      yield* config.setEnabled(true)
      yield* config.setGrant({ browser: true })
      const result = yield* browser.execute({ operation: "screenshot", args: { format: "png" } }, "parent-digest-one")
      expect(result.mediaContent).toEqual([{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }])
      expect(result.output).toContain("800x600")
      expect(JSON.stringify(result.structured)).not.toContain("aGVsbG8=")
      expect(result.output).not.toContain("aGVsbG8=")
      expect(result.mutation).toEqual({ attempted: false, committed: true })
    }),
  )

  it.live("routes owner-to-user release under the existing external principal without a synthetic Session", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const browser = yield* OxpBrowser.Service
    yield* config.setEnabled(true)
    const grant = yield* config.setGrant({ browser: true })
    const result = yield* browser.execute({
      operation: "release", args: { tabId: "owned" },
    }, "parent-digest-one")
    expect(result.structured).toMatchObject({ released: { tabId: "owned", owner: { kind: "user" } } })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.operation.name).toBe("release")
    expect(requests[0]?.principal).toEqual({
      kind: "external", principalId: `oxp:${grant.connector.id}:parent-digest-one`,
    })
    expect(requests[0]?.sessionId).toBeUndefined()
  }))

  it.live("executes sanitized browser observation under the existing OXP external principal", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const browser = yield* OxpBrowser.Service
    yield* config.setEnabled(true)
    const grant = yield* config.setGrant({ browser: true })
    const result = yield* browser.execute({
      operation: "observe", args: { action: "status", captureId: "capture-owned" },
    }, "parent-digest-one")
    expect(result.structured).toMatchObject({ observation: { tabId: "owned", count: 1, active: false } })
    expect(result.output).not.toContain("token=")
    expect(requests).toHaveLength(1)
    expect(requests[0]?.operation.name).toBe("observe")
    expect(requests[0]?.principal).toEqual({
      kind: "external", principalId: `oxp:${grant.connector.id}:parent-digest-one`,
    })
  }))

  it.live(
    "summarizes large snapshots while retaining their full typed element list",
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const browser = yield* OxpBrowser.Service
      yield* config.setEnabled(true)
      yield* config.setGrant({ browser: true })
      const result = yield* browser.execute({ operation: "snapshot", args: { maxDepth: 4 } }, "parent-digest-one")
      expect(result.output).toContain("Browser snapshot v7 tab=owned")
      expect(result.output).toContain("e1 [button]")
      expect(result.output).toContain("e80 [button]")
      expect(result.output).not.toContain("e81 [button]")
      expect(result.output).toContain("Element list is truncated")
      expect(result.output).toContain("snapshotVersion")
      expect(result.output.length).toBeLessThan(7_000)
      expect((result.structured as { snapshot: { elements: unknown[] } }).snapshot.elements).toHaveLength(90)
      expect(result.metadata).toMatchObject({ operation: "snapshot", summaryElementsShown: 80, summaryTruncated: true })
    }),
  )

  it.live(
    "is default-off and dispatches with an external connector principal rather than a fake Session",
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const browser = yield* OxpBrowser.Service
      yield* config.setEnabled(true)

      const denied = yield* browser.execute({ operation: "status", args: {} }).pipe(Effect.flip)
      expect(denied._tag).toBe("OXP_AUTH_DENIED")
      expect(requests).toHaveLength(0)

      const granted = yield* config.setGrant({ browser: true })
      const missingParent = yield* browser.execute({ operation: "status", args: {} }).pipe(Effect.flip)
      expect(missingParent._tag).toBe("OXP_AUTH_DENIED")
      expect(requests).toHaveLength(0)

      const result = yield* browser.execute({ operation: "status", args: {} }, "parent-digest-one")
      expect(result.structured).toMatchObject({ status: { connected: false }, tabs: [] })
      expect(requests).toHaveLength(1)
      expect(requests[0]?.sessionId).toBeUndefined()
      expect(requests[0]?.messageId).toBeUndefined()
      expect(requests[0]?.principal).toEqual({
        kind: "external",
        principalId: `oxp:${granted.connector.id}:parent-digest-one`,
      })
      expect(requests[0]?.directory).toBeUndefined()
    }),
  )

  it.live(
    "binds SnapEye project operations to an explicit approved root",
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const browser = yield* OxpBrowser.Service
      const rootDir = path.join(suite, "workspace")
      yield* Effect.promise(() => fs.mkdir(rootDir))
      const root = yield* roots.approve(rootDir)
      yield* config.setEnabled(true)
      yield* config.setGrant({ browser: true })

      const result = yield* browser.execute(
        { operation: "visual_history", rootID: root.id, args: {} },
        "parent-digest-one",
      )
      expect(result.structured).toEqual({ history: { root: ".snapeye", baselines: [], runs: [] } })
      expect(requests).toHaveLength(1)
      expect(requests[0]?.directory).toBeTruthy()
      expect(path.basename(requests[0]?.directory ?? "")).toBe("workspace")
      expect(requests[0]?.principal?.kind).toBe("external")
    }),
  )
})

// The browser host is an external effect boundary. When the broker cannot
// confirm the outcome of an envelope it already dispatched, a MUTATING OXP
// browser call must land on the existing ambiguous-external-result contract —
// which `OxpResult.projectError` projects as retryable:false — instead of an
// ordinary retryable dependency failure that invites a duplicate mutation.
//
// Certainty only decides WHETHER the failure is ambiguous. It must not be used
// to launder an interruption/supersession into an automatic retry, so the
// retryability of a non-ambiguous failure still follows its error tag.
describe("OxpBrowser dispatch certainty", () => {
  const authorized = Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const browser = yield* OxpBrowser.Service
    yield* config.setEnabled(true)
    yield* config.setGrant({ browser: true })
    return browser
  })

  const failClick = (browser: OxpBrowser.Interface) =>
    browser
      .execute({ operation: "click", args: { target: { ref: "e1", snapshotVersion: 1 } } }, "parent-digest-one")
      .pipe(Effect.flip)

  const failStatus = (browser: OxpBrowser.Interface) =>
    browser.execute({ operation: "status", args: {} }, "parent-digest-one").pipe(Effect.flip)

  it.live("transport loss on a MUTATION becomes ambiguous and non-retryable", () =>
    Effect.gen(function* () {
      const browser = yield* authorized
      injected = { certainty: "dispatched_unconfirmed", tag: "BrowserHostUnavailable" }

      const error = yield* failClick(browser)
      expect(error._tag).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
      // OXP ambiguity is never automatically retryable, and recovery is by
      // inspecting browser state rather than replaying the mutation.
      expect(OxpResult.projectError(error).retryable).toBe(false)
      const detail = OxpError.boundDetail(error.detail)
      expect(detail).toContain("browser.click")
      expect(detail).toContain("before replaying")
    }),
  )

  it.live("transport loss on a READ-ONLY operation stays safely repeatable", () =>
    Effect.gen(function* () {
      const browser = yield* authorized
      injected = { certainty: "dispatched_unconfirmed", tag: "BrowserHostUnavailable" }

      const error = yield* failStatus(browser)
      // status carries no external effect, so the same lost outcome must not be
      // escalated into an ambiguity the caller would refuse to retry.
      expect(error._tag).toBe("OXP_DEPENDENCY_UNAVAILABLE")
      expect(OxpResult.projectError(error).retryable).toBe(true)
    }),
  )

  it.live("a mid-flight INTERRUPTION of a mutation is ambiguous, and cancellation is never made auto-retryable", () =>
    Effect.gen(function* () {
      const browser = yield* authorized
      injected = { certainty: "dispatched_unconfirmed", tag: "BrowserControlInterrupted" }

      const error = yield* failClick(browser)
      expect(error._tag).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
      expect(OxpResult.projectError(error).retryable).toBe(false)

      // The same interruption on a READ-ONLY op stays a cancellation, and the
      // non-ambiguous path must NOT convert that into an automatic retry.
      const readOnly = yield* failStatus(browser)
      expect(readOnly._tag).toBe("OXP_CANCELLED")
      expect(OxpResult.projectError(readOnly).retryable).toBe(false)
    }),
  )

  it.live("a provably pre-dispatch failure is never escalated to ambiguity", () =>
    Effect.gen(function* () {
      const browser = yield* authorized
      injected = { certainty: "not_dispatched", tag: "BrowserHostUnavailable" }

      const error = yield* failClick(browser)
      // Nothing reached the host, so the ordinary retryable dependency failure
      // is correct and no inspect-before-replay ceremony is warranted.
      expect(error._tag).toBe("OXP_DEPENDENCY_UNAVAILABLE")
      expect(OxpResult.projectError(error).retryable).toBe(true)
    }),
  )
})

describe("OxpBrowser first-party batch execution", () => {
  const authorized = Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const browser = yield* OxpBrowser.Service
    yield* config.setEnabled(true)
    yield* config.setGrant({ browser: true })
    return browser
  })

  it.live("executes sequential leaves under one explicit tab and external principal; assertion stops further work", () =>
    Effect.gen(function* () {
      const browser = yield* authorized
      const result = yield* browser.execute({
        operation: "batch",
        args: {
          tabId: "owned",
          steps: [
            { operation: "status", args: {} },
            { operation: "status", args: {}, assertTextContains: "never-observed-assertion" },
            { operation: "status", args: {} },
          ],
        },
      }, "parent-digest-one")
      expect((result.structured as { complete: boolean }).complete).toBe(false)
      expect((result.structured as { receipts: unknown[] }).receipts).toHaveLength(2)
      expect(requests).toHaveLength(2)
      expect(requests.every((request) => request.tabId === "owned")).toBe(true)
      expect(requests[0]?.principal).toEqual(requests[1]?.principal)
      expect(requests[0]?.sessionId).toBeUndefined()
      expect(requests.map((request) => request.operation.name)).toEqual(["status", "status"])
    }),
  )

  it.live("rejects JS-expression waits and attempts to change tabs without dispatching", () =>
    Effect.gen(function* () {
      const browser = yield* authorized
      for (const steps of [
        [{ operation: "wait_for" as const, args: { condition: { type: "expression", script: "fetch('/secret')" } } }],
        [{ operation: "status" as const, args: { tabId: "different-owner-tab" } }],
      ]) {
        const error = yield* browser.execute({
          operation: "batch", args: { tabId: "owned", steps },
        }, "parent-digest-one").pipe(Effect.flip)
        expect(error._tag).toBe("OXP_INVALID_ARGUMENT")
        expect(requests).toHaveLength(0)
      }
    }),
  )

  it.live("propagates a lost mutating leaf outcome as non-retryable ambiguity without replay", () =>
    Effect.gen(function* () {
      const browser = yield* authorized
      injected = { certainty: "dispatched_unconfirmed", tag: "BrowserHostUnavailable" }
      const failure = yield* browser.execute({
        operation: "batch", args: {
          tabId: "owned",
          steps: [
            { operation: "click", args: { target: { x: 10, y: 10 } } },
            { operation: "status", args: {} },
          ],
        },
      }, "parent-digest-one").pipe(Effect.flip)
      expect(failure._tag).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
      expect(OxpResult.projectError(failure).retryable).toBe(false)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.operation.name).toBe("click")
    }),
  )
})
