import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Result } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { Clipboard } from "../../src/clipboard/typed"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

type FakeKind = "text" | "empty" | "non-text"

type ReplaceBehavior =
  | "normal"
  | "partial"
  | "unknown"
  | "changed"
  | "busy"
  | "denied"
  | "rich-overwrite-required"
  | "non-text"
  | "unavailable"
  | "failed-before-commit"

type ReadBehavior = "normal" | "unavailable" | "denied" | "ignore-max"

function makeFakeHost(options: { readonly text?: string; readonly kind?: FakeKind; readonly revision?: string } = {}) {
  const state = {
    kind: options.kind ?? (options.text === undefined ? ("empty" as const) : ("text" as const)),
    text: options.text ?? "",
    hostRevision: options.revision ?? "host:r1",
    revisionCounter: 1,
    richOverwriteApproved: false,
    authorizeDenied: false,
    approvalDelayMs: 0,
    authenticateMismatch: null as Clipboard.DesktopBinding | null,
    readBehavior: "normal" as ReadBehavior,
    replaceBehavior: "normal" as ReplaceBehavior,
    authenticateGate: null as null | { readonly started: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> },
  }
  const calls = { authenticate: 0, authorize: 0, readiness: 0, read: 0, replace: 0 }
  const nextRevision = () => `host:r${++state.revisionCounter}`
  const host: Clipboard.HostBackendShape = {
    authenticate: (binding) => {
      calls.authenticate++
      const result: Clipboard.HostAuthenticateResult = state.authenticateMismatch
        ? { ok: true as const, binding: state.authenticateMismatch }
        : { ok: true as const, binding }
      const gate = calls.authenticate === 2 ? state.authenticateGate : null
      if (!gate) return Effect.succeed(result)
      return Deferred.succeed(gate.started, void 0).pipe(
        Effect.ignore,
        Effect.andThen(Deferred.await(gate.release)),
        Effect.map(() => result),
      )
    },
    authorize: () =>
      Effect.gen(function* () {
        calls.authorize++
        if (state.approvalDelayMs > 0) yield* TestClock.adjust(state.approvalDelayMs)
        if (state.authorizeDenied) return { ok: false as const, reason: "denied" as const }
        return { ok: true as const, richOverwriteApproved: state.richOverwriteApproved }
      }),
    readiness: () =>
      Effect.sync(() => {
        calls.readiness++
        return { ready: true, read: true, write: true }
      }),
    readText: (input) =>
      Effect.sync(() => {
        calls.read++
        if (state.readBehavior === "unavailable") return { kind: "unavailable" as const }
        if (state.readBehavior === "denied") return { kind: "denied" as const }
        if (state.kind === "empty") return { kind: "empty" as const }
        if (state.kind === "non-text") return { kind: "non-text" as const }
        const byteCount = new TextEncoder().encode(state.text).byteLength
        if (state.readBehavior !== "ignore-max" && byteCount > input.maxBytes) {
          return { kind: "oversized" as const, byteCount }
        }
        return { kind: "text" as const, text: state.text, byteCount, revision: state.hostRevision }
      }),
    replaceText: (input) =>
      Effect.sync(() => {
        calls.replace++
        const behavior = state.replaceBehavior
        if (behavior === "partial") {
          state.kind = "empty"
          state.text = ""
          state.hostRevision = nextRevision()
          return { kind: "partial" as const }
        }
        if (behavior === "unknown") {
          state.kind = "text"
          state.text = input.text
          state.hostRevision = nextRevision()
          return { kind: "unknown" as const }
        }
        if (behavior === "changed") return { kind: "changed" as const }
        if (behavior === "busy") return { kind: "busy" as const }
        if (behavior === "denied") return { kind: "denied" as const }
        if (behavior === "rich-overwrite-required") return { kind: "rich-overwrite-required" as const }
        if (behavior === "non-text") return { kind: "non-text" as const }
        if (behavior === "unavailable") return { kind: "unavailable" as const }
        if (behavior === "failed-before-commit") return { kind: "failed-before-commit" as const }
        if (state.kind === "non-text" && !input.allowRichOverwrite) {
          return { kind: "rich-overwrite-required" as const }
        }
        if (input.expectedRevision !== null && input.expectedRevision !== state.hostRevision) {
          return { kind: "changed" as const }
        }
        state.kind = "text"
        state.text = input.text
        state.hostRevision = nextRevision()
        return { kind: "committed" as const, revision: state.hostRevision }
      }),
  }
  return {
    host,
    calls,
    state,
    approveRichOverwrite: () => {
      state.richOverwriteApproved = true
    },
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

type FakeHost = ReturnType<typeof makeFakeHost>

const clipboardLayer = (fake: FakeHost) =>
  Clipboard.layer.pipe(Layer.provide(Layer.succeed(Clipboard.HostBackend, fake.host)))

const run = <A, E>(fake: FakeHost, effect: Effect.Effect<A, E, Clipboard.Service>) =>
  effect.pipe(Effect.provide(clipboardLayer(fake)))

const binding = (input: { principal?: string; desktop?: string; osUser?: string; osSession?: string; generation?: string } = {}) =>
  new Clipboard.DesktopBinding({
    principalID: Clipboard.PrincipalID.make(input.principal ?? "principal-1"),
    desktopID: Clipboard.DesktopID.make(input.desktop ?? "desktop-1"),
    osUserID: Clipboard.OsUserID.make(input.osUser ?? "user-1"),
    osSessionID: Clipboard.OsSessionID.make(input.osSession ?? "session-1"),
    generation: Clipboard.ConnectionGeneration.make(input.generation ?? "gen-1"),
  })

const readGrant = (svc: Clipboard.Interface, desktop = binding()) => svc.authorize({ binding: desktop, action: "read" })

const writeGrant = (
  svc: Clipboard.Interface,
  desktop = binding(),
  input: { readonly expectedRevision?: Clipboard.RevisionID; readonly allowRichOverwrite?: boolean } = {},
) =>
  svc.authorize({
    binding: desktop,
    action: "write",
    ...(input.expectedRevision ? { expectedRevision: input.expectedRevision } : {}),
    ...(input.allowRichOverwrite !== undefined ? { allowRichOverwrite: input.allowRichOverwrite } : {}),
  })

it.effect("read_text defaults to 16 KiB and rejects oversized text without truncation", () => {
  const secret = "CANARY-OVERSIZED-READ"
  const fake = makeFakeHost({ text: secret.repeat(1024) })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const grant = yield* readGrant(svc, desktop)
      const error = yield* Effect.flip(svc.readText({ binding: desktop, consentID: grant.consentID }))
      expect(error).toBeInstanceOf(Clipboard.ClipboardError)
      expect(error.code).toBe("TOO_LARGE")
      expect(error.byteCount).toBe(new TextEncoder().encode(secret.repeat(1024)).byteLength)
      expect(String(error)).not.toContain(secret)
    }),
  )
})

