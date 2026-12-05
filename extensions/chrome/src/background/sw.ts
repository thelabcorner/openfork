// Background service worker — MV3 module.
// Owns chrome.debugger multiplex, Target flattening, nativeMessaging Port,
// and routes BrokerRequest -> CDP + chrome.tabs scripting back to BrokerResponse.
// @ts-nocheck — Chrome extension global types not in tsconfig

import { NATIVE_HOST_NAME, isBrokerRequest } from "../shared/protocol.js"
import { isRestrictedPageError, isRestrictedTabUrl, RESTRICTED_PAGE_MESSAGE } from "../shared/restricted-page.js"
import { DebuggerManager } from "./debugger.js"
import { NativePortV2 } from "./native-port.js"
import { ActiveTabIconController } from "./active-tab-icon.js"
import { waitForTabComplete, waitForUrl } from "./tab-waits.js"
import { isPageContentOperation, operationNeedsDebugger } from "./dispatch-policy.js"
import { findLocatorExpression, interactiveElementsScanScript, queryElementsScript, reactInspectScript, resolveElementScript } from "@opencode-ai/browser-targeting"
import { profilerStartScript, profilerStopScript, reactDevtoolsStatusScript, reactPresentScript } from "@opencode-ai/browser-profiler"
import { SnapshotRefRegistry } from "./snapshot-refs.js"
import { VisualRuntimeLoader } from "./visual-runtime-loader.js"
import { VisualRequestTracker, abortVisualRequestsForTab } from "./visual-lifecycle.js"
import { buildA11yTree } from "../../../../packages/desktop/src/main/browser/a11y-tree.ts"
import { keySequence, modifierMask, modifierNames } from "../../../../packages/desktop/src/main/browser/cdp-input.ts"
import { boundedEvaluation, evaluationExpression } from "../../../../packages/desktop/src/main/browser/browser-evaluation.ts"
import { inPageWebMcp, webMcpExpression } from "../../../../packages/desktop/src/main/browser/browser-webmcp.ts"
import { waitPredicateExpression } from "../../../../packages/desktop/src/main/browser/browser-wait.ts"
import { scrollExpression } from "../../../../packages/desktop/src/main/browser/browser-scroll.ts"
import { validateTypingText, prepareTypingExpression, typingReceiptAliveExpression, finishTypingExpression, disposeTypingExpression } from "../../../../packages/desktop/src/main/browser/browser-typing.ts"
import { prepareKeypressExpression, finishKeypressExpression, disposeKeypressExpression } from "../../../../packages/desktop/src/main/browser/browser-keypress.ts"
import { prepareClickExpression, finishClickExpression, disposeClickExpression } from "../../../../packages/desktop/src/main/browser/browser-click.ts"
import { BrowserObservationCapture } from "../../../../packages/desktop/src/main/browser/browser-observation.ts"
import { ChromeRecordingCapture } from "./recording.ts"
import { ReleasedTabGuard } from "./released-tabs.ts"
import { AgentTabGroups, mayActivateAgentTab } from "./agent-tab-groups.ts"

// ---- helpers ---------------------------------------------------------------

function toError(tag, message, retryable, details) {
  return { tag, message, retryable, ...(details ? { details } : {}) }
}

function isValidScreenshotData(data, format) {
  if (typeof data !== "string" || !data || data.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) return false
  try {
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
    return format === "jpeg"
      ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
        bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  } catch {
    return false
  }
}

/**
 * Last-resort scrubber for a raw Chromium runtime.lastError message that
 * escaped a Chrome API call without passing through DebuggerManager. The raw
 * text ("Cannot access a chrome-extension:// URL of different extension") must
 * never reach the model/tool transcript; map it to typed, non-retryable prose.
 */
function restrictedPageErrorBody() {
  return { tag: "BrowserUnsupportedOperation", message: RESTRICTED_PAGE_MESSAGE, retryable: false }
}

/** Map thrown DebuggerError / generic Error to BrokerResponse error body */
function toBrokerErrorBody(err) {
  if (err && typeof err.tag === "string" && typeof err.message === "string" && typeof err.retryable === "boolean") {
    // A foreign-extension error that arrived via a generic thrown Error has
    // err.tag === "BrowserOperationFailed"; scrub it before forwarding.
    if (isRestrictedPageError(err.message)) return restrictedPageErrorBody()
    const out = { tag: err.tag, message: err.message, retryable: err.retryable }
    if (err.details) out.details = err.details
    if (err.certainty === "dispatched_unconfirmed" || err.certainty === "not_dispatched") out.certainty = err.certainty
    return out
  }
  if (err instanceof Error) {
    if (isRestrictedPageError(err.message)) return restrictedPageErrorBody()
    return { tag: "BrowserOperationFailed", message: err.message, retryable: true, details: { stack: err.stack } }
  }
  const text = String(err)
  if (isRestrictedPageError(text)) return restrictedPageErrorBody()
  return { tag: "BrowserOperationFailed", message: text, retryable: true }
}

// ---- singletons (lazy so tests can inject mocks) -------------------------

let debuggerManager = null
let nativePort = null
let wsFallback = null // optional WS transport for WSL — see notes below
let activeTabIconController = null
const activeVisualRequests = new VisualRequestTracker()
const snapshotRefs = new SnapshotRefRegistry(chrome.storage?.session)
const observations = new BrowserObservationCapture()
const observationSubscriptions = new Map()
const observationCleanups = new Map()
let recordings = null
// An unavailable persistent store must NOT silently downgrade the release
// fence to session-only behavior. Claim fails closed; release fails visibly.
const durableReleaseStorage = chrome.storage.local ?? {
  get: async () => { throw new Error("Persistent Chrome release storage unavailable") },
  set: async () => { throw new Error("Persistent Chrome release storage unavailable") },
  remove: async () => { throw new Error("Persistent Chrome release storage unavailable") },
}
const releasedTabs = new ReleasedTabGuard(chrome.storage.session, durableReleaseStorage)
const agentTabGroups = new AgentTabGroups(chrome)
/** Only an authenticated native BrowserRequest can populate this table.
 * Abort is keyed by its original broker request ID, never an ambient tab. */
const pendingRecordingStarts = new Map()
function getRecordings() {
  recordings ??= new ChromeRecordingCapture(getDebuggerManager())
  return recordings
}

async function releaseObservation(tabId, reason = "user") {
  const existing = observationSubscriptions.get(tabId)
  if (!existing) return observationCleanups.get(tabId)
  observationSubscriptions.delete(tabId)
  clearTimeout(existing.timer)
  existing.removeEvent()
  existing.removeDetach()
  if (reason === "disconnected") {
    observations.stop(String(tabId), existing.captureId, "disconnected", existing.principalKey)
  } else if (reason === "tab-closed") {
    observations.clearTab(String(tabId))
  }
  const cleanup = (async () => {
    if (reason !== "disconnected" && debuggerManager?.isAttached(tabId)) {
      for (const domain of existing.domains)
        await debuggerManager.sendCommand(tabId, `${domain}.disable`, {}).catch(() => undefined)
    }
  })()
  observationCleanups.set(tabId, cleanup)
  try { await cleanup } finally {
    if (observationCleanups.get(tabId) === cleanup) observationCleanups.delete(tabId)
  }
}
const visualRuntime = new VisualRuntimeLoader({
  probe: async (tabId) => {
    try {
      const response = await chrome.tabs.sendMessage(tabId, { type: "opencode:visual-ready" })
      return response?.ready === true && response?.version === 1
    } catch {
      return false
    }
  },
  inject: async (tabId) => {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["src/content/visual.bundle.js"],
      world: "ISOLATED",
    })
  },
})

function getDebuggerManager() {
  if (!debuggerManager) {
    debuggerManager = new DebuggerManager({
      debuggerApi: chrome.debugger,
      runtime: chrome.runtime,
      log: (msg, meta) => console.debug(`[sw:debugger] ${msg}`, meta ?? ""),
    })
  }
  return debuggerManager
}

