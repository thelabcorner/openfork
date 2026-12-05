export * as ExchangeBrowser from "./browser"

import path from "node:path"
import { Effect, Result, Schema } from "effect"
import { BrowserHostBroker } from "@opencode-ai/core/browser/host-broker"
import {
  DEFAULT_TIMEOUT_MS,
  isDispatchedUnconfirmed,
  OperationInput,
  OperationOutput,
  type OperationName,
} from "@/browser/shared"
import * as Utf8 from "@/util/utf8"
import * as BrowserBatch from "@/browser/batch"
import { ExchangeError } from "./error"

const OPERATION_SCHEMAS = [
  Schema.Struct({ operation: Schema.Literal("observe"), args: OperationInput.observe }),
  Schema.Struct({ operation: Schema.Literal("batch"), args: BrowserBatch.Parameters }),
  Schema.Struct({ operation: Schema.Literal("status"), args: OperationInput.status }),
  Schema.Struct({ operation: Schema.Literal("open"), args: OperationInput.open }),
  Schema.Struct({ operation: Schema.Literal("claim"), args: OperationInput.claim }),
  Schema.Struct({ operation: Schema.Literal("release"), args: OperationInput.release }),
  Schema.Struct({ operation: Schema.Literal("navigate"), args: OperationInput.navigate }),
  Schema.Struct({ operation: Schema.Literal("resize"), args: OperationInput.resize }),
  Schema.Struct({ operation: Schema.Literal("set_appearance"), args: OperationInput.set_appearance }),
  Schema.Struct({ operation: Schema.Literal("snapshot"), args: OperationInput.snapshot }),
  Schema.Struct({ operation: Schema.Literal("screenshot"), args: OperationInput.screenshot }),
  Schema.Struct({ operation: Schema.Literal("visual_capture"), args: OperationInput.visual_capture }),
  Schema.Struct({ operation: Schema.Literal("visual_diff"), args: OperationInput.visual_diff }),
  Schema.Struct({ operation: Schema.Literal("visual_record"), args: OperationInput.visual_record }),
  Schema.Struct({ operation: Schema.Literal("visual_history"), args: OperationInput.visual_history }),
  Schema.Struct({ operation: Schema.Literal("visual_artifact"), args: OperationInput.visual_artifact }),
  Schema.Struct({ operation: Schema.Literal("click"), args: OperationInput.click }),
  Schema.Struct({ operation: Schema.Literal("type"), args: OperationInput.type }),
  Schema.Struct({ operation: Schema.Literal("press"), args: OperationInput.press }),
  Schema.Struct({ operation: Schema.Literal("scroll"), args: OperationInput.scroll }),
  Schema.Struct({ operation: Schema.Literal("evaluate"), args: OperationInput.evaluate }),
  Schema.Struct({ operation: Schema.Literal("webmcp_list"), args: OperationInput.webmcp_list }),
  Schema.Struct({ operation: Schema.Literal("webmcp_call"), args: OperationInput.webmcp_call }),
  Schema.Struct({ operation: Schema.Literal("wait_for"), args: OperationInput.wait_for }),
  Schema.Struct({ operation: Schema.Literal("recording_start"), args: OperationInput.recording_start }),
  Schema.Struct({ operation: Schema.Literal("recording_stop"), args: OperationInput.recording_stop }),
  Schema.Struct({ operation: Schema.Literal("close"), args: OperationInput.close }),
  Schema.Struct({ operation: Schema.Literal("query"), args: OperationInput.query }),
  Schema.Struct({ operation: Schema.Literal("highlight"), args: OperationInput.highlight }),
  Schema.Struct({ operation: Schema.Literal("annotate"), args: OperationInput.annotate }),
  Schema.Struct({ operation: Schema.Literal("profiler_start"), args: OperationInput.profiler_start }),
  Schema.Struct({ operation: Schema.Literal("profiler_stop"), args: OperationInput.profiler_stop }),
  Schema.Struct({ operation: Schema.Literal("react_inspect"), args: OperationInput.react_inspect }),
  Schema.Struct({ operation: Schema.Literal("open_devtools"), args: OperationInput.open_devtools }),
  Schema.Struct({ operation: Schema.Literal("extensions_list"), args: OperationInput.extensions_list }),
] as const

export const Parameters = Schema.Union(OPERATION_SCHEMAS)
export type Input = Schema.Schema.Type<typeof Parameters>

export const VISUAL_ROOT_OPERATIONS = new Set<OperationName>([
  "visual_capture",
  "visual_diff",
  "visual_record",
  "visual_history",
  "visual_artifact",
])

