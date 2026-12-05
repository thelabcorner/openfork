import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { existsSync } from "node:fs"
import { app, utilityProcess } from "electron"
import type { Details } from "electron"
import { getLogger } from "./logging"
import { startSidecarLiveness } from "./sidecar-liveness"
import { sidecarInspectorExecArgv, sidecarInspectorURL } from "./sidecar-inspector"
import { planSidecarHeapOverride, SIDECAR_HEAP_OVERRIDE_ENV } from "./sidecar-heap-budget"
import { getUserShell, loadShellEnv } from "./shell-env"
import { getStore } from "./store"
import { DEFAULT_SERVER_URL_KEY } from "./store-keys"
import { waitForServerHealth } from "./server-health"
import { resolveWorktreeStoreSidecarEnv } from "./worktree-store-env"
import { dispatchOxpState } from "./oxp-state-dispatch"
import { createCompletionControlClient } from "./completion-control-client"
import { externalNodeRequested, forkExternalNodeSidecar, resolveExternalNodePlan, resolveExternalNodeSelectionEnv } from "./sidecar-node-host"
import {
  isSidecarMessage,
  type SidecarCommand,
  type OxpSidecarRequest,
  type SidecarOxpAgentCatalog,
  type SidecarOxpState,
} from "./sidecar-protocol"
export type HealthCheck = { wait: Promise<void> }
export type SidecarListener = { stop: () => Promise<void> }
export type OxpSidecarClient = {
  request: (request: OxpSidecarRequest) => Promise<SidecarOxpState>
  listWorkerAgents: (rootID: string) => Promise<SidecarOxpAgentCatalog>
  subscribe: (listener: (state: SidecarOxpState) => boolean | void) => () => void
  onClosed: (listener: (code: number) => void) => () => void
}
const SIDECAR_SERVICE_NAME = "opencode server"
const SIDECAR_START_STALL_TIMEOUT = 60_000
const SIDECAR_STOP_TIMEOUT = 6_000
const OXP_REQUEST_TIMEOUT = 15_000
type SpawnLocalServerOptions = {
  userDataPath: string
  /**
   * Extra environment for the sidecar only. Kept off `process.env` on purpose:
   * per-instance values (OPENCODE_INSTANCE_ID) must not leak into WSL sidecars
   * or any other child, or two servers would claim one identity.
   */
  env?: Record<string, string>
  onStdout?: (message: string) => void
  onStderr?: (message: string) => void
  onExit?: (code: number) => void
  onLiveness?: (state: "healthy" | "suspected-hang" | "stopped", details: { consecutiveFailures: number; checkedAt: string }) => void
  /** Prevents a failed external startup from recursively selecting Node again. */
  forceUtilityHost?: boolean
}

