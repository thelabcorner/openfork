// Shared browser/CDP AX tree normalization. Pure: safe to bundle in Chrome MV3.
import type { A11yNode } from "./contracts"

/** Chrome CDP AXNode.nodeId / childIds are STRINGS, not DOM backend node IDs.
 * Build a single indexed graph: the previous numeric-only lookup discarded
 * real CDP child edges and made root detection quadratic in node count. */
export const buildA11yTree = (axTree: unknown, maxDepth: number, includeHidden = false): A11yNode[] => {
  const raw = axTree as { nodes?: Array<Record<string, unknown>> } | null
  if (!raw || !Array.isArray(raw.nodes)) return []
  const nodes = raw.nodes
  const byId = new Map<string, Record<string, unknown>>()
  const childIDs = new Set<string>()
  for (const node of nodes) {
    if (typeof node["nodeId"] === "string" || typeof node["nodeId"] === "number") {
      byId.set(String(node["nodeId"]), node)
    }
    if (Array.isArray(node["childIds"])) {
      for (const child of node["childIds"])
        if (typeof child === "string" || typeof child === "number") childIDs.add(String(child))
    }
  }
  const convert = (node: Record<string, unknown>, depth: number): A11yNode | null => {
    if (depth > maxDepth) return null
    const role =
      typeof node["role"] === "object" && node["role"] !== null
        ? String((node["role"] as Record<string, unknown>)["value"] ?? "generic")
        : "generic"
    if (!includeHidden && (role === "none" || role === "presentation")) return null
    const name =
      typeof node["name"] === "object" && node["name"] !== null
        ? String((node["name"] as Record<string, unknown>)["value"] ?? "")
        : ""
    const value =
      typeof node["value"] === "object" && node["value"] !== null
        ? String((node["value"] as Record<string, unknown>)["value"] ?? undefined)
        : undefined
    const states: string[] = []
    if (Array.isArray(node["states"])) {
      for (const state of node["states"]) {
        if (typeof state === "object" && state !== null) {
          const record = state as Record<string, unknown>
          const key = String(record["name"] ?? "")
          if (key && record["value"] !== false) states.push(key)
        }
      }
    }
    const children: A11yNode[] = []
    for (const child of Array.isArray(node["childIds"]) ? (node["childIds"] as Array<string | number>) : []) {
      const childNode = byId.get(String(child))
      if (!childNode) continue
      const converted = convert(childNode, depth + 1)
      if (converted) children.push(converted)
    }
    const box = (
      typeof node["boundingBox"] === "object" && node["boundingBox"] !== null ? node["boundingBox"] : {}
    ) as Record<string, unknown>
    const w = Number(box["width"] ?? 0)
    const h = Number(box["height"] ?? 0)
    const target =
      w > 0 && h > 0
        ? {
            locator: { type: "role" as const, value: name ? `${role}: "${name}"` : role },
            rect: {
              x: Math.round(Number(box["x"] ?? 0)),
              y: Math.round(Number(box["y"] ?? 0)),
              width: Math.round(w),
              height: Math.round(h),
            },
          }
        : undefined
    return { role, name, value, states, ...(target ? { target } : {}), children }
  }
  const roots: A11yNode[] = []
  for (const node of nodes) {
    const id = node["nodeId"]
    const isRoot = (typeof id === "string" || typeof id === "number") && !childIDs.has(String(id))
    if (isRoot) {
      const converted = convert(node, 0)
      if (converted) roots.push(converted)
    }
  }
  return roots
}