export const READ_ONLY_OPERATIONS = new Set<OperationName>([
  "status",
  "snapshot",
  "screenshot",
  "webmcp_list",
  "query",
  "visual_history",
  "visual_artifact",
  "react_inspect",
  "extensions_list",
])

export const requiresRoot = (operation: OperationName | "batch") =>
  operation !== "batch" && VISUAL_ROOT_OPERATIONS.has(operation)
// OFXP treats a batch conservatively as non-idempotent, even when the current
// steps happen to be reads; a future version must not silently skip its
// invocation ledger when a mutation is added to the request.
export const isMutating = (operation: OperationName | "batch") =>
  operation === "batch" || !READ_ONLY_OPERATIONS.has(operation)

export interface ProjectScope {
  readonly rootPath: string
  readonly toVirtualPath: (absolutePath: string) => string
}

export interface Context {
  readonly principalId: string
  readonly broker: BrowserHostBroker.Interface
  /** Only internally supplied by the bounded batch runner, never by untrusted webpage content. */
  readonly tabId?: string
  readonly project?: ProjectScope
  readonly signal?: AbortSignal
  readonly revalidate: () => Effect.Effect<void, ExchangeError.Error>
}

/** Inline visual evidence for a read-only browser result (e.g. screenshot).
 * Kept as a separate structured channel so peers can project it to a native
 * image block instead of flattening base64 into JSON text. mime/data are
 * bounded by the caller before emission. */
export interface ResultImage {
  readonly mimeType: "image/png" | "image/jpeg"
  readonly data: string
}

export interface Result {
  readonly title: string
  readonly output: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly mutation: { readonly attempted: boolean; readonly committed: boolean }
  readonly media?: readonly ResultImage[]
}

function mapBrowserError(error: BrowserHostBroker.BrowserErrorClass, operation: OperationName): ExchangeError.Error {
  // The broker lost the outcome of an envelope it had already handed to the
  // host. A mutating operation MAY have executed, so it must not be replayed
  // blindly: that is the repository's AmbiguousCommit contract, and recovery is
  // by state inspection. Read-only operations carry no external effect, so the
  // same uncertainty stays an ordinary repeatable dependency failure.
  if (isDispatchedUnconfirmed(error) && isMutating(operation)) {
    return new ExchangeError.AmbiguousCommit({
      detail:
        `browser.${operation} was dispatched to the Desktop host but its result could not be confirmed; ` +
        `the operation may already have changed browser state. Inspect browser state (status/snapshot) before replaying it.`,
      targetRef: `browser:${operation}`,
    })
  }
  switch (error._tag) {
    case "BrowserPermissionDenied":
      return new ExchangeError.AuthorityDenied({ detail: error.message })
    case "BrowserTabNotFound":
    case "BrowserTargetNotFound":
      return new ExchangeError.NotFound({ detail: error.message })
    case "BrowserControlInterrupted":
      return new ExchangeError.Cancelled({ detail: error.message })
    case "BrowserInvalidSelector":
    case "BrowserStaleRefError":
    case "BrowserNotAReactAppError":
      return new ExchangeError.InvalidArgument({ detail: error.message })
    case "BrowserHostUnavailable":
    case "BrowserProtocolMismatch":
    case "BrowserGuestCrashed":
    case "BrowserResultTooLarge":
    case "BrowserDebuggerConflict":
    case "BrowserUnsupportedOperation":
    case "BrowserNotAttached":
    case "BrowserOperationFailed":
    case "BrowserTimeout":
      return new ExchangeError.DependencyUnavailable({ detail: error.message })
  }
}

