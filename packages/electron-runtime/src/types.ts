import type { RuntimeHostProtocol } from "./protocol.ts"

/**
 * Public types for the embeddable OpenFork runtime.
 *
 * Security boundary (spec §4 / §2.3): everything returned here is
 * host-side/privileged. `RuntimeHandle.endpoint` and
 * `RuntimeHandle.credentials` are Electron-main-only values and must never be
 * projected into a renderer capability surface. `probeHealth()` deliberately
 * returns a boolean + latency and never a URL.
 */

export type { RuntimeHostProtocol }

/** Identity of the spawned runtime, safe to surface in a bounded host descriptor. */
export type RuntimeDescriptor = {
  /** Agent host protocol generation this handle speaks. */
  agentHostProtocol: RuntimeHostProtocol
  runtimeVersion: string
  runtimeBuild: string
  hostProtocol: RuntimeHostProtocol
  capabilities: readonly string[]
}

/** Basic-auth credentials for the runtime's loopback listener. Privileged. */
export type RuntimeCredentials = {
  username: string
  hostname: string
  port: number
  password: string
}

/** Loopback origin of the runtime's HTTP listener. Privileged. */
export type RuntimeEndpoint = {
  origin: string
}

/** Result of a single health probe. Carries no URL by construction. */
export type RuntimeHealthReport = {
  healthy: boolean
  latencyMs: number
  checkedAt: string
  /** Which bootstrap-free route answered, or null when nothing answered. */
  route: string | null
  status: number | null
  error?: string
}

export type RuntimeLivenessState = "healthy" | "suspected-hang" | "stopped"
export type RuntimeLivenessEvent = {
  state: RuntimeLivenessState
  consecutiveFailures: number
  checkedAt: string
}

export type RuntimeExitEvent = {
  code: number
  /** Milliseconds from spawn to exit. */
  uptimeMs: number
  /** Set when the runtime reported a startup error before exiting. */
  startupError?: string
}

export type SpawnRuntimeOptions = {
  /**
   * Process factory. Required: this package owns runtime *lifecycle*, never
   * process authority. Electron main passes the `utilityProcess` launcher;
   * tests pass a `child_process.fork` launcher.
   */
  launcher: RuntimeLauncher
  /** Manifest describing the independently built runtime artifact (DR10). */
  artifact: EmbeddedRuntimeArtifact
  /**
   * Absolute path to the built child bootstrap script. Required: hosts compile
   * `src/bootstrap.ts` to a real file, the same way OpenFork Desktop compiles
   * `src/main/sidecar.ts` into `out/main/sidecar.js`.
   */
  entry: string
  /**
   * Dedicated state root for this runtime instance. Required and host-owned:
   * two embedders must never share one root (spec §5).
   */
  stateRoot: string
  /** Loopback host to bind. Defaults to 127.0.0.1. */
  hostname?: string
  /** 0 (default) asks the runtime for an ephemeral loopback port. */
  port?: number
  /** Loopback basic-auth password. Generated when omitted. */
  password?: string
  /** Stable per-instance identity, mapped to OPENCODE_INSTANCE_ID. */
  identity?: string
  /**
   * Extra environment for the runtime process only. Never merged into
   * `process.env`: per-instance values must not leak into sibling children.
   */
  env?: Record<string, string>
  /** Unpackaged/dev host: mirror runtime logs to the child's stderr. */
  development?: boolean
  cwd?: string
  /** Enable Node's loopback inspector on the runtime child. Dev hosts only. */
  inspector?: boolean
  startTimeoutMs?: number
  stopTimeoutMs?: number
  /**
   * Artifact verification. REQUIRED, and called unconditionally.
   *
   * This is deliberately not optional. An optional verifier means integrity
   * checking depends on the host remembering a flag, and a host that omits it
   * receives a fully validated artifact IDENTITY with an unverified PAYLOAD —
   * a silent downgrade in an API that looks like it checked the artifact.
   * Identity and integrity are not separable when the artifact is the thing
   * being executed. Hosts pass DR10's `verifyEmbeddedRuntimeArtifact`.
   */
  verify: (artifact: EmbeddedRuntimeArtifact) => void | Promise<void>
  /** Start the liveness supervisor. Defaults to true. */
  liveness?: boolean | Partial<RuntimeLivenessOptions>
  onStdout?: (message: string) => void
  onStderr?: (message: string) => void
  onExit?: (event: RuntimeExitEvent) => void
  onLiveness?: (event: RuntimeLivenessEvent) => void
}

export type RuntimeLivenessOptions = {
  probe: () => Promise<boolean>
  onState: (event: RuntimeLivenessEvent) => void
  intervalMs?: number
  startupGraceMs?: number
  failureThreshold?: number
  now?: () => number
}

export type StopRuntimeOptions = {
  /** Overrides the spawn-time stop timeout for this call. */
  timeoutMs?: number
  /**
   * Graceful stop posts a `stop` command and waits for the child to exit. When
   * this is true the child is killed once the timeout elapses (default), which
   * matches OpenFork Desktop's existing sidecar stop behavior.
   */
  killOnTimeout?: boolean
  /** Diagnostic label for host logging. Never sent to the runtime. */
  reason?: string
}