type SidecarChild = {
  pid?: number
  stdout?: NodeJS.ReadableStream
  stderr?: NodeJS.ReadableStream
  on(event: "message", listener: (value: unknown) => void): unknown
  on(event: "error", listener: (error: Error) => void): unknown
  once(event: "exit", listener: (code: number) => void): unknown
  once(event: "error", listener: (error: Error) => void): unknown
  off(event: "message", listener: (value: unknown) => void): unknown
  off(event: "exit", listener: (code: number) => void): unknown
  off(event: "error", listener: (error: Error) => void): unknown
  kill(): unknown
}
export function getDefaultServerUrl(): string | null {
  const value = getStore().get(DEFAULT_SERVER_URL_KEY)
  return typeof value === "string" ? value : null
}
export function setDefaultServerUrl(url: string | null) {
  if (url) {
    getStore().set(DEFAULT_SERVER_URL_KEY, url)
    return
  }
  getStore().delete(DEFAULT_SERVER_URL_KEY)
}
export function preferAppEnv(userDataPath: string) {
  const shell = process.platform === "win32" ? null : getUserShell()
  const shellEnv = shell ? loadShellEnv(shell, getLogger()) : null
  Object.assign(process.env, {
    ...shellEnv,
    OPENCODE_EXPERIMENTAL_ICON_DISCOVERY: "true",
    OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
    OPENCODE_CLIENT: "desktop",
    XDG_STATE_HOME: userDataPath,
  })
  return shellEnv
}
export async function spawnLocalServer(
  hostname: string,
  port: number,
  password: string,
  options: SpawnLocalServerOptions,
) {
  const sidecar = join(dirname(fileURLToPath(import.meta.url)), "sidecar.js")
  const externalScript = app.isPackaged
    ? join(process.resourcesPath, "node-sidecar", "sidecar.js")
    : sidecar
  const packagedNodeResourcesReady = !app.isPackaged || [
    externalScript,
    join(process.resourcesPath, "node-sidecar", "package.json"),
    join(process.resourcesPath, "node-sidecar", "node_modules", "@lydell", "node-pty-win32-x64", "package.json"),
  ].every((location) => existsSync(location))
  const selectionEnv = options.forceUtilityHost ? process.env : await resolveExternalNodeSelectionEnv()
  const requestedExternal = externalNodeRequested(selectionEnv) && !options.forceUtilityHost
  let external = false
  let externalHeapMiB = 0
  let child: SidecarChild
  if (requestedExternal && packagedNodeResourcesReady) {
    try {
      const plan = await resolveExternalNodePlan(selectionEnv)
      child = forkExternalNodeSidecar(plan.executable, externalScript, createSidecarEnv(options.env), plan.heapMiB) as unknown as SidecarChild
      external = true
      externalHeapMiB = plan.heapMiB
      options.onStderr?.(`external Node sidecar selected (Node 24 x64, verified heap ${plan.heapMiB} MiB)`)
    } catch (error) {
      options.onStderr?.(`external Node sidecar unavailable; using Electron utilityProcess (${safeErrorName(error)})`)
      child = spawnUtilitySidecar(sidecar, options)
    }
  } else {
    if (requestedExternal && !packagedNodeResourcesReady) {
      options.onStderr?.("external Node sidecar resources were not staged; using Electron utilityProcess")
    }
    child = spawnUtilitySidecar(sidecar, options)
  }
  let exited = false
  const sidecarStartedAt = new Date().toISOString()
  let inspectorURL: string | undefined
  let stderrRemainder = ""
  let runtimeVerified = !external
  const exit = defer<number>()
  const onProcessGone = (_event: unknown, details: Details) => {
    if (external) return
    if (details.type !== "Utility" || details.name !== SIDECAR_SERVICE_NAME) return
    options.onStderr?.(`utility process gone reason=${details.reason} exitCode=${details.exitCode}`)
  }
  if (!external) app.on("child-process-gone", onProcessGone)
  child.once("exit", (code) => {
    exited = true
    if (!external) app.off("child-process-gone", onProcessGone)
    const exitCode = Number.isSafeInteger(code) ? code : 1
    options.onExit?.(exitCode)
    exit.resolve(exitCode)
  })
  child.on("error", (error) => options.onStderr?.(`${external ? "Node child" : "utility process"} error: ${safeErrorName(error)}`))
  child.stdout?.on("data", (chunk: Buffer) => options.onStdout?.(chunk.toString("utf8").trimEnd()))
  child.stderr?.on("data", (chunk: Buffer) => {
    const lines = (stderrRemainder + chunk.toString("utf8")).split(/\r?\n/)
    stderrRemainder = lines.pop() ?? ""
    for (const text of lines) {
      const address = sidecarInspectorURL(text)
      if (address) {
        inspectorURL = address
        options.onStderr?.(`sidecar inspector available ${JSON.stringify({ url: inspectorURL, pid: child.pid })}`)
      } else if (text.trim()) options.onStderr?.(text)
    }
  })
  try {
    await new Promise<void>((resolve, reject) => {
    let done = false
    let timeout: NodeJS.Timeout
    const fail = (error: Error) => {
      if (done) return
      done = true
      cleanup()
      reject(error)
    }
    const refreshTimeout = () => {
      clearTimeout(timeout)
      timeout = setTimeout(() => {
        fail(new Error(`Sidecar did not become ready within ${SIDECAR_START_STALL_TIMEOUT}ms: ${sidecar}`))
      }, SIDECAR_START_STALL_TIMEOUT)
    }
    const onMessage = (value: unknown) => {
      if (!isSidecarMessage(value)) return
      const message = value
      if (message.type === "runtime-info") {
        if (!external) return
        const major = Number(message.nodeVersion.split(".")[0])
        if (major !== 24 || message.arch !== "x64" || message.heapLimitMiB < externalHeapMiB + 128) {
          fail(new Error("External Node sidecar runtime verification failed"))
          return
        }
        runtimeVerified = true
        return
      }
      if (message.type === "ready") {
        if (done) return
        if (!runtimeVerified) {
          fail(new Error("External Node sidecar became ready before runtime verification"))
          return
        }
        done = true
        cleanup()
        resolve()
        return
      }
      if (message.type === "error") {
        const detail = message.error.stack ?? message.error.message
        options.onStderr?.(`sidecar startup error: ${detail} (port ${port})`)
        const err = Object.assign(
          new Error(message.error.message || `Sidecar failed to start on ${hostname}:${port}`),
          {
            stack: message.error.stack,
          },
        )
        // Preserve EADDRINUSE code for callers that want to retry
        const code = /EADDRINUSE/.test(detail) ? "EADDRINUSE" : undefined
        if (code) (err as NodeJS.ErrnoException).code = code
        fail(err)
      }
    }
    const onExit = (code: number) => {
      fail(new Error(`Sidecar exited before ready with code ${code}`))
    }
    const onStartupError = (error: Error) => {
      fail(new Error(`Sidecar failed before ready (${safeErrorName(error)})`))
    }
    const cleanup = () => {
      clearTimeout(timeout)
      child.off("message", onMessage)
      child.off("exit", onExit)
      child.off("error", onStartupError)
    }
    child.on("message", onMessage)
    child.once("exit", onExit)
    child.once("error", onStartupError)
    refreshTimeout()
    postSidecarMessage(child, {
      type: "start",
      hostname,
      port,
      password,
      userDataPath: options.userDataPath,
    })
    })
  } catch (error) {
    if (!exited) child.kill()
    if (external && await awaitExit(exit.promise, SIDECAR_STOP_TIMEOUT)) {
      // Return the replacement *server*, never a client still bound to the
      // failed child. The fallback is a new lifetime and must own its IPC.
      return await spawnLocalServer(hostname, port, password, { ...options, forceUtilityHost: true })
    }
    throw error
  }
  const wait = waitForServerHealth(
    (signal) => checkHealth(`http://${hostname}:${port}`, password, signal),
    exit.promise,
  )
  const stopLiveness = startSidecarLiveness({
    probe: async () => checkHealth(`http://${hostname}:${port}`, password),
    onState: (state, details) => options.onLiveness?.(state, details),
  })
  void exit.promise.then(() => stopLiveness())
  const oxp = createOxpSidecarClient(child, exit.promise)
  const completion = createCompletionControlClient({
    send: command => postSidecarMessage(child, command),
    listen: listener => { child.on("message", listener); return () => { child.off("message", listener) } },
    exit: exit.promise,
  })
  let stopping: Promise<void> | undefined
  return {
    listener: {
      stop: () => {
        if (stopping) return stopping
        if (exited) return Promise.resolve()
        postSidecarMessage(child, { type: "stop" })
        stopping = Promise.race([
          exit.promise.then(() => undefined),
          delay(SIDECAR_STOP_TIMEOUT).then(() => {
            if (!exited) child.kill()
          }),
        ])
        return stopping
      },
    },
    health: { wait },
    oxp,
    completion,
    identity: { pid: child.pid, startedAt: sidecarStartedAt, get inspectorURL() { return inspectorURL } },
  }
}