it.effect("read_text honors an explicit maxBytes up to the hard limit", () => {
  const fake = makeFakeHost({ text: "b".repeat(64 * 1024) })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const grant = yield* readGrant(svc, desktop)
      const result = yield* svc.readText({
        binding: desktop,
        consentID: grant.consentID,
        maxBytes: Clipboard.HARD_MAX_BYTES,
      })
      expect(result.byteCount).toBe(64 * 1024)
      expect(result.text).toHaveLength(64 * 1024)
      expect(result.trust).toBe("untrusted-external-data")
    }),
  )
})

it.effect("read_text rejects a maxBytes request above the hard limit before calling the host", () => {
  const fake = makeFakeHost({ text: "small" })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const grant = yield* readGrant(svc, desktop)
      const error = yield* Effect.flip(
        svc.readText({ binding: desktop, consentID: grant.consentID, maxBytes: Clipboard.HARD_MAX_BYTES + 1 }),
      )
      expect(error.code).toBe("INVALID_ARGUMENT")
      expect(fake.calls.read).toBe(0)
    }),
  )
})

it.effect("read_text enforces the caller cap even when the host ignores it", () => {
  const fake = makeFakeHost({ text: "c".repeat(20 * 1024) })
  fake.state.readBehavior = "ignore-max"
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const grant = yield* readGrant(svc, desktop)
      const error = yield* Effect.flip(svc.readText({ binding: desktop, consentID: grant.consentID }))
      expect(error.code).toBe("TOO_LARGE")
      expect(error.byteCount).toBe(20 * 1024)
    }),
  )
})

