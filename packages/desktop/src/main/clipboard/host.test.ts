import { afterEach, describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import {
  CLIPBOARD_AUTHENTICATE_PATH,
  CLIPBOARD_AUTHORIZE_PATH,
  CLIPBOARD_EVENT_PATH,
  CLIPBOARD_HELLO_PATH,
  CLIPBOARD_READ_PATH,
  CLIPBOARD_READINESS_PATH,
  CLIPBOARD_WRITE_PATH,
  ClipboardHost,
} from "./host"
import type {
  ClipboardBackend,
  ClipboardBackendReadResult,
  ClipboardBackendReplaceResult,
  ClipboardBinding,
} from "./contracts"

type ReplaceMode = "normal" | "lost-ack"

const CANARY = "clipboard-test-canary-🏳️‍🌈\nline-two\r\nline-three"

const makeFakeBackend = () => {
  const state = {
    kind: "text" as "text" | "empty" | "non-text",
    text: "",
    hostRevision: "host:1",
    counter: 1,
    replaceMode: "normal" as ReplaceMode,
    calls: { authenticate: 0, readiness: 0, read: 0, replace: 0 },
  }
  const nextRevision = () => `host:${++state.counter}`
  const backend: ClipboardBackend = {
    authenticate: async (binding) => {
      state.calls.authenticate++
      return { ok: true, binding }
    },
    readiness: async () => {
      state.calls.readiness++
      return { ready: true, read: true, write: true }
    },
    currentRevision: async () => state.hostRevision,
    readText: async (): Promise<ClipboardBackendReadResult> => {
      state.calls.read++
      if (state.kind === "empty") return { kind: "empty" }
      if (state.kind === "non-text") return { kind: "non-text" }
      const byteCount = Buffer.byteLength(state.text, "utf8")
      return { kind: "text", text: state.text, byteCount, revision: state.hostRevision }
    },
    replaceText: async ({ text, expectedRevision }): Promise<ClipboardBackendReplaceResult> => {
      state.calls.replace++
      if (expectedRevision !== null && expectedRevision !== state.hostRevision) return { kind: "changed" }
      state.kind = "text"
      state.text = text
      state.hostRevision = nextRevision()
      if (state.replaceMode === "lost-ack") throw new Error("transport lost after commit")
      return { kind: "committed", revision: state.hostRevision }
    },
  }
  return {
    backend,
    state,
    calls: state.calls,
    seed: (text: string) => {
      state.kind = "text"
      state.text = text
      state.hostRevision = nextRevision()
    },
  }
}

type HelloRecord = { url: string; authorization: string | undefined; body: Record<string, unknown> }

const poll = async <T>(read: () => T | undefined, label: string, timeoutMs = 5_000): Promise<T> => {
  const started = Date.now()
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const listen = (server: ReturnType<typeof createServer>): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
  })

const closeServer = (server: ReturnType<typeof createServer>) =>
  new Promise<void>((resolve) => server.close(() => resolve()))

