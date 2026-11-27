import { existsSync, watch as watchFs } from "node:fs"
import path from "node:path"
import { Minimatch } from "minimatch"

type Update = { type: "create" | "update" | "delete"; path: string }
type Callback = (error: Error | null, updates: Update[]) => void

const normalized = (value: string) => value.replaceAll("\\", "/").toLowerCase()

function compileIgnores(ignore: readonly string[]) {
  const absolute = new Set<string>()
  const relative = new Set<string>()
  const glob: Array<{ absolute: boolean; matcher: Minimatch }> = []
  for (const pattern of ignore) {
    const rule = normalized(pattern).replace(/\/$/, "")
    const isAbsolute = path.isAbsolute(pattern)
    if (rule.includes("*") || rule.includes("?") || rule.includes("[")) {
      glob.push({ absolute: isAbsolute, matcher: new Minimatch(rule, { dot: true }) })
    } else {
      ;(isAbsolute ? absolute : relative).add(rule)
    }
  }
  return (directory: string, filename: string): boolean => {
    const full = path.resolve(directory, filename)
    const relativePath = path.relative(directory, full)
    if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
      return true
    }
    const file = normalized(full)
    const rel = normalized(relativePath)
    // Exact ignored directory ancestors are a set lookup per depth rather
    // than a linear pass over hundreds of projected Git-ignored directories.
    const containsParent = (value: string, rules: Set<string>) => {
      let current = value
      while (current) {
        if (rules.has(current)) return true
        const slash = current.lastIndexOf("/")
        if (slash < 0) break
        current = current.slice(0, slash)
      }
      return false
    }
    return (
      containsParent(file, absolute) ||
      containsParent(rel, relative) ||
      glob.some((rule) => rule.matcher.match(rule.absolute ? file : rel))
    )
  }
}

/**
 * Evaluate ignore patterns in JavaScript, not in @parcel/watcher's Windows
 * std::regex implementation. That native code has crashed the packaged Electron
 * sidecar on long paths and during subscription teardown. Relative glob rules
 * and exact absolute protected paths are both used by the core watcher.
 */
export function ignoredWindowsEvent(directory: string, filename: string, ignore: readonly string[]): boolean {
  return compileIgnores(ignore)(directory, filename)
}

/**
 * Node's Windows recursive ReadDirectoryChangesW watcher is kept inside the
 * Electron sidecar, but it does not load the unsafe Parcel native addon or run
 * Parcel's native ignore-regex engine. The outer service retains its existing
 * bounded event queue, Git/control subscriptions, tracked-file whitelist,
 * ignore guard and Effect-scoped finalizers.
 */
export function makeWindowsSafeWatcher() {
  return {
    async subscribe(directory: string, callback: Callback, options: { ignore?: readonly string[] } = {}) {
      const ignored = compileIgnores(options.ignore ?? [])
      let closed = false
      const watcher = watchFs(directory, { recursive: true, encoding: "utf8" }, (event, name) => {
        if (closed) return
        const filename = name?.toString()
        if (!filename) {
          callback(null, [{ type: "update", path: directory }])
          return
        }
        if (ignored(directory, filename)) return
        const file = path.resolve(directory, filename)
        callback(null, [{ type: event === "change" ? "update" : existsSync(file) ? "create" : "delete", path: file }])
      })
      watcher.on("error", (error) => {
        if (!closed) callback(error, [])
      })
      return {
        async unsubscribe() {
          if (closed) return
          closed = true
          watcher.close()
        },
      }
    },
  }
}