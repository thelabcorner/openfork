import { win32 } from "node:path"
import type { SpawnOptions } from "node:child_process"
import which from "which"

/**
 * Resolve ONLY a native Windows git.exe using asynchronous filesystem calls.
 *
 * cross-spawn's `which.sync` walks the entire Windows PATH using blocking
 * statSync calls every time a git command is launched. That exact call chain
 * appeared in the installed Node 24 stall profiles. We cannot replace
 * cross-spawn for arbitrary programs: .cmd, .bat, shebang and shell quoting
 * rules are semantically different. This is intentionally NOT a generic
 * process launcher.
 *
 * Returning undefined means "use the original cross-spawn code." No process
 * is launched, modified or retried by this resolver.
 */
const CACHE_MS = 3_000
const MAX_CACHE_KEYS = 16
const cache = new Map<string, { at: number; resolved: Promise<string | undefined> }>()

function windowsPathFor(env: NodeJS.ProcessEnv): string | undefined {
  const matches = Object.keys(env).filter((key) => key.toLowerCase() === "path")
  if (matches.length !== 1) return
  return env[matches[0]!]
}

export function windowsGitNativeCandidate(
  command: string,
  options: SpawnOptions,
  platform = process.platform,
): Promise<string | undefined> | undefined {
  if (platform !== "win32" || command !== "git" || options.shell) return
  // A custom relative cwd or URL must never be resolved against this module's
  // process.cwd. The Effect spawner normally supplies an absolute cwd.
  if (options.cwd !== undefined &&
    (typeof options.cwd !== "string" || !win32.isAbsolute(options.cwd))) return

  const env = options.env ?? process.env
  const path = windowsPathFor(env)
  if (!path) return

  // Relative/empty entries are resolved against the child cwd by cross-spawn
  // (which temporarily calls process.chdir). Never replace that behavior with
  // a different lookup. This conservative gate holds for the common absolute
  // PATH entries in the installed OpenFork runtime.
  const entries = path.split(win32.delimiter)
  if (entries.some((entry) => !entry || !win32.isAbsolute(entry))) return

  // cross-spawn uses the process PATHEXT, not a per-command override.
  // If callers customize it, keep the original shell/extension precedence.
  const extKeys = Object.keys(env).filter((key) => key.toLowerCase() === "pathext")
  if (extKeys.length > 1) return
  if (extKeys.length === 1 &&
      env[extKeys[0]!] !== undefined &&
      env[extKeys[0]!] !== process.env.PATHEXT) return

  const key = path + "\0" + (process.env.PATHEXT ?? "")
  const now = performance.now()
  const cached = cache.get(key)
  if (cached && now - cached.at < CACHE_MS) return cached.resolved
  cache.delete(key)
  // Bounded by number of distinct command environments, not by number of
  // concurrent Git calls or lifetime of process. Store only a path/promise.
  if (cache.size >= MAX_CACHE_KEYS) cache.delete(cache.keys().next().value!)
  const resolved = which("git", { path, nothrow: true }).then(
    (exe) => exe && /\.exe$/i.test(exe) && win32.isAbsolute(exe) ? exe : undefined,
    () => undefined,
  )
  cache.set(key, { at: now, resolved })
  return resolved
}
