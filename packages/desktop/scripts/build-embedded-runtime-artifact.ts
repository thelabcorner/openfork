#!/usr/bin/env bun
/**
 * Assemble the self-contained embedded OpenFork runtime artifact.
 *
 * The artifact is the fork-owned delivery surface described in spec section 11:
 * a sidecar/server bundle plus its WASM and platform-native dependencies, with a
 * checksummed manifest, packaged so a foreign Electron host (PresGen Desktop)
 * can consume it without any OpenFork Desktop app path.
 *
 * Deliberate exclusions, each for a stated reason:
 * - `*.map` source maps are not shipped. They are large and describe source
 *   layout that a third-party embedder has no license need for.
 * - `.build-stamp` and `.oxp-runtime-refresh.lock` are build-transaction state,
 *   not runtime payload. Shipping the lock file would be actively wrong: another
 *   process could believe a build transaction is live.
 *
 * Run order matters: `packages/opencode` must be built (script/build-node.ts)
 * and `packages/desktop` main must be built (electron-vite) before this script,
 * because it packages their outputs rather than rebuilding them.
 */
import { existsSync } from "node:fs"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  buildEmbeddedRuntimeArtifact,
  cleanEmbeddedRuntimeArtifact,
  resolveHostTarget,
  type EmbeddedRuntimeArtifactSource,
} from "@opencode-ai/embedded-runtime-artifact"

import { resolveChannel, type Channel } from "./utils"

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(packageDir, "..")
const repoRoot = path.resolve(desktopDir, "../..")

/** Directory name both the builder and electron-builder must agree on. */
export const EMBEDDED_RUNTIME_RESOURCE_DIRECTORY = "openfork-runtime"

/** Artifact-relative location of the sidecar entry inside the artifact root. */
const ENTRYPOINT_ARTIFACT_PATH = "sidecar/sidecar.js"
const SERVER_ARTIFACT_PATH = "server/node.js"

function requireFile(candidate: string, what: string): string {
  if (!existsSync(candidate)) {
    throw new Error(
      `embedded runtime artifact: missing ${what} at ${candidate}. ` +
        `Build the OpenFork node bundle and the desktop main bundle before assembling the artifact.`,
    )
  }
  return candidate
}

async function listFiles(dir: string, extension: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => entry.name)
    .sort()
}

/**
 * Locate an installed platform-native package directory.
 *
 * Bun's workspace layout keeps transitive packages under `node_modules/.bun/`
 * as well as per-package `node_modules/`, so both are probed. Probing instead
 * of hardcoding one layout is what lets this script run in CI, in a worktree,
 * and in a plain checkout without a codegen step.
 */
function findNativePackageDir(packageName: string): string | undefined {
  const roots = [
    path.join(repoRoot, "node_modules", ".bun", "node_modules", ...packageName.split("/")),
    path.join(repoRoot, "node_modules", ...packageName.split("/")),
    path.join(desktopDir, "node_modules", ...packageName.split("/")),
    path.join(repoRoot, "packages", "core", "node_modules", ...packageName.split("/")),
  ]
  return roots.find((candidate) => existsSync(path.join(candidate, "package.json")))
}

async function collectNativeSources(
  target: { platform: string; arch: string },
  files: EmbeddedRuntimeArtifactSource[],
): Promise<void> {
  const wanted = [
    { name: `@lydell/node-pty-${target.platform}-${target.arch}`, prefix: "native/node-pty" },
    { name: `@parcel/watcher-${target.platform}-${target.arch}`, prefix: "native/watcher" },
  ]
  const missing: string[] = []
  for (const dependency of wanted) {
    const dir = findNativePackageDir(dependency.name)
    if (!dir) {
      missing.push(dependency.name)
      continue
    }
    const stack: string[] = [dir]
    while (stack.length > 0) {
      const current = stack.pop()!
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) {
          stack.push(full)
          continue
        }
        if (!entry.isFile()) continue
        // Debug symbols and prose are not load-bearing; shipping them inflates
        // the artifact without changing behavior.
        if (/\.(?:pdb|md)$/.test(entry.name)) continue
        const relative = path.relative(dir, full).split(path.sep).join("/")
        files.push({
          from: full,
          to: `${dependency.prefix}/${relative}`,
          role: "native",
        })
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `embedded runtime artifact: required platform-native dependencies are not installed for ${target.platform}/${target.arch}: ${missing.join(", ")}. ` +
        `The artifact cannot claim a native/WASM-complete runtime without them, so this fails closed rather than shipping a runtime whose PTY/watcher support silently breaks.`,
    )
  }
}

