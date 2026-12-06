import { Clock, Context, Effect, Layer, Schema, Semaphore, SynchronizedRef } from "effect"

export const DEFAULT_READ_MAX_BYTES = 16 * 1024
export const HARD_MAX_BYTES = 64 * 1024
export const CONSENT_TTL_MS = 60_000
export const REVISION_TTL_MS = 5 * 60_000
export const RECEIPT_TTL_MS = 10 * 60_000
export const MAX_CONSENTS = 256
export const MAX_REVISIONS = 512
export const MAX_OPERATIONS = 512

export const PrincipalID = Schema.String.pipe(Schema.brand("ClipboardPrincipalID"))
export type PrincipalID = Schema.Schema.Type<typeof PrincipalID>

export const DesktopID = Schema.String.pipe(Schema.brand("ClipboardDesktopID"))
export type DesktopID = Schema.Schema.Type<typeof DesktopID>

export const OsUserID = Schema.String.pipe(Schema.brand("ClipboardOsUserID"))
export type OsUserID = Schema.Schema.Type<typeof OsUserID>

export const OsSessionID = Schema.String.pipe(Schema.brand("ClipboardOsSessionID"))
export type OsSessionID = Schema.Schema.Type<typeof OsSessionID>

export const ConnectionGeneration = Schema.String.pipe(Schema.brand("ClipboardConnectionGeneration"))
export type ConnectionGeneration = Schema.Schema.Type<typeof ConnectionGeneration>

export const ConsentID = Schema.String.pipe(Schema.brand("ClipboardConsentID"))
export type ConsentID = Schema.Schema.Type<typeof ConsentID>

export const RevisionID = Schema.String.pipe(Schema.brand("ClipboardRevisionID"))
export type RevisionID = Schema.Schema.Type<typeof RevisionID>

export const OperationID = Schema.String.pipe(Schema.brand("ClipboardOperationID"))
export type OperationID = Schema.Schema.Type<typeof OperationID>

export const ClipboardAction = Schema.Literals(["read", "write"])
export type ClipboardAction = Schema.Schema.Type<typeof ClipboardAction>

export class DesktopBinding extends Schema.Class<DesktopBinding>("ClipboardDesktopBinding")({
  principalID: PrincipalID,
  desktopID: DesktopID,
  osUserID: OsUserID,
  osSessionID: OsSessionID,
  generation: ConnectionGeneration,
}) {}

export const ClipboardErrorCode = Schema.Literals([
  "NO_DESKTOP",
  "CLIPBOARD_DENIED",
  "CLIPBOARD_CHANGED",
  "CLIPBOARD_BUSY",
  "NON_TEXT",
  "TOO_LARGE",
  "EMPTY_CLIPBOARD",
  "INVALID_ARGUMENT",
  "INVALID_UNICODE",
  "CONSENT_REQUIRED",
  "CONSENT_EXPIRED",
  "CONSENT_REVOKED",
  "CONSENT_USED",
  "WRONG_ACTION",
  "WRONG_BINDING",
  "STALE_REVISION",
  "RICH_OVERWRITE_DENIED",
  "PARTIAL_WRITE",
  "OUTCOME_UNKNOWN",
  "OPERATION_NOT_FOUND",
  "HOST_FAILED",
])
export type ClipboardErrorCode = Schema.Schema.Type<typeof ClipboardErrorCode>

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
  CONSENT_REQUIRED: "A matching one-use clipboard consent is required.",
  CONSENT_EXPIRED: "The clipboard consent expired.",
  CONSENT_REVOKED: "The clipboard consent was revoked.",
  CONSENT_USED: "The clipboard consent was already used.",
  WRONG_ACTION: "The clipboard consent is not scoped to this action.",
  WRONG_BINDING: "The clipboard consent is not bound to this desktop.",
  STALE_REVISION: "The clipboard revision is stale or not bound to this desktop.",
  RICH_OVERWRITE_DENIED: "Replacing the existing non-text clipboard item requires separate approval.",
  PARTIAL_WRITE: "The clipboard was emptied but the new text was not committed.",
  OUTCOME_UNKNOWN: "The clipboard write outcome is unknown; it will not be replayed automatically.",
  OPERATION_NOT_FOUND: "No clipboard operation receipt is available for this binding.",
  HOST_FAILED: "The desktop clipboard host failed before committing.",
}

