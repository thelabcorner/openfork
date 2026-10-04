import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import { canonicalContentDigest, sha256Hex } from "./digest"
import { failArtifact } from "./errors"
import {
  assertManifestSelfConsistent,
  EMBEDDED_RUNTIME_ARTIFACT_KIND,
  EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM,
  EMBEDDED_RUNTIME_MANIFEST_FILE,
  EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
  EMBEDDED_RUNTIME_PROTOCOL_VERSION,
  type EmbeddedRuntimeCapability,
  type EmbeddedRuntimeChannel,
  type EmbeddedRuntimeFileRole,
  type EmbeddedRuntimeManifest,
  type EmbeddedRuntimeManifestFile,
} from "./manifest"
import { normalizeArtifactPath } from "./paths"
import type { EmbeddedRuntimeTarget } from "./platform"

export interface EmbeddedRuntimeArtifactSource {
  /** Absolute path of the file to package. */
  from: string
  /** Artifact-relative POSIX destination path. */
  to: string
  /**
   * Defaults to `inferRuntimeFileRole(to)`. Set explicitly when the extension
   * cannot distinguish a native addon from an ordinary asset.
   */
  role?: EmbeddedRuntimeFileRole
  /** When false, a missing source is skipped instead of failing the build. */
  required?: boolean
}

export interface BuildEmbeddedRuntimeInput {
  /** Artifact root to create. Must be absent or empty; never overwritten. */
  outDir: string
  target: EmbeddedRuntimeTarget
  runtime: {
    runtimeBuild: string
    runtimeVersion: string
    channel: EmbeddedRuntimeChannel
  }
  capabilities: readonly EmbeddedRuntimeCapability[]
  /** The sidecar entry a host forks. Exactly one role "entrypoint" source. */
  entrypoint: EmbeddedRuntimeArtifactSource
  /** Separate server bundle loaded by the entrypoint, when not inlined. */
  serverBundle?: EmbeddedRuntimeArtifactSource
  /** Workers, WASM modules, native addons, licenses, and other assets. */
  files?: readonly EmbeddedRuntimeArtifactSource[]
}

/** Extensions that identify a platform-native binary payload. */
const NATIVE_BINARY_PATTERN = /\.(?:node|dll|so|dylib|exe)$/

/**
 * Infer a file role from its artifact-relative name.
 *
 * `.wasm` and native binaries are separated deliberately: spec section 11
 * requires both WASM and native dependencies to be packaged, and a verifier must
 * be able to assert their presence independently rather than counting "some
 * binary". On Windows the node-pty payload also ships `conpty.dll` and
 * `OpenConsole.exe`, which are load-bearing runtime dependencies rather than
 * incidental assets, so they are classified as native too.
 */
export function inferRuntimeFileRole(artifactPath: string): EmbeddedRuntimeFileRole {
  if (artifactPath.endsWith(".wasm")) return "wasm"
  if (NATIVE_BINARY_PATTERN.test(artifactPath)) return "native"
  if (/-worker\.(?:js|mjs|cjs)$/.test(artifactPath)) return "worker"
  return "asset"
}

async function isDirectoryEmpty(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length === 0
  } catch {
    return true
  }
}

/**
 * Assemble a self-contained embedded runtime artifact and emit its manifest.
 *
 * The manifest is written last, so an interrupted build leaves a directory with
 * no manifest rather than a manifest advertising files that were never copied.
 * Every copied file is hashed from its bytes *after* the copy, so the recorded
 * digest always describes what is actually on disk rather than what the source
 * claimed.
 *
 * Refuses to write into a non-empty directory instead of clearing it: an
 * artifact build must never be able to delete unrelated staged content.
 */
