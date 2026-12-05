/** A ref binds to one specific element within a specific CDP top-frame document. */
export interface LiveReference {
  readonly selector: string
  readonly x: number
  readonly y: number
  readonly documentId: string
  readonly identity: string
}

/**
 * Validate a historical semantic reference before any input is dispatched.
 * Multiple selector matches, hidden/detached elements, pointer interception or
 * viewport drift must fail closed instead of falling back to cached coordinates.
 */
export function referenceCheckExpression(selector: string): string {
  if (!selector || typeof selector !== "string") throw new Error("Reference selector must be nonempty")
  return `(() => {
    const nodes = document.querySelectorAll(${JSON.stringify(selector)});
    if (nodes.length !== 1) return { valid: false, reason: "ambiguous-or-missing" };
    const el = nodes[0];
    if (!el.isConnected) return { valid: false, reason: "detached" };
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return { valid: false, reason: "no-area" };
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);
    const identities = window.__openfork_snapshot_identity_v1;
    const identity = identities?.document === document ? identities.map?.get(el) : undefined;
    return { valid: true, x, y, identity: identity ?? null };
  })()`
}

export function isFreshReference(
  expected: LiveReference,
  currentLoader: unknown,
  resolved: unknown,
  tolerance = 8,
): boolean {
  if (typeof currentLoader !== "string" || currentLoader !== expected.documentId) return false
  if (!resolved || typeof resolved !== "object") return false
  const actual = resolved as { valid?: unknown; x?: unknown; y?: unknown; identity?: unknown }
  return actual.valid === true &&
    typeof expected.identity === "string" && expected.identity.length > 0 &&
    actual.identity === expected.identity &&
    typeof actual.x === "number" && typeof actual.y === "number" &&
    Number.isFinite(actual.x) && Number.isFinite(actual.y) &&
    Math.abs(actual.x - expected.x) <= tolerance &&
    Math.abs(actual.y - expected.y) <= tolerance
}