function createOxpSidecarClient(
  child: SidecarChild,
  exit: Promise<number>,
): OxpSidecarClient {
  let sequence = 0
  let closed = false
  const pending = new Map<
    number,
    { resolve: (state: SidecarOxpState) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >()
  const catalogPending = new Map<
    number,
    { resolve: (catalog: SidecarOxpAgentCatalog) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >()

  const listeners = new Set<(state: SidecarOxpState) => boolean | void>()
  const closeListeners = new Set<(code: number) => void>()
  const onMessage = (value: unknown) => {
    if (!isSidecarMessage(value)) return
    if (value.type === "oxp-state" || value.type === "oxp-runtime-trial") {
      const accepted = dispatchOxpState(value.state, listeners)
      if (value.type === "oxp-runtime-trial" && accepted) {
        // Acknowledge only after Electron main has consumed the exact candidate
        // state. If this private IPC send fails, the coordinator's deadline
        // remains authoritative and automatically rolls the candidate back.
        try {
          postSidecarMessage(child, {
            type: "oxp-runtime-accept",
            trialID: value.trialID,
          })
        } catch {}
      }
      return
    }
    if (value.type === "oxp-agent-catalog-response") {
      const waiter = catalogPending.get(value.id)
      if (!waiter) return
      catalogPending.delete(value.id)
      clearTimeout(waiter.timer)
      if (value.ok === true) waiter.resolve(value.catalog)
      else waiter.reject(Object.assign(new Error(value.error.message), value.error.code ? { code: value.error.code } : {}))
      return
    }
    if (value.type !== "oxp-response") return
    const waiter = pending.get(value.id)
    if (!waiter) return
    pending.delete(value.id)
    clearTimeout(waiter.timer)
    if (value.ok === true) waiter.resolve(value.state)
    else waiter.reject(Object.assign(new Error(value.error.message), value.error.code ? { code: value.error.code } : {}))
  }
  child.on("message", onMessage)

  void exit.then((code) => {
    closed = true
    child.off("message", onMessage)
    const error = new Error(`OpenFork sidecar exited with code ${code}`)
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    pending.clear()
    for (const waiter of catalogPending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    catalogPending.clear()

    listeners.clear()
    for (const listener of closeListeners) listener(code)
    closeListeners.clear()
  })

  return {
    request(request) {
      if (closed) return Promise.reject(new Error("OpenFork sidecar is not running"))
      const id = ++sequence
      return new Promise<SidecarOxpState>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`OXP sidecar request timed out after ${OXP_REQUEST_TIMEOUT}ms`))
        }, OXP_REQUEST_TIMEOUT)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          postSidecarMessage(child, { type: "oxp-request", id, request })
        } catch (error) {
          clearTimeout(timer)
          pending.delete(id)
          reject(error instanceof Error ? error : new Error("Failed to send OXP request to the sidecar"))
        }
      })
    },
    listWorkerAgents(rootID) {
      if (closed) return Promise.reject(new Error("OpenFork sidecar is not running"))
      const id = ++sequence
      return new Promise<SidecarOxpAgentCatalog>((resolve, reject) => {
        const timer = setTimeout(() => {
          catalogPending.delete(id)
          reject(new Error(`OXP sidecar request timed out after ${OXP_REQUEST_TIMEOUT}ms`))
        }, OXP_REQUEST_TIMEOUT)
        timer.unref?.()
        catalogPending.set(id, { resolve, reject, timer })
        try {
          postSidecarMessage(child, {
            type: "oxp-request",
            id,
            request: { action: "list-worker-agents", rootID },
          })
        } catch (error) {
          clearTimeout(timer)
          catalogPending.delete(id)
          reject(error instanceof Error ? error : new Error("Failed to send OXP request to the sidecar"))
        }
      })
    },

    subscribe(listener: (state: SidecarOxpState) => boolean | void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onClosed(listener) {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
  }
}
export async function checkHealth(url: string, password?: string | null, signal?: AbortSignal): Promise<boolean> {
  let healthUrls: URL[]
  try {
    healthUrls = [new URL("/api/health", url), new URL("/global/health", url)]
  } catch {
    return false
  }
  const headers = new Headers()
  if (password) {
    const auth = Buffer.from(`opencode:${password}`).toString("base64")
    headers.set("authorization", `Basic ${auth}`)
  }
  for (const healthUrl of healthUrls) {
    if (signal?.aborted) return false
    try {
      const res = await fetch(healthUrl, {
        method: "GET",
        headers,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000),
      })
      await res.body?.cancel()
      if (res.ok) return true
    } catch {}
  }
  return false
}

