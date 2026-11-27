#!/usr/bin/env bun
/**
 * Dev Windows NSIS gate for the opt-in external Node backend. Validate every
 * staged byte used by Node's ESM imports and native PTY resolution, then (when
 * an explicitly trusted Node executable is supplied) boot the actual staged
 * backend in a disposable profile and assert its effective V8 heap and HTTP
 * health. Never access or migrate the installed application's database.
 */
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { sha256File } from "../../../script/build-cache"

const exec = promisify(execFile)
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const output = process.argv[2]
if (!output || !path.isAbsolute(output)) throw new Error("Absolute NSIS staging directory required")
const staged = path.join(output, "win-unpacked", "resources", "node-sidecar")
const original = path.join(desktop, "out", "main")

const compare = async (source: string, packed: string) => {
  const a = await stat(source).catch(() => undefined)
  const b = await stat(packed).catch(() => undefined)
  if (!a?.isFile() || !b?.isFile() || a.size !== b.size || (await sha256File(source)) !== (await sha256File(packed))) {
    throw new Error("External Node resource missing or failed byte-for-byte verification")
  }
}

async function walk(directory: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const found: string[] = []
  for (const entry of entries) {
    const relative = path.join(prefix, entry.name)
    if (entry.isDirectory()) found.push(...await walk(path.join(directory, entry.name), relative))
    else if (entry.isFile()) found.push(relative)
  }
  return found.sort()
}

const bundleFiles = ["sidecar.js", ...(await walk(path.join(original, "chunks"))).map((file) => path.join("chunks", file))]
for (const file of bundleFiles) await compare(path.join(original, file), path.join(staged, file))

const ptySource = await realpath(path.join(desktop, "node_modules", "@lydell", "node-pty-win32-x64"))
const ptyDestination = path.join(staged, "node_modules", "@lydell", "node-pty-win32-x64")
const nativeFiles = await walk(ptySource)
if (!nativeFiles.length) throw new Error("External Node native PTY resource tree is empty")
for (const file of nativeFiles) await compare(path.join(ptySource, file), path.join(ptyDestination, file))

const pkg = JSON.parse(await readFile(path.join(staged, "package.json"), "utf8"))
if (pkg.type !== "module") throw new Error("External Node sidecar requires a physical ESM package boundary")

console.log(JSON.stringify({
  gate: "node-sidecar-staging",
  verified: true,
  compiledFiles: bundleFiles.length,
  nativeFiles: nativeFiles.length,
}))

const nodeExecutable = process.env.OPENFORK_SIDECAR_NODE_EXE
if (nodeExecutable && existsSync(nodeExecutable)) {
  const { stdout } = await exec(nodeExecutable, [
    path.join(desktop, "scripts", "probe-external-node-sidecar.cjs"),
    path.join(staged, "sidecar.js"),
  ], {
    cwd: desktop,
    env: process.env,
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 32 * 1024,
  })
  const report = JSON.parse(stdout.trim()) as {
    isolated?: boolean
    externalNode?: boolean
    heapLimitMiB?: number
    healthStatus?: number
  }
  if (!report.isolated || !report.externalNode || (report.heapLimitMiB ?? 0) < 32_896 || report.healthStatus !== 200) {
    throw new Error("Packaged external Node 32 GiB runtime/health verification failed")
  }
  console.log(JSON.stringify({
    gate: "node-sidecar-runtime",
    verified: true,
    effectiveHeapLimitMiB: report.heapLimitMiB,
    healthStatus: report.healthStatus,
  }))
} else {
  console.log(JSON.stringify({ gate: "node-sidecar-runtime", verified: false, reason: "trusted Node executable not configured" }))
}