import { describe, expect, test } from "bun:test"
import { createDefaultBackend, createReadOnlyBackend, createUnavailableBackend } from "./backend"
import {
  ClipboardError,
  HARD_MAX_BYTES,
  type ClipboardBackend,
  type ClipboardBackendReplaceResult,
  type ClipboardBinding,
} from "./contracts"
import { createClipboardService } from "./service"

type ReadMode =
  | "normal"
  | "empty"
  | "non-text"
  | "unavailable"
  | "denied"
  | "oversized"
  | "ignore-max"
  | "invalid-utf16"
  | "mismatched-count"

type ReplaceMode =
  | "normal"
  | "partial"
  | "unknown"
  | "lost-ack"
  | "changed"
  | "busy"
  | "denied"
  | "non-text"
  | "unavailable"
  | "failed-before-commit"
  | "unsupported"

const binding = (overrides: Partial<ClipboardBinding> = {}): ClipboardBinding => ({
  principalID: "principal-1",
  desktopID: "desktop-1",
  osUserID: "user-1",
  osSessionID: "session-1",
  generation: "gen-1",
  ...overrides,
})

const createFakeBackend = () => {
  const state = {
    kind: "text" as "text" | "empty" | "non-text",
    text: "",
    hostRevision: "host:1",
    counter: 1,
    readMode: "normal" as ReadMode,
    replaceMode: "normal" as ReplaceMode,
    authorize: true,
    authenticateDeny: false,
    authenticateMismatchAt: null as number | null,
    calls: { authenticate: 0, readiness: 0, read: 0, replace: 0 },
  }
  const nextRevision = () => `host:${++state.counter}`
  const backend: ClipboardBackend = {
    authenticate: async (requested) => {
      state.calls.authenticate++
      if (state.authenticateDeny) return { ok: false, reason: "denied" }
      if (state.authenticateMismatchAt === state.calls.authenticate) {
        return { ok: true, binding: { ...requested, desktopID: "other-desktop" } }
      }
      if (!state.authorize) return { ok: false, reason: "denied" }
      return { ok: true, binding: requested }
    },
    readiness: async () => {
      state.calls.readiness++
      if (!state.authorize) return { ready: false, read: false, write: false, reason: "denied" }
      return { ready: true, read: true, write: true }
    },
    readText: async ({ maxBytes }) => {
      state.calls.read++
      if (state.readMode === "unavailable") return { kind: "unavailable" }
      if (state.readMode === "denied") return { kind: "denied" }
      if (state.readMode === "empty" || state.kind === "empty") return { kind: "empty" }
      if (state.readMode === "non-text" || state.kind === "non-text") return { kind: "non-text" }
      if (state.readMode === "invalid-utf16") {
        const text = "\uD800"
        return {
          kind: "text",
          text,
          byteCount: new TextEncoder().encode(text).byteLength,
          revision: state.hostRevision,
        }
      }
      if (state.readMode === "mismatched-count") {
        return { kind: "text", text: "abc", byteCount: 999, revision: state.hostRevision }
      }
      const byteCount = new TextEncoder().encode(state.text).byteLength
      if (state.readMode === "oversized") return { kind: "oversized", byteCount }
      if (state.readMode !== "ignore-max" && byteCount > maxBytes) return { kind: "oversized", byteCount }
      return { kind: "text", text: state.text, byteCount, revision: state.hostRevision }
    },
    replaceText: async ({ text, expectedRevision, allowRichOverwrite }) => {
      state.calls.replace++
      const mode = state.replaceMode
      if (mode === "unsupported") return { kind: "unsupported-conditional-write" }
      if (mode === "partial") {
        state.kind = "empty"
        state.text = ""
        state.hostRevision = nextRevision()
        return { kind: "partial" }
      }
      if (mode === "unknown") {
        state.kind = "text"
        state.text = text
        state.hostRevision = nextRevision()
        return { kind: "unknown" }
      }
      if (mode === "lost-ack") {
        // The host committed, but the transport ACK was lost.
        state.kind = "text"
        state.text = text
        state.hostRevision = nextRevision()
        throw new Error("transport lost")
      }
      if (mode === "changed") return { kind: "changed" }
      if (mode === "busy") return { kind: "busy" }
      if (mode === "denied") return { kind: "denied" }
      if (mode === "non-text") return { kind: "non-text" }
      if (mode === "unavailable") return { kind: "unavailable" }
      if (mode === "failed-before-commit") return { kind: "failed-before-commit" }
      if (state.kind === "non-text" && !allowRichOverwrite) return { kind: "rich-overwrite-required" }
      if (expectedRevision !== null && expectedRevision !== state.hostRevision) return { kind: "changed" }
      state.kind = "text"
      state.text = text
      state.hostRevision = nextRevision()
      return { kind: "committed", revision: state.hostRevision } satisfies ClipboardBackendReplaceResult
    },
  }
  return {
    backend,
    state,
    calls: state.calls,
    userCopy: (text: string) => {
      state.kind = "text"
      state.text = text
      state.hostRevision = nextRevision()
    },
    userCopyRich: () => {
      state.kind = "non-text"
      state.hostRevision = nextRevision()
    },
  }
}

