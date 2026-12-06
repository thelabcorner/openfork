import { afterEach, describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { Effect } from "effect"
import { Clipboard } from "@/clipboard/typed"
import { ClipboardHostBroker } from "@/clipboard/broker"
import { ClipboardHost } from "../../../desktop/src/main/clipboard/host"
import type { ClipboardBackend } from "../../../desktop/src/main/clipboard/contracts"

/** Entire real sidecar broker <-> desktop host loopback transport; fake OS backend only. */
const CANARY = "source-e2e-clipboard-🧪\n\r\nnext"
const poll = async (check: () => boolean) => {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > 4000) throw new Error("no authenticated clipboard host registration")
    await Bun.sleep(10)
  }
}

const setup = async (approve = true) => {
  const broker = ClipboardHostBroker.make()
  const state = {
    text: CANARY,
    revision: "host:1",
    replacements: 0,
    reads: 0,
    approvals: 0,
    readiness: 0,
    lostAck: false,
  }
  const userCopy = (text: string) => {
    state.text = text
    state.revision = `host:${Number(state.revision.split(":")[1]) + 1}`
  }
  const backend: ClipboardBackend = {
    authenticate: async (binding) => ({ ok: true, binding }),
    readiness: async () => {
      state.readiness++
      return { ready: true, read: true, write: true }
    },
    currentRevision: async () => state.revision,
    readText: async () => {
      state.reads++
      return { kind: "text", text: state.text, revision: state.revision, byteCount: Buffer.byteLength(state.text) }
    },
    replaceText: async (request) => {
      state.replacements++
      if (request.expectedRevision && request.expectedRevision !== state.revision) return { kind: "changed" }
      userCopy(request.text)
      if (state.lostAck) throw new Error("synthetic ACK loss after commit")
      return { kind: "committed", revision: state.revision }
    },
  }
  const sidecar = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const basic = "Basic " + Buffer.from("test-user:test-secret").toString("base64")
      if (req.headers.authorization !== basic) {
        res.writeHead(401)
        res.end()
        return
      }
      const json = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown
      let reply: unknown
      if (req.url === ClipboardHostBroker.CLIPBOARD_HELLO_PATH) {
        const registration = ClipboardHostBroker.decodeRegistration(json)
        reply = registration
          ? broker.register(registration)
          : { data: { accepted: false, brokerProtocolVersion: 1, hostId: "" } }
      } else if (req.url === ClipboardHostBroker.CLIPBOARD_EVENT_PATH) {
        const body = json as { type?: string; hostId?: string; generation?: string }
        if (body.type === "host.stopping") broker.clear({ type: body.type, hostId: body.hostId, generation: body.generation })
        res.writeHead(204)
        res.end()
        return
      } else {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(reply))
    })
  })
  await new Promise<void>((resolve) => sidecar.listen(0, "127.0.0.1", resolve))
  const port = (sidecar.address() as AddressInfo).port
  const host = new ClipboardHost({
    identity: { desktopID: "desktop-e2e", osUserID: "user-sid", osSessionID: "desktop-7", deviceLabel: "Disposable Desktop" },
    backend,
    sidecarProvider: () => ({
      url: `http://127.0.0.1:${port}`, username: "test-user", password: "test-secret",
    }),
    ...(approve ? { approve: async () => {
      state.approvals++
      return true
    } } : {}),
    helloIntervalMs: 30_000,
  })
  await host.start()
  await poll(() => broker.current() !== undefined)
  const binding = await Effect.runPromise(broker.resolve("native:session-e2e"))
  const service = await Effect.runPromise(Clipboard.make(ClipboardHostBroker.makeHostBackend(broker)))
  return {
    host, sidecar, state, userCopy, binding, service, broker,
    close: async () => {
      await host.stop()
      await new Promise<void>((resolve) => sidecar.close(() => resolve()))
    },
  }
}

describe("real clipboard sidecar-to-Electron-host dispatch (disposable backend only)", () => {
  test("the same typed service and authenticated host carry read/write and refuse a newer human copy", async () => {
    const t = await setup()
    try {
      const { binding, service, state } = t
      const status = await Effect.runPromise(service.status({ binding }))
      expect(status).toMatchObject({ ready: true, read: true, write: true })
      expect(state.reads).toBe(0)

      const readConsent = await Effect.runPromise(service.authorize({ binding, action: "read" }))
      const snapshot = await Effect.runPromise(service.readText({ binding, consentID: readConsent.consentID }))
      expect(snapshot.text).toBe(CANARY)
      expect(snapshot.byteCount).toBe(Buffer.byteLength(CANARY))
      expect(state.reads).toBe(1)

      const writeConsent = await Effect.runPromise(service.authorize({
        binding, action: "write", expectedRevision: snapshot.revision,
      }))
      t.userCopy("human copied later")
      const stale = await Effect.runPromise(Effect.flip(service.writeText({
        binding, consentID: writeConsent.consentID, text: "do not overwrite newer user copy", expectedRevision: snapshot.revision,
      })))
      expect(stale.code).toBe("CLIPBOARD_CHANGED")
      expect(state.text).toBe("human copied later")
      expect(state.replacements).toBe(1) // Native CAS was attempted but refused before mutation

      const secondConsent = await Effect.runPromise(service.authorize({ binding, action: "write" }))
      const receipt = await Effect.runPromise(service.writeText({
        binding, consentID: secondConsent.consentID, text: "authorized replacement",
      }))
      expect(receipt.outcome).toBe("committed")
      expect(JSON.stringify(receipt)).not.toContain("authorized replacement")
      expect(state.text).toBe("authorized replacement")
      expect(state.approvals).toBe(3)
    } finally {
      await t.close()
    }
  })

  test("a postcommit lost ACK produces scoped unknown status and cannot replay after human copy", async () => {
    const t = await setup()
    try {
      const { binding, service, state } = t
      state.lostAck = true
      const consent = await Effect.runPromise(service.authorize({ binding, action: "write" }))
      const error = await Effect.runPromise(Effect.flip(service.writeText({
        binding, consentID: consent.consentID, text: "committed before ACK loss",
      })))
      expect(error.code).toBe("OUTCOME_UNKNOWN")
      expect(state.replacements).toBe(1)
      t.userCopy("human copied a newer item")
      const receipt = await Effect.runPromise(service.status({ binding, operationID: error.operationID }))
      expect(receipt).toMatchObject({ status: "outcome_unknown" })
      expect(state.text).toBe("human copied a newer item")
      expect(state.replacements).toBe(1)
    } finally {
      await t.close()
    }
  })

  test("direct loopback write rejects a later human copy even without an explicit model revision", async () => {
    const t = await setup()
    try {
      const consent = await Effect.runPromise(t.service.authorize({ binding: t.binding, action: "write" }))
      t.userCopy("human copy after approval")
      const error = await Effect.runPromise(Effect.flip(t.service.writeText({
        binding: t.binding, consentID: consent.consentID, text: "must not replace the newer copy",
      })))
      expect(error.code).toBe("CLIPBOARD_CHANGED")
      expect(t.state.text).toBe("human copy after approval")
      expect(t.state.replacements).toBe(1)
    } finally {
      await t.close()
    }
  })

  test("without explicit interactive approval, even authenticated loopback requests cannot read/write", async () => {
    const t = await setup(false)
    try {
      const denied = await Effect.runPromise(Effect.flip(t.service.authorize({ binding: t.binding, action: "read" })))
      expect(denied.code).toBe("CLIPBOARD_DENIED")
      expect(t.state.reads).toBe(0)
      expect(t.state.replacements).toBe(0)
    } finally {
      await t.close()
    }
  })
})
