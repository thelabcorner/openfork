import { describe, expect, test } from "bun:test"
import { disposeKeypressExpression, finishKeypressExpression, prepareKeypressExpression } from "./browser-keypress"

const fakePage = () => {
  const eventListeners = new Set<(event: unknown) => void>()
  const button = { isConnected: true, ownerDocument: null as unknown, contains: () => false,
    focus: () => { document.activeElement = button } }
  const document = {
    activeElement: button,
    querySelector: (_selector: string) => button,
    addEventListener: (_type: string, fn: (event: unknown) => void) => eventListeners.add(fn),
    removeEventListener: (_type: string, fn: (event: unknown) => void) => eventListeners.delete(fn),
  }
  button.ownerDocument = document
  const window = {}
  const evaluate = (script: string) =>
    new Function("document", "window", `return ${script}`)(document, window)
  const fire = (event: { key: string; code: string; isTrusted: boolean; ctrlKey?: boolean; shiftKey?: boolean }) => {
    for (const listener of eventListeners) listener({ target: button, altKey: false, metaKey: false, ...event })
  }
  return { document, button, window, evaluate, fire, eventListeners }
}

describe("trusted keyboard delivery receipts", () => {
  test("a focused DOM control receives a trusted Ctrl+Shift+K event", () => {
    const { evaluate, fire } = fakePage()
    expect(evaluate(prepareKeypressExpression('document.querySelector("#button")', "k1"))).toMatchObject({ ok: true })
    fire({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true, isTrusted: true })
    expect(evaluate(finishKeypressExpression("k1", "K", "KeyK", 10))).toMatchObject({
      ok: true, matched: 1, observed: 1,
    })
  })

  test("CDP transport success without trusted DOM event cannot become successful keypress", () => {
    const { evaluate, fire } = fakePage()
    expect(evaluate(prepareKeypressExpression(undefined, "k2"))).toMatchObject({ ok: true })
    fire({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true, isTrusted: false })
    expect(evaluate(finishKeypressExpression("k2", "K", "KeyK", 10))).toMatchObject({
      ok: false, reason: "native-keydown-not-observed",
    })
  })

  test("wrong modifier, lost focus or failed explicit focus rejects the key", () => {
    const { evaluate, fire, document } = fakePage()
    expect(evaluate(prepareKeypressExpression(undefined, "k3"))).toMatchObject({ ok: true })
    fire({ key: "K", code: "KeyK", isTrusted: true })
    expect(evaluate(finishKeypressExpression("k3", "K", "KeyK", 10)).ok).toBe(false)
    expect(evaluate(prepareKeypressExpression(undefined, "k4")).ok).toBe(true)
    document.activeElement = null as never
    expect(evaluate(finishKeypressExpression("k4", "K", "KeyK", 10))).toMatchObject({
      ok: false, reason: "focus-changed",
    })
    expect(evaluate(prepareKeypressExpression("document.querySelector('#missing') && null", "k5"))).toMatchObject({
      ok: false, reason: "missing-or-nonfocusable",
    })
    expect(evaluate(disposeKeypressExpression("k5"))).toBe(false)
  })
})
