import { createHmac, randomBytes, randomUUID } from "node:crypto"
import {
  assertClipboardBinding,
  assertOperationID,
  clipboardError,
  isWellFormedUtf16,
  MAX_OPERATIONS,
  MAX_REVISIONS,
  OPERATION_TTL_MS,
  REVISION_TTL_MS,
  utf8ByteLength,
  validateMaxBytes,
  validateWriteText,
  type ClipboardBackend,
  type ClipboardAuthenticateResult,
  type ClipboardBackendReadResult,
  type ClipboardBackendReadiness,
  type ClipboardBackendReplaceResult,
  type ClipboardBinding,
  type ClipboardOperationStatus,
  type ClipboardReadResult,
  type ClipboardReadiness,
  type ClipboardReceipt,
  type ClipboardService,
  type ClipboardStatus,
  type ClipboardWriteResult,
  type ReadTextInput,
  type WriteTextInput,
} from "./contracts"

type OperationState = {
  readonly id: string
  readonly binding: ClipboardBinding
  readonly action: "read" | "write"
  /** In-memory, host-keyed comparison only. Never include in receipts or diagnostics. */
  readonly requestTag?: string
  status: ClipboardOperationStatus
  byteCount: number | null
  revision: string | null
  readonly createdAt: number
  updatedAt: number
}

type RevisionState = {
  readonly id: string
  readonly binding: ClipboardBinding
  readonly hostRevision: string
}

type TableEntry<V> = { readonly value: V; readonly expiresAt: number }

/**
 * Bounded, memory-only table. No timers, persistence or unsolicited monitoring:
 * expired rows are dropped opportunistically on access and the table never
 * grows past `max`.
 */
