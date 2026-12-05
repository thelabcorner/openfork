import { describe, expect, test } from "bun:test"
import { disposeClickExpression, finishClickExpression, prepareClickExpression } from "./browser-click"

function fixture() {
  const callbacks = new Map<string, Set<(event: any) => void>>()
  const element = {
    isConnected: true,
    ownerDocument: null as unknown,
    getRootNode: () => document,
    contains: (other: unknown) => other === element,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 100, height: 30 }),
  }
  const document = {
    defaultView: { getComputedStyle: () => ({ visibility: "visible", display: "block", pointerEvents: "auto" }) },
    elementFromPoint: (_x: number, _y: number) => element as unknown,
    querySelector: (_selector: string) => element,
    addEventListener: (name: string, listener: (event: any) => void) => {
      const listeners = callbacks.get(name) ?? new Set()
      listeners.add(listener)
      callbacks.set(name, listeners)
    },
    removeEventListener: (name: string, listener: (event: any) => void) => {
      callbacks.get(name)?.delete(listener)
    },
  }
  element.ownerDocument = document
  const window = {}
  const evaluate = (source: string) =>
    new Function("document", "window", "innerWidth", "innerHeight", "getComputedStyle",
      `return ${source}`)(document, window, 800, 600, () => ({
        visibility: "visible", display: "block", pointerEvents: "auto",
      }))
  const click = (trusted: boolean, eventName = "click", button = 0) => {
    for (const listener of callbacks.get(eventName) ?? []) {
      listener({ isTrusted: trusted, button, target: element, composedPath: () => [element, document] })
    }
  }
  return { element, document, evaluate, click }
}

describe("page click event and actionability receipts", () => {
  test("confirms a native browser click on the intended element after a CDP event", () => {
    const page = fixture()
    expect(page.evaluate(prepareClickExpression(20, 25, "left", "click-one",
      'document.querySelector("#button")'))).toEqual({ ok: true })
    page.click(true)
    expect(page.evaluate(finishClickExpression("click-one"))).toMatchObject({ ok: true, count: 1 })
  })

  test("CDP success alone or a synthetic script click is never a valid receipt", () => {
    const page = fixture()
    expect(page.evaluate(prepareClickExpression(20, 25, "left", "click-two"))).toEqual({ ok: true })
    page.click(false)
    expect(page.evaluate(finishClickExpression("click-two"))).toMatchObject({
      ok: false, reason: "trusted-click-not-observed",
    })
    expect(page.evaluate(disposeClickExpression("click-two"))).toBe(false)
  })

  test("rejects missing, intercepted and offscreen targets before mouse input", () => {
    const page = fixture()
    expect(page.evaluate(prepareClickExpression(20, 25, "left", "missing",
      "document.querySelector('#missing') && null"))).toMatchObject({ ok: false, reason: "missing-or-obscured" })
    expect(page.evaluate(prepareClickExpression(801, 25, "left", "offscreen"))).toMatchObject({
      ok: false, reason: "outside-viewport",
    })
    page.document.elementFromPoint = () => ({ contains: () => false })
    expect(page.evaluate(prepareClickExpression(20, 25, "left", "intercepted",
      'document.querySelector("#button")'))).toMatchObject({ ok: false, reason: "pointer-intercepted" })
  })

  test("distinguishes right and middle button events and cleans up receipts", () => {
    const page = fixture()
    expect(page.evaluate(prepareClickExpression(20, 25, "right", "context"))).toEqual({ ok: true })
    page.click(true, "contextmenu", 2)
    expect(page.evaluate(finishClickExpression("context"))).toMatchObject({ ok: true, count: 1 })
    expect(page.evaluate(prepareClickExpression(20, 25, "middle", "aux"))).toEqual({ ok: true })
    page.click(true, "auxclick", 1)
    expect(page.evaluate(disposeClickExpression("aux"))).toBe(true)
    expect(page.evaluate(disposeClickExpression("aux"))).toBe(false)
  })
})