it.effect("write_text validates empty, NUL, invalid UTF-16 and oversized input before dispatch", () => {
  const fake = makeFakeHost()
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const grant = yield* writeGrant(svc, desktop)

      const empty = yield* Effect.flip(svc.writeText({ binding: desktop, consentID: grant.consentID, text: "" }))
      expect(empty.code).toBe("INVALID_ARGUMENT")

      const nul = yield* Effect.flip(svc.writeText({ binding: desktop, consentID: grant.consentID, text: "a\0b" }))
      expect(nul.code).toBe("INVALID_ARGUMENT")

      const surrogate = yield* Effect.flip(
        svc.writeText({ binding: desktop, consentID: grant.consentID, text: "a\uD800b" }),
      )
      expect(surrogate.code).toBe("INVALID_UNICODE")

      const oversized = yield* Effect.flip(
        svc.writeText({
          binding: desktop,
          consentID: grant.consentID,
          text: "x".repeat(Clipboard.HARD_MAX_BYTES + 1),
        }),
      )
      expect(oversized.code).toBe("TOO_LARGE")
      expect(fake.calls.replace).toBe(0)

      const result = yield* svc.writeText({ binding: desktop, consentID: grant.consentID, text: "valid" })
      expect(result.outcome).toBe("committed")
      expect(fake.calls.replace).toBe(1)
    }),
  )
})

it.effect("write_text preserves Unicode, LF and CRLF exactly and never echoes the payload", () => {
  const fake = makeFakeHost()
  const text = "h\u00e9llo\r\nworld\n\u{1f600}"
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const grant = yield* writeGrant(svc, desktop)
      const result = yield* svc.writeText({ binding: desktop, consentID: grant.consentID, text })
      expect(fake.state.text).toBe(text)
      expect(result.byteCount).toBe(new TextEncoder().encode(text).byteLength)
      expect(JSON.stringify(result)).not.toContain(text)
    }),
  )
})

it.effect("consent is required, action-scoped, binding-scoped, one-use, expiring and revocable", () => {
  const fake = makeFakeHost({ text: "clip" })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const other = binding({ desktop: "desktop-2" })

      const missing = yield* Effect.flip(
        svc.readText({ binding: desktop, consentID: Clipboard.ConsentID.make("missing") }),
      )
      expect(missing.code).toBe("CONSENT_REQUIRED")

      const read = yield* readGrant(svc, desktop)
      const wrongAction = yield* Effect.flip(
        svc.writeText({ binding: desktop, consentID: read.consentID, text: "x" }),
      )
      expect(wrongAction.code).toBe("WRONG_ACTION")

      const wrongBinding = yield* Effect.flip(svc.readText({ binding: other, consentID: read.consentID }))
      expect(wrongBinding.code).toBe("WRONG_BINDING")

      const first = yield* svc.readText({ binding: desktop, consentID: read.consentID })
      expect(first.text).toBe("clip")
      const reused = yield* Effect.flip(svc.readText({ binding: desktop, consentID: read.consentID }))
      expect(reused.code).toBe("CONSENT_USED")

      const expiring = yield* readGrant(svc, desktop)
      yield* TestClock.adjust(Clipboard.CONSENT_TTL_MS + 1)
      const expired = yield* Effect.flip(svc.readText({ binding: desktop, consentID: expiring.consentID }))
      expect(expired.code).toBe("CONSENT_EXPIRED")

      const revocable = yield* readGrant(svc, desktop)
      yield* svc.revoke({ binding: desktop, consentID: revocable.consentID })
      const revoked = yield* Effect.flip(svc.readText({ binding: desktop, consentID: revocable.consentID }))
      expect(revoked.code).toBe("CONSENT_REVOKED")
    }),
  )
})

