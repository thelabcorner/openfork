import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createWindowsNativeBackend } from "./win32-backend"
import { createClipboardService } from "./service"
import type { ClipboardBinding } from "./contracts"
import type {
  WindowsClipboardNativePort,
  WindowsClipboardNativeReadResult,
  WindowsClipboardNativeReplaceResult,
  WindowsClipboardNativeWriteInput,
} from "./win32-native"

const USER_SID = "S-1-5-21-1000"
const SESSION_ID = "1"
const PLAIN_FORMATS = new Set(["CF_UNICODETEXT", "CF_TEXT", "CF_OEMTEXT", "CF_LOCALE"])

const binding = (overrides: Partial<ClipboardBinding> = {}): ClipboardBinding => ({
  principalID: "principal-1",
  desktopID: "desktop-1",
  osUserID: USER_SID,
  osSessionID: SESSION_ID,
  generation: "gen-1",
  ...overrides,
})

const createFakeWindows = () => {
  const state = {
    userSID: USER_SID,
    sessionId: SESSION_ID,
    formats: ["CF_UNICODETEXT"] as string[],
    text: "",
    sequence: 1,
    loadCalls: 0,
    loadFails: false,
    identityCalls: 0,
    identityOk: true,
    readCalls: 0,
    readThrows: false,
    readBusyCount: 0,
    replaceCalls: 0,
    replaceThrows: false,
    openFailures: 0,
    stagingFails: false,
    setFails: false,
    lockDepth: 0,
    maxLockDepth: 0,
    revisionChecksUnderLock: 0,
    emptyCalls: 0,
    emptyWhileLocked: true,
    setCalls: 0,
  }

  const revision = (sequence = state.sequence) => `win32:1:${state.sessionId}:${sequence}`
  const enter = () => {
    state.lockDepth++
    if (state.lockDepth > state.maxLockDepth) state.maxLockDepth = state.lockDepth
  }
  const leave = () => {
    state.lockDepth--
  }

  const port: WindowsClipboardNativePort = {
    identity: () => {
      state.identityCalls++
      if (!state.identityOk) return { ok: false, error: "identity-unavailable" }
      return { ok: true, userSID: state.userSID, sessionId: state.sessionId }
    },
    readiness: () => ({ ready: true, read: true, write: true }),
    currentRevision: () => revision(),
    readText: (maxBytes: number): WindowsClipboardNativeReadResult => {
      state.readCalls++
      if (state.readThrows) throw new Error("native read failed")
      if (state.readBusyCount > 0) {
        state.readBusyCount--
        return { status: "busy" }
      }
      enter()
      try {
        if (state.formats.length === 0) return { status: "empty" }
        if (!state.formats.includes("CF_UNICODETEXT")) return { status: "non-text" }
        const byteCount = new TextEncoder().encode(state.text).byteLength
        if (byteCount > maxBytes) return { status: "oversized", byteCount }
        return { status: "text", text: state.text, byteCount, revision: revision() }
      } finally {
        leave()
      }
    },
    replaceText: (input: WindowsClipboardNativeWriteInput): WindowsClipboardNativeReplaceResult => {
      state.replaceCalls++
      if (state.replaceThrows) throw new Error("native replace crashed")
      if (state.openFailures > 0) {
        state.openFailures--
        return { status: "busy" }
      }
      enter()
      try {
        if (input.expectedRevision !== null) {
          // The real addon checks this after OpenClipboard, before staging or
          // EmptyClipboard. Keeping the fake's check inside enter()/leave()
          // proves the backend never performs a separate unlocked compare.
          state.revisionChecksUnderLock++
          if (input.expectedRevision !== revision()) return { status: "changed", revision: revision() }
        }

        const rich = state.formats.some((format) => !PLAIN_FORMATS.has(format))
        if (rich && !input.allowRichOverwrite) {
          return { status: "rich-overwrite-required", revision: revision() }
        }

        // Stage/validate before emptying.
        if (state.stagingFails) return { status: "failed-before-commit" }

        state.emptyCalls++
        state.emptyWhileLocked = state.emptyWhileLocked && state.lockDepth > 0
        state.formats = []
        state.text = ""
        state.sequence++

        if (state.setFails) return { status: "partial" }

        state.setCalls++
        state.formats = ["CF_UNICODETEXT"]
        state.text = input.text
        state.sequence++
        return { status: "committed", revision: revision() }
      } finally {
        leave()
      }
    },
  }

  const load = () => {
    state.loadCalls++
    if (state.loadFails) throw new Error("addon missing")
    return port
  }

  return { state, port, load }
}

