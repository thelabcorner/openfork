import { canonicalContentDigest, SHA256_HEX_PATTERN } from "./digest"
import { failArtifact } from "./errors"
import { normalizeArtifactPath } from "./paths"
import { EMBEDDED_RUNTIME_ARCHES, EMBEDDED_RUNTIME_PLATFORMS, type EmbeddedRuntimeArch, type EmbeddedRuntimePlatform } from "./platform"

/**
 * Manifest schema version implemented by this reader.
 *
 * Version 2 is the ACP runtime artifact. Version 1 described a Serve-shaped
 * sidecar/server bundle, which canonical §22 superseded: ACP stdio over a child
 * process is the transport, and the runtime's own HTTP listener is private to
 * the child and must never reach a host.
 *
 * The version bump is the compatibility mechanism. A version-1 reader rejects a
 * version-2 manifest at the very first check, and a version-2 reader rejects a
 * version-1 manifest, so neither can half-interpret the other. Fields were
 * removed rather than deprecated for the same reason: a carried-forward
 * `serverBundle` would name a concept no consumer has.
 */
export const EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION = 2

/** Version-1 discriminator, retained only so it can be named in a rejection. */
export const EMBEDDED_RUNTIME_ARTIFACT_KIND_V1 = "openfork-embedded-runtime"

/** Version-2 discriminator: a launchable ACP runtime, not a Serve bundle. */
export const EMBEDDED_RUNTIME_ARTIFACT_KIND = "openfork-acp-runtime"

/**
 * Canonical manifest filename inside the artifact root.
 *
 * A consumer resolves the artifact by reading this one file; nothing about the
 * layout may be inferred from directory names.
 */
export const EMBEDDED_RUNTIME_MANIFEST_FILE = "openfork-runtime.manifest.json"

/**
 * The single supported checksum algorithm.
 *
 * sha256-only is intentional. Accepting a second algorithm later would mean a
 * verifier that cannot compute the stronger digest silently degrades, which is
 * exactly the failure mode a fail-closed reader must not have.
 */
export const EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM = "sha256"

/**
 * ACP protocol revision this artifact build speaks.
 *
 * Distinct from `schemaVersion`: the manifest describes the artifact's own
 * layout, this describes the host<->child wire contract, and it is the value
 * negotiated by the ACP `initialize` handshake.
 */
export const EMBEDDED_RUNTIME_ACP_PROTOCOL_VERSION = 1

/**
 * The only supported host<->child transport.
 *
 * Declared rather than assumed so a host can refuse a mismatched artifact
 * before spawning anything. ACP also defines an HTTP binding; this artifact
 * deliberately does not use it, because an HTTP endpoint would put a loopback
 * URL and credential within reach of the parent, which §4 forbids.
 */
export const EMBEDDED_RUNTIME_TRANSPORTS = ["stdio"] as const
export type EmbeddedRuntimeTransport = (typeof EMBEDDED_RUNTIME_TRANSPORTS)[number]

/**
 * Framing on the stdio transport.
 *
 * `stdout` is RESERVED for protocol frames. A build that logs to stdout would
 * corrupt framing for the host, so the builder treats a non-protocol stdout
 * emission as a defect rather than a diagnostic nuisance.
 */
export const EMBEDDED_RUNTIME_FRAMINGS = ["ndjson-json-rpc"] as const
export type EmbeddedRuntimeFraming = (typeof EMBEDDED_RUNTIME_FRAMINGS)[number]

export const EMBEDDED_RUNTIME_CHANNELS = ["dev", "beta", "prod"] as const
export type EmbeddedRuntimeChannel = (typeof EMBEDDED_RUNTIME_CHANNELS)[number]

/**
 * Closed ACP capability vocabulary.
 *
 * Every token here was observed on a real `opencode acp` child's
 * `initialize` response, so this is a description of the runtime rather than an
 * aspiration.
 *
 * What is deliberately ABSENT: any per-session isolation token. Per DR13 and
 * DR15's executed findings, MCP authority is currently namespaced by directory
 * rather than by ACP session and `read_mcp_resource` takes a model-supplied
 * server name, so a cross-session leak is reachable by ordinary tool-calling.
 * Advertising isolation here would be a false claim, and §22.6 forbids treating
 * one-process-per-session as the desired topology. Nothing may be added to this
 * list until ACP-MCP-ISO passes.
 */