it.effect("write_text rejects a revision after a delayed user copy and after revision expiry", () => {
  const fake = makeFakeHost({ text: "original" })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const read = yield* readGrant(svc, desktop)
      const observed = yield* svc.readText({ binding: desktop, consentID: read.consentID })

      fake.userCopy("user replacement")
      const write = yield* writeGrant(svc, desktop, { expectedRevision: observed.revision })
      const changed = yield* Effect.flip(
        svc.writeText({
          binding: desktop,
          consentID: write.consentID,
          text: "agent replacement",
          expectedRevision: observed.revision,
        }),
      )
      expect(changed.code).toBe("CLIPBOARD_CHANGED")

      const readAgain = yield* readGrant(svc, desktop)
      const current = yield* svc.readText({ binding: desktop, consentID: readAgain.consentID })
      yield* TestClock.adjust(Clipboard.REVISION_TTL_MS + 1)
      const stale = yield* Effect.flip(writeGrant(svc, desktop, { expectedRevision: current.revision }))
      expect(stale.code).toBe("STALE_REVISION")
    }),
  )
})

it.effect("concurrent writes with one revision commit at most once", () => {
  const fake = makeFakeHost({ text: "seed" })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const read = yield* readGrant(svc, desktop)
      const observed = yield* svc.readText({ binding: desktop, consentID: read.consentID })
      const firstGrant = yield* writeGrant(svc, desktop, { expectedRevision: observed.revision })
      const secondGrant = yield* writeGrant(svc, desktop, { expectedRevision: observed.revision })

      const outcomes = yield* Effect.all(
        [
          svc.writeText({
            binding: desktop,
            consentID: firstGrant.consentID,
            text: "first",
            expectedRevision: observed.revision,
          }),
          svc.writeText({
            binding: desktop,
            consentID: secondGrant.consentID,
            text: "second",
            expectedRevision: observed.revision,
          }),
        ].map((effect) => effect.pipe(Effect.result)),
        { concurrency: 2 },
      )

      expect(outcomes.filter(Result.isSuccess)).toHaveLength(1)
      const failures = outcomes.filter(Result.isFailure)
      expect(failures).toHaveLength(1)
      expect(failures[0]!.failure.code).toBe("STALE_REVISION")
      expect(fake.calls.replace).toBe(1)
    }),
  )
})

it.effect("partial writes and lost ACK are recorded without replay or payload echo", () => {
  const fake = makeFakeHost()
  const secret = "CANARY-PARTIAL-WRITE"
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()

      const partialGrant = yield* writeGrant(svc, desktop)
      fake.state.replaceBehavior = "partial"
      const partial = yield* Effect.flip(
        svc.writeText({ binding: desktop, consentID: partialGrant.consentID, text: secret }),
      )
      expect(partial.code).toBe("PARTIAL_WRITE")
      expect(partial.operationID).toBeDefined()
      expect(String(partial)).not.toContain(secret)
      const partialStatus = yield* svc.status({ binding: desktop, operationID: partial.operationID! })
      expect(partialStatus).toBeInstanceOf(Clipboard.OperationReceipt)
      if (partialStatus instanceof Clipboard.OperationReceipt) {
        expect(partialStatus.status).toBe("partial_write")
        expect(JSON.stringify(partialStatus)).not.toContain(secret)
      }

      fake.state.replaceBehavior = "unknown"
      const unknownGrant = yield* writeGrant(svc, desktop)
      const unknown = yield* Effect.flip(
        svc.writeText({ binding: desktop, consentID: unknownGrant.consentID, text: secret }),
      )
      expect(unknown.code).toBe("OUTCOME_UNKNOWN")
      expect(unknown.operationID).toBeDefined()
      expect(String(unknown)).not.toContain(secret)
      const unknownStatus = yield* svc.status({ binding: desktop, operationID: unknown.operationID! })
      expect(unknownStatus).toBeInstanceOf(Clipboard.OperationReceipt)
      if (unknownStatus instanceof Clipboard.OperationReceipt) {
        expect(unknownStatus.status).toBe("outcome_unknown")
        expect(JSON.stringify(unknownStatus)).not.toContain(secret)
      }
      expect(fake.calls.replace).toBe(2)

      const replay = yield* Effect.flip(
        svc.writeText({ binding: desktop, consentID: unknownGrant.consentID, text: secret }),
      )
      expect(replay.code).toBe("CONSENT_USED")
      expect(fake.calls.replace).toBe(2)
    }),
  )
})

