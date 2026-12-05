import { Effect, Schema } from "effect"
import { Plugin } from "@/plugin"
import { BrokerClient } from "@/browser/broker-client"
import { Agent } from "@/agent/agent"
import { ToolJsonSchema } from "./json-schema"
import * as Truncate from "./truncate"
import * as Tool from "./tool"
import { BrowserStatusTool } from "./browser/status"
import { BrowserOpenTool } from "./browser/open"
import { BrowserClaimTool } from "./browser/claim"
import { BrowserReleaseTool } from "./browser/release"
import { BrowserNavigateTool } from "./browser/navigate"
import { BrowserResizeTool } from "./browser/resize"
import { BrowserSetAppearanceTool } from "./browser/set-appearance"
import { BrowserSnapshotTool } from "./browser/snapshot"
import { BrowserScreenshotTool } from "./browser/screenshot"
import { BrowserVisualCaptureTool } from "./browser/visual-capture"
import { BrowserVisualDiffTool } from "./browser/visual-diff"
import { BrowserVisualRecordTool } from "./browser/visual-record"
import { BrowserVisualHistoryTool } from "./browser/visual-history"
import { BrowserVisualArtifactTool } from "./browser/visual-artifact"
import { BrowserClickTool } from "./browser/click"
import { BrowserTypeTool } from "./browser/type"
import { BrowserPressTool } from "./browser/press"
import { BrowserScrollTool } from "./browser/scroll"
import { BrowserEvaluateTool } from "./browser/evaluate"
import { BrowserWebMcpListTool } from "./browser/webmcp-list"
import { BrowserWebMcpCallTool } from "./browser/webmcp-call"
import { BrowserWaitForTool } from "./browser/wait-for"
import { BrowserRecordingStartTool } from "./browser/recording-start"
import { BrowserRecordingStopTool } from "./browser/recording-stop"
import { BrowserCloseTool } from "./browser/close"
import { BrowserQueryTool } from "./browser/query"
import { BrowserHighlightTool } from "./browser/highlight"
import { BrowserAnnotateTool } from "./browser/annotate"
import { BrowserProfilerStartTool } from "./browser/profiler-start"
import { BrowserProfilerStopTool } from "./browser/profiler-stop"
import { BrowserReactInspectTool } from "./browser/react-inspect"
import { BrowserOpenDevtoolsTool } from "./browser/open-devtools"
import { BrowserExtensionsListTool } from "./browser/extensions-list"
import { BrowserObserveTool } from "./browser/observe"
import { BrowserBatchTool } from "./browser/batch"
import { normalizeBrokerArgs, withContractedBrokerArgsSchema } from "./broker-args"
import { BrokerContract } from "./broker-contract"

const OPERATIONS = [
  "observe",
  "batch",
  "status",
  "open",
  "claim",
  "release",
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
  "query",
  "highlight",
  "annotate",
  "profiler_start",
  "profiler_stop",
  "react_inspect",
  "open_devtools",
  "extensions_list",
] as const

type Operation = (typeof OPERATIONS)[number]

export const Parameters = Schema.Struct({
  action: Schema.Literals(["list", "describe", "call"]).annotate({
    description:
      "list browser operations, describe one operation's exact schema/contract, or call it. Every call requires the current contract returned by describe.",
  }),
  operation: Schema.optional(Schema.Literals(OPERATIONS)).annotate({
    description: "Browser operation for describe/call.",
  }),
  contract: BrokerContract.Parameter,
  args: Schema.optional(Schema.Unknown).annotate({
    description:
      "Arguments for action=call. Pass a JSON object matching the selected operation schema. A current descriptor contract is required before every call. Omit args only for operations with no required arguments; never pass describe output or placeholder text as args.",
  }),
})

const ProviderParameters = withContractedBrokerArgsSchema(ToolJsonSchema.fromSchema(Parameters))

type Metadata = {
  browserAction: "list" | "describe" | "call"
  operation?: Operation
  delegatedTool?: string
  [key: string]: unknown
}