/**
 * A live runtime process. One handle owns many OpenFork sessions/workspaces:
 * the required topology is one runtime per host application, not one per chat
 * (spec §5). Session creation itself stays OpenFork's existing client API —
 * this package deliberately does not reimplement it.
 */
export type RuntimeHandle = {
  readonly endpoint: RuntimeEndpoint
  readonly credentials: RuntimeCredentials
  readonly descriptor: RuntimeDescriptor
  readonly pid: number
  readonly startedAt: string
  /** Monotonic spawn -> ready span in milliseconds. */
  readonly readySpanMs: number
  readonly exited: Promise<number>
  /** Resolves once the loopback listener answers a health probe. */
  readonly health: { wait: Promise<void> }
  waitForHealth: (options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>
  /** Never returns a URL: boolean + latency only. */
  probeHealth: (options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<RuntimeHealthReport>
  stop: (reason?: string) => Promise<void>
  readonly stopped: boolean
}

export type RuntimeLaunchSpec = {
  entry: string
  args: string[]
  cwd: string
  env: Record<string, string>
  serviceName: string
  execArgv?: string[]
  /**
   * Out-of-band launcher diagnostics that never arrive on the child's stdio,
   * such as Electron's `child-process-gone` details. Forwarded to the host's
   * stderr callback so a utility-process teardown is not silently invisible.
   */
  onDiagnostic?: (line: string) => void
}

/** Reason a spawn attempt failed before a handle existed. */
export type RuntimeSpawnFailure =
  | "artifact-rejected"
  | "verification-failed"
  | "start-stalled"
  | "start-failed"
  | "exited-before-ready"

export class RuntimeSpawnError extends Error {
  readonly reason: RuntimeSpawnFailure
  readonly problems: readonly string[]
  readonly code?: string

  constructor(
    message: string,
    input: { reason: RuntimeSpawnFailure; problems?: readonly string[]; code?: string; cause?: unknown },
  ) {
    super(message, input.cause === undefined ? undefined : { cause: input.cause })
    this.name = "RuntimeSpawnError"
    this.reason = input.reason
    this.problems = input.problems ?? []
    if (input.code !== undefined) this.code = input.code
  }
}

/** Thrown by `RuntimeHandle.request` / `stopRuntime` after the runtime is gone. */
export class RuntimeUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RuntimeUnavailableError"
  }
}

/**
 * Structural shape of a spawned child. Satisfied by Electron's
 * `UtilityProcess` and by `child_process.ChildProcess` (for tests).
 */
export type RuntimeProcess = {
  pid?: number
  postMessage: (message: unknown) => void
  kill: () => void
  on: {
    (event: "message", listener: (value: unknown) => void): unknown
    (event: "exit", listener: (code: number) => void): unknown
  }
  off: (event: "message" | "exit", listener: (...args: never[]) => void) => unknown
  stdout?: { on: (event: "data", listener: (chunk: Uint8Array) => void) => unknown } | null
  stderr?: { on: (event: "data", listener: (chunk: Uint8Array) => void) => unknown } | null
}

/**
 * Structural shape of a spawned child. Satisfied by Electron's
 * `UtilityProcess` and by `child_process.ChildProcess` (for tests).
 *
 * A launcher may return a promise: the Electron launcher has to resolve the
 * `electron` module before it can fork.
 */
export type RuntimeLauncher = (spec: RuntimeLaunchSpec) => RuntimeProcess | Promise<RuntimeProcess>

/**
 * Narrow, structural view of the embedded runtime artifact.
 *
 * This is intentionally NOT a second definition of the manifest contract.
 * `packages/desktop/scripts/embedded-runtime/manifest.ts` (DR10) owns the
 * schema, the reader, and checksum verification. This type is the subset
 * `spawnRuntime` actually reads, so a DR10 `EmbeddedRuntimeManifest` is
 * assignable to it with no cast and no duplicated field list to drift.
 * See `src/artifact.ts` for the wire-compatibility guard.
 */
export type EmbeddedRuntimeArtifact = {
  artifactKind: "openfork-embedded-runtime"
  runtimeVersion: string
  runtimeBuild: string
  /**
   * Platform/arch identity.
   *
   * Read from the nested `target` when present, matching DR10's
   * `EmbeddedRuntimeManifest`, and from the flat fields otherwise so a host may
   * hand us an already-projected view. DR10 owns the on-disk schema; this is a
   * tolerant read of the identity fields only, not a second schema.
   */
  target?: { platform: string; arch: string }
  platform?: string
  arch?: string
  hostProtocol: RuntimeHostProtocol
  capabilities: readonly string[]
  /** Posix, artifact-relative path to the runtime entry module. */
  entrypoint: string
  entrypointSha256: string
  /** Absolute directory the artifact was resolved into (host-owned fs authority). */
  root: string
  /** Optional local resolution hint for dev hosts. */
  runtimeModule?: string
}

/** Platform/arch identity read from either accepted artifact shape. */
export function artifactTarget(artifact: EmbeddedRuntimeArtifact): {
  platform: string | undefined
  arch: string | undefined
} {
  const target = artifact?.target
  return {
    platform: target?.platform ?? artifact?.platform,
    arch: target?.arch ?? artifact?.arch,
  }
}