const serviceFor = (fake: ReturnType<typeof createFakeBackend>, options: { now?: () => number } = {}) =>
  createClipboardService({ backend: fake.backend, ...options })

const failure = async (promise: Promise<unknown>): Promise<ClipboardError> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof ClipboardError) return error
    throw error
  }
  throw new Error("expected the promise to reject with a ClipboardError")
}

const captureConsole = () => {
  const messages: string[] = []
  const methods = ["log", "info", "warn", "error", "debug"] as const
  const originals = methods.map((method) => console[method])
  for (const method of methods) {
    console[method] = ((...args: unknown[]) => {
      messages.push(args.map((value) => String(value)).join(" "))
    }) as (typeof console)[typeof method]
  }
  return {
    messages,
    restore: () => {
      for (let index = 0; index < methods.length; index++) console[methods[index]] = originals[index]!
    },
  }
}

describe("clipboard read_text", () => {
  test("returns an exact bounded snapshot and keeps receipts payload-free", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    const text = "line 1\r\nline 2\nh\u00e9llo \u{1f600}"
    fake.state.text = text
    const captured = captureConsole()
    try {
      const result = await service.readText({ binding: binding() })
      expect(result.text).toBe(text)
      expect(result.byteCount).toBe(new TextEncoder().encode(text).byteLength)
      expect(result.revision.startsWith("rev_")).toBe(true)
      expect(result.revision).not.toBe(fake.state.hostRevision)
      expect(result.trust).toBe("untrusted-external-data")

      const receipt = await service.status(binding(), result.operationID)
      expect(receipt.kind).toBe("receipt")
      if (receipt.kind === "receipt") {
        expect(receipt.status).toBe("committed")
        expect(receipt.byteCount).toBe(result.byteCount)
        expect(JSON.stringify(receipt)).not.toContain(text)
        expect(JSON.stringify(receipt)).not.toContain("h\u00e9llo")
      }
    } finally {
      captured.restore()
    }
    expect(captured.messages.join("\n")).not.toContain("h\u00e9llo")
  })

  test("enforces the 16 KiB default and 64 KiB hard limit without truncation", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)

    fake.state.text = "a".repeat(16 * 1024 + 1)
    const tooLarge = await failure(service.readText({ binding: binding() }))
    expect(tooLarge.code).toBe("TOO_LARGE")
    expect(tooLarge.byteCount).toBe(16 * 1024 + 1)

    fake.state.text = "b".repeat(HARD_MAX_BYTES)
    const atLimit = await service.readText({ binding: binding(), maxBytes: HARD_MAX_BYTES })
    expect(atLimit.byteCount).toBe(HARD_MAX_BYTES)

    const invalid = await failure(service.readText({ binding: binding(), maxBytes: HARD_MAX_BYTES + 1 }))
    expect(invalid.code).toBe("INVALID_ARGUMENT")
    expect(fake.calls.read).toBe(2)
  })

  test("rejects an oversized snapshot even when the backend ignores maxBytes", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.state.text = "c".repeat(20 * 1024)
    fake.state.readMode = "ignore-max"

    const error = await failure(service.readText({ binding: binding() }))
    expect(error.code).toBe("TOO_LARGE")
    expect(error.byteCount).toBe(20 * 1024)
    expect(JSON.stringify(error)).not.toContain("c".repeat(64))
  })

  test("distinguishes empty, non-text, unavailable and denied items", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)

    fake.state.readMode = "empty"
    expect((await failure(service.readText({ binding: binding() }))).code).toBe("EMPTY_CLIPBOARD")

    fake.state.readMode = "non-text"
    expect((await failure(service.readText({ binding: binding() }))).code).toBe("NON_TEXT")

    fake.state.readMode = "unavailable"
    expect((await failure(service.readText({ binding: binding() }))).code).toBe("NO_DESKTOP")

    fake.state.readMode = "denied"
    expect((await failure(service.readText({ binding: binding() }))).code).toBe("CLIPBOARD_DENIED")
  })

  test("rechecks authentication before releasing text", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.state.text = "CANARY-EGRESS"
    // Admission succeeds; the egress recheck is the second authenticate call.
    fake.state.authenticateMismatchAt = 2

    const error = await failure(service.readText({ binding: binding() }))
    expect(error.code).toBe("WRONG_BINDING")
    expect(fake.calls.read).toBe(1)
    expect(String(error)).not.toContain("CANARY-EGRESS")
  })

  test("rejects malformed UTF-16 and lying byte counts without releasing text", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)

    fake.state.readMode = "invalid-utf16"
    const malformed = await failure(service.readText({ binding: binding() }))
    expect(malformed.code).toBe("INVALID_UNICODE")

    fake.state.readMode = "mismatched-count"
    const mismatch = await failure(service.readText({ binding: binding() }))
    expect(mismatch.code).toBe("HOST_FAILED")
    expect(fake.calls.read).toBe(2)
  })
})