const OPERATION_GROUPS: ReadonlyArray<readonly [string, readonly Operation[]]> = [
  ["diagnostics", ["observe"]],
  ["composable", ["batch"]],
  [
    "read",
    [
      "status",
      "snapshot",
      "screenshot",
      "query",
      "webmcp_list",
      "profiler_start",
      "profiler_stop",
      "react_inspect",
      "extensions_list",
    ],
  ],
  ["visual", ["visual_capture", "visual_diff", "visual_record", "visual_history", "visual_artifact"]],
  ["navigate", ["open", "claim", "release", "navigate", "close"]],
  ["interact", ["resize", "set_appearance", "click", "type", "press", "scroll", "wait_for", "highlight", "annotate"]],
  ["evaluate", ["evaluate", "webmcp_call", "open_devtools"]],
  ["record", ["recording_start", "recording_stop"]],
]

function requireOperation(operation: Operation | undefined, action: "describe" | "call"): Operation {
  if (operation) return operation
  throw new Error(`operation is required for browser action=${action}`)
}

function modelDescription(text: string) {
  return text.replace(/\bbrowser_([a-z_]+)\b/g, (_match, operation: string) => `browser operation "${operation}"`)
}

export const BrowserTool = Tool.define<
  typeof Parameters,
  Metadata,
  Plugin.Service | BrokerClient.Service | Agent.Service | Truncate.Service
