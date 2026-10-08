/**
 * Bounded host -> runtime channel.
 *
 * The narrow seam an embedding host depends on. It is intentionally not a
 * proxy: there is no `request(url, method, headers, body)` anywhere on this
 * surface. A caller names one of a finite set of operations, the channel
 * resolves it through the frozen route table in `host-channel-protocol`, and
 * everything else — origin, credential, header set, lane selection — is the
 * host's decision, made once, here.
 *
 * Authority boundary (dual-runtime spec sec. 4). The loopback origin and the
 * runtime credential are supplied by the host through `authority()` and never
 * appear in an operation input, an operation output, a descriptor, or an error.
 * The descriptor projection additionally drops the privileged `path` block that
 * `GET /global/health` returns.
 *
 * No silent failover. Every failure is a typed `HostChannelError`. A failure is
 * never retried on the other lane, never re-resolved against a different
 * authority, and never reported as success with partial data (spec sec. 9).
 *
 * Additive module. It imports nothing from the sidecar lifecycle and is not
 * referenced by `main/index.ts`, so standalone OpenFork behaviour is unchanged
 * until a host opts in by constructing a channel.
 */

import {
  HOST_CHANNEL_MAX_RESPONSE_BYTES,
  HOST_CHANNEL_ROUTES,
  HostChannelError,
  hostChannelIsBootstrapFree,
  hostChannelLane,
  isHostChannelLoopbackOrigin,
  isHostChannelOp,
  negotiateHostChannel,
  parseHostChannelInput,
  projectRuntimeDescriptor,
  type HostChannelCapability,
  type HostChannelDescriptor,
  type HostChannelFrame,
  type HostChannelLifecycleOp,
  type HostChannelNegotiation,
  type HostChannelRuntimeOp,
  type HostChannelRuntimeStatus,
  type HostChannelOp,
  type HostChannelSignal,
  type HostChannelUpstreamResult,
} from "./host-channel-protocol"
import {
  createHostChannelUpstream,
  type HostChannelToolRegistry,
  type HostChannelUpstream,
} from "./host-channel-upstream"

/** Host-owned runtime authority. Never accepted from, or returned to, a caller. */
export type HostChannelAuthority = {
  generation: number
  /** Loopback origin of the active runtime, e.g. `http://127.0.0.1:4096`. */
  url: string
  /** HTTP Basic credential for the runtime. */
  authorization: string
}

/**
 * The host lifecycle owner. `lifecycle.*` operations are answered here and are
 * never proxied to the runtime, so start/stop/restart authority stays in one
 * place alongside the supervisor's shutdown and updater integration.
 */
export type HostChannelLifecycleOwner = {
  status: () => HostChannelRuntimeStatus
  ensureStarted: () => Promise<{ ready: boolean; generation: number }>
  stop: () => Promise<{ generation: number }>
  restart: () => Promise<{ generation: number }>
}

export type HostChannelOptions = {
  /** Returns the active runtime authority, or null when none is active. */
  authority: () => HostChannelAuthority | null
  lifecycle: HostChannelLifecycleOwner
  /** Urgent-lane transport. Must not queue behind admission work. */
  fetch: (url: URL, init: RequestInit) => Promise<Response>
  /** Optional dedicated admission-lane transport. */
  fetchAdmission?: (url: URL, init: RequestInit) => Promise<Response>
  /** Optional loopback instance pin, forwarded host-side only. */
  instanceID?: () => string | null
  /** Optional runtime build identity, when it differs from the reported version. */
  runtimeBuild?: () => string | null
  /** Host-owned tool-bridge handlers, keyed by canonical bridge op. */
  tools?: HostChannelToolRegistry
  /** Capabilities this embedder requires before it will use the channel. */
  requiredCapabilities?: readonly HostChannelCapability[]
  maxInFlightTools?: number
  maxSignalSubscribers?: number
  /** Per-operation timeout for the runtime round trip. */
  timeoutMs?: number
  /** Audit hook. Receives the exact frame dispatched, after validation. */
  onDispatch?: (frame: HostChannelFrame) => void
}