function getNativePort() {
  if (!nativePort) {
    nativePort = new NativePortV2({
      hostName: NATIVE_HOST_NAME,
      connectNative: (name) => chrome.runtime.connectNative(name),
      onRequest: (request) => { void handleBrokerRequest(request, "native") },
      onAbort: (requestId) => { void abortBrokerRequest(requestId) },
      onDisconnect: (err) => {
        console.warn("[sw:native] disconnected", err)
        void recordings?.releaseAll()
        // Backoff reconnect for resilience (service worker may go idle)
        setTimeout(() => {
          try { getNativePort().connect() } catch {}
        }, 2000)
      },
      log: (msg, meta) => console.debug(`[sw:native] ${msg}`, meta ?? ""),
    })
    try { nativePort.connect() } catch (e) { console.warn("[sw:native] initial connect failed", e) }
  }
  return nativePort
}

function getActiveTabIconController() {
  if (!activeTabIconController) {
    activeTabIconController = new ActiveTabIconController(chrome.tabs, (message, meta) => {
      console.debug(`[sw:icon] ${message}`, meta ?? "")
    })
  }
  return activeTabIconController
}

// ---- WS fallback (WSL) -----------------------------------------------------
// Primary is nativeMessaging; WS is fallback for WSL where native host dirs are awkward.
// Convention mirrors vymalo/opencode-browser + AIPex: ws://127.0.0.1:<port>/extension
// Discovery: sidecar hello reply's callbackUrl port. Extension reads it from storage or hello.
// See docs/browser-chrome-fallback.md for detail. We stub the shape here; full impl in M2.

class WsFallback {
  constructor(url, token) { this.url = url; this.token = token; this.ws = null }
  connect() {
    if (this.ws) return
    try {
      const ws = new WebSocket(this.url)
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "hello", token: this.token, extensionId: chrome.runtime.id, version: chrome.runtime.getManifest().version }))
      }
      ws.onmessage = (ev) => this.handleMessage(ev.data)
      ws.onclose = () => { this.ws = null }
      ws.onerror = (e) => console.warn("[sw:ws] error", e)
      this.ws = ws
    } catch (e) { console.warn("[sw:ws] connect failed", e) }
  }
  handleMessage(data) {
    try {
      const msg = JSON.parse(data)
      if (msg.type === "command" && msg.request) void handleBrokerRequest(msg.request, "ws")
    } catch {}
  }
  send(msg) { try { this.ws?.send(JSON.stringify(msg)) } catch {} }
}

// ---- Broker dispatch (shared entry for native + ws + chrome.runtime messages) ----

async function handleBrokerRequest(raw, source) {
  const startedAt = Date.now()
  let requestId = ""
  let recordingFlight = null
  try {
    if (!isBrokerRequest(raw)) {
      const resp = { ok: false, requestId: "", elapsedMs: Date.now() - startedAt, error: toError("BrowserOperationFailed", "Invalid BrokerRequest envelope", true) }
      reply(source, resp)
      return
    }
    const req = raw
    requestId = req.requestId
    if (req.operation?.name === "recording_start") {
      const tabId = Number(req.tabId)
      recordingFlight = { tabId: Number.isSafeInteger(tabId) && tabId > 0 ? tabId : null, aborted: false }
      pendingRecordingStarts.set(requestId, recordingFlight)
    }
    const result = await dispatchOperation(req)
    if (recordingFlight?.aborted) {
      const id = result?.recording?.recordingId
      if (recordingFlight.tabId !== null) await recordings?.release(recordingFlight.tabId, id)
      throw Object.assign(new Error("Recording start was aborted by the caller"), {
        tag: "BrowserControlInterrupted", retryable: false,
      })
    }
    const resp = { ok: true, requestId, result, elapsedMs: Date.now() - startedAt }
    reply(source, resp)
  } catch (err) {
    const resp = { ok: false, requestId, elapsedMs: Date.now() - startedAt, error: toBrokerErrorBody(err) }
    reply(source, resp)
  } finally {
    if (recordingFlight && pendingRecordingStarts.get(requestId) === recordingFlight)
      pendingRecordingStarts.delete(requestId)
  }
}

function reply(source, response) {
  if (source === "native") {
    getNativePort().respond(response)
  } else if (source === "ws") {
    wsFallback?.send({ type: "result", response })
  }
  // runtime.sendMessage replies are handled via sendResponse callback in the listener below
}

// ---- per-operation CDP bridge ---------------------------------------------