export async function buildEmbeddedRuntimeArtifact(input: BuildEmbeddedRuntimeInput): Promise<EmbeddedRuntimeManifest> {
  type Resolved = { from: string; to: string; role: EmbeddedRuntimeFileRole; required: boolean }

  // The dedicated `entrypoint` / `serverBundle` fields, not the filename, decide
  // those two roles. Extension inference would classify "sidecar.js" as a plain
  // asset and silently produce an artifact with no entrypoint at all.
  const normalize = (source: EmbeddedRuntimeArtifactSource, role?: EmbeddedRuntimeFileRole): Resolved => ({
    from: source.from,
    to: normalizeArtifactPath(source.to, `buildEmbeddedRuntimeArtifact(${source.to})`),
    role: role ?? source.role ?? inferRuntimeFileRole(source.to),
    required: source.required ?? true,
  })

  const entrypointResolved = normalize(input.entrypoint, "entrypoint")
  const serverResolved = input.serverBundle ? normalize(input.serverBundle, "server") : undefined
  const extraResolved = (input.files ?? []).map((source) => normalize(source))
  const resolved: Resolved[] = [entrypointResolved, ...(serverResolved ? [serverResolved] : []), ...extraResolved]

  const destinations = new Set<string>()
  for (const source of resolved) {
    if (destinations.has(source.to)) {
      failArtifact("manifest-invalid", `two sources both target artifact path "${source.to}"`)
    }
    if (source.to === EMBEDDED_RUNTIME_MANIFEST_FILE) {
      failArtifact("manifest-invalid", `artifact path "${source.to}" is reserved for the generated manifest`)
    }
    destinations.add(source.to)
  }
  const entrypointSources = resolved.filter((source) => source.role === "entrypoint")
  if (entrypointSources.length !== 1) {
    failArtifact(
      "entrypoint-mismatch",
      `an embedded runtime artifact needs exactly one entrypoint source, found ${entrypointSources.length}`,
    )
  }
  const serverSources = resolved.filter((source) => source.role === "server")
  if (serverSources.length > 1) {
    failArtifact(
      "entrypoint-mismatch",
      `an embedded runtime artifact allows at most one server source, found ${serverSources.length}`,
    )
  }

  if (!(await isDirectoryEmpty(input.outDir))) {
    failArtifact("manifest-invalid", `refusing to build into non-empty artifact directory ${input.outDir}`)
  }
  await mkdir(input.outDir, { recursive: true })

  const files: EmbeddedRuntimeManifestFile[] = []
  for (const source of resolved) {
    const destination = path.posix.join(input.outDir, source.to)
    let bytes: Buffer
    try {
      bytes = await readFile(source.from)
    } catch {
      if (!source.required) continue
      failArtifact("missing-file", `required artifact source is unreadable: ${source.from}`)
    }
    await mkdir(path.posix.dirname(destination), { recursive: true })
    await copyFile(source.from, destination)
    // Hash the copied bytes, not the source, so the manifest describes the tree.
    const copied = await readFile(destination)
    if (!copied.equals(bytes)) {
      failArtifact("file-digest-mismatch", `copy of "${source.to}" differs from its source ${source.from}`)
    }
    files.push({ path: source.to, sizeBytes: copied.byteLength, sha256: sha256Hex(copied), role: source.role })
  }

  files.sort((left, right) => Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")))

  const entrypointSource = entrypointSources[0]!
  const entrypointFile = files.find((file) => file.path === entrypointSource.to)
  if (!entrypointFile) {
    failArtifact("entrypoint-mismatch", `entrypoint "${entrypointSource.to}" was not written into the artifact`)
  }
  const manifest: EmbeddedRuntimeManifest = {
    schemaVersion: EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
    artifactKind: EMBEDDED_RUNTIME_ARTIFACT_KIND,
    runtime: {
      runtimeBuild: input.runtime.runtimeBuild,
      runtimeVersion: input.runtime.runtimeVersion,
      protocolVersion: EMBEDDED_RUNTIME_PROTOCOL_VERSION,
      channel: input.runtime.channel,
    },
    target: input.target,
    entrypoint: entrypointSource.to,
    entrypointSha256: entrypointFile.sha256,
    serverBundle: serverSources[0]?.to ?? null,
    checksumAlgorithm: EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM,
    contentSha256: canonicalContentDigest(
      files.map((file) => ({ path: file.path, sizeBytes: file.sizeBytes, sha256: file.sha256 })),
    ),
    capabilities: [...input.capabilities].sort(),
    files,
  }

  // Self-check before publishing: a manifest this builder cannot itself verify is
  // a builder bug, and shipping it would be worse than failing the build.
  assertManifestSelfConsistent(manifest, "buildEmbeddedRuntimeArtifact")

  await writeFile(
    path.posix.join(input.outDir, EMBEDDED_RUNTIME_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  )
  return manifest
}

/** Remove a previously built artifact root. Explicit, never implicit. */
export async function cleanEmbeddedRuntimeArtifact(outDir: string): Promise<void> {
  await rm(outDir, { recursive: true, force: true })
}