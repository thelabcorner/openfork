import {
  utf8ByteLength,
  type ClipboardBackend,
  type ClipboardBackendReadResult,
  type ClipboardBackendReadiness,
  type ClipboardBackendReplaceResult,
  type ClipboardBinding,
} from "./contracts"
import {
  loadWindowsClipboardNative,
  type WindowsClipboardNativePort,
  type WindowsClipboardNativeReadResult,
  type WindowsClipboardNativeReplaceResult,
} from "./win32-native"

export interface WindowsNativeBackendOptions {
  /**
   * Injection seam for tests or packaging probes. Defaults to the real addon
   * loader. The loader is only invoked when a backend method is called, so
   * module import stays cold.
   */
  readonly loadNative?: () => WindowsClipboardNativePort
}

type AdmitResult =
  | { readonly state: "ok"; readonly port: WindowsClipboardNativePort }
  | { readonly state: "mismatch" }
  | { readonly state: "unavailable" }

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0

const mapRead = (result: WindowsClipboardNativeReadResult, maxBytes: number): ClipboardBackendReadResult => {
  if (result.status === "text") {
    if (typeof result.text !== "string" || typeof result.revision !== "string") return { kind: "unavailable" }
    const byteCount =
      typeof result.byteCount === "number" && Number.isFinite(result.byteCount)
        ? result.byteCount
        : utf8ByteLength(result.text)
    return { kind: "text", text: result.text, byteCount, revision: result.revision }
  }
  if (result.status === "oversized") {
    const byteCount =
      typeof result.byteCount === "number" && Number.isFinite(result.byteCount) ? result.byteCount : maxBytes
    return { kind: "oversized", byteCount }
  }
  // A read that loses the clipboard lock after the bounded native retry is not
  // a successful empty item; report the truthful backend-level unavailability.
  if (result.status === "busy") return { kind: "unavailable" }
  if (result.status === "empty") return { kind: "empty" }
  if (result.status === "non-text") return { kind: "non-text" }
  return { kind: "unavailable" }
}

const mapReplace = (result: WindowsClipboardNativeReplaceResult): ClipboardBackendReplaceResult => {
  if (result.status === "committed") {
    return { kind: "committed", revision: typeof result.revision === "string" ? result.revision : null }
  }
  if (result.status === "partial") return { kind: "partial" }
  if (result.status === "changed") return { kind: "changed" }
  if (result.status === "busy") return { kind: "busy" }
  if (result.status === "rich-overwrite-required") return { kind: "rich-overwrite-required" }
  if (result.status === "non-text") return { kind: "non-text" }
  if (result.status === "failed-before-commit") return { kind: "failed-before-commit" }
  if (result.status === "unavailable") return { kind: "unavailable" }
  return { kind: "unknown" }
}

/**
 * Real Windows backend built on the native OpenClipboard ownership window.
 *
 * `replaceText` calls the addon exactly once, and the addon checks the opaque
 * host revision inside the same OpenClipboard ownership window before staging
 * or emptying anything. This is NOT Electron `clipboard.writeText` and must not
 * be described as such: Electron offers no expected-revision precondition.
 *
 * Binding verification compares `osUserID`/`osSessionID` against the current
 * Windows token SID and session resolved by the addon. Host/broker code must
 * populate those binding fields from `identity()` (or an equivalent trusted
 * source), never from renderer input.
 */
export const createWindowsNativeBackend = (options?: WindowsNativeBackendOptions): ClipboardBackend => {
  const loadNative = options?.loadNative ?? loadWindowsClipboardNative
  let port: WindowsClipboardNativePort | undefined

  const getPort = (): WindowsClipboardNativePort => {
    port ??= loadNative()
    return port
  }

  const admit = (binding: ClipboardBinding): AdmitResult => {
    let native: WindowsClipboardNativePort
    try {
      native = getPort()
    } catch {
      return { state: "unavailable" }
    }

    let identity
    try {
      identity = native.identity()
    } catch {
      return { state: "unavailable" }
    }
    if (!identity || identity.ok !== true) return { state: "unavailable" }
    if (!isNonEmptyString(identity.userSID) || !isNonEmptyString(identity.sessionId)) {
      return { state: "unavailable" }
    }
    if (identity.userSID !== binding.osUserID || identity.sessionId !== binding.osSessionID) {
      return { state: "mismatch" }
    }
    return { state: "ok", port: native }
  }

  return {
    authenticate: async (binding) => {
      const admitted = admit(binding)
      if (admitted.state === "ok") return { ok: true, binding }
      if (admitted.state === "mismatch") return { ok: false, reason: "mismatch" }
      return { ok: false, reason: "unavailable" }
    },

    readiness: async (binding): Promise<ClipboardBackendReadiness> => {
      const admitted = admit(binding)
      if (admitted.state !== "ok") {
        return {
          ready: false,
          read: false,
          write: false,
          reason: admitted.state === "mismatch" ? "denied" : "unavailable",
        }
      }
      try {
        // Readiness never opens the clipboard or probes formats.
        const result = admitted.port.readiness()
        return { ready: result.ready === true, read: result.read === true, write: result.write === true }
      } catch {
        return { ready: false, read: false, write: false, reason: "unavailable" }
      }
    },

    currentRevision: async (binding): Promise<string | null> => {
      const admitted = admit(binding)
      if (admitted.state !== "ok") return null
      try {
        const revision = admitted.port.currentRevision()
        return isNonEmptyString(revision) ? revision : null
      } catch {
        return null
      }
    },

    readText: async ({ binding, maxBytes }): Promise<ClipboardBackendReadResult> => {
      const admitted = admit(binding)
      if (admitted.state === "mismatch") return { kind: "denied" }
      if (admitted.state === "unavailable") return { kind: "unavailable" }
      try {
        return mapRead(admitted.port.readText(maxBytes), maxBytes)
      } catch {
        return { kind: "unavailable" }
      }
    },

    replaceText: async ({ binding, text, expectedRevision, allowRichOverwrite, operationID }) => {
      const admitted = admit(binding)
      if (admitted.state === "mismatch") return { kind: "denied" }
      if (admitted.state === "unavailable") return { kind: "unavailable" }
      try {
        // One native call: compare, stage, empty and set happen under the same
        // OpenClipboard ownership window inside the addon.
        return mapReplace(
          admitted.port.replaceText({
            text,
            expectedRevision,
            allowRichOverwrite,
            operationID,
          }),
        )
      } catch {
        // The call crossed the native dispatch boundary. Never claim the old
        // clipboard is intact and never mark this as retryable.
        return { kind: "unknown" }
      }
    },
  }
}
