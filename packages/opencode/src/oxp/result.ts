export interface Attachment {
  readonly kind: "file" | "resource"
  readonly handle: string
  readonly mediaType?: string
  readonly name?: string
  readonly bytes?: number
}

export interface MutationResult {
  readonly attempted: boolean
  readonly committed: boolean
}

export interface CapabilityResult {
  readonly title?: string
  readonly output: string
  readonly structured?: unknown
  readonly attachments?: readonly Attachment[]
  /** MCP unstructured media content; intentionally absent from structured results. */
  readonly mediaContent?: readonly (
    | { readonly type: "image"; readonly data: string; readonly mimeType: string }
    | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  )[]
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly mutation?: MutationResult
  /**
   * Internal transport completion hook. OXP server runs this only after the
   * enclosing HTTP response finishes; toolResult() never serializes it.
   */
  readonly afterResponse?: () => void | Promise<void>
}

export interface ErrorProjection {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly metadata?: Readonly<Record<string, string | number | boolean>>
}

const retryable = new Set([
  "OXP_BUSY",
  "OXP_TIMEOUT",
  "OXP_DEPENDENCY_UNAVAILABLE",
  "OXP_INTEGRATION_OFFLINE",
])

export function projectError(error: import("./error").OxpError.Error): ErrorProjection {
  return Object.freeze({
    code: error._tag,
    message: error.message,
    retryable: retryable.has(error._tag) || (
      error._tag === "OXP_HISTORY_UNAVAILABLE" &&
      error.metadata?.dispatchAttempted === false &&
      error.metadata?.transientContention === true
    ),
    ...(error.metadata ? { metadata: error.metadata } : {}),
  })
}

export * as OxpResult from "./result"
