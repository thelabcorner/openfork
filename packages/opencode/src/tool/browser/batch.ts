import { Effect, Result, Exit, Schema } from "effect"
import * as Tool from "../tool"
import { BrokerClient } from "@/browser/broker-client"
import * as BrowserBatch from "@/browser/batch"
import { FAMILY, OperationInput, isDispatchedUnconfirmed, permissionPattern } from "@/browser/shared"

export const Parameters = BrowserBatch.Parameters

/**
 * First-party typed batch on the native production V1 execution plane.
 * Every leaf individually decodes its canonical schema, requests the same
 * authorization as the standalone operation, and goes through BrokerClient.
 * No new CDP/Node/OS authority and no replay on an uncertain mutation.
 */
export const BrowserBatchTool = Tool.define(
  "browser_batch",
  Effect.gen(function* () {
    const broker = yield* BrokerClient.Service
    return {
      description:
        "Run 1–8 bounded browser steps against one explicit already-owned tab. Every step independently requests the normal browser permission and uses the existing BrowserHostBroker. Allowed: status, snapshot, query, click, type, press, scroll, wait_for. No raw JavaScript execution, tab claiming, navigation, recording, screenshot or unrestricted Playwright. Optional assertTextContains checks actual decoded operation output. A failed/ambiguous step stops immediately; NEVER replay an uncertain mutation.",
      parameters: Parameters,
      execute: (params: BrowserBatch.Input, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const budget = BrowserBatch.validate(params)
          const receipts: BrowserBatch.Receipt[] = []
          const started = Date.now()
          for (const [index, step] of params.steps.entries()) {
            const stepIndex = index + 1
            const remaining = BrowserBatch.MAX_DURATION_MS - (Date.now() - started)
            if (ctx.abort.aborted || remaining < 1) {
              receipts.push(BrowserBatch.receipt(stepIndex, step.operation, "cancelled", 0, "", "Batch aborted or deadline exceeded"))
              break
            }
            const decoded = yield* Effect.result(Schema.decodeUnknownEffect(
              OperationInput[step.operation] as Schema.Decoder<unknown, never>,
            )(step.args, { onExcessProperty: "error" }))
            if (Result.isFailure(decoded)) {
              receipts.push(BrowserBatch.receipt(stepIndex, step.operation, "failed", 0, "", "Step failed canonical schema validation"))
              break
            }
            const args = decoded.success as { timeoutMs?: number; condition?: { type?: string } }
            const timeout = BrowserBatch.stepTimeout(remaining, args.timeoutMs)
            const evaluate = step.operation === "wait_for" && args.condition?.type === "expression"
            const admission = yield* Effect.exit(ctx.ask({
              permission: evaluate ? FAMILY.evaluate : FAMILY[step.operation],
              patterns: [permissionPattern(evaluate ? "evaluate" : step.operation)],
              always: ["*"],
              metadata: { tool: "browser_batch", leaf: step.operation, index: stepIndex, tabId: params.tabId },
            }))
            if (Exit.isFailure(admission)) {
              receipts.push(BrowserBatch.receipt(stepIndex, step.operation, "failed", 0, "", "Per-leaf authorization rejected"))
              break
            }
            const leafStarted = Date.now()
            const result = yield* Effect.result(broker.run({
              sessionID: ctx.sessionID,
              messageID: ctx.messageID,
              toolCallID: ctx.callID,
              tabId: params.tabId,
              operation: step.operation,
              input: args as never,
              timeoutMs: timeout,
              abort: ctx.abort,
            }))
            if (Result.isFailure(result)) {
              const error = result.failure
              const uncertain = isDispatchedUnconfirmed(error)
              receipts.push(BrowserBatch.receipt(stepIndex, step.operation,
                uncertain ? "uncertain" : ctx.abort.aborted ? "cancelled" : "failed",
                Date.now() - leafStarted, "",
                uncertain ? "Dispatched result unconfirmed; inspect browser state before any retry" : error.message))
              break
            }
            const output = JSON.stringify(result.success.result)
            const passed = BrowserBatch.assertOutput(output, step)
            receipts.push(BrowserBatch.receipt(stepIndex, step.operation, passed ? "passed" : "failed",
              Date.now() - leafStarted, output,
              passed ? undefined : "Postcondition not observed; browser effect may already have occurred",
              result.success.requestId))
            if (!passed) break
          }
          const complete = receipts.length === params.steps.length &&
            receipts.every((step) => step.status === "passed")
          return {
            title: complete ? "Browser batch completed" : "Browser batch stopped — inspect receipts",
            output: BrowserBatch.summarize(receipts, budget),
            data: { complete, receipts, requestedSteps: params.steps.length, tabId: params.tabId },
            metadata: { operation: "batch", complete, requestedSteps: params.steps.length,
              completedSteps: receipts.filter((receipt) => receipt.status === "passed").length },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
