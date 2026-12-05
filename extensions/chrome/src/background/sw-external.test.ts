import { describe, expect, test, mock } from "bun:test"
import { Schema } from "effect"
import { SnapshotOutput, ScreenshotOutput, QueryOutput, WebMcpListOutput, WebMcpCallOutput } from "../../../../packages/protocol/src/groups/browser"
import * as targeting from "../../../../packages/desktop/src/main/browser/scripts-resolve"
import * as profiler from "../../../../packages/desktop/src/main/browser/scripts-profiler"

// The extension bundles these workspace-only aliases using build.ts. Unit
// tests import the unbundled SW, so provide their exact pure source modules.
mock.module("@opencode-ai/browser-targeting", () => targeting)
mock.module("@opencode-ai/browser-profiler", () => profiler)

const makeEvent = () => {
  const listeners: Array<(...args: any[]) => any> = []
  return {
    listeners,
    addListener(fn: (...args: any[]) => any) {
      listeners.push(fn)
    },
    removeListener(fn: (...args: any[]) => any) {
      const i = listeners.indexOf(fn)
      if (i >= 0) listeners.splice(i, 1)
    },
  }
}

const inbound = makeEvent()
const external = makeEvent()
const nativeMessages = makeEvent()
const nativeDisconnect = makeEvent()
const nativeOutbox: unknown[] = []
const sessionStorage = new Map<string, unknown>()
const localStorage = new Map<string, unknown>()
const createdTabOptions: Array<{ url: string; active: boolean }> = []
const tabGroupCalls: Array<{ tabIds: number; groupId?: number }> = []
const fakeGroups = new Map<number, { id: number; windowId: number; title: string }>()
let nextGroupId = 80
let failCapture = false
let screenshotData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII="
const screenshotEvents: string[] = []
let capturedActiveTab = 0
let typingAccepted = false
let lastDebugTab = -1
const cdpCommands: Array<{ method: string; params: Record<string, unknown> }> = []
const scriptingCalls: Array<{ target: unknown; world?: string; func?: Function; args?: unknown[] }> = []
let evaluationFixture: unknown = null
let webMcpFixture: unknown = null
let waitFixture = false
let scrollFixture: unknown = null
let pressAccepted = true
let clickAccepted = true
let frameLoaderID = "loader-fixture"
let currentDOMIdentity = "n1"
const tab = {
  id: 12,
  windowId: 1,
  title: "Existing Chrome",
  url: "https://example.com",
  status: "complete",
  width: 900,
  height: 700,
  active: true,
}

