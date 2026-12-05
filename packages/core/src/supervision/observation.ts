import type { Supervision } from "@opencode-ai/schema/supervision"

export const DATA_BYTES_LIMIT = 64 * 1024
export const DATA_RECORDS_LIMIT = 512
export const CONTROL_RECORDS_LIMIT = 32
export const EVENT_BYTES_LIMIT = 16 * 1024
export const DATA_KINDS = ["text_delta", "reasoning_delta", "part_boundary"] as const
export const CONTROL_KINDS = ["tool_proposed", "tool_started", "tool_settled", "permission", "question", "user_input", "retry", "attempt_terminal", "completion_proposed"] as const
export type EventKind = typeof DATA_KINDS[number] | typeof CONTROL_KINDS[number]
export type FrontierBase = Omit<Supervision.Frontier, "sequence">
export type Gap = { readonly from: number; readonly to: number }
export type Event = {
  readonly kind: EventKind
  readonly capturedAt: number
  readonly partID?: string
  readonly evidenceRef?: string
  readonly text?: string
  readonly reasoning?: string
  readonly detail?: string
}
export type Observation = Event & {
  readonly frontier: Supervision.Frontier
  readonly bytes: number
  readonly originalBytes: number
  readonly truncated: boolean
}
const encoder = new TextEncoder()
export function utf8Bytes(text: string) { return encoder.encode(text).length }
export function isControl(kind: EventKind) { return (CONTROL_KINDS as readonly string[]).includes(kind) }
const kinds = new Set<string>([...DATA_KINDS, ...CONTROL_KINDS])
const fields = new Set(["kind", "capturedAt", "partID", "evidenceRef", "text", "reasoning", "detail"])

/** Best-effort pattern redaction only. Route/data-sharing consent remains mandatory. */
export function redact(text: string) {
  return text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted]")
}
function clip(text: string, limit: number) {
  if (utf8Bytes(text) <= limit) return text
  let out = "", used = 0
  for (const char of text) {
    const size = utf8Bytes(char)
    if (used + size > limit) break
    used += size
    out += char
  }
  return out
}
export function normalizeEvent(raw: unknown):
  | { readonly ok: true; readonly value: Event & Pick<Observation, "bytes" | "originalBytes" | "truncated"> }
  | { readonly ok: false; readonly reason: string } {
  const reject = (reason: string) => ({ ok: false as const, reason })
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return reject("invalid_event_shape")
  const item = raw as Record<string, unknown>
  if (Object.keys(item).some(key => !fields.has(key)) || typeof item.kind !== "string" ||
      !kinds.has(item.kind) || typeof item.capturedAt !== "number" || !Number.isSafeInteger(item.capturedAt) ||
      item.capturedAt < 0) return reject("invalid_event_shape")
  for (const key of ["partID", "evidenceRef", "text", "reasoning", "detail"] as const) {
    if (item[key] !== undefined && typeof item[key] !== "string") return reject("invalid_event_shape")
  }
  for (const key of ["partID", "evidenceRef"] as const) {
    const value = item[key]
    if (typeof value === "string" && (!value.trim() || utf8Bytes(value) > 256 || redact(value) !== value)) return reject("invalid_event_shape")
  }
  const kind = item.kind as EventKind
  const payloadKey = kind === "text_delta" ? "text" : kind === "reasoning_delta" ? "reasoning" : isControl(kind) ? "detail" : undefined
  if (item.text !== undefined && payloadKey !== "text") return reject("unexpected_text")
  if (item.reasoning !== undefined && payloadKey !== "reasoning") return reject("unexpected_reasoning")
  if (item.detail !== undefined && payloadKey !== "detail") return reject("unexpected_detail")
  if (kind === "text_delta" && !item.text) return reject("text_required")
  if (kind === "reasoning_delta" && !item.reasoning) return reject("reasoning_required")
  if (kind === "part_boundary" && !item.partID) return reject("part_required")
  const sanitized = payloadKey ? redact((item[payloadKey] as string | undefined) ?? "") : ""
  const originalBytes = utf8Bytes(sanitized)
  const payload = clip(sanitized, EVENT_BYTES_LIMIT)
  const bytes = utf8Bytes(payload)
  return { ok: true, value: {
    kind, capturedAt: item.capturedAt,
    ...(typeof item.partID === "string" ? { partID: item.partID } : {}),
    ...(typeof item.evidenceRef === "string" ? { evidenceRef: item.evidenceRef } : {}),
    ...(payloadKey ? { [payloadKey]: payload } : {}),
    bytes, originalBytes, truncated: bytes < originalBytes,
  } }
}