export class ClipboardError extends Schema.TaggedErrorClass<ClipboardError>()("ClipboardError", {
  code: ClipboardErrorCode,
  message: Schema.String,
  operationID: Schema.optional(OperationID),
  byteCount: Schema.optional(Schema.Int),
  retryable: Schema.Boolean,
}) {}

const clipboardError = (
  code: ClipboardErrorCode,
  extra?: { readonly operationID?: OperationID; readonly byteCount?: number; readonly retryable?: boolean },
) =>
  new ClipboardError({
    code,
    message: ERROR_MESSAGES[code],
    retryable: extra?.retryable ?? false,
    ...(extra?.operationID ? { operationID: extra.operationID } : {}),
    ...(extra?.byteCount !== undefined ? { byteCount: extra.byteCount } : {}),
  })

type Decision<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: ClipboardError }

const decide = <A>(decision: Decision<A>): Effect.Effect<A, ClipboardError> =>
  decision.ok ? Effect.succeed(decision.value) : Effect.fail(decision.error)

export const AuthorizeRequest = Schema.Struct({
  binding: DesktopBinding,
  action: ClipboardAction,
  expectedRevision: Schema.optional(RevisionID),
  allowRichOverwrite: Schema.optional(Schema.Boolean),
})
export type AuthorizeRequest = Schema.Schema.Type<typeof AuthorizeRequest>

export const RevokeRequest = Schema.Struct({
  binding: DesktopBinding,
  consentID: ConsentID,
})
export type RevokeRequest = Schema.Schema.Type<typeof RevokeRequest>

export const ReadTextRequest = Schema.Struct({
  binding: DesktopBinding,
  consentID: ConsentID,
  maxBytes: Schema.optional(Schema.Int),
})
export type ReadTextRequest = Schema.Schema.Type<typeof ReadTextRequest>

export const WriteTextRequest = Schema.Struct({
  binding: DesktopBinding,
  consentID: ConsentID,
  text: Schema.String,
  expectedRevision: Schema.optional(RevisionID),
})
export type WriteTextRequest = Schema.Schema.Type<typeof WriteTextRequest>

export const StatusRequest = Schema.Struct({
  binding: DesktopBinding,
  operationID: Schema.optional(OperationID),
})
export type StatusRequest = Schema.Schema.Type<typeof StatusRequest>

export class ConsentGrant extends Schema.Class<ConsentGrant>("ClipboardConsentGrant")({
  consentID: ConsentID,
  action: ClipboardAction,
  expectedRevision: Schema.NullOr(RevisionID),
  richOverwriteApproved: Schema.Boolean,
  expiresAt: Schema.Int,
}) {}

export class ReadTextResult extends Schema.Class<ReadTextResult>("ClipboardReadTextResult")({
  operationID: OperationID,
  text: Schema.String,
  byteCount: Schema.Int,
  revision: RevisionID,
  principalID: PrincipalID,
  desktopID: DesktopID,
  osUserID: OsUserID,
  osSessionID: OsSessionID,
  generation: ConnectionGeneration,
  observedAt: Schema.Int,
  trust: Schema.Literal("untrusted-external-data"),
}) {}

export class WriteTextResult extends Schema.Class<WriteTextResult>("ClipboardWriteTextResult")({
  operationID: OperationID,
  outcome: Schema.Literal("committed"),
  byteCount: Schema.Int,
  revision: Schema.NullOr(RevisionID),
  principalID: PrincipalID,
  desktopID: DesktopID,
  osUserID: OsUserID,
  osSessionID: OsSessionID,
  generation: ConnectionGeneration,
  committedAt: Schema.Int,
}) {}

export const OperationStatus = Schema.Literals([
  "not_dispatched",
  "committed",
  "failed_before_commit",
  "partial_write",
  "outcome_unknown",
])
export type OperationStatus = Schema.Schema.Type<typeof OperationStatus>

export class OperationReceipt extends Schema.Class<OperationReceipt>("ClipboardOperationReceipt")({
  operationID: OperationID,
  action: ClipboardAction,
  status: OperationStatus,
  byteCount: Schema.NullOr(Schema.Int),
  revision: Schema.NullOr(RevisionID),
  principalID: PrincipalID,
  desktopID: DesktopID,
  osUserID: OsUserID,
  osSessionID: OsSessionID,
  generation: ConnectionGeneration,
  createdAt: Schema.Int,
  updatedAt: Schema.Int,
}) {}

