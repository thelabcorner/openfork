import { classify as classifyGitHub, Parameters as GitHubParameters } from "../github"
import { GitTyped } from "@/git/typed"
import { Schema } from "effect"

type GitHubInput = Schema.Schema.Type<typeof GitHubParameters>
type Route =
  | { tool: "git"; args: GitTyped.Input; note?: string }
  | { tool: "github"; args: GitHubInput; note?: string }

// Deliberately not a general shell parser: only accept a single, bounded,
// literal argv common to POSIX, PowerShell and cmd. Abstain on expansions,
// substitutions, escapes, redirection, chains, pipelines, wrappers and
// unfamiliar syntax. These must retain the original interpreter semantics.
function literalArgv(command: string, dialect: string): string[] | undefined {
  if (command.length > 8192 || /[\r\n\0]/.test(command)) return
  const argv: string[] = []
  let i = 0
  while (i < command.length) {
    while (command[i] === " " || command[i] === "\t") i++
    if (i === command.length) break
    const start = i
    const quote = command[i]
    if (quote === '"' || quote === "'") {
      if (dialect === "cmd" && quote === "'") return
      const end = command.indexOf(quote, i + 1)
      if (end < 0) return
      const value = command.slice(i + 1, end)
      // Even quoted text can expand in one of the supported interpreters.
      if (/[\u0000-\u001f$`%!^\\]/.test(value)) return
      argv.push(value)
      i = end + 1
      if (i < command.length && command[i] !== " " && command[i] !== "\t") return
    } else {
      while (i < command.length && /[A-Za-z0-9_./:=+,\-]/.test(command[i]!)) i++
      if (i === start || (i < command.length && command[i] !== " " && command[i] !== "\t")) return
      argv.push(command.slice(start, i))
    }
    if (argv.length > 81) return
  }
  return argv
}

const same = (a: readonly string[], ...b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])
const repoPath = (p: string) => /^(?![-/])(?:[A-Za-z0-9_. -]+\/)*[A-Za-z0-9_. -]+$/.test(p) &&
  !p.split("/").some((part) => part === "." || part === ".." || !part.trim())
const revision = (p: string) => /^(?!-)[A-Za-z0-9_./-]+$/.test(p)

function localGit(argv: string[], atWorktreeRoot: boolean): Route | undefined {
  const git = (args: GitTyped.Input, note?: string): Route => ({ tool: "git", args, ...(note ? { note } : {}) })
  if (same(argv, "status") || same(argv, "status", "-s") || same(argv, "status", "--short")) return git({ mode: "status" })
  if (argv[0] === "status" && argv.length > 1 && argv.slice(1).every((v) =>
    ["-s", "--short", "-b", "--branch", "-sb", "-bs", "--porcelain", "--porcelain=v1", "--porcelain=v2"].includes(v))) {
    return git({ mode: "shell", argv })
  }
  if (same(argv, "diff")) return git({ mode: "diff" })
  if (same(argv, "diff", "--cached") || same(argv, "diff", "--staged")) return git({ mode: "diff", staged: true })
  if (atWorktreeRoot && argv[0] === "diff") {
    const staged = argv[1] === "--cached" || argv[1] === "--staged"
    const offset = staged ? 2 : 1
    if (argv[offset] === "--" && argv.length > offset + 1 && argv.slice(offset + 1).every(repoPath)) {
      return git({ mode: "diff", ...(staged ? { staged: true } : {}), paths: argv.slice(offset + 1) })
    }
  }
  if (same(argv, "log") || same(argv, "log", "--oneline")) return git({ mode: "log" })
  if (argv[0] === "log") {
    const flags = argv.slice(1).filter((v) => v !== "--oneline")
    const count = flags.length === 2 && (flags[0] === "-n" || flags[0] === "--max-count") ? flags[1] :
      flags.length === 1 ? flags[0]?.match(/^(?:-n|--max-count=|-)(\d+)$/)?.[1] : undefined
    if (count && /^\d+$/.test(count) && Number(count) >= 1 && Number(count) <= 200) return git({ mode: "log", maxCount: Number(count) })
  }
  if (argv[0] === "show" && argv.length === 3 && argv[1] === "--stat" && revision(argv[2]!)) return git({ mode: "show", ref: argv[2] })
  // Only positively recognized inspection forms. Never use the Git tool's
  // restricted shell mode as a generic translator for arbitrary argv.
  if (same(argv, "branch") || same(argv, "branch", "--show-current") || same(argv, "branch", "-a") ||
      same(argv, "remote", "-v") || same(argv, "remote") || same(argv, "ls-files") ||
      same(argv, "rev-parse", "HEAD") || same(argv, "rev-parse", "--show-toplevel") ||
      same(argv, "rev-parse", "--is-inside-work-tree") || same(argv, "diff", "--stat") ||
      same(argv, "diff", "--name-only") || same(argv, "diff", "--cached", "--stat") ||
      same(argv, "diff", "--cached", "--name-only") || same(argv, "show") ||
      (argv[0] === "show" && argv.length === 2 && revision(argv[1]!))) {
    return git({ mode: "shell", argv })
  }
  if (atWorktreeRoot && argv[0] === "add") {
    if (same(argv, "add", "-A") || same(argv, "add", "--all") || same(argv, "add", ".") || same(argv, "add", "--", ".")) return git({ mode: "stage" }, 'Stage-all requires confirm:"STAGE_ALL" only if explicitly intended; prefer specific paths.')
    const paths = argv.slice(argv[1] === "--" ? 2 : 1)
    if (paths.length && paths.every(repoPath)) return git({ mode: "stage", paths })
  }
  if (atWorktreeRoot && argv[0] === "restore") {
    const staged = argv[1] === "--staged"
    const offset = staged ? 2 : 1
    const paths = argv.slice(argv[offset] === "--" ? offset + 1 : offset)
    if (same(paths, ".")) return staged ?
      git({ mode: "unstage" }, 'Unstaging all paths requires confirm:"UNSTAGE_ALL" only if explicitly intended.') :
      git({ mode: "restore" }, 'Restoring all worktree paths requires confirm:"RESTORE_ALL" and explicit user intent.')
    if (paths.length && paths.every(repoPath)) return staged ? git({ mode: "unstage", paths }) :
      git({ mode: "restore", paths }, 'Restoring worktree changes requires confirm:"RESTORE_WORKTREE" and explicit user intent.')
  }
  if (argv[0] === "commit" && argv.length === 3 && argv[1] === "-m" && argv[2]) {
    return git({ mode: "commit", message: argv[2] }, 'Preview only. If the user explicitly authorized the commit, review the staged diff and use dryRun:false, confirm:"COMMIT"; consider the required signing policy (sign:true if required).')
  }
}

function remoteGitHub(argv: string[]): Route | undefined {
  let args: GitHubInput
  if (same(argv, "auth", "status")) args = { action: "status" }
  else if (argv[0] === "api" && argv.length === 2 && /^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(argv[1]!)) {
    args = { action: "api", endpoint: argv[1], method: "GET" }
  } else {
    const command: string[] = []
    let repo: string | undefined
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!
      if (arg === "-R" || arg === "--repo" || arg.startsWith("--repo=")) {
        // If a preceding option could consume this token as its value, do
        // not guess whether -R is a flag or literal data.
        if (repo !== undefined || i < 2 || argv[0] === "search" || command.slice(2).some((v) => v.startsWith("-"))) return
        repo = arg.startsWith("--repo=") ? arg.slice(7) : argv[++i]
        if (!repo || !/^(?:[A-Za-z0-9.-]+\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return
      } else command.push(arg)
    }
    args = { action: "command", argv: command, ...(repo ? { repo } : {}) }
  }
  try {
    // Use the same schema and policy classifier as the actual GitHub owner.
    const decoded = Schema.decodeUnknownSync(GitHubParameters)(args)
    classifyGitHub(decoded)
    return { tool: "github", args: decoded }
  } catch {
    // Unsupported operations, credential/file flags, implicit local changes,
    // and ambiguous remote writes are not candidates for interception.
    return
  }
}

export function shellGitRoute(command: string, dialect: string, options: { atWorktreeRoot: boolean }): Route | undefined {
  // Cheap rejection for almost every ordinary shell invocation.
  if (dialect === "unknown" || !/^[ \t]*(?:git|gh)(?:\.exe)?[ \t]/i.test(command)) return
  const argv = literalArgv(command, dialect)
  if (!argv || argv.length < 2) return
  const executable = argv.shift()!.toLowerCase().replace(/\.exe$/, "")
  if (executable === "git") return localGit(argv, options.atWorktreeRoot)
  if (executable === "gh") return remoteGitHub(argv)
}

export function shellGitGuidance(route: Route) {
  return {
    title: `AX guidance: prefer ${route.tool}`,
    output: [
      `Tool-choice guidance (not a command result): the shell command was not executed. No Git/GitHub operation was performed.`,
      route.tool === "git"
        ? `Prefer the native git tool for this local repository operation. Call git(${JSON.stringify(route.args)}).`
        : `Prefer the authenticated lazy github tool for this remote operation. First call tool({action:"describe",tool:"github"}), unless its descriptor is already available via @github. Then call tool({action:"call",tool:"github",contract:<exact returned contract>,args:${JSON.stringify(route.args)}}).`,
      ...(route.note ? [route.note] : []),
      `If this operation is unsupported, the tool is unavailable, or exact shell behavior is required, retry the original shell call with forceShell:true. Do not use shell to bypass permission denial or required confirmation.`,
    ].join("\n"),
    metadata: { advisory: `${route.tool}-preferred`, commandExecuted: false, recommendedTool: route.tool, recommendedArgs: route.args },
  }
}