describe("clipboard write_text", () => {
  test("rejects empty, NUL, invalid UTF-16 and oversized input before dispatch", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)

    expect((await failure(service.writeText({ binding: binding(), text: "" }))).code).toBe("INVALID_ARGUMENT")
    expect((await failure(service.writeText({ binding: binding(), text: "a\0b" }))).code).toBe("INVALID_ARGUMENT")
    expect((await failure(service.writeText({ binding: binding(), text: "a\uD800b" }))).code).toBe("INVALID_UNICODE")
    expect(
      (await failure(service.writeText({ binding: binding(), text: "x".repeat(HARD_MAX_BYTES + 1) }))).code,
    ).toBe("TOO_LARGE")
    expect(fake.calls.replace).toBe(0)

    const result = await service.writeText({ binding: binding(), text: "valid" })
    expect(result.outcome).toBe("committed")
    expect(fake.calls.replace).toBe(1)
  })

  test("preserves Unicode, LF and CRLF exactly and never echoes the payload", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    const text = "h\u00e9llo\r\nworld\n\u{1f600}"

    const result = await service.writeText({ binding: binding(), text })
    expect(fake.state.text).toBe(text)
    expect(result.byteCount).toBe(new TextEncoder().encode(text).byteLength)
    expect(JSON.stringify(result)).not.toContain(text)
    expect(JSON.stringify(result)).not.toContain("h\u00e9llo")
  })

  test("refuses a stale revision after a user copy and consumes the revision once", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.state.text = "original"

    const observed = await service.readText({ binding: binding() })
    fake.userCopy("user replacement")

    const changed = await failure(
      service.writeText({ binding: binding(), text: "agent replacement", expectedRevision: observed.revision }),
    )
    expect(changed.code).toBe("CLIPBOARD_CHANGED")
    expect(fake.calls.replace).toBe(1)

    const reused = await failure(
      service.writeText({ binding: binding(), text: "second agent replacement", expectedRevision: observed.revision }),
    )
    expect(reused.code).toBe("STALE_REVISION")
    expect(fake.calls.replace).toBe(1)

    const unknownRevision = await failure(
      service.writeText({ binding: binding(), text: "x", expectedRevision: "rev_missing" }),
    )
    expect(unknownRevision.code).toBe("STALE_REVISION")
  })

  test("keeps revisions and receipts scoped to the exact owner binding", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.state.text = "owned"
    const ownerA = binding()
    const ownerB = binding({ desktopID: "desktop-2" })

    const observed = await service.readText({ binding: ownerA })
    const wrongOwner = await failure(
      service.writeText({ binding: ownerB, text: "hijack", expectedRevision: observed.revision }),
    )
    expect(wrongOwner.code).toBe("STALE_REVISION")
    expect(fake.calls.replace).toBe(0)

    const notFound = await failure(service.status(ownerB, observed.operationID))
    expect(notFound.code).toBe("OPERATION_NOT_FOUND")
  })

  test("reports a partial write without claiming the old content is intact", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.state.text = "original"
    fake.state.replaceMode = "partial"
    const secret = "CANARY-PARTIAL-WRITE"

    const error = await failure(service.writeText({ binding: binding(), text: secret }))
    expect(error.code).toBe("PARTIAL_WRITE")
    expect(error.operationID).toBeDefined()
    expect(String(error)).not.toContain(secret)
    expect(fake.state.text).toBe("")

    const receipt = await service.status(binding(), error.operationID)
    expect(receipt.kind).toBe("receipt")
    if (receipt.kind === "receipt") {
      expect(receipt.status).toBe("partial_write")
      expect(JSON.stringify(receipt)).not.toContain(secret)
    }
  })

  test("lost ACK is recorded as unknown and is never replayed", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.state.text = "original"
    fake.state.replaceMode = "lost-ack"
    const secret = "CANARY-LOST-ACK"
    const operationID = "op_lost_ack"

    const captured = captureConsole()
    let first: ClipboardError
    try {
      first = await failure(service.writeText({ binding: binding(), text: secret, operationID }))
    } finally {
      captured.restore()
    }

    expect(first.code).toBe("OUTCOME_UNKNOWN")
    expect(first.operationID).toBe(operationID)
    expect(String(first)).not.toContain(secret)
    expect(fake.state.text).toBe(secret)
    expect(fake.calls.replace).toBe(1)

    const replay = await failure(service.writeText({ binding: binding(), text: secret, operationID }))
    expect(replay.code).toBe("OUTCOME_UNKNOWN")
    expect(replay.operationID).toBe(operationID)
    expect(fake.calls.replace).toBe(1)

    const receipt = await service.status(binding(), operationID)
    expect(receipt.kind).toBe("receipt")
    if (receipt.kind === "receipt") {
      expect(receipt.status).toBe("outcome_unknown")
      expect(JSON.stringify(receipt)).not.toContain(secret)
    }
    expect(captured.messages.join("\n")).not.toContain(secret)
  })

  test("a committed retry returns the same receipt without redispatching", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    const operationID = "op_committed_retry"

    const first = await service.writeText({ binding: binding(), text: "once", operationID })
    const replay = await service.writeText({ binding: binding(), text: "once", operationID })
    expect(replay.operationID).toBe(first.operationID)
    expect(replay.outcome).toBe("committed")
    expect(replay.revision).toBe(first.revision)
    expect(fake.calls.replace).toBe(1)
    expect(fake.state.text).toBe("once")

    const conflict = await failure(service.writeText({ binding: binding(), text: "different bytes", operationID }))
    expect(conflict.code).toBe("OPERATION_CONFLICT")
    expect(JSON.stringify(conflict)).not.toContain("different bytes")
    expect(fake.calls.replace).toBe(1)
    expect(fake.state.text).toBe("once")
  })

  test("rich clipboard items require explicit replacement approval", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.userCopyRich()

    const denied = await failure(service.writeText({ binding: binding(), text: "replace rich" }))
    expect(denied.code).toBe("RICH_OVERWRITE_DENIED")
    expect(fake.state.kind).toBe("non-text")
    expect(fake.calls.replace).toBe(1)

    const approved = await service.writeText({
      binding: binding(),
      text: "replace rich",
      allowRichOverwrite: true,
    })
    expect(approved.outcome).toBe("committed")
    expect(fake.state.kind).toBe("text")
    expect(fake.state.text).toBe("replace rich")
  })

  test("a committed write revision guards the next replacement", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)

    const first = await service.writeText({ binding: binding(), text: "one" })
    expect(first.revision?.startsWith("rev_")).toBe(true)
    const second = await service.writeText({
      binding: binding(),
      text: "two",
      expectedRevision: first.revision ?? undefined,
    })
    expect(second.outcome).toBe("committed")
    expect(fake.state.text).toBe("two")
  })

  test("concurrent writes with one revision commit at most once", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.state.text = "seed"
    const observed = await service.readText({ binding: binding() })

    const outcomes = await Promise.allSettled([
      service.writeText({ binding: binding(), text: "first", expectedRevision: observed.revision, operationID: "op_a" }),
      service.writeText({ binding: binding(), text: "second", expectedRevision: observed.revision, operationID: "op_b" }),
    ])

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected")
    expect(rejected).toHaveLength(1)
    if (rejected[0]?.status === "rejected") {
      const reason = rejected[0].reason
      expect(reason).toBeInstanceOf(ClipboardError)
      if (reason instanceof ClipboardError) expect(reason.code).toBe("STALE_REVISION")
    }
    expect(fake.calls.replace).toBe(1)
  })
})

