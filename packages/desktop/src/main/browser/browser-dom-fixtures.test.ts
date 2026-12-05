import { describe, expect, test } from "bun:test"
import { waitPredicateExpression } from "./browser-wait"
import { scrollExpression } from "./browser-scroll"

type FakeElement = {
  isConnected: boolean
  parentElement: FakeElement | null
  checked?: boolean
  scrollWidth: number
  scrollHeight: number
  clientWidth: number
  clientHeight: number
  scrollTop: number
  scrollLeft: number
  disabled?: boolean
  getBoundingClientRect: () => { width: number; height: number }
  matches: (query: string) => boolean
  getAttribute: (name: string) => string | null
  scrollBy: (options: { left: number; top: number }) => void
  scrollTo: (options: { left: number; top: number }) => void
}

const element = (overrides: Partial<FakeElement> = {}): FakeElement => {
  const value: FakeElement = {
    isConnected: true,
    parentElement: null,
    scrollWidth: 120,
    scrollHeight: 120,
    clientWidth: 120,
    clientHeight: 120,
    scrollTop: 0,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ width: 100, height: 30 }),
    matches: () => false,
    getAttribute: () => null,
    scrollBy({ left, top }) { this.scrollLeft += left; this.scrollTop += top },
    scrollTo({ left, top }) { this.scrollLeft = left; this.scrollTop = top },
    ...overrides,
  }
  return value
}

describe("browser DOM predicate fixtures (no Chrome or Electron required)", () => {
  test("wait_for selector respects visible/hidden/attached/detached state", () => {
    let selected: FakeElement | null = element()
    const document = { querySelectorAll: (_selector: string) => selected ? [selected] : [] }
    const style = { display: "block", visibility: "visible", overflowY: "auto", overflowX: "auto" }
    const evaluate = (state: "visible" | "hidden" | "attached" | "detached") => {
      const script = waitPredicateExpression({ type: "selector", selector: { type: "css", value: "#result" } }, undefined, state)
      return new Function("document", "getComputedStyle", `return ${script}`)(document, () => style)
    }
    expect(evaluate("visible")).toEqual({ satisfied: true })
    expect(evaluate("hidden")).toEqual({ satisfied: false })
    selected = null
    expect(evaluate("hidden")).toEqual({ satisfied: true })
    expect(evaluate("detached")).toEqual({ satisfied: true })
    expect(evaluate("attached")).toEqual({ satisfied: false })
  })

  test("wait_for fails closed on an ambiguous explicit CSS selector", () => {
    const document = { querySelectorAll: (_selector: string) => [element(), element()] }
    const script = waitPredicateExpression({
      type: "selector",
      selector: { type: "css", value: "#ambiguous" },
    })
    expect(() => new Function("document", "getComputedStyle", `return ${script}`)(
      document,
      () => ({ display: "block", visibility: "visible" }),
    )).toThrow("Ambiguous explicit css locator")
  })

  test("wait_for evaluates enabled and checked state rather than mere attachment", () => {
    const selected = element({ checked: false })
    const document = { querySelector: () => selected }
    const run = (state: "enabled" | "checked") =>
      new Function("document", "getComputedStyle",
        `return ${waitPredicateExpression(undefined, 'document.querySelector("#input")', state)}`)(
          document, () => ({ display: "block", visibility: "visible" }))
    expect(run("checked")).toEqual({ satisfied: false })
    selected.checked = true
    expect(run("checked")).toEqual({ satisfied: true })
    expect(run("enabled")).toEqual({ satisfied: true })
    selected.matches = (query) => query === ":disabled"
    expect(run("enabled")).toEqual({ satisfied: false })
  })

  test("explicit nested-scroll target mutates its scrollable ancestor rather than window", () => {
    const container = element({ clientHeight: 100, scrollHeight: 600 })
    const button = element({ parentElement: container })
    const document = { querySelector: () => button, documentElement: element(), body: element() }
    const window = { scrollX: 0, scrollY: 0, scrollBy: () => { throw Error("window was scrolled") } }
    const script = scrollExpression('document.querySelector("#child")', { delta: { x: 0, y: 42 } })
    const actual = new Function("document", "window", "getComputedStyle", "innerWidth", "innerHeight", "devicePixelRatio",
      `return ${script}`)(document, window, () => ({ overflowY: "auto", overflowX: "auto" }), 800, 600, 1)
    expect(actual).toMatchObject({ ok: true, scrollX: 0, scrollY: 42, viewport: { scrollY: 0 } })
    expect(container.scrollTop).toBe(42)
    expect(window.scrollY).toBe(0)
  })

  test("missing explicit target fails closed without scrolling the main page", () => {
    const document = { querySelector: () => null, documentElement: element(), body: element() }
    const window = { scrollX: 0, scrollY: 0, scrollBy: () => { throw Error("window was scrolled") } }
    const script = scrollExpression('document.querySelector("#missing")', { delta: { x: 0, y: 5 } })
    const actual = new Function("document", "window", "getComputedStyle", "innerWidth", "innerHeight", "devicePixelRatio",
      `return ${script}`)(document, window, () => ({}), 800, 600, 1)
    expect(actual).toEqual({ notFound: true })
    expect(() => scrollExpression(undefined, { delta: { x: 0, y: 80000 } })).toThrow()
  })
})

