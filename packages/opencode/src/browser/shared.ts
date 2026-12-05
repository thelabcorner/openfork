export * as BrowserShared from "./shared"

import { BrowserError, type BrowserErrorCertainty, type BrowserErrorClass } from "@opencode-ai/core/browser/host-broker"
import { Schema } from "effect"
import { ObserveInput, ObserveOutput } from "@opencode-ai/protocol/groups/browser"
export { ObserveInput, ObserveOutput }
import { ReleaseInput, ReleaseOutput } from "@opencode-ai/protocol/groups/browser"
export { ReleaseInput, ReleaseOutput }
import {
  A11yNode,
  AnnotateInput,
  AnnotateOutput,
  AnnotationTarget,
  AnnotationTone,
  BrowserErrorTag,
  BrowserState,
  BrokerError,
  BrokerRequest,
  BrokerResponse,
  ClaimInput,
  ClaimOutput,
  ClickInput,
  ClickOutput,
  CloseInput,
  CloseOutput,
  Coords,
  ElementSelector,
  ElementState,
  ElementTarget,
  EvaluateInput,
  EvaluateOutput,
  WebMcpListInput,
  WebMcpListOutput,
  WebMcpCallInput,
  WebMcpCallOutput,
  ExtensionsListInput,
  ExtensionsListOutput,
  ExtensionInfo,
  HighlightInput,
  HighlightOutput,
  HostCapabilities,
  HostEvent,
  HostGuestState,
  HostHello,
  HostHelloReply,
  HostOwner,
  HostRegistration,
  HostRegistrationInfo,
  Locator,
  NavigateInput,
  NavigateOutput,
  OpenDevtoolsInput,
  OpenDevtoolsOutput,
  OpenInput,
  OpenOutput,
  PressInput,
  PressOutput,
  ProfilerResult,
  ProfilerStartInput,
  ProfilerStartOutput,
  ProfilerStopInput,
  ProfilerStopOutput,
  QueryInput,
  QueryOutput,
  QueryMatch,
  ReactComponentInfo,
  ReactInspectInput,
  ReactInspectOutput,
  RecordingStartInput,
  RecordingStartOutput,
  RecordingStopInput,
  RecordingStopOutput,
  Rect,
  RefTarget,
  ResizeInput,
  ResizeOutput,
  ResolvedTarget,
  ScrollInput,
  ScrollOutput,
  SelectorConfidence,
  SessionTabInfo,
  SetAppearanceInput,
  SetAppearanceOutput,
  ScreenshotInput,
  ScreenshotOutput,
  VisualCaptureInput,
  VisualCaptureOutput,
  VisualDiffInput,
  VisualDiffOutput,
  VisualRecordInput,
  VisualRecordOutput,
  VisualHistoryInput,
  VisualHistoryOutput,
  VisualArtifactInput,
  VisualArtifactOutput,
  VisualArtifactDescriptor,
  VisualArtifactKind,
  VisualBaselineSummary,
  VisualRunSummary,
  VisualCaptureResult,
  VisualDiffResult,
  VisualRecordResult,
  VisualDiffMetadata,
  VisualEnvironment,
  VisualTarget,
  SnapshotElement,
  SnapshotInput,
  SnapshotOutput,
  SnapshotRef,
  StatusInput,
  StatusOutput,
  TypeInput,
  TypeOutput,
  Viewport,
  WaitForCondition,
  WaitForInput,
  WaitForOutput,
  type BrowserOperationName,
} from "@opencode-ai/protocol/groups/browser"

/**
 * Tool-facing shared schemas for the `browser_*` tool surface.
 *
 * These re-export the wire shapes from `@opencode-ai/protocol/groups/browser`
 * (the single source of truth) and add the tool-layer conveniences: the
 * per-operation input/output schema maps (typed dispatch), the permission
 * family map, the error-tag → model-facing prose map, and helpers used by
 * every tool's `ctx.ask` and result rendering.
 */

