import { createRequire, enableCompileCache, registerHooks } from "node:module"
import * as http from "node:http"
import path from "node:path"
import * as tls from "node:tls"
import { getHeapStatistics } from "node:v8"
import { pathToFileURL } from "node:url"
import { autopsyMark } from "./autopsy-timing" // STARTUP-AUTOPSY: temporary probe, see 02-main-process.md
import { childRuntimeEnvPatch } from "./child-runtime-env"
import { getSidecarParentPort } from "./sidecar-parent-port"
import { dispatchCompletionControl } from "./completion-control-dispatch"
import { startSidecarMemoryDiagnostics } from "./sidecar-memory"
import { startSidecarCpuProfiler } from "./sidecar-cpu-profile"
import {
  parseSidecarCommand,
  type OxpSidecarRequest,
} from "./sidecar-protocol"
import {
  RuntimeRefreshCoordinator,
  type RuntimeBackendModule,
} from "./oxp/runtime-refresh"
import { recoverAcceptedRuntime } from "./oxp/runtime-artifacts"
import {
  RuntimeHttpBackendOwner,
  type RuntimeHttpListener,
  type RuntimeHttpListenOptions,
} from "./oxp/runtime-http-transition"
import { OxpRuntimeStateProjection } from "./oxp/runtime-state-projection"
import type { SidecarOxpState } from "./sidecar-protocol"

enableCompileCache()

const nodePtyUrl = pathToFileURL(
  createRequire(import.meta.url).resolve(`@lydell/node-pty-${process.platform}-${process.arch}`),
).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@lydell/node-pty") return { url: nodePtyUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

type NodeHttpWithEnvProxy = typeof http & {
  setGlobalProxyFromEnv: () => void
}

type NodeTlsWithSystemCertificates = typeof tls & {
  getCACertificates: (type: "default" | "system") => string[]
  setDefaultCACertificates: (certificates: string[]) => void
}

type StartCommand = Extract<ReturnType<typeof parseSidecarCommand>, { type: "start" }>
type OxpHostModule = RuntimeBackendModule["OxpHost"]
type OxpHostState = Awaited<ReturnType<OxpHostModule["restore"]>>

const parentPort = getSidecarParentPort()
const PARENT_DISCONNECT_CLEANUP_TIMEOUT = 6_000
if (parentPort.transport === "node") {
  parentPort.postMessage({
    type: "runtime-info",
    nodeVersion: process.versions.node,
    arch: process.arch,
    heapLimitMiB: Math.floor(getHeapStatistics().heap_size_limit / 1024 / 1024),
  })
}
let httpBackend: RuntimeHttpBackendOwner | undefined
let oxpHost: OxpHostModule | undefined
let runtimeRefresh: RuntimeRefreshCoordinator | undefined
let oxpRestore: Promise<OxpHostState> | undefined
let stopping: Promise<void> | undefined
let disconnectWatchdog: NodeJS.Timeout | undefined
const oxpStateProjection = new OxpRuntimeStateProjection()

autopsyMark("sidecar-module-eval") // STARTUP-AUTOPSY (utility process module graph loaded)
// Explicit opt-in only, with bounded duration and no raw profile persistence.
// Capture *before* a sample reports a stall so the profiler can include the
// blocking JavaScript stack, not merely the subsequent recovery period.
const sidecarCpuProfiler = startSidecarCpuProfiler()
const stopSidecarMemoryDiagnostics = startSidecarMemoryDiagnostics({
  // CPU profiling requires this sampler's delayed-window verdict. Opting in
  // also opts in to its scalar logging, even if memory logs were disabled.
  enabled: sidecarCpuProfiler.enabled ? true : undefined,
  onWindow: (window) => sidecarCpuProfiler.onSample(window),
  // The HTTP owner tracks the CURRENT accepted backend module, including an
  // OXP runtime refresh. Sampling must never hold an obsolete runtime graph.
  // A missing export (e.g. an old accepted bundle) simply omits owner counts.
  ownerCounts: () => {
    const backend = httpBackend?.current() as
      | (RuntimeBackendModule & { residencyMemoryOwnerStats?: () => unknown })
      | undefined
    return backend?.residencyMemoryOwnerStats?.()
  },
})