it.effect("rich overwrites require separate approval", () => {
  const fake = makeFakeHost({ kind: "non-text" })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()

      const unapproved = yield* writeGrant(svc, desktop, { allowRichOverwrite: true })
      expect(unapproved.richOverwriteApproved).toBe(false)
      const denied = yield* Effect.flip(
        svc.writeText({ binding: desktop, consentID: unapproved.consentID, text: "replace rich" }),
      )
      expect(denied.code).toBe("RICH_OVERWRITE_DENIED")
      expect(fake.state.kind).toBe("non-text")

      fake.approveRichOverwrite()
      const approved = yield* writeGrant(svc, desktop, { allowRichOverwrite: true })
      expect(approved.richOverwriteApproved).toBe(true)
      const result = yield* svc.writeText({ binding: desktop, consentID: approved.consentID, text: "replace rich" })
      expect(result.outcome).toBe("committed")
      expect(fake.state.kind).toBe("text")
      expect(fake.state.text).toBe("replace rich")
    }),
  )
})

it.effect("receipts and revisions are opaque and scoped, and status readiness does not read the clipboard", () => {
  const fake = makeFakeHost({ text: "readable" })
  const secret = "CANARY-READ-CONTENT"
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const readiness = yield* svc.status({ binding: desktop })
      expect(readiness).toBeInstanceOf(Clipboard.Readiness)
      if (readiness instanceof Clipboard.Readiness) expect(readiness.ready).toBe(true)
      expect(fake.calls.read).toBe(0)
      expect(fake.calls.replace).toBe(0)

      const grant = yield* readGrant(svc, desktop)
      const read = yield* svc.readText({ binding: desktop, consentID: grant.consentID })
      expect(read.text).toBe("readable")
      expect(read.revision).not.toBe(fake.state.hostRevision)
      expect(read.revision.startsWith("rev_")).toBe(true)
      expect(JSON.stringify(read)).not.toContain(fake.state.hostRevision)

      const receipt = yield* svc.status({ binding: desktop, operationID: read.operationID })
      expect(receipt).toBeInstanceOf(Clipboard.OperationReceipt)
      if (receipt instanceof Clipboard.OperationReceipt) {
        expect(receipt.status).toBe("committed")
        expect(receipt.byteCount).toBe(read.byteCount)
        expect(JSON.stringify(receipt)).not.toContain("readable")
        expect(JSON.stringify(receipt)).not.toContain(secret)
      }

      const other = binding({ desktop: "desktop-2" })
      const notFound = yield* Effect.flip(svc.status({ binding: other, operationID: read.operationID }))
      expect(notFound.code).toBe("OPERATION_NOT_FOUND")

      const write = yield* writeGrant(svc, desktop)
      const result = yield* svc.writeText({ binding: desktop, consentID: write.consentID, text: secret })
      expect(JSON.stringify(result)).not.toContain(secret)
      expect(result.revision).not.toBe(fake.state.hostRevision)
    }),
  )
})

it.effect("missing host fails closed and never fabricates readiness", () =>
  Effect.gen(function* () {
    const svc = yield* Clipboard.Service
    const desktop = binding()
    const readiness = yield* svc.status({ binding: desktop })
    expect(readiness).toBeInstanceOf(Clipboard.Readiness)
    if (readiness instanceof Clipboard.Readiness) {
      expect(readiness.ready).toBe(false)
      expect(readiness.reason).toBe("NO_DESKTOP")
    }
    const error = yield* Effect.flip(
      svc.readText({ binding: desktop, consentID: Clipboard.ConsentID.make("none") }),
    )
    expect(error.code).toBe("NO_DESKTOP")
  }).pipe(Effect.provide(Clipboard.unavailableLayer)),
)