export interface BuildEmbeddedRuntimeOptions {
  channel?: Channel
  /** Artifact root. Defaults to packages/desktop/resources/openfork-runtime. */
  outDir?: string
  /** Replace an existing artifact root instead of refusing a non-empty directory. */
  clean?: boolean
}

export async function buildDesktopEmbeddedRuntimeArtifact(options: BuildEmbeddedRuntimeOptions = {}) {
  const channel = options.channel ?? resolveChannel()
  const target = resolveHostTarget(process.platform, process.arch)
  const outDir = options.outDir ?? path.join(desktopDir, "resources", EMBEDDED_RUNTIME_RESOURCE_DIRECTORY)

  const serverDist = path.join(repoRoot, "packages", "opencode", "dist", "node")
  const sidecarEntry = requireFile(
    path.join(desktopDir, "out", "main", "sidecar.js"),
    "desktop sidecar entry (run the desktop main build first)",
  )
  const serverBundle = requireFile(path.join(serverDist, "node.js"), "OpenFork node server bundle")

  const opencodeVersion = (await Bun.file(path.join(repoRoot, "packages", "opencode", "package.json")).json()) as {
    version: string
  }

  const files: EmbeddedRuntimeArtifactSource[] = []

  for (const worker of ["compress-worker.js", "decompress-worker.js"]) {
    const candidate = path.join(serverDist, worker)
    if (existsSync(candidate)) {
      files.push({ from: candidate, to: `server/${worker}`, role: "worker" })
    }
  }

  // WASM modules are loaded by the runtime at execution time, so their hashed
  // names are part of the artifact contract and must be preserved verbatim.
  for (const name of await listFiles(serverDist, ".wasm")) {
    files.push({ from: path.join(serverDist, name), to: `wasm/${name}`, role: "wasm" })
  }

  await collectNativeSources(target, files)

  if (options.clean) await cleanEmbeddedRuntimeArtifact(outDir)

  const manifest = await buildEmbeddedRuntimeArtifact({
    outDir,
    target,
    runtime: {
      runtimeBuild: process.env.OPENCODE_VERSION ?? `local-${channel}`,
      runtimeVersion: opencodeVersion.version,
      channel,
    },
    capabilities: ["local.events.v1", "local.permissions.v1", "local.presgen-tools.v1", "local.sessions"],
    entrypoint: { from: sidecarEntry, to: ENTRYPOINT_ARTIFACT_PATH, role: "entrypoint" },
    serverBundle: { from: serverBundle, to: SERVER_ARTIFACT_PATH, role: "server" },
    files,
  })

  const roles = manifest.files.reduce<Record<string, number>>((counts, file) => {
    counts[file.role] = (counts[file.role] ?? 0) + 1
    return counts
  }, {})
  console.log(
    `Embedded runtime artifact built at ${path.relative(repoRoot, outDir)} ` +
      `target=${target.platform}/${target.arch} channel=${channel} ` +
      `entrypoint=${manifest.entrypoint} files=${manifest.files.length} roles=${JSON.stringify(roles)} ` +
      `contentSha256=${manifest.contentSha256}`,
  )
  return manifest
}

if (import.meta.main) {
  await buildDesktopEmbeddedRuntimeArtifact({
    clean: process.argv.includes("--clean"),
  })
}