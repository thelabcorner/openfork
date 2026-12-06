/** Local Session projection for the on-demand clipboard leaf. Never retains clipboard bytes. */
function own(value: unknown, name: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const field = Object.getOwnPropertyDescriptor(value, name)
  return field && "value" in field ? field.value : undefined
}

export function isClipboardCall(tool: string, input: unknown): boolean {
  if (tool === "clipboard") return true
  return tool === "tool" && own(input, "action") === "call" && own(input, "tool") === "clipboard"
}

export function durableInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  if (!isClipboardCall(tool, input)) return input
  return { action: "call", tool: "clipboard", sensitivePayloadOmitted: true }
}

export function durableMetadata(tool: string, input: unknown, metadata: Record<string, unknown> | undefined) {
  if (!isClipboardCall(tool, input)) return metadata
  // The leaf is not allowed to persist an arbitrary metadata object or nested result.
  const operationID = own(metadata, "operationID")
  const byteCount = own(metadata, "byteCount")
  return {
    sensitivePayloadOmitted: true,
    ...(typeof operationID === "string" && /^op_[a-f0-9-]{36}$/i.test(operationID) ? { operationID } : {}),
    ...(typeof byteCount === "number" && Number.isInteger(byteCount) && byteCount >= 0 && byteCount <= 65536 ? { byteCount } : {}),
  }
}

export function durableOutput(tool: string, input: unknown, output: string): string {
  return isClipboardCall(tool, input)
    ? "[Clipboard payload omitted from saved history; the read result was delivered only to the active turn.]"
    : output
}

export function durableError(tool: string, input: unknown, error: string): string {
  return isClipboardCall(tool, input)
    ? "Clipboard operation failed; clipboard payload and error detail were not retained."
    : error
}
