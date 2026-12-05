#!/usr/bin/env bun
/**
 * Verify a packaged/installed embedded runtime artifact.
 *
 * This is the packaged-side counterpart to the builder: after electron-builder
 * has produced an install tree, this proves the artifact actually landed outside
 * app.asar, targets the host, and still hashes exactly as built.
 *
 * The outside-asar assertion is structural, not advisory. An artifact inside
 * app.asar cannot be executed as a real filesystem entrypoint by a foreign host
 * and would silently degrade native/WASM loading, so its presence there is
 * treated as a hard failure. This mirrors the existing packaged worktree-store
 * verification rule.
 */
import { existsSync } from "node:fs"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  resolveHostTarget,
  verifyEmbeddedRuntimeArtifact,
  type EmbeddedRuntimeFileRole,
} from "@opencode-ai/embedded-runtime-artifact"

import { EMBEDDED_RUNTIME_RESOURCE_DIRECTORY } from "./build-embedded-runtime-artifact"

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(packageDir, "..")

/** Roles an embedded runtime artifact must never be empty in. */
const REQUIRED_ROLES: readonly EmbeddedRuntimeFileRole[] = ["executable"]

async function findArtifactRoots(dist: string, depth = 0): Promise<string[]> {
  if (depth > 8 || !existsSync(dist)) return []
  const found: string[] = []
  for (const entry of await readdir(dist, { withFileTypes: true })) {
    const full = path.join(dist, entry.name)
    if (entry.isDirectory() && entry.name === EMBEDDED_RUNTIME_RESOURCE_DIRECTORY) found.push(full)
    else if (entry.isDirectory()) found.push(...(await findArtifactRoots(full, depth + 1)))
  }
  return found
}

export interface VerifyPackagedEmbeddedRuntimeOptions {
  /** Expected platform/arch. Defaults to the running host. */
  host?: { platform: ReturnType<typeof resolveHostTarget>["platform"]; arch: ReturnType<typeof resolveHostTarget>["arch"] }
}

export async function verifyPackagedEmbeddedRuntimeArtifact(
  dist: string,
  options: VerifyPackagedEmbeddedRuntimeOptions = {},
) {
  const roots = await findArtifactRoots(dist)
  if (roots.length === 0) {
    throw new Error(
      `Packaged embedded runtime artifact not found: expected a "${EMBEDDED_RUNTIME_RESOURCE_DIRECTORY}" directory under ${dist}. ` +
        `Add it to electron-builder extraResources so it ships outside app.asar.`,
    )
  }
  if (roots.length > 1) {
    throw new Error(
      `Expected exactly one packaged embedded runtime artifact under ${dist}; found ${roots.length} at ${roots.join(", ")}`,
    )
  }
  const root = roots[0]!
  const relative = path.relative(dist, root).split(path.sep).join("/")

  if (relative.split("/").includes("app.asar")) {
    throw new Error(
      `Packaged embedded runtime artifact must live outside app.asar so it stays executable and can load native/WASM dependencies; found ${relative}`,
    )
  }

  const host = options.host ?? resolveHostTarget(process.platform, process.arch)
  const result = await verifyEmbeddedRuntimeArtifact(root, { host, where: `packaged embedded runtime (${relative})` })

  const roles = new Set(result.manifest.files.map((file) => file.role))
  const absent = REQUIRED_ROLES.filter((role) => !roles.has(role))
  if (absent.length > 0) {
    throw new Error(
      `Packaged embedded runtime artifact ${relative} is missing required payload roles: ${absent.join(", ")}. ` +
        `An artifact without WASM and native dependencies is not a complete runtime.`,
    )
  }

  console.log(
    `Packaged embedded runtime artifact verified at ${relative} ` +
      `target=${result.manifest.target.platform}/${result.manifest.target.arch} ` +
      `command=${result.manifest.launch.command} acp=${result.manifest.launch.protocolVersion} files=${result.verifiedFiles} bytes=${result.verifiedBytes} ` +
      `contentSha256=${result.manifest.contentSha256}`,
  )
  return result
}

if (import.meta.main) {
  const dist = path.resolve(process.argv[2] ?? path.join(desktopDir, "dist"))
  await verifyPackagedEmbeddedRuntimeArtifact(dist)
}