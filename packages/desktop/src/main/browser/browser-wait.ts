import { findLocatorExpression } from "./scripts-resolve"
import type { Locator, WaitForCondition } from "./contracts"

/** Pure CDP page-expression builder. Callers must authorize expression waits as browser.evaluate. */
export type ElementWaitState = "visible" | "hidden" | "attached" | "detached" | "enabled" | "checked"

export const waitPredicateExpression = (
  condition: WaitForCondition | undefined,
  targetExpression?: string,
  state: ElementWaitState = "visible",
): string => {
  if (!condition && !targetExpression) throw new Error("wait_for requires condition or target")
  const states: ElementWaitState[] = ["visible", "hidden", "attached", "detached", "enabled", "checked"]
  if (!states.includes(state)) throw new Error(`Unsupported wait state ${state}`)

  let conditionExpression = "true"
  if (condition) {
    switch (condition.type) {
      case "selector":
        conditionExpression = `matchesState((${findLocatorExpression(condition.selector as Locator)})())`
        break
      case "text":
        if (!condition.text) throw new Error("wait_for text condition must be nonempty")
        conditionExpression = `(document.body?.${condition.visible === false ? "textContent" : "innerText"} ?? "").includes(${JSON.stringify(condition.text)})`
        break
      case "url":
        if (!condition.pattern) throw new Error("wait_for URL pattern must be nonempty")
        conditionExpression = `location.href.includes(${JSON.stringify(condition.pattern)})`
        break
      case "expression":
        if (!condition.script.trim()) throw new Error("wait_for expression must be nonempty")
        conditionExpression = `Boolean((${condition.script}))`
        break
      default:
        throw new Error("Unsupported wait condition")
    }
  }
  return `(() => {
    const matchesState = (el) => {
      const attached = !!el && el.isConnected;
      if (${JSON.stringify(state)} === "attached") return attached;
      if (${JSON.stringify(state)} === "detached") return !attached;
      if (${JSON.stringify(state)} === "enabled") return attached && !el.matches(":disabled") && el.getAttribute("aria-disabled") !== "true";
      if (${JSON.stringify(state)} === "checked") return attached && (el.checked === true || el.getAttribute("aria-checked") === "true");
      const rect = attached ? el.getBoundingClientRect() : null;
      const style = attached ? getComputedStyle(el) : null;
      const visible = attached && !!rect && rect.width > 0 && rect.height > 0 && style?.display !== "none" && style?.visibility !== "hidden";
      return ${JSON.stringify(state)} === "hidden" ? !visible : visible;
    };
    const conditionSatisfied = !!(${conditionExpression});
    const targetSatisfied = ${targetExpression ? `matchesState((${targetExpression}))` : "true"};
    return { satisfied: conditionSatisfied && targetSatisfied };
  })()`
}