export {
  A11yNode,
  AnnotateInput,
  AnnotateOutput,
  AnnotationTarget,
  AnnotationTone,
  BrowserErrorTag,
  BrowserState,
  BrokerError,
  BrokerRequest,
  BrokerResponse,
  ClaimInput,
  ClaimOutput,
  ClickInput,
  ClickOutput,
  CloseInput,
  CloseOutput,
  Coords,
  ElementSelector,
  ElementState,
  ElementTarget,
  EvaluateInput,
  EvaluateOutput,
  WebMcpListInput,
  WebMcpListOutput,
  WebMcpCallInput,
  WebMcpCallOutput,
  ExtensionsListInput,
  ExtensionsListOutput,
  ExtensionInfo,
  HighlightInput,
  HighlightOutput,
  HostCapabilities,
  HostEvent,
  HostGuestState,
  HostHello,
  HostHelloReply,
  HostOwner,
  HostRegistration,
  HostRegistrationInfo,
  Locator,
  NavigateInput,
  NavigateOutput,
  OpenDevtoolsInput,
  OpenDevtoolsOutput,
  OpenInput,
  OpenOutput,
  PressInput,
  PressOutput,
  ProfilerResult,
  ProfilerStartInput,
  ProfilerStartOutput,
  ProfilerStopInput,
  ProfilerStopOutput,
  QueryInput,
  QueryOutput,
  QueryMatch,
  ReactComponentInfo,
  ReactInspectInput,
  ReactInspectOutput,
  RecordingStartInput,
  RecordingStartOutput,
  RecordingStopInput,
  RecordingStopOutput,
  Rect,
  RefTarget,
  ResizeInput,
  ResizeOutput,
  ResolvedTarget,
  ScrollInput,
  ScrollOutput,
  SelectorConfidence,
  SessionTabInfo,
  SetAppearanceInput,
  SetAppearanceOutput,
  ScreenshotInput,
  ScreenshotOutput,
  VisualCaptureInput,
  VisualCaptureOutput,
  VisualDiffInput,
  VisualDiffOutput,
  VisualRecordInput,
  VisualRecordOutput,
  VisualHistoryInput,
  VisualHistoryOutput,
  VisualArtifactInput,
  VisualArtifactOutput,
  VisualArtifactDescriptor,
  VisualArtifactKind,
  VisualBaselineSummary,
  VisualRunSummary,
  VisualCaptureResult,
  VisualDiffResult,
  VisualRecordResult,
  VisualDiffMetadata,
  VisualEnvironment,
  VisualTarget,
  SnapshotElement,
  SnapshotInput,
  SnapshotOutput,
  SnapshotRef,
  StatusInput,
  StatusOutput,
  TypeInput,
  TypeOutput,
  Viewport,
  WaitForCondition,
  WaitForInput,
  WaitForOutput,
}
export type { BrowserOperationName }
export { BrowserError }
export type { BrowserErrorClass }

/** Typed input schema per operation — the tool `Parameters` for each tool. */
export const OperationInput = {
  status: StatusInput,
  open: OpenInput,
  claim: ClaimInput,
  release: ReleaseInput,
  navigate: NavigateInput,
  resize: ResizeInput,
  set_appearance: SetAppearanceInput,
  snapshot: SnapshotInput,
  screenshot: ScreenshotInput,
  visual_capture: VisualCaptureInput,
  visual_diff: VisualDiffInput,
  visual_record: VisualRecordInput,
  visual_history: VisualHistoryInput,
  visual_artifact: VisualArtifactInput,
  click: ClickInput,
  type: TypeInput,
  press: PressInput,
  scroll: ScrollInput,
  evaluate: EvaluateInput,
  webmcp_list: WebMcpListInput,
  webmcp_call: WebMcpCallInput,
  wait_for: WaitForInput,
  observe: ObserveInput,
  recording_start: RecordingStartInput,
  recording_stop: RecordingStopInput,
  close: CloseInput,
  query: QueryInput,
  highlight: HighlightInput,
  annotate: AnnotateInput,
  profiler_start: ProfilerStartInput,
  profiler_stop: ProfilerStopInput,
  react_inspect: ReactInspectInput,
  open_devtools: OpenDevtoolsInput,
  extensions_list: ExtensionsListInput,
}

