import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import {
  fingerprintFileNames, fingerprintInputs, outputFilesExist, readStamp, saveStamp,
} from "../../../script/build-cache"

export const electronTargets = ["main", "preload", "renderer"] as const
export type ElectronTarget = (typeof electronTargets)[number]

const desktop = path.resolve(import.meta.dirname, "..")
const root = path.resolve(desktop, "../..")
const packages = path.join(root, "packages")
const cache = path.join(root, ".artifacts", "build-cache")
const out = path.join(desktop, "out")

type WatchManifest = { revision: 1; target: ElectronTarget; files: string[] }

const common = [
  path.join(root, "bun.lock"),
  path.join(root, "package.json"),
  path.join(desktop, "package.json"),
  path.join(desktop, "tsconfig.json"),
  path.join(desktop, "electron.vite.config.ts"),
  path.join(desktop, "electron.vite.incremental.config.ts"),
  path.join(root, "script", "build-cache.ts"),
  path.join(desktop, "scripts", "electron-incremental.ts"),
  path.join(packages, "app", "vite.ts"),
  path.join(packages, "app", "vite.config.ts"),
]

const topologyRoots: Record<ElectronTarget, string[]> = {
  main: [
    path.join(desktop, "src", "main"), path.join(packages, "app", "src"),
    path.join(packages, "ui", "src"),
  ],
  preload: [
    path.join(desktop, "src", "preload"), path.join(desktop, "src", "guest"),
    path.join(packages, "app", "src"), path.join(packages, "browser-visual", "src"),
  ],
  renderer: [
    path.join(desktop, "src", "renderer"),
    path.join(packages, "app", "public"), path.join(packages, "app", "src"),
    path.join(packages, "ui", "src"), path.join(packages, "sdk", "js", "src"),
    path.join(packages, "session-ui", "src"), path.join(packages, "schema", "src"),
  ],
}
const required: Record<ElectronTarget, string[]> = {
  main: [path.join(out, "main", "index.js"), path.join(out, "main", "sidecar.js")],
  preload: [path.join(out, "preload", "index.js"), path.join(out, "preload", "visual-runtime.js")],
  renderer: [path.join(out, "renderer", "index.html")],
}

const buildEnvDigest = () => Object.entries(process.env)
  .filter(([key]) => /^(?:VITE_|MAIN_VITE_|PRELOAD_VITE_|RENDERER_VITE_|SENTRY_|OPENCODE_CHANNEL$)/.test(key))
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([name, value]) => `${name}=${value ?? ""}`)
  .join("\n")

const watchPath = (target: ElectronTarget) => path.join(cache, target + "-watch.json")
export const stampPath = (target: ElectronTarget) => path.join(cache, "electron-" + target + "-dev-win-x64.json")
export const outputPath = (target: ElectronTarget) => path.join(out, target)

export async function watchFiles(target: ElectronTarget): Promise<string[] | undefined> {
  try {
    const data = JSON.parse(await readFile(watchPath(target), "utf8")) as Partial<WatchManifest>
    if (data.revision !== 1 || data.target !== target || !Array.isArray(data.files) ||
      !data.files.every((file) => typeof file === "string" && path.isAbsolute(file))) return
    return data.files
  } catch {
    return
  }
}

/**
 * Actual Rollup dependency files + conservative topological addition detection.
 * Modifying an unrelated existing file won't invalidate this target, but
 * importing a changed file, adding a glob match, or editing build config will.
 */
export async function sourceFingerprint(target: ElectronTarget): Promise<string | undefined> {
  const files = await watchFiles(target)
  if (!files?.length) return
  const topology = await fingerprintFileNames(topologyRoots[target])
  const extras = [
    "electron-target:" + target,
    "bun=" + Bun.version,
    "env=" + buildEnvDigest(),
    "topology=" + topology,
    "win32-x64-dev",
  ].join("|")
  const dependent = target === "main"
    ? [path.join(packages, "opencode", "dist", "node")]
    : target === "renderer" ? [path.join(packages, "app", "public")] : []
  return fingerprintInputs([...common, ...files, ...dependent], extras)
}

export async function outputFingerprint(target: ElectronTarget): Promise<string | undefined> {
  if (!await outputFilesExist(...required[target])) return
  return fingerprintInputs([outputPath(target)])
}

export async function canReuseTarget(target: ElectronTarget): Promise<boolean> {
  const expected = await sourceFingerprint(target)
  if (!expected) return false
  const stamp = await readStamp(stampPath(target))
  if (stamp?.fingerprint !== expected || !stamp.artifactHash) return false
  return stamp.artifactHash === await outputFingerprint(target)
}

export async function markBuiltTarget(target: ElectronTarget): Promise<void> {
  if (!existsSync(watchPath(target))) throw new Error(`Missing Vite watch manifest for ${target}`)
  const after = await sourceFingerprint(target)
  if (!after) throw new Error(`Incomplete build dependency graph for ${target}`)
  const output = await outputFingerprint(target)
  if (!output) throw new Error(`Electron ${target} build missing or incomplete`)
  await saveStamp(stampPath(target), { revision: 1, fingerprint: after, artifactHash: output })
}

export async function conservativeBuildGuard(targets: readonly ElectronTarget[]): Promise<string> {
  const roots = [...common]
  for (const target of targets) {
    roots.push(...topologyRoots[target])
    if (target === "main") roots.push(path.join(packages, "opencode", "dist", "node"))
  }
  return fingerprintInputs([...new Set(roots)], "electron-build-guard:" + targets.join(","))
}