describe("ClipboardHost authenticated desktop owner (fake backend)", () => {
  const cleanup: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanup.length > 0) await cleanup.pop()!()
  })

  const setup = async (replaceMode: ReplaceMode = "normal", consent = true) => {
    const records: HelloRecord[] = []
    const sidecar = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        records.push({
          url: req.url ?? "",
          authorization: req.headers["authorization"],
          body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
        })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ data: { accepted: true, brokerProtocolVersion: 1, hostId: "test-host" } }))
      })
    })
    const sidecarPort = await listen(sidecar)
    cleanup.push(() => closeServer(sidecar))

    const fake = makeFakeBackend()
    fake.state.replaceMode = replaceMode
    fake.seed(CANARY)

    const logged: string[] = []
    const host = new ClipboardHost({
      identity: {
        desktopID: "desktop-test-1",
        osUserID: "os-user-1",
        osSessionID: "os-session-1",
        deviceLabel: "Test Desktop",
      },
      backend: fake.backend,
      ...(consent ? { approve: async () => true } : {}),
      generation: "generation-1",
      sidecarProvider: () => ({ url: `http://127.0.0.1:${sidecarPort}`, username: "sidecar-user", password: "sidecar-pass" }),
      helloIntervalMs: 60_000,
      helloBackoffMs: [10],
      helloTimeoutMs: 2_000,
      logger: {
        log: (message) => logged.push(message),
        error: (message) => logged.push(message),
      },
    })
    await host.start()
    cleanup.push(() => host.stop())

    const hello = await poll(() => records.find((record) => record.url === CLIPBOARD_HELLO_PATH), "clipboard hello")
    const token = String(hello.body["callbackToken"])
    const binding = host.bindingFor("session:test-session")

    const call = async (path: string, body: unknown, bearer = token) => {
      const response = await fetch(`${host.callbackUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} }
    }

    return { host, fake, records, hello, token, binding, call, logged }
  }

  test("registers a loopback callback with Basic auth and memory-only bearer", async () => {
    const { hello, token, host } = await setup()
    expect(hello.authorization?.startsWith("Basic ")).toBe(true)
    expect(hello.body["protocolVersion"]).toBe(1)
    expect(hello.body["desktopID"]).toBe("desktop-test-1")
    expect(hello.body["osUserID"]).toBe("os-user-1")
    expect(hello.body["osSessionID"]).toBe("os-session-1")
    expect(hello.body["generation"]).toBe("generation-1")
    expect(hello.body["callbackUrl"]).toBe(host.callbackUrl)
    expect(host.callbackUrl).toStartWith("http://127.0.0.1:")
    expect(hello.body["connectionId"]).toBe(token)
    expect(JSON.stringify(hello.body)).not.toContain(CANARY)
  })

  test("rejects requests without the loopback bearer", async () => {
    const { call, binding } = await setup()
    const response = await call(CLIPBOARD_READINESS_PATH, { binding }, "")
    expect(response.status).toBe(401)
  })

  test("status/readiness never reads or probes the clipboard", async () => {
    const { call, binding, fake } = await setup()
    const response = await call(CLIPBOARD_READINESS_PATH, { binding })
    expect(response.body).toEqual({ ready: true, read: true, write: true })
    expect(fake.calls.readiness).toBe(1)
    expect(fake.calls.read).toBe(0)
  })

  test("read returns the exact snapshot and a revision; write replaces it", async () => {
    const { call, binding, fake } = await setup()
    expect((await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "read" })).body["ok"]).toBe(true)
    const read = await call(CLIPBOARD_READ_PATH, { binding, maxBytes: 64 * 1024 })
    expect(read.body).toMatchObject({ kind: "text", text: CANARY, byteCount: Buffer.byteLength(CANARY, "utf8") })
    const revision = String(read.body["revision"])

    expect((await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "write" })).body["ok"]).toBe(true)
    const write = await call(CLIPBOARD_WRITE_PATH, {
      binding,
      text: "replacement-✅\nsecond line",
      expectedRevision: revision,
      allowRichOverwrite: false,
      operationID: "op_write_1",
    })
    expect(write.body["kind"]).toBe("committed")
    expect(fake.state.text).toBe("replacement-✅\nsecond line")
  })

  test("a different desktop/OS session/generation binding is denied before OS access", async () => {
    const { call, binding, fake } = await setup()
    const wrong = { ...binding, osSessionID: "other-session" } as ClipboardBinding
    const auth = await call(CLIPBOARD_AUTHENTICATE_PATH, { binding: wrong })
    expect(auth.body).toEqual({ ok: false, reason: "mismatch" })
    const read = await call(CLIPBOARD_READ_PATH, { binding: wrong })
    expect(read.body).toEqual({ kind: "denied" })
    const gen = await call(CLIPBOARD_READ_PATH, { binding: { ...binding, generation: "old-generation" } })
    expect(gen.body).toEqual({ kind: "denied" })
    expect(fake.calls.read).toBe(0)
  })

  test("lost ACK returns unknown and never replays the same operation", async () => {
    const { call, binding, fake } = await setup("lost-ack")
    expect((await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "write" })).body["ok"]).toBe(true)
    const first = await call(CLIPBOARD_WRITE_PATH, {
      binding,
      text: "first-write",
      expectedRevision: null,
      allowRichOverwrite: false,
      operationID: "op_lost_ack",
    })
    expect(first.body["kind"]).toBe("unknown")
    expect(fake.calls.replace).toBe(1)

    expect((await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "write" })).body["ok"]).toBe(true)
    const replay = await call(CLIPBOARD_WRITE_PATH, {
      binding,
      text: "first-write",
      expectedRevision: null,
      allowRichOverwrite: false,
      operationID: "op_lost_ack",
    })
    // A fresh approval pins a NEW clipboard revision. Reusing an uncertain
    // operation ID with a different precondition conflicts; it never replays.
    expect(replay.body["kind"]).toBe("failed-before-commit")
    expect(fake.calls.replace).toBe(1)
  })

  test("never logs clipboard payload bytes", async () => {
    const { call, binding, logged } = await setup()
    await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "read" })
    await call(CLIPBOARD_READ_PATH, { binding, maxBytes: 64 * 1024 })
    await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "write" })
    await call(CLIPBOARD_WRITE_PATH, {
      binding,
      text: CANARY,
      expectedRevision: null,
      allowRichOverwrite: false,
      operationID: "op_log_canary",
    })
    expect(logged.join("\n")).not.toContain(CANARY)
    expect(logged.join("\n")).not.toContain("clipboard-test-canary")
  })

  test("denies unapproved read/write and consumes the exact action approval once", async () => {
    const { call, binding, fake } = await setup()
    expect((await call(CLIPBOARD_READ_PATH, { binding })).body).toEqual({ kind: "denied" })
    expect((await call(CLIPBOARD_WRITE_PATH, { binding, text: "unauthorized", operationID: "op_denied" })).body)
      .toEqual({ kind: "denied" })
    expect(fake.calls.read).toBe(0)
    expect(fake.calls.replace).toBe(0)
    expect((await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "read" })).body["ok"]).toBe(true)
    expect((await call(CLIPBOARD_READ_PATH, { binding })).body["kind"]).toBe("text")
    expect((await call(CLIPBOARD_READ_PATH, { binding })).body).toEqual({ kind: "denied" })
    expect(fake.calls.read).toBe(1)
  })

  test("missing interactive consent callback denies an authenticated caller", async () => {
    const { call, binding, fake } = await setup("normal", false)
    const approved = await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "read" })
    expect(approved.body).toEqual({ ok: false, reason: "denied" })
    expect((await call(CLIPBOARD_READ_PATH, { binding })).body).toEqual({ kind: "denied" })
    expect(fake.calls.read).toBe(0)
  })

  test("direct writes also guard a newer human copy made after approval", async () => {
    const { call, binding, fake } = await setup()
    expect((await call(CLIPBOARD_AUTHORIZE_PATH, { binding, action: "write" })).body["ok"]).toBe(true)
    fake.seed("newer human copied text")
    const result = await call(CLIPBOARD_WRITE_PATH, {
      binding, text: "stale agent replacement", operationID: "op_after_approval_human_copy",
    })
    expect(result.body["kind"]).toBe("changed")
    expect(fake.state.text).toBe("newer human copied text")
    expect(fake.calls.replace).toBe(1)
  })

  test("stop emits a stopping event so the sidecar drops the generation", async () => {
    const { host, records } = await setup()
    await host.stop()
    const event = await poll(() => records.find((record) => record.url === CLIPBOARD_EVENT_PATH), "stopping event")
    expect(event.body["type"]).toBe("host.stopping")
    expect(event.body["generation"]).toBe("generation-1")
  })
})