export const EMBEDDED_RUNTIME_CAPABILITIES = [
  "acp.mcp.http",
  "acp.mcp.sse",
  "acp.prompt.embedded-context",
  "acp.prompt.image",
  "acp.session.close",
  "acp.session.fork",
  "acp.session.list",
  "acp.session.load",
] as const
export type EmbeddedRuntimeCapability = (typeof EMBEDDED_RUNTIME_CAPABILITIES)[number]

/**
 * Closed file-role vocabulary for an ACP runtime.
 *
 * `executable` is the ACP binary itself. There is no `server` and no `worker`
 * role: the CLI is a single Bun-compiled executable that embeds the server
 * bundle and its WASM modules in the Bun virtual filesystem, so there is no
 * separate in-tree server payload to describe. Platform-native addons may still
 * require real files on disk and are described by `native` like any other file;
 * they need no dedicated manifest field because `files` already covers them.
 */
export const EMBEDDED_RUNTIME_FILE_ROLES = ["asset", "executable", "license", "native", "wasm"] as const
export type EmbeddedRuntimeFileRole = (typeof EMBEDDED_RUNTIME_FILE_ROLES)[number]

export interface EmbeddedRuntimeManifestFile {
  /** Artifact-relative POSIX path. */
  path: string
  sizeBytes: number
  sha256: string
  role: EmbeddedRuntimeFileRole
}

/**
 * How a host launches the ACP child.
 *
 * This is a launch descriptor, not a supervisor. It states what to execute and
 * with which arguments; process lifecycle, health, restart, and generation
 * policy stay with the host (DR02), because those differ per host and are not
 * artifact metadata.
 */
export interface EmbeddedRuntimeLaunchDescriptor {
  /** Artifact-relative POSIX path of the executable. Must appear in `files`. */
  command: string
  /** Arguments passed to `command`. For ACP this is exactly `["acp"]`. */
  args: string[]
  transport: EmbeddedRuntimeTransport
  framing: EmbeddedRuntimeFraming
  /** ACP protocol revision the child negotiates at `initialize`. */
  protocolVersion: number
}

export interface EmbeddedRuntimeManifest {
  schemaVersion: typeof EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION
  artifactKind: typeof EMBEDDED_RUNTIME_ARTIFACT_KIND
  runtime: {
    /** Opaque build identity of the runtime payload (not necessarily semver). */
    runtimeBuild: string
    /** Human-facing product version of the OpenFork runtime. */
    runtimeVersion: string
    channel: EmbeddedRuntimeChannel
  }
  target: {
    platform: EmbeddedRuntimePlatform
    arch: EmbeddedRuntimeArch
  }
  launch: EmbeddedRuntimeLaunchDescriptor
  /** Must equal `files[launch.command].sha256`. */
  commandSha256: string
  checksumAlgorithm: typeof EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM
  /** Canonical digest over `files`; see `canonicalContentDigest`. */
  contentSha256: string
  capabilities: EmbeddedRuntimeCapability[]
  files: EmbeddedRuntimeManifestFile[]
}

const VERSION_TOKEN_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/

function expectObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    failArtifact("manifest-invalid", `${where}: expected an object`)
  }
  return value as Record<string, unknown>
}

/**
 * Reject any field not in the closed allow-list.
 *
 * Unknown fields fail closed on purpose. A future producer adding a field must
 * bump `schemaVersion` so that existing verifiers stop, rather than old readers
 * ignoring a field whose absence changes meaning.
 */
function expectExactKeys(record: Record<string, unknown>, keys: readonly string[], where: string): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) {
      failArtifact("manifest-invalid", `${where}: unknown field "${key}"; expected one of ${keys.join(", ")}`)
    }
  }
  for (const key of keys) {
    if (!(key in record)) failArtifact("manifest-invalid", `${where}: missing required field "${key}"`)
  }
}

function expectToken(record: Record<string, unknown>, key: string, where: string, pattern: RegExp, maxLength = 128): string {
  const value = record[key]
  if (typeof value !== "string" || value.length === 0) {
    failArtifact("manifest-invalid", `${where}.${key} must be a non-empty string`)
  }
  if (value.length > maxLength) failArtifact("manifest-invalid", `${where}.${key} is longer than ${maxLength} characters`)
  if (!pattern.test(value)) failArtifact("manifest-invalid", `${where}.${key} is outside the accepted format`)
  return value
}

