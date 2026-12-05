// Canonical desktop-side browser contract.
//
// CANON (coordinator adjudication, 2026-08-13): wire uses the `{name}` operation
// discriminator, NUMBER protocolVersion/hostEpoch, and callbackToken inside
// HostRegistration — mirroring the authoritative protocol group
// (packages/protocol/src/groups/browser.ts, browser-contract lane). This file
// is the single source of truth for the DESKTOP side; types.ts mirrors it.
// Premium agent-UX shapes (refs, selector confidence, element state, React
// profiler ops) come from decisions/browser-premium-agent-ux v1.
//
// SEAM: when packages/desktop declares "@opencode-ai/protocol" as a workspace
// dep, replace the local wire shapes with `export type { ... } from
// "@opencode-ai/protocol/groups/browser"` and keep only the engine-internal
// types here. Field names must stay byte-identical to the protocol group.

// --- wire constants (must stay in sync with the protocol group) ---------------

export const BROWSER_PROTOCOL_VERSION = 3
export const BROKER_REQUEST_PATH = "/v1/browser/request"
export const BROKER_ABORT_PATH = "/v1/browser/request/:requestId/abort"

// --- engine constants (partitions, pacing, caps) ------------------------------

export const BROWSER_PARTITION = "persist:opencode-browser-v1"
export const HUMAN_INPUT_CHANNEL = "preview:human-input"
export const VISUAL_RPC_CHANNEL = "preview:visual-rpc"
export const VISUAL_RPC_RESPONSE_CHANNEL = "preview:visual-rpc-response"
export const VISUAL_ABORT_CHANNEL = "preview:visual-abort"

// --- human-in-the-loop annotation channels (guest preload <-> main) -----------
// Renderer-driven, NOT part of the agent broker/MCP protocol above — a person
// toggles Annotate in the browser chrome; the guest preload runs its own
// picker overlay and reports back over these channels.

export const ANNOTATION_START_CHANNEL = "preview:start-pick"
export const ANNOTATION_CANCEL_CHANNEL = "preview:cancel-pick"
export const ANNOTATION_PICKED_CHANNEL = "preview:element-picked"
export const ANNOTATION_CAPTURED_CHANNEL = "preview:annotation-captured"
export const ANNOTATION_THEME_CHANNEL = "preview:annotation-theme"

export const ANNOTATION_MARQUEE_MAX_ELEMENTS = 20
export const ANNOTATION_CROP_PADDING_PX = 20
export const ANNOTATION_MIN_MARQUEE_SIZE_PX = 3

// --- annotation payload hard caps (enforced at the trust boundary) -----------
// These bound the structured payload the guest preload may send. Every cap is a
// deliberate ceiling on adversarial/accidental size; the validator rejects the
// WHOLE message on breach and never coerces (see isBrowserAnnotationPayload).

/** Max selected elements (marquee harvest caps at ANNOTATION_MARQUEE_MAX_ELEMENTS,
 * this is the absolute ceiling on the assembled payload). */
export const ANNOTATION_MAX_ELEMENTS = 64
/** Max bytes for one element's htmlPreview (UTF-16 length cap ~ 2KB). */
export const ANNOTATION_MAX_HTML_PREVIEW_BYTES = 2048
/** Max bytes for one element's serialized styles (UTF-16 length cap ~ 2KB). */
export const ANNOTATION_MAX_STYLES_BYTES = 2048
/** Max ink strokes in one annotation. */
export const ANNOTATION_MAX_STROKES = 16
/** Max sample points in a single stroke (pre-decimation). */
export const ANNOTATION_MAX_POINTS_PER_STROKE = 2000
/** Max comment length (UTF-16 length cap). */
export const ANNOTATION_MAX_COMMENT_LENGTH = 4000
/** Max recorded style changes. */
export const ANNOTATION_MAX_STYLE_CHANGES = 64
/** Min separation (px) for stroke point decimation. */
export const ANNOTATION_STROKE_DECIMATE_MIN_DIST_PX = 2

export const AGENT_CURSOR_MOVE_MS = 160
export const AGENT_CURSOR_CLICK_LEAD_MS = 40
export const HUMAN_PREEMPT_WINDOW_MS = 750
export const EXPECTED_INPUT_TTL_MS = 1_000
export const POINTER_TOLERANCE_PX = 1

export const MAX_EVALUATION_BYTES = 64_000
export const MAX_VISIBLE_TEXT_LENGTH = 20_000
export const MAX_INTERACTIVE_ELEMENTS = 200
export const MAX_SCREENSHOT_WIDTH = 1280
export const DIAGNOSTIC_BUFFER_LIMIT = 200
export const ACTION_TIMELINE_CAP = 200

export const RECORDING_FRAME_INTERVAL_MS = Math.ceil(1000 / 12)
export const RECORDING_JPEG_QUALITY = 80
export const RECORDING_MAX_WIDTH = 1280
export const RECORDING_DEFAULT_MAX_DURATION_MS = 60_000
export const RECORDING_DEFAULT_MAX_BYTES = 25 * 1024 * 1024

export const WAIT_FOR_POLL_MS = 100
export const OPEN_ATTACH_TIMEOUT_MS = 15_000
export const NAVIGATE_TIMEOUT_MS = 30_000

export const PROFILER_MAX_COMPONENTS = 100
export const PROFILER_MAX_FIBERS_PER_COMMIT = 2_000
export const PROFILER_MAX_COMMITS = 200
export const PROFILER_MAX_PROPS = 5

// --- error tags (wire; 16 = 14 base + 2 premium) ------------------------------

export type BrowserErrorTag =
  | "BrowserHostUnavailable"
  | "BrowserProtocolMismatch"
  | "BrowserTabNotFound"
  | "BrowserGuestCrashed"
  | "BrowserControlInterrupted"
  | "BrowserInvalidSelector"
  | "BrowserTargetNotFound"
  | "BrowserTimeout"
  | "BrowserResultTooLarge"
  | "BrowserDebuggerConflict"
  | "BrowserUnsupportedOperation"
  | "BrowserPermissionDenied"
  | "BrowserNotAttached"
  | "BrowserOperationFailed"
  | "BrowserStaleRefError"
  | "BrowserNotAReactAppError"

