import { expect, test } from "bun:test"
import { isRichTooltipIntent, sameTooltipIntent, tooltipIntentFromAnchor } from "./chat-sidebar-tooltip-intent"

const anchor = (dataset: Record<string, string>) => {
  const element = document.createElement("button")
  for (const [key, value] of Object.entries(dataset)) element.dataset[key] = value
  return element
}

test("a group header anchors a group intent even when a lead session id is present", () => {
  const element = anchor({
    chatTooltipGroup: "g-real",
    chatTooltipSession: "ses_lead",
    chatTooltipPlacement: "right",
  })
  const intent = tooltipIntentFromAnchor(element)
  expect(intent?.groupID).toBe("g-real")
  expect(intent?.sessionID).toBeUndefined()
  expect(intent?.placement).toBe("right")
  expect(isRichTooltipIntent(intent)).toBe(true)
})

test("a member row keeps its own session identity", () => {
  const intent = tooltipIntentFromAnchor(anchor({ chatTooltipSession: "ses_member" }))
  expect(intent?.sessionID).toBe("ses_member")
  expect(intent?.groupID).toBeUndefined()
  expect(intent?.placement).toBe("right")
})

test("plain text tooltips remain non-rich and default to top placement", () => {
  const element = anchor({ chatTooltipText: "Context 42%" })
  const intent = tooltipIntentFromAnchor(element)
  expect(intent?.text).toBe("Context 42%")
  expect(intent?.placement).toBe("top")
  expect(isRichTooltipIntent(intent)).toBe(false)
  expect(tooltipIntentFromAnchor(anchor({}))).toBeUndefined()
})

test("intent equality distinguishes a group switch from a session switch", () => {
  const first = tooltipIntentFromAnchor(anchor({ chatTooltipGroup: "g1" }))
  const same = tooltipIntentFromAnchor(first!.anchor)
  const other = tooltipIntentFromAnchor(anchor({ chatTooltipGroup: "g2" }))
  expect(sameTooltipIntent(first, same)).toBe(true)
  expect(sameTooltipIntent(first, other)).toBe(false)
  expect(sameTooltipIntent(first, tooltipIntentFromAnchor(anchor({ chatTooltipSession: "g1" })))).toBe(false)
})
