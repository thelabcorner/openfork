// Typed contract for the desktop clipboard host.
//
// This module is intentionally free of Electron, native addon, filesystem and
// logging imports. Clipboard text is treated as untrusted external data:
// results may carry the caller-requested snapshot, receipts and errors never
// carry payload bytes.

export const DEFAULT_READ_MAX_BYTES = 16 * 1024
export const HARD_MAX_BYTES = 64 * 1024
export const OPERATION_TTL_MS = 10 * 60_000
export const REVISION_TTL_MS = 5 * 60_000
export const MAX_OPERATIONS = 512
export const MAX_REVISIONS = 512

const MAX_BINDING_FIELD_LENGTH = 512
const MAX_OPERATION_ID_LENGTH = 256

export type ClipboardAction = "read" | "write"

export type ClipboardErrorCode =
  | "NO_DESKTOP"
  | "CLIPBOARD_DENIED"
  | "CLIPBOARD_CHANGED"
  | "CLIPBOARD_BUSY"
  | "NON_TEXT"
  | "TOO_LARGE"
  | "EMPTY_CLIPBOARD"
  | "INVALID_ARGUMENT"
  | "INVALID_UNICODE"
  | "WRONG_BINDING"
  | "STALE_REVISION"
  | "RICH_OVERWRITE_DENIED"
  | "PARTIAL_WRITE"
  | "OUTCOME_UNKNOWN"
  | "OPERATION_NOT_FOUND"
  | "OPERATION_CONFLICT"
  | "HOST_FAILED"
  | "CONDITIONAL_WRITE_UNSUPPORTED"

const ERROR_MESSAGES: Record<ClipboardErrorCode, string> = {
  NO_DESKTOP: "No authorized desktop clipboard host is connected.",
  CLIPBOARD_DENIED: "The clipboard operation was denied.",
  CLIPBOARD_CHANGED: "The clipboard changed after the revision was observed.",
  CLIPBOARD_BUSY: "The clipboard is busy; it was not replaced.",
  NON_TEXT: "The clipboard item is not plain text.",
  TOO_LARGE: "The clipboard text exceeds the allowed byte limit.",
  EMPTY_CLIPBOARD: "The clipboard does not contain text.",
  INVALID_ARGUMENT: "The clipboard request arguments are invalid.",
  INVALID_UNICODE: "The clipboard text is not valid UTF-16.",
  WRONG_BINDING: "The clipboard request is not bound to this desktop.",
  STALE_REVISION: "The clipboard revision is stale or not bound to this desktop.",
  RICH_OVERWRITE_DENIED: "Replacing the existing non-text clipboard item requires separate approval.",
  PARTIAL_WRITE: "The clipboard was emptied but the new text was not committed.",
  OUTCOME_UNKNOWN: "The clipboard write outcome is unknown; it will not be replayed automatically.",
  OPERATION_NOT_FOUND: "No clipboard operation receipt is available for this binding.",
  OPERATION_CONFLICT: "This clipboard operation ID was already used for a different request.",
  HOST_FAILED: "The desktop clipboard host failed before committing.",
  CONDITIONAL_WRITE_UNSUPPORTED: "This desktop adapter cannot verify a compare-and-replace clipboard write.",
}

export class ClipboardError extends Error {
  readonly code: ClipboardErrorCode
  readonly retryable: boolean
  readonly operationID?: string
  readonly byteCount?: number

  constructor(
    code: ClipboardErrorCode,
    extra?: { readonly retryable?: boolean; readonly operationID?: string; readonly byteCount?: number },
  ) {
    super(ERROR_MESSAGES[code])
    this.name = "ClipboardError"
    this.code = code
    this.retryable = extra?.retryable ?? false
    if (extra?.operationID !== undefined) this.operationID = extra.operationID
    if (extra?.byteCount !== undefined) this.byteCount = extra.byteCount
  }
}

export const clipboardError = (
  code: ClipboardErrorCode,
  extra?: { readonly retryable?: boolean; readonly operationID?: string; readonly byteCount?: number },
) => new ClipboardError(code, extra)

/**
 * Identity of the exact interactive desktop a caller is bound to.
 *
 * Trusted main-process code must construct this from the authenticated
 * interactive OS user/session and connection generation. Never accept a
 * renderer-supplied object as authority for clipboard access.
 */
export interface ClipboardBinding {
  readonly principalID: string
  readonly desktopID: string
  readonly osUserID: string
  readonly osSessionID: string
  readonly generation: string
}

export type ClipboardOperationStatus =
  | "not_dispatched"
  | "committed"
  | "failed_before_commit"
  | "partial_write"
  | "outcome_unknown"

export interface ClipboardReadResult {
  readonly kind: "read"
  readonly operationID: string
  readonly text: string
  readonly byteCount: number
  readonly revision: string
  readonly principalID: string
  readonly desktopID: string
  readonly osUserID: string
  readonly osSessionID: string
  readonly generation: string
  readonly observedAt: number
  readonly trust: "untrusted-external-data"
}

export interface ClipboardWriteResult {
  readonly kind: "write"
  readonly operationID: string
  readonly outcome: "committed"
  readonly byteCount: number
  readonly revision: string | null
  readonly principalID: string
  readonly desktopID: string
  readonly osUserID: string
  readonly osSessionID: string
  readonly generation: string
  readonly committedAt: number
}

export interface ClipboardReadiness {
  readonly kind: "readiness"
  readonly ready: boolean
  readonly read: boolean
  readonly write: boolean
  readonly reason: "NO_DESKTOP" | "CLIPBOARD_DENIED" | "HOST_UNAVAILABLE" | null
}

