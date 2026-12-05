import { Context, Effect, Result, Layer, Schema } from "effect"
import { BrowserHostBroker, BrowserOperationFailedError } from "@opencode-ai/core/browser/host-broker"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import {
  DEFAULT_TIMEOUT_MS,
  isDispatchedUnconfirmed,
  OperationInput,
  OperationOutput,
  toBrowserError,
  type OperationName,
} from "@/browser/shared"
import { ExchangeBrowser } from "@/exchange/browser"
import { OxpAuthority } from "./authority"
import { OxpError } from "./error"
import { OxpResult } from "./result"
import { OxpSchema } from "./schema"
import * as BrowserBatch from "@/browser/batch"

const OPERATION_SCHEMAS = [
  Schema.Struct({
    operation: Schema.Literal("observe"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.observe.annotate({
      description:
        "Observe only a conversation-owned tab through start/status/stop/cancel/export. Retains sanitized console error metadata and network method/origin/status, never bodies, secrets or raw messages. HAR export is available after stopping a capture.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("batch"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: BrowserBatch.Parameters.annotate({
      description:
        "Execute 1–8 sequential, independently-authorized browser steps against one explicitly-owned tab; stops at the first denial, uncertain outcome, failed assertion or cancellation. No unrestricted JavaScript or parallel CDP.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("status"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: Schema.Struct({
      ...OperationInput.status.fields,
      includeUserTabs: Schema.optional(Schema.Boolean).annotate({
        description: "Existing user-owned tabs are listed automatically. Pass false only when explicitly restricting inventory to tabs already owned by this conversation.",
      }),
    }).annotate({
      description:
        "Start here when the user refers to an existing/open Chrome or Desktop tab. A live Desktop host is required. With ordinary args={} status AUTOMATICALLY lists this conversation's owned tabs and up to 40 human/user-owned tabs by tabId, bounded title, origin-only URL and active state. Select the correct tab and call browser.claim with its tabId BEFORE any interaction. A released tab may require explicit human reassignment. Discovery never grants control; other agents' tabs, private URL paths/query strings and global recordings remain hidden. Only includeUserTabs=false suppresses the user-tab catalog.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("open"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.open.annotate({
      description:
        "Open a URL in the real installed Chrome extension with args.lane='chrome' (strict: fails when disconnected), or choose lane='webview' for embedded Electron. lane='auto' is default. To avoid reusing an unrelated tab set newTab=true. Existing user tabs require explicit claim=true and a tabId; foreign agents' tabs are never claimable. New Chrome tabs open in the background and join the principal's existing workflow group. Pass a concise, agent-chosen args.groupName (e.g. Docs or Research), not a session ID or OpenFork prefix. args.activate=true may foreground Chrome only when the human has opted in through extension browser preferences. The result reports opened.lane.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("claim"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.claim.annotate({
      description:
        "Explicitly claim an existing user-owned tab by tabId or idempotently claim your own. For 'use the tab I have open', first call browser.status with ordinary args={} to find its ID by title/site, then claim that ID, then interact on that tabId only after a confirmed claim. A deliberately human-released tab requires an independent Desktop user assignment; other principals' tabs are always denied.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("release"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.release.annotate({
      description:
        "Voluntarily return a tab you own to the human user. Requires explicit tabId. Does not grant any automatic reclaim or resume ability; subsequent user-driven assignment must be independently observed.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("navigate"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.navigate.annotate({
      description:
        "Navigate the conversation-owned tab to an absolute URL. Defaults to the most-recently-owned tab; then use snapshot for fresh versioned element references.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("resize"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.resize.annotate({
      description:
        "Set browser viewport width/height; deviceScaleFactor is optional. Affects the authorized tab's visual/layout state.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("set_appearance"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.set_appearance.annotate({
      description:
        "Set the Desktop browser appearance system/light/dark. This changes shared host appearance; it is not a per-tab setting.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("snapshot"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.snapshot.annotate({
      description:
        "Inspect the owned tab's accessibility tree, interactive elements and text. Use a ref with its snapshotVersion; maxDepth bounds accessibility tree, includeHidden includes non-visible nodes, format=text omits tree.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("screenshot"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.screenshot.annotate({
      description:
        "Capture the owned browser tab as an MCP image, not base64 text. Prefer jpeg with moderate quality for smaller screenshots; use fullPage only when needed.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("visual_capture"),
    rootID: OxpSchema.RootID,
    args: OperationInput.visual_capture.annotate({
      description:
        "Create a SnapEye screenshot baseline/run. Requires approved rootID to scope durable artifacts; choose a stable baseline name.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("visual_diff"),
    rootID: OxpSchema.RootID,
    args: OperationInput.visual_diff.annotate({
      description:
        "Compare a SnapEye capture against the saved baseline. Requires approved rootID; returns diff metadata and approved artifact paths.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("visual_record"),
    rootID: OxpSchema.RootID,
    args: OperationInput.visual_record.annotate({
      description:
        "Record bounded SnapEye visual motion with a stable run name. Requires approved rootID and explicit duration/fps bounds.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("visual_history"),
    rootID: OxpSchema.RootID,
    args: OperationInput.visual_history.annotate({
      description:
        "Read SnapEye baseline and run history within the explicit approved rootID; no unapproved project paths.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("visual_artifact"),
    rootID: OxpSchema.RootID,
    args: OperationInput.visual_artifact.annotate({
      description:
        "Read metadata for an existing SnapEye artifact in an approved rootID; do not use for arbitrary filesystem reads.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("click"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.click.annotate({
      description:
        "Click an element within your owned tab. Prefer fresh snapshot {ref,snapshotVersion}; a stale ref is not silently rebound.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("type"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.type.annotate({
      description:
        "Type into the focused or specified editable target of your owned tab. clear replaces existing text; submit may trigger a form action.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("press"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.press.annotate({
      description:
        "Send a keyboard key to your owned tab. Keyboard actions can change page state and must be verified.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("scroll"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.scroll.annotate({
      description:
        "Scroll within your owned tab or a specified target. Use follow-up snapshot to verify visible content.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("evaluate"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.evaluate.annotate({
      description:
        "Execute page JavaScript in the owned tab's page context (may mutate content or trigger requests). Keep outputs small and avoid leaking secrets.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("webmcp_list"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.webmcp_list.annotate({
      description: "Read experimental document.modelContext WebMCP tools on the exact owned Chrome/webview tab. Returns the current main-frame documentId plus signed tool descriptors; no tool is invoked.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("webmcp_call"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.webmcp_call.annotate({
      description: "Execute one page WebMCP tool with the current documentId and signature obtained from webmcp_list. Side effects may occur. No automatic retry of ambiguous results; OXP browser authorization plus ownership of the exact tab are required.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("wait_for"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.wait_for.annotate({
      description:
        "Wait for a selector, text, URL, or expression condition on your owned tab within a bounded timeout.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("recording_start"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.recording_start.annotate({
      description:
        "Start bounded screencast recording for the controlled tab. A recording is an active browser operation and consumes resources.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("recording_stop"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.recording_stop.annotate({
      description:
        "Stop the active browser recording and return its bounded artifact/result; verify the recording ID when supplied.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("close"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.close.annotate({
      description:
        "Close a tab owned by this OXP conversation only. Check status if the prior close outcome was ambiguous.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("query"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.query.annotate({
      description: "Find bounded DOM elements in the owned tab by the requested locator, returning resolved matches.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("highlight"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.highlight.annotate({
      description:
        "Temporarily highlight a target in the owned tab for visual verification. Prefer a current snapshot ref.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("annotate"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.annotate.annotate({
      description:
        "Render or clear temporary annotations on an owned tab. Can visibly modify the overlay but does not change source files.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("profiler_start"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.profiler_start.annotate({
      description:
        "Start React profiling in the owned tab. Only useful for pages with compatible React DevTools instrumentation.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("profiler_stop"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.profiler_stop.annotate({
      description:
        "Stop React profiling and read bounded render-count evidence; results are approximations, not wall-clock traces.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("react_inspect"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.react_inspect.annotate({
      description: "Inspect React component details at an owned-tab target. If no React app, returns a typed error.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("open_devtools"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.open_devtools.annotate({
      description:
        "Open detached Chromium DevTools on the owned tab. This temporarily detaches the agent's CDP debugger; actions may be unavailable until DevTools closes.",
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal("extensions_list"),
    rootID: Schema.optionalKey(OxpSchema.RootID),
    args: OperationInput.extensions_list.annotate({
      description:
        "List installed extensions exposed through the Desktop browser bridge; read-only, not an extension activation grant.",
    }),
  }),
] as const

export const Parameters = Schema.Union(OPERATION_SCHEMAS)
export type Input = Schema.Schema.Type<typeof Parameters>

export interface Interface {
  readonly execute: (
    input: Input,
    parentConversationRef?: string,
    signal?: AbortSignal,
  ) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/OxpBrowser") {}
export const use = serviceUse(Service)

function mapBrowserError(error: BrowserHostBroker.BrowserErrorClass, operation: OperationName): OxpError.Error {
  const projected = toBrowserError({
    tag: error._tag,
    message: error.message,
    retryable: error.retryable,
    details: error.details,
    certainty: error.certainty,
  })
  const metadata = { browserError: projected._tag, retryable: projected.retryable }
  // The broker lost the outcome of an envelope it had already handed to the
  // host. A mutating operation MAY have executed, so it maps to the existing
  // OXP ambiguous-external-result contract — which `OxpResult.projectError`
  // already projects as `retryable: false`. Read-only operations carry no
  // external effect and stay ordinary repeatable failures.
  if (isDispatchedUnconfirmed(projected) && ExchangeBrowser.isMutating(operation)) {
    return new OxpError.AmbiguousExternalResult({
      detail:
        `browser.${operation} was dispatched to the Desktop host but its result could not be confirmed; ` +
        `the operation may already have changed browser state. Inspect browser state (status/snapshot) before replaying it.`,
      metadata: { ...metadata, operation, dispatchCertainty: projected.certainty ?? "dispatched_unconfirmed" },
    })
  }
  switch (projected._tag) {
    case "BrowserPermissionDenied":
      return new OxpError.AuthDenied({ detail: OxpError.boundDetail(projected.message), metadata })
    case "BrowserTabNotFound":
      return new OxpError.NotFound({ detail: OxpError.boundDetail(projected.message), metadata })
    case "BrowserTimeout":
      return new OxpError.Timeout({ detail: OxpError.boundDetail(projected.message), metadata })
    case "BrowserControlInterrupted":
      return new OxpError.Cancelled({ detail: OxpError.boundDetail(projected.message), metadata })
    case "BrowserInvalidSelector":
    case "BrowserStaleRefError":
    case "BrowserNotAReactAppError":
      return new OxpError.InvalidArgument({ detail: OxpError.boundDetail(projected.message), metadata })
    case "BrowserHostUnavailable":
    case "BrowserProtocolMismatch":
    case "BrowserGuestCrashed":
    case "BrowserResultTooLarge":
    case "BrowserDebuggerConflict":
    case "BrowserUnsupportedOperation":
    case "BrowserNotAttached":
    case "BrowserOperationFailed":
    case "BrowserTargetNotFound":
      return new OxpError.DependencyUnavailable({ detail: OxpError.boundDetail(projected.message), metadata })
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const authority = yield* OxpAuthority.Service
    const broker = yield* BrowserHostBroker.Service

    const execute = Effect.fn("OxpBrowser.execute")(function* (
      input: Input,
      parentConversationRef?: string,
      signal?: AbortSignal,
      forcedTabId?: string,
    ) {
      if (input.operation === "batch") {
        const budget = yield* Effect.try({
          try: () => BrowserBatch.validate(input.args),
          catch: (cause) => new OxpError.InvalidArgument({
            detail: cause instanceof Error ? cause.message : "Invalid browser.batch arguments",
          }),
        })
        const receipts: BrowserBatch.Receipt[] = []
        const started = Date.now()
        for (const [index, step] of input.args.steps.entries()) {
          const remaining = BrowserBatch.MAX_DURATION_MS - (Date.now() - started)
          if (signal?.aborted || remaining < 1) {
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
          const stepArgs = validation.success as Record<string, unknown>
          if (typeof stepArgs.tabId === "string" && stepArgs.tabId !== input.args.tabId) {
            receipts.push(BrowserBatch.receipt(index + 1, step.operation, "failed", 0, "",
              "Step attempted to change explicit batch tab ownership scope"))
            break
          }
          const timeout = BrowserBatch.stepTimeout(remaining, stepArgs.timeoutMs)
          const began = Date.now()
          const child = yield* Effect.result(executeLeaf({
            operation: step.operation,
            ...(input.rootID ? { rootID: input.rootID } : {}),
            args: { ...stepArgs, timeoutMs: timeout },
          } as Exclude<Input, { operation: "batch" }>, parentConversationRef, signal, input.args.tabId))
          if (Result.isFailure(child)) {
            const error = child.failure
            if (error._tag === "OXP_AMBIGUOUS_EXTERNAL_RESULT") {
              // Preserve OXP's first-class ambiguous-commit contract.
              // No wrapper may translate this into a successful batch receipt.
              return yield* Effect.fail(error)
            }
            receipts.push(BrowserBatch.receipt(index + 1, step.operation, signal?.aborted ? "cancelled" : "failed",
              Date.now() - began, "", error.message ?? "Browser leaf failed"))
            break
          }
          const output = typeof child.success.output === "string" ? child.success.output : ""
          const ok = BrowserBatch.assertOutput(output, step)
          receipts.push(BrowserBatch.receipt(index + 1, step.operation, ok ? "passed" : "failed",
            Date.now() - began, output,
            ok ? undefined : "Postcondition not observed; browser effect may already have occurred"))
          if (!ok) break
        }
        const complete = receipts.length === input.args.steps.length && receipts.every((r) => r.status === "passed")
        return {
          title: complete ? "Browser batch completed" : "Browser batch stopped",
          output: BrowserBatch.summarize(receipts, budget),
          structured: { complete, receipts, requestedSteps: input.args.steps.length },
          metadata: { operation: "batch", complete, tabId: input.args.tabId },
          mutation: {
            attempted: input.args.steps.some((step) => ExchangeBrowser.isMutating(step.operation)),
            committed: receipts.some((receipt) => receipt.status === "passed" && ExchangeBrowser.isMutating(receipt.operation)),
          },
        } satisfies OxpResult.CapabilityResult
      }
      return yield* executeLeaf(input, parentConversationRef, signal, forcedTabId)
    })

    /** Preserve the pre-existing per-leaf authority/egress contract without recursive service types. */
    const executeLeaf = Effect.fn("OxpBrowser.executeLeaf")(function* (
      input: Exclude<Input, { operation: "batch" }>,
      parentConversationRef?: string,
      signal?: AbortSignal,
      forcedTabId?: string,
    ) {
      const operation = input.operation as OperationName
      const visualRoot = ExchangeBrowser.requiresRoot(operation)
      if (visualRoot && !input.rootID) {
        return yield* new OxpError.RootRequired({ detail: `browser.${operation} requires an explicit approved root` })
      }
      const admission = yield* authority.authorize({
        plane: "augmentation",
        operation: `browser.${operation}`,
        phase: "control",
        ...(input.rootID ? { rootID: input.rootID } : {}),
      })
      if (!parentConversationRef) {
        return yield* new OxpError.AuthDenied({
          detail: "OXP browser control requires a stable ChatGPT parent-conversation identity",
        })
      }
      const state = admission.root
      const principalId = `oxp:${admission.connectorID}:${parentConversationRef}`
      const timeoutMs =
        "timeoutMs" in input.args && typeof input.args.timeoutMs === "number"
          ? input.args.timeoutMs
          : DEFAULT_TIMEOUT_MS[operation]
      const response = yield* broker.dispatch(
        {
          principal: { kind: "external", principalId },
          ...(forcedTabId ? { tabId: forcedTabId } : {}),
          ...(state ? { directory: state.canonicalPath } : {}),
          operation: { name: operation, input: input.args },
          timeoutMs,
        },
        { signal },
      )
      if (!response.ok) {
        return yield* mapBrowserError(BrowserHostBroker.BrowserError.fromPayload(response.error), operation)
      }
      yield* authority.revalidate(admission, "egress")

      const result = yield* Schema.decodeUnknownEffect(OperationOutput[operation] as Schema.Decoder<unknown, never>)(
        response.result,
      ).pipe(
        Effect.mapError((cause) =>
          // The host answered `ok`, so the operation DID run; only the payload
          // was unreadable. For a mutating caller that is response loss, not a
          // safely repeatable dependency failure.
          ExchangeBrowser.isMutating(operation)
            ? new OxpError.AmbiguousExternalResult({
                detail:
                  `Desktop browser committed browser.${operation} but returned an unreadable result; ` +
                  `inspect browser state before replaying it.`,
                metadata: { operation, retryable: false },
              })
            : new OxpError.DependencyUnavailable({
                detail: `Desktop browser returned an invalid ${operation} result: ${String(cause)}`,
              }),
        ),
      )
      // MCP tool results support actual image blocks. Do not echo the entire
      // base64 screenshot into BOTH text and structured JSON: that consumes
      // excessive model context and prevents vision clients from seeing it.
      if (operation === "screenshot") {
        const screenshot = (
          result as {
            screenshot: {
              tabId: string
              url: string
              title: string
              mime: "image/png" | "image/jpeg"
              data: string
              width: number
              height: number
              viewport: unknown
              capturedAt: number
            }
          }
        ).screenshot
        const maxBase64Bytes = 4 * 1024 * 1024
        if (screenshot.data.length > maxBase64Bytes) {
          return yield* new OxpError.DependencyUnavailable({
            detail:
              "Browser screenshot exceeds the OXP image transport limit. Capture a smaller viewport or use format=jpeg with a lower quality.",
          })
        }
        const { data, ...details } = screenshot
        return {
          title: "Browser screenshot",
          output: `Captured ${screenshot.mime} screenshot of tab ${screenshot.tabId} (${screenshot.width}x${screenshot.height})`,
          structured: { screenshot: details },
          mediaContent: [{ type: "image", mimeType: screenshot.mime, data }],
          metadata: { operation, requestId: response.requestId, elapsedMs: response.elapsedMs },
          mutation: { attempted: false, committed: true },
        } satisfies OxpResult.CapabilityResult
      }
      if (operation === "snapshot") {
        const snapshot = (
          result as {
            snapshot: {
              tabId: string
              url: string
              snapshotVersion: number
              elements: Array<{
                ref: string
                role: string
                name: string
                state: { visible: boolean; enabled: boolean }
              }>
              text: string
              count: number
              truncated: boolean
            }
          }
        ).snapshot
        // A large AX tree is inspectable in structured output; do not repeat
        // it verbatim as text. Optimize the model-visible summary for grounding
        // ref+version actions and truthful omissions.
        const maxElements = 80
        const maxText = 2_000
        const excerpt = snapshot.elements.slice(0, maxElements)
        const lines = [
          `Browser snapshot v${snapshot.snapshotVersion} tab=${snapshot.tabId}`,
          `URL: ${snapshot.url}`,
          `Interactive elements: ${snapshot.count}, showing ${excerpt.length}`,
          ...excerpt.map(
            (element) =>
              `${element.ref} [${element.role}] ${JSON.stringify(element.name.slice(0, 120))} ${element.state.visible ? "visible" : "hidden"} ${element.state.enabled ? "enabled" : "disabled"}`,
          ),
          ...(snapshot.count > excerpt.length || snapshot.truncated
            ? ["Element list is truncated; use targeted browser.query or a fresh snapshot for specific targets."]
            : []),
          `Page text (${Math.min(snapshot.text.length, maxText)}/${snapshot.text.length} chars):`,
          snapshot.text.slice(0, maxText),
          ...(snapshot.text.length > maxText
            ? ["Page text excerpt truncated; typed structured snapshot retains the full bounded text."]
            : []),
          "Use each element ref ONLY with this snapshotVersion; re-snapshot after navigation or a stale-ref error.",
        ]
        return {
          title: "Browser accessibility snapshot",
          output: lines.join("\n"),
          structured: result,
          metadata: {
            operation,
            requestId: response.requestId,
            elapsedMs: response.elapsedMs,
            summaryElementsShown: excerpt.length,
            summaryTruncated: snapshot.count > excerpt.length || snapshot.text.length > maxText || snapshot.truncated,
          },
          mutation: { attempted: false, committed: true },
        } satisfies OxpResult.CapabilityResult
      }
      const projected = operation === "status"
        ? ExchangeBrowser.scopeExternalStatus(result, principalId, {
            includeUserTabs: !("includeUserTabs" in input.args && input.args.includeUserTabs === false),
            advertiseUserTabs: true,
          })
        : result
      return {
        title: `Browser ${operation}`,
        output: JSON.stringify(projected),
        structured: projected,
        metadata: {
          operation,
          requestId: response.requestId,
          elapsedMs: response.elapsedMs,
          ...(response.snapshotAfter ? { snapshotAfter: response.snapshotAfter } : {}),
        },
        mutation: {
          attempted: ExchangeBrowser.isMutating(operation),
          committed: response.ok,
        },
      } satisfies OxpResult.CapabilityResult
    })

    return Service.of({ execute })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [OxpAuthority.node, BrowserHostBroker.node],
})

export * as OxpBrowser from "./browser"