class BoundedTable<K, V> {
  private readonly entries = new Map<K, TableEntry<V>>()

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

export interface ClipboardServiceOptions {
  readonly backend: ClipboardBackend
  readonly now?: () => number
  readonly operationTTLMs?: number
  readonly revisionTTLMs?: number
  readonly maxOperations?: number
  readonly maxRevisions?: number
  readonly mintOperationID?: () => string
  readonly mintRevisionID?: () => string
}

const sameBinding = (left: ClipboardBinding, right: ClipboardBinding) =>
  left.principalID === right.principalID &&
  left.desktopID === right.desktopID &&
  left.osUserID === right.osUserID &&
  left.osSessionID === right.osSessionID &&
  left.generation === right.generation

const ownerKey = (binding: ClipboardBinding) =>
  [binding.principalID, binding.desktopID, binding.osUserID, binding.osSessionID, binding.generation].join("\u0000")

const operationKey = (binding: ClipboardBinding, operationID: string) =>
  `${ownerKey(binding)}\u0001${operationID}`

const readinessReason = (
  reason: ClipboardBackendReadiness["reason"] | "mismatch",
): ClipboardReadiness["reason"] => {
  if (reason === "denied") return "CLIPBOARD_DENIED"
  if (reason === "unavailable") return "HOST_UNAVAILABLE"
  return "NO_DESKTOP"
}

const readiness = (
  input: { readonly ready: boolean; readonly read: boolean; readonly write: boolean },
  reason: ClipboardReadiness["reason"],
): ClipboardReadiness => ({ kind: "readiness", ...input, reason })

const toReceipt = (operation: OperationState): ClipboardReceipt => ({
  kind: "receipt",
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
})

const writeResult = (operation: OperationState): ClipboardWriteResult => ({
  kind: "write",
  operationID: operation.id,
  outcome: "committed",
  byteCount: operation.byteCount ?? 0,
  revision: operation.revision,
  principalID: operation.binding.principalID,
  desktopID: operation.binding.desktopID,
  osUserID: operation.binding.osUserID,
  osSessionID: operation.binding.osSessionID,
  generation: operation.binding.generation,
  committedAt: operation.updatedAt,
})

/**
 * Creates the desktop clipboard host.
 *
 * Only the backend performs OS access. This service owns:
 * - binding validation and admission authentication;
 * - bounded UTF-8/text validation;
 * - opaque, owner-scoped revisions;
 * - owner-scoped operation receipts and lost-ACK no-replay;
 * - fail-closed mapping of backend outcomes.
 *
 * The supplied binding must come from trusted main-process identity/session
 * state, never directly from a renderer payload.
 *
 * No payload bytes are logged, persisted, or placed in receipts/errors.
 */
export const createClipboardService = (options: ClipboardServiceOptions): ClipboardService => {
  const backend = options.backend
  const privateRequestKey = randomBytes(32)
  const now = options.now ?? Date.now
  const operations = new BoundedTable<string, OperationState>(
    options.maxOperations ?? MAX_OPERATIONS,
    options.operationTTLMs ?? OPERATION_TTL_MS,
  )
  const revisions = new BoundedTable<string, RevisionState>(
    options.maxRevisions ?? MAX_REVISIONS,
    options.revisionTTLMs ?? REVISION_TTL_MS,
  )
  const mintOperationID = options.mintOperationID ?? (() => `op_${randomUUID()}`)
  const mintRevisionID = options.mintRevisionID ?? (() => `rev_${randomUUID()}`)

  const authenticate = async (binding: ClipboardBinding): Promise<ClipboardBinding> => {
    let result: ClipboardAuthenticateResult
    try {
      result = await backend.authenticate(binding)
    } catch {
      throw clipboardError("NO_DESKTOP")
    }
    if (!result.ok) {
      if (result.reason === "denied") throw clipboardError("CLIPBOARD_DENIED")
      if (result.reason === "mismatch") throw clipboardError("WRONG_BINDING")
      throw clipboardError("NO_DESKTOP")
    }
    if (!sameBinding(result.binding, binding)) throw clipboardError("WRONG_BINDING")
    return result.binding
  }

  const authenticateForReadiness = async (
    binding: ClipboardBinding,
  ): Promise<ClipboardAuthenticateResult> => {
    try {
      return await backend.authenticate(binding)
    } catch {
      return { ok: false, reason: "unavailable" }
    }
  }

  const recordRevision = (binding: ClipboardBinding, hostRevision: string): string => {
    const id = mintRevisionID()
    revisions.set(id, { id, binding, hostRevision }, now())
    return id
  }

  // Private desktop-host admission: pin the OS sequence observed immediately
  // after interactive approval without reading old clipboard text or formats.
  // Write consumes this opaque token and compares the underlying sequence
  // inside the native OpenClipboard owner window.
  const pinRevision = async (bindingInput: ClipboardBinding, hostRevision: string): Promise<string> => {
    const binding = assertClipboardBinding(bindingInput)
    if (typeof hostRevision !== "string" || hostRevision.length === 0 || hostRevision.length > 128) {
      throw clipboardError("INVALID_ARGUMENT")
    }
    const admission = await authenticate(binding)
    return recordRevision(admission, hostRevision)
  }

  const replayWrite = (operation: OperationState): ClipboardWriteResult => {
    if (operation.status === "committed") return writeResult(operation)
    if (operation.status === "partial_write") {
      throw clipboardError("PARTIAL_WRITE", { operationID: operation.id })
    }
    // outcome_unknown and not_dispatched are both unreconcilable without a
    // verified receipt. Never re-dispatch, even if the payload looks identical.
    throw clipboardError("OUTCOME_UNKNOWN", { operationID: operation.id })
  }

  const finishWrite = (
    key: string,
    operation: OperationState,
    status: ClipboardOperationStatus,
    extra?: { readonly revision?: string | null },
  ) => {
    const at = now()
    operation.status = status
    operation.updatedAt = at
    if (extra?.revision !== undefined) operation.revision = extra.revision
    operations.set(key, operation, at)
  }

  const completeWrite = async (
    key: string,
    operation: OperationState,
    binding: ClipboardBinding,
    result: ClipboardBackendReplaceResult,
    byteCount: number,
  ): Promise<ClipboardWriteResult> => {
    if (result.kind === "committed") {
      const revision = result.revision ? recordRevision(binding, result.revision) : null
      finishWrite(key, operation, "committed", { revision })
      return writeResult(operation)
    }
    if (result.kind === "partial") {
      finishWrite(key, operation, "partial_write")
      throw clipboardError("PARTIAL_WRITE", { operationID: operation.id, byteCount })
    }
    if (result.kind === "unknown") {
      finishWrite(key, operation, "outcome_unknown")
      throw clipboardError("OUTCOME_UNKNOWN", { operationID: operation.id, byteCount })
    }
    if (result.kind === "unsupported-conditional-write") {
      finishWrite(key, operation, "failed_before_commit")
      throw clipboardError("CONDITIONAL_WRITE_UNSUPPORTED", { operationID: operation.id })
    }
    finishWrite(key, operation, "failed_before_commit")
    if (result.kind === "changed") throw clipboardError("CLIPBOARD_CHANGED", { operationID: operation.id })
    if (result.kind === "busy") {
      throw clipboardError("CLIPBOARD_BUSY", { operationID: operation.id, retryable: true })
    }
    if (result.kind === "denied") throw clipboardError("CLIPBOARD_DENIED", { operationID: operation.id })
    if (result.kind === "rich-overwrite-required") {
      throw clipboardError("RICH_OVERWRITE_DENIED", { operationID: operation.id })
    }
    if (result.kind === "non-text") throw clipboardError("NON_TEXT", { operationID: operation.id })
    if (result.kind === "unavailable") throw clipboardError("NO_DESKTOP", { operationID: operation.id })
    throw clipboardError("HOST_FAILED", { operationID: operation.id })
  }

  const status = async (bindingInput: ClipboardBinding, operationID?: string): Promise<ClipboardStatus> => {
    const binding = assertClipboardBinding(bindingInput)
    if (operationID !== undefined) {
      const id = assertOperationID(operationID)
      const operation = operations.get(operationKey(binding, id), now())
      if (!operation || !sameBinding(operation.binding, binding)) {
        throw clipboardError("OPERATION_NOT_FOUND")
      }
      return toReceipt(operation)
    }

    const auth = await authenticateForReadiness(binding)
    if (!auth.ok) {
      // Authentication failure means there is no authorized desktop binding.
      // A reachable host that later reports unavailable maps to HOST_UNAVAILABLE.
      return readiness(
        { ready: false, read: false, write: false },
        auth.reason === "denied" ? "CLIPBOARD_DENIED" : "NO_DESKTOP",
      )
    }
    let result: ClipboardBackendReadiness
    try {
      result = await backend.readiness(auth.binding)
    } catch {
      result = { ready: false, read: false, write: false, reason: "unavailable" }
    }
    // Readiness never reads the clipboard or probes formats.
    return readiness(
      { ready: result.ready, read: result.read, write: result.write },
      result.reason ? readinessReason(result.reason) : null,
    )
  }

  const readText = async (input: ReadTextInput): Promise<ClipboardReadResult> => {
    const binding = assertClipboardBinding(input.binding)
    const maxBytes = validateMaxBytes(input.maxBytes)
    const admission = await authenticate(binding)

    let result: ClipboardBackendReadResult
    try {
      result = await backend.readText({ binding: admission, maxBytes })
    } catch {
      result = { kind: "unavailable" }
    }

    if (result.kind === "text") {
      // Recheck before releasing text to the caller. A revocation between
      // admission and egress discards the snapshot.
      const egress = await authenticate(binding)
      if (!sameBinding(egress, admission)) throw clipboardError("WRONG_BINDING")

      const byteCount = utf8ByteLength(result.text)
      if (byteCount !== result.byteCount) throw clipboardError("HOST_FAILED")
      if (!isWellFormedUtf16(result.text)) throw clipboardError("INVALID_UNICODE", { byteCount })
      if (byteCount > maxBytes) throw clipboardError("TOO_LARGE", { byteCount })

      const operationID = assertOperationID(mintOperationID())
      const observedAt = now()
      const revision = recordRevision(egress, result.revision)
      operations.set(
        operationKey(binding, operationID),
        {
          id: operationID,
          binding: egress,
          action: "read",
          status: "committed",
          byteCount,
          revision,
          createdAt: observedAt,
          updatedAt: observedAt,
        },
        observedAt,
      )
      return {
        kind: "read",
        operationID,
        text: result.text,
        byteCount,
        revision,
        principalID: egress.principalID,
        desktopID: egress.desktopID,
        osUserID: egress.osUserID,
        osSessionID: egress.osSessionID,
        generation: egress.generation,
        observedAt,
        trust: "untrusted-external-data",
      }
    }
    if (result.kind === "oversized") throw clipboardError("TOO_LARGE", { byteCount: result.byteCount })
    if (result.kind === "empty") throw clipboardError("EMPTY_CLIPBOARD")
    if (result.kind === "non-text") throw clipboardError("NON_TEXT")
    if (result.kind === "denied") throw clipboardError("CLIPBOARD_DENIED")
    throw clipboardError("NO_DESKTOP")
  }

  const writeText = async (input: WriteTextInput): Promise<ClipboardWriteResult> => {
    const binding = assertClipboardBinding(input.binding)
    const validation = validateWriteText(input.text)
    const operationID = input.operationID === undefined ? mintOperationID() : assertOperationID(input.operationID)
    const key = operationKey(binding, operationID)
    const requestTag = createHmac("sha256", privateRequestKey)
      .update(JSON.stringify([input.text, input.expectedRevision ?? null, input.allowRichOverwrite === true]))
      .digest("hex")
    const reconcile = (operation: OperationState): ClipboardWriteResult => {
      if (operation.action !== "write" || operation.requestTag !== requestTag) {
        throw clipboardError("OPERATION_CONFLICT", { operationID })
      }
      return replayWrite(operation)
    }

    // Idempotent reconcile: a known operation never re-dispatches.
    const existing = operations.get(key, now())
    if (existing) return reconcile(existing)

    const expectedRevision = input.expectedRevision ?? null
    if (expectedRevision !== null) {
      const revision = revisions.get(expectedRevision, now())
      if (!revision || !sameBinding(revision.binding, binding)) throw clipboardError("STALE_REVISION")
    }

    const admission = await authenticate(binding)

    // Re-check after the auth await. The block below has no awaits: the
    // one-use revision is consumed and the receipt is written atomically from
    // the event loop's perspective, so concurrent writers cannot both commit.
    const raced = operations.get(key, now())
    if (raced) return reconcile(raced)

    let hostRevision: string | null = null
    if (expectedRevision !== null) {
      const revision = revisions.get(expectedRevision, now())
      if (!revision || !sameBinding(revision.binding, binding)) throw clipboardError("STALE_REVISION")
      hostRevision = revision.hostRevision
      revisions.delete(expectedRevision)
    }

    const startedAt = now()
    const operation: OperationState = {
      id: operationID,
      binding: admission,
      action: "write",
      requestTag,
      // Mark unknown before dispatch so a crash or lost ACK cannot become a replay.
      status: "outcome_unknown",
      byteCount: validation.byteCount,
      revision: null,
      createdAt: startedAt,
      updatedAt: startedAt,
    }
    operations.set(key, operation, startedAt)

    let result: ClipboardBackendReplaceResult
    try {
      result = await backend.replaceText({
        binding: admission,
        text: input.text,
        expectedRevision: hostRevision,
        allowRichOverwrite: input.allowRichOverwrite ?? false,
        operationID,
      })
    } catch {
      // A rejected/aborted transport after dispatch is unknown, not a retry.
      result = { kind: "unknown" }
    }
    return completeWrite(key, operation, admission, result, validation.byteCount)
  }

  return { status, readText, pinRevision, writeText }
}