const ReadinessReason = Schema.Literals(["NO_DESKTOP", "CLIPBOARD_DENIED", "HOST_UNAVAILABLE"])
export type ReadinessReason = Schema.Schema.Type<typeof ReadinessReason>

export class Readiness extends Schema.Class<Readiness>("ClipboardReadiness")({
  ready: Schema.Boolean,
  read: Schema.Boolean,
  write: Schema.Boolean,
  reason: Schema.NullOr(ReadinessReason),
  desktopID: Schema.NullOr(DesktopID),
  osUserID: Schema.NullOr(OsUserID),
  osSessionID: Schema.NullOr(OsSessionID),
  generation: Schema.NullOr(ConnectionGeneration),
}) {}

export const StatusResult = Schema.Union([Readiness, OperationReceipt])
export type StatusResult = Schema.Schema.Type<typeof StatusResult>

export type HostAuthenticateResult =
  | { readonly ok: true; readonly binding: DesktopBinding }
  | { readonly ok: false; readonly reason: "unavailable" | "denied" | "mismatch" }

export type HostAuthorizeResult =
  | { readonly ok: true; readonly richOverwriteApproved: boolean }
  | { readonly ok: false; readonly reason: "unavailable" | "denied" }

export type HostReadinessResult = {
  readonly ready: boolean
  readonly read: boolean
  readonly write: boolean
  readonly reason?: "unavailable" | "denied"
}

export type HostReadResult =
  | { readonly kind: "text"; readonly text: string; readonly byteCount: number; readonly revision: string }
  | { readonly kind: "empty" }
  | { readonly kind: "non-text" }
  | { readonly kind: "oversized"; readonly byteCount: number }
  | { readonly kind: "failed" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "denied" }

export type HostReplaceResult =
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

export interface HostBackendShape {
  readonly authenticate: (binding: DesktopBinding) => Effect.Effect<HostAuthenticateResult>
  readonly authorize: (input: {
    readonly binding: DesktopBinding
    readonly action: ClipboardAction
    readonly expectedRevision: RevisionID | null
    readonly allowRichOverwrite: boolean
  }) => Effect.Effect<HostAuthorizeResult>
  readonly readiness: (binding: DesktopBinding) => Effect.Effect<HostReadinessResult>
  readonly readText: (input: {
    readonly binding: DesktopBinding
    readonly maxBytes: number
  }) => Effect.Effect<HostReadResult>
  readonly replaceText: (input: {
    readonly binding: DesktopBinding
    readonly text: string
    readonly expectedRevision: string | null
    readonly allowRichOverwrite: boolean
    readonly operationID: OperationID
  }) => Effect.Effect<HostReplaceResult>
}

export class HostBackend extends Context.Service<HostBackend, HostBackendShape>()("@opencode/ClipboardHostBackend") {}

export interface Interface {
  readonly authorize: (request: AuthorizeRequest) => Effect.Effect<ConsentGrant, ClipboardError>
  readonly revoke: (request: RevokeRequest) => Effect.Effect<void, ClipboardError>
  readonly readText: (request: ReadTextRequest) => Effect.Effect<ReadTextResult, ClipboardError>
  readonly writeText: (request: WriteTextRequest) => Effect.Effect<WriteTextResult, ClipboardError>
  readonly status: (request: StatusRequest) => Effect.Effect<StatusResult, ClipboardError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Clipboard") {}

type ConsentState = {
  readonly id: ConsentID
  readonly binding: DesktopBinding
  readonly action: ClipboardAction
  readonly expectedRevision: RevisionID | null
  readonly richOverwriteApproved: boolean
  readonly expiresAt: number
  used: boolean
  revoked: boolean
}

type RevisionState = {
  readonly id: RevisionID
  readonly binding: DesktopBinding
  readonly hostRevision: string
  readonly createdAt: number
}

type OperationState = {
  readonly id: OperationID
  readonly binding: DesktopBinding
  readonly action: ClipboardAction
  status: OperationStatus
  byteCount: number | null
  revision: RevisionID | null
  readonly createdAt: number
  updatedAt: number
}

class BoundedTable<K, V> {
  private readonly entries = new Map<K, { readonly value: V; readonly expiresAt: number }>()

