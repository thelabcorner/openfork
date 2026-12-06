/** Clipboard payloads are ephemeral even when OXP's general transcript capture is enabled. */
type ObjectValue = Record<string, unknown>

function own(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const field = Object.getOwnPropertyDescriptor(value, key)
  return field && "value" in field ? field.value : undefined
}

/** Only the on-demand clipboard *call* is sensitive. List and describe remain ordinary. */
export function isClipboardCall(tool: string, args: unknown): boolean {
  return tool === "capability" &&
    own(args, "action") === "call" &&
    own(args, "capability") === "clipboard" &&
    (own(args, "namespace") === undefined || own(args, "namespace") === "openfork")
}

/** Replace the ENTIRE model-authored nested input before OXP durable history capture. */
export function historyInput<T extends { readonly tool: string; readonly args: unknown }>(input: T): T {
  if (!isClipboardCall(input.tool, input.args)) return input
  return {
    ...input,
    args: {
      action: "call",
      capability: "clipboard",
      namespace: "openfork",
      sensitivePayloadOmitted: true,
    } satisfies ObjectValue,
  } as T
}

/** No clipboard response, metadata, error prose or content hash is a durable transcript. */
export function historyOutcome() {
  return {
    projection: "sensitive-payload-omitted/v1",
    sensitivePayloadOmitted: true,
    capture: { redacted: true, truncated: false },
  } as const
}