parentPort.on("message", (event) => {
  const command = parseCommand(event.data)
  if (!command) return
  if (command.type === "stop") {
    void stop()
    return
  }
  if (command.type === "oxp-runtime-accept") {
    const coordinator = runtimeRefresh
    if (!coordinator) return
    void coordinator.acceptFromHost(command.trialID).catch((error) => {
      console.error("OXP runtime host acknowledgment failed", {
        trialID: command.trialID,
        error: error instanceof Error ? error.message : String(error),
      })
    })
    return
  }
  if (command.type === "oxp-request") {
    void handleOxp(command.id, command.request)
    return
  }
  if (command.type === "completion-control") {
    void handleCompletionControl(command.id, command.request)
    return
  }
  void start(command)
})
parentPort.onDisconnect(() => {
  // Close HTTP/runtime owners before a detached child exits so it cannot retain
  // a database writer after Electron main has disconnected.
  disconnectWatchdog = setTimeout(() => process.exit(1), PARENT_DISCONNECT_CLEANUP_TIMEOUT)
  void stop()
})

/**
 * OXP transactional runtime refresh is disabled.
 *
 * Both startup recovery and trial rollback restore the durable accepted
 * checkpoint over the built dist/node artifact. While the accepted checkpoint
 * trails the working tree, that silently overwrites fresh builds on every
 * sidecar start and on every unarmed/deadline rollback, so a rebuilt tool
 * never reaches the running backend. The implementation and its tests remain;
 * flip this to true to re-enable the full flow.
 */
const RUNTIME_REFRESH_ENABLED: boolean = false

const parseCommand = parseSidecarCommand

async function start(command: StartCommand) {
  try {
    autopsyMark("sidecar-start-cmd") // STARTUP-AUTOPSY
    prepareSidecarEnv(command.password, command.userDataPath)
    ensureLoopbackNoProxy()
    useSystemCertificates()
    useEnvProxy()
    const runtimeArtifactUrl = import.meta.env.OPENCODE_RUNTIME_MODULE_URL
    const runtimeCheckpointRoot = path.join(
      command.userDataPath,
      "oxp-runtime-refresh",
    )
    if (RUNTIME_REFRESH_ENABLED && runtimeArtifactUrl) {
      await recoverAcceptedRuntime(
        runtimeArtifactUrl,
        runtimeCheckpointRoot,
      )
    }
    const backend = (await import("virtual:opencode-server")) as typeof import("virtual:opencode-server") &
      RuntimeBackendModule
    const { Server, OxpHost } = backend
    oxpHost = OxpHost
    autopsyMark("sidecar-server-imported") // STARTUP-AUTOPSY (33 MB server bundle parsed+evaluated)

    const listenOptions: RuntimeHttpListenOptions = {
      port: command.port,
      hostname: command.hostname,
      username: "opencode",
      password: command.password,
      cors: ["oc://renderer"],
    }
    const initialListener = (await Server.listen(listenOptions)) as RuntimeHttpListener
    httpBackend = new RuntimeHttpBackendOwner(
      backend,
      initialListener,
      listenOptions,
      (next) => probeHttpRuntime(next, command.password),
    )

    runtimeRefresh = RUNTIME_REFRESH_ENABLED ? await RuntimeRefreshCoordinator.create(backend, {
      publish: (state, publication) => {
        const owner = currentOxpHost()
        if (!owner) throw new Error("OXP runtime publication has no active host")
        const projected = projectOxpState(owner, state)
        if (!projected) {
          throw new Error("OXP runtime publication was stale or no longer owns the endpoint")
        }
        parentPort.postMessage(
          publication?.trialID
            ? { type: "oxp-runtime-trial", trialID: publication.trialID, state: projected }
            : { type: "oxp-state", state: projected },
        )
      },
      probe: probeOxpRuntime,
      backendTransition: httpBackend,
      artifactUrl: runtimeArtifactUrl || undefined,
      checkpointRoot: runtimeArtifactUrl
        ? runtimeCheckpointRoot
        : undefined,
      log: (level, message, metadata) => {
        if (level === "error") console.error(message, metadata ?? {})
        else if (level === "warn") console.warn(message, metadata ?? {})
        else console.log(message, metadata ?? {})
      },
    }) : undefined

    autopsyMark("sidecar-listening") // STARTUP-AUTOPSY
    parentPort.postMessage({ type: "ready" })
    // OXP is an independent listener owned by the same sidecar process. Restore
    // it after ordinary OpenFork readiness so a malformed/failed optional OXP
    // runtime can never make the primary HTTP server unavailable. If OXP was
    // disabled, restore returns without opening a listener; if enabled it
    // recreates a fresh secret path/generation for this sidecar lifetime.
    const host = currentOxpHost()
    if (!host) throw new Error("OXP host unavailable after backend import")
    oxpRestore = host.restore()
    void oxpRestore
      .then((state: OxpHostState) => {
        const projected = projectOxpState(host, state)
        if (projected) parentPort.postMessage({ type: "oxp-state", state: projected })
      })
      .catch((_error: unknown) => {
        // Host errors can originate after a secret loopback URL has been
        // allocated. Keep this optional-startup diagnostic generic rather than
        // reflecting privileged exception text into process logs.
        console.warn("failed to restore optional OXP endpoint")
        void publishOxpState()
      })
  } catch (error) {
    parentPort.postMessage({ type: "error", error: serializeError(error) })
    setImmediate(() => process.exit(1))
  }
}

