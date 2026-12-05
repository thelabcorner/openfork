/** Shared strict bounded JSON argument digest for T10 host and LAB tests. */
import { createHash } from "node:crypto"

const encoder = new TextEncoder()
const MAX_CANONICAL_BYTES = 8_192
const MAX_JSON_NODES = 256
const MAX_DEPTH = 8

/** Strict, key-order-independent canonicalization of bounded plain JSON. */
function canonical(value: unknown): string {
  let nodes = 0
  const active = new Set<object>()
  const visit = (v: unknown, depth: number): string => {
    if (++nodes > MAX_JSON_NODES || depth > MAX_DEPTH) throw new Error("unbounded_json")
    if (v === null) return "null"
    if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v)
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new Error("invalid_number")
      return JSON.stringify(v)
    }
    if (!v || typeof v !== "object") throw new Error("non_json")
    if (active.has(v)) throw new Error("circular_json")
    active.add(v)
    try {
      if (Array.isArray(v)) {
        if (v.length > MAX_JSON_NODES || Object.keys(v).length !== v.length) throw new Error("sparse_array")
        return "[" + v.map(item => visit(item, depth + 1)).join(",") + "]"
      }
      const proto = Object.getPrototypeOf(v)
      if (proto !== null && proto !== Object.prototype) throw new Error("non_plain_object")
      const entries = Object.getOwnPropertyDescriptors(v)
      const keys = Reflect.ownKeys(v)
      if (keys.some(k => typeof k !== "string")) throw new Error("symbol_keys")
      const names = keys as string[]
      if (names.length > MAX_JSON_NODES) throw new Error("too_many_keys")
      names.sort()
      const parts: string[] = []
      for (const name of names) {
        if (name === "__proto__" || name === "prototype" || name === "constructor") throw new Error("unsafe_key")
        const descriptor = entries[name]
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) throw new Error("accessor_or_hidden_key")
        parts.push(JSON.stringify(name) + ":" + visit(descriptor.value, depth + 1))
      }
      return "{" + parts.join(",") + "}"
    } finally {
      active.delete(v)
    }
  }
  const text = visit(value, 0)
  if (encoder.encode(text).length > MAX_CANONICAL_BYTES) throw new Error("oversized_json")
  return text
}

export function digestCanonicalArgs(value: unknown): string | null {
  try {
    return createHash("sha256").update(canonical(value), "utf8").digest("hex")
  } catch {
    return null
  }
}

