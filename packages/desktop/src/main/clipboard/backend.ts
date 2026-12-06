import {
  utf8ByteLength,
  type ClipboardBackend,
  type ClipboardBackendReadResult,
  type ClipboardBackendReadiness,
  type ClipboardBackendReplaceResult,
  type ClipboardBinding,
} from "./contracts"

export { createWindowsNativeBackend } from "./win32-backend"
export type { WindowsNativeBackendOptions } from "./win32-backend"
export type {
  WindowsClipboardNativePort,
  WindowsClipboardNativeReadResult,
  WindowsClipboardNativeReplaceResult,
} from "./win32-native"

/**
 * Fail-closed backend used when no interactive desktop adapter exists.
 * Readiness, reads and writes all report unavailable; nothing is fabricated.
 */
export const createUnavailableBackend = (reason: "unavailable" | "denied" = "unavailable"): ClipboardBackend => {
  const unavailable = reason === "denied" ? "denied" : "unavailable"
  return {
    authenticate: async () => ({ ok: false, reason: unavailable }),
    readiness: async (): Promise<ClipboardBackendReadiness> => ({
      ready: false,
      read: false,
      write: false,
      reason: unavailable,
    }),
    readText: async (): Promise<ClipboardBackendReadResult> => ({ kind: unavailable }),
    replaceText: async (): Promise<ClipboardBackendReplaceResult> => ({ kind: unavailable }),
  }
}

/**
 * Minimal port for an Electron main-process adapter.
 *
 * The port is injected rather than importing Electron here so this contract
 * stays unit-testable and the native call is owned by one explicit caller.
 * `authorize` MUST verify the requesting binding against the actual
 * interactive OS user/session and connection generation. The adapter does not
 * own that verification.
 */
export interface ReadOnlyClipboardPort {
  readonly authorize: (binding: ClipboardBinding) => boolean
  readonly availableFormats: () => readonly string[]
  readonly readText: () => string
  /**
   * Optional host revision marker. This is NOT a compare-and-swap token: the
   * read-only backend never writes, so a revision cannot authorize replacement.
   */
  readonly revision?: () => string
}

const isPlainTextFormat = (format: string) => format.toLowerCase().replace(/\s+/g, "").startsWith("text/plain")

/**
 * Read-only adapter boundary for Electron's clipboard API.
 *
 * Electron `clipboard.writeText` has no atomic expected-revision precondition,
 * no verified/partial commit result, and no ownership-window compare-and-swap.
 * Therefore this adapter advertises `write:false` and every replacement returns
 * `unsupported-conditional-write`. It never empties or mutates the clipboard.
 *
 * A real Win32 backend lives in `win32-backend.ts` + `native/clipboard/` and
 * implements one documented ownership window (OpenClipboard / EmptyClipboard /
 * SetClipboardData, with the revision precondition checked while holding
 * ownership). It is opt-in through `createWindowsNativeBackend()` or the
 * `windowsNative` factory passed to `createDefaultBackend`, so no native code
 * loads merely because this module is imported.
 */
export const createReadOnlyBackend = (port: ReadOnlyClipboardPort): ClipboardBackend => {
  const revision = () => port.revision?.() ?? "read-only-no-sequence"
  return {
    authenticate: async (binding) => (port.authorize(binding) ? { ok: true, binding } : { ok: false, reason: "denied" }),
    readiness: async (binding) => {
      if (!port.authorize(binding)) return { ready: false, read: false, write: false, reason: "denied" }
      return { ready: true, read: true, write: false }
    },
    readText: async ({ binding, maxBytes }) => {
      if (!port.authorize(binding)) return { kind: "denied" }
      const formats = port.availableFormats()
      if (formats.length === 0) return { kind: "empty" }
      // Never decode HTML/RTF/files/custom formats to guess at text.
      if (!formats.some(isPlainTextFormat)) return { kind: "non-text" }
      const text = port.readText()
      const byteCount = utf8ByteLength(text)
      if (byteCount > maxBytes) return { kind: "oversized", byteCount }
      return { kind: "text", text, byteCount, revision: revision() }
    },
    replaceText: async () => ({ kind: "unsupported-conditional-write" }),
  }
}

/**
 * Resolves a backend for the current platform without pretending native CAS is
 * available. Callers that have an authenticated interactive desktop pass the
 * real Win32 ownership-window adapter via `windowsNative`. Without one, Windows
 * gets the truthful read-only boundary and other platforms fail closed. No
 * shell/PowerShell/OSC52/browser/cloud fallback is attempted.
 */
export interface DefaultClipboardBackendInput {
  readonly platform: string
  readonly windows?: ClipboardBackend
  readonly electronReadOnlyPort?: ReadOnlyClipboardPort
  /**
   * Explicit opt-in for the real Win32 ownership-window adapter. Kept as a
   * factory so merely constructing the default backend does not load native
   * code. Host/broker code should pass `() => createWindowsNativeBackend()`
   * after it has an authenticated interactive desktop binding.
   */
  readonly windowsNative?: () => ClipboardBackend
}

export const createDefaultBackend = (input: DefaultClipboardBackendInput): ClipboardBackend => {
  if (input.platform !== "win32") return createUnavailableBackend()
  if (input.windows) return input.windows
  if (input.windowsNative) return input.windowsNative()
  if (input.electronReadOnlyPort) return createReadOnlyBackend(input.electronReadOnlyPort)
  return createUnavailableBackend()
}
