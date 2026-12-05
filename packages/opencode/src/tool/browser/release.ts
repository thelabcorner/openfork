import { Effect, Schema } from "effect"
import * as Tool from "../tool"
import { BrokerClient } from "@/browser/broker-client"
import { DEFAULT_TIMEOUT_MS, FAMILY, OperationInput, formatOwner, permissionPattern } from "@/browser/shared"

export const Parameters = OperationInput.release

/**
 * Voluntary owner-to-user release. This operation does NOT grant an agent the
 * right to take control back; a genuine future handoff requires separate
 * user-authorized assignment and observation of the resulting owner.
 */
export const BrowserReleaseTool = Tool.define(
  "browser_release",
  Effect.gen(function* () {
    const broker = yield* BrokerClient.Service
    return {
      description:
        "Return your explicitly owned browser tab to the user (required tabId). The broker rejects foreign/user tabs; no auto-resume or future control grant is created. The user may later assign the tab back through the tab's owner menu. Inspect status and verify assignment before any further automation; never treat this release acknowledgement as permission to reclaim the tab.",
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          yield* ctx.ask({
            permission: FAMILY.release,
            patterns: [permissionPattern("release")],
            always: ["*"],
            metadata: { tool: "browser_release", tabId: params.tabId },
          })
          const { result, requestId, elapsedMs } = yield* broker.run({
            sessionID: ctx.sessionID,
            messageID: ctx.messageID,
            toolCallID: ctx.callID,
            operation: "release",
            input: params,
            timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS.release,
            abort: ctx.abort,
          })
          const released = result.released
          return {
            title: "Returned browser tab to user",
            output: `released tab ${released.tabId} to ${formatOwner(released.owner)}; control is no longer held by this session`,
            metadata: { op: "release", requestId, elapsedMs, tabId: released.tabId },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
