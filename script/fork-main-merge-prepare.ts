/**
 * Prepare an auditable, content-addressed, no-main-mutation fast-forward overlay.
 *
 * The integration branch already descends from the live main HEAD, but a dirty
 * main may contain changes on the same paths. This script snapshots every
 * integration-touched path, computes three-way reconciled candidates in
 * PRIVATE temp storage, and refuses ambiguous filesystem metadata. It does
 * NOT update either checkout, delete files, move refs, write the main index,
 * stash, reset or stage existing user work.
 *
 * Usage: bun script/fork-main-merge-prepare.ts <main-root> <integration-root>
 *        <expected-main-commit> <expected-integration-commit>
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const [, , mainInput, integrationInput, base, head] = process.argv
if (!mainInput || !integrationInput || !/^[0-9a-f]{40}$/i.test(base ?? "") || !/^[0-9a-f]{40}$/i.test(head ?? "")) {
  throw new Error("Supply absolute main/integration paths and both exact 40-character commit IDs")
}
const main = await fs.realpath(mainInput)
const integration = await fs.realpath(integrationInput)
if (main === integration) throw new Error("Integration and main roots must be distinct")
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const status = (p: ReturnType<typeof spawnSync>, label: string) => {
  if (p.error || p.status !== 0) throw new Error(`Read-only git operation failed: ${label} (exit ${p.status})`)
  return p.stdout as Buffer
}
function git(root: string, args: string[]): Buffer {
  const result = spawnSync("git", args, {
    cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024,
    windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  })
  return status(result, args.slice(0, 2).join(" "))
}
const gitString = (root: string, args: string[]) => git(root, args).toString("utf8").trim()
if (gitString(main, ["rev-parse", "HEAD"]) !== base || gitString(main, ["branch", "--show-current"]) !== "main") {
  throw new Error("Protected main checkout is not on the expected main branch and commit")
}
if (gitString(integration, ["rev-parse", "HEAD"]) !== head) {
  throw new Error("Integration checkout is no longer on the supplied source commit")
}
git(integration, ["merge-base", "--is-ancestor", base, head])
const staged = git(main, ["diff", "--cached", "--name-only", "-z"])
if (staged.length) throw new Error("Refusing to replace a main Git index containing staged work")
const tokens = (raw: Buffer) => raw.toString("utf8").split("\0").filter(Boolean)
const diffTokens = tokens(git(integration, ["diff", "--no-renames", "--name-status", "-z", base, head, "--"]))
const changed: { status: "A" | "D" | "M"; relative: string }[] = []
for (let i = 0; i < diffTokens.length; i += 2) {
  const op = diffTokens[i]
  const relative = diffTokens[i + 1]
  if (!relative || !["A", "D", "M"].includes(op!)) throw new Error("Unsupported integration change type")
  changed.push({ status: op as "A" | "D" | "M", relative })
}
const getDirty = () => {
  const raw = tokens(git(main, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
  const result = new Set<string>()
  for (let i = 0; i < raw.length; i++) {
    const field = raw[i]!
    if (field.length < 4) throw new Error("Unexpected Git porcelain status field")
    result.add(field.slice(3).replaceAll("\\", "/"))
    if (/[RC]/.test(field.slice(0, 2))) result.add(raw[++i]!)
  }
  return result
}
const dirtyAtStart = getDirty()
function validateRelative(relative: string) {
  const segments = relative.split("/")
  if (
    path.isAbsolute(relative) || segments.some((s) => !s || s === "." || s === ".." || s === ".git" || s.includes("\\")) ||
    relative.includes("\0")
  ) throw new Error("Unsafe Git path: " + relative)
}
async function inspectFile(root: string, relative: string): Promise<Buffer | null> {
  validateRelative(relative)
  let directory = root
  for (const component of relative.split("/").slice(0, -1)) {
    directory = path.join(directory, component)
    const info = await fs.lstat(directory).catch((e) => {
      if (e?.code === "ENOENT") return undefined
      throw e
    })
    if (!info) return null
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe parent in " + relative)
  }
  const file = path.join(root, ...relative.split("/"))
  const info = await fs.lstat(file).catch((e) => {
    if (e?.code === "ENOENT") return undefined
    throw e
  })
  if (!info) return null
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
    throw new Error("Unsafe non-regular, linked or multiply-linked file: " + relative)
  }
  const bytes = await fs.readFile(file)
  if (bytes.length !== info.size) throw new Error("Changed file size during read: " + relative)
  return bytes
}
function blob(commit: string, relative: string, exists: boolean) {
  return exists ? git(integration, ["show", `${commit}:${relative}`]) : null
}
async function save(dir: string, name: string, data: Buffer | null) {
  if (!data) return
  await fs.writeFile(path.join(dir, name), data, { flag: "wx" })
}
const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-guarded-main-merge-"))
const records: Array<Record<string, unknown>> = []
const eol = (bytes: Buffer) => {
  const text = bytes.toString("utf8")
  return (text.match(/\r\n/g) ?? []).length > (text.match(/(?<!\r)\n/g) ?? []).length ? "\r\n" : "\n"
}
const normalize = (bytes: Buffer) => Buffer.from(bytes.toString("utf8").replace(/\r\n/g, "\n"), "utf8")
for (const [idx, { relative, status: operation }] of changed.entries()) {
  validateRelative(relative)
  const fileDir = path.join(snapshot, "files", idx.toString().padStart(4, "0"))
  await fs.mkdir(fileDir, { recursive: true })
  const current = await inspectFile(main, relative)
  const ancestor = blob(base!, relative, operation !== "A")
  const integrated = blob(head!, relative, operation !== "D")
  if (operation === "D" && dirtyAtStart.has(relative)) {
    throw new Error("Deletion overlaps uncommitted work: " + relative)
  }
  if (operation !== "A" && !ancestor) throw new Error("Expected ancestor blob: " + relative)
  if (operation !== "D" && !integrated) throw new Error("Expected integration blob: " + relative)
  if (current === null && operation !== "A" && !dirtyAtStart.has(relative)) {
    throw new Error("Tracked file vanished unexpectedly: " + relative)
  }
  const overlapping = dirtyAtStart.has(relative)
  let candidate = integrated
  let conflicts = 0
  let preferredMain = false
  if (overlapping && operation !== "D") {
    if (!current || !integrated) throw new Error("Expected regular overlapped file: " + relative)
    if ([current, integrated, ancestor ?? Buffer.alloc(0)].some((v) => v.includes(0))) {
      throw new Error("Refusing to text-merge a binary file: " + relative)
    }
    const baseFile = path.join(fileDir, "base.merge")
    const theirsFile = path.join(fileDir, "main.merge")
    const oursFile = path.join(fileDir, "integration.merge")
    await fs.writeFile(baseFile, normalize(ancestor ?? Buffer.alloc(0)), { flag: "wx" })
    await fs.writeFile(theirsFile, normalize(current), { flag: "wx" })
    await fs.writeFile(oursFile, normalize(integrated), { flag: "wx" })
    const command = (fallback: boolean) => spawnSync("git", [
      "merge-file", "-p", "--diff3", ...(fallback ? ["--theirs"] : []),
      "-L", "INTEGRATION", "-L", "BASE", "-L", "MAIN_UNCOMMITTED",
      "--", oursFile, baseFile, theirsFile,
    ], { cwd: integration, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true })
    const diagnostic = command(false)
    if (diagnostic.error || diagnostic.status === null || diagnostic.status! < 0 || diagnostic.status! > 127) {
      throw new Error("Could not inspect three-way overlap: " + relative)
    }
    conflicts = ((diagnostic.stdout as Buffer).toString("utf8").match(/^<<<<<<< INTEGRATION$/gm) ?? []).length
    const resolved = conflicts ? command(true) : diagnostic
    if (resolved.error || resolved.status !== 0) throw new Error("Could not produce guarded proposal: " + relative)
    preferredMain = conflicts > 0
    let result = (resolved.stdout as Buffer).toString("utf8")
    if (/^(<<<<<<<|=======|>>>>>>>) (INTEGRATION|BASE|MAIN_UNCOMMITTED)/m.test(result)) {
      throw new Error("Unresolved Git marker in proposal: " + relative)
    }
    if (eol(current) === "\r\n") result = result.replace(/\n/g, "\r\n")
    candidate = Buffer.from(result, "utf8")
    await save(fileDir, "diagnostic.merge", diagnostic.stdout as Buffer)
  }
  await save(fileDir, "before.bin", current)
  await save(fileDir, "candidate.bin", candidate)
  const record = {
    id: idx, path: relative, operation, overlapping, conflicts, preferredMain,
    existedBefore: current !== null, existsAfter: candidate !== null,
    beforeSha256: current === null ? null : sha256(current),
    baseSha256: ancestor === null ? null : sha256(ancestor),
    integrationSha256: integrated === null ? null : sha256(integrated),
    candidateSha256: candidate === null ? null : sha256(candidate),
    beforeSize: current?.length ?? 0, candidateSize: candidate?.length ?? 0,
    candidateDiffersFromIntegration: candidate !== null && integrated !== null && !candidate.equals(integrated),
  }
  records.push(record)
}
// Recheck every integration-touched source after snapshots. Fail on any
// concurrent source write rather than accepting a stale or torn preimage.
for (const entry of records) {
  const current = await inspectFile(main, entry.path as string)
  const value = current === null ? null : sha256(current)
  if (value !== entry.beforeSha256) throw new Error("Live main changed during snapshot: " + entry.path)
}
if (gitString(main, ["rev-parse", "HEAD"]) !== base) throw new Error("Main HEAD changed during snapshot")
const dirtyAtEnd = getDirty()
const stableListing = [...dirtyAtStart].sort().join("\0") === [...dirtyAtEnd].sort().join("\0")
const manifest = {
  kind: "OpenFork guarded pre-promotion snapshot (NOT approved for promotion)",
  main, integration, base, head, snapshot,
  createdAt: new Date().toISOString(),
  dirtyPathCountAtStart: dirtyAtStart.size,
  stableListing,
  changes: records,
}
await fs.writeFile(path.join(snapshot, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({
  snapshot, stableListing,
  changedPaths: records.length,
  overlapping: records.filter((r) => r.overlapping).length,
  conflictPaths: records.filter((r) => (r.conflicts as number) > 0).length,
  candidateDiffersFromIntegration: records.filter((r) => r.candidateDiffersFromIntegration).length,
  deletionPaths: records.filter((r) => r.operation === "D").map((r) => r.path),
  conflictDecisions: records.filter((r) => (r.conflicts as number) > 0).map((r) => ({ path: r.path, conflicts: r.conflicts })),
  note: "PRIVATE verified snapshots and candidates only. No mutation of main Git refs, index, or working files.",
}))