function expectPositiveInteger(record: Record<string, unknown>, key: string, where: string): number {
  const value = record[key]
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    failArtifact("manifest-invalid", `${where}.${key} must be an integer >= 1`)
  }
  return value
}

function expectSha256(record: Record<string, unknown>, key: string, where: string): string {
  const value = record[key]
  if (typeof value !== "string" || !SHA256_HEX_PATTERN.test(value)) {
    failArtifact("manifest-invalid", `${where}.${key} must be a lowercase hex sha256 digest`)
  }
  return value
}

function parseRuntime(raw: unknown, where: string): EmbeddedRuntimeManifest["runtime"] {
  const record = expectObject(raw, where)
  expectExactKeys(record, ["runtimeBuild", "runtimeVersion", "channel"], where)
  const channel = record.channel
  if (typeof channel !== "string" || !(EMBEDDED_RUNTIME_CHANNELS as readonly string[]).includes(channel)) {
    failArtifact("manifest-invalid", `${where}.channel must be one of ${EMBEDDED_RUNTIME_CHANNELS.join(", ")}`)
  }
  return {
    runtimeBuild: expectToken(record, "runtimeBuild", where, VERSION_TOKEN_PATTERN),
    runtimeVersion: expectToken(record, "runtimeVersion", where, VERSION_TOKEN_PATTERN),
    channel: channel as EmbeddedRuntimeChannel,
  }
}

function parseTarget(raw: unknown, where: string): EmbeddedRuntimeManifest["target"] {
  const record = expectObject(raw, where)
  expectExactKeys(record, ["platform", "arch"], where)
  if (typeof record.platform !== "string" || !(EMBEDDED_RUNTIME_PLATFORMS as readonly string[]).includes(record.platform)) {
    failArtifact("manifest-invalid", `${where}.platform must be one of ${EMBEDDED_RUNTIME_PLATFORMS.join(", ")}`)
  }
  if (typeof record.arch !== "string" || !(EMBEDDED_RUNTIME_ARCHES as readonly string[]).includes(record.arch)) {
    failArtifact("manifest-invalid", `${where}.arch must be one of ${EMBEDDED_RUNTIME_ARCHES.join(", ")}`)
  }
  return { platform: record.platform as EmbeddedRuntimePlatform, arch: record.arch as EmbeddedRuntimeArch }
}

/** The ACP subcommand. An artifact that does not launch it is not an ACP runtime. */
export const EMBEDDED_RUNTIME_ACP_ARGS: readonly string[] = ["acp"]

function parseLaunch(raw: unknown, where: string): EmbeddedRuntimeLaunchDescriptor {
  const record = expectObject(raw, where)
  expectExactKeys(record, ["command", "args", "transport", "framing", "protocolVersion"], where)
  const transport = record.transport
  if (typeof transport !== "string" || !(EMBEDDED_RUNTIME_TRANSPORTS as readonly string[]).includes(transport)) {
    failArtifact("manifest-invalid", `${where}.transport must be one of ${EMBEDDED_RUNTIME_TRANSPORTS.join(", ")}`)
  }
  const framing = record.framing
  if (typeof framing !== "string" || !(EMBEDDED_RUNTIME_FRAMINGS as readonly string[]).includes(framing)) {
    failArtifact("manifest-invalid", `${where}.framing must be one of ${EMBEDDED_RUNTIME_FRAMINGS.join(", ")}`)
  }
  if (!Array.isArray(record.args) || record.args.length === 0) {
    failArtifact("manifest-invalid", `${where}.args must be a non-empty array`)
  }
  const args: string[] = []
  for (let index = 0; index < record.args.length; index += 1) {
    const value = record.args[index]
    if (typeof value !== "string" || value.length === 0 || value.length > 128) {
      failArtifact("manifest-invalid", `${where}.args[${index}] must be a non-empty string of at most 128 characters`)
    }
    // An argument is not a path and must not smuggle one past the path rules.
    if (
      value.includes("\0") ||
      value.includes("\\") ||
      value.startsWith("/") ||
      /^[a-zA-Z]:[\\/]/.test(value) ||
      value.split("/").some((segment) => segment === "..")
    ) {
      failArtifact("unsafe-path", `${where}.args[${index}] must not contain a path`)
    }
    args.push(value)
  }
  if (args.length !== 1 || args[0] !== EMBEDDED_RUNTIME_ACP_ARGS[0]) {
    failArtifact(
      "manifest-invalid",
      `${where}.args must be exactly ["${EMBEDDED_RUNTIME_ACP_ARGS[0]}"] so the child is launched in ACP mode`,
    )
  }
  const protocolVersion = expectPositiveInteger(record, "protocolVersion", where)
  if (protocolVersion !== EMBEDDED_RUNTIME_ACP_PROTOCOL_VERSION) {
    failArtifact(
      "manifest-invalid",
      `${where}.protocolVersion ${protocolVersion} is not the supported ACP protocol version ${EMBEDDED_RUNTIME_ACP_PROTOCOL_VERSION}`,
    )
  }
  return {
    command: normalizeArtifactPath(record.command, `${where}.command`),
    args,
    transport: transport as EmbeddedRuntimeTransport,
    framing: framing as EmbeddedRuntimeFraming,
    protocolVersion,
  }
}