describe("clipboard status and fail-closed boundaries", () => {
  test("status readiness never reads or writes the clipboard", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)

    const result = await service.status(binding())
    expect(result.kind).toBe("readiness")
    if (result.kind === "readiness") {
      expect(result.ready).toBe(true)
      expect(result.read).toBe(true)
      expect(result.write).toBe(true)
      expect(result.reason).toBeNull()
    }
    expect(fake.calls.read).toBe(0)
    expect(fake.calls.replace).toBe(0)
  })

  test("missing desktop fails closed and never fabricates readiness", async () => {
    const service = createClipboardService({ backend: createUnavailableBackend() })

    const result = await service.status(binding())
    expect(result.kind).toBe("readiness")
    if (result.kind === "readiness") {
      expect(result.ready).toBe(false)
      expect(result.reason).toBe("NO_DESKTOP")
    }
    expect((await failure(service.readText({ binding: binding() }))).code).toBe("NO_DESKTOP")
    expect((await failure(service.writeText({ binding: binding(), text: "x" }))).code).toBe("NO_DESKTOP")
  })

  test("denied authentication maps to a denied readiness and operation error", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)
    fake.state.authorize = false

    const result = await service.status(binding())
    expect(result.kind).toBe("readiness")
    if (result.kind === "readiness") {
      expect(result.ready).toBe(false)
      expect(result.reason).toBe("CLIPBOARD_DENIED")
    }
    expect((await failure(service.readText({ binding: binding() }))).code).toBe("CLIPBOARD_DENIED")
  })

  test("read-only Electron-style adapter advertises no write and never mutates", async () => {
    const portText = "readonly payload"
    const backend = createReadOnlyBackend({
      authorize: () => true,
      availableFormats: () => ["text/plain"],
      readText: () => portText,
    })
    const service = createClipboardService({ backend })

    const status = await service.status(binding())
    expect(status.kind).toBe("readiness")
    if (status.kind === "readiness") {
      expect(status.ready).toBe(true)
      expect(status.read).toBe(true)
      expect(status.write).toBe(false)
    }

    const read = await service.readText({ binding: binding() })
    expect(read.text).toBe(portText)

    const error = await failure(service.writeText({ binding: binding(), text: "replace" }))
    expect(error.code).toBe("CONDITIONAL_WRITE_UNSUPPORTED")
    const receipt = await service.status(binding(), error.operationID)
    expect(receipt.kind).toBe("receipt")
    if (receipt.kind === "receipt") expect(receipt.status).toBe("failed_before_commit")
  })

  test("read-only adapter distinguishes empty and rich-only items without decoding", async () => {
    const empty = createClipboardService({
      backend: createReadOnlyBackend({
        authorize: () => true,
        availableFormats: () => [],
        readText: () => "",
      }),
    })
    expect((await failure(empty.readText({ binding: binding() }))).code).toBe("EMPTY_CLIPBOARD")

    const rich = createClipboardService({
      backend: createReadOnlyBackend({
        authorize: () => true,
        availableFormats: () => ["text/html", "text/rtf"],
        readText: () => "<b>not text</b>",
      }),
    })
    expect((await failure(rich.readText({ binding: binding() }))).code).toBe("NON_TEXT")
  })

  test("receipts and revisions expire and cannot be replayed after expiry", async () => {
    let clock = 1_000
    const fake = createFakeBackend()
    const service = createClipboardService({
      backend: fake.backend,
      now: () => clock,
      operationTTLMs: 100,
      revisionTTLMs: 100,
    })
    fake.state.text = "ephemeral"
    const observed = await service.readText({ binding: binding() })

    clock += 101
    expect((await failure(service.status(binding(), observed.operationID))).code).toBe("OPERATION_NOT_FOUND")
    expect(
      (await failure(service.writeText({ binding: binding(), text: "x", expectedRevision: observed.revision }))).code,
    ).toBe("STALE_REVISION")
  })

  test("malformed bindings and operation IDs fail closed before backend access", async () => {
    const fake = createFakeBackend()
    const service = serviceFor(fake)

    const badBinding = await failure(service.status({ ...binding(), desktopID: "" }))
    expect(badBinding.code).toBe("INVALID_ARGUMENT")

    const badOperation = await failure(service.writeText({ binding: binding(), text: "x", operationID: "" }))
    expect(badOperation.code).toBe("INVALID_ARGUMENT")
    expect(fake.calls.authenticate).toBe(0)
    expect(fake.calls.replace).toBe(0)
  })

  test("default backend selects only Windows native CAS or the read-only boundary", async () => {
    const darwin = createClipboardService({ backend: createDefaultBackend({ platform: "darwin" }) })
    const darwinStatus = await darwin.status(binding())
    expect(darwinStatus.kind).toBe("readiness")
    if (darwinStatus.kind === "readiness") {
      expect(darwinStatus.ready).toBe(false)
      expect(darwinStatus.reason).toBe("NO_DESKTOP")
    }

    const win32WithoutAdapter = createClipboardService({ backend: createDefaultBackend({ platform: "win32" }) })
    const noAdapterStatus = await win32WithoutAdapter.status(binding())
    expect(noAdapterStatus.kind).toBe("readiness")
    if (noAdapterStatus.kind === "readiness") {
      expect(noAdapterStatus.ready).toBe(false)
      expect(noAdapterStatus.write).toBe(false)
    }

    const win32ReadOnly = createClipboardService({
      backend: createDefaultBackend({
        platform: "win32",
        electronReadOnlyPort: {
          authorize: () => true,
          availableFormats: () => ["text/plain"],
          readText: () => "read-only",
        },
      }),
    })
    const readOnlyStatus = await win32ReadOnly.status(binding())
    expect(readOnlyStatus.kind).toBe("readiness")
    if (readOnlyStatus.kind === "readiness") {
      expect(readOnlyStatus.read).toBe(true)
      expect(readOnlyStatus.write).toBe(false)
    }

    const native = createFakeBackend()
    const win32Native = createClipboardService({
      backend: createDefaultBackend({ platform: "win32", windows: native.backend }),
    })
    const nativeStatus = await win32Native.status(binding())
    expect(nativeStatus.kind).toBe("readiness")
    if (nativeStatus.kind === "readiness") expect(nativeStatus.write).toBe(true)
  })
})