function stop() {
  if (stopping) return stopping
  stopping = stopSidecar()
  return stopping
}

async function stopSidecar() {
  sidecarCpuProfiler.stop()
  stopSidecarMemoryDiagnostics()
  try {
    if (runtimeRefresh) await runtimeRefresh.dispose().catch(() => undefined)
    else await oxpHost?.dispose().catch(() => undefined)
    await httpBackend?.stop()
  } finally {
    if (disconnectWatchdog) clearTimeout(disconnectWatchdog)
    httpBackend = undefined
    runtimeRefresh = undefined
    oxpHost = undefined
    try {
      parentPort.postMessage({ type: "stopped" })
    } catch {
      // The parent may have disconnected; resource teardown is authoritative.
    }
    setImmediate(() => process.exit(0))
  }
}

async function publishOxpState() {
  const host = currentOxpHost()
  if (!host) return
  try {
    const projected = projectOxpState(host, await host.getState())
    if (projected) parentPort.postMessage({ type: "oxp-state", state: projected })
  } catch {
    // OXP is optional. Ordinary sidecar readiness remains independent.
  }
}

async function handleCompletionControl(id: number, request: import("./completion-control-contract").CompletionParentRequest) {
  return dispatchCompletionControl({
    current: () => httpBackend?.current(),
    stopping: () => stopping !== undefined,
    postMessage: message => parentPort.postMessage(message),
  }, id, request)
}

async function handleOxp(id: number, request: OxpSidecarRequest) {
  try {
    // Primary HTTP readiness is independent of optional OXP restore, but
    // control requests should observe its result before reading or mutating
    // state. A failed best-effort restore must not poison this one-shot promise
    // and permanently reject every later recovery/control request. The host
    // methods below can retry startup or disable OXP explicitly.
    const restoring = oxpRestore
    if (restoring) {
      try {
        await restoring
      } catch {
        if (oxpRestore === restoring) oxpRestore = undefined
      }
    }
    const host = currentOxpHost()
    if (!host) throw new Error("OXP host is not ready")
    if (request.action === "list-worker-agents") {
      let catalog = await host.listWorkerAgents(request.rootID)
      const activeHost = currentOxpHost()
      if (activeHost && activeHost !== host) {
        catalog = await activeHost.listWorkerAgents(request.rootID)
      }
      parentPort.postMessage({
        type: "oxp-agent-catalog-response",
        id,
        ok: true,
        catalog,
      })
      return
    }
    const state = await (() => {
      switch (request.action) {
        case "get-state": return host.getState()
        case "start": return host.start()
        case "stop": return host.stop()
        case "revoke": return host.revoke()
        case "set-enabled": return host.setEnabled(request.enabled)
        case "set-grant": return host.setGrant(request.patch)
        case "set-worker-default-model": return host.setWorkerDefaultModel(request.model)
        case "set-worker-default-agent": return host.setWorkerDefaultAgent(request.rootID, request.agent)
        case "approve-root": return host.approveRoot(request.path, request.alias)
        case "sync-project-roots": return host.syncProjectRoots(request.paths)
        case "rename-root": return host.renameRoot(request.rootID, request.alias)
        case "remove-root": return host.removeRoot(request.rootID)
        case "set-openai-api-key":
          return host.setOpenAiApiKey(request.value).then(() => host.getState())
        case "import-legacy-config":
          return host.importLegacyConfig(request.plan)
      }
    })()
    const projected = projectOxpState(host, state)
    if (!projected) throw new Error("OXP runtime changed while handling the request; retry")
    parentPort.postMessage({ type: "oxp-response", id, ok: true, state: projected })
    parentPort.postMessage({ type: "oxp-state", state: projected })
  } catch (error) {
    const serialized = serializeError(error)
    const message = redactOxpControlError(serialized.message)
    parentPort.postMessage({
      type: request.action === "list-worker-agents" ? "oxp-agent-catalog-response" : "oxp-response",
      id,
      ok: false,
      error: { message, ...((error as { _tag?: unknown })?._tag ? { code: String((error as { _tag?: unknown })._tag) } : {}) },
    })
  }
}