async function dispatchOperation(request) {
  const { tabId: tabIdStr, operation, sessionId } = request
  const humanControl = request.control?.kind === "user-assignment" &&
    operation.name === "set_tab_owner" && request.sessionId === undefined &&
    request.principal === undefined && tabIdStr === operation.input?.tabId
  const principal = request.principal ??
    (typeof sessionId === "string" ? { kind: "session", sessionId } : null)
  if (!humanControl && (!principal || (principal.kind !== "session" && principal.kind !== "external") ||
    (principal.kind === "session" && (!principal.sessionId || (sessionId && sessionId !== principal.sessionId))) ||
    (principal.kind === "external" && (!principal.principalId || sessionId !== undefined)))) {
    throw Object.assign(new Error("Invalid browser control principal"), { tag: "BrowserPermissionDenied", retryable: false })
  }
  if (request.control !== undefined && !humanControl)
    throw Object.assign(new Error("Human browser controls require the broker's exact tab identity"), {
      tag: "BrowserPermissionDenied", retryable: false,
    })
  const owner = principal?.kind === "session"
    ? { kind: "agent", sessionId: principal.sessionId }
    : principal?.kind === "external" ? { kind: "external", principalId: principal.principalId } : undefined
  const tabId = tabIdStr ? Number.parseInt(tabIdStr, 10) : await resolveActiveTabId()
  const name = operation.name
  if (!Number.isFinite(tabId) && name !== "status" && name !== "open") {
    throw Object.assign(new Error(`Invalid tabId ${tabIdStr}`), { tag: "BrowserTabNotFound", retryable: true })
  }
  const input = operation.input ?? {}
  const principalKey = principal?.kind === "session"
    ? `session:${principal.sessionId}`
    : principal?.kind === "external" ? `external:${principal.principalId}` : ""
  // Reject unsupported capture requests before attaching the Chrome debugger
  // (which otherwise displays an infobar even for an invalid no-op).
  if (name === "recording_start") {
    const size = input.maxBytes ?? 25 * 1024 * 1024
    const duration = input.maxDurationMs ?? 60_000
    if (input.includeAudio || (input.format && input.format !== "jpeg-sequence" && input.format !== "webm"))
      throw Object.assign(new Error("Chrome GIF/audio recording is unsupported"), {
        tag: "BrowserUnsupportedOperation", retryable: false,
      })
    if (!Number.isSafeInteger(size) || size < 65_536 || size > 25 * 1024 * 1024 ||
      !Number.isSafeInteger(duration) || duration < 1000 || duration > 60_000)
      throw Object.assign(new Error("Chrome recording resource limits are invalid"), {
        tag: "BrowserOperationFailed", retryable: false,
      })
  }
  // Chrome cannot attach/inject into browser-internal pages or extension pages
  // owned by another extension. Reject those up front with actionable prose
  // instead of leaking Chromium's "chrome-extension:// URL of different
  // extension" runtime.lastError into the tool transcript. Browser-level
  // operations (status/open/navigate/claim/release/...) stay unaffected.
  if (isPageContentOperation(name, input)) await assertNotRestrictedTab(tabId)

  const needsDebugger = operationNeedsDebugger(name, input)
  const dm = needsDebugger ? getDebuggerManager() : debuggerManager

  // Attach only for operations that actually issue chrome.debugger commands.
  // Scripting-only and unsupported operations should never flash Chrome's
  // debugging infobar or subscribe the tab to CDP unnecessarily.
  if (needsDebugger && !dm.isAttached(tabId)) {
    await dm.attach(tabId)
  }

  switch (name) {
    case "recording_start":
      return getRecordings().start(tabId, principalKey, input)
    case "recording_stop":
      return getRecordings().stop(tabId, principalKey, input.recordingId)
    case "observe": {
      const key = String(tabId)
      const action = input.action
      if (action === "start") {
        await observationCleanups.get(tabId)
        const previous = observationSubscriptions.get(tabId)
        if (previous) {
          if (observations.status(key, previous.captureId, previous.principalKey)?.active)
            throw Object.assign(new Error("A browser observation is already active on this tab"), {
              tag: "BrowserOperationFailed", retryable: false,
            })
          await releaseObservation(tabId, "user")
        }
        const captureId = crypto.randomUUID()
        const kind = input.kind ?? "both"
        const observation = observations.start(key, captureId,
          { kind, maxEvents: input.maxEvents, durationMs: input.durationMs, filter: input.filter }, principalKey)
        const domains = kind === "console" ? ["Runtime", "Log"] :
          kind === "network" ? ["Network"] : ["Runtime", "Log", "Network"]
        try {
          const removeEvent = dm.onEvent((eventTabId, method, params) => {
            if (eventTabId === tabId) observations.accept(key, method, params)
          })
          const removeDetach = dm.onDetach((eventTabId) => {
            if (eventTabId === tabId) void releaseObservation(tabId, "disconnected")
          })
          const timer = setTimeout(() => {
            if (observationSubscriptions.get(tabId)?.captureId !== captureId) return
            observations.stop(key, captureId, "deadline", principalKey)
            void releaseObservation(tabId, "user")
          }, observation.endsAt - observation.startedAt)
          observationSubscriptions.set(tabId, { captureId, principalKey, removeEvent, removeDetach, timer, domains })
          for (const domain of domains) await dm.sendCommand(tabId, `${domain}.enable`, {})
          return { observation }
        } catch (error) {
          await releaseObservation(tabId, "user")
          observations.cancel(key, captureId, principalKey)
          throw error
        }
      }
      const state = observations.status(key, input.captureId, principalKey)
      if (!state) throw browserTargetNotFound("Owned browser observation was not found")
      if (!state.active && observationSubscriptions.get(tabId)?.captureId === state.captureId)
        await releaseObservation(tabId, "user")
      if (action === "status") return { observation: state }
      if (action === "stop") {
        const stopped = observations.stop(key, state.captureId, "user", principalKey)
        await releaseObservation(tabId, "user")
        return { observation: stopped }
      }
      if (action === "cancel") {
        const cancelled = observations.stop(key, state.captureId, "cancelled", principalKey)
        await releaseObservation(tabId, "user")
        observations.cancel(key, state.captureId, principalKey)
        return { observation: cancelled }
      }
      if (action === "export") {
        const exported = observations.exportHar(key, state.captureId, principalKey)
        if (!exported) throw browserInvalidSelector("Stop a network capture before exporting a sanitized HAR")
        return { observation: { ...state, har: exported.har, harBytes: exported.bytes } }
      }
      throw browserInvalidSelector("Unsupported observation action")
    }
    case "status": {
      const [tabs, focusedActiveTabs] = await Promise.all([
        chrome.tabs.query({}),
        chrome.tabs.query({ active: true, lastFocusedWindow: true }),
      ])
      const active = focusedActiveTabs[0] ?? tabs.find(t => t.active)
      return {
        status: {
          connected: true,
           host: { hostId: "chrome-ext", protocolVersion: 3, hostEpoch: 1 },
          guest: active ? { windowId: String(active.windowId), state: "attached", activeTab: { tabId: String(active.id), url: active.url ?? "", title: active.title ?? "", readyState: active.status === "complete" ? "Success" : "Loading", viewport: { width: active.width ?? 1280, height: active.height ?? 800, dpr: 1, scrollX: 0, scrollY: 0 } } } : undefined,
          appearance: "system",
          recording: recordings?.current() ?? { active: false },
        },
        tabs: tabs.map(t => ({ tabId: String(t.id), url: t.url ?? "", title: t.title ?? "", active: !!t.active, owner: { kind: "user" }, muted: !!t.mutedInfo?.muted })),
      }
    }
    case "open": {
      const url = input.url
      if (!url) throw Object.assign(new Error("open requires url"), { tag: "BrowserInvalidSelector" })
      let targetTabId = tabIdStr
      if (targetTabId && !input.newTab && input.claim === true &&
        await releasedTabs.isBlocked(Number.parseInt(targetTabId, 10)))
        throw Object.assign(new Error("Released Chrome tab requires explicit human reassignment"), {
          tag: "BrowserPermissionDenied", retryable: false,
        })
      if (input.newTab || !tabIdStr) {
        const created = await chrome.tabs.create({ url, active: await mayActivateAgentTab(chrome, input.activate) })
        targetTabId = String(created.id)
        // Optionally group
        if (chrome.tabGroups) {
          try {
            await agentTabGroups.add(created, principalKey, input.groupName, url)
          } catch {}
        }
      } else {
        await recordings?.release(Number.parseInt(targetTabId, 10))
        await releaseObservation(Number.parseInt(targetTabId, 10), "tab-closed")
        await chrome.tabs.update(Number.parseInt(targetTabId, 10), { url })
      }
      const tab = await chrome.tabs.get(Number.parseInt(targetTabId, 10))
       return { opened: { tabId: targetTabId, url: tab.url ?? url, title: tab.title ?? "", readyState: "Loading", viewport: { width: tab.width ?? 1280, height: tab.height ?? 800, dpr: 1, scrollX: 0, scrollY: 0 }, owner } }
    }
    case "claim": {
      // Ownership is enforced by the sidecar/Desktop mirrors. Chrome does not
      // need a second ownership database; return the canonical transition so
      // the broker can atomically update its routing gate.
       if (await releasedTabs.isBlocked(tabId))
         throw Object.assign(new Error("Released Chrome tab requires explicit human reassignment"), {
           tag: "BrowserPermissionDenied", retryable: false,
         })
       await recordings?.release(tabId)
       await releaseObservation(tabId, "tab-closed")
       return { claimed: { tabId: String(tabId), owner } }
    }
    case "release": {
      // The core broker has already checked that this exact principal owns
      // this tab. Chrome does not duplicate its separate ownership mirror.
      await releasedTabs.mark(tabId)
      await recordings?.release(tabId)
      await releaseObservation(tabId, "tab-closed")
      // Returning a tab to the human must also revoke any outstanding CDP
      // attachment. Otherwise Chrome keeps showing the debugger warning even
      // though the agent no longer owns the tab.
      await debuggerManager?.detach(tabId)
      return { released: { tabId: String(tabId), owner: { kind: "user" } } }
    }
    case "set_tab_owner": {
      const owner = input.owner
      if (!humanControl || !owner || (owner.kind !== "user" &&
        !(owner.kind === "agent" && typeof owner.sessionId === "string" && owner.sessionId.length > 0) &&
        !(owner.kind === "external" && typeof owner.principalId === "string" && owner.principalId.length > 0))) {
        throw Object.assign(new Error("set_tab_owner requires a valid owner"), { tag: "BrowserOperationFailed", retryable: false })
      }
      await recordings?.release(tabId)
      await releaseObservation(tabId, "tab-closed")
      // A human-directed ownership change is a hard debugger boundary. A
      // successor principal must establish its own attachment, if needed.
      await debuggerManager?.detach(tabId)
      if (owner.kind === "user") await releasedTabs.mark(tabId)
      else await releasedTabs.assign(tabId)
      return { assigned: { tabId: String(tabId), owner } }
    }
    case "navigate": {
      await snapshotRefs.clear(tabId)
      await recordings?.release(tabId)
      await releaseObservation(tabId, "tab-closed")
      await chrome.tabs.update(tabId, { url: input.url })
      await waitForTabComplete(chrome.tabs, tabId, input.timeoutMs ?? 15000)
      const tab = await chrome.tabs.get(tabId)
      return { navigated: { tabId: String(tabId), url: tab.url ?? input.url, title: tab.title ?? "", readyState: "Success", viewport: { width: tab.width ?? 1280, height: tab.height ?? 800, dpr: 1, scrollX: 0, scrollY: 0 } } }
    }
    case "close": {
      const closeId = input.tabId ? Number.parseInt(input.tabId, 10) : tabId
      await snapshotRefs.clear(closeId)
      await recordings?.release(closeId)
      await releaseObservation(closeId, "tab-closed")
      try { await debuggerManager?.detach(closeId) } catch {}
      await chrome.tabs.remove(closeId)
      return { closed: { tabId: String(closeId), wasActive: true, guestsRemaining: 0 } }
    }
    case "snapshot": {
      // Use the same page scanner/selector synthesis as the built-in webview.
      // Running it through CDP keeps the extension lane byte-for-byte aligned
      // with Desktop's Runtime.evaluate semantics and gives us real versioned
      // refs instead of the old `elements: []` placeholder.
      const frameBefore = await dm.sendCommand(tabId, "Page.getFrameTree", {})
      const documentId = frameBefore?.frameTree?.frame?.loaderId
      if (typeof documentId !== "string" || !documentId)
        throw Object.assign(new Error("Chrome snapshot cannot bind a stable CDP document identity"), { tag: "BrowserOperationFailed", retryable: true })
      const scan = await evaluatePage(dm, tabId, interactiveElementsScanScript(input.includeHidden === true))
      if (!scan || typeof scan !== "object" || !Array.isArray(scan.elements)) {
        throw Object.assign(new Error("Chrome snapshot scanner returned an invalid result"), { tag: "BrowserOperationFailed", retryable: true })
      }
      const frameAfter = await dm.sendCommand(tabId, "Page.getFrameTree", {})
      if (frameAfter?.frameTree?.frame?.loaderId !== documentId)
        throw Object.assign(new Error("Chrome document navigated during snapshot; resnapshot before acting"), { tag: "BrowserStaleRefError", retryable: false })
      // Identity tokens are internal stale-state evidence, not model-facing
      // page data. Persist them only in the bounded service-worker ref registry.
      const refState = await snapshotRefs.replace(tabId, scan.elements, documentId)
      const elements = scan.elements.map(({ identity, ...element }) => element)
      let tree = []
      try {
        const cdpTree = await dm.sendCommand(tabId, "Accessibility.getFullAXTree", {})
        tree = input.format === "text" ? [] : buildA11yTree(cdpTree, Math.min(16, Math.max(1, input.maxDepth ?? 4)), input.includeHidden === true)
      } catch {}
      return {
        snapshot: {
          tabId: String(tabId),
          url: typeof scan.url === "string" ? scan.url : (await chrome.tabs.get(tabId)).url ?? "",
          tree,
          elements,
          text: typeof scan.text === "string" ? scan.text : "",
          truncated: !!scan.truncated,
          count: Number.isFinite(scan.count) ? scan.count : elements.length,
          viewport: scan.viewport ?? { width: 1280, height: 800, dpr: 1, scrollX: 0, scrollY: 0 },
          snapshotVersion: refState.version,
        },
      }
    }
    case "screenshot": {
      // HIDE_FOR_TOOL_USE barrier (matches annotation-overlay.ts:801-812 + contracts screenshot invariant #5):
      // 1) ask content to hide overlay (Synchronous ack barrier), 2) capture, 3) show.
      // Non-fatal if content not present — still captured without ghost.
      try { await chrome.tabs.sendMessage(tabId, { type: "opencode:hide" }) } catch {}
      // sendMessage resolves after the content script has synchronously applied
      // display:none and acknowledged the barrier. MV3 service workers have no
      // requestAnimationFrame; the previous code always paid its exception +
      // 16ms fallback path here.
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      let result
      try {
        // captureVisibleTab captures the WINDOW'S ACTIVE tab, which may not be
        // the authorized target. Never silently return another tab's pixels
        // if CDP capture fails (debugger conflict, target closed, etc.).
        const format = input.format ?? "png"
        const quality = Number.isFinite(input.quality)
          ? Math.max(1, Math.min(100, Math.round(input.quality)))
          : 80
        const res = await dm.sendCommand(tabId, "Page.captureScreenshot", {
          format,
          captureBeyondViewport: !!input.fullPage,
          fromSurface: true,
          ...(format === "jpeg" ? { quality } : {}),
        })
        if (!isValidScreenshotData(res?.data, format)) {
          throw Object.assign(new Error("Chrome CDP screenshot returned invalid image data"), { tag: "BrowserOperationFailed", retryable: true })
        }
        const viewport = await evaluatePage(dm, tabId, "({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX, scrollY })")
          .catch(() => ({ width: tab?.width ?? 0, height: tab?.height ?? 0, dpr: 1, scrollX: 0, scrollY: 0 }))
        result = { screenshot: { tabId: String(tabId), url: tab?.url ?? "", title: tab?.title ?? "",
          mime: input.format === "jpeg" ? "image/jpeg" : "image/png", data: res.data,
          width: viewport.width, height: viewport.height, viewport, capturedAt: Date.now() } }
      } finally {
        try { await chrome.tabs.sendMessage(tabId, { type: "opencode:show" }) } catch {}
      }
      return result
    }
    case "visual_capture":
    case "visual_diff":
    case "visual_record": {
      const visual = input.__opencodeVisual
      if (
        !visual ||
        typeof visual.capability !== "string" ||
        typeof visual.runId !== "string" ||
        !Number.isSafeInteger(visual.maxChunkBytes) ||
        visual.maxChunkBytes < 1
      ) {
        throw Object.assign(new Error("Visual operation is missing its Desktop capability"), { tag: "BrowserOperationFailed", retryable: false })
      }
      if (!activeVisualRequests.tryTrack(request.requestId, tabId)) {
        throw Object.assign(new Error(`A visual operation is already active on tab ${tabId}`), {
          tag: "BrowserOperationFailed",
          retryable: true,
        })
      }
      try {
        const target = await resolveVisualTarget(dm, tabId, input.target)
        const options = {
          ...(input.stabilize !== undefined ? { stabilize: input.stabilize } : {}),
          ...(input.waitFor !== undefined ? { waitFor: input.waitFor } : {}),
          ...(input.waitTimeout !== undefined ? { waitTimeout: input.waitTimeout } : {}),
          ...(input.settle !== undefined ? { settle: input.settle } : {}),
          ...(input.settleTimeout !== undefined ? { settleTimeout: input.settleTimeout } : {}),
          ...(input.scale !== undefined ? { scale: input.scale } : {}),
          ...(input.svg !== undefined ? { svg: input.svg } : {}),
          ...(name === "visual_diff"
            ? {
                diffOptions: {
                  ...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
                  ...(input.includeAA !== undefined ? { includeAA: input.includeAA } : {}),
                  ...(input.diffMask !== undefined ? { diffMask: input.diffMask } : {}),
                },
                regionOptions: {
                  ...(input.tileSize !== undefined ? { tileSize: input.tileSize } : {}),
                  ...(input.gapTiles !== undefined ? { gapTiles: input.gapTiles } : {}),
                  ...(input.minRegionCssSide !== undefined ? { minRegionCssSide: input.minRegionCssSide } : {}),
                  ...(input.minRegionCssArea !== undefined ? { minRegionCssArea: input.minRegionCssArea } : {}),
                  ...(input.maxRegions !== undefined ? { maxRegions: input.maxRegions } : {}),
                },
              }
            : {}),
          ...(name === "visual_record"
            ? {
                ...(input.duration !== undefined ? { duration: input.duration } : {}),
                ...(input.fps !== undefined ? { fps: input.fps } : {}),
                ...(input.format !== undefined ? { format: input.format } : {}),
                ...(input.bitrate !== undefined ? { bitrate: input.bitrate } : {}),
                filmstripOptions: {
                  ...(input.filmstripMaxCells !== undefined ? { maxCells: input.filmstripMaxCells } : {}),
                  ...(input.filmstripMaxColumns !== undefined ? { maxColumns: input.filmstripMaxColumns } : {}),
                  ...(input.filmstripMaxWidth !== undefined ? { maxWidth: input.filmstripMaxWidth } : {}),
                  ...(input.filmstripGap !== undefined ? { gap: input.filmstripGap } : {}),
                  ...(input.filmstripBackground !== undefined ? { background: input.filmstripBackground } : {}),
                },
              }
            : {}),
        }
        // Use the same synchronous hide barrier as compositor screenshots in
        // addition to SnapEye's reserved-selector hiding. The barrier protects
        // against any current/future OpenCode shadow UI that is not represented
        // by a known host selector.
        try { await chrome.tabs.sendMessage(tabId, { type: "opencode:hide" }) } catch {}
        await visualRuntime.ensure(tabId)
        const response = await chrome.tabs.sendMessage(tabId, {
          type: "opencode:visual-run",
          command: {
            requestId: request.requestId,
            operation: name === "visual_capture" ? "capture" : name === "visual_diff" ? "diff" : "record",
            name: input.name,
            runId: visual.runId,
            capability: visual.capability,
            maxChunkBytes: visual.maxChunkBytes,
            target,
            redaction: visual.redaction,
            options,
          },
        })
        if (!response?.ok) {
          const interruption = await visualInterruptionReason(request.requestId, tabId)
          // `ensureVisualRuntime()` proved a responder existed immediately
          // before this long-lived message. If Chrome later resolves it with no
          // response, the isolated document context disappeared (navigation or
          // tab teardown) while the visual operation was pending.
          const lostContext = response == null
          const interrupted = lostContext || response?.aborted === true || interruption !== undefined
          throw Object.assign(new Error(
            response?.error ?? (lostContext ? "Visual browser context disappeared" : "Chrome visual runtime failed"),
          ), {
            tag: interrupted ? "BrowserControlInterrupted" : "BrowserOperationFailed",
            retryable: true,
          })
        }
        return { visual: response.result }
      } catch (error) {
        const interruption = await visualInterruptionReason(request.requestId, tabId)
        if (interruption) {
          throw Object.assign(new Error(`Visual operation interrupted: ${interruption}`), {
            tag: "BrowserControlInterrupted",
            retryable: true,
          })
        }
        throw error
      } finally {
        activeVisualRequests.untrack(request.requestId)
        try { await chrome.tabs.sendMessage(tabId, { type: "opencode:show" }) } catch {}
      }
    }
    case "click": {
      const target = input.target
      const coords = await resolveTargetToCoords(dm, tabId, target)
      // Cursor choreography: move glide 160ms -> click pulse 40ms -> mousePressed/Released
      // Mirrors packages/desktop/src/main/browser/operations.ts desktop lane:
      //   emitPointer("move") -> sleep(160) -> emitPointer("click") -> sleep(40) -> mousePressed/Released
      // MouseMoved event for DevTools cursor visibility (no page effect until pressed)
      try { await dm.sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: coords.x, y: coords.y }) } catch {}
      try { await chrome.tabs.sendMessage(tabId, { type: "opencode:cursor", x: coords.x, y: coords.y, phase: "move", sequence: input.sequence }) } catch {}
      await new Promise(r => setTimeout(r, 160))
      try { await chrome.tabs.sendMessage(tabId, { type: "opencode:cursor", x: coords.x, y: coords.y, phase: "click", sequence: input.sequence }) } catch {}
      await new Promise(r => setTimeout(r, 40))
      const button = input.button ?? "left"
      const clickCount = input.clickCount ?? 1
      const modifiers = Array.isArray(input.modifiers) ? input.modifiers : []
      const mask = modifierMask(modifiers)
      let targetExpr
      if (isRefTarget(target)) {
        const { record } = await requireSnapshotRef(tabId, target)
        targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`
      } else if (target && typeof target.type === "string") {
        targetExpr = `(${findLocatorExpression(target)})()`
      }
      const receiptID = crypto.randomUUID().replace(/-/g, "")
      const prepared = await evaluatePage(dm, tabId, prepareClickExpression(coords.x, coords.y, button, receiptID, targetExpr))
      if (prepared?.ok !== true)
        throw browserTargetNotFound(`Click target was not actionable: ${prepared?.reason ?? "unknown"}`)
      try {
        await dm.sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: coords.x, y: coords.y, button, clickCount, modifiers: mask })
        await dm.sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: coords.x, y: coords.y, button, clickCount, modifiers: mask })
        const receipt = await evaluatePage(dm, tabId, finishClickExpression(receiptID))
        if (receipt?.ok !== true)
          throw Object.assign(new Error(`Chrome click event was not observed: ${receipt?.reason ?? "unknown"}`),
            { tag: "BrowserOperationFailed", retryable: false })
      } finally {
        await evaluatePage(dm, tabId, disposeClickExpression(receiptID)).catch(() => undefined)
      }
      return { clicked: { target: { kind: "coords", center: coords }, coords, clickCount } }
    }
    case "type": {
      const text = input.text ?? ""
      validateTypingText(text)
      const delayMs = input.delayMs ?? 0
      if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 1000 || [...text].length * delayMs > 15000)
        throw browserInvalidSelector("Type delay must be a bounded per-character interval")
      let targetExpr
      if (input.target) {
        const target = input.target
        if (isRefTarget(target)) {
          const { record } = await requireSnapshotRef(tabId, target)
          targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`
        } else if (typeof target.x === "number" && typeof target.y === "number") {
          targetExpr = `document.elementFromPoint(${JSON.stringify(target.x)},${JSON.stringify(target.y)})`
        } else if (typeof target.type === "string") {
          targetExpr = `(${findLocatorExpression(target)})()`
        } else {
          throw browserInvalidSelector("Unsupported type target")
        }
      }
      const receiptID = crypto.randomUUID().replace(/-/g, "")
      const prepared = await evaluatePage(dm, tabId, prepareTypingExpression(targetExpr, input.clear === true, receiptID))
      if (prepared?.ok !== true)
        throw browserTargetNotFound(`Chrome type target was not ready: ${prepared?.reason ?? "unknown"}`)
      let outcome
      try {
        if (await evaluatePage(dm, tabId, typingReceiptAliveExpression(receiptID)) !== true)
          throw browserTargetNotFound("Chrome type target lost focus or document identity")
        if (text.length > 0) {
          const chunks = delayMs > 0 ? [...text] : [text]
          for (const chunk of chunks) {
            await dm.sendCommand(tabId, "Input.insertText", { text: chunk })
            if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs))
          }
        } else if (input.clear === true && prepared.beforeLength > 0) {
          await dm.sendCommand(tabId, "Input.dispatchKeyEvent", {
            type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
          })
          await dm.sendCommand(tabId, "Input.dispatchKeyEvent", {
            type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
          })
        }
        outcome = await evaluatePage(dm, tabId, finishTypingExpression(text, input.clear === true, receiptID))
        if (outcome?.ok !== true)
          throw Object.assign(new Error(`Chrome native typing could not be verified: ${outcome?.reason ?? "unknown"}`), {
            tag: "BrowserOperationFailed", retryable: false,
          })
      } finally {
        await evaluatePage(dm, tabId, disposeTypingExpression(receiptID)).catch(() => undefined)
      }
      if (input.submit) {
        await dm.sendCommand(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r" })
        await dm.sendCommand(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" })
      }
      return { typed: { value: text, caret: { selectionStart: outcome.start, selectionEnd: outcome.end }, submitted: !!input.submit } }
    }
    case "press": {
      const sequence = keySequence(input.key)
      let targetExpr
      if (input.target) {
        const target = input.target
        if (isRefTarget(target)) {
          const { record } = await requireSnapshotRef(tabId, target)
          targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`
        } else if (typeof target.x === "number" && typeof target.y === "number") {
          targetExpr = `document.elementFromPoint(${JSON.stringify(target.x)},${JSON.stringify(target.y)})`
        } else if (typeof target.type === "string") {
          targetExpr = `(${findLocatorExpression(target)})()`
        } else {
          throw browserInvalidSelector("Unsupported press target")
        }
      }
      const receiptID = crypto.randomUUID().replace(/-/g, "")
      const prepared = await evaluatePage(dm, tabId, prepareKeypressExpression(targetExpr, receiptID))
      if (prepared?.ok !== true)
        throw browserTargetNotFound(`Keyboard target was not focusable: ${prepared?.reason ?? "unknown"}`)
      const base = {
        key: sequence.key,
        code: sequence.code,
        modifiers: sequence.modifiers,
        windowsVirtualKeyCode: sequence.virtualKeyCode,
        nativeVirtualKeyCode: sequence.virtualKeyCode,
      }
      try {
        await dm.sendCommand(tabId, "Input.dispatchKeyEvent", {
          ...base,
          type: "keyDown",
          ...(sequence.text === undefined ? {} : { text: sequence.text, unmodifiedText: sequence.unmodifiedText }),
        })
        await dm.sendCommand(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" })
        const observed = await evaluatePage(dm, tabId,
          finishKeypressExpression(receiptID, sequence.key, sequence.code, sequence.modifiers))
        if (observed?.ok !== true)
          throw Object.assign(new Error(`Chrome keyboard event was not observed: ${observed?.reason ?? "unknown"}`), {
            tag: "BrowserOperationFailed", retryable: false,
          })
      } finally {
        await evaluatePage(dm, tabId, disposeKeypressExpression(receiptID)).catch(() => undefined)
      }
      return { pressed: { key: input.key, repeat: false, modifiers: modifierNames(sequence.modifiers) } }
    }
    case "scroll": {
      let targetExpr
      if (input.target) {
        const target = input.target
        if (isRefTarget(target)) {
          const { record } = await requireSnapshotRef(tabId, target)
          targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`
        } else if (typeof target.x === "number" && typeof target.y === "number") {
          targetExpr = `document.elementFromPoint(${JSON.stringify(target.x)}, ${JSON.stringify(target.y)})`
        } else if (typeof target.type === "string") {
          targetExpr = `(${findLocatorExpression(target)})()`
        } else {
          throw browserInvalidSelector("Unsupported scroll target")
        }
      }
      const result = await evaluatePage(dm, tabId, scrollExpression(targetExpr, input))
      if (result?.notFound) throw browserTargetNotFound("Explicit scroll target does not exist")
      if (result?.notScrollable) throw browserTargetNotFound(
        "Scroll target is not inside a scrollable container; target the scroll container or omit target to scroll the page",
      )
      if (result?.ok !== true || !Number.isFinite(result.scrollX) || !Number.isFinite(result.scrollY) ||
        !result.viewport || !Number.isFinite(result.viewport.scrollX) || !Number.isFinite(result.viewport.scrollY)) {
        throw Object.assign(new Error("Chrome scroll position could not be confirmed"), { tag: "BrowserOperationFailed", retryable: true })
      }
      return { scrolled: { viewport: result.viewport, scrollX: result.scrollX, scrollY: result.scrollY } }
    }
    case "webmcp_list":
    case "webmcp_call": {
      // WebMCP is a page-native JS API, not a CDP feature. Use Chrome's MAIN
      // scripting world to avoid the "started debugging this browser" infobar.
      // The existing native broker has already authorized the exact owner/tab.
      if (!chrome.scripting?.executeScript)
        throw Object.assign(new Error("Chrome scripting MAIN world is unavailable"), {
          tag: "BrowserUnsupportedOperation", retryable: false,
        })
      const call = name === "webmcp_call"
        ? { name: input.name, signature: input.signature, input: input.input }
        : null
      try {
        // Shared typed argument validation; no evaluation occurs here.
        webMcpExpression(call)
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : "Invalid WebMCP input"), {
          tag: "BrowserOperationFailed", retryable: false,
        })
      }
      if (call) {
        // Verify the supplied document ID belongs to the current TOP FRAME.
        // InjectionTarget.documentIds then pins the *execution* to precisely
        // that same document, closing the preflight/navigation race without CDP
        // and without an extension-private mutable session cache.
        const [main] = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: "ISOLATED",
          func: () => true,
        })
        if (!main || main.frameId !== 0 || typeof main.documentId !== "string" ||
            input.documentId !== main.documentId)
          throw Object.assign(new Error("WebMCP page has navigated since tool discovery; list again before invoking."), {
            tag: "BrowserControlInterrupted", retryable: false,
          })
      }
      let injections
      try {
        injections = await chrome.scripting.executeScript({
          target: call ? { tabId, documentIds: [input.documentId] } : { tabId, frameIds: [0] },
          world: "MAIN",
          func: inPageWebMcp,
          args: [call],
          injectImmediately: true,
        })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw Object.assign(new Error(call
          ? "WebMCP invocation was interrupted or the page navigated; the action may already have executed. Inspect before retrying. " + detail
          : "WebMCP discovery failed: " + detail), {
          tag: call ? "BrowserControlInterrupted" : "BrowserOperationFailed",
          retryable: !call,
          ...(call ? { certainty: "dispatched_unconfirmed" } : {}),
        })
      }
      const [receipt] = injections ?? []
      if (!receipt || receipt.frameId !== 0 ||
          typeof receipt.documentId !== "string" || !receipt.documentId ||
          (call && receipt.documentId !== input.documentId))
        throw Object.assign(new Error("WebMCP document changed during execution; action may have executed. Inspect before retrying."), {
          tag: "BrowserControlInterrupted", retryable: false,
          ...(call ? { certainty: "dispatched_unconfirmed" } : {}),
        })
      const value = receipt.result
      if (!value || typeof value !== "object" || typeof value.supported !== "boolean")
        throw Object.assign(new Error("WebMCP returned an invalid registry response; a tool may have executed."), {
          tag: "BrowserOperationFailed", retryable: false,
          ...(call ? { certainty: "dispatched_unconfirmed" } : {}),
        })
      return { webmcp: { ...value, tabId: String(tabId), documentId: receipt.documentId } }
    }
    case "evaluate": {
      const expression = evaluationExpression(input.script, input.args)
      const res = await dm.sendCommand(tabId, "Runtime.evaluate", { expression, awaitPromise: input.awaitPromise ?? true, returnByValue: true })
      if (res?.exceptionDetails) {
        const detail = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Runtime.evaluate failed"
        throw Object.assign(new Error(String(detail)), { tag: "BrowserOperationFailed", retryable: true })
      }
      if (res?.result?.unserializableValue || res?.result?.objectId) {
        throw Object.assign(new Error("Chrome evaluation returned a non-serializable remote value"), { tag: "BrowserOperationFailed", retryable: false })
      }
      return { evaluated: boundedEvaluation(res?.result?.value, input.maxResultBytes) }
    }
    case "react_inspect": {
      const coords = await resolveTargetToCoords(dm, tabId, input.target)
      const find = `() => document.elementFromPoint(${JSON.stringify(coords.x)}, ${JSON.stringify(coords.y)})`
      const result = await evaluatePage(dm, tabId, reactInspectScript(find))
      if (result && typeof result === "object" && typeof result.error === "string") {
        throw Object.assign(new Error(result.error), { tag: "BrowserTargetNotFound", retryable: true })
      }
      if (!result) throw browserTargetNotFound()
      return {
        inspected: {
          tabId: String(tabId),
          hasReact: !!result.hasReact,
          component: result.component,
          ancestors: Array.isArray(result.ancestors) ? result.ancestors : [],
        },
      }
    }
    case "profiler_start": {
      const present = await evaluatePage(dm, tabId, reactPresentScript())
      if (!present) {
        throw Object.assign(new Error("The page is not a React application"), { tag: "BrowserNotAReactAppError", retryable: false })
      }
      const devtools = await evaluatePage(dm, tabId, reactDevtoolsStatusScript())
      if (!devtools?.connected) {
        throw Object.assign(
          new Error("No React DevTools renderer is connected to this page. Enable the React Developer Tools extension for this site and reload the page before profiling."),
          { tag: "BrowserOperationFailed", retryable: false, details: { reactDevtools: devtools } },
        )
      }
      const started = await evaluatePage(dm, tabId, profilerStartScript(input.component))
      if (started?.noDevtools) {
        throw Object.assign(new Error("React DevTools disconnected before profiling could start. Reload the page and retry."), { tag: "BrowserOperationFailed", retryable: false })
      }
      const snapshot = await snapshotRefs.get(tabId)
      return { started: { snapshotVersion: snapshot?.version ?? 0 } }
    }
    case "profiler_stop": {
      const result = await evaluatePage(dm, tabId, profilerStopScript())
      if (result?.noReact) {
        const present = await evaluatePage(dm, tabId, reactPresentScript()).catch(() => false)
        if (!present) throw Object.assign(new Error("The page is not a React application"), { tag: "BrowserNotAReactAppError", retryable: false })
        return { profiled: { commits: 0, windowMs: 0, topRenders: [], truncated: false } }
      }
      const topRenders = Array.isArray(result?.topRenders) ? result.topRenders.slice(0, 100) : []
      return {
        profiled: {
          commits: Number.isFinite(result?.commits) ? result.commits : 0,
          windowMs: Number.isFinite(result?.windowMs) ? result.windowMs : 0,
          topRenders,
          propsDiff: result?.propsDiff,
          truncated: result?.truncated === true,
        },
      }
    }
    case "wait_for": {
      if (!input.condition && !input.target) throw browserInvalidSelector("wait_for requires a condition or target")
      const timeout = Math.max(1, Math.min(input.timeoutMs ?? 10000, 60000))
      if (input.condition?.type === "url" && !input.target) {
        const tab = await waitForUrl(chrome.tabs, tabId, input.condition.pattern, timeout)
        if (tab) return { waited: { condition: input.condition, satisfied: true, at: { time: Date.now(), url: tab.url ?? "", title: tab.title ?? "" } } }
      } else {
        let targetExpr
        if (input.target) {
          const target = input.target
          if (isRefTarget(target)) {
            const { record } = await requireSnapshotRef(tabId, target)
            targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`
          } else if (typeof target.x === "number" && typeof target.y === "number") {
            if (input.state === "detached") throw browserInvalidSelector("Coordinate targets cannot wait for detached state")
            targetExpr = `document.elementFromPoint(${JSON.stringify(target.x)},${JSON.stringify(target.y)})`
          } else if (typeof target.type === "string") {
            targetExpr = `(${findLocatorExpression(target)})()`
          } else {
            throw browserInvalidSelector("Unsupported wait target")
          }
        }
        const expression = waitPredicateExpression(input.condition, targetExpr, input.state)
        const deadline = Date.now() + timeout
        do {
          const result = await evaluatePage(dm, tabId, expression)
          if (result?.satisfied === true) {
            const tab = await chrome.tabs.get(tabId)
            return { waited: { ...(input.condition ? { condition: input.condition } : {}), satisfied: true,
              at: { time: Date.now(), url: tab.url ?? "", title: tab.title ?? "" } } }
          }
          await new Promise(r => setTimeout(r, 100))
        } while (Date.now() < deadline)
      }
      throw Object.assign(new Error("wait_for condition was not satisfied before timeout"), { tag: "BrowserTimeout", retryable: true })
    }
    case "highlight":
    case "annotate": {
      const targets = input.targets ?? (input.target ? [{ target: input.target }] : [])
      for (const t of targets) {
        const coords = await resolveTargetToCoords(dm, tabId, t.target)
        try { await chrome.tabs.sendMessage(tabId, { type: "opencode:highlight", rect: { x: coords.x - 20, y: coords.y - 10, width: 40, height: 20 }, label: t.label, tone: t.tone }) } catch {}
      }
      if (input.clear) try { await chrome.tabs.sendMessage(tabId, { type: "opencode:clear" }) } catch {}
      const at = { time: Date.now() }
      if (name === "highlight") {
        const coords = await resolveTargetToCoords(dm, tabId, input.target)
        return { highlighted: { target: { kind: "coords", center: coords }, at } }
      }
      return { annotated: { tabId: String(tabId), count: targets.length, cleared: !!input.clear, at } }
    }
    case "query": {
      // Preserve all canonical locator semantics (CSS, XPath, testid, role,
      // text, label, placeholder, name) and typed selectors. The old Chrome
      // implementation passed non-CSS locator values to querySelectorAll,
      // swallowed syntax failures and incorrectly reported zero matches.
      const maxResults = Math.min(200, Math.max(1, input.maxResults ?? 20))
      const result = await evaluatePage(dm, tabId, queryElementsScript(input.target, maxResults))
      if (!result || !Array.isArray(result.matches) || !Number.isFinite(result.count)) {
        throw Object.assign(new Error("Chrome query returned an invalid result"), { tag: "BrowserOperationFailed", retryable: true })
      }
      return { queried: { tabId: String(tabId), url: (await chrome.tabs.get(tabId)).url ?? "",
        matches: result.matches, count: result.count, truncated: result.truncated === true } }
    }
    case "resize": {
      await dm.sendCommand(tabId, "Emulation.setDeviceMetricsOverride", { width: input.width, height: input.height, deviceScaleFactor: input.deviceScaleFactor ?? 1, mobile: false })
      return { resized: { width: input.width, height: input.height, dpr: input.deviceScaleFactor ?? 1, actualWidth: input.width, actualHeight: input.height } }
    }
    case "set_appearance": {
      const scheme = input.appearance === "dark" ? "dark" : input.appearance === "light" ? "light" : "no-preference"
      try { await dm.sendCommand(tabId, "Emulation.setEmulatedMedia", { media: "prefers-color-scheme", features: [{ name: "prefers-color-scheme", value: scheme }] }) } catch {}
      return { appearance: input.appearance, effective: scheme === "dark" ? "dark" : "light" }
    }
    default:
      throw Object.assign(new Error(`Unsupported operation ${name} in extension lane`), { tag: "BrowserUnsupportedOperation", retryable: false })
  }
}

async function resolveTargetToCoords(dm, tabId, target) {
  if (!target) throw browserTargetNotFound("A browser element target is required")
  if (isRefTarget(target)) {
    const { record } = await requireSnapshotRef(tabId, target)
    return { x: record.x, y: record.y }
  }
  if (typeof target.x === "number" && typeof target.y === "number") {
    return { x: Math.round(target.x), y: Math.round(target.y) }
  }
  const resolved = await resolveLiveTarget(dm, tabId, target)
  return resolved.center
}

async function resolveVisualTarget(dm, tabId, target) {
  if (!target || target.kind === "document") return undefined
  if (target.kind === "css") {
    if (typeof target.selector !== "string" || !target.selector) throw browserInvalidSelector("visual target requires a non-empty CSS selector")
    return target.selector
  }
  if (target.kind !== "element" || !target.target) throw browserInvalidSelector("Unsupported visual target")
  const elementTarget = target.target
  if (isRefTarget(elementTarget)) {
    const { record } = await requireSnapshotRef(tabId, elementTarget)
    return record.selector
  }
  const manager = dm ?? getDebuggerManager()
  if (!manager.isAttached(tabId)) await manager.attach(tabId)
  const resolved = await resolveLiveTarget(manager, tabId, elementTarget)
  if (typeof resolved.selector?.value !== "string" || !resolved.selector.value) {
    throw browserTargetNotFound("Visual target could not be converted to a stable selector")
  }
  return resolved.selector.value
}

async function resolveLiveTarget(dm, tabId, target) {
  const value = await evaluatePage(dm, tabId, resolveElementScript(target, false))
  if (value && typeof value === "object" && typeof value.error === "string") throw browserInvalidSelector(value.error)
  if (!value || typeof value !== "object" || !value.center) throw browserTargetNotFound()
  return value
}

async function requireSnapshotRef(tabId, target) {
  const state = await snapshotRefs.get(tabId)
  const expected = state?.version ?? 0
  if (!state || target.snapshotVersion !== state.version || !state.refs[target.ref]) {
    const error = new Error(`Snapshot ref "${target.ref}" is stale (bound to snapshot ${target.snapshotVersion}, current snapshot ${expected}). Re-run browser snapshot and use the new ref.`)
    Object.assign(error, {
      tag: "BrowserStaleRefError",
      retryable: false,
      details: { ref: target.ref, expectedSnapshot: expected, actualSnapshot: target.snapshotVersion },
    })
    throw error
  }
  const dm = getDebuggerManager()
  if (!dm.isAttached(tabId)) await dm.attach(tabId)
  const frame = await dm.sendCommand(tabId, "Page.getFrameTree", {})
  if (!state.documentId || frame?.frameTree?.frame?.loaderId !== state.documentId)
    throw Object.assign(new Error(`Snapshot ref "${target.ref}" belongs to another Chrome document; capture a new snapshot`), {
      tag: "BrowserStaleRefError", retryable: false,
    })
  const record = state.refs[target.ref]
  // A React rerender may replace an element without changing a CSS selector.
  // Reject non-unique selectors and substantial position drift rather than
  // reusing viewport coordinates from a historical screenshot.
  const resolved = await evaluatePage(dm, tabId, `(() => {
    const matches = document.querySelectorAll(${JSON.stringify(record.selector)});
    if (matches.length !== 1) return { valid: false };
    const el = matches[0];
    if (!el.isConnected) return { valid: false };
    const rect = el.getBoundingClientRect();
    const ids = window.__openfork_snapshot_identity_v1;
    const identity = ids?.document === document ? ids.map?.get(el) : undefined;
    return { valid: true, identity: identity ?? null, x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  })()`)
  if (resolved?.valid !== true || !Number.isFinite(resolved.x) || !Number.isFinite(resolved.y) ||
    resolved.identity !== record.identity ||
    Math.abs(resolved.x - record.x) > 8 || Math.abs(resolved.y - record.y) > 8)
    throw Object.assign(new Error(`Snapshot ref "${target.ref}" no longer matches a unique element at its observed position`), {
      tag: "BrowserStaleRefError", retryable: false,
    })
  return { state, record: state.refs[target.ref] }
}

async function evaluatePage(dm, tabId, expression, userGesture = false) {
   const response = await dm.sendCommand(tabId, "Runtime.evaluate", {
     expression,
     awaitPromise: true,
     returnByValue: true,
     ...(userGesture ? { userGesture: true } : {}),
   })
  if (response?.exceptionDetails) {
    const detail = response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "Runtime.evaluate failed"
    throw Object.assign(new Error(String(detail)), { tag: "BrowserOperationFailed", retryable: true })
  }
  return response?.result?.value
}

function isRefTarget(target) {
  return !!target && typeof target.ref === "string" && typeof target.snapshotVersion === "number"
}

function browserInvalidSelector(message) {
  return Object.assign(new Error(message), { tag: "BrowserInvalidSelector", retryable: false })
}

function browserTargetNotFound(message = "Browser target was not found") {
  return Object.assign(new Error(message), { tag: "BrowserTargetNotFound", retryable: true })
}

/**
 * Fail fast on browser-internal and foreign-extension pages before attaching
 * the debugger or injecting scripts. Chrome rejects those targets with a raw
 * runtime.lastError string; a user-safe typed error is actionable instead.
 */
async function assertNotRestrictedTab(tabId) {
  if (!Number.isFinite(tabId)) return
  let url
  try {
    const tab = await chrome.tabs.get(tabId)
    url = tab?.url
  } catch {
    // Tab vanished or is not readable; downstream authorization handles it.
    return
  }
  if (isRestrictedTabUrl(url))
    throw Object.assign(new Error(RESTRICTED_PAGE_MESSAGE), {
      tag: "BrowserUnsupportedOperation", retryable: false,
    })
}

async function resolveActiveTabId() {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  return active?.id ?? null
}

async function abortBrokerRequest(requestId) {
  const recordingFlight = pendingRecordingStarts.get(requestId)
  if (recordingFlight) {
    recordingFlight.aborted = true
    if (recordingFlight.tabId !== null)
      await recordings?.release(recordingFlight.tabId)
  }
  const tabId = activeVisualRequests.tabId(requestId)
  if (tabId !== undefined) {
    activeVisualRequests.interrupt(requestId, "caller-abort")
    try { await chrome.tabs.sendMessage(tabId, { type: "opencode:visual-abort", requestId }) } catch {}
  }
  console.debug("[sw:native] abort", {
    requestId, visual: tabId !== undefined, recording: !!recordingFlight,
  })
}

async function abortVisualTab(tabId, reason) {
  const count = await abortVisualRequestsForTab(activeVisualRequests, tabId, reason, async (targetTabId, requestId) => {
    await chrome.tabs.sendMessage(targetTabId, { type: "opencode:visual-abort", requestId })
  })
  if (count > 0) console.debug("[sw:visual] tab lifecycle abort", { tabId, reason, count })
}

async function visualInterruptionReason(requestId, tabId) {
  const tracked = activeVisualRequests.interruption(requestId)
  if (tracked) return tracked
  // `tabs.sendMessage()` may reject because the tab disappeared before Chrome
  // delivers tabs.onRemoved. Verify tab existence while the request is still
  // tracked so that this scheduling race cannot degrade a user-authority close
  // into a generic BrowserOperationFailed.
  try {
    await chrome.tabs.get(tabId)
    return undefined
  } catch {
    activeVisualRequests.interrupt(requestId, "tab-removed")
    return "tab-removed"
  }
}

// ---- listeners -------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  console.log("[sw] installed", chrome.runtime.getManifest().version)
  // Warm native port (optional — lazy otherwise)
  try { getNativePort().connect() } catch {}
})

chrome.runtime.onStartup.addListener(() => {
  try { getNativePort().connect() } catch {}
})

// A service worker can be started by an external/runtime event long after
// onInstalled/onStartup fired. Establish the native Port on every worker boot;
// getNativePort()/connect() are idempotent, so this costs no duplicate process.
try { getNativePort().connect() } catch {}
void getActiveTabIconController().start()

// Match the built-in webview lane's fail-closed lifecycle semantics. A visual
// observation belongs to one document lifetime: navigation start or tab loss
// invalidates it before the old isolated content world disappears. Dispatch's
// finally block remains responsible for untracking and Desktop capability
// revocation, so these listeners only signal cancellation and never publish a
// competing terminal state.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading" && typeof changeInfo.url !== "string") return
  void snapshotRefs.clear(tabId).catch(() => undefined)
  void recordings?.release(tabId)
  void releaseObservation(tabId, "tab-closed")
  void abortVisualTab(tabId, "navigation")
})
chrome.tabs.onRemoved.addListener((tabId) => {
  void snapshotRefs.clear(tabId).catch(() => undefined)
  void recordings?.release(tabId)
  void releasedTabs.forget(tabId).catch(() => undefined)
  void releaseObservation(tabId, "tab-closed")
  void abortVisualTab(tabId, "tab-removed")
})

// Native host -> extension commands (primary)
if (chrome.runtime.onConnectNative) {
  // Not a real API; native host initiates connectNative from extension side only.
  // Host->ext messages arrive via Port.onMessage.
}

// Only the Chrome-launched native messaging Port receives broker commands.
// runtime.sendMessage can originate from our content scripts, and
// externally_connectable localhost pages are NOT authenticated OpenFork
// principals. Neither channel may execute arbitrary browser requests.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const m = msg
  if (!m || typeof m !== "object") return
  if (m.type === "opencode:request" && m.request) {
    sendResponse({ ok: false, error: toError("BrowserPermissionDenied", "Browser control requires the authenticated native messaging relay", false) })
    return false
  }
  if (m.type === "opencode:visual-rpc" && m.request) {
    // Only our own isolated content world may use the artifact side channel.
    // Web pages do not have chrome.runtime access, but sender validation is a
    // second boundary against cross-extension/external message confusion.
    if (sender.id !== chrome.runtime.id || typeof sender.tab?.id !== "number") {
      sendResponse({ ok: false, id: m.request?.id ?? "", error: { code: "VISUAL_SCOPE_VIOLATION", message: "Untrusted visual RPC sender" } })
      return false
    }
    void getNativePort().artifactRpc(m.request, 30_000).then(
      (response) => sendResponse(response),
      (error) => sendResponse({ ok: false, id: m.request?.id ?? "", error: { code: "VISUAL_HOST_UNAVAILABLE", message: String(error) } }),
    )
    return true
  }
  if (m.type === "opencode:visual-wait" && typeof m.requestId === "string") {
    const tabId = sender.tab?.id
    const durationMs = Number(m.durationMs)
    if (
      sender.id !== chrome.runtime.id ||
      typeof tabId !== "number" ||
      activeVisualRequests.tabId(m.requestId) !== tabId ||
      !Number.isFinite(durationMs) ||
      durationMs < 0 ||
      durationMs > 1_000
    ) {
      sendResponse({ ok: false, error: "Invalid visual frame-clock request" })
      return false
    }
    setTimeout(() => sendResponse({ ok: true }), durationMs)
    return true
  }
  if (m.type === "opencode:abort" && m.requestId) {
    // Keep the runtime-message fallback semantically identical to the native
    // host's abort frame. For visual flights this reaches the isolated runtime;
    // non-visual operations remain governed by their existing control path.
    void abortBrokerRequest(String(m.requestId)).then(
      () => sendResponse({ ok: true, aborted: true }),
      (error) => sendResponse({ ok: false, aborted: false, error: String(error) }),
    )
    return true
  }
  if (m.type === "opencode:ping") {
    sendResponse({ pong: true, extensionId: chrome.runtime.id, version: chrome.runtime.getManifest().version })
    return false
  }
})

// External discovery is read-only. Never accept a forged BrokerRequest from
// a localhost website; externally_connectable is an origin allowlist, not a
// bearer-token or per-principal authorization system.
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "opencode:request" && msg.request) {
    sendResponse({ ok: false, error: toError("BrowserPermissionDenied", "Authenticated native messaging is required for browser control", false) })
    return false
  }
  if (msg?.type === "opencode:health") {
    sendResponse({ ok: true, extensionId: chrome.runtime.id, version: chrome.runtime.getManifest().version })
    return false
  }
})

// connectNative() itself keeps an MV3 service worker alive on supported Chrome
// versions, and active chrome.debugger sessions do as well. Do not wake the
// extension on a synthetic 30s alarm when its native port already supplies the
// intended lifetime signal.

export { getDebuggerManager, getNativePort, getActiveTabIconController, handleBrokerRequest, abortBrokerRequest, dispatchOperation, toBrokerErrorBody }