export interface BrokerResponseErrorBody {
  tag: BrowserErrorTag
  message: string
  retryable: boolean
  details?: Record<string, unknown>
  /** Non-idempotent call may have reached its website callback. */
  certainty?: "not_dispatched" | "dispatched_unconfirmed"
}

// --- wire: host hello / registration / events (protocol group shapes) ---------

export interface HostCapabilities {
  maxSnapshotBytes: number
  maxResultBytes: number
  supportedAppearances: readonly Appearance[]
  supportsRecording: boolean
  cdp: true
  /** Additive flag — true when the ExtensionBridge native host is reachable. Optional so protocol 2 need not bump. */
  chrome?: true
  /** Additive capability. `true` is the legacy capture/diff-only spelling. */
  visual?: true | {
    schemaVersion: 1
    snapeyeProtocolVersion: 1
    operations: readonly ("capture" | "diff" | "record")[]
    features?: readonly ("history" | "artifact")[]
  }
}

export interface HostGuestState {
  attached: boolean
  activeTabId: string | null
  url: string | null
}

export type BrowserPrincipal =
  | { kind: "session"; sessionId: string }
  | { kind: "external"; principalId: string }

export type HostOwner =
  | { kind: "user" }
  | { kind: "agent"; sessionId: string }
  | { kind: "external"; principalId: string }

export const browserPrincipalFromRequest = (request: {
  sessionId?: string
  principal?: BrowserPrincipal
}): BrowserPrincipal | undefined => {
  if (request.principal) {
    if (
      request.sessionId !== undefined &&
      (request.principal.kind !== "session" || request.principal.sessionId !== request.sessionId)
    ) return undefined
    return request.principal
  }
  return request.sessionId ? { kind: "session", sessionId: request.sessionId } : undefined
}

export const ownerForBrowserPrincipal = (principal: BrowserPrincipal): Exclude<HostOwner, { kind: "user" }> =>
  principal.kind === "session"
    ? { kind: "agent", sessionId: principal.sessionId }
    : { kind: "external", principalId: principal.principalId }

const sameBrowserPrincipal = (owner: HostOwner, principal: BrowserPrincipal) =>
  (owner.kind === "agent" && principal.kind === "session" && owner.sessionId === principal.sessionId) ||
  (owner.kind === "external" && principal.kind === "external" && owner.principalId === principal.principalId)

const normalizeBrowserPrincipal = (principal: BrowserPrincipal | string): BrowserPrincipal =>
  typeof principal === "string" ? { kind: "session", sessionId: principal } : principal

export interface HostHello {
  protocolVersion: number
  hostId: string
  hostEpoch: number
  connectionId: string
  windowId: string
  capabilities: HostCapabilities
  guest: HostGuestState
}

/** Payload the host POSTs to the sidecar hello endpoint (session-agnostic: the
 * browser is ONE shared instance owned by the app window, never by a session). */
export interface HostRegistration extends HostHello {
  callbackUrl: string
  callbackToken: string
}

export interface HostHelloReply {
  data: {
    accepted: boolean
    brokerProtocolVersion: number
    hostId: string
    replacement?: boolean
  }
}

/** Sidecar/broker wire tab state. Keep byte-shape compatible with protocol/browser.ts. */
export interface WireGuestTabState {
  tabId: string
  url: string
  title: string
  readyState: "Idle" | "Loading" | "Success" | "LoadFailed"
  controller: BrowserController
  zoomFactor: number
  attached: boolean
  owner: HostOwner
  active: boolean
  muted: boolean
}

/** Renderer-only extension of the protocol tab state. The lifecycle epoch is
 * host implementation detail and must never leak onto sidecar protocol wire. */
export interface RendererGuestTabState extends WireGuestTabState {
  lifecycleGeneration: number
}

/** One row of the FULL shared-host tab list (browser_status / broker mirror). */
export interface SessionTabInfo {
  tabId: string
  url: string
  title: string
  active: boolean
  owner: HostOwner
  muted: boolean
}

export type HostEvent =
  | { type: "guest.crashed"; tabId: string; timestamp: string }
  | { type: "guest.stateChanged"; tab: WireGuestTabState; timestamp: string }
  | { type: "host.stopping"; timestamp: string }
  | { type: "request.aborted"; requestId: string; timestamp: string }
  | { type: "tab.closed"; tabId: string; timestamp: string }

// --- wire: broker envelope ----------------------------------------------------

export interface BrokerRequest {
  requestId: string
  sessionId?: string
  principal?: BrowserPrincipal
  /** Only the loopback-authenticated broker may issue human reassignment. */
  control?: { kind: "user-assignment" }
  windowId: string
  workspaceId?: string
  directory?: string
  messageId?: string
  toolCallId?: string
  tabId?: string
  operation: BrowserOperation
  timeoutMs: number
}

/**
 * Trusted Desktop-local provenance for one broker dispatch.
 *
 * This deliberately mirrors every non-operation field of BrokerRequest rather
 * than collapsing the request to a session id. Browser features that cross a
 * trust boundary (visual artifacts, downloads, future workspace-aware browser
 * I/O) must be able to bind work to the exact originating request and project.
 * `signal` is host-local and is never serialized onto the broker/native wire.
 */
export interface BrowserDispatchContext {
  requestId: string
  /** Canonical controller identity. Host-local UI dispatches intentionally omit it. */
  principal?: BrowserPrincipal
  /** Internal-only control provenance; never substitute a synthetic Session. */
  control?: { kind: "user-assignment" }
  /** Native compatibility projection for Session-originated requests. */
  sessionId?: string
  windowId: string
  workspaceId?: string
  directory?: string
  messageId?: string
  toolCallId?: string
  timeoutMs: number
  signal?: AbortSignal
}

export type BrokerResponse =
  | {
      ok: true
      requestId: string
      result: Record<string, unknown>
      elapsedMs: number
      snapshotAfter?: unknown
    }
  | {
      ok: false
      requestId: string
      error: BrokerResponseErrorBody
      elapsedMs: number
    }

// --- shared engine shapes (premium amendment + T3 parity) ----------------------

export type Appearance = "system" | "light" | "dark"
export type BrowserController = "human" | "agent" | "none"
export type Controller = BrowserController