/** Typed output schema per operation — validates the host's success object. */
export const OperationOutput = {
  status: StatusOutput,
  open: OpenOutput,
  claim: ClaimOutput,
  release: ReleaseOutput,
  navigate: NavigateOutput,
  resize: ResizeOutput,
  set_appearance: SetAppearanceOutput,
  snapshot: SnapshotOutput,
  screenshot: ScreenshotOutput,
  visual_capture: VisualCaptureOutput,
  visual_diff: VisualDiffOutput,
  visual_record: VisualRecordOutput,
  visual_history: VisualHistoryOutput,
  visual_artifact: VisualArtifactOutput,
  click: ClickOutput,
  type: TypeOutput,
  press: PressOutput,
  scroll: ScrollOutput,
  evaluate: EvaluateOutput,
  webmcp_list: WebMcpListOutput,
  webmcp_call: WebMcpCallOutput,
  wait_for: WaitForOutput,
  observe: ObserveOutput,
  recording_start: RecordingStartOutput,
  recording_stop: RecordingStopOutput,
  close: CloseOutput,
  query: QueryOutput,
  highlight: HighlightOutput,
  annotate: AnnotateOutput,
  profiler_start: ProfilerStartOutput,
  profiler_stop: ProfilerStopOutput,
  react_inspect: ReactInspectOutput,
  open_devtools: OpenDevtoolsOutput,
  extensions_list: ExtensionsListOutput,
}

export type OperationName = keyof typeof OperationInput

export type OperationInputOf<Name extends OperationName> = (typeof OperationInput)[Name]["Type"]
export type OperationOutputOf<Name extends OperationName> = (typeof OperationOutput)[Name]["Type"]

/** Default host-side timeout per operation (ms). Tools override via timeoutMs?. */
export const DEFAULT_TIMEOUT_MS: Record<OperationName, number> = {
  status: 10_000,
  snapshot: 30_000,
  screenshot: 30_000,
  visual_capture: 60_000,
  visual_diff: 60_000,
  visual_record: 90_000,
  visual_history: 10_000,
  visual_artifact: 10_000,
  open: 30_000,
  claim: 10_000,
  release: 10_000,
  navigate: 30_000,
  resize: 10_000,
  set_appearance: 10_000,
  click: 15_000,
  type: 15_000,
  press: 15_000,
  scroll: 15_000,
  evaluate: 15_000,
  webmcp_list: 15_000,
  webmcp_call: 20_000,
  wait_for: 30_000,
  observe: 15_000,
  recording_start: 15_000,
  // Optional locally provisioned VP8/FFmpeg encoding may take up to 45s.
  // Leave bounded transport/teardown slack without any unbounded wait.
  recording_stop: 65_000,
  close: 10_000,
  query: 15_000,
  highlight: 15_000,
  annotate: 15_000,
  profiler_start: 10_000,
  profiler_stop: 10_000,
  react_inspect: 10_000,
  open_devtools: 10_000,
  extensions_list: 10_000,
}

/** Permission family per operation (design §5 + premium amendment). */
export type BrowserFamily = "browser.read" | "browser.navigate" | "browser.interact" | "browser.evaluate" | "browser.record" | "browser.visual"

export const FAMILY: Record<OperationName, BrowserFamily> = {
  status: "browser.read",
  snapshot: "browser.read",
  screenshot: "browser.read",
  visual_capture: "browser.visual",
  visual_diff: "browser.visual",
  visual_record: "browser.visual",
  visual_history: "browser.visual",
  visual_artifact: "browser.visual",
  query: "browser.read",
  profiler_start: "browser.read",
  profiler_stop: "browser.read",
  react_inspect: "browser.read",
  extensions_list: "browser.read",
  open: "browser.navigate",
  claim: "browser.navigate",
  release: "browser.navigate",
  navigate: "browser.navigate",
  close: "browser.navigate",
  resize: "browser.interact",
  set_appearance: "browser.interact",
  click: "browser.interact",
  type: "browser.interact",
  press: "browser.interact",
  scroll: "browser.interact",
  wait_for: "browser.interact",
  observe: "browser.record",
  highlight: "browser.interact",
  annotate: "browser.interact",
  evaluate: "browser.evaluate",
  webmcp_list: "browser.read",
  webmcp_call: "browser.evaluate",
  open_devtools: "browser.evaluate",
  recording_start: "browser.record",
  recording_stop: "browser.record",
}