function currentOxpHost() {
  return runtimeRefresh?.host ?? oxpHost
}

function projectOxpState(
  owner: OxpHostModule,
  state: OxpHostState | SidecarOxpState,
) {
  return oxpStateProjection.project(
    owner,
    currentOxpHost(),
    state as SidecarOxpState,
  )
}

async function probeOxpRuntime(state: OxpHostState) {
  const endpoint = state.endpoint
  if (
    !state.enabled ||
    endpoint.state !== "ready" ||
    !endpoint.url ||
    !endpoint.metadataUrl ||
    !endpoint.schemaFingerprint
  ) {
    throw new Error("OXP runtime probe requires a ready endpoint")
  }
  const response = await fetch(endpoint.metadataUrl, {
    method: "GET",
    signal: AbortSignal.timeout(3_000),
  })
  if (!response.ok) {
    throw new Error("OXP runtime metadata probe failed")
  }
  const metadata = (await response.json()) as { resource?: unknown }
  if (metadata.resource !== endpoint.url) {
    throw new Error("OXP runtime metadata probe returned a mismatched resource")
  }
}

async function probeHttpRuntime(listener: RuntimeHttpListener, password: string) {
  const url = new URL("/global/health", listener.url)
  const authorization = Buffer.from(`opencode:${password}`, "utf8").toString("base64")
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Basic ${authorization}`,
  }
  const instanceID = process.env.OPENCODE_INSTANCE_ID
  if (instanceID) headers["x-opencode-expect-instance"] = instanceID
  const response = await fetch(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(3_000),
  })
  if (!response.ok) throw new Error("Runtime HTTP health probe failed")
  const body = (await response.json()) as { healthy?: unknown }
  if (body.healthy !== true) throw new Error("Runtime HTTP health probe returned an invalid payload")
}

function redactOxpControlError(message: string) {
  // The sidecar is the only process that ever sees the secret MCP route.
  // Defense in depth: never allow a thrown listener/server error containing a
  // loopback URL to cross the privileged utility-process boundary.
  return message
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/[^\s"']*/gi, "[redacted local endpoint]")
    .slice(0, 2048)
}

function prepareSidecarEnv(password: string, userDataPath: string) {
  Object.assign(process.env, {
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: password,
    // Desktop builds bundle a server stamped from the current branch (for
    // example `main` during a local dev run). Keep channel naming disabled when
    // no explicit OPENCODE_DB override is provided; launchers and run configs
    // can select a database explicitly.
    OPENCODE_DISABLE_CHANNEL_DB: "1",
    XDG_STATE_HOME: userDataPath,
    ...childRuntimeEnvPatch(),
  })
}

function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  const upsert = (key: string) => {
    const items = (process.env[key] ?? "")
      .split(",")
      .map((value: string) => value.trim())
      .filter((value: string) => Boolean(value))

    for (const host of loopback) {
      if (items.some((value: string) => value.toLowerCase() === host)) continue
      items.push(host)
    }

    process.env[key] = items.join(",")
  }

  upsert("NO_PROXY")
  upsert("no_proxy")
}

function useSystemCertificates() {
  try {
    const nodeTls = tls as NodeTlsWithSystemCertificates
    nodeTls.setDefaultCACertificates([
      ...new Set([...nodeTls.getCACertificates("default"), ...nodeTls.getCACertificates("system")]),
    ])
  } catch (error) {
    console.warn("failed to load system certificates", error)
  }
}

function useEnvProxy() {
  try {
    ;(http as NodeHttpWithEnvProxy).setGlobalProxyFromEnv()
  } catch (error) {
    console.warn("failed to load proxy environment", error)
  }
}

function serializeError(error: unknown) {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause
    const causeMessage = cause instanceof Error ? cause.message : cause ? String(cause) : ""
    const message = error.message || causeMessage || String(error)
    const stack = error.stack ?? (cause instanceof Error ? cause.stack : undefined)
    return { message, stack }
  }
  return { message: String(error) }
}