export type LocatorType =
  | "css"
  | "text"
  | "role"
  | "testid"
  | "xpath"
  | "placeholder"
  | "label"
  | "name"

export interface Locator {
  type: LocatorType
  value: string
  exact?: boolean
  scope?: { frame?: string; shadowHosts?: string[] }
}

export interface Coords {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface RefTarget {
  ref: string
  snapshotVersion: number
}

/** Snapshot-time binding for a ref badge (frozen positions per snapshotVersion). */
export interface SnapshotRef {
  x: number
  y: number
  /** Snapshot-time synthesized CSS used by visual observation and diagnostics. */
  selector?: string
  locator?: Locator
}

/** PRIMARY targeting is a versioned ref; locator/coords remain escape hatches. */
export type ElementTarget = RefTarget | Locator | Coords

export type ElementState = {
  visible: boolean
  enabled: boolean
  checked: boolean
  focused: boolean
  readonly: boolean
}

export type SelectorConfidence = "high" | "med" | "low"

/** Synthesized selector (selector-synthesis ladder output; engine-internal shape). */
export interface ElementSelector {
  kind: "testid" | "id" | "aria" | "role-name" | "structural"
  value: string
  confidence: SelectorConfidence
}

export interface ResolvedElement {
  selector: string
  confidence: SelectorConfidence
  rect: { x: number; y: number; width: number; height: number }
  role: string | null
  name: string | null
  state: ElementState
  display: string | null
  position: string | null
  zIndex: number | null
}

export interface SnapshotElement {
  ref: string
  role: string
  name: string
  selector: ElementSelector
  rect: Rect
  center: Coords
  state: ElementState
  locator?: Locator
}

/** What an interact operation ACTUALLY resolved — the wire ResolvedTarget echo. */
export interface ResolvedTarget {
  kind: "ref" | "locator" | "coords"
  ref?: string
  snapshotVersion?: number
  selector?: ElementSelector
  locator?: Locator
  rect?: Rect
  center?: Coords
  role?: string
  name?: string
  tagName?: string
  state?: ElementState
  nodeId?: number
}

export interface Viewport {
  width: number
  height: number
  dpr: number
  scrollX: number
  scrollY: number
}

export interface A11yNode {
  role: string
  name: string
  value?: string
  states: string[]
  target?: { locator?: Locator; rect: Rect }
  children: A11yNode[]
}

// --- engine-internal guest/tab state (NOT the wire GuestTabState) --------------

export type GuestReadyState = "loading" | "interactive" | "complete"

export interface GuestTabState {
  runtimeTabId: string
  lifecycleGeneration: number
  windowId: string
  owner: HostOwner
  workspaceId?: string
  webContentsId: number | null
  url: string
  title: string
  readyState: GuestReadyState
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  zoomFactor: number
  colorScheme: "light" | "dark"
  controller: BrowserController
  generation: number
  crashed: boolean
  attached: boolean
  muted: boolean
  viewport?: Viewport
  snapshotVersion: number
}

// --- human-in-the-loop annotation payload (guest preload -> main) -------------

export interface AnnotationSourceFrame {
  file: string
  line?: number
  column?: number
}

export interface AnnotationRect {
  x: number
  y: number
  width: number
  height: number
}

/** Structured, source-aware context for one selected element. No React/source
 * metadata is available without a react-grab-equivalent bridge in this build
 * — degrades to DOM selector/tagName/html/styles rather than failing the pick
 * (matches the porting handoff's explicit guidance on missing metadata). */
export interface AnnotationElementContext {
  id: string
  tagName: string
  selector: string | null
  htmlPreview: string
  componentName: string | null
  source: AnnotationSourceFrame | null
  styles: string
  rect: AnnotationRect
}

export interface AnnotationRegion {
  id: string
  rect: AnnotationRect
}

export interface AnnotationStroke {
  id: string
  color: string
  width: number
  points: Array<{ x: number; y: number }>
  bounds: AnnotationRect
}

export interface AnnotationStyleChange {
  targetId: string
  selector: string | null
  property: string
  previousValue: string | null
  value: string
}

export type AnnotationSubmission = "attach" | "send"

/** What the guest preload sends over ANNOTATION_PICKED_CHANNEL. `screenshot`
 * must always be null here — main owns the capture; a guest claiming to
 * supply its own "trusted" screenshot bytes is a spoofing attempt and is
 * rejected outright by the validator below. */
export interface BrowserAnnotationPayload {
  id: string
  pageUrl: string
  pageTitle: string | null
  comment: string
  elements: AnnotationElementContext[]
  regions: AnnotationRegion[]
  strokes: AnnotationStroke[]
  styleChanges: AnnotationStyleChange[]
  screenshot: null
  cropRect: AnnotationRect | null
  submission: AnnotationSubmission
  createdAt: string
}

/** What main resolves back to the renderer once capture has settled (or
 * failed — a failed screenshot must never discard the structured payload). */
export interface BrowserAnnotationResult {
  id: string
  pageUrl: string
  pageTitle: string | null
  comment: string
  elements: AnnotationElementContext[]
  regions: AnnotationRegion[]
  strokes: AnnotationStroke[]
  styleChanges: AnnotationStyleChange[]
  screenshot: { mime: "image/png"; dataUrl: string; width: number; height: number } | null
  submission: AnnotationSubmission
  createdAt: string
}

export interface BrowserPointerEvent {
  tabId: string
  phase: "move" | "click"
  x: number
  y: number
  sequence: number
  createdAt: string
}

export type HumanInputSignal =
  | { kind: "pointer"; x: number; y: number; button: number }
  | { kind: "key"; key: string; code: string }

// --- operation inputs / outputs ------------------------------------------------

export type BrowserOperation =
  | { name: "status"; input: StatusInput }
  | { name: "open"; input: OpenInput }
  | { name: "claim"; input: ClaimInput }
  | { name: "release"; input: ReleaseInput }
  | { name: "set_tab_owner"; input: SetTabOwnerInput }
  | { name: "navigate"; input: NavigateInput }
  | { name: "resize"; input: ResizeInput }
  | { name: "set_appearance"; input: SetAppearanceInput }
  | { name: "snapshot"; input: SnapshotInput }
  | { name: "screenshot"; input: ScreenshotInput }
  | { name: "visual_capture"; input: VisualCaptureInput }
  | { name: "visual_diff"; input: VisualDiffInput }
  | { name: "visual_record"; input: VisualRecordInput }
  | { name: "visual_history"; input: VisualHistoryInput }
  | { name: "visual_artifact"; input: VisualArtifactInput }
  | { name: "click"; input: ClickInput }
  | { name: "type"; input: TypeInput }
  | { name: "press"; input: PressInput }
  | { name: "scroll"; input: ScrollInput }
  | { name: "evaluate"; input: EvaluateInput }
  | { name: "webmcp_list"; input: WebMcpListInput }
  | { name: "webmcp_call"; input: WebMcpCallInput }
  | { name: "wait_for"; input: WaitForInput }
  | { name: "observe"; input: ObserveInput }
  | { name: "recording_start"; input: RecordingStartInput }
  | { name: "recording_stop"; input: RecordingStopInput }
  | { name: "close"; input: CloseInput }
  | { name: "highlight"; input: HighlightInput }
  | { name: "annotate"; input: AnnotateInput }
  | { name: "query"; input: QueryInput }
  | { name: "profiler_start"; input: ProfilerStartInput }
  | { name: "profiler_stop"; input: ProfilerStopInput }
  | { name: "react_inspect"; input: ReactInspectInput }
  // Host-internal context-menu ops (D8/D8a/D8b) — engine dispatch only, never on the broker wire.
  | { name: "refresh"; input: RefreshTabInput }
  | { name: "duplicate"; input: DuplicateTabInput }
  | { name: "set_muted"; input: SetMutedInput }
  // Host-internal browser chrome ops (D10) — engine dispatch only.
  | { name: "open_devtools"; input: RefreshTabInput }
  | { name: "hard_reload"; input: RefreshTabInput }
  | { name: "clear_cookies"; input: RefreshTabInput }
  | { name: "clear_cache"; input: RefreshTabInput }
  | { name: "extensions_list"; input: RefreshTabInput }
  | { name: "extension_set_enabled"; input: ExtensionToggleInput }

export type BrowserOperationName = BrowserOperation["name"]

export interface StatusInput {
  tabId?: string
  timeoutMs?: number
}
export interface OpenInput {
  url: string
  lane?: "auto" | "chrome" | "webview"
  tabId?: string
  claim?: boolean
  newTab?: boolean
  /** Human-readable, agent-chosen Chrome workflow group title (18 chars displayed). */
  groupName?: string
  activate?: boolean
  appearance?: Appearance
  timeoutMs?: number
}
export interface ClaimInput {
  tabId: string
  timeoutMs?: number
}
export interface ClaimOutput {
  claimed: {
    tabId: string
    owner: HostOwner
  }
}
export interface ReleaseInput {
  tabId: string
  timeoutMs?: number
}
export interface ReleaseOutput {
  released: { tabId: string; owner: HostOwner }
}
/** Broker-minted control op (from user-initiated assign); never an agent tool. */
export interface SetTabOwnerInput {
  tabId: string
  owner: HostOwner
}
export interface SetTabOwnerOutput {
  assigned: {
    tabId: string
    owner: HostOwner
  }
}
/** Host-internal context-menu ops (D8/D8a/D8b) — engine dispatch only, never on the wire. */
export interface RefreshTabInput {
  tabId: string
}
export interface DuplicateTabInput {
  tabId: string
}
export interface SetMutedInput {
  tabId: string
  muted: boolean
}
/** Chrome-style browser chrome ops (D10) — tabId-scoped. */
export interface ExtensionToggleInput {
  tabId: string
  extensionId: string
  enabled: boolean
}
export interface ExtensionInfo {
  id: string
  name: string
  version: string
  enabled: boolean
}
export interface NavigateInput {
  url: string
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit"
  timeoutMs?: number
}
export interface ResizeInput {
  width: number
  height: number
  deviceScaleFactor?: number
  timeoutMs?: number
}
export interface SetAppearanceInput {
  appearance: Appearance
  timeoutMs?: number
}
export interface SnapshotInput {
  tabId?: string
  maxDepth?: number
  includeHidden?: boolean
  format?: "a11y" | "aria" | "text" | "debug"
  timeoutMs?: number
}
export interface ScreenshotInput {
  tabId?: string
  format?: "png" | "jpeg"
  quality?: number
  fullPage?: boolean
  timeoutMs?: number
}
export type VisualTarget =
  | { kind: "document" }
  | { kind: "css"; selector: string }
  | { kind: "element"; target: ElementTarget }
export interface VisualRedaction {
  blocks?: string[]
  attributes?: Array<{ selector: string; names: string[] }>
}
export interface VisualCaptureInput {
  tabId?: string
  name: string
  runId?: string
  target?: VisualTarget
  stabilize?: boolean
  waitFor?: number | string
  waitTimeout?: number
  settle?: boolean
  settleTimeout?: number
  scale?: number
  svg?: boolean
  redact?: VisualRedaction
  timeoutMs?: number
}
export interface VisualDiffInput extends VisualCaptureInput {
  threshold?: number
  includeAA?: boolean
  diffMask?: boolean
  tileSize?: number
  gapTiles?: number
  minRegionCssSide?: number
  minRegionCssArea?: number
  maxRegions?: number
}
export interface VisualRecordInput extends VisualCaptureInput {
  duration?: number
  fps?: number
  format?: "gif" | "video" | "both"
  bitrate?: number
  filmstripMaxCells?: number
  filmstripMaxColumns?: number
  filmstripMaxWidth?: number
  filmstripGap?: number
  filmstripBackground?: string
}
export interface VisualHistoryInput {
  maxRuns?: number
  maxBaselines?: number
  timeoutMs?: number
}
export type VisualArtifactKind =
  | "baseline"
  | "baseline_metadata"
  | "current"
  | "svg"
  | "diff"
  | "frames"
  | "gif"
  | "video"
  | "result"
export type VisualArtifactInput =
  | { source: "baseline"; name: string; artifact?: "image" | "metadata"; timeoutMs?: number }
  | { source: "run"; runId: string; artifact: "current" | "svg" | "diff" | "frames" | "gif" | "video" | "result"; timeoutMs?: number }
export interface VisualBaselineSummary {
  name: string
  imagePath: string
  metadataPath?: string
  byteLength: number
  capturedAt?: string
  lane?: "webview" | "extension"
  engineMajor?: number
  redactionPolicySha256?: string
}
export interface VisualRunSummary {
  runId: string
  resultPath: string
  status: "ok" | "error"
  operation: "capture" | "diff" | "record" | "unknown"
  name?: string
  finishedAt?: string
  changed?: boolean
  frameCount?: number
  artifacts: VisualArtifactKind[]
}
export interface VisualHistoryOutput {
  history: {
    root: ".snapeye"
    baselines: VisualBaselineSummary[]
    runs: VisualRunSummary[]
  }
}
export interface VisualArtifactDescriptor {
  kind: VisualArtifactKind
  path: string
  mime: string
  byteLength: number
}
export interface VisualArtifactOutput {
  artifact: VisualArtifactDescriptor | null
}
export interface VisualProjectContext {
  sessionId: string
  directory: string
}
export interface VisualArtifactPreview {
  descriptor: VisualArtifactDescriptor
  bytes: Uint8Array
  sha256: string
}
export interface VisualApprovalExpectation {
  currentSha256: string
  resultSha256: string
  baselineSha256: string
  baselineMetadataSha256: string | null
}
export interface VisualApprovalOutput {
  baseline: VisualBaselineSummary
  sourceRunId: string
}
export interface ClickInput {
  target: ElementTarget
  button?: "left" | "middle" | "right"
  clickCount?: number
  modifiers?: Array<"alt" | "ctrl" | "meta" | "shift">
  scrollIntoView?: boolean
  timeoutMs?: number
}
export interface TypeInput {
  text: string
  target?: ElementTarget
  clear?: boolean
  submit?: boolean
  delayMs?: number
  timeoutMs?: number
}
export interface PressInput {
  key: string
  target?: ElementTarget
  timeoutMs?: number
}
export interface ScrollInput {
  target?: ElementTarget
  delta?: { x: number; y: number }
  to?: "top" | "bottom" | "start" | "end"
  timeoutMs?: number
}
export interface EvaluateInput {
  script: string
  args?: unknown[]
  awaitPromise?: boolean
  timeoutMs?: number
  maxResultBytes?: number
}
export interface WebMcpListInput {
  tabId?: string
  timeoutMs?: number
}
export interface WebMcpCallInput {
  tabId?: string
  documentId: string
  name: string
  signature: string
  input: Record<string, unknown>
  timeoutMs?: number
}
export interface WebMcpTool {
  name: string
  title?: string
  description: string
  signature: string
  inputSchema: unknown
  outputSchema?: unknown
  annotations?: {
    readOnlyHint?: boolean
    consequentialHint?: boolean
    untrustedContentHint?: boolean
    debugging?: boolean
  }
}
export interface WebMcpListOutput {
  webmcp: {
    tabId: string
    documentId: string
    url: string
    origin: string
    supported: boolean
    tools: WebMcpTool[]
    total: number
    truncated: boolean
    error?: string
  }
}
export interface WebMcpCallOutput {
  webmcp: {
    tabId: string
    documentId: string
    url: string
    origin: string
    supported: boolean
    status: "returned" | "unsupported" | "stale-tool" | "registry-error" | "execution-error" | "result-too-large"
    output: string
    executionMayHaveOccurred: boolean
  }
}

export type WaitForCondition =
  | { type: "selector"; selector: Locator }
  | { type: "text"; text: string; visible?: boolean }
  | { type: "url"; pattern: string }
  | { type: "expression"; script: string }

export interface WaitForInput {
  condition: WaitForCondition
  target?: ElementTarget
  state?: "visible" | "hidden" | "attached" | "detached"
  timeoutMs?: number
}
export interface ObserveInput {
  action: "start" | "status" | "stop" | "cancel" | "export"
  tabId?: string
  kind?: "console" | "network" | "both"
  captureId?: string
  filter?: string
  maxEvents?: number
  durationMs?: number
  timeoutMs?: number
}
export interface RecordingStartInput {
  tabId?: string
  format?: "jpeg-sequence" | "webm" | "gif"
  includeAudio?: boolean
  maxDurationMs?: number
  maxBytes?: number
  timeoutMs?: number
}
export interface RecordingStopInput {
  tabId?: string
  recordingId?: string
  timeoutMs?: number
}
export interface CloseInput {
  tabId?: string
  closeWindow?: boolean
  timeoutMs?: number
}
export interface HighlightInput {
  target: ElementTarget
  timeoutMs?: number
}
export type AnnotationTone = "neutral" | "info" | "success" | "warning" | "danger"
export interface AnnotationTarget {
  target: ElementTarget
  label?: string
  tone?: AnnotationTone
}
export interface AnnotateInput {
  tabId?: string
  targets?: AnnotationTarget[]
  clear?: boolean
  durationMs?: number
  timeoutMs?: number
}
export interface QueryInput {
  target: Locator
  maxResults?: number
  timeoutMs?: number
}
export interface ProfilerStartInput {
  component?: string
  timeoutMs?: number
}
export interface ProfilerStopInput {
  component?: string
  timeoutMs?: number
}
export interface ReactInspectInput {
  target: ElementTarget
  timeoutMs?: number
}

/** Wire BrowserState (status op) — NOT the renderer BrowserState above. */
export interface WireBrowserState {
  connected: boolean
  host?: { hostId: string; protocolVersion: number; hostEpoch: number }
  guest?: {
    windowId: string
    state: "attached" | "detached" | "crashed" | "unavailable"
    activeTab?: { tabId: string; url: string; title: string; readyState: string; viewport: Viewport }
  }
  appearance: Appearance
  recording: { active: boolean; recordingId?: string }
}

export interface StatusOutput {
  status: WireBrowserState
  tabs: SessionTabInfo[]
}

/** Renderer-facing aggregate state (window.api.browser.getState). */
export interface BrowserState {
  host: {
    connected: boolean
    hostId: string | null
    hostEpoch: number | null
    connectionId: string | null
    windowId: string
    capabilities: HostCapabilities
  }
  guest: {
    attached: boolean
    activeTabId: string | null
    url: string | null
    controller: BrowserController
    zoomFactor: number
  }
  appearance: Appearance
  tabs: RendererGuestTabState[]
  /** Extension lane (chrome-attach) — optional protocol v3 status projection. */
  chrome?: {
    attached: boolean
    activeTabId: string | null
    url: string | null
    tabs: RendererGuestTabState[]
  }
}
export interface OpenOutput {
  opened: {
    tabId: string
    lane?: "chrome" | "webview"
    url: string
    title: string
    readyState: WireGuestTabState["readyState"]
    viewport: Viewport
    owner: HostOwner
  }
}
export interface NavigateOutput {
  navigated: {
    tabId: string
    url: string
    title: string
    readyState: WireGuestTabState["readyState"]
    httpStatus?: number
    redirectedFrom?: string
    viewport: Viewport
  }
}
export interface ResizeOutput {
  resized: {
    width: number
    height: number
    dpr: number
    actualWidth: number
    actualHeight: number
  }
}
export interface SetAppearanceOutput {
  appearance: Appearance
  effective: "light" | "dark"
}
export interface SnapshotOutput {
  snapshot: {
    tabId: string
    url: string
    tree: A11yNode[]
    elements: SnapshotElement[]
    text: string
    truncated: boolean
    count: number
    viewport: Viewport
    snapshotVersion: number
  }
}
export interface ScreenshotOutput {
  screenshot: {
    tabId: string
    url: string
    title: string
    mime: "image/png" | "image/jpeg"
    data: string
    width: number
    height: number
    viewport: Viewport
    capturedAt: number
    path?: string
  }
}
export interface VisualEnvironment {
  schemaVersion: 1
  lane: "webview" | "extension"
  platform: string
  engine: "chromium"
  engineMajor?: number
  appearance?: Appearance
  snapeyeVersion?: string
  snapdomVersion?: string
  redactionPolicySha256?: string
}
export interface VisualResult {
  schemaVersion: 1
  protocolVersion: 1
  runId: string
  status: "ok" | "error"
  operation: "capture" | "diff" | "record"
  name?: string
  target?: { selector?: string; descriptor?: string }
  startedAt?: string
  finishedAt?: string
  image?: { coordinateSpace: "target-css-px"; cssWidth: number; cssHeight: number; pixelWidth: number; pixelHeight: number; scale: number }
  timing?: { captureMs: number }
  diff?: {
    changed: boolean
    changedRatio: number
    regionCount: number
    regionsTruncated: boolean
    regions: Array<{ x: number; y: number; width: number; height: number; aggregate: boolean }>
  }
  record?: {
    durationRequestedMs: number
    durationActualMs: number
    fpsRequested: number
    fpsActual: number
    frameCount: number
    timestampsMs: number[]
    format: "gif" | "video" | "both"
    filmstrip: {
      file: "frames.png"
      columns: number
      rows: number
      cellWidth: number
      cellHeight: number
      gap: number
      width: number
      height: number
      cells: Array<{ cell: number; frameIndex: number; timestampMs: number; x: number; y: number }>
    }
  }
  artifacts?: Record<string, string | undefined>
  error?: { code: string; message: string; details?: unknown }
  opencode?: VisualEnvironment
}
export interface VisualCaptureOutput { visual: VisualResult }
export interface VisualDiffOutput { visual: VisualResult }
export interface VisualRecordOutput { visual: VisualResult }
export interface ClickOutput {
  clicked: {
    target: ResolvedTarget
    coords: Coords
    clickCount: number
    afterUrl?: string
    afterTitle?: string
  }
}
export interface TypeOutput {
  typed: {
    target?: ResolvedTarget
    value: string
    caret: { selectionStart: number; selectionEnd: number }
    submitted: boolean
  }
}
export interface PressOutput {
  pressed: {
    key: string
    target?: ResolvedTarget
    repeat: boolean
    modifiers: string[]
  }
}
export interface ScrollOutput {
  scrolled: {
    target?: ResolvedTarget
    viewport: Viewport
    scrollX: number
    scrollY: number
  }
}
export interface EvaluateOutput {
  evaluated: {
    result: unknown
    type: string
    truncated: boolean
    error?: string
  }
}
export interface WaitForOutput {
  waited: {
    condition?: WaitForCondition
    target?: ResolvedTarget
    satisfied: true
    at: { time: number; url: string; title: string }
    element?: ResolvedTarget
  }
}
export interface RecordingStartOutput {
  recording: {
    recordingId: string
    format: string
    startedAt: number
    tabId: string
  }
}
export interface RecordingStopOutput {
  recording: {
    recordingId: string
    stoppedAt: number
    durationMs: number
    sizeBytes: number
    artifact: { type: "file"; mime: "video/webm" | "image/gif" | "text/html"; url: string; path?: string }
  }
}
export interface CloseOutput {
  closed: {
    tabId: string
    wasActive: boolean
    guestsRemaining: number
  }
}
export interface HighlightOutput {
  highlighted: {
    target: ResolvedTarget
    at: { time: number }
  }
}
export interface AnnotateOutput {
  annotated: {
    tabId: string
    count: number
    cleared: boolean
    at: { time: number }
  }
}
export interface QueryMatch {
  ref?: string
  role?: string
  name?: string
  selector?: ElementSelector
  scope?: Locator["scope"]
  rect: Rect
  center: Coords
  visibility: "visible" | "hidden"
  display: string
  position: "static" | "relative" | "absolute" | "fixed" | "sticky"
  text?: string
}

export interface QueryOutput {
  queried: {
    tabId: string
    url: string
    matches: QueryMatch[]
    count: number
    truncated: boolean
  }
}
export interface ProfilerStartOutput {
  started: { snapshotVersion: number }
}
export interface ProfilerResult {
  commits: number
  windowMs: number
  topRenders: Array<{ name: string; count: number }>
  propsDiff?: unknown
  truncated: boolean
}

export interface ProfilerStopOutput {
  profiled: ProfilerResult
}
export interface ReactComponentInfo {
  name: string
  source?: { file: string; line?: number; column?: number }
  props?: unknown
  hooks?: unknown[]
}
export interface ReactInspectOutput {
  inspected: {
    tabId: string
    hasReact: boolean
    component?: ReactComponentInfo
    ancestors: ReactComponentInfo[]
  }
}

// --- runtime guards (pure; unit-tested) ---------------------------------------

const OPERATION_NAMES: readonly BrowserOperationName[] = [
  "status",
  "open",
  "claim",
  "set_tab_owner",
  "navigate",
  "resize",
  "set_appearance",
  "snapshot",
  "screenshot",
  "visual_capture",
  "visual_diff",
  "visual_record",
  "visual_history",
  "visual_artifact",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "webmcp_list",
  "webmcp_call",
  "wait_for",
  "recording_start",
  "recording_stop",
  "close",
  "highlight",
  "annotate",
  "query",
  "profiler_start",
  "profiler_stop",
  "react_inspect",
  "refresh",
  "duplicate",
  "set_muted",
  "open_devtools",
  "hard_reload",
  "clear_cookies",
  "clear_cache",
  "extensions_list",
  "extension_set_enabled",
]

const ERROR_TAGS: readonly BrowserErrorTag[] = [
  "BrowserHostUnavailable",
  "BrowserProtocolMismatch",
  "BrowserTabNotFound",
  "BrowserGuestCrashed",
  "BrowserControlInterrupted",
  "BrowserInvalidSelector",
  "BrowserTargetNotFound",
  "BrowserTimeout",
  "BrowserResultTooLarge",
  "BrowserDebuggerConflict",
  "BrowserUnsupportedOperation",
  "BrowserPermissionDenied",
  "BrowserNotAttached",
  "BrowserOperationFailed",
  "BrowserStaleRefError",
  "BrowserNotAReactAppError",
]

export const isBrowserOperationName = (value: unknown): value is BrowserOperationName =>
  typeof value === "string" && (OPERATION_NAMES as readonly string[]).includes(value)

export const isBrowserErrorTag = (value: unknown): value is BrowserErrorTag =>
  typeof value === "string" && (ERROR_TAGS as readonly string[]).includes(value)

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const isCoords = (value: unknown): value is Coords =>
  isRecord(value) && typeof value.x === "number" && typeof value.y === "number"

export const isLocator = (value: unknown): value is Locator =>
  isRecord(value) &&
  typeof value.type === "string" &&
  (LOCATOR_TYPES as readonly string[]).includes(value.type) &&
  typeof value.value === "string"

const LOCATOR_TYPES: readonly LocatorType[] = [
  "css",
  "text",
  "role",
  "testid",
  "xpath",
  "placeholder",
  "label",
  "name",
]

export const isRefTarget = (value: unknown): value is RefTarget =>
  isRecord(value) && typeof value.ref === "string" && typeof value.snapshotVersion === "number"

export const isElementTarget = (value: unknown): value is ElementTarget =>
  isRefTarget(value) || isLocator(value) || isCoords(value)

export const isBrokerRequest = (value: unknown): value is BrokerRequest => {
  if (!isRecord(value)) return false
  if (typeof value.requestId !== "string" || value.requestId.length === 0) return false
  const principal = browserPrincipalFromRequest({
    sessionId: typeof value.sessionId === "string" ? value.sessionId : undefined,
    principal:
      isRecord(value.principal) && value.principal.kind === "session" && typeof value.principal.sessionId === "string"
        ? { kind: "session", sessionId: value.principal.sessionId }
        : isRecord(value.principal) && value.principal.kind === "external" && typeof value.principal.principalId === "string"
          ? { kind: "external", principalId: value.principal.principalId }
          : undefined,
  })
  const internal = isRecord(value.control) && value.control.kind === "user-assignment" &&
    value.sessionId === undefined && value.principal === undefined &&
    isRecord(value.operation) && value.operation.name === "set_tab_owner" &&
    isRecord(value.operation.input) && typeof value.operation.input.tabId === "string" &&
    value.operation.input.tabId.length > 0 && value.tabId === value.operation.input.tabId
  if (!principal && !internal) return false
  if (value.control !== undefined && !internal) return false
  if (typeof value.windowId !== "string" || value.windowId.length === 0) return false
  if (value.messageId !== undefined && (typeof value.messageId !== "string" || value.messageId.length === 0)) return false
  if (value.workspaceId !== undefined && typeof value.workspaceId !== "string") return false
  if (value.directory !== undefined && typeof value.directory !== "string") return false
  if (value.toolCallId !== undefined && typeof value.toolCallId !== "string") return false
  if (typeof value.timeoutMs !== "number" || !Number.isFinite(value.timeoutMs) || value.timeoutMs <= 0) return false
  if (!isRecord(value.operation)) return false
  if (!isBrowserOperationName(value.operation.name)) return false
  if (!("input" in value.operation)) return false
  if (value.tabId !== undefined && typeof value.tabId !== "string") return false
  return true
}

export const isHumanInputSignal = (value: unknown): value is HumanInputSignal => {
  if (!isRecord(value) || typeof value.kind !== "string") return false
  if (value.kind === "pointer") {
    return (
      typeof value.x === "number" &&
      typeof value.y === "number" &&
      typeof value.button === "number"
    )
  }
  if (value.kind === "key") {
    return typeof value.key === "string" && typeof value.code === "string"
  }
  return false
}

/** A finite number — NaN/Infinity are never acceptable in a wire rect. */
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

/** A finite, non-negative number — width/height must never be negative, and a
 * malformed rect (NaN/Infinity/negative) is rejected wholesale, never coerced.
 * x/y of element/region/crop rects must also be non-negative; stroke `bounds`
 * (see isAnnotationStroke) may legitimately extend to negative coordinates
 * near the viewport origin, so it is checked separately. */
const isNonNegative = (value: unknown): value is number =>
  isFiniteNumber(value) && value >= 0

const isAnnotationRect = (value: unknown): value is AnnotationRect =>
  isRecord(value) &&
  isNonNegative(value.x) &&
  isNonNegative(value.y) &&
  isNonNegative(value.width) &&
  isNonNegative(value.height)

const isAnnotationSourceFrame = (value: unknown): value is AnnotationSourceFrame =>
  isRecord(value) &&
  typeof value.file === "string" &&
  (value.line === undefined || (typeof value.line === "number" && Number.isFinite(value.line))) &&
  (value.column === undefined || (typeof value.column === "number" && Number.isFinite(value.column)))

const isAnnotationElementContext = (value: unknown): value is AnnotationElementContext =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.tagName === "string" &&
  (value.selector === null || typeof value.selector === "string") &&
  typeof value.htmlPreview === "string" &&
  value.htmlPreview.length <= ANNOTATION_MAX_HTML_PREVIEW_BYTES &&
  (value.componentName === null || typeof value.componentName === "string") &&
  (value.source === null || isAnnotationSourceFrame(value.source)) &&
  typeof value.styles === "string" &&
  value.styles.length <= ANNOTATION_MAX_STYLES_BYTES &&
  isAnnotationRect(value.rect)

const isAnnotationRegion = (value: unknown): value is AnnotationRegion =>
  isRecord(value) && typeof value.id === "string" && isAnnotationRect(value.rect)

const isAnnotationStroke = (value: unknown): value is AnnotationStroke =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.color === "string" &&
  typeof value.width === "number" &&
  Number.isFinite(value.width) &&
  value.width > 0 &&
  Array.isArray(value.points) &&
  value.points.length > 0 &&
  value.points.length <= ANNOTATION_MAX_POINTS_PER_STROKE &&
  value.points.every(
    (p) => isRecord(p) && typeof p.x === "number" && Number.isFinite(p.x) && typeof p.y === "number" && Number.isFinite(p.y),
  ) &&
  // stroke bounds may extend to negative coords near the viewport origin, so
  // only finiteness + non-negative dimensions are required here.
  isRecord(value.bounds) &&
  isFiniteNumber(value.bounds.x) &&
  isFiniteNumber(value.bounds.y) &&
  isNonNegative(value.bounds.width) &&
  isNonNegative(value.bounds.height)

const isAnnotationStyleChange = (value: unknown): value is AnnotationStyleChange =>
  isRecord(value) &&
  typeof value.targetId === "string" &&
  (value.selector === null || typeof value.selector === "string") &&
  typeof value.property === "string" &&
  (value.previousValue === null || typeof value.previousValue === "string") &&
  typeof value.value === "string"

/** Trust boundary: the main process does not accept the guest's JS object
 * as-is. Every nested field is checked, and — critically — `screenshot` must
 * be exactly `null`; main owns the capture, so a payload claiming to already
 * carry screenshot bytes is rejected rather than trusted.
 *
 * Hard caps are enforced HERE, at the boundary, not only by the producer: an
 * oversized/over-counted payload is rejected wholesale. The contract never
 * coerces or truncates — a structural failure means the whole message is
 * dropped. */
export const isBrowserAnnotationPayload = (value: unknown): value is BrowserAnnotationPayload => {
  if (!isRecord(value)) return false
  if (typeof value.id !== "string") return false
  if (typeof value.pageUrl !== "string") return false
  if (value.pageTitle !== null && typeof value.pageTitle !== "string") return false
  if (typeof value.comment !== "string") return false
  if (value.comment.length > ANNOTATION_MAX_COMMENT_LENGTH) return false
  if (!Array.isArray(value.elements) || !value.elements.every(isAnnotationElementContext)) return false
  if (value.elements.length > ANNOTATION_MAX_ELEMENTS) return false
  if (!Array.isArray(value.regions) || !value.regions.every(isAnnotationRegion)) return false
  if (!Array.isArray(value.strokes) || !value.strokes.every(isAnnotationStroke)) return false
  if (value.strokes.length > ANNOTATION_MAX_STROKES) return false
  if (!Array.isArray(value.styleChanges) || !value.styleChanges.every(isAnnotationStyleChange)) return false
  if (value.styleChanges.length > ANNOTATION_MAX_STYLE_CHANGES) return false
  // The invariant that must never be optimized away: the guest MUST NOT supply
  // screenshot bytes. main owns pixel capture. Any non-null here is a spoof.
  if (value.screenshot !== null) return false
  if (value.cropRect !== null && !isAnnotationRect(value.cropRect)) return false
  if (value.submission !== "attach" && value.submission !== "send") return false
  if (typeof value.createdAt !== "string") return false
  return true
}

/** Guests may only load http(s) — blocks custom schemes/file. */
export const isBrowserGuestUrl = (value: string): boolean => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === "http:" || url.protocol === "https:"
}

