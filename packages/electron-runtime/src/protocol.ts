/**
 * Runtime sidecar protocol — the *framing* layer.
 *
 * Scope note for peer coordination (spec §11 / §16):
 *  - This module owns the lifecycle envelope (start/ready/error/stopped) plus the
 *    correlated request/response and event frames that cross the privileged
 *    host -> utility-process boundary, together with their validators.
 *  - It deliberately does NOT define request payload or event payload schemas.
 *    DR11 owns the bounded host-channel payload surface; DR12 owns the event
 *    payload surface. Both build on `RuntimeCommand`/`RuntimeFrame` here so we
 *    do not grow two competing sidecar protocols.
 *  - It is pure TypeScript with zero Node and zero Electron imports so it can be
 *    consumed from a build script, an Electron main bundle, or a test.
 */

/** Host <-> runtime protocol generation. Bump only with an explicit migration. */
export const RUNTIME_HOST_PROTOCOL = 1 as const

export type RuntimeHostProtocol = typeof RUNTIME_HOST_PROTOCOL

/** Bounds enforced on any untrusted frame crossing the privileged boundary. */
export const RUNTIME_PAYLOAD_LIMITS = {
  maxDepth: 32,
  maxNodes: 10_000,
  maxStringLength: 1024 * 1024,
  maxArrayLength: 10_000,
  maxKeyLength: 1024,
} as const

/** Host -> runtime. */
export type RuntimeCommand =
  | {
      type: "start"
      protocolVersion: RuntimeHostProtocol
      /** Loopback host to bind. Never a non-loopback interface. */
      hostname: string
      /** 0 asks the runtime to bind an ephemeral loopback port. */
      port: number
      /** Basic-auth password for the runtime's loopback listener. */
      password: string
      /** Dedicated host-owned state root. Never a shared standalone root. */
      stateRoot: string
      /**
       * Module specifier the runtime child imports to obtain `{ Server }`.
       * The host owns this resolution; this package never guesses it and never
       * bundles a runtime backend itself.
       */
      runtimeModule: string
    }
  | { type: "stop" }

/** Runtime -> host. */
export type RuntimeFrame =
  | {
      type: "ready"
      protocolVersion: RuntimeHostProtocol
      /**
       * Address the runtime actually bound. Authoritative over the requested
       * port, because a host that asks for port 0 must learn the ephemeral port
       * the listener really got.
       */
      hostname?: string
      port?: number
      /** Optional identity the runtime backend chose to advertise. */
      runtimeVersion?: string
      runtimeBuild?: string
    }
  | { type: "error"; error: { message: string; stack?: string } }
  | { type: "stopped" }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isBoundedString = (value: unknown, max: number, allowEmpty = false): value is string =>
  typeof value === "string" && value.length <= max && (allowEmpty || value.length > 0)

/**
 * Fail-closed structural bound on a frame payload.
 *
 * A privileged channel must not be a memory-pressure vector, so payloads are
 * bounded on depth, node count, string/array/key length, and are restricted to
 * structured-clone-safe primitives. Cycles are rejected rather than walked.
 */
export function isBoundedRuntimePayload(value: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  let nodes = 0
  while (stack.length > 0) {
    const frame = stack.pop()!
    nodes++
    if (nodes > RUNTIME_PAYLOAD_LIMITS.maxNodes) return false
    if (frame.depth > RUNTIME_PAYLOAD_LIMITS.maxDepth) return false
    const item = frame.value
    if (item === null) continue
    if (typeof item === "boolean") continue
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return false
      continue
    }
    if (typeof item === "string") {
      if (item.length > RUNTIME_PAYLOAD_LIMITS.maxStringLength) return false
      continue
    }
    if (typeof item !== "object") return false
    if (Array.isArray(item)) {
      if (item.length > RUNTIME_PAYLOAD_LIMITS.maxArrayLength) return false
      for (const child of item) stack.push({ value: child, depth: frame.depth + 1 })
      continue
    }
    const prototype = Object.getPrototypeOf(item)
    // Only plain objects and arrays survive structured cloning here. Class
    // instances, Maps, Sets, Errors and Dates are rejected so payload meaning
    // cannot depend on a prototype that only one side understands.
    if (prototype !== Object.prototype && prototype !== null) return false
    const entries = Object.entries(item as Record<string, unknown>)
    for (const [key, child] of entries) {
      if (key.length > RUNTIME_PAYLOAD_LIMITS.maxKeyLength) return false
      stack.push({ value: child, depth: frame.depth + 1 })
    }
  }
  return true
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "[::1]", "localhost"])

/**
 * The runtime binds loopback only. A non-loopback bind would move a
 * credential-authenticated agent runtime onto a network interface, so the
 * protocol refuses it rather than trusting the host to have been careful.
 */
export function isLoopbackHostname(value: unknown): value is string {
  return typeof value === "string" && LOOPBACK_HOSTNAMES.has(value.toLowerCase())
}

/** Narrowing parser for a host -> runtime frame. Returns undefined when invalid. */
export function parseRuntimeCommand(value: unknown): RuntimeCommand | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return
  if (value.type === "stop") return { type: "stop" }
  if (value.type === "start") {
    if (value.protocolVersion !== RUNTIME_HOST_PROTOCOL) return
    if (!isLoopbackHostname(value.hostname)) return
    if (!Number.isSafeInteger(value.port) || Number(value.port) < 0 || Number(value.port) > 65535) return
    if (!isBoundedString(value.password, 16 * 1024, true)) return
    if (!isBoundedString(value.stateRoot, 4096)) return
    if (!isBoundedString(value.runtimeModule, 4096)) return
    return {
      type: "start",
      protocolVersion: RUNTIME_HOST_PROTOCOL,
      hostname: value.hostname,
      port: Number(value.port),
      password: value.password,
      stateRoot: value.stateRoot,
      runtimeModule: value.runtimeModule,
    }
  }

  return
}

/** Type guard for a runtime -> host frame. Unknown frames are ignored. */
export function isRuntimeFrame(value: unknown): value is RuntimeFrame {
  if (!isRecord(value) || typeof value.type !== "string") return false
  if (value.type === "ready") {
    if (value.protocolVersion !== RUNTIME_HOST_PROTOCOL) return false
    if (value.hostname !== undefined && !isLoopbackHostname(value.hostname)) return false
    if (value.port !== undefined && (!Number.isSafeInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65535)) {
      return false
    }
    if (value.runtimeVersion !== undefined && !isBoundedString(value.runtimeVersion, 128)) return false
    if (value.runtimeBuild !== undefined && !isBoundedString(value.runtimeBuild, 128)) return false
    return true
  }
  if (value.type === "stopped") return true
  if (value.type === "error") {
    return (
      isRecord(value.error) &&
      isBoundedString(value.error.message, 4096, true) &&
      (value.error.stack === undefined || isBoundedString(value.error.stack, 64 * 1024, true))
    )
  }
  if (value.type === "event") return isBoundedRuntimePayload(value.payload)
  if (value.type === "response") {
    if (!Number.isSafeInteger(value.id) || Number(value.id) < 1) return false
    if (typeof value.ok !== "boolean") return false
    if (value.ok) return isBoundedRuntimePayload(value.payload)
    return (
      isRecord(value.error) &&
      isBoundedString(value.error.message, 4096, true) &&
      (value.error.code === undefined || isBoundedString(value.error.code, 128, true))
    )
  }
  return false
}