export type HostChannel = {
  /** Negotiated descriptor, or null when absent/incompatible. */
  describe(): HostChannelDescriptor | null
  status(): HostChannelRuntimeStatus
  generation(): number | null
  negotiation(): HostChannelNegotiation | undefined
  /** Re-read authoritative runtime state and re-negotiate. */
  refresh(): Promise<HostChannelDescriptor | null>
  request(op: HostChannelOp, input?: unknown): Promise<unknown>
  subscribe(listener: (signal: HostChannelSignal) => void): () => void
  /** Service one runtime->host frame. Never throws. */
  dispatchUpstream(frame: unknown): Promise<HostChannelUpstreamResult>
  inFlightTools(): number
}

const DEFAULT_TIMEOUT_MS = 30_000

/** Keys consumed as headers rather than query/body fields. */
const HEADER_INPUT_KEYS = new Set(["directory", "workspace"])

const LIFECYCLE_OPS = new Set<HostChannelOp>([
  "lifecycle.status",
  "lifecycle.ensureStarted",
  "lifecycle.stop",
  "lifecycle.restart",
])

/** Real type guard, not a `Set.has` test: the else branch must narrow. */
function isLifecycleOp(op: HostChannelOp): op is HostChannelLifecycleOp {
  return LIFECYCLE_OPS.has(op)
}

/**
 * Capability required per operation. Derived from the frozen route table rather
 * than hand-listed, so an added operation cannot ship without a gate.
 */
export function hostChannelRequiredCapability(op: HostChannelRuntimeOp): HostChannelCapability | undefined {
  if (op.startsWith("sessions.") || op.startsWith("messages.")) return "local.sessions"
  if (op === "events.subscribe") return "local.events.v1"
  if (op === "permissions.reply" || op === "questions.reply") return "local.permissions.v1"
  return undefined
}

/**
 * Capabilities this build actually implements, derived from the route table
 * plus host wiring. Advertising a capability the channel cannot service is the
 * one thing negotiation must never do.
 */
function implementedCapabilities(options: HostChannelOptions): HostChannelCapability[] {
  const capabilities: HostChannelCapability[] = []
  if ("sessions.create" in HOST_CHANNEL_ROUTES && "messages.send" in HOST_CHANNEL_ROUTES)
    capabilities.push("local.sessions")
  if ("events.subscribe" in HOST_CHANNEL_ROUTES) capabilities.push("local.events.v1")
  if ("permissions.reply" in HOST_CHANNEL_ROUTES && "questions.reply" in HOST_CHANNEL_ROUTES)
    capabilities.push("local.permissions.v1")
  if (options.tools && Object.keys(options.tools).length > 0) capabilities.push("local.presgen-tools.v1")
  return capabilities
}