describe("browser scroll semantics", () => {
  const runScroll = (
    targetExpression: string | undefined,
    input: { delta?: { x?: number; y?: number }; to?: "top" | "bottom" | "start" | "end" },
    options: { target?: FakeElement | null; page?: FakeElement } = {},
  ) => {
    const page = options.page ?? element({ clientHeight: 600, scrollHeight: 600, clientWidth: 800, scrollWidth: 800 })
    const target = options.target === undefined ? null : options.target
    const document = {
      querySelector: () => target,
      documentElement: page,
      body: page,
      scrollingElement: page,
    }
    const window = {
      scrollX: 0,
      scrollY: 0,
      scrollBy: () => { throw new Error("window.scrollBy was called") },
      scrollTo: () => { throw new Error("window.scrollTo was called") },
    }
    const script = scrollExpression(targetExpression, input)
    return new Function("document", "window", "getComputedStyle", "innerWidth", "innerHeight", "devicePixelRatio",
      `return ${script}`)(document, window, () => ({ overflowY: "auto", overflowX: "auto" }), 800, 600, 1)
  }

  test("targeted start scrolls both axes to the beginning", () => {
    const container = element({
      clientHeight: 100,
      scrollHeight: 600,
      clientWidth: 100,
      scrollWidth: 300,
      scrollTop: 8899,
      scrollLeft: 42,
    })
    const child = element({ parentElement: container })
    const actual = runScroll('document.querySelector("#child")', { to: "start" }, { target: child })
    expect(actual).toMatchObject({ ok: true, scrollX: 0, scrollY: 0 })
    expect(container.scrollTop).toBe(0)
    expect(container.scrollLeft).toBe(0)
  })

  test("explicit non-scrollable target fails closed instead of scrolling the page", () => {
    const child = element({ parentElement: null })
    const actual = runScroll('document.querySelector("#child")', { delta: { y: 40 } }, { target: child })
    expect(actual).toEqual({ notScrollable: true })
  })

  test("targeted delta uses direct offsets when a virtual scroller overrides scrollBy", () => {
    const container = element({
      clientHeight: 100,
      scrollHeight: 600,
      scrollTop: 8899,
      scrollBy: () => { throw new Error("virtual scroller intercepted scrollBy") },
      scrollTo: () => { throw new Error("virtual scroller intercepted scrollTo") },
    })
    const child = element({ parentElement: container })
    const actual = runScroll('document.querySelector("#child")', { delta: { y: -1000 } }, { target: child })
    expect(actual).toMatchObject({ ok: true, scrollY: 7899 })
    expect(container.scrollTop).toBe(7899)
  })

  test("targeted top preserves horizontal offset and reaches the top", () => {
    const container = element({
      clientHeight: 100,
      scrollHeight: 600,
      clientWidth: 100,
      scrollWidth: 300,
      scrollTop: 8899,
      scrollLeft: 42,
    })
    const child = element({ parentElement: container })
    const actual = runScroll('document.querySelector("#child")', { to: "top" }, { target: child })
    expect(actual).toMatchObject({ ok: true, scrollX: 42, scrollY: 0 })
    expect(container.scrollTop).toBe(0)
    expect(container.scrollLeft).toBe(42)
  })

  test("targeted end reaches both maximum offsets", () => {
    const container = element({
      clientHeight: 100,
      scrollHeight: 600,
      clientWidth: 100,
      scrollWidth: 300,
    })
    const child = element({ parentElement: container })
    const actual = runScroll('document.querySelector("#child")', { to: "end" }, { target: child })
    expect(actual).toMatchObject({ ok: true, scrollX: 200, scrollY: 500 })
    expect(container.scrollLeft).toBe(200)
    expect(container.scrollTop).toBe(500)
  })

  test("page bottom scrolls the document scroller", () => {
    const page = element({ clientHeight: 600, scrollHeight: 1200, clientWidth: 800, scrollWidth: 800 })
    const actual = runScroll(undefined, { to: "bottom" }, { page })
    expect(actual).toMatchObject({ ok: true, scrollY: 600, viewport: { scrollY: 600 } })
    expect(page.scrollTop).toBe(600)
  })
  test("start/end require an explicit target", () => {
    expect(() => scrollExpression(undefined, { to: "start" })).toThrow("requires an explicit target")
    expect(() => scrollExpression(undefined, { to: "end" })).toThrow("requires an explicit target")
  })
})