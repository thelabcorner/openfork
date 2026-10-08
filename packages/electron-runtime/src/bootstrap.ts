/**
 * Child-side entry for an embedded OpenFork runtime.
 *
 * This is the reusable counterpart to `spawnRuntime`: a host compiles this file
 * to a real script (OpenFork Desktop compiles `src/main/sidecar.ts` to
 * `out/main/sidecar.js` the same way) and points `SpawnRuntimeOptions.entry` at
 * the result.
 *
 * What is deliberately NOT here:
 *  - no Electron import, so the same entry serves an Electron utilityProcess and
 *    a plain forked Node/Bun child;
 *  - no bundled runtime backend. The host tells us which module to import via
 *    `start.runtimeModule`, so the independently built artifact (DR10) stays an
 *    input rather than something this package embeds;
 *  - no host-specific channel payloads. This speaks only the lifecycle framing
 *    from `src/protocol.ts`; DR11/DR12 layer their schemas on top.
 */
import { ensureLoopbackNoProxy, prepareRuntimeProcessEnv } from "./env.ts"
import {
  isLoopbackHostname,
  parseRuntimeCommand,
  RUNTIME_HOST_PROTOCOL,
  type RuntimeCommand,
  type RuntimeFrame,
} from "./protocol.ts"

/** The backend shape a host's runtime module must expose. */
type RuntimeBackend = {
  Server: {
    listen: (options: {
      port: number
      hostname: string
      username: string
      password: string
      cors?: string[]
    }) => Promise<{ url: string; stop: () => Promise<void> | void }>
  }
}

type ParentPort = {
  postMessage: (message: RuntimeFrame) => void
  on: (event: "message", listener: (event: { data: unknown }) => void) => void
}

function getParentPort(): ParentPort {
  const port = (process as unknown as { parentPort?: ParentPort }).parentPort
  if (!port) throw new Error("Runtime parent port unavailable")
  return port
}

function serializeError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    return { message: error.message, stack: error.stack }
  }
  return { message: String(error) }
}

function fail(error: unknown) {
  parentPort.postMessage({ type: "error", error: serializeError(error) })
  setImmediate(() => process.exit(1))
}

const parentPort = getParentPort()

let listener: { url: string; stop: () => Promise<void> | void } | undefined
let stopping = false

parentPort.on("message", (event) => {
  const command: RuntimeCommand | undefined = parseRuntimeCommand(event.data)
  if (!command) return
  if (command.type === "stop") {
    void stop()
    return
  }
  void start(command)
})

async function start(command: Extract<RuntimeCommand, { type: "start" }>) {
  try {
    // Credentials and the state root are installed here, inside the already
    // isolated child. This is the only process that ever holds the password.
    prepareRuntimeProcessEnv({ password: command.password, stateRoot: command.stateRoot })
    // An inherited corporate HTTP(S)_PROXY must not swallow our own loopback
    // health and event traffic.
    ensureLoopbackNoProxy()

    const backend = (await import(command.runtimeModule)) as RuntimeBackend
    if (typeof backend?.Server?.listen !== "function") {
      throw new Error(`Runtime module ${command.runtimeModule} does not export Server.listen`)
    }
    listener = await backend.Server.listen({
      port: command.port,
      hostname: command.hostname,
      username: process.env.OPENCODE_SERVER_USERNAME ?? "opencode",
      password: command.password,
      cors: ["oc://renderer"],
    })

    const bound = parseListenerURL(listener.url)
    parentPort.postMessage({
      type: "ready",
      protocolVersion: RUNTIME_HOST_PROTOCOL,
      // Report the address actually bound so a host that asked for port 0
      // learns the real port. Fail closed if it is not loopback.
      ...(bound.hostname && isLoopbackHostname(bound.hostname) ? { hostname: bound.hostname } : {}),
      ...(bound.port ? { port: bound.port } : {}),
    })
  } catch (error) {
    fail(error)
  }
}

/**
 * Default request behavior is a typed no-op: DR11 owns the host-channel payload
 * surface. A host that needs requests installs its own handler by importing this
 * module's `setRuntimeRequestHandler` before the host sends `start`.
 */
async function stop() {
  if (stopping) return
  stopping = true
  try {
    await listener?.stop()
  } catch {
    // A listener that cannot close cleanly must not block process teardown.
  } finally {
    listener = undefined
    parentPort.postMessage({ type: "stopped" })
    setImmediate(() => process.exit(0))
  }
}

function parseListenerURL(url: string): { hostname?: string; port?: number } {
  try {
    const parsed = new URL(url)
    return { hostname: parsed.hostname, port: Number(parsed.port) }
  } catch {
    return {}
  }
}

function redact(message: string): string {
  return message
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/[^\s"']*/gi, "[redacted local endpoint]")
    .slice(0, 2048)
}
