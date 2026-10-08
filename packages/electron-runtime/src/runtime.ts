import { randomBytes } from "node:crypto"
import { inspectEmbeddedRuntimeArtifact, resolveRuntimeModule } from "./artifact.ts"
import { createRuntimeArgs, createRuntimeEnv, RUNTIME_CLIENT_ENV_KEYS } from "./env.ts"
import { probeRuntimeHealth, waitForRuntimeHealth } from "./health.ts"
import { runtimeInspectorExecArgv, runtimeInspectorURL } from "./inspector.ts"
import { startRuntimeLiveness } from "./liveness.ts"
import {
  isRuntimeFrame,
  RUNTIME_HOST_PROTOCOL,
  type RuntimeCommand,
  type RuntimeFrame,
} from "./protocol.ts"
import {
  RuntimeSpawnError,
  RuntimeUnavailableError,
  type RuntimeExitEvent,
  type RuntimeHandle,
  type RuntimeHealthReport,
  type RuntimeLivenessEvent,
  type RuntimeLivenessOptions,
  type SpawnRuntimeOptions,
  type StopRuntimeOptions,
} from "./types.ts"

const SERVICE_NAME = "openfork-embedded-runtime"
const START_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 6_000
const RUNTIME_USERNAME = "opencode"

type ReadyFrame = Extract<RuntimeFrame, { type: "ready" }>

/**
 * Module-private channels a handle needs but must not expose.
 *
 * A `WeakMap` keeps `stopRuntime` working for any handle this module produced
 * without widening the public type with send/kill methods, which would hand
 * callers a raw process-authority footgun.
 */
type RuntimeInternals = {
  post: (command: RuntimeCommand) => void
  kill: () => void
  markStopped: () => void
  isExited: () => boolean
  stopPromise?: Promise<void>
}

const internals = new WeakMap<RuntimeHandle, RuntimeInternals>()

/**
 * Generate a loopback basic-auth password.
 *
 * 24 random bytes is 32 base64url characters: not guessable by anything sharing
 * the host's loopback namespace, and far inside the protocol's field bound.
 */
export function generateRuntimePassword(): string {
  return randomBytes(24).toString("base64url")
}

function serializeError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause
    const causeMessage = cause instanceof Error ? cause.message : cause ? String(cause) : ""
    return {
      message: error.message || causeMessage || String(error),
      stack: error.stack ?? (cause instanceof Error ? cause.stack : undefined),
    }
  }
  return { message: String(error) }
}

/**
 * Spawn and supervise one embedded OpenFork runtime process.
 *
 * The host owns process authority (it injects `launcher`), fs authority (it
 * resolves `artifact.root` and owns `stateRoot`), and artifact verification (it
 * passes `verify`). This function owns the lifecycle: handshake, timeouts, health
 * wiring, crash observation, and graceful stop. No request/event plane: ACP stdio owns conversation
 *
 * Rejects with `RuntimeSpawnError` and never returns a half-started handle.
 */
