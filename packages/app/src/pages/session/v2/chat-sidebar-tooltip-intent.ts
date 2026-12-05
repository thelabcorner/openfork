/** Explicit hover identity for the Chat Sidebar's single pooled tooltip.
 *
 * A group header has its own durable group ID. Its preview MUST be keyed by
 * that ID — never by the representative/lead session it happens to display,
 * and never by whichever row is currently selected. Member and session rows
 * keep their session identity unchanged.
 */
export type ChatSidebarTooltipPlacement = "top" | "right" | "bottom"

export type ChatSidebarTooltipIntent = {
  anchor: HTMLElement
  placement: ChatSidebarTooltipPlacement
  sessionID?: string
  groupID?: string
  text?: string
}

export function isRichTooltipIntent(intent: ChatSidebarTooltipIntent | undefined) {
  return !!(intent?.groupID || intent?.sessionID)
}

export function sameTooltipIntent(a: ChatSidebarTooltipIntent | undefined, b: ChatSidebarTooltipIntent | undefined) {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.anchor === b.anchor &&
    a.groupID === b.groupID &&
    a.sessionID === b.sessionID &&
    a.placement === b.placement &&
    a.text === b.text
  )
}

export function tooltipIntentFromAnchor(anchor: HTMLElement): ChatSidebarTooltipIntent | undefined {
  // Group identity wins. A group anchor never carries a session identity, so
  // the selected/lead session cannot leak into the group's preview scope.
  const groupID = anchor.dataset.chatTooltipGroup
  const sessionID = groupID ? undefined : anchor.dataset.chatTooltipSession
  const text = anchor.dataset.chatTooltipText
  if (!groupID && !sessionID && text === undefined) return undefined
  const requested = anchor.dataset.chatTooltipPlacement
  const placement: ChatSidebarTooltipPlacement =
    requested === "right" || requested === "bottom" || requested === "top"
      ? requested
      : groupID || sessionID
        ? "right"
        : "top"
  return {
    anchor,
    placement,
    ...(groupID ? { groupID } : {}),
    ...(sessionID ? { sessionID } : {}),
    ...(text !== undefined ? { text } : {}),
  }
}