const chromeMock = {
  runtime: {
    id: "test-extension",
    lastError: undefined,
    getManifest: () => ({ version: "0.1.1" }),
    connectNative: () => ({
      onMessage: nativeMessages,
      onDisconnect: nativeDisconnect,
      postMessage: (message: unknown) => nativeOutbox.push(message),
      disconnect: () => undefined,
    }),
    onInstalled: makeEvent(),
    onStartup: makeEvent(),
    onMessage: inbound,
    onMessageExternal: external,
  },
  storage: { session: {
    get: async (key: string | null) => key === null ? Object.fromEntries(sessionStorage) :
      sessionStorage.has(key) ? { [key]: sessionStorage.get(key) } : {},
    set: async (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) sessionStorage.set(key, value)
    },
    remove: async (key: string) => { sessionStorage.delete(key) },
  }, local: {
    get: async (key: string) => localStorage.has(key) ? { [key]: localStorage.get(key) } : {},
    set: async (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) localStorage.set(key, value)
    },
    remove: async (key: string) => { localStorage.delete(key) },
  } },
  tabs: {
    query: async () => [tab],
    get: async (_id: number) => tab,
    create: async (options: { url: string; active: boolean }) => {
      createdTabOptions.push(options)
      return { ...tab, id: 12 + createdTabOptions.length, url: options.url, active: options.active }
    },
    group: async (options: { tabIds: number; groupId?: number }) => {
      tabGroupCalls.push(options)
      if (options.groupId !== undefined) {
        if (!fakeGroups.has(options.groupId)) throw new Error("group not found")
        return options.groupId
      }
      const id = ++nextGroupId
      fakeGroups.set(id, { id, windowId: 1, title: "" })
      return id
    },
    update: async () => tab,
    remove: async () => undefined,
    sendMessage: async (_id: number, message: { type: string }) => {
      screenshotEvents.push(message.type)
      return { ok: true }
    },
    onActivated: makeEvent(),
    onUpdated: makeEvent(),
    onRemoved: makeEvent(),
    captureVisibleTab: async () => {
      capturedActiveTab++
      return "data:image/png;base64,WRONGTAB"
    },
  },
  debugger: {
    onDetach: makeEvent(),
    onEvent: makeEvent(),
    attach: (_target: unknown, _version: string, callback: () => void) => callback(),
    detach: (_target: unknown, callback: () => void) => callback(),
    sendCommand: (target: { tabId: number }, method: string, params: any, callback: (value: unknown) => void) => {
      lastDebugTab = target.tabId
      cdpCommands.push({ method, params })
      if (method === "Page.getFrameTree")
        return callback({ frameTree: { frame: { id: "top-frame", loaderId: frameLoaderID, url: tab.url } } })
      if (method === "Accessibility.getFullAXTree")
        return callback({
          nodes: [
            { nodeId: "root", role: { value: "RootWebArea" }, name: { value: "Test Page" }, childIds: ["button"] },
            { nodeId: "button", role: { value: "button" }, name: { value: "Submit" }, childIds: [] },
          ],
        })
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression)
        if (expression.includes("__openfork_click_receipt_") && expression.includes("const count = state.count()"))
          return callback({ result: { value: clickAccepted ? { ok: true, count: 1 }
            : { ok: false, reason: "trusted-click-not-observed", count: 0 } } })
        if (expression.includes("__openfork_click_receipt_") && expression.includes("const x = "))
          return callback({ result: { value: { ok: true } } })
        if (expression.includes("__openfork_click_receipt_") && expression.includes("state.document.removeEventListener"))
          return callback({ result: { value: true } })
        if (expression.includes("__openfork_key_receipt_") && expression.includes("const matches = receipt.observed.filter"))
          return callback({ result: { value: pressAccepted ? { ok: true, matched: 1, observed: 1 }
            : { ok: false, reason: "native-keydown-not-observed", matched: 0, observed: 0 } } })
        if (expression.includes("__openfork_key_receipt_") && expression.includes("const observed = []"))
          return callback({ result: { value: { ok: true } } })
        if (expression.includes("__openfork_key_receipt_") && expression.includes("receipt.document.removeEventListener"))
          return callback({ result: { value: true } })
        if (expression.includes("const matches = document.querySelectorAll") && expression.includes("valid: true"))
          return callback({ result: { value: { valid: true, x: 15, y: 15, identity: currentDOMIdentity } } })
        if (expression.includes("const wanted =") && expression.includes("const scrollable ="))
          return callback({ result: { value: scrollFixture } })
        if (expression.includes("const state = window[key]") && expression.includes("__openfork_type_receipt_"))
          return callback({ result: { value: typingAccepted
            ? { ok: true, start: 4, end: 4, inputEvents: 1, trustedEvents: 1 }
            : { ok: false, reason: "native-edit-not-observed" } } })
        if (expression.includes("const r = window[") && expression.includes("__openfork_type_receipt_"))
          return callback({ result: { value: typingAccepted } })
        if (expression.includes("const el =") && expression.includes("__openfork_type_receipt_"))
          return callback({ result: { value: { ok: typingAccepted, beforeLength: 0 } } })
        if (expression.includes("const matchesState ="))
          return callback({ result: { value: { satisfied: waitFixture } } })
        if (expression.includes("inPageWebMcp"))
          return callback({ result: { value: webMcpFixture } })
        if (expression.includes("const fn = (") || expression === "evaluation-fixture")
          return callback({ result: { value: evaluationFixture } })
        if (expression.includes("const nodes =") && expression.includes("const out = []")) {
          expect(expression).toContain('"Submit"')
          return callback({
            result: {
              value: {
                matches: [
                  {
                    rect: { x: 5, y: 5, width: 20, height: 20 },
                    center: { x: 15, y: 15 },
                    role: "button",
                    name: "Submit",
                    selector: { kind: "id", value: "#submit", confidence: "high" },
                    visibility: "visible",
                    display: "block",
                    position: "static",
                    text: "Submit",
                  },
                ],
                count: 1,
                truncated: false,
              },
            },
          })
        }
        if (expression.includes("getBoundingClientRect()") && expression.includes("elements")) {
          return callback({
            result: {
              value: {
                url: tab.url,
                text: "Chrome page",
                count: 1,
                truncated: false,
                elements: [
                  {
                    ref: "e1",
                    identity: "n1",
                    role: "button",
                    name: "Submit",
                    selector: { kind: "id", value: "#submit", confidence: "high" },
                    rect: { x: 5, y: 5, width: 20, height: 20 },
                    center: { x: 15, y: 15 },
                    state: { visible: true, enabled: true, checked: false, focused: false, readonly: false },
                  },
                ],
                viewport: { width: 900, height: 700, dpr: 1, scrollX: 0, scrollY: 0 },
              },
            },
          })
        }
        if (expression.includes("document.activeElement"))
          return callback({ result: { value: typingAccepted ? { ok: true, start: 4, end: 4 } : { ok: false } } })
        if (expression.includes("innerWidth"))
          return callback({ result: { value: { width: 900, height: 700, dpr: 1, scrollX: 0, scrollY: 0 } } })
        return callback({ result: { value: null } })
      }
      if (method === "Page.captureScreenshot") {
        screenshotEvents.push("capture")
        if (failCapture) throw new Error("CDP screenshot failed")
        return callback({ data: screenshotData })
      }
      return callback({})
    },
  },
  scripting: { executeScript: async (options: any) => {
    scriptingCalls.push(options)
    if (options.world === "MAIN" && options.func?.name === "inPageWebMcp")
      return [{ frameId: 0, documentId: frameLoaderID, result: webMcpFixture }]
    if (options.world === "ISOLATED" && options.target?.frameIds?.[0] === 0)
      return [{ frameId: 0, documentId: frameLoaderID, result: true }]
    return [{ result: [] }]
  } },
  tabGroups: {
    get: async (id: number) => {
      const group = fakeGroups.get(id)
      if (!group) throw new Error("group not found")
      return group
    },
    update: async (id: number, values: { title?: string; color?: string }) => {
      const group = fakeGroups.get(id)
      if (!group) throw new Error("group not found")
      if (values.title) group.title = values.title
    },
  },
} as any

