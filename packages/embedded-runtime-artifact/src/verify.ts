import { readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"

import { sha256Hex } from "./digest"
import { EmbeddedRuntimeArtifactError, failArtifact } from "./errors"
import {
  assertManifestSelfConsistent,
  assertManifestTargetsHost,
  EMBEDDED_RUNTIME_MANIFEST_FILE,
  parseEmbeddedRuntimeManifest,
  type EmbeddedRuntimeManifest,
} from "./manifest"
import { normalizeArtifactPath, resolveArtifactPath } from "./paths"
import type { EmbeddedRuntimeTarget } from "./platform"

export interface VerifyEmbeddedRuntimeOptions {
  /** Expected platform/arch. Verification fails closed on mismatch. */
  host: EmbeddedRuntimeTarget
  /** Artifact-relative paths that may exist without being declared. */
  allowUndeclared?: readonly string[]
  /** Manifest filename override, for fixtures that rename the manifest. */
  manifestFile?: string
  where?: string
}

export interface VerifyEmbeddedRuntimeResult {
  manifest: EmbeddedRuntimeManifest
  /**
   * Absolute path of the ACP executable, for a host to spawn.
   *
   * A host still owns lifecycle policy (single-flight start, health, restart
   * generation, shutdown), which lives with DR02. This artifact states only what
   * to execute and with which arguments.
   */
  commandAbsolutePath: string
  verifiedFiles: number
  verifiedBytes: number
}

async function collectArtifactFiles(root: string, current: string, files: string[]): Promise<void> {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name)
    const relative = path.relative(root, full).split(path.sep).join("/")
    // A symlink inside an artifact could redirect a declared read to a file
    // outside the artifact root, which would defeat digest verification
    // entirely. Reject rather than resolve and follow.
    if (entry.isSymbolicLink()) {
      failArtifact("unsupported-entry", `artifact contains a symbolic link at "${relative}"`)
    }
    if (entry.isDirectory()) {
      await collectArtifactFiles(root, full, files)
      continue
    }
    if (!entry.isFile()) failArtifact("unsupported-entry", `artifact contains an unsupported entry at "${relative}"`)
    files.push(relative)
  }
}

/**
 * Read, validate, and cryptographically verify an embedded runtime artifact.
 *
 * Every check fails closed. A missing or unreadable input is reported as a
 * thrown EmbeddedRuntimeArtifactError with a stable `code`, never as a warning
 * and never as a partially-trusted result, so a caller cannot accidentally treat
 * an unverified artifact as usable.
 */
export async function verifyEmbeddedRuntimeArtifact(
  root: string,
  options: VerifyEmbeddedRuntimeOptions,
): Promise<VerifyEmbeddedRuntimeResult> {
  const where = options.where ?? "embedded-runtime-artifact"
  const manifestFile = normalizeArtifactPath(
    options.manifestFile ?? EMBEDDED_RUNTIME_MANIFEST_FILE,
    `${where}.manifestFile`,
  )
  const manifestPath = resolveArtifactPath(root, manifestFile)

  let raw: string
  try {
    raw = await readFile(manifestPath, "utf8")
  } catch {
    failArtifact("missing-file", `${where}: no readable manifest at "${manifestFile}" under ${root}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    failArtifact("manifest-invalid", `${where}: manifest is not valid JSON: ${errorText(error)}`)
  }

  const manifest = parseEmbeddedRuntimeManifest(parsed, `${where}.manifest`)
  assertManifestTargetsHost(manifest, options.host, `${where}.manifest`)
  assertManifestSelfConsistent(manifest, `${where}.manifest`)

  const present: string[] = []
  await collectArtifactFiles(root, root, present)

  const declared = new Set(manifest.files.map((file) => file.path))
  const tolerated = new Set<string>([manifestFile])
  for (const allowed of options.allowUndeclared ?? []) {
    tolerated.add(normalizeArtifactPath(allowed, `${where}.allowUndeclared`))
  }
  for (const relative of present) {
    if (declared.has(relative) || tolerated.has(relative)) continue
    failArtifact("undeclared-file", `${where}: artifact contains undeclared file "${relative}"`)
  }

  let verifiedBytes = 0
  for (const file of manifest.files) {
    const absolute = resolveArtifactPath(root, file.path)
    let bytes: Buffer
    try {
      const info = await stat(absolute)
      if (!info.isFile()) failArtifact("unsupported-entry", `${where}: declared file "${file.path}" is not a regular file`)
      bytes = await readFile(absolute)
    } catch (error) {
      if (error instanceof EmbeddedRuntimeArtifactError) throw error
      failArtifact("missing-file", `${where}: declared file "${file.path}" is unreadable under ${root}`)
    }
    if (bytes.byteLength !== file.sizeBytes) {
      failArtifact("file-size-mismatch", `${where}: "${file.path}" expected ${file.sizeBytes} bytes, found ${bytes.byteLength}`)
    }
    const digest = sha256Hex(bytes)
    if (digest !== file.sha256) {
      failArtifact("file-digest-mismatch", `${where}: "${file.path}" expected sha256 ${file.sha256}, found ${digest}`)
    }
    verifiedBytes += bytes.byteLength
  }

  return {
    manifest,
    commandAbsolutePath: resolveArtifactPath(root, manifest.launch.command),
    verifiedFiles: manifest.files.length,
    verifiedBytes,
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}