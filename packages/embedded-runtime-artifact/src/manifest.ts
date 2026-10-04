import { canonicalContentDigest, SHA256_HEX_PATTERN } from "./digest"
import { failArtifact } from "./errors"
import { normalizeArtifactPath } from "./paths"
import { EMBEDDED_RUNTIME_ARCHES, EMBEDDED_RUNTIME_PLATFORMS, type EmbeddedRuntimeArch, type EmbeddedRuntimePlatform } from "./platform"

/** Manifest schema version implemented by this reader. */
export const EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION = 1

/** Discriminator so a foreign JSON document cannot be mistaken for this artifact. */
export const EMBEDDED_RUNTIME_ARTIFACT_KIND = "openfork-embedded-runtime"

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
 * Sidecar protocol revision this artifact build speaks.
 *
 * Kept distinct from `schemaVersion`: the manifest describes the artifact's own
 * layout, this describes the host<->runtime wire contract.
 */
export const EMBEDDED_RUNTIME_PROTOCOL_VERSION = 1

export const EMBEDDED_RUNTIME_CHANNELS = ["dev", "beta", "prod"] as const
export type EmbeddedRuntimeChannel = (typeof EMBEDDED_RUNTIME_CHANNELS)[number]

/**
 * Closed capability vocabulary.
 *
 * An unknown capability fails closed. A host that understands only a subset must
 * negotiate on this closed set rather than discovering support by trial, because
 * spec section 10 requires explicit incompatibility instead of best-effort
 * routing.
 */
export const EMBEDDED_RUNTIME_CAPABILITIES = [
  "local.events.v1",
  "local.permissions.v1",
  "local.presgen-tools.v1",
  "local.sessions",
] as const
export type EmbeddedRuntimeCapability = (typeof EMBEDDED_RUNTIME_CAPABILITIES)[number]

/** Closed file-role vocabulary. `wasm` and `native` are distinct on purpose. */
export const EMBEDDED_RUNTIME_FILE_ROLES = ["asset", "entrypoint", "native", "server", "wasm", "worker"] as const
export type EmbeddedRuntimeFileRole = (typeof EMBEDDED_RUNTIME_FILE_ROLES)[number]

export interface EmbeddedRuntimeManifestFile {
  /** Artifact-relative POSIX path. */
  path: string
  sizeBytes: number
  sha256: string
  role: EmbeddedRuntimeFileRole
}

export interface EmbeddedRuntimeManifest {
  schemaVersion: typeof EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION
  artifactKind: typeof EMBEDDED_RUNTIME_ARTIFACT_KIND
  runtime: {
    /** Opaque build identity of the runtime payload (not necessarily semver). */
    runtimeBuild: string
    /** Human-facing product version of the OpenFork runtime. */
    runtimeVersion: string
    protocolVersion: number
    channel: EmbeddedRuntimeChannel
  }
  target: {
    platform: EmbeddedRuntimePlatform
    arch: EmbeddedRuntimeArch
  }
  /** Artifact-relative POSIX path a host spawns. Must appear in `files`. */
  entrypoint: string
  /** Must equal `files[entrypoint].sha256`. */
  entrypointSha256: string
  /** Artifact-relative POSIX path of the server bundle, or null when inlined. */
  serverBundle: string | null
  checksumAlgorithm: typeof EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM
  /** Canonical digest over `files`; see `canonicalContentDigest`. */
  contentSha256: string
  capabilities: EmbeddedRuntimeCapability[]
  files: EmbeddedRuntimeManifestFile[]
}

const VERSION_TOKEN_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/
const SHA256_TOKEN_PATTERN = SHA256_HEX_PATTERN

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
  if (typeof value !== "string" || !SHA256_TOKEN_PATTERN.test(value)) {
    failArtifact("manifest-invalid", `${where}.${key} must be a lowercase hex sha256 digest`)
  }
  return value
}

