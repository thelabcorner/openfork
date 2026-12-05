import { describe, expect, test } from "bun:test"
import { disposeTypingExpression, finishTypingExpression, prepareTypingExpression, typingReceiptAliveExpression, validateTypingText } from "./browser-typing"

class InputFixture {
  isConnected = true
  readonly ownerDocument: { activeElement: InputFixture | null }
  disabled = false
  readOnly = false
  isContentEditable = false
  type = "text"
  value = ""
  selectionStart = 0
  selectionEnd = 0
  private listeners = new Set<(event: { target: InputFixture; isTrusted: boolean }) => void>()
  constructor(private readonly doc: { activeElement: InputFixture | null }) {
    this.ownerDocument = doc
  }
  focus() { this.doc.activeElement = this }
  select() { this.selectionStart = 0; this.selectionEnd = this.value.length }
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end }
  addEventListener(_name: string, listener: (event: { target: InputFixture; isTrusted: boolean }) => void) { this.listeners.add(listener) }
  removeEventListener(_name: string, listener: (event: { target: InputFixture; isTrusted: boolean }) => void) { this.listeners.delete(listener) }
  nativeInsert(text: string) {
    this.value = this.value.slice(0, this.selectionStart) + text + this.value.slice(this.selectionEnd)
    this.selectionStart += text.length
    this.selectionEnd = this.selectionStart
    for (const fn of this.listeners) fn({ target: this, isTrusted: true })
  }
}

function makePage(initialValue: string, startFocused = true) {
  const document: { activeElement: InputFixture | null; defaultView: {
    HTMLInputElement: typeof InputFixture; HTMLTextAreaElement: typeof InputFixture
  } } = {
    activeElement: null,
    defaultView: { HTMLInputElement: InputFixture, HTMLTextAreaElement: class {} as typeof InputFixture },
  }
  const input = new InputFixture(document)
  input.value = initialValue
  if (startFocused) input.focus()
  const window = {}
  const run = (expression: string) =>
    new Function("document", "window", "HTMLInputElement", "HTMLTextAreaElement", `return ${expression}`)(
      document, window, InputFixture, class {},
    )
  return { document, input, window, run }
}

describe("native typing DOM receipt fixtures", () => {
  test("appends via native browser edit and confirms actual input event and value", () => {
    const { input, run } = makePage("previous")
    const preparation = run(prepareTypingExpression(undefined, false, "native1"))
    expect(preparation).toEqual({ ok: true, editable: false, beforeLength: 8 })
    expect(run(typingReceiptAliveExpression("native1"))).toBe(true)
    input.nativeInsert("-new")
    expect(run(finishTypingExpression("-new", false, "native1"))).toMatchObject({
      ok: true, start: 12, end: 12, inputEvents: 1, trustedEvents: 1,
    })
    expect(input.value).toBe("previous-new")
  })

  test("replaces a controlled field rather than setting its DOM value directly", () => {
    const { input, run } = makePage("secret-preexisting-value")
    expect(run(prepareTypingExpression(undefined, true, "native2")).ok).toBe(true)
    input.nativeInsert("replacement")
    expect(run(finishTypingExpression("replacement", true, "native2"))).toMatchObject({ ok: true, inputEvents: 1 })
    expect(input.value).toBe("replacement")
  })

  test("rejects missing event, even when the field already contains a matching suffix", () => {
    const { run } = makePage("X")
    expect(run(prepareTypingExpression(undefined, false, "native3")).ok).toBe(true)
    expect(run(finishTypingExpression("X", false, "native3"))).toMatchObject({
      ok: false, reason: "native-edit-not-observed",
    })
  })

  test("rejects editing after focus moves and cleans up its ephemeral receipt", () => {
    const { document, run } = makePage("value")
    expect(run(prepareTypingExpression(undefined, false, "native4")).ok).toBe(true)
    document.activeElement = null
    expect(run(typingReceiptAliveExpression("native4"))).toBe(false)
    expect(run(disposeTypingExpression("native4"))).toBe(true)
    expect(run(disposeTypingExpression("native4"))).toBe(false)
  })

  test("rejects noneditable or oversized input without mutation", () => {
    const { input, run } = makePage("before")
    input.readOnly = true
    expect(run(prepareTypingExpression(undefined, false, "native5"))).toMatchObject({ ok: false, reason: "not-editable" })
    expect(input.value).toBe("before")
    expect(() => validateTypingText("x".repeat(64001))).toThrow()
  })
})