export interface ClipboardReceipt {
  readonly kind: "receipt"
  readonly operationID: string
  readonly action: ClipboardAction
  readonly status: ClipboardOperationStatus
  readonly byteCount: number | null
  readonly revision: string | null
  readonly principalID: string
  readonly desktopID: string
  readonly osUserID: string
  readonly osSessionID: string
  readonly generation: string
  readonly createdAt: number
  readonly updatedAt: number
}

export type ClipboardStatus = ClipboardReadiness | ClipboardReceipt

export interface ReadTextInput {
  readonly binding: ClipboardBinding
  readonly maxBytes?: number
}

export interface WriteTextInput {
  readonly binding: ClipboardBinding
  readonly text: string
  readonly expectedRevision?: string
  readonly allowRichOverwrite?: boolean
  /** Retry/reconcile key. Lost-ACK retries must reuse the same value. */
  readonly operationID?: string
}

export interface ClipboardService {
  readonly status: (binding: ClipboardBinding, operationID?: string) => Promise<ClipboardStatus>
  readonly readText: (input: ReadTextInput) => Promise<ClipboardReadResult>
  /** Desktop-host internal: mint a scoped opaque token from an approved OS sequence. */
  readonly pinRevision: (binding: ClipboardBinding, hostRevision: string) => Promise<string>
  readonly writeText: (input: WriteTextInput) => Promise<ClipboardWriteResult>
}

// --- backend wire shapes (desktop-private, not the sidecar API) ----------------

export type ClipboardAuthenticateResult =
  | { readonly ok: true; readonly binding: ClipboardBinding }
  | { readonly ok: false; readonly reason: "unavailable" | "denied" | "mismatch" }

export interface ClipboardBackendReadiness {
  readonly ready: boolean
  readonly read: boolean
  readonly write: boolean
  readonly reason?: "unavailable" | "denied"
}

export type ClipboardBackendReadResult =
  | { readonly kind: "text"; readonly text: string; readonly byteCount: number; readonly revision: string }
  | { readonly kind: "empty" }
  | { readonly kind: "non-text" }
  | { readonly kind: "oversized"; readonly byteCount: number }
  | { readonly kind: "unavailable" }
  | { readonly kind: "denied" }

export type ClipboardBackendReplaceResult =
  | { readonly kind: "committed"; readonly revision: string | null }
  | { readonly kind: "partial" }
  | { readonly kind: "changed" }
  | { readonly kind: "busy" }
  | { readonly kind: "denied" }
  | { readonly kind: "rich-overwrite-required" }
  | { readonly kind: "non-text" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "failed-before-commit" }
  | { readonly kind: "unknown" }
  | { readonly kind: "unsupported-conditional-write" }

export interface ClipboardBackend {
  readonly authenticate: (binding: ClipboardBinding) => Promise<ClipboardAuthenticateResult>
  readonly readiness: (binding: ClipboardBinding) => Promise<ClipboardBackendReadiness>
  /** Optional backend observation, called only after a visible write approval. */
  readonly currentRevision?: (binding: ClipboardBinding) => Promise<string | null>
  readonly readText: (input: {
    readonly binding: ClipboardBinding
    readonly maxBytes: number
  }) => Promise<ClipboardBackendReadResult>
  readonly replaceText: (input: {
    readonly binding: ClipboardBinding
    readonly text: string
    readonly expectedRevision: string | null
    readonly allowRichOverwrite: boolean
    readonly operationID: string
  }) => Promise<ClipboardBackendReplaceResult>
}

// --- validation ---------------------------------------------------------------

export const utf8ByteLength = (text: string) => new TextEncoder().encode(text).byteLength

/** Well-formed UTF-16: no lone high/low surrogates and no reversed pairs. */
export const isWellFormedUtf16 = (text: string) => {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

const isBoundField = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_BINDING_FIELD_LENGTH

export const isClipboardBinding = (value: unknown): value is ClipboardBinding => {
  if (typeof value !== "object" || value === null) return false
  if (
    !("principalID" in value) ||
    !("desktopID" in value) ||
    !("osUserID" in value) ||
    !("osSessionID" in value) ||
    !("generation" in value)
  ) {
    return false
  }
  return (
    isBoundField(value.principalID) &&
    isBoundField(value.desktopID) &&
    isBoundField(value.osUserID) &&
    isBoundField(value.osSessionID) &&
    isBoundField(value.generation)
  )
}

export const assertClipboardBinding = (value: unknown): ClipboardBinding => {
  if (!isClipboardBinding(value)) throw clipboardError("INVALID_ARGUMENT")
  return value
}

export const assertOperationID = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_OPERATION_ID_LENGTH) {
    throw clipboardError("INVALID_ARGUMENT")
  }
  return value
}

export const validateMaxBytes = (maxBytes: number | undefined): number => {
  const value = maxBytes ?? DEFAULT_READ_MAX_BYTES
  if (!Number.isInteger(value) || value < 1 || value > HARD_MAX_BYTES) {
    throw clipboardError("INVALID_ARGUMENT")
  }
  return value
}

export const validateWriteText = (text: string): { readonly byteCount: number } => {
  if (typeof text !== "string" || text.length === 0) throw clipboardError("INVALID_ARGUMENT")
  if (text.includes("\0")) throw clipboardError("INVALID_ARGUMENT")
  if (!isWellFormedUtf16(text)) throw clipboardError("INVALID_UNICODE")
  // UTF-8 bytes are never fewer than UTF-16 code units for well-formed text.
  // Reject an obviously unbounded input before encoding it.
  if (text.length > HARD_MAX_BYTES) throw clipboardError("TOO_LARGE")
  const byteCount = utf8ByteLength(text)
  if (byteCount < 1) throw clipboardError("INVALID_ARGUMENT")
  if (byteCount > HARD_MAX_BYTES) throw clipboardError("TOO_LARGE", { byteCount })
  return { byteCount }
}
