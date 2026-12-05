import { describe, expect, test } from "bun:test"
import { keySequence, modifierMask, modifierNames } from "./cdp-input"

describe("browser-safe CDP input encoding shared by Chrome and Electron", () => {
  test("click modifiers use CDP's Alt/Ctrl/Meta/Shift bitmask", () => {
    expect(modifierMask(undefined)).toBe(0)
    expect(modifierMask(["alt", "ctrl", "meta", "shift"])).toBe(15)
    expect(modifierMask(["ctrl", "shift", "ctrl"])).toBe(10)
    expect(modifierMask(["command", "option"])).toBe(5)
    expect(modifierNames(15)).toEqual(["alt", "ctrl", "meta", "shift"])
    expect(() => modifierMask(["unknown"])).toThrow("Unsupported browser modifier")
  })

  test("keyboard chords encode a single physical key and modifier state", () => {
    expect(keySequence("Ctrl+Shift+K")).toEqual({
      key: "K", code: "KeyK", virtualKeyCode: 75, modifiers: 10,
    })
    expect(keySequence("Meta+Enter")).toEqual({
      key: "Enter", code: "Enter", virtualKeyCode: 13, modifiers: 4,
    })
    expect(keySequence("Control+A")).toEqual({
      key: "a", code: "KeyA", virtualKeyCode: 65, modifiers: 2,
    })
  })

  test("printable keys carry actual CDP text; navigation keys do not", () => {
    expect(keySequence("x")).toMatchObject({
      key: "x", code: "KeyX", text: "x", unmodifiedText: "x", modifiers: 0,
    })
    expect(keySequence("Shift+x")).toMatchObject({
      key: "X", code: "KeyX", text: "X", unmodifiedText: "x", modifiers: 8,
    })
    expect(keySequence("Tab")).not.toHaveProperty("text")
    expect(keySequence("F12")).toMatchObject({ key: "F12", code: "F12", virtualKeyCode: 123 })
  })

  test("ambiguous or unknown keyboard targets fail closed", () => {
    for (const key of ["", "Ctrl", "Ctrl+A+B", "Ctrl++", "MadeUp", "Ctrl+Alt"]) {
      expect(() => keySequence(key)).toThrow()
    }
  })
})