function spawnUtilitySidecar(sidecar: string, options: SpawnLocalServerOptions): SidecarChild {
  const heap = planSidecarHeapOverride(process.env[SIDECAR_HEAP_OVERRIDE_ENV])
  if (heap.error) options.onStderr?.(`sidecar heap override ignored: ${heap.error}`)
  // Keep Electron NodeService's independently verified 4096 MiB ceiling.
  const execArgv = [...sidecarInspectorExecArgv(app.isPackaged), ...heap.execArgv]
  return utilityProcess.fork(sidecar, [], {
    cwd: process.cwd(),
    env: createSidecarEnv(options.env),
    serviceName: SIDECAR_SERVICE_NAME,
    stdio: "pipe",
    ...(execArgv.length ? { execArgv } : {}),
  }) as unknown as SidecarChild
}

function postSidecarMessage(child: SidecarChild, message: SidecarCommand) {
  const utility = child as SidecarChild & { postMessage?: (value: unknown) => void }
  if (utility.postMessage) {
    utility.postMessage(message)
    return
  }
  const node = child as SidecarChild & {
    connected?: boolean
    send?: (value: unknown, callback?: (error: Error | null) => void) => unknown
  }
  if (node.connected === false || !node.send) throw new Error("Sidecar IPC channel is closed")
  // A false return is backpressure, not rejection. Never retry this message.
  node.send(message, (error) => {
    if (error) console.warn("Sidecar IPC send failed")
  })
}

