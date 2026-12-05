export * as SessionTodoText from "./todo-text"

/** Shared escaping/clipping primitives for untrusted native Todo content. */
export const truncatedMarker = "…[truncated]"

export const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")

/** Clip escaped data without cutting an entity or leaving broken markup. */
export const clipEscaped = (
  value: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } => {
  const escaped = escape(value)
  if (escaped.length <= maxChars) return { text: escaped, truncated: false }
  const markerLength = escape(truncatedMarker).length
  if (maxChars <= markerLength) return { text: "", truncated: true }
  const budget = maxChars - markerLength
  let used = 0
  let text = ""
  for (const character of value) {
    const encoded = escape(character)
    if (used + encoded.length > budget) break
    text += encoded
    used += encoded.length
  }
  return { text: text + escape(truncatedMarker), truncated: true }
}
