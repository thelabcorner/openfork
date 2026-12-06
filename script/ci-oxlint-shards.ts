import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const code = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i
export const shardSize = 128

/** NUL-separated Git paths avoid accidentally dropping unusual filenames. */
export function codeInputs(paths: string) {
  return [...new Set(paths.split("\0").filter((file) => code.test(file)))].sort()
}

/** Preserve the nearest TypeScript project boundary, so a bounded subprocess
 * does not have to load multiple unrelated monorepo type graphs at once.
 */
export function lintProject(file: string) {
  let dir = dirname(resolve(root, file))
  while (dir.startsWith(root)) {
    if (existsSync(join(dir, "tsconfig.json"))) return relative(root, dir).replaceAll("\\", "/") || "."
    if (dir === root) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return "."
}

export function lintShards(files: readonly string[], size = shardSize, groupOf = lintProject) {
  if (!Number.isInteger(size) || size < 1) throw new Error("Lint shard size must be positive")
  const projects = new Map<string, string[]>()
  for (const file of files) {
    const project = groupOf(file)
    const group = projects.get(project)
    if (group) group.push(file)
    else projects.set(project, [file])
  }
  const result: string[][] = []
  for (const group of projects.values()) {
    for (let i = 0; i < group.length; i += size) result.push(group.slice(i, i + size))
  }
  return result
}

export function lintArguments(files: readonly string[]) {
  return ["oxlint", "--threads=1", ...files]
}

if (import.meta.main) {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    console.error("CI lint cannot enumerate Git-owned files", result.error ?? result.stderr)
    process.exit(1)
  }
  const files = codeInputs(result.stdout)
  if (files.length === 0) throw new Error("Refusing empty CI lint coverage")
  const shards = lintShards(files)
  if (process.argv.includes("--plan")) {
    console.log(JSON.stringify({ trackedCodeFiles: files.length, shards: shards.length, shardSize }))
    process.exit(0)
  }
  for (let index = 0; index < shards.length; index++) {
    const chunk = shards[index]!
    console.log("CI type-aware lint shard " + (index + 1) + "/" + shards.length +
      " (" + chunk.length + " files): " + chunk[0])
    const child = spawnSync("bun", lintArguments(chunk), {
      cwd: root,
      env: { ...process.env, GOMAXPROCS: "1", GOMEMLIMIT: process.env.GOMEMLIMIT ?? "1536MiB" },
      stdio: "inherit",
    })
    if (child.error || child.status !== 0) {
      console.error("CI lint shard failed: " + (index + 1), child.error ?? child.signal ?? child.status)
      process.exit(child.status || 1)
    }
  }
  console.log("CI type-aware lint completed all " + files.length + " source files")
}
