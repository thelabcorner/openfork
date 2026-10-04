import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import { canonicalContentDigest, sha256Hex } from "./digest"
import { failArtifact } from "./errors"
import {
  assertManifestSelfConsistent,
  EMBEDDED_RUNTIME_ACP_ARGS,
  EMBEDDED_RUNTIME_ACP_PROTOCOL_VERSION,
  EMBEDDED_RUNTIME_ARTIFACT_KIND,
  EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM,
  EMBEDDED_RUNTIME_FRAMINGS,
  EMBEDDED_RUNTIME_MANIFEST_FILE,
  EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
  EMBEDDED_RUNTIME_TRANSPORTS,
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
  /**
   * The ACP runtime executable a host spawns. Exactly one, and its role is
   * forced: the dedicated field decides this, not the filename.
   */
  executable: EmbeddedRuntimeArtifactSource
  /** WASM modules, native addons, licenses, and other assets. */
  files?: readonly EmbeddedRuntimeArtifactSource[]
}

/** Extensions that identify a platform-native binary payload. */
const NATIVE_BINARY_PATTERN = /\.(?:node|dll|so|dylib|exe)$/

/**
 * Infer a file role from its artifact-relative name.
 *
 * `.wasm` and native binaries are separated deliberately: both are load-bearing
 * runtime dependencies and a verifier must be able to assert their presence
 * independently rather than counting "some binary". On Windows the node-pty
 * payload also ships `conpty.dll` and `OpenConsole.exe`, which are loaded by
 * path rather than being incidental assets. The `executable` role is never
 * inferred: only the dedicated `executable` source may claim it, so a stray
 * `.exe` in the payload cannot be mistaken for the launch command.
 */
export function inferRuntimeFileRole(artifactPath: string): EmbeddedRuntimeFileRole {
  if (NATIVE_BINARY_PATTERN.test(artifactPath)) return "native"
  if (artifactPath.endsWith(".wasm")) return "wasm"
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
 * Assemble a self-contained ACP runtime artifact and emit its manifest.
 *
 * The manifest is written last, so an interrupted build leaves a directory with
 * no manifest rather than a manifest advertising files that were never copied.
 * Every copied file is hashed from its bytes *after* the copy, so the recorded
 * digest always describes what is actually on disk.
 *
 * Refuses to write into a non-empty directory instead of clearing it: an
 * artifact build must never be able to delete unrelated staged content.
 */
export async function buildEmbeddedRuntimeArtifact(input: BuildEmbeddedRuntimeInput): Promise<EmbeddedRuntimeManifest> {
  type Resolved = { from: string; to: string; role: EmbeddedRuntimeFileRole; required: boolean }

  // The dedicated `executable` field decides the launch role, not the filename.
  // Inferring it from an extension would let any `.exe` in the payload claim to
  // be the launch command.
  const normalize = (source: EmbeddedRuntimeArtifactSource, role?: EmbeddedRuntimeFileRole): Resolved => ({
    from: source.from,
    to: normalizeArtifactPath(source.to, `buildEmbeddedRuntimeArtifact(${source.to})`),
    role: role ?? source.role ?? inferRuntimeFileRole(source.to),
    required: source.required ?? true,
  })

  const executableResolved = normalize(input.executable, "executable")
  const extraResolved = (input.files ?? []).map((source) => {
    if (source.role === "executable") {
      failArtifact(
        "launch-mismatch",
        `artifact file "${source.to}" declares role "executable"; only the dedicated executable source may claim the launch command`,
      )
    }
    return normalize(source)
  })
  const resolved: Resolved[] = [executableResolved, ...extraResolved]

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

  const executableFile = files.find((file) => file.path === executableResolved.to)
  if (!executableFile) {
    failArtifact("launch-mismatch", `ACP executable "${executableResolved.to}" was not written into the artifact`)
  }
  const manifest: EmbeddedRuntimeManifest = {
    schemaVersion: EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
    artifactKind: EMBEDDED_RUNTIME_ARTIFACT_KIND,
    runtime: {
      runtimeBuild: input.runtime.runtimeBuild,
      runtimeVersion: input.runtime.runtimeVersion,
      channel: input.runtime.channel,
    },
    target: input.target,
    launch: {
      command: executableResolved.to,
      args: [...EMBEDDED_RUNTIME_ACP_ARGS],
      transport: EMBEDDED_RUNTIME_TRANSPORTS[0],
      framing: EMBEDDED_RUNTIME_FRAMINGS[0],
      protocolVersion: EMBEDDED_RUNTIME_ACP_PROTOCOL_VERSION,
    },
    commandSha256: executableFile.sha256,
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