/**
 * Evaluation contract shared by Electron and Chrome lanes. The broker owns
 * admission; these helpers only encode explicit arguments and bound egress.
 */
export const BROWSER_EVALUATION_MAX_BYTES = 64_000

export const evaluationExpression = (script: string, args?: unknown[]): string => {
  if (typeof script !== "string" || !script.trim()) throw new Error("Browser evaluation script must be nonempty")
  if (args === undefined) return script
  if (!Array.isArray(args)) throw new Error("Browser evaluation args must be an array")
  let encoded: string | undefined
  try {
    encoded = JSON.stringify(args)
  } catch {
    throw new Error("Browser evaluation args must be JSON-serializable")
  }
  if (!encoded || new TextEncoder().encode(encoded).byteLength > BROWSER_EVALUATION_MAX_BYTES)
    throw new Error("Browser evaluation args are too large")
  return `(() => { const fn = (${script}); if (typeof fn !== "function") throw new TypeError("Browser evaluation with args requires a function expression"); return fn(...${encoded}); })()`
}

export const boundedEvaluation = (value: unknown, requestedBytes?: number, hostBytes = BROWSER_EVALUATION_MAX_BYTES) => {
  if (requestedBytes !== undefined && (!Number.isSafeInteger(requestedBytes) || requestedBytes < 1))
    throw new Error("maxResultBytes must be a positive integer")
  if (!Number.isSafeInteger(hostBytes) || hostBytes < 1) throw new Error("Invalid host evaluation output limit")
  const maxBytes = Math.min(requestedBytes ?? hostBytes, hostBytes, BROWSER_EVALUATION_MAX_BYTES)
  const type = Array.isArray(value) ? "array" : typeof value
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value === undefined ? null : value)
  } catch {
    throw new Error("Browser evaluation result is not JSON-serializable")
  }
  if (serialized === undefined) throw new Error("Browser evaluation result cannot be serialized")
  if (new TextEncoder().encode(serialized).byteLength > maxBytes)
    return { result: null, type, truncated: true }
  return { result: value === undefined ? null : value, type, truncated: false }
}
