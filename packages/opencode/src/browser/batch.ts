import { Schema } from "effect"
import { truncate } from "@/util/utf8"

/**
 * Composable browser operation with no new browser authority. Every leaf goes
 * through the existing authorize/schema → BrowserHostBroker → host chain.
 * Deliberately excludes arbitrary evaluation, navigation, tab ownership,
 * screenshot/media and recordings from the first bounded delivery.
 */
export const OPERATIONS = ["status", "snapshot", "query", "click", "type", "press", "scroll", "wait_for"] as const
export type Operation = typeof OPERATIONS[number]

export const Parameters = Schema.Struct({
  tabId: Schema.String.annotate({
    description: "Explicit, already-owned tab identity; batch does not default to a different tab.",
  }),
  steps: Schema.Array(Schema.Struct({
    operation: Schema.Literals(OPERATIONS),
    args: Schema.Unknown,
    assertTextContains: Schema.optional(Schema.String),
  })).annotate({ description: "Between 1 and 8 sequential, independently authorized browser leaf operations." }),
  maxOutputBytes: Schema.optional(Schema.Int).annotate({
    description: "Optional total model-visible text limit (1024..16000 bytes), default 8000.",
  }),
})
export type Input = Schema.Schema.Type<typeof Parameters>
export type Step = Input["steps"][number]

export const MAX_STEPS = 8
export const MAX_DURATION_MS = 45_000
export const MAX_STEP_TIMEOUT_MS = 10_000
export const MAX_STEP_OUTPUT_BYTES = 1_500
export const DEFAULT_OUTPUT_BYTES = 8_000

export function validate(input: Input): number {
  if (typeof input.tabId !== "string" || input.tabId.length < 1 || input.tabId.length > 256)
    throw new Error("browser.batch requires one explicit tabId (1..256 characters)")
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > MAX_STEPS)
    throw new Error(`browser.batch requires 1..${MAX_STEPS} steps`)
  const budget = input.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES
  if (!Number.isSafeInteger(budget) || budget < 1024 || budget > 16_000)
    throw new Error("browser.batch maxOutputBytes must be 1024..16000")
  for (const [index, step] of input.steps.entries()) {
    if (!step || !OPERATIONS.includes(step.operation)) throw new Error(`Invalid browser.batch operation at step ${index + 1}`)
    if (!step.args || typeof step.args !== "object" || Array.isArray(step.args))
      throw new Error(`browser.batch step ${index + 1} requires an object args`)
    const args = step.args as Record<string, unknown>
    if ("tabId" in args && args.tabId !== input.tabId)
      throw new Error(`browser.batch step ${index + 1} cannot override the batch tabId`)
    // The initial bounded typed runner deliberately excludes arbitrary page
    // JavaScript, even when smuggled through a wait condition. A batch is not
    // an implicit browser.evaluate grant.
    if (step.operation === "wait_for" &&
      args.condition && typeof args.condition === "object" &&
      (args.condition as { type?: unknown }).type === "expression")
      throw new Error(`browser.batch step ${index + 1} cannot execute JavaScript expressions`)
    if (step.assertTextContains !== undefined &&
      (typeof step.assertTextContains !== "string" || step.assertTextContains.length < 1 ||
        new TextEncoder().encode(step.assertTextContains).byteLength > 256))
      throw new Error(`browser.batch step ${index + 1} has invalid assertion text`)
  }
  return budget
}

export interface Receipt {
  index: number
  operation: Operation
  status: "passed" | "failed" | "cancelled" | "uncertain"
  elapsedMs: number
  output: string
  reason?: string
  requestId?: string
}

export function receipt(
  index: number,
  operation: Operation,
  status: Receipt["status"],
  elapsedMs: number,
  output: unknown,
  reason?: string,
  requestId?: string,
): Receipt {
  const string = typeof output === "string" ? output : "[non-text result suppressed]"
  const safe = truncate(string, MAX_STEP_OUTPUT_BYTES)
  return {
    index, operation, status,
    elapsedMs: Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs)) : 0,
    output: safe.truncated ? `${safe.text}\n[step output truncated]` : safe.text,
    ...(reason ? { reason: truncate(reason, 512).text } : {}),
    ...(requestId ? { requestId } : {}),
  }
}

export function summarize(receipts: readonly Receipt[], outputBudget: number): string {
  const head = `Browser batch: ${receipts.filter((r) => r.status === "passed").length}/${receipts.length} completed; ${receipts.at(-1)?.status ?? "empty"} last step`
  const lines = [head, ...receipts.map((r) =>
    `[${r.index}] ${r.operation} ${r.status} (${r.elapsedMs}ms): ${r.reason ? r.reason + " — " : ""}${r.output}`)]
  return truncate(lines.join("\n"), outputBudget).text
}

export function stepTimeout(remainingMs: number, requestedMs?: unknown): number {
  if (!Number.isFinite(remainingMs) || remainingMs < 1) return 0
  const limit = Math.min(MAX_STEP_TIMEOUT_MS, Math.floor(remainingMs))
  return Math.max(1, Math.min(limit,
    typeof requestedMs === "number" && Number.isSafeInteger(requestedMs) && requestedMs > 0
      ? requestedMs : limit))
}

export function assertOutput(output: string, step: Step): boolean {
  return step.assertTextContains === undefined || output.includes(step.assertTextContains)
}
