import { posix, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { isLoopbackHostname, RUNTIME_HOST_PROTOCOL } from "./protocol.ts"
import { artifactTarget, type EmbeddedRuntimeArtifact } from "./types.ts"

export type ArtifactProblem =
  | "artifactKind"
  | "platform"
  | "arch"
  | "entrypoint"
  | "entrypointSha256"
  | "hostProtocol"
  | "root"
  | "capabilities"
  | "runtimeModule"
  | "stateRoot"

/**
 * Fail-closed validation of the *minimal* artifact view `spawnRuntime` needs.
 *
 * This validates structural safety only (identity, bounds, loopback-safe
 * entrypoint resolution). It deliberately does NOT verify checksums: that is
 * DR10's `verifyEmbeddedRuntimeArtifact`, and duplicating it here would create
 * two definitions of "verified". Hosts pass DR10's verifier through
 * `SpawnRuntimeOptions.verify` to fuse verification with spawn.
 */
export function inspectEmbeddedRuntimeArtifact(
  artifact: EmbeddedRuntimeArtifact,
  host: { platform: string; arch: string },
): ArtifactProblem[] {
  const problems: ArtifactProblem[] = []
  const target = artifactTarget(artifact)
  if (artifact?.artifactKind !== "openfork-embedded-runtime") problems.push("artifactKind")
  if (target.platform !== host.platform) problems.push("platform")
  if (target.arch !== host.arch) problems.push("arch")
  if (typeof artifact?.hostProtocol !== "number" || artifact.hostProtocol !== RUNTIME_HOST_PROTOCOL) {
    problems.push("hostProtocol")
  }
  if (!Array.isArray(artifact?.capabilities)) problems.push("capabilities")
  const root = artifact?.root
  if (typeof root !== "string" || root.length === 0 || root.length > 4096) {
    problems.push("root")
  }
  const entrypoint = artifact?.entrypoint
  if (
    typeof entrypoint !== "string" ||
    entrypoint.length === 0 ||
    entrypoint.length > 4096 ||
    entrypoint.includes("\\") ||
    entrypoint.startsWith("/") ||
    entrypoint.split("/").some((segment) => segment === ".." || segment === "." || segment.length === 0)
  ) {
    problems.push("entrypoint")
  }
  if (!/^[a-f0-9]{64}$/.test(String(artifact?.entrypointSha256))) problems.push("entrypointSha256")
  if (
    artifact?.runtimeModule !== undefined &&
    (typeof artifact.runtimeModule !== "string" ||
      artifact.runtimeModule.length === 0 ||
      artifact.runtimeModule.length > 4096)
  ) {
    problems.push("runtimeModule")
  }
  return problems
}

/**
 * Wire-compatibility guard for the DR10 manifest contract.
 *
 * `EmbeddedRuntimeManifest` is owned by
 * `packages/desktop/scripts/embedded-runtime/manifest.ts`. Because that module
 * does not exist yet, we cannot `import type` from it without breaking this
 * package's typecheck. Instead we assert the *direction that matters*: any
 * object satisfying DR10's manifest must be accepted here structurally. The
 * test suite re-checks this against the real module the moment it lands, so a
 * schema change cannot silently break the spawn path.
 */
export type EmbeddedRuntimeManifestCompatibility<T> = T extends EmbeddedRuntimeArtifact ? true : never

/**
 * Module specifier DR10's artifact should advertise for dev resolution.
 *
 * `pathToFileURL` rather than string concatenation: a hand-built
 * `file:///${root}` yields four slashes for an absolute POSIX root and is
 * malformed for a Windows drive path. Artifact entrypoints are always posix
 * relative, so the join is done explicitly instead of relying on the host
 * platform's separator.
 */
export function resolveRuntimeModule(artifact: EmbeddedRuntimeArtifact, stateRoot: string): string {
  if (artifact.runtimeModule) return artifact.runtimeModule
  const root = artifact.root.replace(/[/\\]+$/, "")
  const entrypoint = artifact.entrypoint
    .split("/")
    .filter((segment) => segment.length > 0)
    .join(sep)
  return pathToFileURL(`${root}${sep}${entrypoint}`).href
}

const LOOPBACK_HOSTNAME = "127.0.0.1"

/** Default bind target. Constant so every embedder agrees on loopback. */
export function defaultRuntimeHostname(): string {
  return LOOPBACK_HOSTNAME
}

export { isLoopbackHostname }
