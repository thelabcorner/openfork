#!/usr/bin/env bun
/**
 * Assemble the self-contained ACP runtime artifact.
 *
 * The delivered runtime is OpenFork's own compiled executable launched as
 * `openfork acp`, speaking ACP over stdio. That is the canonical local Desktop
 * conversation/session transport; the runtime's internal HTTP listener stays
 * private to the child and no loopback URL or credential is part of this
 * artifact's surface.
 *
 * Why the compiled executable rather than the desktop sidecar bundle: the
 * CLI is built with Bun `compile` to a single outfile, and its server bundle and
 * WASM modules are embedded in the Bun virtual filesystem. So there is no
 * separate in-tree server payload to ship, and `serverBundle` has no meaning
 * here. See src/manifest.ts for the schemaVersion 2 contract.
 *
 * Platform-native addons are packaged as OPTIONAL. The compiled executable is
 * self-contained for JavaScript and WASM, but whether a given build resolves
 * @lydell/node-pty / @parcel/watcher from disk or embeds them is a property of
 * the Bun compile, not of this script. Rather than assert it, this packages what
 * is present, records it truthfully in the manifest, and lets a verifier require
 * the roles it actually needs.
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

import { resolveChannel, windowsify, type Channel } from "./utils"

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(packageDir, "..")
const repoRoot = path.resolve(desktopDir, "../..")

/** Directory name both the builder and electron-builder must agree on. */
export const EMBEDDED_RUNTIME_RESOURCE_DIRECTORY = "openfork-runtime"

/** Artifact-relative location of the ACP executable inside the artifact root. */
export const ACP_EXECUTABLE_ARTIFACT_PATH = "bin/openfork.exe"

/**
 * Locate the compiled OpenFork executable for the host target.
 *
 * `packages/opencode/script/build.ts` names Windows output `openfork-windows-*`
 * (not Node's `win32`), and writes `bin/openfork[.exe]` inside it. The
 * override exists so a dev host can point at a locally built binary without
 * repackaging; it is a build-time input only and is never read at runtime.
 */
export function resolveAcpExecutableSource(target: { platform: string; arch: string }): string {
  const override = process.env.OPENFORK_ACP_EXECUTABLE
  if (override) return override
  const compilePlatform = target.platform === "win32" ? "windows" : target.platform
  const slug = `openfork-${compilePlatform}-${target.arch}`
  return path.join(repoRoot, "packages", "opencode", "dist", slug, "bin", windowsify("openfork"))
}

async function listWasm(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".wasm"))
    .map((entry) => entry.name)
    .sort()
}

/** Probe both the bun store layout and per-package node_modules, read-only. */
function findNativePackageDir(packageName: string): string | undefined {
  const parts = packageName.split("/")
  const roots = [
    path.join(repoRoot, "node_modules", ".bun", "node_modules", ...parts),
    path.join(repoRoot, "node_modules", ...parts),
    path.join(desktopDir, "node_modules", ...parts),
  ]
  return roots.find((candidate) => existsSync(path.join(candidate, "package.json")))
}

async function collectNativeSources(
  target: { platform: string; arch: string },
  files: EmbeddedRuntimeArtifactSource[],
): Promise<void> {
  for (const dependency of [
    { name: `@lydell/node-pty-${target.platform}-${target.arch}`, prefix: "native/node-pty" },
    { name: `@parcel/watcher-${target.platform}-${target.arch}`, prefix: "native/watcher" },
  ]) {
    const dir = findNativePackageDir(dependency.name)
    if (!dir) {
      console.log(`native dependency not installed, packaging without it: ${dependency.name}`)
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
        files.push({ from: full, to: `${dependency.prefix}/${relative}`, role: "native" })
      }
    }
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

  const executableSource = resolveAcpExecutableSource(target)
  if (!existsSync(executableSource)) {
    throw new Error(
      `embedded runtime artifact: no compiled OpenFork ACP executable at ${executableSource}.\n` +
        `Build it first:  bun run --cwd packages/opencode build --single --skip-install\n` +
        `This fails closed rather than packaging a Serve sidecar bundle, because ACP is the canonical ` +
        `local transport and shipping the superseded shape would give a host something it must not launch.`,
    )
  }

  const opencodeVersion = (await Bun.file(path.join(repoRoot, "packages", "opencode", "package.json")).json()) as {
    version: string
  }

  const files: EmbeddedRuntimeArtifactSource[] = []

  // WASM modules, when present as loose files beside the server build. A Bun
  // compile normally embeds these in the virtual filesystem, so an absent
  // directory is expected rather than an error.
  const serverDist = path.join(repoRoot, "packages", "opencode", "dist", "node")
  for (const name of await listWasm(serverDist)) {
    files.push({ from: path.join(serverDist, name), to: `wasm/${name}`, role: "wasm", required: false })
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
    // Recorded from an executed `initialize` against a real `opencode acp`
    // child. No session-isolation token appears: MCP authority is currently
    // directory-scoped, so advertising isolation would be a false claim.
    capabilities: [
      "acp.mcp.http",
      "acp.mcp.sse",
      "acp.prompt.embedded-context",
      "acp.prompt.image",
      "acp.session.close",
      "acp.session.fork",
      "acp.session.list",
      "acp.session.load",
    ],
    executable: { from: executableSource, to: ACP_EXECUTABLE_ARTIFACT_PATH, role: "executable" },
    files,
  })

  const roles = manifest.files.reduce<Record<string, number>>((counts, file) => {
    counts[file.role] = (counts[file.role] ?? 0) + 1
    return counts
  }, {})
  console.log(
    `ACP runtime artifact built at ${path.relative(repoRoot, outDir)} ` +
      `target=${target.platform}/${target.arch} channel=${channel} ` +
      `command=${manifest.launch.command} args=${JSON.stringify(manifest.launch.args)} ` +
      `transport=${manifest.launch.transport}/${manifest.launch.framing} acp=${manifest.launch.protocolVersion} ` +
      `files=${manifest.files.length} roles=${JSON.stringify(roles)} ` +
      `contentSha256=${manifest.contentSha256}`,
  )
  return manifest
}

if (import.meta.main) {
  await buildDesktopEmbeddedRuntimeArtifact({ clean: process.argv.includes("--clean") })
}