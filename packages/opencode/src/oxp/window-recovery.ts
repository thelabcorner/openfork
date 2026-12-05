/** Recovery for an incomplete model-facing preview, not ordinary leaf pagination. */
export function windowRecovery(
  tool: "read" | "find",
  args: { readonly offset?: unknown; readonly limit?: unknown },
  metadata: Readonly<Record<string, unknown>> | undefined,
  outerTruncated: boolean,
  maximumLimit: number,
) {
  const leafTruncated = metadata?.projectionTruncated === true
  if (!outerTruncated && !leafTruncated) return undefined
  const offset = typeof metadata?.retryOffset === "number"
    ? metadata.retryOffset
    : typeof metadata?.offset === "number"
      ? metadata.offset
      : typeof args.offset === "number" ? args.offset : tool === "read" ? 1 : 0
  const requested = typeof args.limit === "number" ? args.limit : undefined
  const leafLimit = typeof metadata?.recommendedLimit === "number" ? metadata.recommendedLimit : undefined
  const limit = Math.max(1, Math.min(
    maximumLimit,
    requested !== undefined ? Math.floor(requested / 2) : maximumLimit,
    leafLimit ?? maximumLimit,
  ))
  // A direct retry removes the outer budget. But if the leaf itself already
  // clipped a minimum-sized window, repeating it cannot guarantee progress.
  const stalled = leafTruncated && requested === 1
  return { offset, limit, stalled }
}