it.effect("one-use consent TTL begins after a slow interactive desktop approval", () => {
  const fake = makeFakeHost({ text: "approved content" })
  // The human may leave the OS permission dialog open longer than the TTL.
  fake.state.approvalDelayMs = Clipboard.CONSENT_TTL_MS + 10_000
  return run(
    fake,
    Effect.gen(function* () {
      const service = yield* Clipboard.Service
      const desktop = binding()
      const consent = yield* readGrant(service, desktop)
      const data = yield* service.readText({ binding: desktop, consentID: consent.consentID })
      expect(data.text).toBe("approved content")
      expect(fake.calls.authorize).toBe(1)
      expect(fake.calls.read).toBe(1)
    }),
  )
})

it.effect("authorize denies without host approval and issues no implicit grant", () => {
  const fake = makeFakeHost({ text: "text" })
  fake.state.authorizeDenied = true
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const denied = yield* Effect.flip(svc.authorize({ binding: desktop, action: "read" }))
      expect(denied.code).toBe("CLIPBOARD_DENIED")
      expect(fake.calls.authorize).toBe(1)

      fake.state.authorizeDenied = false
      const grant = yield* svc.authorize({ binding: desktop, action: "read" })
      expect(grant.consentID.startsWith("con_")).toBe(true)
    }),
  )
})

it.effect("read_text distinguishes empty and non-text clipboard items", () => {
  const emptyFake = makeFakeHost({ kind: "empty" })
  const nonTextFake = makeFakeHost({ kind: "non-text" })
  return Effect.gen(function* () {
    const desktop = binding()
    const emptySvc = yield* Clipboard.Service
    const emptyGrant = yield* readGrant(emptySvc, desktop)
    const empty = yield* Effect.flip(emptySvc.readText({ binding: desktop, consentID: emptyGrant.consentID }))
    expect(empty.code).toBe("EMPTY_CLIPBOARD")
  }).pipe(
    Effect.provide(clipboardLayer(emptyFake)),
    Effect.flatMap(() =>
      Effect.gen(function* () {
        const desktop = binding()
        const nonTextSvc = yield* Clipboard.Service
        const nonTextGrant = yield* readGrant(nonTextSvc, desktop)
        const nonText = yield* Effect.flip(
          nonTextSvc.readText({ binding: desktop, consentID: nonTextGrant.consentID }),
        )
        expect(nonText.code).toBe("NON_TEXT")
      }).pipe(Effect.provide(clipboardLayer(nonTextFake))),
    ),
  )
})

it.effect("egress revalidation rejects revocation that happens after admission", () => {
  const fake = makeFakeHost({ text: "must-not-be-read" })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const grant = yield* readGrant(svc, desktop)
      fake.calls.authenticate = 0
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      fake.state.authenticateGate = { started, release }

      const fiber = yield* svc.readText({ binding: desktop, consentID: grant.consentID }).pipe(
        Effect.result,
        Effect.forkChild,
      )
      yield* Deferred.await(started)
      yield* svc.revoke({ binding: desktop, consentID: grant.consentID })
      yield* Deferred.succeed(release, void 0)
      const outcome = yield* Fiber.join(fiber)

      expect(Result.isFailure(outcome)).toBe(true)
      if (Result.isFailure(outcome)) expect(outcome.failure.code).toBe("CONSENT_REVOKED")
      expect(fake.calls.read).toBe(0)
    }),
  )
})

it.effect("operation receipts expire and status reports not found", () => {
  const fake = makeFakeHost({ text: "ephemeral" })
  return run(
    fake,
    Effect.gen(function* () {
      const svc = yield* Clipboard.Service
      const desktop = binding()
      const grant = yield* readGrant(svc, desktop)
      const read = yield* svc.readText({ binding: desktop, consentID: grant.consentID })
      yield* TestClock.adjust(Clipboard.RECEIPT_TTL_MS + 1)
      const error = yield* Effect.flip(svc.status({ binding: desktop, operationID: read.operationID }))
      expect(error.code).toBe("OPERATION_NOT_FOUND")
    }),
  )
})