Object.assign(globalThis, { chrome: chromeMock })
const { dispatchOperation, abortBrokerRequest, handleBrokerRequest, getDebuggerManager, toBrokerErrorBody } = await import("./sw")

const externalRequest = {
  requestId: "r-external",
  windowId: "w",
  principal: { kind: "external", principalId: "oxp:connector:conversation" },
  timeoutMs: 15_000,
  operation: { name: "snapshot", input: {} },
}

describe("real MV3 service worker Chrome/OXP boundary", () => {
  test("external OXP Chrome open and claim preserve caller identity, no native Session ID", async () => {
    const created = await dispatchOperation({
      ...externalRequest,
      operation: { name: "open", input: { url: tab.url, newTab: true } },
    })
    expect(created.opened.owner).toEqual({ kind: "external", principalId: "oxp:connector:conversation" })
    const claimed = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "claim", input: { tabId: "12" } },
    })
    expect(claimed.claimed.owner).toEqual({ kind: "external", principalId: "oxp:connector:conversation" })
  })

  test("new OXP Chrome tabs stay in the background, share a named group, and require human opt-in for focus", async () => {
    const base = createdTabOptions.length
    const existingGroupCount = fakeGroups.size
    const operation = { name: "open", input: { url: "https://docs.example.com", newTab: true, groupName: "Research", activate: true } }
    await dispatchOperation({ ...externalRequest, operation })
    await dispatchOperation({ ...externalRequest, operation })
    expect(createdTabOptions.slice(base).map((options) => options.active)).toEqual([false, false])
    expect(fakeGroups.size).toBe(existingGroupCount)
    expect(tabGroupCalls.at(-1)?.groupId).toBeDefined()
    expect([...fakeGroups.values()].some((group) => group.title === "Research")).toBe(true)

    localStorage.set("allowAgentTabForeground", true)
    await dispatchOperation({ ...externalRequest, operation })
    expect(createdTabOptions.at(-1)?.active).toBe(true)
    localStorage.delete("allowAgentTabForeground")

    const groupsBeforeSecondPrincipal = fakeGroups.size
    await dispatchOperation({
      ...externalRequest,
      principal: { kind: "external", principalId: "oxp:another-conversation" },
      operation: { name: "open", input: { url: "https://other.example", newTab: true, groupName: "Research" } },
    })
    expect(fakeGroups.size).toBe(groupsBeforeSecondPrincipal + 1)
    expect(createdTabOptions.at(-1)?.active).toBe(false)
  })

  test("Chrome accepts only broker-originated exact-tab human assignment, including external principals", async () => {
    await getDebuggerManager().attach(12)
    expect(getDebuggerManager().isAttached(12)).toBe(true)
    const control = {
      requestId: "broker-human-control",
      windowId: "w", tabId: "12",
      control: { kind: "user-assignment" },
      timeoutMs: 3000,
      operation: { name: "set_tab_owner", input: {
        tabId: "12", owner: { kind: "external", principalId: "ofxp:peer" },
      } },
    }
    const assigned = await dispatchOperation(control)
    expect(assigned).toEqual({ assigned: {
      tabId: "12", owner: { kind: "external", principalId: "ofxp:peer" },
    } })
    expect(getDebuggerManager().isAttached(12)).toBe(false)
    await expect(dispatchOperation({
      ...externalRequest, tabId: "12", operation: control.operation,
    })).rejects.toThrow("valid owner")
    await expect(dispatchOperation({ ...control, tabId: "13" }))
      .rejects.toThrow("Invalid browser control principal")
  })

  test("Chrome CDP snapshots return the canonical bounded accessibility tree, not raw AX nodes", async () => {
    const result = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "snapshot", input: { maxDepth: 3 } },
    })
    expect(result.snapshot.tree).toMatchObject([
      { role: "RootWebArea", name: "Test Page", children: [{ role: "button", name: "Submit" }] },
    ])
    expect(result.snapshot.tree[0]).not.toHaveProperty("nodeId")
    expect(result.snapshot.elements[0].ref).toBe("e1")
    expect(Schema.decodeUnknownSync(SnapshotOutput)(result).snapshot.elements).toHaveLength(1)
    expect(lastDebugTab).toBe(12)
  })

  test("non-CSS Chrome queries use the canonical locator matcher, not querySelectorAll on literal text", async () => {
    const result = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "query", input: { target: { type: "text", value: "Submit" }, maxResults: 5 } },
    })
    expect(Schema.decodeUnknownSync(QueryOutput)(result).queried).toMatchObject({
      count: 1,
      truncated: false,
      matches: [{ role: "button", name: "Submit" }],
    })
  })

  test("CDP screenshot failure never captures a different active Chrome tab", async () => {
    failCapture = true
    capturedActiveTab = 0
    screenshotEvents.length = 0
    await expect(
      dispatchOperation({ ...externalRequest, tabId: "12", operation: { name: "screenshot", input: {} } }),
    ).rejects.toThrow("CDP screenshot failed")
    expect(capturedActiveTab).toBe(0)
    expect(screenshotEvents).toEqual(["opencode:hide", "capture", "opencode:show"])
    failCapture = false
    const screenshot = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "screenshot", input: {} },
    })
    expect(Schema.decodeUnknownSync(ScreenshotOutput)(screenshot).screenshot.width).toBe(900)
  })

  test("Chrome screenshots clamp JPEG quality, omit PNG quality, and reject invalid image bytes", async () => {
    const png = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "screenshot", input: { format: "png", quality: 12 } },
    })
    expect(Schema.decodeUnknownSync(ScreenshotOutput)(png).screenshot.mime).toBe("image/png")
    expect(cdpCommands.filter((cmd) => cmd.method === "Page.captureScreenshot").at(-1)?.params).not.toHaveProperty("quality")

    screenshotData = "/9j/2Q=="
    for (const [quality, expected] of [[0, 1], [35, 35], [200, 100]] as const) {
      await dispatchOperation({
        ...externalRequest, tabId: "12",
        operation: { name: "screenshot", input: { format: "jpeg", quality } },
      })
      expect(cdpCommands.filter((cmd) => cmd.method === "Page.captureScreenshot").at(-1)?.params.quality).toBe(expected)
    }

    screenshotData = "aGVsbG8="
    screenshotEvents.length = 0
    await expect(dispatchOperation({
      ...externalRequest, tabId: "12", operation: { name: "screenshot", input: {} },
    })).rejects.toThrow("invalid image data")
    expect(screenshotEvents).toEqual(["opencode:hide", "capture", "opencode:show"])
    screenshotData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII="
  })

  test("typing fails when Chrome page has no editable target and succeeds only after page confirmation", async () => {
    typingAccepted = false
    await expect(
      dispatchOperation({ ...externalRequest, tabId: "12", operation: { name: "type", input: { text: "hello" } } }),
    ).rejects.toMatchObject({ tag: "BrowserTargetNotFound" })
    typingAccepted = true
    const result = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "type", input: { text: "hello" } },
    })
    expect(result.typed.caret).toEqual({ selectionStart: 4, selectionEnd: 4 })
    expect(cdpCommands.some((cmd) => cmd.method === "Input.insertText" && cmd.params.text === "hello")).toBe(true)
  })

  test("Chrome click dispatches Ctrl+Shift modifiers to the actual CDP mouse events", async () => {
    cdpCommands.length = 0
    await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "click", input: { target: { x: 15, y: 15 }, modifiers: ["ctrl", "shift"] } },
    })
    const events = cdpCommands.filter((cmd) =>
      cmd.method === "Input.dispatchMouseEvent" && ["mousePressed", "mouseReleased"].includes(String(cmd.params.type)))
    expect(events).toHaveLength(2)
    expect(events.map((event) => event.params.modifiers)).toEqual([10, 10])
    expect(events[0]!.params).toMatchObject({ x: 15, y: 15, button: "left" })
  })

  test("Chrome click does not report success unless the browser dispatch created a trusted page event", async () => {
    cdpCommands.length = 0
    clickAccepted = false
    try {
      await expect(dispatchOperation({
        ...externalRequest, tabId: "12",
        operation: { name: "click", input: { target: { x: 15, y: 15 } } },
      })).rejects.toMatchObject({ tag: "BrowserOperationFailed", retryable: false })
      expect(cdpCommands.filter((x) => x.method === "Input.dispatchMouseEvent" && x.params.type === "mouseReleased")).toHaveLength(1)
    } finally {
      clickAccepted = true
    }
  })

  test("Chrome rejects a stale snapshot reference after navigation even when its cache still exists", async () => {
    frameLoaderID = "before-navigation"
    const captured = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "snapshot", input: { format: "text" } },
    })
    frameLoaderID = "after-navigation"
    try {
      await expect(dispatchOperation({
        ...externalRequest,
        tabId: "12",
        operation: { name: "click", input: { target: { ref: "e1", snapshotVersion: captured.snapshot.snapshotVersion } } },
      })).rejects.toMatchObject({ tag: "BrowserStaleRefError" })
    } finally {
      frameLoaderID = "loader-fixture"
    }
  })

  test("Chrome rejects a replaced DOM ref with the same document, CSS selector and coordinates", async () => {
    frameLoaderID = "loader-fixture"
    currentDOMIdentity = "n1"
    const captured = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "snapshot", input: { format: "text" } },
    })
    currentDOMIdentity = "n2"
    cdpCommands.length = 0
    try {
      await expect(dispatchOperation({
        ...externalRequest, tabId: "12",
        operation: { name: "click", input: {
          target: { ref: "e1", snapshotVersion: captured.snapshot.snapshotVersion },
        } },
      })).rejects.toMatchObject({ tag: "BrowserStaleRefError" })
      expect(cdpCommands.some((command) => command.method === "Input.dispatchMouseEvent"
        && command.params.type === "mousePressed")).toBe(false)
    } finally {
      currentDOMIdentity = "n1"
    }
  })

  test("Chrome press sends real CDP chord fields, not literal Ctrl+K key names", async () => {
    cdpCommands.length = 0
    const result = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "press", input: { key: "Ctrl+Shift+K" } },
    })
    const events = cdpCommands.filter((cmd) => cmd.method === "Input.dispatchKeyEvent")
    expect(events.map((cmd) => cmd.params.type)).toEqual(["keyDown", "keyUp"])
    expect(events[0]!.params).toMatchObject({
      key: "K", code: "KeyK", windowsVirtualKeyCode: 75, modifiers: 10,
    })
    expect(result.pressed.modifiers).toEqual(["ctrl", "shift"])
  })

  test("Chrome press fails without a matching native key event, even if CDP keyDown succeeded", async () => {
    cdpCommands.length = 0
    pressAccepted = false
    try {
      await expect(dispatchOperation({
        ...externalRequest,
        tabId: "12",
        operation: { name: "press", input: { key: "Ctrl+K", target: { type: "css", value: "#input" } } },
      })).rejects.toMatchObject({ tag: "BrowserOperationFailed" })
      expect(cdpCommands.some((cmd) =>
        cmd.method === "Runtime.evaluate" && String(cmd.params.expression).includes('document.querySelectorAll("#input")'))).toBe(true)
    } finally {
      pressAccepted = true
    }
  })

  test("Chrome evaluation supplies function args and truncates oversized UTF-8 output", async () => {
    cdpCommands.length = 0
    evaluationFixture = "é".repeat(100)
    const large = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "evaluate", input: { script: "(x) => x", args: [7], maxResultBytes: 40 } },
    })
    expect(large.evaluated).toEqual({ result: null, type: "string", truncated: true })
    const evaluation = cdpCommands.find((cmd) => cmd.method === "Runtime.evaluate")
    expect(evaluation?.params.expression).toContain("fn(...[7])")
    evaluationFixture = { accepted: true }
    const small = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "evaluate", input: { script: "evaluation-fixture", maxResultBytes: 64 } },
    })
    expect(small.evaluated).toEqual({ result: { accepted: true }, type: "object", truncated: false })
    await expect(dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "evaluate", input: { script: "evaluation-fixture", maxResultBytes: 0 } },
    })).rejects.toThrow("maxResultBytes")
  })

  test("Chrome WebMCP list and call flow through native broker via debugger-free MAIN scripting world", async () => {
    await getDebuggerManager().detach(12)
    cdpCommands.length = 0
    scriptingCalls.length = 0
    webMcpFixture = {
      supported: true,
      origin: "https://example.com",
      url: "https://example.com",
      tools: [{
        name: "search_docs", description: "Search website docs",
        signature: "wm1-12345678-42", inputSchema: { type: "object" },
      }],
      total: 1, truncated: false,
    }
    const listed = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "webmcp_list", input: {} },
    })
    expect(Schema.decodeUnknownSync(WebMcpListOutput)(listed).webmcp).toMatchObject({
      tabId: "12", documentId: "loader-fixture", supported: true,
      tools: [{ name: "search_docs" }],
    })
    expect(scriptingCalls[0]?.world).toBe("MAIN")
    expect(scriptingCalls[0]?.target).toEqual({ tabId: 12, frameIds: [0] })
    expect(cdpCommands.some(x => x.method === "Runtime.evaluate" || x.method === "Page.getFrameTree")).toBe(false)
    expect(getDebuggerManager().isAttached(12)).toBe(false)
    webMcpFixture = {
      supported: true, origin: "https://example.com", url: "https://example.com",
      status: "returned", output: "Found a document", executionMayHaveOccurred: true,
    }
    const called = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "webmcp_call", input: {
        documentId: listed.webmcp.documentId,
        name: "search_docs", signature: "wm1-12345678-42", input: { query: "browser" },
      } },
    })
    expect(Schema.decodeUnknownSync(WebMcpCallOutput)(called).webmcp).toMatchObject({
      tabId: "12", documentId: "loader-fixture", status: "returned",
      executionMayHaveOccurred: true, output: "Found a document",
    })
    expect(scriptingCalls[1]?.world).toBe("ISOLATED")
    expect(scriptingCalls[2]?.world).toBe("MAIN")
    expect(scriptingCalls[2]?.target).toEqual({ tabId: 12, documentIds: ["loader-fixture"] })
    expect(getDebuggerManager().isAttached(12)).toBe(false)
    const evaluationsBefore = scriptingCalls.filter(x => x.world === "MAIN").length
    await expect(dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "webmcp_call", input: {
        documentId: "old-document", name: "search_docs", signature: "wm1-12345678-42", input: {},
      } },
    })).rejects.toMatchObject({ tag: "BrowserControlInterrupted", retryable: false })
    expect(scriptingCalls.filter(x => x.world === "MAIN")).toHaveLength(evaluationsBefore)
    expect(cdpCommands).toHaveLength(0)
    webMcpFixture = null
  })


  test("Chrome WebMCP execution rejection preserves ambiguous-dispatch certainty, never recommends blind replay", async () => {
    const original = chromeMock.scripting.executeScript
    chromeMock.scripting.executeScript = async (options: any) => {
      if (options.world === "MAIN") throw new Error("main document was replaced after action started")
      return original(options)
    }
    try {
      let failure: any
      try {
        await dispatchOperation({
          ...externalRequest,
          tabId: "12",
          operation: { name: "webmcp_call", input: {
            documentId: frameLoaderID, name: "submitOrder",
            signature: "wm1-12345678-42", input: {},
          } },
        })
      } catch (error) { failure = error }
      expect(failure).toMatchObject({
        tag: "BrowserControlInterrupted",
        retryable: false,
        certainty: "dispatched_unconfirmed",
      })
      expect(toBrokerErrorBody(failure)).toMatchObject({
        tag: "BrowserControlInterrupted",
        retryable: false,
        certainty: "dispatched_unconfirmed",
      })
    } finally {
      chromeMock.scripting.executeScript = original
    }
  })

  test("Chrome waits inspect selector states through CDP, and time out when unsatisfied", async () => {
    cdpCommands.length = 0
    waitFixture = false
    await expect(dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "wait_for", input: { condition: { type: "selector", selector: { type: "css", value: "#done" } }, timeoutMs: 1 } },
    })).rejects.toMatchObject({ tag: "BrowserTimeout" })
    waitFixture = true
    const result = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "wait_for", input: { condition: { type: "selector", selector: { type: "css", value: "#done" } }, state: "visible", timeoutMs: 100 } },
    })
    expect(result.waited.satisfied).toBe(true)
    expect(result.waited.at.url).toBe("https://example.com")
    expect(cdpCommands.some((x) => x.method === "Runtime.evaluate" && String(x.params.expression).includes("matchesState"))).toBe(true)
  })

  test("Chrome targeted scroll uses nested DOM position rather than fixed coordinate mouseWheel", async () => {
    cdpCommands.length = 0
    scrollFixture = { ok: true, viewport: { width: 900, height: 700, dpr: 1, scrollX: 0, scrollY: 0 },
      scrollX: 0, scrollY: 175 }
    const actual = await dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "scroll", input: { target: { type: "css", value: "#inner-list" }, delta: { x: 0, y: 175 } } },
    })
    expect(actual.scrolled).toMatchObject({ scrollX: 0, scrollY: 175, viewport: { scrollY: 0 } })
    expect(cdpCommands.some((cmd) => cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mouseWheel")).toBe(false)
    expect(cdpCommands.some((cmd) => cmd.method === "Runtime.evaluate" && String(cmd.params.expression).includes("#inner-list"))).toBe(true)
    scrollFixture = { notFound: true }
    await expect(dispatchOperation({
      ...externalRequest,
      tabId: "12",
      operation: { name: "scroll", input: { target: { type: "css", value: "#missing" }, delta: { y: 30 } } },
    })).rejects.toMatchObject({ tag: "BrowserTargetNotFound" })
  })

  test("native broker abort cancels in-flight Chrome recording startup even when CDP acknowledges late", async () => {
    nativeOutbox.length = 0
    const original = chromeMock.debugger.sendCommand
    let completeStart: (() => void) | undefined
    chromeMock.debugger.sendCommand = (target, method, params, callback) => {
      if (method === "Page.startScreencast") {
        completeStart = () => callback({})
        return
      }
      original(target, method, params, callback)
    }
    const requestId = "recording-abort-" + crypto.randomUUID()
    try {
      const pending = handleBrokerRequest({
        ...externalRequest, requestId, tabId: "12",
        operation: { name: "recording_start", input: { maxDurationMs: 3000 } },
      }, "native")
      for (let i = 0; i < 50 && !completeStart; i++) await Bun.sleep(2)
      expect(completeStart).toBeDefined()
      await abortBrokerRequest(requestId)
      completeStart!()
      await pending
      const response = nativeOutbox.find((value: any) =>
        value?.type === "response" && value?.response?.requestId === requestId) as any
      expect(response?.response?.ok).toBe(false)
      expect(response?.response?.error?.tag).toBe("BrowserControlInterrupted")
      expect(JSON.stringify(response)).not.toContain("__openforkScreencast")
      expect(chromeMock.debugger.onEvent.listeners).toHaveLength(0)
    } finally {
      completeStart?.()
      chromeMock.debugger.sendCommand = original
    }
  })

  test("Chrome CDP screencast start/stop returns only same-principal bounded frames for Desktop encoding", async () => {
    cdpCommands.length = 0
    const started = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "recording_start", input: {
        format: "webm", maxBytes: 65_536, maxDurationMs: 2000,
      } },
    })
    expect(started.recording).toMatchObject({ format: "webm", tabId: "12" })
    expect(cdpCommands.map((cmd) => cmd.method)).toContain("Page.startScreencast")
    const frame = "/9j/" + "A".repeat(128)
    for (const callback of [...chromeMock.debugger.onEvent.listeners])
      callback({ tabId: 12 }, "Page.screencastFrame", { sessionId: 9, data: frame })
    await expect(dispatchOperation({
      ...externalRequest,
      principal: { kind: "external", principalId: "oxp:other" },
      tabId: "12",
      operation: { name: "recording_stop", input: { recordingId: started.recording.recordingId } },
    })).rejects.toThrow("No owned Chrome recording")
    const stopped = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "recording_stop", input: { recordingId: started.recording.recordingId } },
    })
    expect(stopped.__openforkScreencast).toMatchObject({
      recordingId: started.recording.recordingId, tabId: "12", format: "webm", frames: [frame],
    })
    expect(cdpCommands.map((cmd) => cmd.method)).toContain("Page.stopScreencast")
    expect(cdpCommands.map((cmd) => cmd.method)).toContain("Page.screencastFrameAck")
    expect(chromeMock.debugger.onEvent.listeners).toHaveLength(0)
  })

  test("Chrome human release revokes pending screencast and prevents stale frame export", async () => {
    const started = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "recording_start", input: { maxDurationMs: 2000 } },
    })
    expect(getDebuggerManager().isAttached(12)).toBe(true)
    for (const callback of [...chromeMock.debugger.onEvent.listeners])
      callback({ tabId: 12 }, "Page.screencastFrame", {
        sessionId: 10, data: "/9j/" + "A".repeat(128),
      })
    await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "release", input: { tabId: "12" } },
    })
    expect(getDebuggerManager().isAttached(12)).toBe(false)
    await expect(dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "recording_stop", input: { recordingId: started.recording.recordingId } },
    })).rejects.toThrow("No owned Chrome recording")
  })

  test("Chrome releases an owned tab without minting an implicit future claim or resume token", async () => {
    const result = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "release", input: { tabId: "12" } },
    })
    expect(result).toEqual({ released: { tabId: "12", owner: { kind: "user" } } })
    expect(result).not.toHaveProperty("resumeToken")
    await expect(dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "claim", input: { tabId: "12" } },
    })).rejects.toThrow("requires explicit human reassignment")
    await expect(dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "open", input: {
        tabId: "12", claim: true, url: "https://example.com/next",
      } },
    })).rejects.toThrow("requires explicit human reassignment")
    const assigned = await dispatchOperation({
      requestId: "human-reassignment-after-release",
      windowId: "w", tabId: "12", timeoutMs: 3000,
      control: { kind: "user-assignment" },
      operation: { name: "set_tab_owner", input: {
        tabId: "12", owner: { kind: "external", principalId: "oxp:connector:conversation" },
      } },
    })
    expect(assigned.assigned.owner).toEqual({
      kind: "external", principalId: "oxp:connector:conversation",
    })
    const reclaimed = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "claim", input: { tabId: "12" } },
    })
    expect(reclaimed.claimed.owner).toEqual({
      kind: "external", principalId: "oxp:connector:conversation",
    })
  })

  test("Chrome observations retain sanitized per-owned-tab network events and export a privacy-safe HAR", async () => {
    cdpCommands.length = 0
    const started = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "observe", input: { action: "start", kind: "network", maxEvents: 4, durationMs: 1200 } },
    })
    expect(started.observation).toMatchObject({ tabId: "12", active: true, count: 0 })
    expect(cdpCommands.some((x) => x.method === "Network.enable")).toBe(true)
    for (const listener of chromeMock.debugger.onEvent.listeners) {
      listener({ tabId: 12 }, "Network.requestWillBeSent", {
        requestId: "req1", request: { method: "POST", url: "https://example.com/private?token=SECRET_CANARY",
          headers: { Authorization: "Bearer SECRET_CANARY", "Content-Type": "application/json" }, postData: "SECRET_CANARY" },
      })
      listener({ tabId: 13 }, "Network.requestWillBeSent", {
        requestId: "foreign", request: { url: "https://foreign.example/path", method: "GET" },
      })
    }
    const stopped = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "observe", input: { action: "stop", captureId: started.observation.captureId } },
    })
    expect(stopped.observation).toMatchObject({ active: false, count: 1, stoppedReason: "user" })
    expect(cdpCommands.some((x) => x.method === "Network.disable")).toBe(true)
    expect(chromeMock.debugger.onEvent.listeners).toHaveLength(0)
    expect(JSON.stringify(stopped)).not.toContain("SECRET_CANARY")
    expect(JSON.stringify(stopped)).not.toContain("private")
    expect(JSON.stringify(stopped)).not.toContain("foreign")
    const exported = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "observe", input: { action: "export", captureId: started.observation.captureId } },
    })
    expect(JSON.stringify(exported.observation.har)).not.toContain("SECRET_CANARY")
    expect(exported.observation.har.log.entries).toHaveLength(1)
    expect(exported.observation.harBytes).toBeLessThan(48_000)
  })

  test("Chrome observations deny a different principal's capture identity", async () => {
    const started = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "observe", input: { action: "start", kind: "console", durationMs: 1500 } },
    })
    try {
      const other = { ...externalRequest, principal: { kind: "external", principalId: "other-principal" } }
      await expect(dispatchOperation({
        ...other, tabId: "12",
        operation: { name: "observe", input: { action: "status", captureId: started.observation.captureId } },
      })).rejects.toMatchObject({ tag: "BrowserTargetNotFound" })
    } finally {
      await dispatchOperation({
        ...externalRequest, tabId: "12",
        operation: { name: "observe", input: { action: "cancel", captureId: started.observation.captureId } },
      })
    }
  })

  test("Chrome does not acknowledge capture stop or enable a replacement before CDP disable settles", async () => {
    const first = await dispatchOperation({
      ...externalRequest, tabId: "12",
      operation: { name: "observe", input: { action: "start", kind: "network", durationMs: 2000 } },
    })
    const originalSend = chromeMock.debugger.sendCommand
    let finishDisable: (() => void) | undefined
    chromeMock.debugger.sendCommand = (target, method, params, callback) => {
      if (method === "Network.disable") {
        cdpCommands.push({ method, params })
        finishDisable = () => callback({})
        return
      }
      return originalSend(target, method, params, callback)
    }
    let stopSettled = false
    let replacement: any
    try {
      const stop = dispatchOperation({
        ...externalRequest, tabId: "12",
        operation: { name: "observe", input: { action: "stop", captureId: first.observation.captureId } },
      }).then((value) => { stopSettled = true; return value })
      for (let i = 0; i < 25 && !finishDisable; i++) await Bun.sleep(2)
      expect(finishDisable).toBeDefined()
      replacement = dispatchOperation({
        ...externalRequest, tabId: "12",
        operation: { name: "observe", input: { action: "start", kind: "network", durationMs: 2000 } },
      })
      await Bun.sleep(5)
      expect(stopSettled).toBe(false)
      const enableBefore = cdpCommands.filter((command) => command.method === "Network.enable").length
      finishDisable!()
      await stop
      const second = await replacement
      expect(second.observation.active).toBe(true)
      expect(cdpCommands.filter((command) => command.method === "Network.enable").length).toBe(enableBefore + 1)
    } finally {
      finishDisable?.()
      chromeMock.debugger.sendCommand = originalSend
      if (replacement) {
        const current = await replacement.catch(() => undefined)
        if (current?.observation?.captureId) {
          await dispatchOperation({
            ...externalRequest, tabId: "12",
            operation: { name: "observe", input: { action: "cancel", captureId: current.observation.captureId } },
          })
        }
      }
    }
  })

  test("internal content scripts and external localhost websites cannot bypass the native messaging broker", () => {
    expect(inbound.listeners.length).toBeGreaterThan(0)
    expect(external.listeners.length).toBeGreaterThan(0)
    const request = { ...externalRequest, tabId: "12" }
    for (const channel of [inbound, external]) {
      const replies: unknown[] = []
      channel.listeners[0]!(
        { type: "opencode:request", request },
        { url: "http://127.0.0.1/rogue", id: "test-extension" },
        (value: unknown) => replies.push(value),
      )
      expect(replies).toEqual([{ ok: false, error: expect.objectContaining({ tag: "BrowserPermissionDenied" }) }])
    }
  })

  test("restricted/foreign-extension pages return a typed non-retryable error instead of a raw Chrome message", async () => {
    const originalUrl = tab.url
    const originalGet = chromeMock.tabs.get
    const originalSend = chromeMock.debugger.sendCommand
    try {
      tab.url = "chrome-extension://another-extension-id/panel.html"
      chromeMock.tabs.get = async () => tab

      for (const name of ["screenshot", "snapshot", "click", "evaluate"]) {
        let failure: any
        try {
          await dispatchOperation({ ...externalRequest, tabId: "12", operation: { name, input: {} } })
        } catch (error) { failure = error }
        expect(failure, `${name} must reject a restricted page`).toMatchObject({
          tag: "BrowserUnsupportedOperation", retryable: false,
        })
        expect(String(failure?.message)).not.toContain("chrome-extension://")
        expect(String(failure?.message)).not.toContain("different extension")
      }

      // The broker body must carry scrubbed, non-retryable prose as well.
      const body = toBrokerErrorBody({ tag: "BrowserOperationFailed", message: "Cannot access a chrome-extension:// URL of different extension", retryable: true })
      expect(body).toMatchObject({ tag: "BrowserUnsupportedOperation", retryable: false })
      expect(body.message).not.toContain("chrome-extension://")
      const rawErrorBody = toBrokerErrorBody(new Error("Cannot access a chrome-extension:// URL of different extension"))
      expect(rawErrorBody).toMatchObject({ tag: "BrowserUnsupportedOperation", retryable: false })
      expect(rawErrorBody.message).not.toContain("chrome-extension://")

      // No CDP command should have been issued against the restricted target.
      expect(cdpCommands.filter((cmd) => cmd.method === "Page.captureScreenshot")).toHaveLength(0)

      // Browser-level operations are still allowed on the same restricted tab.
      chromeMock.debugger.sendCommand = originalSend
      const status = await dispatchOperation({ ...externalRequest, tabId: "12", operation: { name: "status", input: {} } })
      expect(status.status.connected).toBe(true)
    } finally {
      tab.url = originalUrl
      chromeMock.tabs.get = originalGet
      chromeMock.debugger.sendCommand = originalSend
    }
  })

})