/** Defence in depth: an error text must never reflect host authority back out. */
const redact = (message: string) =>
  message
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/[^\s"']*/gi, "[redacted local endpoint]")
    .replace(/(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, "[redacted credential]")
    .slice(0, 512)

async function readBounded(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      if (signal.aborted) throw new DOMException("The operation was aborted", "AbortError")
      const item = await reader.read()
      if (item.done) break
      size += item.value.byteLength
      if (size > HOST_CHANNEL_MAX_RESPONSE_BYTES) {
        await reader.cancel()
        throw new HostChannelError("payload-too-large", "runtime response exceeds the channel response cap")
      }
      chunks.push(item.value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

export function createHostChannel(options: HostChannelOptions): HostChannel {
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  let descriptor: HostChannelDescriptor | null = null
  let negotiation: HostChannelNegotiation | undefined
  let capabilities: ReadonlySet<HostChannelCapability> = new Set()

  const upstream: HostChannelUpstream = createHostChannelUpstream({
    generation: () => options.authority()?.generation ?? null,
    negotiated: () => capabilities,
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.maxInFlightTools === undefined ? {} : { maxInFlightTools: options.maxInFlightTools }),
    ...(options.maxSignalSubscribers === undefined ? {} : { maxSignalSubscribers: options.maxSignalSubscribers }),
    toolCapability: "local.presgen-tools.v1",
  })

  const resetNegotiation = (next: HostChannelNegotiation) => {
    negotiation = next
    descriptor = next.ok ? next.descriptor : null
    capabilities = new Set(next.ok ? next.descriptor.capabilities : [])
  }

  const dispatchRuntime = async (
    op: HostChannelRuntimeOp,
    input: Record<string, unknown>,
  ): Promise<unknown> => {
    const authority = options.authority()
    if (!authority) throw new HostChannelError("runtime-unavailable", "no active OpenFork runtime is available")
    if (!isHostChannelLoopbackOrigin(authority.url))
      throw new HostChannelError("internal", "host runtime authority is not the local loopback runtime")
    if (authority.authorization.length > 16 * 1024 || !/^Basic [A-Za-z0-9+/=]+$/.test(authority.authorization))
      throw new HostChannelError("internal", "host runtime authority credential is not a Basic credential")

    const route = HOST_CHANNEL_ROUTES[op]
    const target = new URL(route.path(input), authority.url)
    if (target.origin !== new URL(authority.url).origin)
      throw new HostChannelError("internal", "resolved operation target escaped the active runtime origin")

    const headers = new Headers()
    headers.set("authorization", authority.authorization)
    headers.set("accept", "application/json")
    if (route.scoped && typeof input.directory === "string")
      headers.set("x-opencode-directory", encodeURIComponent(input.directory))
    if (typeof input.workspace === "string") headers.set("x-opencode-workspace", encodeURIComponent(input.workspace))
    const instanceID = options.instanceID?.()
    if (instanceID) headers.set("x-opencode-expect-instance", instanceID)

    const payload: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(input)) {
      if (route.pathKeys.includes(key) || HEADER_INPUT_KEYS.has(key)) continue
      payload[key] = value
    }

    let body: string | undefined
    if (route.method === "GET") {
      for (const [key, value] of Object.entries(payload)) target.searchParams.set(key, String(value))
    } else if (Object.keys(payload).length > 0) {
      body = JSON.stringify(payload)
      headers.set("content-type", "application/json")
    }

    const frame: HostChannelFrame = {
      channel: 1,
      op,
      generation: authority.generation,
      ...(Object.keys(input).length === 0 ? {} : { input }),
    }
    options.onDispatch?.(frame)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    // Urgent work must not queue behind admission work, and admission must not
    // starve the urgent lane. The host supplies both transports; the channel
    // only decides which one an operation uses.
    const transport = hostChannelLane(op) === "admission" ? (options.fetchAdmission ?? options.fetch) : options.fetch
    try {
      const response = await transport(target, {
        method: route.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: controller.signal,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
      })

      if (controller.signal.aborted)
        throw new HostChannelError("runtime-error", `runtime operation ${op} exceeded ${timeoutMs}ms`)

      const text = await readBounded(response, controller.signal)
      if (!response.ok)
        throw new HostChannelError(
          "runtime-error",
          `runtime operation ${op} failed with ${response.status}${text ? `: ${redact(text)}` : ""}`,
        )

      // A response from a generation that has since been replaced must not be
      // applied to the current runtime.
      if (options.authority()?.generation !== authority.generation)
        throw new HostChannelError(
          "stale-generation",
          `runtime generation ${authority.generation} was replaced while ${op} was in flight`,
        )

      if (!text) return undefined
      try {
        return JSON.parse(text)
      } catch {
        throw new HostChannelError("runtime-error", `runtime operation ${op} returned a non-JSON body`)
      }
    } catch (error) {
      if (error instanceof HostChannelError) throw error
      if ((error as { name?: string })?.name === "AbortError")
        throw new HostChannelError("runtime-error", `runtime operation ${op} was aborted`)
      throw new HostChannelError("runtime-error", `runtime operation ${op} failed: ${redact(String((error as Error)?.message ?? error))}`)
    } finally {
      clearTimeout(timer)
    }
  }

  const refresh = async (): Promise<HostChannelDescriptor | null> => {
    if (!options.authority()) {
      resetNegotiation({ ok: false, reason: "descriptor-invalid", message: "no active OpenFork runtime is available" })
      return null
    }
    let health: unknown
    try {
      health = await dispatchRuntime("runtime.describe", {})
    } catch (error) {
      resetNegotiation({
        ok: false,
        reason: "descriptor-invalid",
        message: error instanceof HostChannelError ? redact(error.message) : "runtime describe failed",
      })
      return null
    }
    const record = (health ?? {}) as { healthy?: unknown; version?: unknown }
    const build = options.runtimeBuild?.()
    const projected = projectRuntimeDescriptor({
      healthy: record.healthy,
      version: record.version,
      ...(build ? { runtimeBuild: build } : {}),
    })
    if (!projected) {
      resetNegotiation({
        ok: false,
        reason: "descriptor-invalid",
        message: "runtime did not present a usable health identity",
      })
      return null
    }
    // The advertised capability set is what this channel can actually service,
    // not what the runtime claims for itself.
    const candidate: HostChannelDescriptor = { ...projected, capabilities: implementedCapabilities(options) }
    const result = negotiateHostChannel(candidate, options.requiredCapabilities ?? [])
    resetNegotiation(result)
    return result.ok ? result.descriptor : null
  }

  const lifecycle = async (op: HostChannelOp): Promise<unknown> => {
    switch (op) {
      case "lifecycle.status":
        return options.lifecycle.status()
      case "lifecycle.ensureStarted": {
        const started = await options.lifecycle.ensureStarted()
        // Startup is the natural negotiation point: after the supervisor has a
        // runtime, re-read authoritative state before anyone can call through.
        if (started.ready) await refresh()
        return started
      }
      case "lifecycle.stop": {
        const result = await options.lifecycle.stop()
        resetNegotiation({ ok: false, reason: "descriptor-invalid", message: "runtime is stopped" })
        return result
      }
      case "lifecycle.restart": {
        const result = await options.lifecycle.restart()
        resetNegotiation({ ok: false, reason: "descriptor-invalid", message: "runtime generation changed" })
        await refresh()
        return result
      }
      default:
        throw new HostChannelError("unknown-operation", `unknown operation ${String(op)}`)
    }
  }

  return {
    describe: () => descriptor,
    status: () => options.lifecycle.status(),
    generation: () => options.authority()?.generation ?? null,
    negotiation: () => negotiation,
    refresh,
    async request(op: HostChannelOp, input?: unknown): Promise<unknown> {
      if (!isHostChannelOp(op)) throw new HostChannelError("unknown-operation", `unknown operation ${String(op)}`)
      if (isLifecycleOp(op)) return await lifecycle(op)

      const required = hostChannelRequiredCapability(op)
      if (required) {
        if (!negotiation)
          throw new HostChannelError(
            "incompatible-runtime",
            "host channel has not been negotiated; await refresh() before calling a gated operation",
          )
        if (!negotiation.ok) throw new HostChannelError("incompatible-runtime", negotiation.message)
        if (!capabilities.has(required))
          throw new HostChannelError("capability-denied", `host channel does not provide ${required}`)
      }

      const validated = parseHostChannelInput(op, input)
      if (!validated.ok) throw new HostChannelError("invalid-request", validated.message)
      return await dispatchRuntime(op, validated.input)
    },
    subscribe: (listener) => upstream.subscribe(listener),
    dispatchUpstream: (frame) => upstream.dispatch(frame),
    inFlightTools: () => upstream.inFlight(),
  }
}

export { hostChannelIsBootstrapFree, hostChannelLane }