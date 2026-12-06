import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { Effect } from "effect"
import { Clipboard } from "@/clipboard/typed"
import { ClipboardHostBroker } from "@/clipboard/broker"

const PRIVATE = "clipboard-broker-disposable-π📋\nnext line"

const startFakeDesktop = async () => {
  const state = {
    text: PRIVATE,
    revision: "win32:1:7:42",
    authorizations: 0,
    reads: 0,
    writes: 0,
    readiness: 0,
    lostAck: false,
  }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>
      const send = (value: unknown) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(value))
      }
      if (request.headers.authorization !== "Bearer fixture-private-token") {
        response.writeHead(401)
        response.end()
        return
      }
      switch (request.url) {
        case "/v1/clipboard/authenticate":
          send({ ok: true, binding: body.binding })
          return
        case "/v1/clipboard/authorize":
          state.authorizations++
          send({ ok: true, richOverwriteApproved: false })
          return
        case "/v1/clipboard/readiness":
          state.readiness++
          send({ ready: true, read: true, write: true })
          return
        case "/v1/clipboard/read":
          state.reads++
          send({ kind: "text", text: state.text, byteCount: Buffer.byteLength(state.text), revision: state.revision })
          return
        case "/v1/clipboard/write":
          state.writes++
          if (body.expectedRevision && body.expectedRevision !== state.revision) {
            send({ kind: "changed" })
            return
          }
          state.text = String(body.text)
          state.revision = "win32:1:7:43"
          if (state.lostAck) {
            request.socket.destroy()
            return
          }
          send({ kind: "committed", revision: state.revision })
          return
        default:
          response.writeHead(404)
          response.end()
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  const broker = ClipboardHostBroker.make()
  const hello = ClipboardHostBroker.decodeRegistration({
    protocolVersion: 1,
    hostId: "host-fixture",
    hostEpoch: 1,
    connectionId: "fixture-id",
    desktopID: "desktop-A",
    deviceLabel: "Disposable Windows",
    osUserID: "test-SID",
    osSessionID: "7",
    generation: "generation-A",
    capabilities: { readText: true, writeText: true, conditionalWrite: true },
    callbackUrl: `http://127.0.0.1:${port}`,
    callbackToken: "fixture-private-token",
  })
  if (!hello) throw new Error("fixture registration rejected")
  expect(broker.register(hello).data.accepted).toBe(true)
  const binding = await Effect.runPromise(broker.resolve("oxp:test-connector"))
  const service = await Effect.runPromise(Clipboard.make(ClipboardHostBroker.makeHostBackend(broker)))
  return {
    state, broker, service, binding,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe("authenticated sidecar clipboard broker / typed desktop dispatch", () => {
  test("keeps status observational and transports bounded, approved text through the real loopback HTTP protocol", async () => {
    const fixture = await startFakeDesktop()
    try {
      const { service, state, binding } = fixture
      const ready = await Effect.runPromise(service.status({ binding }))
      expect(ready).toMatchObject({ ready: true, read: true, write: true })
      expect(state.reads).toBe(0)
      expect(state.writes).toBe(0)

      const readGrant = await Effect.runPromise(service.authorize({ binding, action: "read" }))
      const snapshot = await Effect.runPromise(service.readText({ binding, consentID: readGrant.consentID }))
      expect(snapshot.text).toBe(PRIVATE)
      expect(snapshot.byteCount).toBe(Buffer.byteLength(PRIVATE))
      expect(state.reads).toBe(1)

      const writeGrant = await Effect.runPromise(service.authorize({
        binding, action: "write", expectedRevision: snapshot.revision,
      }))
      const wrote = await Effect.runPromise(service.writeText({
        binding, consentID: writeGrant.consentID, expectedRevision: snapshot.revision, text: "replaced📋",
      }))
      expect(state.text).toBe("replaced📋")
      expect(state.writes).toBe(1)
      expect(JSON.stringify(wrote)).not.toContain("replaced📋")
      expect(state.authorizations).toBe(2)
    } finally {
      await fixture.close()
    }
  })

  test("rejects stale host generations before network dispatch and cannot replay after a lost ACK", async () => {
    const fixture = await startFakeDesktop()
    try {
      const { service, state, binding, broker } = fixture
      const old = new Clipboard.DesktopBinding({
        principalID: binding.principalID,
        desktopID: binding.desktopID,
        osUserID: binding.osUserID,
        osSessionID: binding.osSessionID,
        generation: Clipboard.ConnectionGeneration.make("stale"),
      })
      const stale = await Effect.runPromise(Effect.flip(service.authorize({ binding: old, action: "read" })))
      expect(stale.code).toBe("WRONG_BINDING")
      expect(state.reads).toBe(0)

      state.lostAck = true
      const writeGrant = await Effect.runPromise(service.authorize({ binding, action: "write" }))
      const result = await Effect.runPromise(Effect.flip(service.writeText({
        binding, consentID: writeGrant.consentID, text: "first-only",
      })))
      expect(result.code).toBe("OUTCOME_UNKNOWN")
      expect(state.text).toBe("first-only")
      expect(state.writes).toBe(1)
      expect(result.operationID).toBeDefined()
      const status = await Effect.runPromise(service.status({
        binding, operationID: result.operationID,
      }))
      expect(status).toMatchObject({ status: "outcome_unknown" })
      expect(state.writes).toBe(1)
      broker.clear({ type: "host.stopping", hostId: "host-fixture", generation: "generation-A" })
      expect(broker.current()).toBeUndefined()
    } finally {
      await fixture.close()
    }
  })

  test("refuses remote callback URLs before registration", () => {
    expect(ClipboardHostBroker.decodeRegistration({
      protocolVersion: 1, hostEpoch: 1, hostId: "h", connectionId: "i",
      desktopID: "d", deviceLabel: "d", osUserID: "u", osSessionID: "s", generation: "g",
      capabilities: { readText: true, writeText: true, conditionalWrite: true },
      callbackUrl: "https://example.com/copy",
      callbackToken: "local-private",
    })).toBeUndefined()
  })
})