export const toRendererGuestTabState = (tab: GuestTabState, active: boolean): RendererGuestTabState => ({
  tabId: tab.runtimeTabId,
  lifecycleGeneration: tab.lifecycleGeneration,
  url: tab.url,
  title: tab.title,
  readyState: tab.crashed ? "LoadFailed" : tab.loading || tab.readyState !== "complete" ? "Loading" : "Success",
  controller: tab.controller,
  zoomFactor: tab.zoomFactor,
  attached: tab.attached,
  owner: tab.owner,
  active,
  muted: tab.muted,
})

/** Close-range computation (D8): which tab ids to close for a mode, relative to
 * the tab at `tabId`, in registry order. Pure + unit-tested. */
export const rangeTargets = (tabIds: readonly string[], tabId: string, mode: "left" | "right" | "others" | "all"): string[] => {
  const index = tabIds.indexOf(tabId)
  switch (mode) {
    case "left":
      return index <= 0 ? [] : tabIds.slice(0, index)
    case "right":
      return index < 0 ? [] : tabIds.slice(index + 1)
    case "others":
      return tabIds.filter((id) => id !== tabId)
    case "all":
      return [...tabIds]
  }
}

/** Can this session dispatch to a tab with this owner? (O1/O2/O3 — mirror of the
 * core broker helper; desktop cannot import core, so it is mirrored here.) */
export const canDispatchTab = (owner: HostOwner, input: BrowserPrincipal | string): "ok" | "other-agent" | "user-owned" => {
  if (owner.kind === "user") return "user-owned"
  return sameBrowserPrincipal(owner, normalizeBrowserPrincipal(input)) ? "ok" : "other-agent"
}

/** Can this session claim a tab with this owner? (O4/O5/O6) */
export const canClaimTab = (owner: HostOwner, input: BrowserPrincipal | string): "ok" | "idempotent" | "denied" => {
  if (owner.kind === "user") return "ok"
  return sameBrowserPrincipal(owner, normalizeBrowserPrincipal(input)) ? "idempotent" : "denied"
}
