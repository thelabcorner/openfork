import { execFile as execFileCallback, fork, type ChildProcess } from "node:child_process"
import { realpath, stat } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { totalmem } from "node:os"
import { promisify } from "node:util"

const execFile = promisify(execFileCallback)
export const SIDECAR_HOST_ENV = "OPENFORK_SIDECAR_HOST"
export const SIDECAR_NODE_EXE_ENV = "OPENFORK_SIDECAR_NODE_EXE"
export const EXTERNAL_NODE_OLD_SPACE_ENV = "OPENFORK_SIDECAR_OLD_SPACE_MIB"
const DEFAULT_HEAP_MIB = 32_768
const MIN_NODE_HEAP_MIB = 1_024
const MAX_NODE_HEAP_MIB = 32_768

export type ExternalNodePlan = { executable: string; heapMiB: number; heapLimitMiB: number }

export function externalNodeRequested(env: NodeJS.ProcessEnv = process.env) {
  return env[SIDECAR_HOST_ENV] === "node"
}

/**
 * Windows user-environment updates do not rewrite the environment block of an
 * already-running launcher (Explorer, terminal, or parent Electron process).
 * A full app restart can therefore inherit a stale block even though HKCU
 * already contains the explicit Node opt-in. Read ONLY the three known keys,
 * without a shell, and never enumerate/log the rest of the user's registry.
 */
export function parseWindowsUserSidecarValue(output: string, name: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s+REG_SZ\s+(.+?)\s*$/.exec(line)
    if (match?.[1] !== name) continue
    const value = match[2]!.trim()
    return value.length > 0 && value.length <= 2048 ? value : undefined
  }
  return undefined
}

async function readWindowsUserSidecarValue(name: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile("reg.exe", ["query", "HKCU\\Environment", "/v", name], {
      timeout: 2_000,
      windowsHide: true,
      maxBuffer: 4_096,
    })
    return parseWindowsUserSidecarValue(stdout, name)
  } catch {
    // Absent registry key, denied registry access or unavailable reg.exe must
    // not prevent the existing Electron utility host from starting.
    return undefined
  }
}

export async function resolveExternalNodeSelectionEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  readUserValue: (name: string) => Promise<string | undefined> = readWindowsUserSidecarValue,
): Promise<NodeJS.ProcessEnv> {
  if (platform !== "win32") return env
  // Explicit process opt-out always wins over an older HKCU opt-in.
  if (env[SIDECAR_HOST_ENV] !== undefined && env[SIDECAR_HOST_ENV] !== "node") return env
  const host = env[SIDECAR_HOST_ENV] ?? await readUserValue(SIDECAR_HOST_ENV).catch(() => undefined)
  if (host !== "node") return env
  // Only fill absent fields; never override explicit process-level choices.
  const [executable, heap] = await Promise.all([
    env[SIDECAR_NODE_EXE_ENV] ?? readUserValue(SIDECAR_NODE_EXE_ENV).catch(() => undefined),
    env[EXTERNAL_NODE_OLD_SPACE_ENV] ?? readUserValue(EXTERNAL_NODE_OLD_SPACE_ENV).catch(() => undefined),
  ])
  return {
    ...env,
    [SIDECAR_HOST_ENV]: host,
    ...(executable === undefined ? {} : { [SIDECAR_NODE_EXE_ENV]: executable }),
    ...(heap === undefined ? {} : { [EXTERNAL_NODE_OLD_SPACE_ENV]: heap }),
  }
}

export async function resolveExternalNodePlan(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  memory: { physicalBytes: number; constrainedBytes: number } = {
    physicalBytes: totalmem(),
    constrainedBytes: process.constrainedMemory?.() ?? 0,
  },
): Promise<ExternalNodePlan> {
  if (platform !== "win32" || arch !== "x64") {
    throw new Error("External Node sidecar currently requires Windows x64")
  }
  const configured = env[SIDECAR_NODE_EXE_ENV]
  if (!configured || !isAbsolute(configured)) {
    throw new Error("External Node sidecar requires an absolute configured executable")
  }
  const canonical = await realpath(configured)
  // Explicit junctions are resolved once. Launch only the canonical absolute
  // target; never search PATH or pass the alias to the child process.
  if (!isAbsolute(canonical) || resolve(canonical) !== canonical) {
    throw new Error("Configured Node executable did not resolve to a canonical absolute path")
  }
  const metadata = await stat(canonical)
  if (!metadata.isFile()) throw new Error("Configured Node executable is not a file")

  const rawHeap = env[EXTERNAL_NODE_OLD_SPACE_ENV]
  const heapMiB = rawHeap === undefined || rawHeap === "" ? DEFAULT_HEAP_MIB : Number(rawHeap)
  if (!/^[0-9]{4,5}$/.test(String(heapMiB)) || !Number.isSafeInteger(heapMiB) ||
      heapMiB < MIN_NODE_HEAP_MIB || heapMiB > MAX_NODE_HEAP_MIB) {
    throw new Error("External Node heap must be a decimal MiB value from 1024 through 32768")
  }
  const memoryCeiling = memory.constrainedBytes > 0
    ? Math.min(memory.physicalBytes, memory.constrainedBytes)
    : memory.physicalBytes
  if (!Number.isFinite(memoryCeiling) || memoryCeiling <= 0 ||
      heapMiB > Math.floor(memoryCeiling / 1024 / 1024 / 2)) {
    throw new Error("External Node heap exceeds half of the available process memory ceiling")
  }

  const probe = await execFile(canonical, [
    `--max-old-space-size=${heapMiB}`,
    "-e",
    "process.stdout.write(JSON.stringify({version:process.versions.node,arch:process.arch,platform:process.platform,heapLimit:require('node:v8').getHeapStatistics().heap_size_limit}))",
  ], {
    timeout: 10_000,
    windowsHide: true,
    env: cleanNodeProbeEnv(env),
    maxBuffer: 4096,
  })
  let report: { version?: unknown; arch?: unknown; platform?: unknown; heapLimit?: unknown }
  try {
    report = JSON.parse(probe.stdout)
  } catch {
    throw new Error("Configured executable did not return a valid Node runtime report")
  }
  const version = typeof report.version === "string" ? report.version.split(".").map(Number) : []
  if (report.platform !== "win32" || report.arch !== "x64" || version[0] !== 24 ||
      !Number.isSafeInteger(report.heapLimit) || Number(report.heapLimit) < (heapMiB + 128) * 1024 * 1024) {
    throw new Error("Configured executable failed Node 24 x64 effective-heap verification")
  }
  return { executable: canonical, heapMiB, heapLimitMiB: Math.floor(Number(report.heapLimit) / 1024 / 1024) }
}

export function forkExternalNodeSidecar(
  executable: string,
  script: string,
  env: Record<string, string>,
  heapMiB: number,
): ChildProcess {
  return fork(script, [], {
    execPath: executable,
    execArgv: [`--max-old-space-size=${heapMiB}`],
    cwd: process.cwd(),
    env: cleanNodeProbeEnv(env),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    serialization: "advanced",
  })
}

function cleanNodeProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env }
  delete clean.NODE_OPTIONS
  delete clean.ELECTRON_RUN_AS_NODE
  return clean
}