function parseRuntime(raw: unknown, where: string): EmbeddedRuntimeManifest["runtime"] {
  const record = expectObject(raw, where)
  expectExactKeys(record, ["runtimeBuild", "runtimeVersion", "protocolVersion", "channel"], where)
  const channel = record.channel
  if (typeof channel !== "string" || !(EMBEDDED_RUNTIME_CHANNELS as readonly string[]).includes(channel)) {
    failArtifact("manifest-invalid", `${where}.channel must be one of ${EMBEDDED_RUNTIME_CHANNELS.join(", ")}`)
  }
  const protocolVersion = expectPositiveInteger(record, "protocolVersion", where)
  if (protocolVersion !== EMBEDDED_RUNTIME_PROTOCOL_VERSION) {
    failArtifact(
      "manifest-invalid",
      `${where}.protocolVersion ${protocolVersion} is not the supported sidecar protocol version ${EMBEDDED_RUNTIME_PROTOCOL_VERSION}`,
    )
  }
  return {
    runtimeBuild: expectToken(record, "runtimeBuild", where, VERSION_TOKEN_PATTERN),
    runtimeVersion: expectToken(record, "runtimeVersion", where, VERSION_TOKEN_PATTERN),
    protocolVersion,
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
        `${where}[${index}] is not a known embedded runtime capability; expected one of ${EMBEDDED_RUNTIME_CAPABILITIES.join(", ")}`,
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
 * Parse and validate an embedded runtime manifest.
 *
 * This is a pure schema check: it never touches the filesystem. Filesystem
 * agreement (declared bytes actually exist and hash as declared) is the separate
 * `verifyEmbeddedRuntimeArtifact` step so the two failures stay distinguishable.
 */
export function parseEmbeddedRuntimeManifest(raw: unknown, where = "manifest"): EmbeddedRuntimeManifest {
  const record = expectObject(raw, where)
  if (record.schemaVersion !== EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION) {
    failArtifact(
      "manifest-unsupported-schema",
      `${where}.schemaVersion ${JSON.stringify(record.schemaVersion)} is not supported; this reader implements ${EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION}`,
    )
  }
  expectExactKeys(
    record,
    [
      "schemaVersion",
      "artifactKind",
      "runtime",
      "target",
      "entrypoint",
      "entrypointSha256",
      "serverBundle",
      "checksumAlgorithm",
      "contentSha256",
      "capabilities",
      "files",
    ],
    where,
  )
  if (record.artifactKind !== EMBEDDED_RUNTIME_ARTIFACT_KIND) {
    failArtifact("manifest-invalid", `${where}.artifactKind must be "${EMBEDDED_RUNTIME_ARTIFACT_KIND}"`)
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

  const serverBundleRaw = record.serverBundle
  if (serverBundleRaw !== null && typeof serverBundleRaw !== "string") {
    failArtifact("manifest-invalid", `${where}.serverBundle must be a string or null`)
  }
  const serverBundle = serverBundleRaw === null ? null : normalizeArtifactPath(serverBundleRaw, `${where}.serverBundle`)

  return {
    schemaVersion: EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
    artifactKind: EMBEDDED_RUNTIME_ARTIFACT_KIND,
    runtime: parseRuntime(record.runtime, `${where}.runtime`),
    target: parseTarget(record.target, `${where}.target`),
    entrypoint: normalizeArtifactPath(record.entrypoint, `${where}.entrypoint`),
    entrypointSha256: expectSha256(record, "entrypointSha256", where),
    serverBundle,
    checksumAlgorithm: EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM,
    contentSha256: expectSha256(record, "contentSha256", where),
    capabilities: parseCapabilities(record.capabilities, `${where}.capabilities`),
    files,
  }
}

/**
 * Check every cross-field invariant that a single field cannot establish.
 *
 * All of these are fail-closed: a manifest that names an entrypoint it does not
 * ship, ships an entrypoint under a different digest, or whose declared list does
 * not hash to its own `contentSha256` is rejected instead of repaired.
 */
export function assertManifestSelfConsistent(manifest: EmbeddedRuntimeManifest, where = "manifest"): void {
  const byPath = new Map(manifest.files.map((file) => [file.path, file]))

  const entrypointFile = byPath.get(manifest.entrypoint)
  if (!entrypointFile) {
    failArtifact("entrypoint-mismatch", `${where}.entrypoint "${manifest.entrypoint}" is not declared in files[]`)
  }
  if (entrypointFile.role !== "entrypoint") {
    failArtifact(
      "entrypoint-mismatch",
      `${where}.entrypoint "${manifest.entrypoint}" is declared with role "${entrypointFile.role}" instead of "entrypoint"`,
    )
  }
  if (entrypointFile.sha256 !== manifest.entrypointSha256) {
    failArtifact(
      "entrypoint-mismatch",
      `${where}.entrypointSha256 ${manifest.entrypointSha256} does not match files["${manifest.entrypoint}"].sha256 ${entrypointFile.sha256}`,
    )
  }

  if (manifest.serverBundle !== null) {
    const serverFile = byPath.get(manifest.serverBundle)
    if (!serverFile) {
      failArtifact("entrypoint-mismatch", `${where}.serverBundle "${manifest.serverBundle}" is not declared in files[]`)
    }
    if (serverFile.role !== "server") {
      failArtifact(
        "entrypoint-mismatch",
        `${where}.serverBundle "${manifest.serverBundle}" is declared with role "${serverFile.role}" instead of "server"`,
      )
    }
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
 * and a host-built server bundle, so running it on the wrong target is an
 * unproven configuration, not a degraded-but-working one.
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