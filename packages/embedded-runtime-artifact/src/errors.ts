/**
 * Stable, machine-checkable failure codes for embedded runtime artifact handling.
 *
 * These are part of the artifact contract. Independent verifiers (including the
 * DR16 packaged-artifact gate, which deliberately does not import this package)
 * assert on the code strings, so they must not be renamed without a coordinated
 * schema revision.
 */
export type EmbeddedRuntimeArtifactErrorCode =
  /** The manifest parsed as JSON but does not satisfy the schema contract. */
  | "manifest-invalid"
  /** The manifest declares a schemaVersion this reader does not implement. */
  | "manifest-unsupported-schema"
  /** An artifact-relative path is absolute, traversing, or platform-ambiguous. */
  | "unsafe-path"
  /** The manifest targets a platform/arch other than the verifying host. */
  | "platform-mismatch"
  /** A checksum algorithm other than the single supported one was requested. */
  | "checksum-algorithm-unsupported"
  /** Recomputed canonical content digest disagrees with the manifest. */
  | "content-digest-mismatch"
  /** A declared file's bytes do not hash to its declared sha256. */
  | "file-digest-mismatch"
  /** A declared file's byte length differs from its declared size. */
  | "file-size-mismatch"
  /** The manifest declares a file that is absent from the artifact tree. */
  | "missing-file"
  /** The artifact tree holds a file the manifest does not declare. */
  | "undeclared-file"
  /** The artifact tree holds a symlink, device, socket, or FIFO. */
  | "unsupported-entry"
  /** A declared capability is outside the closed vocabulary. */
  | "unknown-capability"
  /** A declared file role is outside the closed vocabulary. */
  | "unknown-file-role"
  /** entrypoint / entrypointSha256 / serverBundle disagree with files[]. */
  | "entrypoint-mismatch"

export class EmbeddedRuntimeArtifactError extends Error {
  constructor(
    readonly code: EmbeddedRuntimeArtifactErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "EmbeddedRuntimeArtifactError"
  }
}

export function failArtifact(code: EmbeddedRuntimeArtifactErrorCode, message: string): never {
  throw new EmbeddedRuntimeArtifactError(code, message)
}