function contained(root: string, target: string) {
  const relative = path.relative(root, target)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function projectProjectPath(scope: ProjectScope, value: string, base?: string) {
  if (!value || value.includes("\0")) throw new ExchangeError.PathEscape({ detail: "Browser artifact path is invalid" })
  const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(base ?? scope.rootPath, value)
  if (!contained(scope.rootPath, absolute)) {
    throw new ExchangeError.PathEscape({ detail: "Browser artifact path escapes the approved root" })
  }
  return scope.toVirtualPath(absolute)
}

function projectVisualResult(operation: OperationName, value: unknown, scope: ProjectScope | undefined): unknown {
  if (!VISUAL_ROOT_OPERATIONS.has(operation)) return value
  if (!scope)
    throw new ExchangeError.InvalidArgument({ detail: `browser.${operation} requires an approved project root` })
  if (!value || typeof value !== "object") return value

  if (operation === "visual_history") {
    const result = value as {
      history?: { baselines?: Array<Record<string, unknown>>; runs?: Array<Record<string, unknown>> }
    }
    const history = result.history
    if (!history) return value
    return {
      ...result,
      history: {
        ...history,
        baselines: (history.baselines ?? []).map((row) => ({
          ...row,
          ...(typeof row.imagePath === "string" ? { imagePath: projectProjectPath(scope, row.imagePath) } : {}),
          ...(typeof row.metadataPath === "string"
            ? { metadataPath: projectProjectPath(scope, row.metadataPath) }
            : {}),
        })),
        runs: (history.runs ?? []).map((row) => ({
          ...row,
          ...(typeof row.resultPath === "string" ? { resultPath: projectProjectPath(scope, row.resultPath) } : {}),
        })),
      },
    }
  }

  if (operation === "visual_artifact") {
    const result = value as { artifact?: null | Record<string, unknown> }
    if (!result.artifact || typeof result.artifact.path !== "string") return value
    return { ...result, artifact: { ...result.artifact, path: projectProjectPath(scope, result.artifact.path) } }
  }

  const result = value as { visual?: Record<string, unknown> }
  const visual = result.visual
  if (!visual || typeof visual.runId !== "string" || !visual.artifacts || typeof visual.artifacts !== "object")
    return value
  const runBase = path.join(scope.rootPath, ".snapeye", "runs", visual.runId)
  const artifacts = Object.fromEntries(
    Object.entries(visual.artifacts as Record<string, unknown>).map(([key, item]) => {
      if (typeof item !== "string") return [key, item]
      const base = item.replaceAll("\\", "/").startsWith(".snapeye/") ? scope.rootPath : runBase
      return [key, projectProjectPath(scope, item, base)]
    }),
  )
  return { ...result, visual: { ...visual, artifacts } }
}

/**
 * Project a shared host inventory into an external principal's authority.
 *
 * The OXP caller automatically receives a READ-ONLY list of user-owned tabs
 * for claim discovery. That list
 * reveals a bounded title and origin, never paths, query tokens, fragments,
 * raw Chrome active URLs, or another agent's tab. Listing does NOT claim a
 * tab, override a human-release fence, or grant any page read/interact access.
 *
 * OFXP and callers omitting advertiseUserTabs remain strictly caller-owned.
 */
export function scopeExternalStatus(
  value: unknown,
  principalId: string,
  options: { readonly includeUserTabs?: boolean; readonly advertiseUserTabs?: boolean } = {},
): unknown {
  if (!value || typeof value !== "object") return value
  const result = value as {
    tabs?: unknown[]
    chrome?: { attached?: boolean; activeTabId?: string | null; url?: string | null; tabs?: unknown[] }
    status?: {
      guest?: { windowId: string; state: string; activeTab?: { tabId: string } }
      recording?: { active: boolean; recordingId?: string }
    }
  }
  if (!Array.isArray(result.tabs)) return value
  const ownTabs = result.tabs.filter((tab) => {
    if (!tab || typeof tab !== "object") return false
    const owner = (tab as { owner?: unknown }).owner
    return (
      !!owner &&
      typeof owner === "object" &&
      (owner as { kind?: unknown }).kind === "external" &&
      (owner as { principalId?: unknown }).principalId === principalId
    )
  })
  const userTabs = result.tabs.filter((tab) =>
    !!tab && typeof tab === "object" &&
    !!(tab as { owner?: unknown }).owner &&
    typeof (tab as { owner: unknown }).owner === "object" &&
    (tab as { owner: { kind?: unknown } }).owner.kind === "user",
  )
  const MAX_DISCOVERY_TABS = 40
  const allowDiscovery = options.advertiseUserTabs === true && options.includeUserTabs !== false
  const listed = allowDiscovery ? userTabs.slice(0, MAX_DISCOVERY_TABS).map((value) => {
    const tab = value as { tabId: string; title: string; url: string; active: boolean; muted: boolean }
    let origin = ""
    try {
      const url = new URL(tab.url)
      // An external conversation needs a site identity, never page location
      // details, local file paths or private authentication URL components.
      origin = url.protocol === "http:" || url.protocol === "https:"
        ? url.origin
        : url.protocol === "chrome:" || url.protocol === "edge:"
          ? `${url.protocol}//${url.hostname}`
          : url.protocol
    } catch {
      // Keep the title+tabId usable for nonstandard and internal pages.
    }
    return {
      tabId: tab.tabId,
      title: tab.title.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160),
      url: origin,
      active: tab.active,
      muted: tab.muted,
      owner: { kind: "user" as const },
    }
  }) : []
  const tabs = [...ownTabs, ...listed]
  const guest = result.status?.guest
  const ownsActive =
    !!guest?.activeTab &&
    ownTabs.some(
      (tab) => !!tab && typeof tab === "object" && (tab as { tabId?: unknown }).tabId === guest.activeTab?.tabId,
    )
  return {
    ...result,
    tabs,
    // OFXP peers must not learn even a count of human tabs. Only the OXP
    // surface opts into the user tab catalog and the actionable claim hint.
    ...(options.advertiseUserTabs ? { discovery: {
      userTabCount: userTabs.length,
      userTabsListed: listed.length,
      remaining: Math.max(0, userTabs.length - listed.length),
      ...(allowDiscovery
        ? { next: "To interact with one of these user tabs, explicitly call browser.claim with its tabId. A previously released tab may require human reassignment in Desktop; listing alone never grants control." }
        : { next: "User-owned tabs are suppressed by includeUserTabs=false. Omit that option in browser.status to restore default bounded discovery; then explicitly claim the desired tabId." }),
    } } : {}),
    // Never forward Chrome's separate host-global active URL/tab mirror.
    ...(result.chrome
      ? { chrome: { attached: result.chrome.attached === true, activeTabId: null, url: null, tabs: [] } }
      : {}),
    ...(result.status
      ? {
          status: {
            ...result.status,
            ...(guest ? { guest: ownsActive ? guest : { windowId: guest.windowId, state: "detached" } } : {}),
            ...(result.status.recording ? { recording: { active: false } } : {}),
          },
        }
      : {}),
  }
}