function parseFileEntry(raw: unknown, where: string): EmbeddedRuntimeManifestFile {
  const record = expectObject(raw, where)
  expectExactKeys(record, ["path", "sizeBytes", "sha256", "role"], where)
  const role = record.role
  if (typeof role !== "string" || !(EMBEDDED_RUNTIME_FILE_ROLES as readonly string[]).includes(role)) {
    failArtifact("unknown-file-role", `${where}.role must be one of ${EMBEDDED_RUNTIME_FILE_ROLES.join(", ")}`)
  }
  return {
    path: normalizeArtifactPath(record.path, `${where}.path`),
    sizeBytes: expectPositiveInteger(record, "sizeBytes", where),
    sha256: expectSha256(record, "sha256", where),
    role: role as EmbeddedRuntimeFileRole,
  }
}

function parseCapabilities(raw: unknown, where: string): EmbeddedRuntimeCapability[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    failArtifact("manifest-invalid", `${where} must be a non-empty array`)
  }
  const capabilities: EmbeddedRuntimeCapability[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index]
    if (typeof value !== "string" || !(EMBEDDED_RUNTIME_CAPABILITIES as readonly string[]).includes(value)) {
      failArtifact(
        "unknown-capability",
        `${where}[${index}] is not a known ACP runtime capability; expected one of ${EMBEDDED_RUNTIME_CAPABILITIES.join(", ")}`,
      )
    }
    capabilities.push(value as EmbeddedRuntimeCapability)
  }
  for (let index = 1; index < capabilities.length; index += 1) {
    if (capabilities[index - 1]! >= capabilities[index]!) {
      failArtifact("manifest-invalid", `${where} must be sorted without duplicates`)
    }
  }
  return capabilities
}

/**
 * Parse and validate an ACP runtime manifest.
 *
 * Pure schema check: it never touches the filesystem. Filesystem agreement is
 * the separate `verifyEmbeddedRuntimeArtifact` step so schema failures and
 * integrity failures stay distinguishable.
 */
export function parseEmbeddedRuntimeManifest(raw: unknown, where = "manifest"): EmbeddedRuntimeManifest {
  const record = expectObject(raw, where)
  if (record.schemaVersion !== EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION) {
    failArtifact(
      "manifest-unsupported-schema",
      `${where}.schemaVersion ${JSON.stringify(record.schemaVersion)} is not supported; this reader implements ${EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION} (ACP runtime artifact)`,
    )
  }
  expectExactKeys(
    record,
    ["schemaVersion", "artifactKind", "runtime", "target", "launch", "commandSha256", "checksumAlgorithm", "contentSha256", "capabilities", "files"],
    where,
  )
  if (record.artifactKind !== EMBEDDED_RUNTIME_ARTIFACT_KIND) {
    failArtifact(
      "manifest-invalid",
      `${where}.artifactKind must be "${EMBEDDED_RUNTIME_ARTIFACT_KIND}"; a version-1 Serve bundle is not an ACP runtime artifact`,
    )
  }
  if (record.checksumAlgorithm !== EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM) {
    failArtifact(
      "checksum-algorithm-unsupported",
      `${where}.checksumAlgorithm ${JSON.stringify(record.checksumAlgorithm)} is not supported; this reader implements only "${EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM}"`,
    )
  }

  if (!Array.isArray(record.files) || record.files.length === 0) {
    failArtifact("manifest-invalid", `${where}.files must be a non-empty array`)
  }
  const files = record.files.map((entry, index) => parseFileEntry(entry, `${where}.files[${index}]`))
  for (let index = 1; index < files.length; index += 1) {
    if (files[index - 1]!.path >= files[index]!.path) {
      failArtifact("manifest-invalid", `${where}.files must be sorted by path without duplicates`)
    }
  }

  return {
    schemaVersion: EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
    artifactKind: EMBEDDED_RUNTIME_ARTIFACT_KIND,
    runtime: parseRuntime(record.runtime, `${where}.runtime`),
    target: parseTarget(record.target, `${where}.target`),
    launch: parseLaunch(record.launch, `${where}.launch`),
    commandSha256: expectSha256(record, "commandSha256", where),
    checksumAlgorithm: EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM,
    contentSha256: expectSha256(record, "contentSha256", where),
    capabilities: parseCapabilities(record.capabilities, `${where}.capabilities`),
    files,
  }
}

