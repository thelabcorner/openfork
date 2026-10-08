import { failArtifact } from "./errors"

export const EMBEDDED_RUNTIME_PLATFORMS = ["darwin", "linux", "win32"] as const
export type EmbeddedRuntimePlatform = (typeof EMBEDDED_RUNTIME_PLATFORMS)[number]

export const EMBEDDED_RUNTIME_ARCHES = ["x64", "arm64"] as const
export type EmbeddedRuntimeArch = (typeof EMBEDDED_RUNTIME_ARCHES)[number]

export interface EmbeddedRuntimeTarget {
  platform: EmbeddedRuntimePlatform
  arch: EmbeddedRuntimeArch
}

/**
 * Map a Node platform/arch pair onto the artifact target vocabulary.
 *
 * Node's `process.arch` already uses the same tokens as the artifact manifest
 * (`x64`/`arm64`); Node's `process.platform` is `win32` rather than `windows`.
 * Anything outside the closed vocabulary fails closed instead of being coerced,
 * because an unrecognised target cannot be proven compatible with any host.
 */
export function resolveHostTarget(nodePlatform: string, nodeArch: string): EmbeddedRuntimeTarget {
  if (!(EMBEDDED_RUNTIME_PLATFORMS as readonly string[]).includes(nodePlatform)) {
    failArtifact("platform-mismatch", `host platform "${nodePlatform}" is not a supported embedded runtime target`)
  }
  if (!(EMBEDDED_RUNTIME_ARCHES as readonly string[]).includes(nodeArch)) {
    failArtifact("platform-mismatch", `host arch "${nodeArch}" is not a supported embedded runtime target`)
  }
  return { platform: nodePlatform as EmbeddedRuntimePlatform, arch: nodeArch as EmbeddedRuntimeArch }
}

export function describeTarget(target: EmbeddedRuntimeTarget): string {
  return `${target.platform}/${target.arch}`
}