function boundedJson(value: unknown) {
  const raw = JSON.stringify(value)
  const limited = Utf8.truncate(raw, 120 * 1024)
  return limited.truncated
    ? `${limited.text}\n<note>OFXP browser result truncated; narrow the browser request</note>`
    : limited.text
}

/** Pull screenshot pixels into a structured image channel. The broker output is
 * schema-decoded, so `mime` is already one of png/jpeg and `data` is a string. */
function screenshotMedia(operation: OperationName, value: unknown): ResultImage | undefined {
  if (operation !== "screenshot" || !value || typeof value !== "object") return
  const screenshot = (value as { screenshot?: Record<string, unknown> }).screenshot
  if (!screenshot || typeof screenshot.data !== "string" || screenshot.data.length === 0) return
  const mime = screenshot.mime
  if (mime !== "image/png" && mime !== "image/jpeg") return
  return { mimeType: mime, data: screenshot.data }
}

/** The text result keeps dimensions/URL/viewport but drops the base64 pixels. */
function screenshotDetails(operation: OperationName, value: unknown): unknown {
  if (operation !== "screenshot" || !value || typeof value !== "object") return value
  const outer = value as Record<string, unknown>
  const screenshot = outer.screenshot
  if (!screenshot || typeof screenshot !== "object") return value
  const { data: _data, ...details } = screenshot as Record<string, unknown>
  return { ...outer, screenshot: details }
}

export const execute = Effect.fn("ExchangeBrowser.execute")(function* (input: Input, context: Context) {
  if (input.operation === "batch") {
    const budget = yield* Effect.try({
      try: () => BrowserBatch.validate(input.args),
      catch: (cause) => new ExchangeError.InvalidArgument({
        detail: cause instanceof Error ? cause.message : "Invalid browser.batch arguments",
      }),
    })
    const receipts: BrowserBatch.Receipt[] = []
    const started = Date.now()
    for (const [index, step] of input.args.steps.entries()) {
      yield* context.revalidate()
      const remaining = BrowserBatch.MAX_DURATION_MS - (Date.now() - started)
      if (context.signal?.aborted || remaining < 1) {
        receipts.push(BrowserBatch.receipt(index + 1, step.operation, "cancelled", 0, "",
          "Batch cancelled or overall deadline exceeded"))
        break
      }
      const validation = yield* Effect.result(Schema.decodeUnknownEffect(
        OperationInput[step.operation] as Schema.Decoder<unknown, never>,
      )(step.args, { onExcessProperty: "error" }))
      if (Result.isFailure(validation)) {
        receipts.push(BrowserBatch.receipt(index + 1, step.operation, "failed", 0, "",
          "Step failed canonical browser schema validation"))
        break
      }
      const args = validation.success as Record<string, unknown>
      if (typeof args.tabId === "string" && args.tabId !== input.args.tabId) {
        receipts.push(BrowserBatch.receipt(index + 1, step.operation, "failed", 0, "",
          "Step requested a different tab than the authorized batch"))
        break
      }
      const timeout = BrowserBatch.stepTimeout(remaining, args.timeoutMs)
      const began = Date.now()
      const child = yield* Effect.result(executeSingle({
        operation: step.operation, args: { ...args, timeoutMs: timeout },
      } as Exclude<Input, { operation: "batch" }>, { ...context, tabId: input.args.tabId }))
      if (Result.isFailure(child)) {
        const error = child.failure
        if (error._tag === "Exchange.AmbiguousCommit") return yield* Effect.fail(error)
        receipts.push(BrowserBatch.receipt(index + 1, step.operation,
          context.signal?.aborted ? "cancelled" : "failed",
          Date.now() - began, "", error.message ?? "Browser leaf failed"))
        break
      }
      const ok = BrowserBatch.assertOutput(child.success.output, step)
      receipts.push(BrowserBatch.receipt(index + 1, step.operation, ok ? "passed" : "failed",
        Date.now() - began, child.success.output,
        ok ? undefined : "Postcondition not observed; a browser effect may already have occurred"))
      if (!ok) break
    }
    const complete = receipts.length === input.args.steps.length && receipts.every((r) => r.status === "passed")
    return {
      title: complete ? "Browser batch completed" : "Browser batch stopped",
      output: BrowserBatch.summarize(receipts, budget),
      metadata: { operation: "batch", complete, tabId: input.args.tabId, receipts },
      mutation: {
        attempted: input.args.steps.some((step) => isMutating(step.operation)),
        committed: receipts.some((r) => r.status === "passed" && isMutating(r.operation)),
      },
    } satisfies Result
  }
  return yield* executeSingle(input, context)
})