export async function spawnRuntime(options: SpawnRuntimeOptions): Promise<RuntimeHandle> {
  const {
    launcher,
    artifact,
    stateRoot,
    /**
     * Absolute path to the built child bootstrap script. Hosts compile
     * `src/bootstrap.ts` to a real file exactly as OpenFork Desktop compiles
     * `src/main/sidecar.ts`; this package never bundles a child entry itself.
     */
    entry,
    hostname = "127.0.0.1",
    port = 0,
    password = generateRuntimePassword(),
    identity,
    env,
    development = false,
    cwd = process.cwd(),
    inspector = development,
    startTimeoutMs = START_TIMEOUT_MS,
    stopTimeoutMs = STOP_TIMEOUT_MS,
    verify,
    onStdout,
    onStderr,
    onExit,
    onLiveness,
  } = options

  // Fail closed before a process exists. A mismatched platform/arch or a
  // traversing entrypoint must never reach a spawn.
  const problems = inspectEmbeddedRuntimeArtifact(artifact, {
    platform: process.platform,
    arch: process.arch,
  })
  if (problems.length > 0) {
    throw new RuntimeSpawnError(`Embedded runtime artifact rejected: ${problems.join(", ")}`, {
      reason: "artifact-rejected",
      problems,
    })
  }
  // Unconditional. Identity and integrity are not separable when the artifact is
  // the thing being executed, so an omitted verifier is a hard error rather than
  // a silent downgrade to identity-only validation.
  if (typeof verify !== "function") {
    throw new RuntimeSpawnError(
      "spawnRuntime requires an artifact verifier; integrity checking cannot be skipped",
      { reason: "verification-failed" },
    )
  }
  try {
    await verify(artifact)
  } catch (error) {
    throw new RuntimeSpawnError(
      `Embedded runtime artifact verification failed: ${error instanceof Error ? error.message : String(error)}`,
      { reason: "verification-failed", cause: error },
    )
  }

  const childEnv = createRuntimeEnv({
    stateRoot,
    development,
    env: {
      // Identify the embedder without pretending to be standalone OpenFork
      // Desktop. A host that needs its own label overrides via `env`.
      [RUNTIME_CLIENT_ENV_KEYS.client]: "electron-runtime",
      ...(identity ? { [RUNTIME_CLIENT_ENV_KEYS.identity]: identity } : {}),
      ...env,
    },
  })

  const startCommand: RuntimeCommand = {
    type: "start",
    protocolVersion: RUNTIME_HOST_PROTOCOL,
    hostname,
    port,
    password,
    stateRoot,
    runtimeModule: resolveRuntimeModule(artifact, stateRoot),
  }

  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  let inspectorUrl: string | undefined
  let stderrRemainder = ""

  const child = await launcher({
    entry,
    args: createRuntimeArgs(identity),
    cwd,
    env: childEnv,
    serviceName: SERVICE_NAME,
    ...(runtimeInspectorExecArgv(inspector).length ? { execArgv: runtimeInspectorExecArgv(inspector) } : {}),
    onDiagnostic: (line) => onStderr?.(line),
  })

  // stdio is optional on the structural process shape: Electron's
  // utilityProcess provides it, other launchers may not, and neither is
  // required to reach readiness.
  child.stdout?.on("data", (chunk) => onStdout?.(new TextDecoder().decode(chunk).trimEnd()))
  child.stderr?.on("data", (chunk) => {
    const lines = (stderrRemainder + new TextDecoder().decode(chunk)).split(/\r?\n/)
    // Keep the trailing partial line: a chunk boundary can split an inspector
    // URL in half, and a dropped match is a silent diagnostics loss.
    stderrRemainder = lines.pop() ?? ""
    for (const text of lines) {
      const address = runtimeInspectorURL(text)
      if (address) {
        inspectorUrl = address
        onStderr?.(`runtime inspector available ${JSON.stringify({ url: inspectorUrl, pid: child.pid })}`)
      } else if (text.trim()) onStderr?.(text)
    }
  })

  let exited = false
  let startupError: string | undefined
  const exitPromise = new Promise<number>((resolve) => {
    child.on("exit", (code) => {
      exited = true
      resolve(typeof code === "number" ? code : 0)
    })
  })
  // A caller may only ever await `handle.exited`, so keep a handled branch alive
  // for the paths that race it.
  exitPromise.catch(() => undefined)

  let ready: ReadyFrame
  try {
    ready = await new Promise<ReadyFrame>((resolve, reject) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        child.off("message", onMessage as never)
        child.off("exit", onExit as never)
      }
      const fail = (error: RuntimeSpawnError) => {
        if (done) return
        done = true
        cleanup()
        reject(error)
      }
      const onMessage = (value: unknown) => {
        // The handshake is validated on both ends: a malformed or
        // wrong-generation reply is ignored rather than trusted.
        if (!isRuntimeFrame(value)) return
        if (value.type === "ready") {
          if (done) return
          done = true
          cleanup()
          resolve(value)
          return
        }
        if (value.type !== "error") return
        const detail = value.error.stack ?? value.error.message
        startupError = detail
        onStderr?.(`runtime startup error: ${detail}`)
        // Preserve the address-in-use signal so a host can retry on a new port
        // rather than surface an opaque failure.
        const code = /EADDRINUSE/.test(detail) ? "EADDRINUSE" : undefined
        fail(
          new RuntimeSpawnError(
            value.error.message || `Runtime failed to start on ${hostname}:${port}`,
            { reason: "start-failed", ...(code ? { code } : {}) },
          ),
        )
      }
      const onExit = (code: number) => {
        fail(
          new RuntimeSpawnError(`Runtime exited before ready with code ${code}`, {
            reason: "exited-before-ready",
          }),
        )
      }
      child.on("message", onMessage)
      child.on("exit", onExit)
      timer = setTimeout(() => {
        fail(
          new RuntimeSpawnError(`Runtime did not become ready within ${startTimeoutMs}ms`, {
            reason: "start-stalled",
          }),
        )
      }, startTimeoutMs)
      timer.unref?.()
      child.postMessage(startCommand)
    })
  } catch (error) {
    // Never leave an orphaned child behind a rejected spawn.
    if (!exited) {
      try {
        child.kill()
      } catch {}
    }
    throw error
  }

  const readySpanMs = Date.now() - startedAtMs
  // The runtime's report is authoritative for the bound address: a host that
  // requested port 0 must learn the port actually bound.
  const boundHostname = ready.hostname ?? hostname
  const boundPort = typeof ready.port === "number" ? ready.port : port
  const credentials = {
    username: RUNTIME_USERNAME,
    hostname: boundHostname,
    port: boundPort,
    password,
  }
  const endpoint = { origin: `http://${boundHostname}:${boundPort}` }
  const descriptor = {
    agentHostProtocol: RUNTIME_HOST_PROTOCOL,
    runtimeVersion: ready.runtimeVersion ?? artifact.runtimeVersion,
    runtimeBuild: ready.runtimeBuild ?? artifact.runtimeBuild,
    hostProtocol: artifact.hostProtocol,
    capabilities: [...artifact.capabilities],
  }

  // ---- exit observation ----------------------------------------------------
  //
  // No request/event plane lives here. Under canonical §22, ACP stdio in Electron
  // main owns conversation/session/lifecycle/permission/config/event semantics;
  // a proprietary correlated control channel inside this package would be a
  // second control plane competing with it. This package supervises the process
  // and nothing else.
  const onRuntimeMessage = (value: unknown) => {
    if (!isRuntimeFrame(value)) return
    if (value.type === "error" && !startupError) onStderr?.(`runtime error: ${value.error.message}`)
  }
  child.on("message", onRuntimeMessage)

  void exitPromise.then((code) => {
    child.off("message", onRuntimeMessage as never)
    const event: RuntimeExitEvent = { code, uptimeMs: Date.now() - startedAtMs }
    if (startupError) event.startupError = startupError
    try {
      onExit?.(event)
    } catch {}
  })

  // ---- health --------------------------------------------------------------
  const probeHealth = async (opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<RuntimeHealthReport> =>
    probeRuntimeHealth(endpoint, credentials, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    })

  const waitHealth = (opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> => {
    const probe = async () => (await probeHealth()).healthy
    const readyPromise = waitForRuntimeHealth(
      (signal) => probe(),
      exitPromise,
      opts.signal ? { signal: opts.signal } : {},
    )
    if (!opts.timeoutMs) return readyPromise
    // Bound the wait without leaving the retry loop running afterwards.
    return Promise.race([
      readyPromise,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new RuntimeUnavailableError(`Runtime did not become healthy within ${opts.timeoutMs}ms`))
        }, opts.timeoutMs)
        timer.unref?.()
      }),
    ])
  }

  // ---- liveness ------------------------------------------------------------
  let stopLiveness: (() => void) | undefined
  if (options.liveness !== false) {
    const livenessConfig: RuntimeLivenessOptions = {
      probe: async () => (await probeHealth()).healthy,
      onState: (event: RuntimeLivenessEvent) => {
        try {
          onLiveness?.(event)
        } catch {}
      },
      ...(typeof options.liveness === "object" ? options.liveness : {}),
    }
    stopLiveness = startRuntimeLiveness(livenessConfig)
    void exitPromise.then(() => stopLiveness?.())
  }

  // ---- handle --------------------------------------------------------------
  let stopped = false
  const state: RuntimeInternals = {
    post: (command) => {
      try {
        child.postMessage(command)
      } catch {
        // Posting into a dying process is expected during shutdown.
      }
    },
    kill: () => {
      try {
        child.kill()
      } catch {}
    },
    markStopped: () => {
      stopped = true
    },
    isExited: () => exited,
  }

  // The runtime eagerly owns this readiness promise. Observe rejection
  // immediately so a later child exit cannot become an unhandled rejection when
  // a caller never reads health.wait; the original promise still rejects for
  // callers that do await it.
  const initialHealthWait = waitHealth()
  void initialHealthWait.catch(() => undefined)

  const handle: RuntimeHandle = {
    endpoint,
    credentials,
    descriptor,
    pid: child.pid ?? -1,
    startedAt,
    readySpanMs,
    exited: exitPromise,
    health: { wait: initialHealthWait },
    waitForHealth: waitHealth,
    probeHealth,
    stop(reason) {
      return stopRuntime(handle, { timeoutMs: stopTimeoutMs, ...(reason === undefined ? {} : { reason }) })
    },
    get stopped() {
      return stopped || exited
    },
  }
  internals.set(handle, state)
  return handle
}

/**
 * Stop a runtime gracefully, then forcefully if it does not exit in time.
 *
 * Idempotent: concurrent or repeated calls share one stop promise, and stopping
 * an already-exited runtime resolves immediately. The graceful phase posts the
 * `stop` command so the runtime can close its listener and flush state before
 * the process goes away.
 */
export async function stopRuntime(handle: RuntimeHandle, options: StopRuntimeOptions = {}): Promise<void> {
  const state = internals.get(handle)
  if (!state) throw new RuntimeUnavailableError("Handle was not produced by spawnRuntime")
  if (state.stopPromise) return state.stopPromise
  state.markStopped()
  if (state.isExited()) return

  const { timeoutMs = STOP_TIMEOUT_MS, killOnTimeout = true } = options
  const promise = (async () => {
    state.post({ type: "stop" })
    await Promise.race([
      handle.exited.then(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (killOnTimeout) state.kill()
          resolve()
        }, timeoutMs)
        timer.unref?.()
        handle.exited.then(
          () => {
            clearTimeout(timer)
            resolve()
          },
          () => {
            clearTimeout(timer)
            resolve()
          },
        )
      }),
    ])
  })()
  state.stopPromise = promise
  return promise
}