  constructor(
    private readonly max: number,
    private readonly ttlMs: number,
  ) {}

  get(key: K, now: number): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= now) {
      this.entries.delete(key)
      return undefined
    }
    return entry.value
  }

  peek(key: K): V | undefined {
    return this.entries.get(key)?.value
  }

  set(key: K, value: V, now: number) {
    this.entries.delete(key)
    this.entries.set(key, { value, expiresAt: now + this.ttlMs })
    this.evict(now)
  }

  delete(key: K) {
    return this.entries.delete(key)
  }

  private evict(now: number) {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key)
    }
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next()
      if (oldest.done) return
      this.entries.delete(oldest.value)
    }
  }
}

type State = {
  readonly consents: BoundedTable<ConsentID, ConsentState>
  readonly revisions: BoundedTable<RevisionID, RevisionState>
  readonly operations: BoundedTable<OperationID, OperationState>
}

const sameBinding = (left: DesktopBinding, right: DesktopBinding) =>
  left.principalID === right.principalID &&
  left.desktopID === right.desktopID &&
  left.osUserID === right.osUserID &&
  left.osSessionID === right.osSessionID &&
  left.generation === right.generation

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength

const newToken = () => crypto.randomUUID()

const isWellFormedUtf16 = (text: string) => {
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

const validateText = (text: string): Decision<{ readonly byteCount: number }> => {
  if (text.length === 0) return { ok: false, error: clipboardError("INVALID_ARGUMENT") }
  if (text.includes("\0")) return { ok: false, error: clipboardError("INVALID_ARGUMENT") }
  if (!isWellFormedUtf16(text)) return { ok: false, error: clipboardError("INVALID_UNICODE") }
  const byteCount = utf8Bytes(text)
  if (byteCount < 1) return { ok: false, error: clipboardError("INVALID_ARGUMENT") }
  if (byteCount > HARD_MAX_BYTES) return { ok: false, error: clipboardError("TOO_LARGE", { byteCount }) }
  return { ok: true, value: { byteCount } }
}

const validateMaxBytes = (maxBytes: number | undefined): Decision<number> => {
  const value = maxBytes ?? DEFAULT_READ_MAX_BYTES
  if (!Number.isInteger(value) || value < 1) {
    return { ok: false, error: clipboardError("INVALID_ARGUMENT") }
  }
  if (value > HARD_MAX_BYTES) {
    return { ok: false, error: clipboardError("INVALID_ARGUMENT") }
  }
  return { ok: true, value }
}

const decideConsent = (
  state: State,
  input: {
    readonly consentID: ConsentID
    readonly binding: DesktopBinding
    readonly action: ClipboardAction
    readonly expectedRevision: RevisionID | null
  },
  now: number,
): Decision<ConsentState> => {
  const consent = state.consents.peek(input.consentID)
  if (!consent) return { ok: false, error: clipboardError("CONSENT_REQUIRED") }
  if (consent.revoked) return { ok: false, error: clipboardError("CONSENT_REVOKED") }
  if (consent.used) return { ok: false, error: clipboardError("CONSENT_USED") }
  if (consent.expiresAt <= now) return { ok: false, error: clipboardError("CONSENT_EXPIRED") }
  if (!sameBinding(consent.binding, input.binding)) return { ok: false, error: clipboardError("WRONG_BINDING") }
  if (consent.action !== input.action) return { ok: false, error: clipboardError("WRONG_ACTION") }
  if (consent.expectedRevision !== input.expectedRevision) {
    return { ok: false, error: clipboardError("CONSENT_REQUIRED") }
  }
  return { ok: true, value: consent }
}

const decideRevision = (
  state: State,
  revisionID: RevisionID | undefined,
  binding: DesktopBinding,
  now: number,
): Decision<RevisionState | null> => {
  if (!revisionID) return { ok: true, value: null }
  const revision = state.revisions.get(revisionID, now)
  if (!revision) return { ok: false, error: clipboardError("STALE_REVISION") }
  if (!sameBinding(revision.binding, binding)) return { ok: false, error: clipboardError("STALE_REVISION") }
  return { ok: true, value: revision }
}

const finishOperation = (
  state: State,
  operationID: OperationID,
  status: OperationStatus,
  now: number,
  extra?: { readonly byteCount?: number; readonly revision?: RevisionID | null },
) => {
  const operation = state.operations.get(operationID, now)
  if (!operation) return
  operation.status = status
  operation.updatedAt = now
  if (extra?.byteCount !== undefined) operation.byteCount = extra.byteCount
  if (extra?.revision !== undefined) operation.revision = extra.revision
}

const recordRevision = (state: State, binding: DesktopBinding, hostRevision: string, now: number) => {
  const revisionID = RevisionID.make(`rev_${newToken()}`)
  state.revisions.set(
    revisionID,
    {
      id: revisionID,
      binding,
      hostRevision,
      createdAt: now,
    },
    now,
  )
  return revisionID
}

export const make = (host: HostBackendShape | undefined): Effect.Effect<Interface> =>
  Effect.gen(function* () {
    const state = yield* SynchronizedRef.make<State>({
      consents: new BoundedTable<ConsentID, ConsentState>(MAX_CONSENTS, CONSENT_TTL_MS),
      revisions: new BoundedTable<RevisionID, RevisionState>(MAX_REVISIONS, REVISION_TTL_MS),
      operations: new BoundedTable<OperationID, OperationState>(MAX_OPERATIONS, RECEIPT_TTL_MS),
    })
    const mutation = yield* Semaphore.make(1)

    const requireHost = (): Effect.Effect<HostBackendShape, ClipboardError> =>
      host ? Effect.succeed(host) : Effect.fail(clipboardError("NO_DESKTOP"))

    const authenticate = (
      backend: HostBackendShape,
      binding: DesktopBinding,
    ): Effect.Effect<DesktopBinding, ClipboardError> =>
      Effect.gen(function* () {
        const result = yield* backend
          .authenticate(binding)
          .pipe(Effect.catchDefect(() => Effect.succeed({ ok: false as const, reason: "unavailable" as const })))
        if (!result.ok) {
          if (result.reason === "denied") return yield* Effect.fail(clipboardError("CLIPBOARD_DENIED"))
          if (result.reason === "mismatch") return yield* Effect.fail(clipboardError("WRONG_BINDING"))
          return yield* Effect.fail(clipboardError("NO_DESKTOP"))
        }
        if (!sameBinding(result.binding, binding)) return yield* Effect.fail(clipboardError("WRONG_BINDING"))
        return result.binding
      })

    const peekConsent = (input: {
      readonly consentID: ConsentID
      readonly binding: DesktopBinding
      readonly action: ClipboardAction
      readonly expectedRevision: RevisionID | null
    }): Effect.Effect<ConsentState, ClipboardError> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const current = yield* SynchronizedRef.get(state)
        return yield* decide(decideConsent(current, input, now))
      })

    const revoke = Effect.fn("Clipboard.revoke")(function* (request: RevokeRequest) {
      const now = yield* Clock.currentTimeMillis
      const found = yield* SynchronizedRef.modify(state, (current) => {
        const consent = current.consents.get(request.consentID, now)
        if (!consent || !sameBinding(consent.binding, request.binding)) {
          return [false, current] as const
        }
        consent.revoked = true
        return [true, current] as const
      })
      if (!found) return yield* Effect.fail(clipboardError("CONSENT_REQUIRED"))
    })

    const authorizeInner = Effect.fn("Clipboard.authorize")(function* (request: AuthorizeRequest) {
      if (request.action === "read" && request.expectedRevision !== undefined) {
        return yield* Effect.fail(clipboardError("INVALID_ARGUMENT"))
      }
      const backend = yield* requireHost()
      const binding = yield* authenticate(backend, request.binding)
      const expectedRevision = request.expectedRevision ?? null
      const now = yield* Clock.currentTimeMillis
      const revisionDecision = yield* SynchronizedRef.modify(
        state,
        (current): readonly [Decision<RevisionState | null>, State] => {
          return [decideRevision(current, request.expectedRevision, binding, now), current]
        },
      )
      const revision = yield* decide(revisionDecision)
      const hostResult = yield* backend
        .authorize({
          binding,
          action: request.action,
          expectedRevision,
          allowRichOverwrite: request.action === "write" && (request.allowRichOverwrite ?? false),
        })
        .pipe(Effect.catchDefect(() => Effect.succeed({ ok: false as const, reason: "unavailable" as const })))
      if (!hostResult.ok) {
        return yield* Effect.fail(
          clipboardError(hostResult.reason === "denied" ? "CLIPBOARD_DENIED" : "NO_DESKTOP"),
        )
      }
      const richOverwriteApproved =
        request.action === "write" && (request.allowRichOverwrite ?? false) && hostResult.richOverwriteApproved
      const consentID = ConsentID.make(`con_${newToken()}`)
      // Host approval may wait on a visible desktop dialog. The one-use
      // consent clock starts when the human approves, not when we first ask.
      const approvedAt = yield* Clock.currentTimeMillis
      const expiresAt = approvedAt + CONSENT_TTL_MS
      yield* SynchronizedRef.modify(state, (current) => {
        current.consents.set(
          consentID,
          {
            id: consentID,
            binding,
            action: request.action,
            expectedRevision: revision ? revision.id : null,
            richOverwriteApproved,
            expiresAt,
            used: false,
            revoked: false,
          },
          approvedAt,
        )
        return [undefined, current] as const
      })
      return new ConsentGrant({
        consentID,
        action: request.action,
        expectedRevision: revision ? revision.id : null,
        richOverwriteApproved,
        expiresAt,
      })
    })

    const authorize = (request: AuthorizeRequest) => authorizeInner(request)

    const readTextInner = Effect.fn("Clipboard.readText")(function* (request: ReadTextRequest) {
      const maxBytes = yield* decide(validateMaxBytes(request.maxBytes))
      const backend = yield* requireHost()
      const admissionBinding = yield* authenticate(backend, request.binding)
      yield* peekConsent({
        consentID: request.consentID,
        binding: admissionBinding,
        action: "read",
        expectedRevision: null,
      })
      const egressBinding = yield* authenticate(backend, request.binding)
      if (!sameBinding(egressBinding, admissionBinding)) {
        return yield* Effect.fail(clipboardError("WRONG_BINDING"))
      }
      const operationID = OperationID.make(`op_${newToken()}`)
      const now = yield* Clock.currentTimeMillis
      const sealedRead = yield* SynchronizedRef.modify(
        state,
        (current): readonly [Decision<undefined>, State] => {
          const decision = decideConsent(
            current,
            {
              consentID: request.consentID,
              binding: egressBinding,
              action: "read",
              expectedRevision: null,
            },
            now,
          )
          if (!decision.ok) return [{ ok: false as const, error: decision.error }, current]
          decision.value.used = true
          current.operations.set(
            operationID,
            {
              id: operationID,
              binding: egressBinding,
              action: "read",
              status: "not_dispatched",
              byteCount: null,
              revision: null,
              createdAt: now,
              updatedAt: now,
            },
            now,
          )
          return [{ ok: true as const, value: undefined }, current]
        },
      )
      yield* decide(sealedRead)
      const result = yield* backend
        .readText({ binding: egressBinding, maxBytes })
        .pipe(Effect.catchDefect(() => Effect.succeed({ kind: "unavailable" as const })))
      if (result.kind === "text") {
        const actualBytes = utf8Bytes(result.text)
        if (actualBytes !== result.byteCount) {
          yield* effectFinish(state, operationID, "failed_before_commit")
          return yield* Effect.fail(clipboardError("HOST_FAILED", { operationID }))
        }
        if (result.byteCount > maxBytes) {
          yield* effectFinish(state, operationID, "failed_before_commit", { byteCount: result.byteCount })
          return yield* Effect.fail(clipboardError("TOO_LARGE", { operationID, byteCount: result.byteCount }))
        }
        const observedAt = yield* Clock.currentTimeMillis
        const revisionID = yield* SynchronizedRef.modify(state, (current) => {
          const revision = recordRevision(current, egressBinding, result.revision, observedAt)
          finishOperation(current, operationID, "committed", observedAt, {
            byteCount: result.byteCount,
            revision,
          })
          return [revision, current] as const
        })
        return new ReadTextResult({
          operationID,
          text: result.text,
          byteCount: result.byteCount,
          revision: revisionID,
          principalID: egressBinding.principalID,
          desktopID: egressBinding.desktopID,
          osUserID: egressBinding.osUserID,
          osSessionID: egressBinding.osSessionID,
          generation: egressBinding.generation,
          observedAt,
          trust: "untrusted-external-data",
        })
      }
      if (result.kind === "oversized") {
        yield* effectFinish(state, operationID, "failed_before_commit", { byteCount: result.byteCount })
        return yield* Effect.fail(clipboardError("TOO_LARGE", { operationID, byteCount: result.byteCount }))
      }
      if (result.kind === "failed") {
        yield* effectFinish(state, operationID, "failed_before_commit")
        return yield* Effect.fail(clipboardError("HOST_FAILED", { operationID }))
      }
      yield* effectFinish(state, operationID, "failed_before_commit")
      if (result.kind === "empty") return yield* Effect.fail(clipboardError("EMPTY_CLIPBOARD", { operationID }))
      if (result.kind === "non-text") return yield* Effect.fail(clipboardError("NON_TEXT", { operationID }))
      if (result.kind === "denied") return yield* Effect.fail(clipboardError("CLIPBOARD_DENIED", { operationID }))
      return yield* Effect.fail(clipboardError("NO_DESKTOP", { operationID }))
    })

    const readText = (request: ReadTextRequest) => mutation.withPermits(1)(readTextInner(request))

    const writeTextInner = Effect.fn("Clipboard.writeText")(function* (request: WriteTextRequest) {
      const validation = yield* decide(validateText(request.text))
      const expectedRevision = request.expectedRevision ?? null
      const backend = yield* requireHost()
      const admissionBinding = yield* authenticate(backend, request.binding)
      yield* peekConsent({
        consentID: request.consentID,
        binding: admissionBinding,
        action: "write",
        expectedRevision,
      })
      const egressBinding = yield* authenticate(backend, request.binding)
      if (!sameBinding(egressBinding, admissionBinding)) {
        return yield* Effect.fail(clipboardError("WRONG_BINDING"))
      }
      const operationID = OperationID.make(`op_${newToken()}`)
      const now = yield* Clock.currentTimeMillis
      const sealed = yield* SynchronizedRef.modify(
        state,
        (current): readonly [
          Decision<{ readonly hostRevision: string | null; readonly allowRichOverwrite: boolean }>,
          State,
        ] => {
          const consent = decideConsent(
            current,
            {
              consentID: request.consentID,
              binding: egressBinding,
              action: "write",
              expectedRevision,
            },
            now,
          )
          if (!consent.ok) return [{ ok: false as const, error: consent.error }, current]
          const revision = decideRevision(current, request.expectedRevision, egressBinding, now)
          if (!revision.ok) return [{ ok: false as const, error: revision.error }, current]
          let hostRevision: string | null = null
          if (revision.value) {
            hostRevision = revision.value.hostRevision
            current.revisions.delete(revision.value.id)
          }
          consent.value.used = true
          current.operations.set(
            operationID,
            {
              id: operationID,
              binding: egressBinding,
              action: "write",
              status: "not_dispatched",
              byteCount: validation.byteCount,
              revision: null,
              createdAt: now,
              updatedAt: now,
            },
            now,
          )
          return [
            {
              ok: true as const,
              value: {
                hostRevision,
                allowRichOverwrite: consent.value.richOverwriteApproved,
              },
            },
            current,
          ]
        },
      )
      const sealedValue = yield* decide(sealed)
      const result = yield* backend
        .replaceText({
          binding: egressBinding,
          text: request.text,
          expectedRevision: sealedValue.hostRevision,
          allowRichOverwrite: sealedValue.allowRichOverwrite,
          operationID,
        })
        .pipe(Effect.catchDefect(() => Effect.succeed({ kind: "unknown" as const })))
      if (result.kind === "committed") {
        const committedAt = yield* Clock.currentTimeMillis
        const revisionID = yield* SynchronizedRef.modify(state, (current) => {
          const revision = result.revision
            ? recordRevision(current, egressBinding, result.revision, committedAt)
            : null
          finishOperation(current, operationID, "committed", committedAt, {
            byteCount: validation.byteCount,
            revision,
          })
          return [revision, current] as const
        })
        return new WriteTextResult({
          operationID,
          outcome: "committed",
          byteCount: validation.byteCount,
          revision: revisionID,
          principalID: egressBinding.principalID,
          desktopID: egressBinding.desktopID,
          osUserID: egressBinding.osUserID,
          osSessionID: egressBinding.osSessionID,
          generation: egressBinding.generation,
          committedAt,
        })
      }
      if (result.kind === "partial") {
        yield* effectFinish(state, operationID, "partial_write", { revision: null })
        return yield* Effect.fail(clipboardError("PARTIAL_WRITE", { operationID }))
      }
      if (result.kind === "unknown") {
        yield* effectFinish(state, operationID, "outcome_unknown", { revision: null })
        return yield* Effect.fail(clipboardError("OUTCOME_UNKNOWN", { operationID }))
      }
      yield* effectFinish(state, operationID, "failed_before_commit")
      if (result.kind === "changed") return yield* Effect.fail(clipboardError("CLIPBOARD_CHANGED", { operationID }))
      if (result.kind === "busy") {
        return yield* Effect.fail(clipboardError("CLIPBOARD_BUSY", { operationID, retryable: true }))
      }
      if (result.kind === "denied") return yield* Effect.fail(clipboardError("CLIPBOARD_DENIED", { operationID }))
      if (result.kind === "rich-overwrite-required") {
        return yield* Effect.fail(clipboardError("RICH_OVERWRITE_DENIED", { operationID }))
      }
      if (result.kind === "non-text") return yield* Effect.fail(clipboardError("NON_TEXT", { operationID }))
      if (result.kind === "unavailable") return yield* Effect.fail(clipboardError("NO_DESKTOP", { operationID }))
      return yield* Effect.fail(clipboardError("HOST_FAILED", { operationID }))
    })

    const writeText = (request: WriteTextRequest) => mutation.withPermits(1)(writeTextInner(request))

    const statusInner = Effect.fn("Clipboard.status")(function* (request: StatusRequest) {
      const now = yield* Clock.currentTimeMillis
      const operationID = request.operationID
      if (operationID) {
        const receipt = yield* SynchronizedRef.modify(state, (current) => {
          const operation = current.operations.get(operationID, now)
          if (!operation || !sameBinding(operation.binding, request.binding)) {
            return [null, current] as const
          }
          return [
            new OperationReceipt({
              operationID: operation.id,
              action: operation.action,
              status: operation.status,
              byteCount: operation.byteCount,
              revision: operation.revision,
              principalID: operation.binding.principalID,
              desktopID: operation.binding.desktopID,
              osUserID: operation.binding.osUserID,
              osSessionID: operation.binding.osSessionID,
              generation: operation.binding.generation,
              createdAt: operation.createdAt,
              updatedAt: operation.updatedAt,
            }),
            current,
          ] as const
        })
        if (!receipt) return yield* Effect.fail(clipboardError("OPERATION_NOT_FOUND"))
        return receipt
      }
      if (!host) {
        return new Readiness({
          ready: false,
          read: false,
          write: false,
          reason: "NO_DESKTOP",
          desktopID: null,
          osUserID: null,
          osSessionID: null,
          generation: null,
        })
      }
      const binding = yield* authenticate(host, request.binding)
      const result = yield* host
        .readiness(binding)
        .pipe(Effect.catchDefect(() => Effect.succeed({ ready: false, read: false, write: false, reason: "unavailable" as const })))
      return new Readiness({
        ready: result.ready,
        read: result.read,
        write: result.write,
        reason: result.reason === "denied" ? "CLIPBOARD_DENIED" : result.reason === "unavailable" ? "HOST_UNAVAILABLE" : null,
        desktopID: binding.desktopID,
        osUserID: binding.osUserID,
        osSessionID: binding.osSessionID,
        generation: binding.generation,
      })
    })

    const status = (request: StatusRequest) => statusInner(request)

    return Service.of({
      authorize,
      revoke,
      readText,
      writeText,
      status,
    })
  })

const effectFinish = (
  state: SynchronizedRef.SynchronizedRef<State>,
  operationID: OperationID,
  status: OperationStatus,
  extra?: { readonly byteCount?: number; readonly revision?: RevisionID | null },
) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* SynchronizedRef.modify(state, (current) => {
      finishOperation(current, operationID, status, now, extra)
      return [undefined, current] as const
    })
  })

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const host = yield* HostBackend
    return yield* make(host)
  }),
)

export const unavailableLayer = Layer.effect(Service, make(undefined))

export * as Clipboard from "./typed"