const backendFor = (fake: ReturnType<typeof createFakeWindows>) =>
  createWindowsNativeBackend({ loadNative: fake.load })

describe("windows native clipboard backend", () => {
  test("stays cold until an admitted backend call and verifies the OS identity", async () => {
    const fake = createFakeWindows()
    const backend = backendFor(fake)

    expect(fake.state.loadCalls).toBe(0)
    const readiness = await backend.readiness(binding())
    expect(fake.state.loadCalls).toBe(1)
    expect(readiness).toMatchObject({ ready: true, read: true, write: true })

    const wrongUser = await backend.authenticate(binding({ osUserID: "S-1-5-21-9999" }))
    expect(wrongUser).toEqual({ ok: false, reason: "mismatch" })
    const wrongSession = await backend.authenticate(binding({ osSessionID: "2" }))
    expect(wrongSession).toEqual({ ok: false, reason: "mismatch" })
    expect(fake.state.readCalls).toBe(0)
    expect(fake.state.replaceCalls).toBe(0)
  })

  test("reads exact Unicode, tabs and newlines under the clipboard lock", async () => {
    const fake = createFakeWindows()
    fake.state.text = "line1\r\nline2\nline3\ttab \u00e9 \u{1F600} \u4f60\u597d <>&"
    fake.state.sequence = 7
    const backend = backendFor(fake)

    const result = await backend.readText({ binding: binding(), maxBytes: 1024 })

    expect(result.kind).toBe("text")
    if (result.kind === "text") {
      expect(result.text).toBe(fake.state.text)
      expect(result.byteCount).toBe(new TextEncoder().encode(fake.state.text).byteLength)
      expect(result.revision).toBe("win32:1:1:7")
    }
    expect(fake.state.maxLockDepth).toBe(1)
    expect(fake.state.lockDepth).toBe(0)
  })

  test("distinguishes empty, non-text, oversized and busy reads without decoding rich formats", async () => {
    const fake = createFakeWindows()
    const backend = backendFor(fake)

    fake.state.formats = []
    expect(await backend.readText({ binding: binding(), maxBytes: 64 })).toEqual({ kind: "empty" })

    fake.state.formats = ["CF_HTML", "CF_RTF"]
    fake.state.text = "<b>not plain text</b>"
    expect(await backend.readText({ binding: binding(), maxBytes: 64 })).toEqual({ kind: "non-text" })

    fake.state.formats = ["CF_UNICODETEXT"]
    fake.state.text = "\u4f60".repeat(64)
    const oversize = await backend.readText({ binding: binding(), maxBytes: 10 })
    expect(oversize).toEqual({ kind: "oversized", byteCount: new TextEncoder().encode(fake.state.text).byteLength })

    fake.state.readBusyCount = 1
    expect(await backend.readText({ binding: binding(), maxBytes: 64 })).toEqual({ kind: "unavailable" })
  })

  test("compares the opaque revision and replaces inside one ownership window", async () => {
    const fake = createFakeWindows()
    fake.state.text = "original\r\nline"
    fake.state.sequence = 3
    const backend = backendFor(fake)

    const observed = await backend.readText({ binding: binding(), maxBytes: 1024 })
    expect(observed.kind).toBe("text")
    if (observed.kind !== "text") throw new Error("expected text")

    const replacement = "replacement\n\u00e9\u{1F600}\r\n"
    const result = await backend.replaceText({
      binding: binding(),
      text: replacement,
      expectedRevision: observed.revision,
      allowRichOverwrite: false,
      operationID: "op-1",
    })

    expect(result.kind).toBe("committed")
    if (result.kind === "committed") expect(result.revision).not.toBe(observed.revision)
    expect(fake.state.revisionChecksUnderLock).toBe(1)
    expect(fake.state.emptyCalls).toBe(1)
    expect(fake.state.emptyWhileLocked).toBe(true)
    expect(fake.state.maxLockDepth).toBe(1)
    expect(fake.state.text).toBe(replacement)
    expect(fake.state.formats).toEqual(["CF_UNICODETEXT"])
  })

  test("a stale revision never empties the user's newer clipboard item", async () => {
    const fake = createFakeWindows()
    fake.state.text = "old"
    fake.state.sequence = 3
    const backend = backendFor(fake)

    const observed = await backend.readText({ binding: binding(), maxBytes: 1024 })
    if (observed.kind !== "text") throw new Error("expected text")

    // A human copy wins before the agent write.
    fake.state.sequence = 4
    fake.state.text = "human copy"
    fake.state.formats = ["CF_UNICODETEXT"]

    const result = await backend.replaceText({
      binding: binding(),
      text: "agent write",
      expectedRevision: observed.revision,
      allowRichOverwrite: false,
      operationID: "op-stale",
    })

    expect(result.kind).toBe("changed")
    expect(fake.state.emptyCalls).toBe(0)
    expect(fake.state.text).toBe("human copy")
  })

  test("requires explicit approval before discarding a rich item", async () => {
    const fake = createFakeWindows()
    fake.state.formats = ["CF_UNICODETEXT", "CF_HTML", "CF_RTF"]
    fake.state.text = "styled"
    fake.state.sequence = 5
    const backend = backendFor(fake)

    const denied = await backend.replaceText({
      binding: binding(),
      text: "plain",
      expectedRevision: null,
      allowRichOverwrite: false,
      operationID: "op-rich-1",
    })
    expect(denied.kind).toBe("rich-overwrite-required")
    expect(fake.state.emptyCalls).toBe(0)
    expect(fake.state.text).toBe("styled")

    const approved = await backend.replaceText({
      binding: binding(),
      text: "plain",
      expectedRevision: null,
      allowRichOverwrite: true,
      operationID: "op-rich-2",
    })
    expect(approved.kind).toBe("committed")
    expect(fake.state.emptyCalls).toBe(1)
    expect(fake.state.formats).toEqual(["CF_UNICODETEXT"])
  })

  test("stages before emptying and reports a partial write distinctly", async () => {
    const fake = createFakeWindows()
    fake.state.text = "keep me"
    fake.state.sequence = 9
    const backend = backendFor(fake)

    fake.state.stagingFails = true
    const beforeCommit = await backend.replaceText({
      binding: binding(),
      text: "new",
      expectedRevision: null,
      allowRichOverwrite: false,
      operationID: "op-stage",
    })
    expect(beforeCommit.kind).toBe("failed-before-commit")
    expect(fake.state.emptyCalls).toBe(0)
    expect(fake.state.text).toBe("keep me")

    fake.state.stagingFails = false
    fake.state.setFails = true
    const partial = await backend.replaceText({
      binding: binding(),
      text: "new",
      expectedRevision: null,
      allowRichOverwrite: false,
      operationID: "op-partial",
    })
    expect(partial.kind).toBe("partial")
    expect(fake.state.emptyCalls).toBe(1)
    expect(fake.state.setCalls).toBe(0)
    expect(fake.state.text).toBe("")
  })

  test("maps busy, load failure, read failure and post-dispatch replace failure truthfully", async () => {
    const fake = createFakeWindows()
    const backend = backendFor(fake)

    fake.state.openFailures = 1
    expect(
      await backend.replaceText({
        binding: binding(),
        text: "x",
        expectedRevision: null,
        allowRichOverwrite: false,
        operationID: "op-busy",
      }),
    ).toEqual({ kind: "busy" })

    fake.state.loadFails = true
    fake.state.identityCalls = 0
    const unavailableFake = createFakeWindows()
    unavailableFake.state.loadFails = true
    const unavailableBackend = backendFor(unavailableFake)
    expect(await unavailableBackend.authenticate(binding())).toEqual({ ok: false, reason: "unavailable" })
    expect(await unavailableBackend.readText({ binding: binding(), maxBytes: 32 })).toEqual({ kind: "unavailable" })
    expect(await unavailableBackend.readiness(binding())).toEqual({
      ready: false,
      read: false,
      write: false,
      reason: "unavailable",
    })

    fake.state.loadFails = false
    fake.state.readThrows = true
    expect(await backend.readText({ binding: binding(), maxBytes: 32 })).toEqual({ kind: "unavailable" })

    fake.state.readThrows = false
    fake.state.replaceThrows = true
    expect(
      await backend.replaceText({
        binding: binding(),
        text: "x",
        expectedRevision: null,
        allowRichOverwrite: false,
        operationID: "op-crash",
      }),
    ).toEqual({ kind: "unknown" })
  })

  test("service-level expectedRevision round-trips through the native host revision", async () => {
    const fake = createFakeWindows()
    fake.state.text = "before"
    fake.state.sequence = 11
    const service = createClipboardService({ backend: backendFor(fake) })

    const read = await service.readText({ binding: binding() })
    expect(read.text).toBe("before")

    const write = await service.writeText({ binding: binding(), text: "after\n\u4f60", expectedRevision: read.revision })
    expect(write.outcome).toBe("committed")
    expect(write.revision).not.toBeNull()
    expect(fake.state.revisionChecksUnderLock).toBe(1)
    expect(fake.state.text).toBe("after\n\u4f60")

    // Reusing the consumed service revision cannot authorize another write.
    await expect(
      service.writeText({ binding: binding(), text: "again", expectedRevision: read.revision }),
    ).rejects.toMatchObject({ code: "STALE_REVISION" })
    expect(fake.state.emptyCalls).toBe(1)
  })

  test("native source uses a real owner HWND and orders compare/stage/empty safely", () => {
    // This path cannot be executed against the real clipboard in tests. Guard
    // the ownership invariants in source so the OpenClipboard(NULL) regression
    // cannot return unnoticed.
    const sourcePath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "..",
      "native",
      "clipboard",
      "src",
      "clipboard_win32.cc",
    )
    const source = readFileSync(sourcePath, "utf8")

    expect(source).not.toContain("OpenClipboard(nullptr)")
    expect(source.match(/OpenClipboard\(owner\)/g)?.length).toBe(1)
    // Both read and replacement obtain the hidden owner before opening.
    expect(source.match(/EnsureOwnerWindow\(&owner_error\)/g)?.length).toBe(2)
    expect(source.match(/ClipboardLock lock\(owner\)/g)?.length).toBe(2)

    const replaceStart = source.indexOf("napi_value ReplaceText")
    expect(replaceStart).toBeGreaterThan(-1)
    const replace = source.slice(replaceStart)

    const lock = replace.indexOf("ClipboardLock lock(owner)")
    const revision = replace.indexOf("expected != current")
    const staged = replace.indexOf("GlobalAlloc")
    const empty = replace.indexOf("EmptyClipboard()")

    expect(lock).toBeGreaterThan(-1)
    expect(revision).toBeGreaterThan(lock)
    expect(staged).toBeGreaterThan(revision)
    expect(empty).toBeGreaterThan(staged)
  })
})
