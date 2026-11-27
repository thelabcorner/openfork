import { describe, expect, test } from "bun:test"
import { execFile as execFileCallback } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { createSidecarParentPort } from "./sidecar-parent-port"
import type { SidecarMessage } from "./sidecar-protocol"

const execFile = promisify(execFileCallback)

describe("sidecar parent IPC normalization", () => {
  test("preserves utilityProcess message payload and event envelope", () => {
    const sent: SidecarMessage[] = []
    let receive: ((event: { data: unknown }) => void) | undefined
    const port = createSidecarParentPort({
      postMessage: (message) => sent.push(message),
      on: (_event, listener) => { receive = listener },
    }, undefined)
    const message: SidecarMessage = { type: "ready" }
    port.postMessage(message)
    expect(sent).toEqual([message])
    const incoming: unknown[] = []
    port.on("message", (event) => incoming.push(event.data))
    receive?.({ data: { type: "oxp-runtime-trial", trialID: "trial", state: {} } })
    expect(incoming).toEqual([{ type: "oxp-runtime-trial", trialID: "trial", state: {} }])
  })

  test("preserves Node child_process IPC payloads without a utility envelope", () => {
    const emitter = new EventEmitter()
    const sent: SidecarMessage[] = []
    const port = createSidecarParentPort(undefined, {
      connected: true,
      send: (message, callback) => { sent.push(message); callback?.(null); return false },
      on: (event, listener) => { emitter.on(event, listener) },
    })
    const message: SidecarMessage = { type: "oxp-request", id: 7, request: { action: "get-state" } }
    port.postMessage(message)
    expect(sent).toEqual([message])
    const incoming: unknown[] = []
    port.on("message", (event) => incoming.push(event.data))
    emitter.emit("message", { type: "oxp-state", state: { version: 1 } })
    expect(incoming).toEqual([{ type: "oxp-state", state: { version: 1 } }])
  })

  test("treats Node backpressure as queued and rejects disconnected or missing channels", () => {
    const backpressured = createSidecarParentPort(undefined, {
      connected: true,
      send: () => false,
      on: () => undefined,
    })
    expect(() => backpressured.postMessage({ type: "ready" })).not.toThrow()
    const closed = createSidecarParentPort(undefined, {
      connected: false,
      send: () => { throw new Error("must not send after disconnect") },
      on: () => undefined,
    })
    expect(() => closed.postMessage({ type: "ready" })).not.toThrow()
    expect(() => createSidecarParentPort(undefined, undefined)).toThrow("Sidecar parent IPC channel unavailable")
  })

  test("real Node fork preserves advanced IPC values and delivers disconnect", async () => {
    const executable = process.env.OPENFORK_TEST_NODE_EXE
    if (!executable || !existsSync(executable)) return
    const parent = join(dirname(fileURLToPath(import.meta.url)), "sidecar-ipc-node-parent.cjs")
    const { stdout } = await execFile(executable, [parent], {
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 4096,
    })
    expect(JSON.parse(stdout.trim())).toEqual({
      validAdvancedIPC: true,
      received: true,
      exitCode: 0,
      disconnectHandled: true,
      stderrEmpty: true,
    })
  }, 15_000)

  test("registers disconnect using the Node child_process event name", () => {
    const emitter = new EventEmitter()
    const port = createSidecarParentPort(undefined, {
      connected: true,
      send: () => true,
      on: (event, listener) => { emitter.on(event, listener) },
    })
    let disconnected = false
    port.onDisconnect(() => { disconnected = true })
    emitter.emit("disconnect")
    expect(disconnected).toBe(true)
  })
})
