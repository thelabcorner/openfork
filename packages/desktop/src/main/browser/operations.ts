// Browser operations: the browser_* ops executed against a webview guest
// via CDP, using the premium agent-UX primitives (versioned refs, selector
// synthesis, element-state, React profiling — decisions/browser-premium-agent-ux)
// and the T3 mappings (deliverable/browser-phase0-embedding §2.5-2.6):
//   click -> Input.dispatchMouseEvent (RAW CSS px coords)
//   press -> Input.dispatchKeyEvent + focus emulation
//   type  -> CDP Input.insertText + native-input event and page-state verification
//   scroll-> in-page Runtime.evaluate scrollBy (NOT wheel)
//   recording -> Page.startScreencast / stop (JPEG q80 ~12fps)
// Every op returns an explicit object; failures throw typed errors (./errors)
// which the host maps to BrokerResponse.error (HTTP stays 200).
import { randomUUID } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { nativeTheme } from "electron"
import { modifierMask, keySequence as cdpKeySequence, modifierNames as cdpModifierNames } from "./cdp-input"
import { boundedEvaluation, evaluationExpression } from "./browser-evaluation"
import { webMcpExpression } from "./browser-webmcp"
import { waitPredicateExpression, type ElementWaitState } from "./browser-wait"
import { scrollExpression } from "./browser-scroll"
import { isFreshReference, referenceCheckExpression } from "./browser-reference"
import { validateTypingText, prepareTypingExpression, typingReceiptAliveExpression, finishTypingExpression, disposeTypingExpression } from "./browser-typing"
import { prepareKeypressExpression, finishKeypressExpression, disposeKeypressExpression } from "./browser-keypress"
import { prepareClickExpression, finishClickExpression, disposeClickExpression } from "./browser-click"
import { BrowserObservationCapture } from "./browser-observation"
import { encodeWebM, supportsOptionalWebM, validateCapturedJpegs } from "./browser-webm"
import type { ControlSessionManager, SendCommand } from "./control-session"
import type { GuestRecord, GuestRegistry } from "./guest"
import type { WebviewVisualController } from "./visual/webview-controller"
import {
  BrowserError,
  BrowserControlInterruptedError,
  BrowserGuestCrashedError,
  BrowserInvalidSelectorError,
  BrowserNotAReactAppError,
  BrowserNotAttachedError,
  BrowserOperationFailedError,
  BrowserPermissionDeniedError,
  BrowserStaleRefError,
  BrowserTabNotFoundError,
  BrowserTargetNotFoundError,
  BrowserTimeoutError,
  BrowserUnsupportedOperationError,
} from "./errors"
import {
  findCoordsExpression,
  findLocatorExpression,
  highlightScript,
  interactiveElementsScanScript,
  queryElementsScript,
  reactInspectScript,
  resolveElementScript,
  toElementState,
} from "./scripts-resolve"
import {
  profilerStartScript,
  profilerStopScript,
  reactDevtoolsStatusScript,
  reactPresentScript,
} from "./scripts-profiler"
import {
  BROWSER_PROTOCOL_VERSION,
  AGENT_CURSOR_CLICK_LEAD_MS,
  AGENT_CURSOR_MOVE_MS,
  MAX_EVALUATION_BYTES,
  MAX_SCREENSHOT_WIDTH,
  NAVIGATE_TIMEOUT_MS,
  OPEN_ATTACH_TIMEOUT_MS,
  PROFILER_MAX_COMMITS,
  PROFILER_MAX_COMPONENTS,
  PROFILER_MAX_FIBERS_PER_COMMIT,
  PROFILER_MAX_PROPS,
  RECORDING_DEFAULT_MAX_BYTES,
  RECORDING_DEFAULT_MAX_DURATION_MS,
  RECORDING_FRAME_INTERVAL_MS,
  RECORDING_JPEG_QUALITY,
  WAIT_FOR_POLL_MS,
  type AnnotateInput,
  type AnnotateOutput,
  type AnnotationTarget,
  type BrowserDispatchContext,
  type BrowserPrincipal,
  type BrowserOperation,
  type WebMcpListInput,
  type WebMcpCallInput,
  type BrowserPointerEvent,
  type ObserveInput,
  type ClaimInput,
  type ClaimOutput,
  type ClickInput,
  type ClickOutput,
  type Coords,
  type ElementSelector,
  type DuplicateTabInput,
  type ElementState,
  type ElementTarget,
  type ExtensionInfo,
  type ExtensionToggleInput,
  type HighlightOutput,
  type Locator,
  type OpenInput,
  type OpenOutput,
  type ProfilerResult,
  type ProfilerStartOutput,
  type ProfilerStopOutput,
  type QueryMatch,
  type QueryInput,
  type QueryOutput,
  type ReactComponentInfo,
  type ReactInspectOutput,
  type RefTarget,
  type RefreshTabInput,
  type ResolvedElement,
  type ResolvedTarget,
  type ScreenshotInput,
  type ScreenshotOutput,
  type SnapshotInput,
  type VisualCaptureInput,
  type VisualDiffInput,
  type VisualRecordInput,
  type SetMutedInput,
  type SetTabOwnerInput,
  type SetTabOwnerOutput,
  type SnapshotElement,
  type SnapshotOutput,
  type StatusOutput,
  type Viewport,
  type WaitForInput,
  type WaitForOutput,
  type WireBrowserState,
  type WireGuestTabState,
} from "./contracts"
import {
  buildA11yTree,
} from "./a11y-tree"
import { canClaimTab, canDispatchTab, isCoords, isLocator, isRefTarget, ownerForBrowserPrincipal } from "./contracts"
export interface BrowserOperationsOptions {
  registry: GuestRegistry
  sessions: ControlSessionManager
  visual: WebviewVisualController
  recordingDirectory: string
  maxResultBytes: number
  /** Broker-wire host state for the status op (connected + host identity). */
  getHostState?: () => {
    connected: boolean
    hostId: string
    hostEpoch: number
    protocolVersion: number
    windowId: string
  }
  /** Main allocates a logical lifetime, then renderer mounts its presentation. */
  onTabRequest: (request: { tabId: string; url: string; activate?: boolean }) => number
  /** A requested presentation never attached before the broker timeout. */
  onTabRequestExpired: (tabId: string, lifecycleGeneration: number) => void
  /** Renderer must remove the <webview> DOM for the tab. */
  onTabClose: (tabId: string) => void
  /** Any destroy path must emit `tab.closed` so the broker mirror drops the row. */
  onTabClosed: (tabId: string) => void
  /** Cursor choreography broadcast (browser-pointer-event). */
  onPointerEvent: (event: BrowserPointerEvent) => void
  /** Optional logger (mirrors the engine's) for best-effort recovery diagnostics. */
  logger?: { log: (message: string, meta?: unknown) => void; error: (message: string, meta?: unknown) => void }
}
interface SnapshotRef {
  x: number
  y: number
  selector: string
  documentId: string
  identity: string
  locator?: Locator
}
type AnnotationScriptItem = Pick<AnnotationTarget, "label" | "tone"> & {
  expression: string
}
interface PendingOpen {
  resolve: (tab: GuestRecord) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout>
  lifecycleGeneration: number
  /** Broker-open path: attribute the created tab to this controller principal. */
  principal?: BrowserPrincipal
  /** Duplicate path: the new tab inherits this source tab's owner (D8). */
  inheritOwnerFrom?: string
}
export class BrowserOperations {
  private readonly pendingOpens = new Map<string, PendingOpen>()
  /** Host-local backstop across broker reconnects while Desktop remains live.
   * Only a broker-confirmed human set_tab_owner clears this fence. */
  private readonly releasedTabs = new Set<string>()
  private readonly observations = new BrowserObservationCapture()
  private readonly observationCleanups = new Map<string, Promise<void>>()
  private readonly observationSubscriptions = new Map<string, {
    captureId: string
    principalKey: string
    unsubscribe: () => void
    timer: ReturnType<typeof setTimeout>
    domains: string[]
  }>()
  private readonly activeRecordings = new Map<string, ActiveRecording>()
  /** Removed-but-known extensions (id -> load info) so the UI can re-enable. */
  private readonly disabledExtensions = new Map<string, { path: string; name: string; version: string }>()
  private pointerSequence = 0
  constructor(private readonly deps: BrowserOperationsOptions) {}
  /** BrowserEngine calls this on lifecycle/ownership changes outside broker ops. */
  async invalidateObservation(runtimeTabId: string): Promise<void> {
    await this.releaseObservation(runtimeTabId)
    this.observations.clearTab(runtimeTabId)
  }
  /** Synchronous, fail-closed teardown for user close and owner revocation.
   * Buffered frames are immediately discarded; only an explicitly authorized
   * recording_stop may write a file artifact. */
  invalidateRecording(runtimeTabId: string): void {
    let revoked = false
    for (const [id, record] of this.activeRecordings) {
      if (record.tabId !== runtimeTabId) continue
      revoked = true
      record.controller?.abort()
      clearTimeout(record.timer)
      clearTimeout(record.retentionTimer)
      record.unsubscribe()
      record.frames.length = 0
      this.activeRecordings.delete(id)
    }
    if (!revoked) return
    this.deps.registry.setRecording({ active: false })
    const tab = this.deps.registry.get(runtimeTabId)
    if (tab && !tab.crashed)
      void this.sendRaw(tab, "Page.stopScreencast", undefined, 1).catch(() => undefined)
  }
  forgetClosedTab(runtimeTabId: string): void {
    this.releasedTabs.delete(runtimeTabId)
  }