/** One leaf preserves the existing broker dispatch, decoding and egress contract. */
const executeSingle = Effect.fn("ExchangeBrowser.executeSingle")(function* (
  input: Exclude<Input, { operation: "batch" }>,
  context: Context,
) {
  const operation = input.operation as OperationName
  if (context.signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "Browser operation was cancelled" })
  if (requiresRoot(operation) && !context.project) {
    return yield* new ExchangeError.InvalidArgument({
      detail: `browser.${operation} requires an approved project root`,
    })
  }

  const timeoutMs =
    "timeoutMs" in input.args && typeof input.args.timeoutMs === "number"
      ? input.args.timeoutMs
      : DEFAULT_TIMEOUT_MS[operation]
  const response = yield* context.broker.dispatch(
    {
      principal: { kind: "external", principalId: context.principalId },
      ...(context.tabId ? { tabId: context.tabId } : {}),
      ...(context.project ? { directory: context.project.rootPath } : {}),
      operation: { name: operation, input: input.args },
      timeoutMs,
    },
    { signal: context.signal },
  )
  if (!response.ok) return yield* mapBrowserError(BrowserHostBroker.BrowserError.fromPayload(response.error), operation)

  const decoded = yield* Schema.decodeUnknownEffect(OperationOutput[operation] as Schema.Decoder<unknown, never>)(
    response.result,
  ).pipe(
    Effect.mapError(() =>
      // The host answered `ok`, so the operation DID run; only the payload was
      // unreadable. That is response loss for a mutating caller: the effect
      // happened and must not be replayed blindly.
      isMutating(operation)
        ? new ExchangeError.AmbiguousCommit({
            detail:
              `Desktop browser committed browser.${operation} but returned an unreadable result; ` +
              `inspect browser state before replaying it.`,
            targetRef: `browser:${operation}`,
          })
        : new ExchangeError.DependencyUnavailable({
            detail: `Desktop browser returned an invalid ${operation} result`,
          }),
    ),
  )
  const visual = yield* Effect.try({
    try: () => projectVisualResult(operation, decoded, context.project),
    catch: (cause) =>
      cause instanceof ExchangeError.PathEscape || cause instanceof ExchangeError.InvalidArgument
        ? cause
        : new ExchangeError.PathEscape({ detail: "Browser result path projection failed" }),
  })
  const projected = operation === "status" ? scopeExternalStatus(visual, context.principalId) : visual
  if (!isMutating(operation)) yield* context.revalidate()

  // A screenshot's pixels must travel as structured image media, never as
  // base64 text inside boundedJson (which would truncate realistic captures).
  // Project the base64 out of the text result for every external consumer.
  const media = screenshotMedia(operation, projected)
  const textResult = media ? screenshotDetails(operation, projected) : projected

  return {
    title: `Browser ${operation}`,
    output: boundedJson(textResult),
    metadata: {
      operation,
      requestId: response.requestId,
      elapsedMs: response.elapsedMs,
      ...(response.snapshotAfter ? { snapshotAfter: response.snapshotAfter } : {}),
    },
    mutation: { attempted: isMutating(operation), committed: response.ok && isMutating(operation) },
    ...(media ? { media: [media] } : {}),
  } satisfies Result
})