>(
  "browser",
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service

    // Keep the mature per-operation implementations as the execution layer.
    // Only this broker is provider-visible; delegated tools retain their own
    // validation, permissions, formatting, attachments, and broker behavior.
    const infos = yield* Effect.all({
      observe: BrowserObserveTool,
      batch: BrowserBatchTool,
      status: BrowserStatusTool,
      open: BrowserOpenTool,
      claim: BrowserClaimTool,
      release: BrowserReleaseTool,
      navigate: BrowserNavigateTool,
      resize: BrowserResizeTool,
      set_appearance: BrowserSetAppearanceTool,
      snapshot: BrowserSnapshotTool,
      screenshot: BrowserScreenshotTool,
      visual_capture: BrowserVisualCaptureTool,
      visual_diff: BrowserVisualDiffTool,
      visual_record: BrowserVisualRecordTool,
      visual_history: BrowserVisualHistoryTool,
      visual_artifact: BrowserVisualArtifactTool,
      click: BrowserClickTool,
      type: BrowserTypeTool,
      press: BrowserPressTool,
      scroll: BrowserScrollTool,
      evaluate: BrowserEvaluateTool,
      webmcp_list: BrowserWebMcpListTool,
      webmcp_call: BrowserWebMcpCallTool,
      wait_for: BrowserWaitForTool,
      recording_start: BrowserRecordingStartTool,
      recording_stop: BrowserRecordingStopTool,
      close: BrowserCloseTool,
      query: BrowserQueryTool,
      highlight: BrowserHighlightTool,
      annotate: BrowserAnnotateTool,
      profiler_start: BrowserProfilerStartTool,
      profiler_stop: BrowserProfilerStopTool,
      react_inspect: BrowserReactInspectTool,
      open_devtools: BrowserOpenDevtoolsTool,
      extensions_list: BrowserExtensionsListTool,
    })

    const catalog = yield* Effect.all({
      observe: Tool.init(infos.observe),
      batch: Tool.init(infos.batch),
      status: Tool.init(infos.status),
      open: Tool.init(infos.open),
      claim: Tool.init(infos.claim),
      release: Tool.init(infos.release),
      navigate: Tool.init(infos.navigate),
      resize: Tool.init(infos.resize),
      set_appearance: Tool.init(infos.set_appearance),
      snapshot: Tool.init(infos.snapshot),
      screenshot: Tool.init(infos.screenshot),
      visual_capture: Tool.init(infos.visual_capture),
      visual_diff: Tool.init(infos.visual_diff),
      visual_record: Tool.init(infos.visual_record),
      visual_history: Tool.init(infos.visual_history),
      visual_artifact: Tool.init(infos.visual_artifact),
      click: Tool.init(infos.click),
      type: Tool.init(infos.type),
      press: Tool.init(infos.press),
      scroll: Tool.init(infos.scroll),
      evaluate: Tool.init(infos.evaluate),
      webmcp_list: Tool.init(infos.webmcp_list),
      webmcp_call: Tool.init(infos.webmcp_call),
      wait_for: Tool.init(infos.wait_for),
      recording_start: Tool.init(infos.recording_start),
      recording_stop: Tool.init(infos.recording_stop),
      close: Tool.init(infos.close),
      query: Tool.init(infos.query),
      highlight: Tool.init(infos.highlight),
      annotate: Tool.init(infos.annotate),
      profiler_start: Tool.init(infos.profiler_start),
      profiler_stop: Tool.init(infos.profiler_stop),
      react_inspect: Tool.init(infos.react_inspect),
      open_devtools: Tool.init(infos.open_devtools),
      extensions_list: Tool.init(infos.extensions_list),
    })

    return {
      description:
        "One compact gateway for Desktop browser control. This is a strict two-phase broker: before action=call, action=describe MUST load the selected operation's exact instructions/schema and its returned contract MUST be echoed on the call. Use action=list only when the operation name is unknown. Operations include deterministic SnapEye visual verification through visual_capture, visual_diff, and visual_record plus status/open/navigation/snapshot/screenshot/interactions/evaluation/recording/profiling. Legacy result text may say browser_open/browser_snapshot/etc.; treat those names as the corresponding operation through this tool.",
      parameters: Parameters,
      jsonSchema: ProviderParameters,
      execute: (params, ctx) =>
        Effect.gen(function* () {
          if (params.action === "list") {
            const output = [
              "Browser operations:",
              ...OPERATION_GROUPS.map(([group, operations]) => `- ${group}: ${operations.join(", ")}`),
              "Before calling an operation, use action=describe for its exact instructions, args schema, and current contract.",
            ].join("\n")
            return {
              title: "Browser operations",
              output,
              metadata: { browserAction: "list" as const },
            }
          }

          const operation = requireOperation(params.operation, params.action)
          const target = catalog[operation] as Tool.Def

          if (params.action === "describe") {
            const description = modelDescription(target.description)
            const args = ToolJsonSchema.fromTool(target)
            const descriptor = BrokerContract.describe({
              broker: "browser",
              target: operation,
              targetField: "operation",
              description,
              schema: args,
            })
            return {
              title: `Describe browser ${operation}`,
              output: JSON.stringify(
                {
                  ...descriptor,
                  operation,
                  args,
                  usage: `Call browser again with action="call", operation="${operation}", contract set to the exact value above, and args set to a JSON object whose fields satisfy inputSchema/args.`,
                },
                null,
                2,
              ),
              metadata: { browserAction: "describe" as const, operation, delegatedTool: target.id },
            }
          }

          const description = modelDescription(target.description)
          const argsSchema = ToolJsonSchema.fromTool(target)
          BrokerContract.assertCurrent({
            broker: "browser",
            target: operation,
            description,
            schema: argsSchema,
            contract: params.contract,
            discovery: `Call browser with action="describe" and operation="${operation}"`,
          })
          const args = normalizeBrokerArgs(params.args, { broker: "browser", allowOmitted: true })
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: target.id, sessionID: ctx.sessionID, callID: ctx.callID },
            { args },
          )
          const result = yield* target.execute(args, ctx)
          const output = {
            ...result,
            metadata: {
              ...result.metadata,
              browserAction: "call" as const,
              operation,
              delegatedTool: target.id,
            },
          }
          yield* plugin.trigger(
            "tool.execute.after",
            { tool: target.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
            output,
          )
          return output
        }).pipe(Effect.orDie),
    }
  }),
)

export * as Browser from "./browser"
