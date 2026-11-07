/**
 * Read-only three-way conflict probe for a dirty fork main checkout.
 *
 * Compares B->I (committed integration), B->D (uncommitted active main)
 * without writing to either source checkout. Only exact probe-owned
 * temporary files are deleted; never reset, stash, checkout, clean or stage
 * source worktrees. Do not promote the generated merges automatically.
 *
 * Usage:
 *   bun script/fork-main-reconciliation-probe.ts <main> <integration> <base> <report.json>
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const [, , mainInput, integrationInput, base, reportInput] = process.argv
if (!mainInput || !integrationInput || !base || !reportInput || !/^[0-9a-f]{7,40}$/i.test(base)) {
  throw new Error("Expected explicit main, integration, base SHA, output path")
}
const main = path.resolve(mainInput)
const integration = path.resolve(integrationInput)
const reportPath = path.resolve(reportInput)
if (main === integration || reportPath.startsWith(main + path.sep)) {
  throw new Error("Refusing to write into active main or compare a checkout with itself")
}
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")
function git(root: string, args: string[]) {
  const p = spawnSync("git", args, { cwd: root, encoding: "buffer", maxBuffer: 32 * 1024 * 1024 })
  if (p.error || p.status !== 0) throw new Error("git read-only operation failed: " + args[0])
  return p.stdout as Buffer
}
function pathsNullDelimited(raw: Buffer): string[] {
  return raw.toString("utf8").split("\0").filter(Boolean)
}
const mainHeadAtStart = git(main, ["rev-parse", "HEAD"]).toString("utf8").trim()
if (!mainHeadAtStart.startsWith(base)) {
  throw new Error("Refusing to reconcile an active main whose HEAD differs from the given base")
}
const integrationPaths = pathsNullDelimited(git(integration, ["diff", "--name-only", "-z", base, "HEAD", "--"]))
const porcelain = pathsNullDelimited(git(main, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
const dirtyPaths = new Set<string>()
for (let index = 0; index < porcelain.length; index++) {
  const entry = porcelain[index]!
  if (entry.length < 4) throw new Error("Unexpected porcelain entry")
  dirtyPaths.add(entry.slice(3).replaceAll("\\", "/"))
  // Porcelain -z encodes rename/copy destination in the next NUL element.
  if (/[RC]/.test(entry.slice(0, 2))) dirtyPaths.add(porcelain[++index]!)
}
const overlap = integrationPaths.filter((p) => dirtyPaths.has(p))
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-main-reconcile-probe-"))
const filesCreated: string[] = []
const rows: Array<Record<string, unknown>> = []
try {
  for (const [i, relative] of overlap.entries()) {
    if (relative.includes("..") && relative.split("/").includes("..")) throw new Error("Unsafe path component")
    const mainFile = path.resolve(main, relative)
    const integrationFile = path.resolve(integration, relative)
    if (!mainFile.startsWith(main + path.sep) || !integrationFile.startsWith(integration + path.sep)) {
      throw new Error("Unexpected path outside source roots")
    }
    const mainInfo = await fs.lstat(mainFile)
    const integrationInfo = await fs.lstat(integrationFile)
    if (!mainInfo.isFile() || !integrationInfo.isFile()) throw new Error("Refusing non-regular source")
    const mainBytes = await fs.readFile(mainFile)
    const integrationBytes = await fs.readFile(integrationFile)
    const before = hash(mainBytes)
    const currentMain = hash(await fs.readFile(mainFile))
    if (currentMain !== before) throw new Error("Active main changed during source read: " + relative)
    // Integration may now intentionally contain a previously main-only
    // untracked file. There is no base blob for an add/add comparison; use
    // an empty base, but report the missing ancestor explicitly.
    const baseMissing = git(main, ["ls-tree", "-z", base, "--", relative]).byteLength === 0
    const commonBytes = baseMissing ? Buffer.alloc(0) : git(main, ["show", base + ":" + relative])
    const basePath = path.join(tmp, i + "-base")
    const mainPath = path.join(tmp, i + "-main")
    const integrationPath = path.join(tmp, i + "-integration")
    // Normalize CRLF for conflict analysis only; never write normalized bytes to source.
    const lf = (v: Buffer) => Buffer.from(v.toString("utf8").replace(/\r\n/g, "\n"), "utf8")
    for (const [dest, content] of [
      [basePath, commonBytes],
      [mainPath, mainBytes],
      [integrationPath, integrationBytes],
    ] as const) {
      await fs.writeFile(dest, lf(content))
      filesCreated.push(dest)
    }
    const merged = spawnSync("git", [
      "merge-file", "-p", "--diff3",
      "-L", "main-dirty", "-L", "common-base", "-L", "integration",
      "--", mainPath, basePath, integrationPath,
    ], { cwd: integration, encoding: "buffer", maxBuffer: 32 * 1024 * 1024 })
    if (merged.error || merged.status === null || merged.status < 0 || merged.status > 127) {
      throw new Error("Could not compare three-way merge of " + relative)
    }
    const after = hash(await fs.readFile(mainFile))
    if (after !== before) throw new Error("Active main changed during merge comparison: " + relative)
    const output = merged.stdout as Buffer
    const markers = (output.toString("utf8").match(/^<<<<<<< main-dirty$/gm) ?? []).length
    // Textual intersection is not a closed dependency set. A changed import can
    // reference a new file that exists only in the uncommitted main checkout.
    // Probe relative imports only; package aliases remain subject to manual review.
    const mainOnlyRelativeImports: string[] = []
    const expressions = mainBytes.toString("utf8").matchAll(
      /\b(?:from\s*|import\s*\(\s*|import\s*)["'](\.[^"']+)["']/g,
    )
    for (const expression of expressions) {
      const spec = expression[1]
      if (!spec) continue
      const target = path.resolve(path.dirname(mainFile), spec)
      if (!target.startsWith(main + path.sep)) continue
      const candidates = [
        target,
        target + ".ts", target + ".tsx", target + ".js", target + ".jsx", target + ".json",
        path.join(target, "index.ts"), path.join(target, "index.tsx"),
        ...(target.endsWith(".js") ? [target.slice(0, -3) + ".ts", target.slice(0, -3) + ".tsx"] : []),
      ]
      for (const candidate of candidates) {
        const mainSource = await fs.stat(candidate).catch(() => undefined)
        if (!mainSource?.isFile()) continue
        const dependency = path.relative(main, candidate).replaceAll("\\", "/")
        const integratedSource = await fs.stat(path.resolve(integration, dependency)).catch(() => undefined)
        if (!integratedSource?.isFile()) mainOnlyRelativeImports.push(dependency)
        break
      }
    }
    rows.push({
      path: relative,
      identical: hash(integrationBytes) === before,
      baseMissing,
      mainSha256: before,
      integrationSha256: hash(integrationBytes),
      baseSha256: hash(commonBytes),
      autoMergeable: hash(integrationBytes) === before || (merged.status === 0 && markers === 0),
      conflictRegions: markers,
      mainOnlyRelativeImports: [...new Set(mainOnlyRelativeImports)],
      resultSizeBytes: output.length,
    })
  }
  // Re-read the listing: an active writer may have changed the set of dirty files.
  const end = pathsNullDelimited(git(main, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
  const mainHeadAtEnd = git(main, ["rev-parse", "HEAD"]).toString("utf8").trim()
  const sameStatus = mainHeadAtEnd === mainHeadAtStart &&
    Buffer.from(porcelain.join("\0")).equals(Buffer.from(end.join("\0")))
  const report = {
    base,
    mainHEAD: mainHeadAtStart,
    integrationHEAD: git(integration, ["rev-parse", "HEAD"]).toString("utf8").trim(),
    mainRoot: main,
    integrationRoot: integration,
    dirtyEntriesAtStart: dirtyPaths.size,
    dirtyStatusStable: sameStatus,
    integrationChangedPaths: integrationPaths.length,
    directOverlapPaths: overlap.length,
    autoMergeable: rows.filter((r) => r.autoMergeable).length,
    manualConflictPaths: rows.filter((r) => !r.autoMergeable).length,
    mainOnlyDependencyPaths: [...new Set(rows.flatMap((r) => r.mainOnlyRelativeImports as string[]))],
    files: rows,
    warning: "Analysis only; no main mutations. Textual auto-merge is not semantic proof. Review all conflicts, generated contracts, and runtime tests before promotion.",
  }
  await fs.mkdir(path.dirname(reportPath), { recursive: true })
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify({
    reportPath,
    dirtyStatusStable: sameStatus,
    integrationChangedPaths: integrationPaths.length,
    directOverlapPaths: overlap.length,
    autoMergeable: report.autoMergeable,
    manualConflictPaths: report.manualConflictPaths,
    mainOnlyDependencyPaths: report.mainOnlyDependencyPaths,
    conflicts: rows.filter((r) => !r.autoMergeable).map((r) => ({ path: r.path, regions: r.conflictRegions })),
  }))
} finally {
  for (const owned of filesCreated) await fs.unlink(owned).catch(() => undefined)
  await fs.rmdir(tmp).catch(() => undefined)
}