/**
 * Check every cross-field invariant that a single field cannot establish.
 *
 * All fail-closed: a manifest that launches a command it does not ship, ships it
 * under a different digest, or whose declared list does not hash to its own
 * `contentSha256` is rejected instead of repaired.
 */
export function assertManifestSelfConsistent(manifest: EmbeddedRuntimeManifest, where = "manifest"): void {
  const byPath = new Map(manifest.files.map((file) => [file.path, file]))

  const commandFile = byPath.get(manifest.launch.command)
  if (!commandFile) {
    failArtifact("launch-mismatch", `${where}.launch.command "${manifest.launch.command}" is not declared in files[]`)
  }
  if (commandFile.role !== "executable") {
    failArtifact(
      "launch-mismatch",
      `${where}.launch.command "${manifest.launch.command}" is declared with role "${commandFile.role}" instead of "executable"`,
    )
  }
  if (commandFile.sha256 !== manifest.commandSha256) {
    failArtifact(
      "launch-mismatch",
      `${where}.commandSha256 ${manifest.commandSha256} does not match files["${manifest.launch.command}"].sha256 ${commandFile.sha256}`,
    )
  }

  const executables = manifest.files.filter((file) => file.role === "executable")
  if (executables.length !== 1) {
    failArtifact(
      "launch-mismatch",
      `${where}.files declares ${executables.length} executable entries; an ACP runtime artifact must ship exactly one launchable command`,
    )
  }

  const recomputed = canonicalContentDigest(
    manifest.files.map((file) => ({ path: file.path, sizeBytes: file.sizeBytes, sha256: file.sha256 })),
  )
  if (recomputed !== manifest.contentSha256) {
    failArtifact(
      "content-digest-mismatch",
      `${where}.contentSha256 ${manifest.contentSha256} does not match the canonical digest ${recomputed} of the declared files[]`,
    )
  }
}

/**
 * Reject an artifact that targets a different platform/arch than the host.
 *
 * There is no cross-arch fallback. The artifact ships a prebuilt native addon
 * and a platform executable, so running it on the wrong target is an unproven
 * configuration rather than a degraded-but-working one.
 */
export function assertManifestTargetsHost(
  manifest: EmbeddedRuntimeManifest,
  host: { platform: EmbeddedRuntimePlatform; arch: EmbeddedRuntimeArch },
  where = "manifest",
): void {
  if (manifest.target.platform !== host.platform || manifest.target.arch !== host.arch) {
    failArtifact(
      "platform-mismatch",
      `${where}.target is ${manifest.target.platform}/${manifest.target.arch}; host is ${host.platform}/${host.arch}`,
    )
  }
}

/**
 * Reject a manifest that advertises a capability this build cannot back.
 *
 * Exposed so a host can assert capability support before spawning, and so a
 * future edit that widens the vocabulary has to confront the isolation question
 * rather than append a token.
 */
export function assertManifestCapabilitiesSupported(
  manifest: EmbeddedRuntimeManifest,
  supported: readonly EmbeddedRuntimeCapability[],
  where = "manifest",
): void {
  const allowed = new Set(supported)
  const unsupported = manifest.capabilities.filter((capability) => !allowed.has(capability))
  if (unsupported.length > 0) {
    failArtifact("unknown-capability", `${where}.capabilities requires unsupported capabilities: ${unsupported.join(", ")}`)
  }
}