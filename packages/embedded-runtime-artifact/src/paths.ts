import { failArtifact } from "./errors"

const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/

/**
 * Validate and normalize an artifact-relative path.
 *
 * Every path that crosses the manifest boundary is POSIX-separated and relative
 * to the artifact root. Absolute paths, drive letters, traversal segments,
 * backslashes, NUL bytes, and Windows-aliasing components (a trailing dot or
 * space, which Windows silently strips) are rejected rather than coerced.
 * Rejecting instead of normalizing is deliberate: a manifest that needs
 * normalization to be usable is evidence that it was not produced by this
 * builder, and silently repairing it would hide a tampered or foreign artifact.
 */
export function normalizeArtifactPath(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0) {
    failArtifact("unsafe-path", `${where}: expected a non-empty artifact-relative path`)
  }
  if (value.length > 512) failArtifact("unsafe-path", `${where}: artifact-relative path exceeds 512 characters`)
  if (value.includes("\0")) failArtifact("unsafe-path", `${where}: path contains a NUL byte`)
  if (value.includes("\\")) {
    failArtifact("unsafe-path", `${where}: path "${value}" contains a backslash; manifests must use forward slashes`)
  }
  if (value.startsWith("/") || WINDOWS_DRIVE_PATTERN.test(value)) {
    failArtifact("unsafe-path", `${where}: path "${value}" must be relative to the artifact root`)
  }
  const segments = value.split("/")
  for (const segment of segments) {
    if (segment.length === 0) failArtifact("unsafe-path", `${where}: path "${value}" contains an empty segment`)
    if (segment === "." || segment === "..") {
      failArtifact("unsafe-path", `${where}: path "${value}" contains a traversal segment`)
    }
    if (segment.endsWith(".") || segment.endsWith(" ")) {
      failArtifact("unsafe-path", `${where}: path "${value}" contains a Windows-aliasing segment`)
    }
  }
  return segments.join("/")
}

/**
 * Join an already-normalized artifact-relative path onto a filesystem root.
 *
 * The path has already been rejected for traversal, absolute, and
 * platform-ambiguous forms, so the join cannot escape the root.
 */
export function resolveArtifactPath(root: string, artifactPath: string): string {
  const safe = normalizeArtifactPath(artifactPath, "resolveArtifactPath")
  const segments = safe.split("/")
  let resolved = root
  for (const segment of segments) resolved = `${resolved}/${segment}`
  return resolved
}