async function awaitExit(exit: Promise<number>, timeoutMs: number) {
  return Promise.race([
    exit.then(() => true),
    delay(timeoutMs).then(() => false),
  ])
}

function safeErrorName(error: unknown) {
  return error instanceof Error ? error.name : "Error"
}

function createSidecarEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]])),
    ),
    ...extra,
  }
  delete env.DEBUG
  if (process.platform === "linux") delete env.LD_PRELOAD
  // Don't propagate OPENCODE_PORT to the sidecar — the desktop picks its own
  // ephemeral port to avoid colliding with `opencode serve` / JetBrains ACP.
  delete env.OPENCODE_PORT
  // Server Effect logs go to a file unless OPENCODE_PRINT_LOGS=1 (see
  // packages/core/src/observability/logging.ts). In dev (`bun run dev`) the
  // sidecar's stderr is piped back to the main process and mirrored to the
  // terminal (see index.ts onStdout/onStderr), so opt into stderr logs here.
  // Without this, `bun run dev` shows [desktop]/[pwa] but never any server
  // output. Explicit env wins; packaged builds keep file-only logging.
  if (!app.isPackaged && env.OPENCODE_PRINT_LOGS === undefined) {
    env.OPENCODE_PRINT_LOGS = "1"
  }
  // Publish the packaged managed-sidecar location only when the staged
  // payload actually exists; the server's capability resolution stays the
  // authority and fails closed (unmanaged fallback) when it does not.
  Object.assign(env, resolveWorktreeStoreSidecarEnv({ resourcesPath: process.resourcesPath, env }))
  return env
}
function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}
function serializeError(error: unknown) {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause
    const causeMessage = cause instanceof Error ? cause.message : cause ? String(cause) : ""
    const message = error.message || causeMessage || String(error)
    return { message, stack: error.stack ?? (cause instanceof Error ? cause.stack : undefined) }
  }
  return { message: String(error) }
}
function defer<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