  /**
   * Finalization boundary for the installed Chrome extension. Raw JPEG frames
   * travel only on the existing authenticated native/Desktop carrier, never
   * to the broker/model. An exact tab/owner recheck runs AFTER optional WebM
   * encoding and BEFORE the sole exclusive filesystem write.
   */
  async finalizeChromeRecording(
    raw: unknown,
    expectedTabId: string,
    isStillOwned: () => boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const input = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}
    const recordingId = input["recordingId"]
    const format = input["format"]
    const startedAt = input["startedAt"]
    const stoppedAt = input["stoppedAt"]
    const maxBytes = input["maxBytes"]
    const frames = input["frames"]
    if (typeof recordingId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(recordingId) ||
      input["tabId"] !== expectedTabId ||
      (format !== "webm" && format !== "jpeg-sequence") ||
      typeof startedAt !== "number" || typeof stoppedAt !== "number" ||
      !Number.isSafeInteger(startedAt) || !Number.isSafeInteger(stoppedAt) ||
      stoppedAt < startedAt || stoppedAt - startedAt > 65_000 ||
      typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) ||
      maxBytes < 65_536 || maxBytes > 25 * 1024 * 1024 ||
      !Array.isArray(frames))
      throw new BrowserOperationFailedError("Invalid or out-of-scope Chrome recording response")
    const data = frames as string[]
    if (!data.length || data.length > 720 ||
      data.some((frame) => typeof frame !== "string" || frame.length > 2 * 1024 * 1024))
      throw new BrowserOperationFailedError("Chrome recording frame bounds were violated")
    if (data.reduce((bytes: number, frame: string) => bytes + frame.length, 0) > maxBytes)
      throw new BrowserOperationFailedError("Chrome recording exceeded its granted memory budget")
    try {
      validateCapturedJpegs(data as string[])
    } catch {
      throw new BrowserOperationFailedError("Chrome sent invalid or inconsistent JPEG frames")
    }
    if (!isStillOwned() || signal?.aborted)
      throw new BrowserControlInterruptedError("Chrome recording ownership was revoked before finalization")
    let artifactBytes: Buffer
    try {
      artifactBytes = format === "webm"
        ? await encodeWebM(data, { maxOutputBytes: maxBytes, timeoutMs: 45_000, signal })
        : Buffer.from(framesToHtml(data), "utf8")
    } catch {
      if (!isStillOwned() || signal?.aborted)
        throw new BrowserControlInterruptedError("Chrome recording was revoked during encoding")
      throw new BrowserOperationFailedError("Chrome recording could not be encoded into a valid bounded artifact")
    }
    if (!isStillOwned() || signal?.aborted)
      throw new BrowserControlInterruptedError("Chrome recording ownership was revoked during finalization")
    if (artifactBytes.byteLength > maxBytes)
      throw new BrowserOperationFailedError("Chrome recording artifact exceeded the granted size limit")
    const ext = format === "webm" ? "webm" : "html"
    const mime = format === "webm" ? "video/webm" : "text/html"
    const dir = this.deps.recordingDirectory
    mkdirSync(dir, { recursive: true })
    const artifactPath = join(dir, `${recordingId}.${ext}`)
    writeFileSync(artifactPath, artifactBytes, { flag: "wx" })
    return {
      recording: {
        recordingId, stoppedAt, durationMs: stoppedAt - startedAt,
        sizeBytes: artifactBytes.byteLength,
        artifact: {
          type: "file", mime, path: artifactPath,
          url: `file://${artifactPath.replace(/\\/g, "/")}`,
        },
      },
    }
  }
  /** Cancel a logical tab that was requested but has not attached yet. Used by
   * user close/engine teardown so an agent `open` never waits for its timeout
   * after main has already revoked that lifetime. */
  cancelPendingOpen(runtimeTabId: string, message = "Browser tab closed before attachment"): boolean {
    const pending = this.pendingOpens.get(runtimeTabId)
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingOpens.delete(runtimeTabId)
    pending.reject(new BrowserControlInterruptedError(message))
    return true
  }
  /** Apply pending-open ownership/activation before GuestRegistry publishes the
   * first attached state. This prevents a one-frame/user-owned authority leak. */
  prepareOpen(runtimeTabId: string, tab: GuestRecord): void {
    const pending = this.pendingOpens.get(runtimeTabId)
    if (!pending) return
    if (pending.lifecycleGeneration !== tab.lifecycleGeneration) return
    if (pending.principal) {
      tab.owner = ownerForBrowserPrincipal(pending.principal)
    } else if (pending.inheritOwnerFrom) {
      const source = this.deps.registry.get(pending.inheritOwnerFrom)
      if (source) tab.owner = source.owner
    }
    if (pending.principal || pending.inheritOwnerFrom) this.deps.registry.activate(runtimeTabId)
  }
  /** Engine calls this after the configured guest has been published. */
  resolveOpen(runtimeTabId: string, tab: GuestRecord): void {
    const pending = this.pendingOpens.get(runtimeTabId)
    if (!pending) return
    if (pending.lifecycleGeneration !== tab.lifecycleGeneration) return
    clearTimeout(pending.timer)
    this.pendingOpens.delete(runtimeTabId)
    pending.resolve(tab)
  }
  async dispatch(
    tabId: string | undefined,
    operation: BrowserOperation,
    context: BrowserDispatchContext,
  ): Promise<Record<string, unknown>> {
    const principal =
      context.principal ?? (context.sessionId ? { kind: "session" as const, sessionId: context.sessionId } : undefined)
    switch (operation.name) {
      case "status":
        return (await this.status(tabId)) as unknown as Record<string, unknown>
      case "open":
        if (!principal) throw new BrowserPermissionDeniedError()
        return (await this.open(operation.input, principal)) as unknown as Record<string, unknown>
      case "claim":
        if (!principal) throw new BrowserPermissionDeniedError()
        return (await this.claim(operation.input, principal)) as unknown as Record<string, unknown>
      case "release":
        if (!principal) throw new BrowserPermissionDeniedError()
        return (await this.releaseTab(operation.input, principal)) as unknown as Record<string, unknown>
      case "set_tab_owner":
        return (await this.setTabOwner(operation.input)) as unknown as Record<string, unknown>
      case "navigate":
        return (await this.navigate(tabId, operation.input)) as unknown as Record<string, unknown>
      case "resize":
        return (await this.resize(tabId, operation.input)) as unknown as Record<string, unknown>
      case "set_appearance":
        return (await this.setAppearance(operation.input)) as unknown as Record<string, unknown>
      case "snapshot":
        return (await this.snapshot(tabId, operation.input)) as unknown as Record<string, unknown>
      case "screenshot":
        return (await this.screenshot(tabId, operation.input)) as unknown as Record<string, unknown>
      case "visual_capture":
        return (await this.visualRun(tabId, "capture", operation.input, context)) as unknown as Record<string, unknown>
      case "visual_diff":
        return (await this.visualRun(tabId, "diff", operation.input, context)) as unknown as Record<string, unknown>
      case "visual_record":
        return (await this.visualRun(tabId, "record", operation.input, context)) as unknown as Record<string, unknown>
      case "click":
        return (await this.click(tabId, operation.input)) as unknown as Record<string, unknown>
      case "type":
        return (await this.type(tabId, operation.input)) as unknown as Record<string, unknown>
      case "press":
        return (await this.press(tabId, operation.input)) as unknown as Record<string, unknown>
      case "scroll":
        return (await this.scroll(tabId, operation.input)) as unknown as Record<string, unknown>
      case "evaluate":
        return (await this.evaluateOp(tabId, operation.input)) as unknown as Record<string, unknown>
      case "webmcp_list":
        return await this.webMcp(tabId, operation.input)
      case "webmcp_call":
        return await this.webMcp(tabId, operation.input)
      case "wait_for":
        return (await this.waitFor(tabId, operation.input)) as unknown as Record<string, unknown>
      case "observe":
        return await this.observe(tabId, operation.input, context)
      case "recording_start":
        if (!principal) throw new BrowserPermissionDeniedError()
        return (await this.recordingStart(tabId, operation.input, principal)) as unknown as Record<string, unknown>
      case "recording_stop":
        if (!principal) throw new BrowserPermissionDeniedError()
        return (await this.recordingStop(tabId, operation.input, principal, context)) as unknown as Record<string, unknown>
      case "close":
        if (!principal) throw new BrowserPermissionDeniedError()
        return (await this.close(tabId, operation.input, principal)) as unknown as Record<string, unknown>
      case "highlight":
        return (await this.highlight(tabId, operation.input)) as unknown as Record<string, unknown>
      case "annotate":
        return (await this.annotate(tabId, operation.input)) as unknown as Record<string, unknown>
      case "query":
        return (await this.query(tabId, operation.input)) as unknown as Record<string, unknown>
      case "profiler_start":
        return (await this.profilerStart(tabId, operation.input as { component?: string })) as unknown as Record<
          string,
          unknown
        >
      case "profiler_stop":
        return (await this.profilerStop(tabId, operation.input as { component?: string })) as unknown as Record<
          string,
          unknown
        >
      case "react_inspect":
        return (await this.reactInspect(tabId, operation.input)) as unknown as Record<string, unknown>
      case "refresh":
        return (await this.refresh(operation.input)) as unknown as Record<string, unknown>
      case "duplicate":
        return (await this.duplicate(operation.input)) as unknown as Record<string, unknown>
      case "set_muted":
        return (await this.setMuted(operation.input)) as unknown as Record<string, unknown>
      case "open_devtools":
        return (await this.openDevtools(tabId, operation.input as { tabId?: string })) as unknown as Record<
          string,
          unknown
        >
      case "hard_reload":
        return (await this.hardReload(operation.input)) as unknown as Record<string, unknown>
      case "clear_cookies":
        return (await this.clearCookies(operation.input)) as unknown as Record<string, unknown>
      case "clear_cache":
        return (await this.clearCache(operation.input)) as unknown as Record<string, unknown>
      case "extensions_list":
        return (await this.extensionsList(tabId, operation.input as { tabId?: string })) as unknown as Record<
          string,
          unknown
        >
      case "extension_set_enabled":
        return (await this.extensionSetEnabled(operation.input)) as unknown as Record<string, unknown>
      default:
        throw new BrowserUnsupportedOperationError(`Unknown operation`)
    }
  }

  private async visualRun(
    tabId: string | undefined,
    operation: "capture" | "diff" | "record",
    input: VisualCaptureInput | VisualDiffInput | VisualRecordInput,
    context: BrowserDispatchContext,
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId ?? tabId)
    const selector = await this.resolveVisualTargetSelector(tab, input.target)
    const normalizedInput = {
      ...input,
      target: selector ? { kind: "css" as const, selector } : { kind: "document" as const },
    }
    return this.deps.visual.run(
      tab,
      operation,
      normalizedInput,
      context,
      this.deps.registry.getAppearance(),
    ) as unknown as Promise<Record<string, unknown>>
  }
  // --- status -----------------------------------------------------------------
  private async status(tabId: string | undefined): Promise<StatusOutput> {
    const hostState = this.deps.getHostState?.() ?? {
      connected: true,
      hostId: "",
      hostEpoch: 0,
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      windowId: this.deps.registry.list()[0]?.windowId ?? "",
    }
    const active = this.activeTab(tabId)
    const guest: WireBrowserState["guest"] = {
      windowId: hostState.windowId,
      state: active ? (active.crashed ? "crashed" : "attached") : "detached",
      ...(active
        ? {
            activeTab: {
              tabId: active.runtimeTabId,
              url: active.url,
              title: active.title,
              readyState: active.crashed
                ? "LoadFailed"
                : active.loading || active.readyState !== "complete"
                  ? "Loading"
                  : "Success",
              viewport: active.viewport ?? { width: 0, height: 0, dpr: 1, scrollX: 0, scrollY: 0 },
            },
          }
        : {}),
    }
    return {
      status: {
        connected: hostState.connected,
        host: { hostId: hostState.hostId, protocolVersion: hostState.protocolVersion, hostEpoch: hostState.hostEpoch },
        guest,
        appearance: this.deps.registry.getAppearance(),
        recording: this.deps.registry.getRecording(),
      },
      tabs: this.deps.registry.list().map((record) => ({
        tabId: record.runtimeTabId,
        url: record.url,
        title: record.title,
        active: record === this.deps.registry.activeTab,
        owner: record.owner,
        muted: record.muted,
      })),
    }
  }
  // --- open / navigate / close ------------------------------------------------
  private async open(input: OpenInput, principal: BrowserPrincipal): Promise<OpenOutput> {
    const owner = ownerForBrowserPrincipal(principal)
    // Named tab: claim-and-navigate (D6) or navigate the controller's own tab.
    if (input.tabId !== undefined) {
      const tab = this.resolveTab(input.tabId)
      // Broker is authoritative; the host double-checks (defense in depth).
      const gate = canDispatchTab(tab.owner, principal)
      if (gate === "other-agent") throw new BrowserPermissionDeniedError()
      if (gate === "user-owned" && input.claim !== true) throw new BrowserPermissionDeniedError()
      if (input.claim === true && gate === "user-owned") {
        if (this.releasedTabs.has(tab.runtimeTabId))
          throw new BrowserPermissionDeniedError("Released tab requires a fresh human assignment")
        await this.invalidateObservation(tab.runtimeTabId)
        this.invalidateRecording(tab.runtimeTabId)
        this.deps.registry.setOwner(tab.runtimeTabId, owner)
      }
      const from = tab.url
      await this.withControl(tab, "navigate", async (send) => {
        await send("Page.navigate", { url: input.url })
        await this.waitForNavigation(tab.runtimeTabId)
      })
      const viewport = await this.readViewport(tab)
      return {
        opened: {
          tabId: tab.runtimeTabId,
          url: tab.url || input.url,
          title: tab.title,
          readyState: "Success",
          viewport,
          owner,
        },
      }
    }
    // Fresh tab: the created tab is owned by the requesting controller (D2/D6).
    const runtimeTabId = randomUUID()
    const pending = new Promise<GuestRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.pendingOpens.get(runtimeTabId)
        if (!current) return
        this.pendingOpens.delete(runtimeTabId)
        this.deps.onTabRequestExpired(runtimeTabId, current.lifecycleGeneration)
        reject(new BrowserTimeoutError("open", OPEN_ATTACH_TIMEOUT_MS))
      }, OPEN_ATTACH_TIMEOUT_MS)
      timer.unref?.()
      this.pendingOpens.set(runtimeTabId, { resolve, reject, timer, principal, lifecycleGeneration: 0 })
    })
    const lifecycleGeneration = this.deps.onTabRequest({
      tabId: runtimeTabId,
      url: input.url,
      activate: input.activate ?? false,
    })
    const pendingEntry = this.pendingOpens.get(runtimeTabId)
    if (pendingEntry) pendingEntry.lifecycleGeneration = lifecycleGeneration
    const attached = await pending
    const viewport = await this.readViewport(attached)
    return {
      opened: {
        tabId: attached.runtimeTabId,
        url: attached.url || input.url,
        title: attached.title,
        readyState: "Success",
        viewport,
        owner,
      },
    }
  }
  /** Explicit claim (D6): flip a user tab to this controller — first-come-wins. */
  private async claim(input: ClaimInput, principal: BrowserPrincipal): Promise<ClaimOutput> {
    const owner = ownerForBrowserPrincipal(principal)
    const tab = this.resolveTab(input.tabId)
    const gate = canClaimTab(tab.owner, principal)
    if (gate === "denied") throw new BrowserPermissionDeniedError()
    if (gate === "ok") {
      if (this.releasedTabs.has(tab.runtimeTabId))
        throw new BrowserPermissionDeniedError("Released tab requires a fresh human assignment")
      await this.invalidateObservation(tab.runtimeTabId)
      this.invalidateRecording(tab.runtimeTabId)
      this.deps.registry.setOwner(tab.runtimeTabId, owner)
    }
    // Idempotent for the session's own tab.
    return { claimed: { tabId: tab.runtimeTabId, owner } }
  }
  /** An owner may voluntarily return control to the user; the operation
   * cannot choose any other owner or mint a resume/claim capability. */
  private async releaseTab(input: { tabId: string }, principal: BrowserPrincipal) {
    const tab = this.resolveTab(input.tabId)
    if (canDispatchTab(tab.owner, principal) !== "ok")
      throw new BrowserPermissionDeniedError()
    await this.invalidateObservation(tab.runtimeTabId)
    this.invalidateRecording(tab.runtimeTabId)
    const owner = { kind: "user" as const }
    this.deps.registry.setOwner(tab.runtimeTabId, owner)
    this.releasedTabs.add(tab.runtimeTabId)
    return { released: { tabId: tab.runtimeTabId, owner } }
  }
  /** Broker-minted control op (D7): set the tab's owner to ANY value the user
   * chose. An agent tool can never invoke this — only `assign` mints it. */
  private async setTabOwner(input: SetTabOwnerInput): Promise<SetTabOwnerOutput> {
    const owner = input.owner
    if (!owner || (owner.kind !== "user" &&
      !(owner.kind === "agent" && typeof owner.sessionId === "string" && owner.sessionId.length > 0) &&
      !(owner.kind === "external" && typeof owner.principalId === "string" && owner.principalId.length > 0)))
      throw new BrowserOperationFailedError("Broker-controlled tab assignment requires a valid owner")
    const tab = this.resolveTab(input.tabId)
    await this.invalidateObservation(tab.runtimeTabId)
    this.invalidateRecording(tab.runtimeTabId)
    this.deps.registry.setOwner(tab.runtimeTabId, input.owner)
    if (input.owner.kind === "user") this.releasedTabs.add(tab.runtimeTabId)
    else this.releasedTabs.delete(tab.runtimeTabId)
    return { assigned: { tabId: tab.runtimeTabId, owner: input.owner } }
  }
  private async navigate(
    tabId: string | undefined,
    input: { url: string; waitUntil?: string },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    await this.invalidateObservation(tab.runtimeTabId)
    const from = tab.url
    await this.withControl(tab, "navigate", async (send) => {
      await send("Page.navigate", { url: input.url })
      await this.waitForNavigation(tab.runtimeTabId)
    })
    const viewport = await this.readViewport(tab)
    return {
      navigated: {
        tabId: tab.runtimeTabId,
        url: tab.url || input.url,
        title: tab.title,
        readyState: "Success",
        redirectedFrom: from === input.url || from === "" ? undefined : from,
        viewport,
      },
    }
  }
  private async close(
    tabId: string | undefined,
    input: { tabId?: string },
    principal: BrowserPrincipal,
  ): Promise<Record<string, unknown>> {
    const target = input.tabId ?? tabId
    const tab = target ? this.deps.registry.get(target) : this.deps.registry.activeTab
    if (!tab) throw new BrowserTabNotFoundError(target)
    // Broker is authoritative; the host double-checks ownership (own tab only).
    if (canDispatchTab(tab.owner, principal) !== "ok") throw new BrowserPermissionDeniedError()
    const wasActive = this.deps.registry.activeTab?.runtimeTabId === tab.runtimeTabId
    await this.invalidateObservation(tab.runtimeTabId)
    this.invalidateRecording(tab.runtimeTabId)
    this.deps.onTabClose(tab.runtimeTabId)
    this.deps.registry.remove(tab.runtimeTabId)
    this.deps.onTabClosed(tab.runtimeTabId)
    return {
      closed: {
        tabId: tab.runtimeTabId,
        wasActive,
        guestsRemaining: this.deps.registry.size,
      },
    }
  }
  // --- host-internal context-menu ops (D8/D8a/D8b; never on the broker wire) ---
  private async refresh(input: RefreshTabInput): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId)
    await this.invalidateObservation(tab.runtimeTabId)
    tab.webContents.reload()
    return { refreshed: { tabId: tab.runtimeTabId } }
  }
  private async duplicate(input: DuplicateTabInput): Promise<Record<string, unknown>> {
    const source = this.resolveTab(input.tabId)
    const runtimeTabId = randomUUID()
    const pending = new Promise<GuestRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.pendingOpens.get(runtimeTabId)
        if (!current) return
        this.pendingOpens.delete(runtimeTabId)
        this.deps.onTabRequestExpired(runtimeTabId, current.lifecycleGeneration)
        reject(new BrowserTimeoutError("duplicate", OPEN_ATTACH_TIMEOUT_MS))
      }, OPEN_ATTACH_TIMEOUT_MS)
      timer.unref?.()
      this.pendingOpens.set(runtimeTabId, {
        resolve,
        reject,
        timer,
        inheritOwnerFrom: source.runtimeTabId,
        lifecycleGeneration: 0,
      })
    })
    const lifecycleGeneration = this.deps.onTabRequest({ tabId: runtimeTabId, url: source.url, activate: true })
    const pendingEntry = this.pendingOpens.get(runtimeTabId)
    if (pendingEntry) pendingEntry.lifecycleGeneration = lifecycleGeneration
    const attached = await pending
    return { duplicated: { tabId: attached.runtimeTabId, url: attached.url || source.url } }
  }
  private async setMuted(input: SetMutedInput): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId)
    tab.webContents.setAudioMuted(input.muted)
    this.deps.registry.setMuted(tab.runtimeTabId, input.muted)
    return { muted: { tabId: tab.runtimeTabId, muted: input.muted } }
  }
  // --- host-internal browser chrome ops (D10) ----------------------------------
  // DevTools/CDebugger handoff (ported from T3): Chromium will not peacefully
  // share a debugger target between the engine's attached debugger session and
  // an open DevTools. So:
  //   - if DevTools is already open, just focus it;
  //   - otherwise detach the engine's debugger session, open detached
  //     DevTools, and RE-ATTACH the engine session (re-applying emulated media)
  //     on DevTools close.
  // Opening DevTools mid-annotation-session must DEGRADE TO DOM-ONLY CONTEXT
  // WITHOUT CRASHING: the annotation controller's capture transaction tolerates
  // a detached/conflicting debugger (it captures via capturePage, not CDP), and
  // the control session simply re-attaches when DevTools closes. Any failure is
  // swallowed and reported as a non-crashing devtools result.
  private async openDevtools(
    envelopeTabId: string | undefined,
    input: { tabId?: string },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId ?? envelopeTabId)
    const wc = tab.webContents
    try {
      if (wc.isDevToolsOpened()) {
        // Already open (detached) — there is no public API to refocus detached
        // DevTools, so just report it as open rather than re-detaching.
        return { devtools: { tabId: tab.runtimeTabId, open: true, focused: true } }
      }
      // Give the engine's control session back its debugger target before
      // DevTools takes over, so the handoff is clean rather than a conflict.
      this.deps.sessions.detach(wc.id)
      wc.openDevTools({ mode: "detach" })
      wc.once("devtools-closed", () => {
        // Re-attach on close and re-apply emulated media (which lives in the
        // CDP session, not the WebContents). Never let a failure here crash
        // the host — it is best-effort recovery of a control capability.
        this.deps.sessions.reattach(wc, tab.runtimeTabId).catch((error: unknown) => {
          this.deps.logger?.error?.("browser devtools re-attach failed", {
            tabId: tab.runtimeTabId,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      })
      return { devtools: { tabId: tab.runtimeTabId, open: true } }
    } catch (error) {
      return { devtools: { tabId: tab.runtimeTabId, open: wc.isDevToolsOpened(), error: String(error) } }
    }
  }
  private async hardReload(input: RefreshTabInput): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId)
    await this.invalidateObservation(tab.runtimeTabId)
    tab.webContents.reloadIgnoringCache()
    return { reloaded: { tabId: tab.runtimeTabId, hard: true } }
  }
  private async clearCookies(input: RefreshTabInput): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId)
    await tab.webContents.session.clearStorageData({ storages: ["cookies"] })
    return { cleared: { tabId: tab.runtimeTabId, scope: "cookies" } }
  }
  private async clearCache(input: RefreshTabInput): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId)
    await tab.webContents.session.clearCache()
    return { cleared: { tabId: tab.runtimeTabId, scope: "cache" } }
  }
  private async extensionsList(
    envelopeTabId: string | undefined,
    input: { tabId?: string },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId ?? envelopeTabId)
    const extensions = tab.webContents.session.extensions.getAllExtensions().map((extension) => ({
      id: extension.id,
      name: extension.name,
      version: extension.version,
      enabled: true,
    }))
    const byId = new Map(extensions.map((extension) => [extension.id, extension]))
    // Removed-but-known extensions (toggled off in this host session) stay
    // listed so the menu can re-enable them from their stashed path.
    for (const [id, known] of this.disabledExtensions) {
      if (!byId.has(id)) byId.set(id, { id, name: known.name, version: known.version, enabled: false })
    }
    return { extensions: [...byId.values()] }
  }
  private async extensionSetEnabled(input: ExtensionToggleInput): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId)
    const session = tab.webContents.session
    if (input.enabled) {
      const known = this.disabledExtensions.get(input.extensionId)
      if (!known)
        throw new BrowserOperationFailedError(
          `Extension "${input.extensionId}" is not known; it must be loaded from its path`,
        )
      await session.extensions.loadExtension(known.path)
      this.disabledExtensions.delete(input.extensionId)
      return { extension: { id: input.extensionId, enabled: true } }
    }
    const existing = session.extensions.getExtension(input.extensionId)
    if (existing) {
      this.disabledExtensions.set(input.extensionId, {
        path: existing.path,
        name: existing.name,
        version: existing.version,
      })
      session.extensions.removeExtension(input.extensionId)
    }
    return { extension: { id: input.extensionId, enabled: false } }
  }
  // --- resize / appearance ----------------------------------------------------
  private async resize(
    tabId: string | undefined,
    input: { width: number; height: number; deviceScaleFactor?: number },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    const width = Math.max(1, Math.round(input.width))
    const height = Math.max(1, Math.round(input.height))
    const dpr = input.deviceScaleFactor ?? 1
    await this.withControl(tab, "resize", async (send) => {
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: dpr,
        mobile: false,
        screenWidth: width,
        screenHeight: height,
      })
    })
    const viewport = await this.readViewport(tab)
    return {
      resized: { width, height, dpr, actualWidth: viewport.width, actualHeight: viewport.height },
    }
  }
  private async setAppearance(input: { appearance: "light" | "dark" | "system" }): Promise<Record<string, unknown>> {
    const effective: "light" | "dark" =
      input.appearance === "system" ? (nativeTheme.shouldUseDarkColors ? "dark" : "light") : input.appearance
    this.deps.registry.setAppearance(input.appearance)
    const tab = this.deps.registry.activeTab
    if (tab) {
      await this.withControl(tab, "set_appearance", async (send) => {
        await send("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: effective }],
        })
      })
    }
    return { appearance: input.appearance, effective }
  }
  // --- snapshot (premium: refs + selector synthesis + state) -------------------
  private async snapshot(tabId: string | undefined, input: SnapshotInput): Promise<SnapshotOutput> {
    const tab = this.resolveTab(input.tabId ?? tabId)
    const maxDepth = Math.min(16, Math.max(1, input.maxDepth ?? 4))
    const includeHidden = input.includeHidden === true
    const version = this.deps.registry.bumpSnapshotVersion(tab.runtimeTabId)
    const result = await this.withControl(tab, "snapshot", async (send) => {
      const frameBefore = await send("Page.getFrameTree") as { frameTree?: { frame?: { loaderId?: string } } }
      const documentId = frameBefore?.frameTree?.frame?.loaderId
      if (!documentId) throw new BrowserOperationFailedError("Cannot bind snapshot to a stable Electron document identity")
      const scan = (await this.evaluate(send, interactiveElementsScanScript(includeHidden), true)) as
        | { error: string }
        | {
            elements: Array<Record<string, unknown>>
            text: string
            truncated: boolean
            count: number
            viewport: { width: number; height: number; dpr: number; scrollX: number; scrollY: number }
            title: string
            readyState: string
            url: string
          }
        | null
      if (scan && "error" in scan) throw new BrowserOperationFailedError(scan.error)
      const axTree = await send("Accessibility.getFullAXTree").catch(() => undefined)
      const frameAfter = await send("Page.getFrameTree") as { frameTree?: { frame?: { loaderId?: string } } }
      if (frameAfter?.frameTree?.frame?.loaderId !== documentId)
        throw new BrowserStaleRefError("snapshot", version, version)
      const tree = input.format === "text" ? [] : buildA11yTree(axTree, maxDepth, includeHidden)
      return { scan, tree, documentId }
    })
    if (tab.snapshotVersion !== version)
      throw new BrowserStaleRefError("snapshot", tab.snapshotVersion, version)
    const scan = result.scan
    const elements: SnapshotElement[] = []
    const refs = new Map<string, SnapshotRef>()
    if (scan && "elements" in scan) {
      for (const raw of scan.elements) {
        const ref = typeof raw["ref"] === "string" ? raw["ref"] : `e${elements.length + 1}`
        const rect = asRect(raw["rect"])
        const center = asPoint(raw["center"]) ?? {
          x: Math.round(rect.x + rect.width / 2),
          y: Math.round(rect.y + rect.height / 2),
        }
        const selector = asSelector(raw["selector"])
        const locator = raw["locator"] && isLocator(raw["locator"]) ? (raw["locator"] as Locator) : undefined
        if (selector?.value && typeof raw["identity"] === "string" && raw["identity"]) refs.set(ref, {
          x: center.x,
          y: center.y,
          selector: selector.value,
          documentId: result.documentId,
          identity: raw["identity"],
          ...(locator ? { locator } : {}),
        })
        elements.push({
          ref,
          role: typeof raw["role"] === "string" ? raw["role"] : "generic",
          name: typeof raw["name"] === "string" ? raw["name"] : "",
          selector: selector ?? { kind: "structural", value: "", confidence: "low" },
          rect,
          center,
          state: toElementState(raw["state"]),
          ...(locator ? { locator } : {}),
        })
      }
    }
    if (tab.snapshotVersion !== version)
      throw new BrowserStaleRefError("snapshot", tab.snapshotVersion, version)
    this.deps.registry.setSnapshotRefs(tab.runtimeTabId, refs)
    const viewport =
      scan && "viewport" in scan
        ? { ...scan.viewport, dpr: scan.viewport.dpr }
        : { width: 0, height: 0, dpr: 1, scrollX: 0, scrollY: 0 }
    return {
      snapshot: {
        tabId: tab.runtimeTabId,
        url: scan && "url" in scan ? String(scan.url) : tab.url,
        tree: result.tree,
        elements,
        text: scan && "text" in scan ? scan.text : "",
        truncated: scan && "truncated" in scan ? scan.truncated : false,
        count: scan && "count" in scan ? scan.count : elements.length,
        viewport,
        snapshotVersion: version,
      },
    }
  }
  private async screenshot(tabId: string | undefined, input: ScreenshotInput): Promise<ScreenshotOutput> {
    const tab = this.resolveTab(input.tabId ?? tabId)
    let viewport = await this.readViewport(tab)
    if (viewport.width === 0 || viewport.height === 0) {
      await this.resize(tab.runtimeTabId, { width: 1440, height: 900 })
      viewport = await this.readViewport(tab)
    }
    return this.withControl(tab, "screenshot", async (send) => {
      const format = input.format ?? "png"
      await this.evaluate(send, `(() => {
        const selector = "[data-openfork-screenshot-overlay]";
        if (document.querySelector(selector)) return true;
        const style = document.createElement("style");
        style.setAttribute("data-openfork-screenshot-overlay", "");
        style.textContent = "[data-openfork-annotation-ui]{display:none!important}";
        (document.head || document.documentElement).appendChild(style);
        return true;
      })()`, true)
      try {
        const params =
          format === "jpeg"
            ? {
                format,
                quality: Math.max(1, Math.min(100, input.quality ?? RECORDING_JPEG_QUALITY)),
                fromSurface: true,
                captureBeyondViewport: input.fullPage ?? false,
              }
            : { format, fromSurface: true, captureBeyondViewport: input.fullPage ?? false }
        const captured = (await send("Page.captureScreenshot", params)) as { data?: unknown }
        if (typeof captured.data !== "string")
          throw new BrowserOperationFailedError("Screenshot capture returned no image data")
        const buffer = decodeScreenshotData(captured.data, format)
        const dir = this.deps.recordingDirectory
        mkdirSync(dir, { recursive: true })
        const timestamp = Date.now()
        const ext = format === "jpeg" ? "jpg" : "png"
        const artifactPath = join(dir, `screenshot-${timestamp}.${ext}`)
        writeFileSync(artifactPath, buffer)
        return {
          screenshot: {
            tabId: tab.runtimeTabId,
            url: tab.url,
            title: tab.title,
            mime: format === "jpeg" ? "image/jpeg" : "image/png",
            data: captured.data,
            width: viewport.width,
            height: viewport.height,
            viewport,
            capturedAt: timestamp,
            path: artifactPath,
          },
        }
      } finally {
        await this.evaluate(send, `(() => {
          document.querySelectorAll("[data-openfork-screenshot-overlay]").forEach((node) => node.remove());
          return true;
        })()`, true).catch(() => undefined)
      }
    })
  }
  // --- click / highlight ------------------------------------------------------
  private async click(tabId: string | undefined, input: ClickInput): Promise<ClickOutput> {
    const tab = this.resolveTab(tabId)
    return this.withControl(tab, "click", async (send) => {
      const { coords, resolved } = await this.resolveTarget(send, tab, input.target)
      const viewport = (await this.evaluate(
        send,
        "({ width: window.innerWidth, height: window.innerHeight })",
        true,
      )) as {
        width: number
        height: number
      }
      if (coords.x < 0 || coords.y < 0 || coords.x > viewport.width || coords.y > viewport.height) {
        throw new BrowserTargetNotFoundError(
          `Click coordinates (${coords.x},${coords.y}) outside viewport ${viewport.width}x${viewport.height}`,
        )
      }
      const button = input.button ?? "left"
      const clickCount = input.clickCount ?? 1
      this.emitPointer(tab.runtimeTabId, "move", coords)
      await sleep(AGENT_CURSOR_MOVE_MS)
      this.emitPointer(tab.runtimeTabId, "click", coords)
      await sleep(AGENT_CURSOR_CLICK_LEAD_MS)
      this.deps.registry.expectAgentInput({
        kind: "pointer",
        x: coords.x,
        y: coords.y,
        button: button === "left" ? 0 : button === "middle" ? 1 : 2,
      })
      const params = { x: coords.x, y: coords.y, button, clickCount, modifiers: modifierMask(input.modifiers) }
      const targetExpr = isCoords(input.target) ? undefined
        : `(${await this.targetExpression(send, tab, input.target)})()`
      const receiptID = randomUUID().replace(/-/g, "")
      const prepared = (await this.evaluate(send,
        prepareClickExpression(coords.x, coords.y, button, receiptID, targetExpr), true)) as
        { ok?: boolean; reason?: string }
      if (prepared?.ok !== true)
        throw new BrowserTargetNotFoundError(`Click target was not actionable: ${prepared?.reason ?? "unknown"}`)
      try {
        await send("Input.dispatchMouseEvent", { ...params, type: "mousePressed" })
        await send("Input.dispatchMouseEvent", { ...params, type: "mouseReleased" })
        const receipt = (await this.evaluate(send, finishClickExpression(receiptID), true)) as
          { ok?: boolean; reason?: string }
        if (receipt?.ok !== true)
          throw new BrowserOperationFailedError(`Native click event was not observed: ${receipt?.reason ?? "unknown"}`)
      } finally {
        await this.evaluate(send, disposeClickExpression(receiptID), true).catch(() => undefined)
      }
      const after = this.deps.registry.get(tab.runtimeTabId)
      return {
        clicked: {
          target: toResolvedTarget(input.target, coords, resolved),
          coords,
          clickCount,
          afterUrl: after?.url || undefined,
          afterTitle: after?.title || undefined,
        },
      }
    })
  }
  /** An observation is scoped to one authorized principal and tab. */
  private async observe(tabId: string | undefined, input: ObserveInput, context: BrowserDispatchContext): Promise<Record<string, unknown>> {
    const principal = context.principal ?? (context.sessionId
      ? { kind: "session" as const, sessionId: context.sessionId } : undefined)
    if (!principal) throw new BrowserPermissionDeniedError()
    const tab = this.resolveTab(tabId)
    if (canDispatchTab(tab.owner, principal) !== "ok") throw new BrowserPermissionDeniedError()
    const principalKey = principal.kind === "session" ? `session:${principal.sessionId}` : `external:${principal.principalId}`
    const key = tab.runtimeTabId
    if (input.action === "start") {
      await this.observationCleanups.get(key)
      const previous = this.observationSubscriptions.get(key)
      if (previous) {
        if (this.observations.status(key, previous.captureId, previous.principalKey)?.active)
          throw new BrowserOperationFailedError("A browser observation is already active on this tab")
        await this.releaseObservation(key)
      }
      const captureId = randomUUID()
      const kind = input.kind ?? "both"
      const observation = this.observations.start(key, captureId,
        { kind, maxEvents: input.maxEvents, durationMs: input.durationMs, filter: input.filter }, principalKey)
      const domains = kind === "console" ? ["Runtime", "Log"] :
        kind === "network" ? ["Network"] : ["Runtime", "Log", "Network"]
      try {
        await this.withControl(tab, "observe", async (send) => {
          const unsubscribe = this.deps.sessions.onTabDebuggerEvent(key, tab.webContents, (method, params) => {
            this.observations.accept(key, method, params)
          })
          const timer = setTimeout(() => {
            if (this.observationSubscriptions.get(key)?.captureId !== captureId) return
            this.observations.stop(key, captureId, "deadline", principalKey)
            void this.releaseObservation(key)
          }, observation.endsAt - observation.startedAt)
          timer.unref?.()
          this.observationSubscriptions.set(key, { captureId, principalKey, unsubscribe, timer, domains })
          for (const domain of domains) await send(`${domain}.enable`, {})
        })
      } catch (error) {
        await this.releaseObservation(key)
        this.observations.cancel(key, captureId, principalKey)
        throw error
      }
      return { observation }
    }
    const state = this.observations.status(key, input.captureId, principalKey)
    if (!state) throw new BrowserTargetNotFoundError("Owned observation does not exist")
    if (!state.active && this.observationSubscriptions.get(key)?.captureId === state.captureId)
      await this.releaseObservation(key)
    if (input.action === "status") return { observation: state }
    if (input.action === "stop") {
      const stopped = this.observations.stop(key, state.captureId, "user", principalKey)
      await this.releaseObservation(key)
      return { observation: stopped }
    }
    if (input.action === "cancel") {
      const cancelled = this.observations.stop(key, state.captureId, "cancelled", principalKey)
      await this.releaseObservation(key)
      this.observations.cancel(key, state.captureId, principalKey)
      return { observation: cancelled }
    }
    if (input.action === "export") {
      const exported = this.observations.exportHar(key, state.captureId, principalKey)
      if (!exported) throw new BrowserInvalidSelectorError("Stop a network capture before exporting sanitized HAR")
      return { observation: { ...state, har: exported.har, harBytes: exported.bytes } }
    }
    throw new BrowserInvalidSelectorError("Unsupported observation action")
  }

  private releaseObservation(tabId: string): Promise<void> {
    const current = this.observationSubscriptions.get(tabId)
    if (!current) return this.observationCleanups.get(tabId) ?? Promise.resolve()
    this.observationSubscriptions.delete(tabId)
    clearTimeout(current.timer)
    current.unsubscribe()
    const tab = this.deps.registry.get(tabId)
    if (!tab || tab.crashed) return Promise.resolve()
    const cleanup = this.withControl(tab, "observe_cleanup", async (send) => {
      for (const domain of current.domains) await send(`${domain}.disable`, {}).catch(() => undefined)
    }).catch(() => undefined)
    this.observationCleanups.set(tabId, cleanup)
    return cleanup.finally(() => {
      if (this.observationCleanups.get(tabId) === cleanup) this.observationCleanups.delete(tabId)
    })
  }

  private async highlight(tabId: string | undefined, input: { target: ElementTarget }): Promise<HighlightOutput> {
    const tab = this.resolveTab(tabId)
    return this.withControl(tab, "highlight", async (send) => {
      const findExpr = await this.targetExpression(send, tab, input.target)
      const result = (await this.evaluate(send, highlightScript(findExpr), true)) as
        | { error: string }
        | { center?: { x: number; y: number } }
        | null
      if (result && "error" in result) throw new BrowserOperationFailedError(result.error)
      const center = result?.center ?? { x: 0, y: 0 }
      return {
        highlighted: {
          target: toResolvedTarget(input.target, center, {
            selector: "",
            confidence: "low",
            rect: { x: center.x, y: center.y, width: 0, height: 0 },
            role: null,
            name: null,
            state: emptyState(),
            display: null,
            position: null,
            zIndex: null,
          }),
          at: { time: Date.now() },
        },
      }
    })
  }
  private async annotate(tabId: string | undefined, input: AnnotateInput): Promise<AnnotateOutput> {
    const tab = this.resolveTab(input.tabId ?? tabId)
    return this.withControl(tab, "annotate", async (send) => {
      const targets = input.targets ?? []
      const annotations = await Promise.all(
        targets.map(async (item) => ({
          expression: await this.targetExpression(send, tab, item.target),
          label: item.label,
          tone: item.tone,
        })),
      )
      const result = (await this.evaluate(
        send,
        annotationScript(annotations, input.clear !== false, input.durationMs),
        true,
      )) as { count?: unknown } | null
      return {
        annotated: {
          tabId: tab.runtimeTabId,
          count: typeof result?.count === "number" ? result.count : 0,
          cleared: input.clear !== false,
          at: { time: Date.now() },
        },
      }
    })
  }
  // --- type / press / scroll --------------------------------------------------
  private async type(
    tabId: string | undefined,
    input: { text: string; target?: ElementTarget; clear?: boolean; submit?: boolean; delayMs?: number },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    return this.withControl(tab, "type", async (send) => {
      validateTypingText(input.text)
      const delayMs = input.delayMs ?? 0
      if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 1000 || [...input.text].length * delayMs > 15000)
        throw new BrowserInvalidSelectorError("Type delay must be a bounded per-character interval")
      const targetExpr = input.target ? `(${await this.targetExpression(send, tab, input.target)})()` : undefined
      const receiptID = randomUUID().replace(/-/g, "")
      const prepared = (await this.evaluate(send, prepareTypingExpression(targetExpr, input.clear === true, receiptID), true)) as
        { ok?: boolean; beforeLength?: number; reason?: string; notFound?: boolean }
      if (prepared?.ok !== true) {
        if (prepared?.notFound || prepared?.reason === "not-found")
          throw new BrowserTargetNotFoundError("Typing target no longer exists")
        throw new BrowserOperationFailedError(`Typing target was not ready: ${prepared?.reason ?? "unknown"}`)
      }
      let result: { ok?: boolean; start?: number; end?: number; reason?: string }
      try {
        const alive = await this.evaluate(send, typingReceiptAliveExpression(receiptID), true)
        if (alive !== true) throw new BrowserTargetNotFoundError("Typing target lost focus or document identity")
        if (input.text.length > 0) {
          const chunks = delayMs > 0 ? [...input.text] : [input.text]
          for (const chunk of chunks) {
            await send("Input.insertText", { text: chunk })
            if (delayMs > 0) await sleep(delayMs)
          }
        } else if (input.clear && (prepared.beforeLength ?? 0) > 0) {
          const key = { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }
          await send("Input.dispatchKeyEvent", { ...key, type: "keyDown" })
          await send("Input.dispatchKeyEvent", { ...key, type: "keyUp" })
        }
        result = (await this.evaluate(send, finishTypingExpression(input.text, input.clear === true, receiptID), true)) as
          { ok?: boolean; start?: number; end?: number; reason?: string }
        if (result?.ok !== true) throw new BrowserOperationFailedError(`Native edit could not be verified: ${result?.reason ?? "unknown"}`)
      } finally {
        await this.evaluate(send, disposeTypingExpression(receiptID), true).catch(() => undefined)
      }
      if (input.submit) {
        const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
        await send("Input.dispatchKeyEvent", { ...key, type: "keyDown", text: "\r" })
        await send("Input.dispatchKeyEvent", { ...key, type: "keyUp" })
      }
      return {
        typed: {
          value: input.text,
          caret: {
            selectionStart: typeof result.start === "number" ? result.start : 0,
            selectionEnd: typeof result.end === "number" ? result.end : input.text.length,
          },
          submitted: input.submit === true,
        },
      }
    })
  }
  private async press(tabId: string | undefined, input: { key: string; target?: ElementTarget }): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    const sequence = cdpKeySequence(input.key)
    return this.withControl(tab, "press", async (send, cleanup) => {
      try {
        await send("Page.bringToFront")
        await send("Emulation.setFocusEmulationEnabled", { enabled: true })
        const target = input.target ? `(${await this.targetExpression(send, tab, input.target)})()` : undefined
        const receiptID = randomUUID().replace(/-/g, "")
        const prepared = (await this.evaluate(send, prepareKeypressExpression(target, receiptID), true)) as
          { ok?: boolean; reason?: string }
        if (prepared?.ok !== true)
          throw new BrowserTargetNotFoundError(`Keyboard target could not be focused: ${prepared?.reason ?? "unknown"}`)
        this.deps.registry.expectAgentInput({ kind: "key", key: sequence.key, code: sequence.code })
        try {
          const base = { key: sequence.key, code: sequence.code, modifiers: sequence.modifiers,
            windowsVirtualKeyCode: sequence.virtualKeyCode, nativeVirtualKeyCode: sequence.virtualKeyCode }
          await send("Input.dispatchKeyEvent", {
            ...base, type: "keyDown",
            ...(sequence.text === undefined ? {} : { text: sequence.text, unmodifiedText: sequence.unmodifiedText }),
          })
          await send("Input.dispatchKeyEvent", { ...base, type: "keyUp" })
          const observed = (await this.evaluate(send,
            finishKeypressExpression(receiptID, sequence.key, sequence.code, sequence.modifiers), true)) as
              { ok?: boolean; reason?: string }
          if (observed?.ok !== true)
            throw new BrowserOperationFailedError(`Native keyboard event was not observed: ${observed?.reason ?? "unknown"}`)
        } finally {
          await this.evaluate(send, disposeKeypressExpression(receiptID), true).catch(() => undefined)
        }
      } finally {
        await cleanup("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => undefined)
      }
      return {
        pressed: { key: input.key, repeat: false, modifiers: cdpModifierNames(sequence.modifiers) },
      }
    })
  }
  private async scroll(
    tabId: string | undefined,
    input: { target?: ElementTarget; delta?: { x?: number; y?: number }; to?: "top" | "bottom" | "start" | "end" },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    return this.withControl(tab, "scroll", async (send) => {
      const targetExpr = input.target ? `(${await this.targetExpression(send, tab, input.target)})()` : undefined
      const result = (await this.evaluate(send, scrollExpression(targetExpr, input), true)) as Record<string, unknown>
      if (result["notFound"]) throw new BrowserTargetNotFoundError("Scroll target not found")
      if (result["notScrollable"]) throw new BrowserTargetNotFoundError(
        "Scroll target is not inside a scrollable container; target the scroll container or omit target to scroll the page",
      )
      if (result["ok"] !== true || !Number.isFinite(result["scrollX"]) || !Number.isFinite(result["scrollY"]) ||
        !result["viewport"]) throw new BrowserOperationFailedError("Scroll state could not be confirmed")
      return { scrolled: { viewport: result["viewport"], scrollX: result["scrollX"], scrollY: result["scrollY"] } }
    })
  }
  // --- WebMCP / evaluate / wait_for --------------------------------------------
  private async webMcp(
    tabId: string | undefined,
    input: WebMcpListInput | WebMcpCallInput,
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(input.tabId ?? tabId)
    return this.withControl(tab, "webmcp", async (send) => {
      const loader = async (): Promise<string> => {
        const tree = await send("Page.getFrameTree", {}) as {
          frameTree?: { frame?: { loaderId?: string } }
        }
        const id = tree?.frameTree?.frame?.loaderId
        if (!id) throw new BrowserOperationFailedError("WebMCP requires a stable main-frame document identity")
        return id
      }
      const before = await loader()
      const call = "name" in input ? input : undefined
      if (call && call.documentId !== before) {
        throw new BrowserControlInterruptedError(
          "WebMCP page has navigated since the tool list was observed; list again before invoking anything.",
        )
      }
      const expression = webMcpExpression(call
        ? { name: call.name, signature: call.signature, input: call.input }
        : null)
      // Once evaluation starts, loss of its reply is ambiguous for calls. Do
      // not turn a website-side effect into an ordinary retryable CDP error.
      let value: unknown
      try {
        value = await this.evaluate(send, expression, true)
      } catch (error) {
        if (!call) throw error
        throw new BrowserError(
          "BrowserControlInterrupted",
          "WebMCP evaluation was interrupted; website action may have executed. Inspect before replay.",
          false,
          undefined,
          "dispatched_unconfirmed",
        )
      }
      if (!value || typeof value !== "object" ||
          typeof (value as { supported?: unknown }).supported !== "boolean") {
        if (!call) throw new BrowserOperationFailedError("WebMCP returned an invalid browser-native registry response")
        throw new BrowserError(
          "BrowserOperationFailed",
          "WebMCP invocation returned an invalid receipt; website action may have executed. Inspect before replay.",
          false, undefined, "dispatched_unconfirmed",
        )
      }
      let after: string
      try {
        after = await loader()
      } catch (error) {
        if (!call) throw error
        throw new BrowserError(
          "BrowserControlInterrupted",
          "WebMCP document identity could not be verified after execution. Inspect before replay.",
          false, undefined, "dispatched_unconfirmed",
        )
      }
      if (after !== before) {
        if (!call) throw new BrowserControlInterruptedError("WebMCP page navigated while discovering tools; list again.")
        throw new BrowserError(
          "BrowserControlInterrupted",
          "WebMCP page navigated during the operation. It may have executed; inspect before replay.",
          false, undefined, "dispatched_unconfirmed",
        )
      }
      return {
        webmcp: { ...(value as Record<string, unknown>), tabId: tab.runtimeTabId, documentId: before },
      }
    })
  }

  private async evaluateOp(
    tabId: string | undefined,
    input: { script: string; args?: unknown[]; awaitPromise?: boolean; maxResultBytes?: number },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    const value = await this.withControl(tab, "evaluate", async (send) =>
      this.evaluate(send, evaluationExpression(input.script, input.args), input.awaitPromise ?? true),
    )
    return { evaluated: boundedEvaluation(value, input.maxResultBytes, this.deps.maxResultBytes) }
  }
  private async waitFor(
    tabId: string | undefined,
    input: {
      condition?: WaitForInput["condition"]
      target?: ElementTarget
      state?: ElementWaitState
      timeoutMs?: number
    },
  ): Promise<WaitForOutput> {
    const tab = this.resolveTab(tabId)
    if (!input.condition && !input.target) throw new BrowserInvalidSelectorError("wait_for requires condition or target")
    const deadline = Date.now() + Math.min(input.timeoutMs ?? 10_000, 60_000)
    const targetExpr = input.target
      ? await this.withControl(tab, "wait_for", async (send) =>
        `(${await this.targetExpression(send, tab, input.target!)})()`)
      : undefined
    const conditionExpr = waitPredicateExpression(input.condition, targetExpr, input.state)
    let satisfied = false
    while (Date.now() < deadline) {
      const result = await this.withControl(tab, "wait_for", async (send) =>
        this.evaluate(send, conditionExpr, true),
      )
      if ((result as { satisfied?: boolean }).satisfied) {
        satisfied = true
        break
      }
      await sleep(WAIT_FOR_POLL_MS)
    }
    if (!satisfied) throw new BrowserTimeoutError("wait_for", input.timeoutMs ?? 10_000)
    return {
      waited: {
        ...(input.condition ? { condition: input.condition } : {}),
        satisfied: true,
        at: { time: Date.now(), url: tab.url, title: tab.title },
      },
    }
  }
  // --- recording --------------------------------------------------------------
  private async recordingStart(
    tabId: string | undefined,
    input: { format?: string; includeAudio?: boolean; maxBytes?: number; maxDurationMs?: number },
    principal: BrowserPrincipal,
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    if (canDispatchTab(tab.owner, principal) !== "ok") throw new BrowserPermissionDeniedError()
    const format = input.format ?? "jpeg-sequence"
    if (format !== "jpeg-sequence" && format !== "webm")
      throw new BrowserUnsupportedOperationError("Continuous GIF encoding is not implemented; choose jpeg-sequence or optional webm")
    if (format === "webm" && !await supportsOptionalWebM())
      throw new BrowserUnsupportedOperationError("WebM requires an available local FFmpeg/libvpx encoder; no encoder is bundled or installed automatically")
    if (input.includeAudio)
      throw new BrowserUnsupportedOperationError("Audio recording is not implemented")
    if (this.activeRecordings.size > 0)
      throw new BrowserOperationFailedError("A continuous browser recording is already active")
    const recordingId = randomUUID()
    const maxBytes = input.maxBytes ?? RECORDING_DEFAULT_MAX_BYTES
    const maxDurationMs = input.maxDurationMs ?? RECORDING_DEFAULT_MAX_DURATION_MS
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 64 * 1024 || maxBytes > RECORDING_DEFAULT_MAX_BYTES)
      throw new BrowserOperationFailedError("Recording maxBytes must be between 65536 and 26214400")
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > RECORDING_DEFAULT_MAX_DURATION_MS)
      throw new BrowserOperationFailedError("Recording duration must be between 1000 and 60000ms")
    const startedAt = Date.now()
    const frames: string[] = []
    let budget = maxBytes
    let record!: ActiveRecording
    const finishCapture = () => {
      if (record.finished) return
      record.finished = true
      record.endedAt = Date.now()
      clearTimeout(record.timer)
      record.unsubscribe()
      this.deps.registry.setRecording({ active: false })
      void this.sendRaw(tab, "Page.stopScreencast", undefined, 1).catch(() => undefined)
    }
    const unsubscribe = this.deps.sessions.onScreencastFrame((sourceTabId, params) => {
      if (sourceTabId !== tab.runtimeTabId) return
      if (typeof params["sessionId"] === "number") {
        this.sendRaw(tab, "Page.screencastFrameAck", { sessionId: params["sessionId"] }, 1).catch(() => undefined)
      }
      if (record.finished || record.stopping || typeof params["data"] !== "string") return
      // Frames are untrusted CDP messages: bounded count, valid encoded bytes,
      // no unbounded capture even when the host emits tiny or empty frames.
      if (!params["data"] || !/^[A-Za-z0-9+/]+={0,2}$/.test(params["data"])) return
      if (budget < params["data"].length || frames.length >= 720) {
        finishCapture()
        return
      }
      budget -= params["data"].length
      frames.push(params["data"])
    })
    const timer = setTimeout(finishCapture, maxDurationMs)
    const retentionTimer = setTimeout(
      () => this.invalidateRecording(tab.runtimeTabId), maxDurationMs + 5 * 60_000,
    )
    timer.unref?.()
    retentionTimer.unref?.()
    record = {
      recordingId, tabId: tab.runtimeTabId, startedAt, frames, timer, retentionTimer, unsubscribe,
      finished: false, stopping: false, format, maxBytes, controller: new AbortController(),
    }
    this.activeRecordings.set(recordingId, record)
    this.deps.registry.setRecording({ active: true, recordingId })
    try {
      await this.withControl(tab, "recording_start", async (send) => {
        await send("Page.startScreencast", {
          format: "jpeg",
          quality: RECORDING_JPEG_QUALITY,
          maxWidth: MAX_SCREENSHOT_WIDTH,
          everyNthFrame: 1,
        })
      })
      if (this.activeRecordings.get(recordingId) !== record ||
        canDispatchTab(tab.owner, principal) !== "ok")
        throw new BrowserControlInterruptedError("Recording ownership was revoked during startup")
    } catch (error) {
      if (!tab.crashed)
        await this.sendRaw(tab, "Page.stopScreencast", undefined, 1).catch(() => undefined)
      clearTimeout(timer)
      clearTimeout(retentionTimer)
      unsubscribe()
      this.activeRecordings.delete(recordingId)
      this.deps.registry.setRecording({ active: false })
      throw error
    }
    return {
      recording: { recordingId, format, startedAt, tabId: tab.runtimeTabId },
    }
  }
  private async recordingStop(
    tabId: string | undefined,
    input: { recordingId?: string },
    principal: BrowserPrincipal,
    context: BrowserDispatchContext,
  ): Promise<Record<string, unknown>> {
    const ownedTab = this.resolveTab(tabId)
    if (canDispatchTab(ownedTab.owner, principal) !== "ok") throw new BrowserPermissionDeniedError()
    const recordingId = input.recordingId ??
      Array.from(this.activeRecordings.values()).find((record) => record.tabId === ownedTab.runtimeTabId)?.recordingId
    const record = recordingId ? this.activeRecordings.get(recordingId) : undefined
    // Do not reveal the existence or contents of a different principal's
    // recording even if its globally unique ID is supplied by an attacker.
    if (!recordingId || !record || record.tabId !== ownedTab.runtimeTabId)
      throw new BrowserUnsupportedOperationError("No active recording for the owned tab")
    if (record.stopping) throw new BrowserOperationFailedError("The recording is already being stopped/encoded")
    record.stopping = true
    const stoppedAt = record.endedAt ?? Date.now()
    clearTimeout(record.timer)
    clearTimeout(record.retentionTimer)
    this.deps.registry.setRecording({ active: false })
    const tab = this.deps.registry.get(record.tabId)
    const cancel = () => record.controller.abort()
    if (context.signal?.aborted) cancel()
    context.signal?.addEventListener("abort", cancel, { once: true })
    try {
      if (!tab) throw new BrowserTabNotFoundError(record.tabId)
      if (record.controller.signal.aborted)
        throw new BrowserControlInterruptedError("Recording export cancelled before finalization")
      if (!record.finished) {
        await this.withControl(tab, "recording_stop", async (send) => {
          await send("Page.stopScreencast")
        })
      }
      if (this.activeRecordings.get(recordingId) !== record ||
        canDispatchTab(tab.owner, principal) !== "ok" || record.controller.signal.aborted)
        throw new BrowserControlInterruptedError("Recording ownership was revoked before export")
      if (record.frames.length === 0)
        throw new BrowserOperationFailedError("Screencast produced no JPEG frames; no recording artifact was written")

      const artifactBytes = record.format === "webm"
        ? await encodeWebM(record.frames, {
            signal: record.controller.signal,
            timeoutMs: 45_000,
            maxOutputBytes: record.maxBytes,
          })
        : Buffer.from(framesToHtml(record.frames), "utf8")

      // The encoding step can take time. Never write output if the human took
      // the tab back, the guest closed, the request aborted, or another
      // recording replaced this one while the encoder was running.
      if (record.controller.signal.aborted ||
        this.activeRecordings.get(recordingId) !== record ||
        canDispatchTab(tab.owner, principal) !== "ok" ||
        context.signal?.aborted || tab.crashed)
        throw new BrowserControlInterruptedError("Recording authority expired during encoding")

      const dir = this.deps.recordingDirectory
      mkdirSync(dir, { recursive: true })
      const ext = record.format === "webm" ? "webm" : "html"
      const mime = record.format === "webm" ? "video/webm" : "text/html"
      const artifactPath = join(dir, `${recordingId}.${ext}`)
      // Cryptographically random recording ID and exclusive create: no
      // unexpected overwrite of a pre-existing file in this directory.
      writeFileSync(artifactPath, artifactBytes, { flag: "wx" })
      return {
        recording: {
          recordingId,
          stoppedAt,
          durationMs: Math.max(0, stoppedAt - record.startedAt),
          sizeBytes: artifactBytes.byteLength,
          artifact: {
            type: "file",
            mime,
            url: `file://${artifactPath.replace(/\\/g, "/")}`,
            path: artifactPath,
          },
        },
      }
    } catch (error) {
      if (record.controller.signal.aborted || context.signal?.aborted)
        throw new BrowserControlInterruptedError("Recording was cancelled or its owner changed")
      if (error instanceof Error && error.message.startsWith("FFmpeg"))
        throw new BrowserOperationFailedError("Optional WebM encoding failed; no recording artifact was created")
      throw error
    } finally {
      context.signal?.removeEventListener("abort", cancel)
      clearTimeout(record.timer)
      clearTimeout(record.retentionTimer)
      record.unsubscribe()
      record.controller.abort()
      record.frames.length = 0
      if (this.activeRecordings.get(recordingId) === record)
        this.activeRecordings.delete(recordingId)
    }
  }
  // --- premium: query / profiler ----------------------------------------------
  private async query(
    tabId: string | undefined,
    input: QueryInput,
  ): Promise<QueryOutput> {
    const tab = this.resolveTab(tabId)
    const maxResults = Math.min(input.maxResults ?? 20, 100)
    const locator: Locator = input.target
    if (!locator || typeof locator.type !== "string" || typeof locator.value !== "string")
      throw new BrowserInvalidSelectorError("Browser query requires the canonical typed target locator")
    const result = await this.withControl(tab, "query", async (send) =>
      this.evaluate(send, queryElementsScript(locator, maxResults), true),
    )
    const parsed = result as { matches?: Array<Record<string, unknown>>; count?: number; truncated?: boolean } | null
    const matches: QueryMatch[] = (parsed?.matches ?? []).map((raw) => {
      const rect = asRect(raw["rect"])
      const center = asPoint(raw["center"]) ?? {
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
      }
      const selector = asSelector(raw["selector"])
      const position: QueryMatch["position"] =
        raw["position"] === "static" ||
        raw["position"] === "relative" ||
        raw["position"] === "absolute" ||
        raw["position"] === "fixed" ||
        raw["position"] === "sticky"
          ? (raw["position"] as QueryMatch["position"])
          : "static"
      return {
        ...(typeof raw["role"] === "string" ? { role: raw["role"] } : {}),
        ...(typeof raw["name"] === "string" ? { name: raw["name"] } : {}),
        ...(selector ? { selector } : {}),
        ...(locator.scope ? { scope: locator.scope } : {}),
        rect,
        center,
        visibility: raw["visibility"] === "hidden" ? "hidden" : "visible",
        display: typeof raw["display"] === "string" ? raw["display"] : "",
        position,
        ...(typeof raw["text"] === "string" ? { text: raw["text"] } : {}),
      }
    })
    return {
      queried: {
        tabId: tab.runtimeTabId,
        url: tab.url,
        matches,
        count: typeof parsed?.count === "number" ? parsed.count : matches.length,
        truncated: parsed?.truncated ?? false,
      },
    }
  }
  private async profilerStart(
    tabId: string | undefined,
    input?: { component?: string },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    const component = input?.component
    return this.withControl(tab, "profiler_start", async (send) => {
      const present = (await this.evaluate(send, reactPresentScript(), true)) as boolean
      if (present === false) throw new BrowserNotAReactAppError()
      const devtools = (await this.evaluate(send, reactDevtoolsStatusScript(), true)) as { connected?: boolean }
      if (!devtools?.connected) {
        throw new BrowserOperationFailedError(
          "No React DevTools renderer is connected to this page. Install or enable React DevTools, then reload the page before profiling.",
        )
      }
      const started = (await this.evaluate(send, profilerStartScript(component), true)) as {
        noReact?: boolean
        noDevtools?: boolean
        already?: boolean
        started?: boolean
      } | null
      if (started?.noReact) throw new BrowserNotAReactAppError()
      if (started?.noDevtools) {
        throw new BrowserOperationFailedError(
          "React DevTools disconnected before profiling could start. Reload the page and retry.",
        )
      }
      return { started: { snapshotVersion: this.deps.registry.get(tab.runtimeTabId)?.snapshotVersion ?? 0 } }
    })
  }
  private async profilerStop(
    tabId: string | undefined,
    _input?: { component?: string },
  ): Promise<Record<string, unknown>> {
    const tab = this.resolveTab(tabId)
    const result = await this.withControl(tab, "profiler_stop", async (send) =>
      this.evaluate(send, profilerStopScript(), true),
    )
    const parsed = (result ?? {}) as {
      noReact?: boolean
      commits?: number
      windowMs?: number
      topRenders?: Array<{ name: string; count: number }>
      propsDiff?: unknown
      truncated?: boolean
    }
    if (parsed.noReact) {
      // Distinguish "profiler never started" from "not a React app"
      const present = (await this.withControl(tab, "profiler_stop", async (send) =>
        this.evaluate(send, reactPresentScript(), true),
      ).catch(() => false)) as boolean
      if (!present) throw new BrowserNotAReactAppError()
      return { profiled: { commits: 0, windowMs: 0, topRenders: [], propsDiff: undefined, truncated: false } }
    }
    const topRenders = (parsed.topRenders ?? []).slice(0, PROFILER_MAX_COMPONENTS)
    return {
      profiled: {
        commits: parsed.commits ?? 0,
        windowMs: parsed.windowMs ?? 0,
        topRenders,
        propsDiff: parsed.propsDiff,
        truncated: parsed.truncated ?? false,
      },
    }
  }
  /** React-DevTools-equivalent component inspection for one target: name,
   * dev-build source location, current props, readable hook state, and a
   * bounded ancestor-component breadcrumb. Reads the Fiber tree directly
   * (see reactInspectScript) — works without React DevTools installed and
   * without weakening the guest's contextIsolation. */
  private async reactInspect(tabId: string | undefined, input: { target: ElementTarget }): Promise<ReactInspectOutput> {
    const tab = this.resolveTab(tabId)
    return this.withControl(tab, "react_inspect", async (send) => {
      const findExpr = await this.targetExpression(send, tab, input.target)
      const result = (await this.evaluate(send, reactInspectScript(findExpr), true)) as
        | { error: string }
        | { hasReact: boolean; component?: ReactComponentInfo; ancestors?: ReactComponentInfo[] }
        | null
      if (result && "error" in result) throw new BrowserTargetNotFoundError(result.error)
      if (!result) throw new BrowserTargetNotFoundError()
      return {
        inspected: {
          tabId: tab.runtimeTabId,
          hasReact: result.hasReact,
          component: result.component,
          ancestors: result.ancestors ?? [],
        },
      }
    })
  }
  // --- helpers ----------------------------------------------------------------
  private resolveTab(tabId?: string): GuestRecord {
    // Explicit identity is authoritative: never redirect stale IDs to the
    // active tab (potentially owned by a different controller).
    if (tabId !== undefined) {
      const tab = this.deps.registry.requireTab(tabId)
      if (tab) return tab
      throw new BrowserTabNotFoundError(tabId)
    }
    const active = this.deps.registry.activeTab
    if (active) return active
    throw new BrowserTabNotFoundError(tabId)
  }
  private activeTab(tabId?: string): GuestRecord | undefined {
    return tabId === undefined ? this.deps.registry.activeTab : this.deps.registry.requireTab(tabId)
  }
  private async withControl<T>(
    tab: GuestRecord,
    action: string,
    use: (send: SendCommand, cleanup: SendCommand) => Promise<T>,
  ): Promise<T> {
    if (tab.crashed) throw new BrowserGuestCrashedError(tab.runtimeTabId)
    this.deps.registry.setController(tab.runtimeTabId, "agent")
    try {
      return await this.deps.sessions.withSession(tab.runtimeTabId, tab.webContents, action, use, 15_000)
    } catch (error) {
      if (error instanceof BrowserError) throw error
      if (error instanceof Error && error.message.includes("permit")) {
        throw new BrowserTimeoutError(action, 15_000)
      }
      throw new BrowserOperationFailedError(`${action}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.deps.registry.setController(tab.runtimeTabId, "none")
    }
  }
  /** Fire a CDP command with a short permit wait (frame acks / teardown). */
  private sendRaw(
    tab: GuestRecord,
    method: string,
    params?: Record<string, unknown>,
    waitMs = 15_000,
  ): Promise<unknown> {
    return this.deps.sessions.withSession(
      tab.runtimeTabId,
      tab.webContents,
      "raw",
      (send) => send(method, params),
      waitMs,
    )
  }
  private async evaluate(send: SendCommand, expression: string, awaitPromise: boolean): Promise<unknown> {
    const response = (await send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    })) as {
      result?: { value?: unknown; description?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    if (response.exceptionDetails) {
      const detail =
        response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "Evaluation failed"
      throw new BrowserOperationFailedError(String(detail))
    }
    return response.result?.value
  }
  /**
   * Resolve an ElementTarget to a CSS-viewport point. RefTargets are versioned:
   * a stale snapshotVersion (or an unknown ref) raises BrowserStaleRefError —
   * no silent re-binding (premium amendment §1).
   */
  private async resolveTarget(
    send: SendCommand,
    tab: GuestRecord,
    target: ElementTarget,
  ): Promise<{ coords: Coords; resolved: ResolvedElement }> {
    if (isRefTarget(target)) {
      const version = this.deps.registry.get(tab.runtimeTabId)?.snapshotVersion ?? 0
      if (target.snapshotVersion !== version) {
        throw new BrowserStaleRefError(target.ref, version, target.snapshotVersion)
      }
      const ref = this.deps.registry.getSnapshotRefs(tab.runtimeTabId)?.get(target.ref) as SnapshotRef | undefined
      if (!ref) throw new BrowserStaleRefError(target.ref, version, target.snapshotVersion)
      await this.assertCurrentRef(send, tab, target, ref)
      return {
        coords: { x: ref.x, y: ref.y },
        resolved: {
          selector: "",
          confidence: "low",
          rect: { x: ref.x, y: ref.y, width: 0, height: 0 },
          role: null,
          name: target.ref,
          state: emptyState(),
          display: null,
          position: null,
          zIndex: null,
        },
      }
    }
    if (isCoords(target)) {
      return {
        coords: { x: target.x, y: target.y },
        resolved: {
          selector: "",
          confidence: "low",
          rect: { x: target.x, y: target.y, width: 0, height: 0 },
          role: null,
          name: null,
          state: emptyState(),
          display: null,
          position: null,
          zIndex: null,
        },
      }
    }
    if (isLocator(target)) {
      const result = (await this.evaluate(send, resolveElementScript(target, false), true)) as
        | { error: string }
        | {
            center?: { x: number; y: number }
            rect?: { x: number; y: number; width: number; height: number }
            selector?: { kind: string; value: string; confidence: string }
            role?: string | null
            name?: string | null
            state?: Record<string, unknown>
            display?: string | null
            position?: string | null
            zIndex?: number | null
          }
        | null
      if (result && "error" in result) throw new BrowserInvalidSelectorError(result.error)
      if (!result || !result.center) throw new BrowserTargetNotFoundError()
      const center = result.center
      const rect = result.rect ?? { x: center.x, y: center.y, width: 0, height: 0 }
      return {
        coords: { x: Math.round(center.x), y: Math.round(center.y) },
        resolved: {
          selector: result.selector?.value ?? "",
          confidence: (result.selector?.confidence as ResolvedElement["confidence"]) ?? "low",
          rect,
          role: result.role ?? null,
          name: result.name ?? null,
          state: result.state ? toElementState(result.state) : emptyState(),
          display: result.display ?? null,
          position: result.position ?? null,
          zIndex: result.zIndex ?? null,
        },
      }
    }
    throw new BrowserInvalidSelectorError("Unsupported target")
  }
  /**
   * Resolve the richer OpenCode target contract to the one thing SnapEye needs:
   * a stable CSS selector. This deliberately reuses the exact same selector
   * synthesis/ref versioning as click/highlight rather than introducing a
   * SnapEye-specific element engine.
   */
  private async resolveVisualTargetSelector(
    tab: GuestRecord,
    target: VisualCaptureInput["target"],
  ): Promise<string | undefined> {
    if (!target || target.kind === "document") return undefined
    if (target.kind === "css") {
      if (!target.selector) throw new BrowserInvalidSelectorError("Visual CSS target must not be empty")
      return target.selector
    }
    const elementTarget = target.target
    if (isRefTarget(elementTarget)) {
      const version = this.deps.registry.get(tab.runtimeTabId)?.snapshotVersion ?? 0
      if (elementTarget.snapshotVersion !== version) {
        throw new BrowserStaleRefError(elementTarget.ref, version, elementTarget.snapshotVersion)
      }
      const ref = this.deps.registry.getSnapshotRefs(tab.runtimeTabId)?.get(elementTarget.ref) as
        | SnapshotRef
        | undefined
      if (!ref) throw new BrowserStaleRefError(elementTarget.ref, version, elementTarget.snapshotVersion)
      if (ref.selector) return ref.selector
      const fallback: ElementTarget = ref.locator ?? { x: ref.x, y: ref.y }
      return this.resolveLiveVisualSelector(tab, fallback)
    }
    return this.resolveLiveVisualSelector(tab, elementTarget)
  }

  private async resolveLiveVisualSelector(tab: GuestRecord, target: ElementTarget): Promise<string> {
    return this.withControl(tab, "visualTarget", async (send) => {
      if (isRefTarget(target)) throw new BrowserInvalidSelectorError("Unexpected unresolved ref target")
      const result = (await this.evaluate(send, resolveElementScript(target, false), true)) as
        | { error: string }
        | { selector?: { value?: string } }
        | null
      if (result && "error" in result) throw new BrowserInvalidSelectorError(result.error)
      const selector = result?.selector?.value
      if (!selector)
        throw new BrowserTargetNotFoundError("Visual target could not be converted to a stable CSS selector")
      return selector
    })
  }
  /** Fail closed before using a snapshot binding whose document or DOM position has changed. */
  private async assertCurrentRef(send: SendCommand, tab: GuestRecord, target: RefTarget, ref: SnapshotRef): Promise<void> {
    const frame = await send("Page.getFrameTree") as { frameTree?: { frame?: { loaderId?: string } } }
    const result = await this.evaluate(send, referenceCheckExpression(ref.selector), true)
    if (!isFreshReference(ref, frame?.frameTree?.frame?.loaderId, result))
      throw new BrowserStaleRefError(target.ref, tab.snapshotVersion, target.snapshotVersion)
  }
  /** Build the in-page expression that finds the element for a target. */
  private async targetExpression(send: SendCommand, tab: GuestRecord, target: ElementTarget): Promise<string> {
    if (isRefTarget(target)) {
      const version = this.deps.registry.get(tab.runtimeTabId)?.snapshotVersion ?? 0
      if (target.snapshotVersion !== version) {
        throw new BrowserStaleRefError(target.ref, version, target.snapshotVersion)
      }
      const ref = this.deps.registry.getSnapshotRefs(tab.runtimeTabId)?.get(target.ref) as SnapshotRef | undefined
      if (!ref) throw new BrowserStaleRefError(target.ref, version, target.snapshotVersion)
      await this.assertCurrentRef(send, tab, target, ref)
      return `function() { return document.querySelector(${JSON.stringify(ref.selector)}); }`
    }
    if (isLocator(target)) return findLocatorExpression(target)
    if (isCoords(target)) return findCoordsExpression(target.x, target.y)
    throw new BrowserInvalidSelectorError("Unsupported target")
  }
  private emitPointer(runtimeTabId: string, phase: "move" | "click", coords: Coords): void {
    this.pointerSequence += 1
    const event: BrowserPointerEvent = {
      tabId: runtimeTabId,
      phase,
      x: coords.x,
      y: coords.y,
      sequence: this.pointerSequence,
      createdAt: new Date().toISOString(),
    }
    this.deps.onPointerEvent(event)
  }
  private async readViewport(tab: GuestRecord): Promise<Viewport> {
    if (tab.crashed) return { width: 0, height: 0, dpr: 1, scrollX: 0, scrollY: 0 }
    try {
      const result = await this.withControl(tab, "readViewport", async (send) =>
        this.evaluate(
          send,
          "({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio, scrollX: window.scrollX, scrollY: window.scrollY })",
          true,
        ),
      )
      const parsed = (result ?? {}) as Record<string, unknown>
      const viewport: Viewport = {
        width: Math.max(0, Math.round(Number(parsed["width"] ?? 0))),
        height: Math.max(0, Math.round(Number(parsed["height"] ?? 0))),
        dpr: Number(parsed["dpr"] ?? 1) || 1,
        scrollX: Math.round(Number(parsed["scrollX"] ?? 0)),
        scrollY: Math.round(Number(parsed["scrollY"] ?? 0)),
      }
      tab.viewport = viewport
      return viewport
    } catch {
      return { width: 0, height: 0, dpr: 1, scrollX: 0, scrollY: 0 }
    }
  }
  private waitForNavigation(runtimeTabId: string): Promise<void> {
    const deadline = Date.now() + NAVIGATE_TIMEOUT_MS
    return new Promise((resolve, reject) => {
      const poll = () => {
        const tab = this.deps.registry.get(runtimeTabId)
        if (!tab) {
          reject(new BrowserTabNotFoundError(runtimeTabId))
          return
        }
        if (tab.crashed) {
          reject(new BrowserGuestCrashedError(runtimeTabId))
          return
        }
        if (!tab.loading && tab.readyState !== "loading") {
          resolve()
          return
        }
        if (Date.now() > deadline) {
          reject(new BrowserTimeoutError("navigate", NAVIGATE_TIMEOUT_MS))
          return
        }
        setTimeout(poll, 100)
      }
      poll()
    })
  }
}
interface ActiveRecording {
  recordingId: string
  tabId: string
  startedAt: number
  frames: string[]
  timer: ReturnType<typeof setTimeout>
  retentionTimer: ReturnType<typeof setTimeout>
  unsubscribe: () => void
  finished: boolean
  stopping: boolean
  format: "jpeg-sequence" | "webm"
  maxBytes: number
  controller: AbortController
  endedAt?: number
}
// --- small helpers -----------------------------------------------------------
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function decodeScreenshotData(data: string, format: "png" | "jpeg"): Buffer {
  const validBase64 = data.length > 0 && data.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
  if (!validBase64) throw new BrowserOperationFailedError("Screenshot capture returned invalid image data")
  const buffer = Buffer.from(data, "base64")
  if (buffer.toString("base64") !== data)
    throw new BrowserOperationFailedError("Screenshot capture returned invalid image data")
  const validImage = format === "png"
    ? buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
  if (!validImage) throw new BrowserOperationFailedError("Screenshot capture returned invalid image data")
  return buffer
}
const emptyState = (): ElementState => ({
  visible: false,
  enabled: true,
  checked: false,
  focused: false,
  readonly: false,
})
const asRect = (value: unknown): { x: number; y: number; width: number; height: number } => {
  const record = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>
  return {
    x: Math.round(Number(record["x"] ?? 0)),
    y: Math.round(Number(record["y"] ?? 0)),
    width: Math.round(Number(record["width"] ?? 0)),
    height: Math.round(Number(record["height"] ?? 0)),
  }
}
const asPoint = (value: unknown): { x: number; y: number } | undefined => {
  const record = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>
  if (typeof record["x"] !== "number" || typeof record["y"] !== "number") return undefined
  return { x: Math.round(record["x"]), y: Math.round(record["y"]) }
}
const asSelector = (value: unknown): ElementSelector | undefined => {
  const record = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>
  if (typeof record["value"] !== "string") return undefined
  const confidence = record["confidence"] === "high" || record["confidence"] === "med" ? record["confidence"] : "low"
  const kind =
    record["kind"] === "testid" ||
    record["kind"] === "id" ||
    record["kind"] === "aria" ||
    record["kind"] === "role-name"
      ? record["kind"]
      : "structural"
  return { kind, value: record["value"], confidence }
}
/** Map a resolved internal element onto the wire ResolvedTarget echo. */
const toResolvedTarget = (target: ElementTarget, coords: Coords, resolved: ResolvedElement): ResolvedTarget => {
  if (isRefTarget(target)) {
    return {
      kind: "ref",
      ref: target.ref,
      snapshotVersion: target.snapshotVersion,
      center: coords,
      ...(resolved.role ? { role: resolved.role } : {}),
      ...(resolved.name ? { name: resolved.name } : {}),
    }
  }
  if (isCoords(target)) return { kind: "coords", center: coords }
  return {
    kind: "locator",
    locator: target,
    center: coords,
    rect: resolved.rect,
    ...(resolved.role ? { role: resolved.role } : {}),
    ...(resolved.name ? { name: resolved.name } : {}),
    state: resolved.state,
  }
}
const annotationScript = (items: AnnotationScriptItem[], clear: boolean, durationMs: number | undefined): string => {
  const rootId = "__opencode_browser_annotations"
  const duration = Math.max(0, Math.min(60_000, durationMs ?? 0))
  const blocks = items
    .map((item, index) => {
      const label = JSON.stringify(item.label ?? `A${index + 1}`)
      const tone = JSON.stringify(item.tone ?? "info")
      return `try { const find = ${item.expression}; const el = find(); if (el && annotate(el, ${label}, ${tone})) count += 1; } catch {}`
    })
    .join("\n")
  return `(() => {
    const rootId = ${JSON.stringify(rootId)};
    if (${clear}) document.getElementById(rootId)?.remove();
    let root = document.getElementById(rootId);
    if (!root) {
      root = document.createElement('div');
      root.id = rootId;
      root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;';
      document.body.appendChild(root);
    }
    const colors = {
      neutral: ['rgb(161 161 170)', 'rgb(24 24 27 / 0.92)'],
      info: ['rgb(96 165 250)', 'rgb(30 64 175 / 0.92)'],
      success: ['rgb(74 222 128)', 'rgb(22 101 52 / 0.92)'],
      warning: ['rgb(251 191 36)', 'rgb(146 64 14 / 0.94)'],
      danger: ['rgb(248 113 113)', 'rgb(127 29 29 / 0.94)'],
    };
    const annotate = (el, label, tone) => {
      const rect = el.getBoundingClientRect();
      if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return false;
      const color = colors[tone] || colors.info;
      const box = document.createElement('div');
      box.setAttribute('data-opencode-browser-annotation', 'true');
      box.style.cssText = 'position:fixed;box-sizing:border-box;border:2px solid ' + color[0] + ';background:transparent;border-radius:5px;box-shadow:0 0 0 1px rgb(0 0 0 / 0.45);';
      box.style.left = Math.max(0, rect.left) + 'px';
      box.style.top = Math.max(0, rect.top) + 'px';
      box.style.width = Math.max(1, rect.width) + 'px';
      box.style.height = Math.max(1, rect.height) + 'px';
      const badge = document.createElement('div');
      badge.textContent = String(label).slice(0, 48);
      badge.style.cssText = 'position:absolute;left:-1px;top:-20px;max-width:220px;height:18px;padding:0 6px;border-radius:4px;background:' + color[1] + ';color:white;font:11px/18px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 1px 3px rgb(0 0 0 / 0.35);';
      box.appendChild(badge);
      root.appendChild(box);
      return true;
    };
    let count = 0;
    ${blocks}
    if (${duration} > 0) setTimeout(() => document.getElementById(rootId)?.remove(), ${duration});
    return { count };
  })()`
}
const KEY_SEQUENCES: Record<string, { key: string; code: string; virtualKeyCode: number }> = {
  Enter: { key: "Enter", code: "Enter", virtualKeyCode: 13 },
  Tab: { key: "Tab", code: "Tab", virtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", virtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", virtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", virtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", virtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", virtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", virtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", virtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", virtualKeyCode: 36 },
  End: { key: "End", code: "End", virtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", virtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", virtualKeyCode: 34 },
  " ": { key: " ", code: "Space", virtualKeyCode: 32 },
  Space: { key: " ", code: "Space", virtualKeyCode: 32 },
}
interface KeySequence {
  key: string
  code: string
  virtualKeyCode: number
  modifiers: number
}
const keySequence = (raw: string): KeySequence => {
  let modifiers = 0
  const keys: string[] = []
  for (const part of raw.split("+")) {
    const lower = part.trim().toLowerCase()
    if (lower === "ctrl" || lower === "control") {
      modifiers |= 2
      continue
    }
    if (lower === "alt" || lower === "option") {
      modifiers |= 1
      continue
    }
    if (lower === "meta" || lower === "cmd" || lower === "command" || lower === "win") {
      modifiers |= 4
      continue
    }
    if (lower === "shift") {
      modifiers |= 8
      continue
    }
    keys.push(part.trim())
  }
  const base = keys[0] ?? raw
  const shifted = (modifiers & 8) !== 0
  const known = KEY_SEQUENCES[base] ?? KEY_SEQUENCES[shifted ? base.toLowerCase() : base]
  if (known) {
    const key = shifted && known.key.length === 1 ? known.key.toUpperCase() : known.key
    return { key, code: known.code, virtualKeyCode: known.virtualKeyCode, modifiers }
  }
  if (base.length === 1) {
    const upper = base.toUpperCase()
    const code = /^[a-zA-Z]$/.test(base) ? `Key${upper}` : /^[0-9]$/.test(base) ? `Digit${base}` : "Unknown"
    return { key: shifted ? upper : base, code, virtualKeyCode: upper.charCodeAt(0), modifiers }
  }
  return { key: base, code: "Unknown", virtualKeyCode: 0, modifiers }
}
const modifierNames = (bitmask: number): string[] => {
  const names: string[] = []
  if (bitmask & 1) names.push("alt")
  if (bitmask & 2) names.push("control")
  if (bitmask & 4) names.push("meta")
  if (bitmask & 8) names.push("shift")
  return names
}
const conditionExpression = (condition: {
  type: string
  value?: string
  text?: string
  pattern?: string
  script?: string
  selector?: Locator
}): string => {
  switch (condition.type) {
    case "selector": {
      const locator = condition.selector ?? { type: "css" as const, value: condition.value ?? "" }
      const value = JSON.stringify(locator.value)
      if (locator.type === "css") {
        return `(() => { const el = document.querySelector(${value}); return { found: !!el, element: el }; })()`
      }
      return `(() => { const find = ${findLocatorExpression(locator)}; const el = find(); return { found: !!el, element: el }; })()`
    }
    case "text": {
      const value = JSON.stringify(condition.text ?? condition.value ?? "")
      return `(() => { const found = (document.body?.innerText ?? '').includes(${value}); return { found, element: null }; })()`
    }
    case "url": {
      const value = JSON.stringify(condition.pattern ?? condition.value ?? "")
      return `(() => { const found = location.href.includes(${value}); return { found, element: null }; })()`
    }
    case "expression": {
      const script = condition.script ?? condition.value ?? "true"
      const safe = script.startsWith("(") ? script : `Boolean(${script})`
      return `(() => { try { const found = ${safe}; return { found: !!found, element: null }; } catch { return { found: false, element: null }; } })()`
    }
    default:
      throw new BrowserUnsupportedOperationError(`Unsupported condition kind ${condition.type}`)
  }
}
export { buildA11yTree } from "./a11y-tree"
const framesToHtml = (frames: string[]): string => {
  const images = frames
    .map((frame) => `<img src="data:image/jpeg;base64,${frame}" alt="" style="display:none">`)
    .join("\n")
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Browser recording</title></head>
<body style="margin:0;background:#111;display:grid;place-items:center;height:100vh">
<div id="stage" style="max-width:100%;max-height:100%"></div>
<script>
const frames = document.querySelectorAll('img');
let i = 0;
const stage = document.getElementById('stage');
function play() {
  if (frames.length === 0) return;
  stage.innerHTML = '';
  const img = frames[i % frames.length].cloneNode(true);
  img.style.display = 'block';
  img.style.maxWidth = '100%';
  img.style.maxHeight = '100vh';
  stage.appendChild(img);
  i += 1;
  setTimeout(play, ${RECORDING_FRAME_INTERVAL_MS});
}
play();
</script>
${images}
</body></html>`
}
// profiler scripts now live in ./scripts-profiler (single source of truth)
