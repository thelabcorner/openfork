/**
 * `@openfork/electron-runtime` — OpenFork's first-party embeddable runtime API.
 *
 * Portable core (this entry, zero Electron imports):
 *   spawnRuntime / stopRuntime        runtime process lifecycle
 *   probeRuntimeHealth                bootstrap-free loopback health probe
 *   waitForRuntimeHealth              poll-until-healthy, exit-aware
 *   startRuntimeLiveness              hung-runtime detection
 *   createRuntimeEnv                  environment isolation
 *   protocol frames + validators      host <-> runtime framing
 *
 * Electron binding (`@openfork/electron-runtime/electron`):
 *   spawnElectronRuntime / createElectronLauncher / isElectronMain
 *
 * Ownership boundaries (spec §11 / §16):
 *   - this package owns lifecycle + framing, never the artifact schema: the
 *     embedded runtime manifest and its checksum verification are DR10's
 *     (`packages/desktop/scripts/embedded-runtime/manifest.ts`). `EmbeddedRuntimeArtifact`
 *     is the structural subset spawn reads, so DR10's manifest is assignable to
 *     it without a cast and without a second definition to drift.
 *   - this package owns no host-channel payload schema (DR11) and no event
 *     payload schema or SSE parsing (DR12). `handle.subscribe()` carries frames
 *     only; hosts compose DR12's `@opencode-ai/core/event-stream-client` with
 *     `handle.endpoint` when they need the HTTP event stream.
 *   - this package implements no OpenFork session API. One handle owns many
 *     sessions (spec §5); session creation stays OpenFork's existing client API.
 */
export {
  ACP_FORBIDDEN_HOST_FIELDS,
  ACP_SUBCOMMAND,
  acpLaunchSpec,
  type AcpLaunchDescriptor,
  type AcpLaunchSpec,
} from "./acp.ts"
export {
  defaultRuntimeHostname,
  inspectEmbeddedRuntimeArtifact,
  isLoopbackHostname,
  resolveRuntimeModule,
  type ArtifactProblem,
  type EmbeddedRuntimeManifestCompatibility,
} from "./artifact.ts"
export {
  createRuntimeArgs,
  createRuntimeEnv,
  ensureLoopbackNoProxy,
  prepareRuntimeProcessEnv,
  RUNTIME_CLIENT_ENV_KEYS,
  RUNTIME_ENV_DENYLIST,
  type RuntimeEnvPolicy,
} from "./env.ts"
export {
  probeRuntimeHealth,
  RUNTIME_HEALTH_ROUTES,
  waitForRuntimeHealth,
  type RuntimeProbeOptions,
  type WaitForHealthOptions,
} from "./health.ts"
export { runtimeInspectorExecArgv, runtimeInspectorURL } from "./inspector.ts"
export { startRuntimeLiveness } from "./liveness.ts"
export {
  isBoundedRuntimePayload,
  isRuntimeFrame,
  parseRuntimeCommand,
  RUNTIME_HOST_PROTOCOL,
  RUNTIME_PAYLOAD_LIMITS,
  type RuntimeCommand,
  type RuntimeFrame,
  type RuntimeHostProtocol,
} from "./protocol.ts"
export { generateRuntimePassword, spawnRuntime, stopRuntime } from "./runtime.ts"
export {
  RuntimeSpawnError,
  RuntimeUnavailableError,
  type EmbeddedRuntimeArtifact,
  type RuntimeCredentials,
  type RuntimeDescriptor,
  type RuntimeEndpoint,
  type RuntimeExitEvent,
  type RuntimeHandle,
  type RuntimeHealthReport,
  type RuntimeLauncher,
  type RuntimeLaunchSpec,
  type RuntimeLivenessEvent,
  type RuntimeLivenessOptions,
  type RuntimeLivenessState,
  type RuntimeProcess,
  type RuntimeSpawnFailure,
  type SpawnRuntimeOptions,
  type StopRuntimeOptions,
} from "./types.ts"
