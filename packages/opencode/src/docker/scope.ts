import fs from "node:fs/promises"
import path from "node:path"

/**
 * Docker is a daemon-wide API; a Compose project name alone is not authority.
 * Scope checks are host-local and resolve symlinks/junctions before comparing.
 * Return no out-of-scope path, and fail closed on stale/malformed evidence.
 */
export interface DockerScope {
  readonly root: string
  readonly directory: string
}

export interface ComposeOwnership {
  readonly directory: string
  readonly files: readonly string[]
}

export type LocalDockerEndpoint = "unix" | "npipe"

/**
 * Accept local socket transports only. Context metadata must be obtained from
 * the trusted host CLI, then pinned on each invocation; this classifier is
 * not a substitute for checking/pinning context identity or process authority.
 * Never silently turn an SSH/TCP endpoint into the default local daemon.
 */
export function localDockerEndpoint(endpoint: unknown): LocalDockerEndpoint | undefined {
  if (typeof endpoint !== "string" || endpoint.length > 4096 || /[\u0000-\u001f\u007f?#%]/.test(endpoint)) return
  if (/^npipe:\/\/\/\/\.\/pipe\/(?:docker_engine|dockerDesktopLinuxEngine|dockerDesktopWindowsEngine|docker_engine_linux|docker_engine_windows)$/i.test(endpoint))
    return "npipe"
  if (!endpoint.startsWith("unix:///")) return
  const socket = endpoint.slice("unix://".length)
  if (!path.posix.isAbsolute(socket) || socket.startsWith("//") || socket.includes("\\") ||
      socket.split("/").some((part) => part === ".." || part === ".") || socket.endsWith("/")) return
  return "unix"
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep))
}

async function resolveExisting(candidate: string, kind: "directory" | "file"): Promise<string | undefined> {
  if (!path.isAbsolute(candidate) || candidate.includes("\0") || candidate.length > 32768) return
  try {
    const real = await fs.realpath(candidate)
    const stat = await fs.stat(real)
    return (kind === "directory" ? stat.isDirectory() : stat.isFile()) ? real : undefined
  } catch {
    return
  }
}

/**
 * root is the already-authorized native workspace or external approved root.
 * Relative workdir is interpreted against that root, never the process cwd.
 */
export async function resolveDockerScope(root: string, workdir?: string): Promise<DockerScope | undefined> {
  const realRoot = await resolveExisting(root, "directory")
  if (!realRoot) return
  // The shared contract is root-relative, including on Windows. Do not let
  // drive-relative/UNC spellings or lexically hidden parent traversal acquire
  // a different interpretation in the subprocess or an external adapter.
  if (workdir !== undefined && (
    !workdir || workdir.includes("\0") || workdir.length > 32768 ||
    path.posix.isAbsolute(workdir) || path.win32.isAbsolute(workdir) ||
    /^[a-z]:/i.test(workdir) || workdir.split(/[\\/]/).includes("..")
  )) return
  const directory = await resolveExisting(path.resolve(realRoot, workdir ?? "."), "directory")
  if (!directory || !inside(realRoot, directory)) return
  return Object.freeze({ root: realRoot, directory })
}

/**
 * Verify an actual container's Compose provenance (working_dir/config_files)
 * or an inventory record with equivalent evidence. Never use project name,
 * container name, user-supplied paths, or labels' claimed root alone as proof.
 * The caller must still verify project/service identity and use an immutable
 * container ID for subsequent commands.
 */
export async function verifyComposeOwnership(
  scope: DockerScope,
  evidence: { readonly workingDir?: unknown; readonly configFiles?: unknown },
): Promise<ComposeOwnership | undefined> {
  if (!inside(scope.root, scope.directory) || typeof evidence.workingDir !== "string") return
  const directory = await resolveExisting(evidence.workingDir, "directory")
  if (!directory || !inside(scope.directory, directory)) return
  const raw = evidence.configFiles
  const files: unknown[] | undefined = typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw : undefined
  if (!files || !files.length || files.length > 16) return
  const owned: string[] = []
  for (const file of files) {
    if (typeof file !== "string" || !file) return
    // Docker Compose labels contain absolute host paths. Reject cross-host
    // spellings and ambiguous relative paths rather than guessing conversion.
    const canonical = await resolveExisting(file, "file")
    if (!canonical || !inside(scope.directory, canonical)) return
    if (!owned.includes(canonical)) owned.push(canonical)
  }
  return Object.freeze({ directory, files: Object.freeze(owned) })
}
