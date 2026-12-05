// Read-only bounded provenance for files Claude Code already imports.
//
// The SDK can load project/user/local instruction files. Forwarding identical
// OpenFork rules twice changes behavior. Compare source identity rather than
// guessing from prose. Only known CLAUDE.md candidates and their @imports
// are inspected; imported contents are never logged or exposed.
import { readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const IMPORT_DEPTH = 4
const MAX_FILES = 64
const MAX_FILE_BYTES = 256 * 1024
const MAX_TOTAL_BYTES = 1024 * 1024
const IMPORT_PATTERN = /(?:^|\s)@((?:\\ |\S)+)/g

export interface NativeInstructionSources {
  readonly paths: ReadonlySet<string>
  readonly texts: ReadonlySet<string>
  readsAgents(filename: string): boolean
}

export function canonicalInstructionPath(filename: string): string {
  let result: string
  try {
    result = realpathSync(filename)
  } catch {
    result = path.resolve(filename)
  }
  const normalized = path.normalize(result)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function importedPaths(filename: string, input: string): string[] {
  // Remove fenced and inline Markdown code; examples aren't live imports.
  const text = input.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/g, "").replace(/\x60[^\x60\n]*\x60/g, "")
  const result: string[] = []
  for (const match of text.matchAll(IMPORT_PATTERN)) {
    const raw = match[1]?.replace(/\\ /g, " ")
    if (!raw || raw.length > 2048) continue
    const expanded = raw === "~" ? homedir()
      : /^~[/\\]/.test(raw) ? path.join(homedir(), raw.slice(2))
      : raw
    result.push(path.isAbsolute(expanded) ? expanded : path.resolve(path.dirname(filename), expanded))
  }
  return result
}

function ancestorDirectories(cwd: string): string[] {
  const dirs: string[] = []
  let current = path.resolve(cwd)
  for (let i = 0; i < 64; i++) {
    dirs.push(current)
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return dirs
}

function existsFile(filename: string): boolean {
  try { return statSync(filename).isFile() } catch { return false }
}

export function nativeClaudeInstructionSources(cwd: string, configDir?: string): NativeInstructionSources {
  const dirs = ancestorDirectories(cwd)
  const roots = [
    path.join(configDir || process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "CLAUDE.md"),
    ...dirs.flatMap((dir) => [
      path.join(dir, "CLAUDE.md"),
      path.join(dir, "CLAUDE.local.md"),
      path.join(dir, ".claude", "CLAUDE.md"),
    ]),
  ]
  const loadedPaths = new Set<string>()
  const loadedTexts = new Set<string>()
  const projectDirs = new Set(dirs.map(canonicalInstructionPath))
  const queue = roots.map((filename) => ({ filename, depth: 0 }))
  let budget = MAX_TOTAL_BYTES

  // Cycle-safe, byte-bounded traversal. A malformed or extremely large
  // source cannot turn one short model request into unbounded disk I/O.
  while (queue.length && loadedPaths.size < MAX_FILES) {
    const entry = queue.shift()!
    const id = canonicalInstructionPath(entry.filename)
    if (loadedPaths.has(id)) continue
    loadedPaths.add(id)
    try {
      const stat = statSync(entry.filename)
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES || stat.size > budget || stat.size < 0) continue
      budget -= stat.size
      const text = readFileSync(entry.filename, "utf8")
      if (text.trim()) loadedTexts.add(text.trim())
      if (entry.depth >= IMPORT_DEPTH) continue
      for (const next of importedPaths(entry.filename, text)) {
        if (queue.length + loadedPaths.size >= MAX_FILES) break
        queue.push({ filename: next, depth: entry.depth + 1 })
      }
    } catch {
      // Missing documents are expected; never synthesize file content.
    }
  }

  const readsAgents = (filename: string) => {
    if (path.basename(filename).toLowerCase() !== "agents.md") return false
    const parent = path.dirname(filename)
    const isClaudeSubdir = path.basename(parent).toLowerCase() === ".claude"
    const rootDir = isClaudeSubdir ? path.dirname(parent) : parent
    if (!projectDirs.has(canonicalInstructionPath(rootDir))) return false
    // With no CLAUDE.md at the corresponding source, newer Claude Code
    // loads AGENTS.md itself. When both exist, OpenFork must still forward
    // its AGENTS.md, unless the file was imported explicitly.
    const competing = isClaudeSubdir
      ? [path.join(parent, "CLAUDE.md")]
      : [path.join(parent, "CLAUDE.md"), path.join(parent, "CLAUDE.local.md")]
    return !competing.some(existsFile)
  }

  return { paths: loadedPaths, texts: loadedTexts, readsAgents }
}
