/**
 * Browser-safe Chrome DevTools input encoding shared by Desktop webview and
 * Chrome extension lanes. Pure functions: no browser/Node/Electron authority.
 * CDP modifier flags: Alt=1, Ctrl=2, Meta=4, Shift=8.
 */
export type BrowserModifier = "alt" | "ctrl" | "meta" | "shift"

export const modifierMask = (modifiers: readonly string[] | undefined): number => {
  let mask = 0
  for (const name of modifiers ?? []) {
    switch (name.toLowerCase()) {
      case "alt":
      case "option":
        mask |= 1
        break
      case "ctrl":
      case "control":
        mask |= 2
        break
      case "meta":
      case "cmd":
      case "command":
      case "win":
        mask |= 4
        break
      case "shift":
        mask |= 8
        break
      default:
        throw new Error(`Unsupported browser modifier: ${name}`)
    }
  }
  return mask
}

export interface CdpKeySequence {
  key: string
  code: string
  virtualKeyCode: number
  modifiers: number
  /** CDP uses text on keyDown to deliver printable, unmodified characters. */
  text?: string
  unmodifiedText?: string
}

const KEY_SEQUENCES: Record<string, { key: string; code: string; virtualKeyCode: number }> = {
  enter: { key: "Enter", code: "Enter", virtualKeyCode: 13 },
  return: { key: "Enter", code: "Enter", virtualKeyCode: 13 },
  tab: { key: "Tab", code: "Tab", virtualKeyCode: 9 },
  escape: { key: "Escape", code: "Escape", virtualKeyCode: 27 },
  esc: { key: "Escape", code: "Escape", virtualKeyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", virtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", virtualKeyCode: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", virtualKeyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", virtualKeyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", virtualKeyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", virtualKeyCode: 39 },
  home: { key: "Home", code: "Home", virtualKeyCode: 36 },
  end: { key: "End", code: "End", virtualKeyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", virtualKeyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", virtualKeyCode: 34 },
  space: { key: " ", code: "Space", virtualKeyCode: 32 },
  " ": { key: " ", code: "Space", virtualKeyCode: 32 },
}

for (let index = 1; index <= 12; index++) {
  KEY_SEQUENCES[`f${index}`] = { key: `F${index}`, code: `F${index}`, virtualKeyCode: 111 + index }
}

const PUNCTUATION: Record<string, { code: string; virtualKeyCode: number }> = {
  "-": { code: "Minus", virtualKeyCode: 189 },
  "=": { code: "Equal", virtualKeyCode: 187 },
  "[": { code: "BracketLeft", virtualKeyCode: 219 },
  "]": { code: "BracketRight", virtualKeyCode: 221 },
  "\\": { code: "Backslash", virtualKeyCode: 220 },
  ";": { code: "Semicolon", virtualKeyCode: 186 },
  "'": { code: "Quote", virtualKeyCode: 222 },
  ",": { code: "Comma", virtualKeyCode: 188 },
  ".": { code: "Period", virtualKeyCode: 190 },
  "/": { code: "Slash", virtualKeyCode: 191 },
  "`": { code: "Backquote", virtualKeyCode: 192 },
}

export const keySequence = (raw: string): CdpKeySequence => {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("Browser key must be nonempty")
  const parts = raw.split("+").map((part) => part.trim())
  if (parts.some((part) => !part)) throw new Error("Ambiguous browser key combination")
  let modifiers = 0
  const keys: string[] = []
  for (const part of parts) {
    if (/^(alt|option|ctrl|control|meta|cmd|command|win|shift)$/i.test(part)) {
      modifiers |= modifierMask([part])
    } else {
      keys.push(part)
    }
  }
  if (keys.length !== 1) throw new Error("Browser key combination requires exactly one non-modifier key")
  const base = keys[0]!
  const shifted = (modifiers & 8) !== 0
  const known = KEY_SEQUENCES[base.toLowerCase()]
  let key: string
  let code: string
  let virtualKeyCode: number
  if (known) {
    ;({ key, code, virtualKeyCode } = known)
  } else if (/^[a-z]$/i.test(base)) {
    const upper = base.toUpperCase()
    key = shifted ? upper : base.toLowerCase()
    code = `Key${upper}`
    virtualKeyCode = upper.charCodeAt(0)
  } else if (/^[0-9]$/.test(base)) {
    key = base
    code = `Digit${base}`
    virtualKeyCode = base.charCodeAt(0)
  } else if (PUNCTUATION[base]) {
    key = base
    ;({ code, virtualKeyCode } = PUNCTUATION[base]!)
  } else {
    throw new Error(`Unsupported browser key: ${base}`)
  }
  const printable = key.length === 1 && (modifiers & 7) === 0
  return {
    key,
    code,
    virtualKeyCode,
    modifiers,
    ...(printable ? { text: key, unmodifiedText: base } : {}),
  }
}

export const modifierNames = (bitmask: number): BrowserModifier[] => {
  const names: BrowserModifier[] = []
  if (bitmask & 1) names.push("alt")
  if (bitmask & 2) names.push("ctrl")
  if (bitmask & 4) names.push("meta")
  if (bitmask & 8) names.push("shift")
  return names
}