/** Model-facing prose for each broker error tag (tool `output` on failure). */
export const ERROR_MESSAGE: Record<Schema.Schema.Type<typeof BrowserErrorTag>, string> = {
  BrowserHostUnavailable:
    "No live Desktop browser host is registered with this OpenFork sidecar. Start or reconnect the Desktop browser host; browser_open cannot repair a missing host registration.",
  BrowserProtocolMismatch:
    "The Desktop host speaks a different broker protocol version. The host must re-register; ask the user to restart the browser panel.",
  BrowserTabNotFound:
    "This session has no browser tab. Call browser_open to create a tab for this session.",
  BrowserGuestCrashed: "The browser guest crashed. Call browser_open to recreate it.",
  BrowserControlInterrupted:
    "Browser control was interrupted (the user took over, a newer host connection superseded this one, or the operation was aborted). A mutating operation may already have executed: inspect browser state (snapshot/status) before replaying it.",
  BrowserInvalidSelector:
    "The locator could not be parsed. Rewrite the selector (valid CSS, XPath, or a supported locator type).",
  BrowserTargetNotFound:
    "The target matched no element (or the element is not actionable). Re-snapshot and retry with a fresh ref or locator from the snapshot.",
  BrowserTimeout: "The browser operation timed out. Retry, possibly with a longer timeoutMs or a smaller operation.",
  BrowserResultTooLarge:
    "The result exceeded the size cap. Narrow the request (maxDepth, smaller script, or fewer elements).",
  BrowserDebuggerConflict:
    "The CDP debugger is unavailable (guest is being inspected or the debugger is attached elsewhere).",
  BrowserUnsupportedOperation: "This Desktop host does not support the operation (missing capability).",
  BrowserPermissionDenied:
    "This tab belongs to another session or to the user; you may not control it. Claim a user tab with browser_claim, or open your own tab.",
  BrowserNotAttached: "The guest exists but no page is attached. Call browser_open to attach a page.",
  BrowserOperationFailed: "The browser operation failed. See the error details; retry may help.",
  BrowserStaleRefError:
    "The element reference is stale — the page changed since the snapshot it came from. Re-snapshot and retry with the new ref.",
  BrowserNotAReactAppError:
    "The page is not a React application, so React profiling is unavailable. Profiling only reports render-count approximations, never wall-clock timing.",
}

/**
 * Map a decoded `BrokerResponse` error arm (or a broker-detected failure) onto
 * a typed `BrowserErrorClass` with model-facing prose.
 */
export function toBrowserError(error: {
  tag: Schema.Schema.Type<typeof BrowserErrorTag>
  message: string
  retryable: boolean
  details?: unknown
  certainty?: BrowserErrorCertainty
}): BrowserErrorClass {
  return BrowserError.make(error.tag, error)
}

/**
 * Did the broker lose the outcome of an envelope it had already handed to the
 * host (transport loss/timeout, supersession, or mid-flight abort)?
 *
 * Certainty is a verified property of where the failure happened, so it is read
 * from the payload field — never inferred from message text. Mutating callers
 * must not treat such a failure as safely repeatable; read-only callers may.
 */
export function isDispatchedUnconfirmed(error: BrowserErrorClass): boolean {
  return error.certainty === "dispatched_unconfirmed"
}

/**
 * Permission pattern for a tool's `ctx.ask`. Navigate/open use the target URL's
 * origin; everything else uses `"*"` (the active tab's origin is only known
 * after a status/snapshot round-trip, so family-wide rules apply for v1).
 */
export function permissionPattern(operation: OperationName, url?: string): string {
  if (url && (operation === "open" || operation === "navigate")) {
    try {
      return new URL(url).origin
    } catch {
      return "*"
    }
  }
  return "*"
}

export function formatViewport(viewport: Schema.Schema.Type<typeof Viewport>): string {
  return `${viewport.width}x${viewport.height}@${viewport.dpr}x scroll(${viewport.scrollX},${viewport.scrollY})`
}

export function formatOwner(owner: Schema.Schema.Type<typeof HostOwner>): string {
  if (owner.kind === "user") return "user"
  if (owner.kind === "agent") return `agent(${owner.sessionId})`
  return `external(${owner.principalId})`
}

export function formatTarget(target: Schema.Schema.Type<typeof ResolvedTarget>): string {
  const parts: string[] = []
  if (target.ref !== undefined) parts.push(`ref ${target.ref}`)
  if (target.selector !== undefined) parts.push(`selector [${target.selector.kind}] ${target.selector.value} (${target.selector.confidence})`)
  if (target.tagName !== undefined) parts.push(`<${target.tagName}>`)
  if (target.role !== undefined) parts.push(`role=${target.role}`)
  if (target.name !== undefined) parts.push(`name=${target.name}`)
  if (target.rect !== undefined) {
    parts.push(`rect (${Math.round(target.rect.x)},${Math.round(target.rect.y)} ${Math.round(target.rect.width)}x${Math.round(target.rect.height)})`)
  }
  if (target.center !== undefined) parts.push(`center (${target.center.x},${target.center.y})`)
  return parts.length > 0 ? parts.join(" ") : "unresolved target"
}
