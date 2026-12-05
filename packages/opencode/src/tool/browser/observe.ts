import { Effect, Schema } from "effect"
import * as Tool from "../tool"
import { BrokerClient } from "@/browser/broker-client"
import { DEFAULT_TIMEOUT_MS, FAMILY, OperationInput, permissionPattern } from "@/browser/shared"

export const Parameters = OperationInput.observe

/** Bounded, privacy-sanitized console/network CDP observation on one owned tab. */
export const BrowserObserveTool = Tool.define(
  "browser_observe",
  Effect.gen(function* () {
    const broker = yield* BrokerClient.Service
    return {
      description:
        "Start/status/stop/cancel or export a bounded, privacy-safe tab observation. Specify tabId to bind the exact owned tab on every call; otherwise the broker selects the current owned tab. Start accepts kind (console, network, both; defaults both); 60-second/300-event/48KB hard caps. Network paths/query, header values, request and response bodies, raw console strings and credentials are NEVER captured. Use the captureId and the same tabId for later calls. HAR export is available only after a stopped network capture; it contains sanitized metadata, not a full-fidelity network trace. No unrelated tabs can be inspected.",
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          yield* ctx.ask({
            permission: FAMILY.observe,
            patterns: [permissionPattern("observe")],
            always: ["*"],
            metadata: { tool: "browser_observe", action: params.action, captureId: params.captureId },
          })
          const { result, requestId, elapsedMs } = yield* broker.run({
            sessionID: ctx.sessionID,
            messageID: ctx.messageID,
            toolCallID: ctx.callID,
            operation: "observe",
            input: params,
            timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS.observe,
            abort: ctx.abort,
          })
          const observation = result.observation
          const preview = params.action === "export"
            ? JSON.stringify({ captureId: observation.captureId, active: observation.active,
                harBytes: observation.harBytes, har: observation.har })
            : JSON.stringify(observation)
          return {
            title: `Browser observation ${params.action}`,
            output: preview,
            metadata: { op: "observe", action: params.action, captureId: observation.captureId,
              requestId, elapsedMs, events: observation.count, dropped: observation.dropped },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
