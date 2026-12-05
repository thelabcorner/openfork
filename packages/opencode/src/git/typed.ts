import path from "path"
import { Cause, Effect, Option, Schema } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { AppProcess } from "@opencode-ai/core/process"
import { GitRuntime } from "@opencode-ai/core/git-runtime"
import { FSUtil } from "@opencode-ai/core/fs-util"

const GIT = [
  "--no-pager",
  "--no-optional-locks",
  "-c",
  "color.ui=false",
  "-c",
  "core.quotepath=false",
  ...GitRuntime.args([]),
] as const

const SAFE_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
  LC_ALL: "C",
  GIT_LITERAL_PATHSPECS: "1",
}

const SHELL_READONLY = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "grep",
  "describe",
  "remote",
  "config",
  "show-ref",
  "for-each-ref",
  "name-rev",
  "merge-base",
  "cat-file",
  "check-ignore",
  "blame",
  "shortlog",
])

// Git permits abbreviated long options and several inspection subcommands
// have write forms. A subcommand allowlist plus a denylist of flags is not
// a read-only contract. Admit known inspection syntax, not arbitrary flags.
const HISTORY_FLAGS = " --all --branches --tags --remotes --first-parent --graph --oneline --decorate --no-decorate --reverse --follow --patch -p --no-patch --stat --numstat --shortstat --name-only --name-status --summary --no-renames -M --no-ext-diff --no-textconv --no-color --color=never --pretty --format --max-count -n --skip --since --until --author --grep --diff-filter"
const SHELL_FLAGS: Record<string, string> = {
  status: "-s -b -sb -bs --short --branch --porcelain --porcelain=v1 --porcelain=v2 --long --ignored --untracked-files -u -uno -unormal -uall --no-renames --no-ahead-behind",
  diff: "--cached --staged --stat --numstat --shortstat --name-only --name-status --summary --patch -p --no-patch --check --exit-code --quiet --no-renames -M --no-ext-diff --no-textconv --no-color --color=never --unified -U --diff-filter --word-diff",
  log: HISTORY_FLAGS,
  show: HISTORY_FLAGS,
  branch: "-a -r -v -vv -av -avv --all --remotes --verbose --list --show-current --no-color --sort --format --contains --no-contains --merged --no-merged",
  "rev-parse": "--verify --quiet -q --short --symbolic --symbolic-full-name --abbrev-ref --show-toplevel --show-prefix --show-cdup --is-inside-work-tree --is-bare-repository --is-inside-git-dir --show-object-format --show-superproject-working-tree --absolute-git-dir",
  "ls-files": "-c -d -m -o -i -s -u -t -v -z --cached --deleted --modified --others --ignored --stage --unmerged --exclude-standard --full-name --error-unmatch --deduplicate --exclude -x",
  grep: "-n -i -I -F -E -G -P -w -x -v -c -l -L -h -H -q --line-number --ignore-case --fixed-strings --extended-regexp --basic-regexp --word-regexp --invert-match --count --files-with-matches --files-without-match --cached --untracked --no-color --color=never -e --regexp -A -B -C --after-context --before-context --context",
  describe: "--tags --all --always --abbrev --exact-match --long --contains --match --exclude --dirty",
  "show-ref": "--head --tags --branches --heads --verify --quiet --hash --dereference -d --exists",
  "for-each-ref": "--format --sort --count --points-at --contains --no-contains --merged --no-merged",
  "name-rev": "--name-only --tags --refs --exclude --all --no-undefined --always",
  "merge-base": "--all -a --octopus --is-ancestor --independent --fork-point",
  "cat-file": "-t -s -e -p",
  "check-ignore": "-v -q -n --verbose --quiet --non-matching --no-index",
  blame: "-w -l -s -n -p --porcelain --line-porcelain --show-email --root --abbrev -L",
  shortlog: "-s -n -e -sn -sne --summary --numbered --email --all --no-merges --group",
}
const SHELL_INLINE_VALUES = new Set([
  "--format", "--pretty", "--max-count", "--skip", "--since", "--until", "--author", "--grep",
  "--diff-filter", "--decorate", "--branches", "--tags", "--remotes", "--untracked-files", "--ignored",
  "--unified", "--word-diff", "--sort", "--contains", "--no-contains", "--merged", "--no-merged",
  "--short", "--abbrev-ref", "--exclude", "--regexp", "--after-context", "--before-context", "--context",
  "--abbrev", "--match", "--dirty", "--hash", "--count", "--points-at", "--refs", "--group",
])
const SHELL_REQUIRED_VALUES = new Set([
  "--format", "--max-count", "--skip", "--since", "--until", "--author", "--grep", "--diff-filter",
  "--unified", "--sort", "--exclude", "--regexp", "--after-context", "--before-context", "--context",
  "--abbrev", "--match", "--count", "--points-at", "--refs", "--group",
])

export const Fields = {
  mode: Schema.optional(
    Schema.Literals(["help", "status", "summary", "diff", "log", "show", "stage", "unstage", "restore", "commit", "shell"]),
  ).annotate({ description: "Operation; default status." }),
  paths: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(500))).annotate({
    description: "Repository-relative paths; max 500.",
  }),
  ref: Schema.optional(Schema.String).annotate({ description: "Revision for diff/log/show." }),
  staged: Schema.optional(Schema.Boolean).annotate({ description: "Show staged diff." }),
  maxBytes: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 2000, maximum: 500_000 }))).annotate({
    description: "Output bytes; max 500000.",
  }),
  maxCount: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))).annotate({
    description: "Log commits; max 200.",
  }),
  contextLines: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 }))).annotate({
    description: "Diff context lines; max 200.",
  }),
  message: Schema.optional(Schema.String).annotate({ description: "Commit message." }),
  dryRun: Schema.optional(Schema.Boolean).annotate({ description: "Preview commit; default true." }),
  confirm: Schema.optional(
    Schema.Literals(["STAGE_ALL", "UNSTAGE_ALL", "RESTORE_WORKTREE", "RESTORE_BOTH", "RESTORE_ALL", "COMMIT"]),
  ).annotate({
    description: "Confirm token for broad/destructive writes.",
  }),
  allowEmpty: Schema.optional(Schema.Boolean).annotate({ description: "Allow empty commit." }),
  sign: Schema.optional(Schema.Boolean).annotate({ description: "Sign commit." }),
  restoreTarget: Schema.optional(Schema.Literals(["worktree", "staged", "both"])).annotate({
    description: "Restore target; default worktree.",
  }),
  argv: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(80))).annotate({
    description: "Restricted read-only Git argv; max 80.",
  }),
} as const

export const Parameters = Schema.Struct(Fields)
export type Input = Schema.Schema.Type<typeof Parameters>
export type Mode = NonNullable<Input["mode"]>

export const ModeFields = Object.freeze({
  help: [] as const,
  status: ["paths", "maxBytes"] as const,
  summary: ["paths", "maxBytes", "maxCount"] as const,
  diff: ["paths", "ref", "staged", "maxBytes", "contextLines"] as const,
  log: ["ref", "maxBytes", "maxCount"] as const,
  show: ["paths", "ref", "maxBytes"] as const,
  stage: ["paths", "confirm", "maxBytes"] as const,
  unstage: ["paths", "confirm", "maxBytes"] as const,
  restore: ["paths", "confirm", "restoreTarget", "maxBytes"] as const,
  commit: ["message", "dryRun", "confirm", "allowEmpty", "sign", "maxBytes"] as const,
  shell: ["argv", "maxBytes"] as const,
} satisfies Record<Mode, readonly (keyof Input)[]>)

export function validateInput(input: Input) {
  const mode = input.mode ?? "status"
  const allowed = new Set<string>(["mode", ...ModeFields[mode]])
  const extras = Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key)
    .filter((key) => !allowed.has(key))
  if (extras.length > 0) {
    throw new Error(`git ${mode} does not accept: ${extras.join(", ")}`)
  }
  if (mode === "show" && !input.ref) throw new Error("show mode requires ref")
  if (input.ref !== undefined && (!input.ref || input.ref.startsWith("-") || input.ref.includes("\0"))) {
    throw new Error("git ref must be a revision or ref:path operand, not an option")
  }
  if (mode === "commit" && !input.message) throw new Error("commit mode requires message")
  if (mode === "shell" && (!input.argv || input.argv.length === 0)) throw new Error("shell mode requires argv")
  if (mode === "shell") validateShell(input.argv!)
}

export type Metadata = {
  mode: string
  ok: boolean
  exitCode: number
  truncated: boolean
  changed?: boolean
  commit?: string
  /** Observation after a successful mutation, independent of its exit status. */
  verification?: "complete" | "partial" | "unavailable"
}

export type Result = {
  title: string
  output: string
  metadata: Metadata
}

export type RunResult = {
  exitCode: number
  stdout: string
  stderr: string
  truncated: boolean
}

export type BeforeMutation = () => Effect.Effect<void, unknown>

export function isMutating(input: Input): boolean {
  const mode = input.mode ?? "status"
  if (mode === "stage" || mode === "unstage" || mode === "restore") return true
  if (mode === "commit") return input.dryRun === false
  return false
}

export function isReadOnly(input: Input): boolean {
  return !isMutating(input)
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

export function resolvePathInside(worktree: string, value: string): string {
  if (value.includes("\0")) throw new Error("Rejecting Git path containing a NUL byte")
  if (path.isAbsolute(value)) throw new Error("Git paths must be relative to the repository root")
  if (value.includes(":(") || value.startsWith(":/") || value.includes(":(top")) {
    throw new Error("Git pathspec magic is not accepted by typed Git operations")
  }
  if (value.startsWith("-")) throw new Error("Git paths may not begin with '-'")
  const absolute = path.resolve(worktree, value)
  const relative = path.relative(worktree, absolute)
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Git path escapes the repository root")
  return relative.split(path.sep).join("/")
}

export const run = Effect.fn("GitTyped.run")(function* (
  app: AppProcess.Interface,
  args: readonly string[],
  cwd: string,
  options: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
) {
  const result = yield* app.run(
    ChildProcess.make("git", [...GIT, ...args], {
      cwd,
      env: SAFE_ENV,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }),
    {
      maxOutputBytes: options.maxBytes ?? 80_000,
      maxErrorBytes: options.maxBytes ?? 80_000,
      timeout: options.timeoutMs ?? 30_000,
      signal: options.signal,
    },
  )
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
    truncated: result.stdoutTruncated || result.stderrTruncated,
  } satisfies RunResult
})

export const resolveWorktreeRoot = Effect.fn("GitTyped.resolveWorktreeRoot")(function* (
  app: AppProcess.Interface,
  cwd: string,
) {
  const location = FSUtil.normalizePath(cwd)
  const inside = yield* run(app, ["rev-parse", "--is-inside-work-tree"], location, { maxBytes: 4096, timeoutMs: 5000 })
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return yield* Effect.fail(new Error("Location is not inside a Git worktree"))
  }
  const top = yield* run(app, ["rev-parse", "--show-toplevel"], location, { maxBytes: 4096, timeoutMs: 5000 })
  const root = top.stdout.trim()
  if (top.exitCode !== 0 || !root) {
    return yield* Effect.fail(new Error("Could not resolve Git worktree root"))
  }
  return FSUtil.normalizePath(root)
})

function requireConfirm(expected: string, actual: string | undefined, what: string) {
  if (actual !== expected) {
    throw new Error(`${what} requires confirm:"${expected}"`)
  }
}

function validateShell(argv: readonly string[]) {
  if (argv.length === 0) throw new Error("shell mode requires argv")
  if (argv.length > 80) throw new Error("shell mode argv is capped at 80 items")
  const subcommand = argv[0]!
  if (!SHELL_READONLY.has(subcommand)) {
    throw new Error(`shell mode refuses write subcommand "${subcommand}"`)
  }
  const args = argv.slice(1)
  const refuse = () => {
    throw new Error(`git shell mode does not support this read-only ${subcommand} form; use a typed Git mode or an independently authorized shell for other operations`)
  }
  if (args.some((item) => item.includes("\0"))) refuse()
  const operand = (value: string) => value.length > 0 && !value.startsWith("-")
  if (subcommand === "remote") {
    if (args.length === 0 || (args.length === 1 && ["-v", "--verbose"].includes(args[0]!))) return
    if (args[0] === "get-url" && args.slice(1, -1).every((item) => ["--all", "--push"].includes(item)) &&
        args.length >= 2 && operand(args.at(-1)!)) return
    refuse()
  }
  if (subcommand === "config") {
    // Only explicit getters/list. Reject implicit key/value writes and config
    // file/scope redirection; do not run ambiguous modern subcommand forms.
    const rest = args.filter((item) => !["--local", "--show-origin", "--show-scope"].includes(item))
    if (rest.length === 1 && ["--list", "-l"].includes(rest[0]!)) return
    if (["--get", "--get-all", "--get-regexp"].includes(rest[0] ?? "") &&
        rest.length >= 2 && rest.length <= 3 && rest.slice(1).every(operand)) return
    refuse()
  }
  const flags = new Set((SHELL_FLAGS[subcommand] ?? "").split(/\s+/).filter(Boolean))
  let positionals = 0
  let end = false
  let list = false
  for (let i = 0; i < args.length; i++) {
    const item = args[i]!
    if (end || !item.startsWith("-") || item === "-") {
      positionals++
      continue
    }
    if (item === "--") {
      end = true
      continue
    }
    if (item === "--list") list = true
    if (flags.has(item)) {
      // Short numeric and pattern flags have subcommand-specific meanings.
      const requires = SHELL_REQUIRED_VALUES.has(item) ||
        ((subcommand === "log" || subcommand === "show") && item === "-n") ||
        (subcommand === "diff" && item === "-U") ||
        (subcommand === "ls-files" && item === "-x") ||
        (subcommand === "grep" && ["-e", "-A", "-B", "-C"].includes(item)) ||
        (subcommand === "blame" && item === "-L")
      if (requires && (i + 1 >= args.length || !operand(args[++i]!))) refuse()
      continue
    }
    const eq = item.indexOf("=")
    if (eq > 0 && flags.has(item.slice(0, eq)) && SHELL_INLINE_VALUES.has(item.slice(0, eq))) continue
    if ((subcommand === "log" || subcommand === "show") && /^-(?:n)?\d+$/.test(item)) continue
    if (subcommand === "diff" && /^-U\d+$/.test(item)) continue
    if (subcommand === "grep" && /^-[ABC]\d+$/.test(item)) continue
    refuse()
  }
  if (subcommand === "branch" && positionals && !list) refuse()
}

const executeRaw = Effect.fn("GitTyped.execute")(function* (
  app: AppProcess.Interface,
  input: Input,
  root: string,
  signal?: AbortSignal,
  beforeMutation?: BeforeMutation,
) {
  yield* Effect.try({
    try: () => validateInput(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
  const mode = input.mode ?? "status"
  const maxBytes = input.maxBytes ?? 80_000
  const paths = input.paths?.map((item) => resolvePathInside(root, item)) ?? []
  const mutate = beforeMutation ?? (() => Effect.void)

  const statusPorcelain = Effect.fnUntraced(function* (selected: string[] = []) {
    const args = ["status", "--porcelain=v1", "--untracked-files=all", "--no-renames"]
    if (selected.length) args.push("--", ...selected)
    return yield* run(app, args, root, { maxBytes, signal })
  })
  const observation = (result: RunResult) => ({
    ok: result.exitCode === 0,
    exitCode: result.exitCode,
    truncated: result.truncated,
  })
  const statusView = (result: RunResult, selected: string[] = []) => {
    const meta = observation(result)
    if (!meta.ok) return {
      output: `<status clean="unknown" exit="${meta.exitCode}" />\nStatus unavailable (exit ${meta.exitCode}); do not infer a clean worktree.`,
      metadata: meta,
    }
    // AppProcess retains a byte prefix. The last record may be incomplete;
    // never present it as a pathname, nor strip the index/worktree columns.
    const lines = result.stdout.split(/\r?\n/)
    if (result.truncated || lines.at(-1) === "") lines.pop()
    const entries = lines.filter((line) => line.length > 0)
    const changed = result.stdout.length > 0 ? true : result.truncated ? undefined : false
    const clean = changed === undefined ? "unknown" : String(!changed)
    const output = result.truncated
      ? [
          `<status clean="${clean}" entries="${entries.length}" incomplete="true">`,
          ...entries.map((line) => `  <entry>${escapeXml(line)}</entry>`),
          "</status>",
          "Status incomplete: only complete captured records are shown. Increase maxBytes or restrict paths; do not treat this as the full change set.",
        ].join("\n")
      : changed
        ? `<status clean="false" entries="${entries.length}">\n${entries.map((line) => `  <entry>${escapeXml(line)}</entry>`).join("\n")}\n</status>`
        : selected.length
          ? '<status clean="true" scope="paths" />\n(No changes in selected paths; the rest of the worktree was not inspected.)'
          : '<status clean="true" />\n(working tree clean)'
    return { output, metadata: { ...meta, ...(changed === undefined ? {} : { changed }) } }
  }
  const readBody = (result: RunResult, empty: string) => {
    const notices = [
      ...(result.exitCode === 0 ? [] : [`Operation failed (exit ${result.exitCode}); absence of output is not evidence of an empty result.`]),
      ...(result.truncated ? ["Output incomplete; increase maxBytes or narrow the operation."] : []),
    ]
    return [result.stdout ? escapeXml(result.stdout.trimEnd()) : result.exitCode === 0 && !result.truncated ? empty : "", ...notices]
      .filter(Boolean).join("\n")
  }
  const postStatus = Effect.fnUntraced(function* () {
    const result = yield* statusPorcelain().pipe(Effect.catch(() => Effect.succeed(undefined)))
    if (!result) return {
      output: "Post-mutation status unavailable. The Git operation succeeded. Do not repeat it; inspect status separately.",
      truncated: false,
      verification: "unavailable" as const,
    }
    const view = statusView(result)
    return {
      output: view.output + (!view.metadata.ok || view.metadata.truncated
        ? "\nThe Git operation succeeded; verification is incomplete. Do not repeat it; inspect status separately."
        : ""),
      truncated: result.truncated,
      verification: !view.metadata.ok ? "unavailable" as const : result.truncated ? "partial" as const : "complete" as const,
    }
  })
  const render = (output: string, extra: Partial<Metadata> = {}): Result => ({
    title: `git ${mode}`,
    output,
    metadata: { mode, ok: true, exitCode: 0, truncated: false, ...extra },
  })

  if (mode === "help") {
    return render(
      "Typed Git modes: status, summary, diff, log, show, stage, unstage, restore, commit, shell. shell is restricted to a read-only allowlist.",
    )
  }
  if (mode === "status") {
    const view = statusView(yield* statusPorcelain(paths), paths)
    return render(view.output, view.metadata)
  }
  if (mode === "summary") {
    const [status, branch, recent] = yield* Effect.all([
      statusPorcelain(paths),
      run(app, ["branch", "--show-current"], root, { maxBytes: 4096, signal }),
      run(app, ["log", "--oneline", "-n", `${Math.min(input.maxCount ?? 5, 20)}`], root, { maxBytes, signal }),
    ])
    const current = branch.exitCode !== 0 || branch.truncated ? "(branch unavailable)" : branch.stdout.trim() || "(detached HEAD)"
    const view = statusView(status, paths)
    const failed = [status, branch, recent].find((result) => result.exitCode !== 0)
    const truncated = [status, branch, recent].some((result) => result.truncated)
    const lines = [
      `<summary branch="${escapeXml(current)}">`,
      view.output,
      "</summary>",
      "<recent>",
      recent.exitCode !== 0
        ? `  <unavailable exit="${recent.exitCode}" /> (No history verified; the branch may be unborn or the log failed.)`
        : recent.stdout.trim()
        ? recent.stdout.trim().split("\n").map((line) => `  <commit>${escapeXml(line)}</commit>`).join("\n")
        : "  <none />",
      "</recent>",
      ...(truncated ? ["Summary incomplete; at least one Git observation was truncated."] : []),
    ]
    return render(lines.join("\n"), { ...view.metadata, ok: !failed, exitCode: failed?.exitCode ?? 0, truncated })
  }
  if (mode === "diff") {
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", `--unified=${input.contextLines ?? 3}`]
    if (input.staged) args.push("--cached")
    if (input.ref) args.push(input.ref)
    if (paths.length) args.push("--", ...paths)
    const result = yield* run(app, args, root, { maxBytes, signal })
    return {
      ...render(`<diff staged="${Boolean(input.staged)}">\n${readBody(result, "(no diff)")}\n</diff>`),
      metadata: { ...render("").metadata, ok: result.exitCode === 0, exitCode: result.exitCode, truncated: result.truncated },
    }
  }
  if (mode === "log") {
    const args = ["log", "--no-ext-diff", "--no-textconv", "--oneline", "--decorate", "-n", `${Math.min(input.maxCount ?? 20, 200)}`]
    if (input.ref) args.push(input.ref)
    const result = yield* run(app, args, root, { maxBytes, signal })
    return {
      ...render(`<log>\n${readBody(result, "(no commits)")}\n</log>`),
      metadata: { ...render("").metadata, ok: result.exitCode === 0, exitCode: result.exitCode, truncated: result.truncated },
    }
  }
  if (mode === "show") {
    if (!input.ref) throw new Error("show mode requires ref")
    const args = ["show", "--no-ext-diff", "--no-textconv", "--stat", input.ref]
    if (paths.length) args.push("--", ...paths)
    const result = yield* run(app, args, root, { maxBytes, signal })
    return {
      ...render(`<show ref="${escapeXml(input.ref)}">\n${readBody(result, "(nothing to show)")}\n</show>`),
      metadata: { ...render("").metadata, ok: result.exitCode === 0, exitCode: result.exitCode, truncated: result.truncated },
    }
  }
  if (mode === "stage") {
    if (paths.length === 0) requireConfirm("STAGE_ALL", input.confirm, "Staging all changes")
    yield* mutate()
    const args = ["add"]
    if (paths.length === 0) args.push("-A", ".")
    else args.push("--", ...paths)
    const result = yield* run(app, args, root, { signal })
    if (result.exitCode !== 0) throw new Error("git add failed")
    const verified = yield* postStatus()
    return render(`<staged paths="${paths.length || "all"}">\n${verified.output}\n</staged>`, { changed: true, truncated: verified.truncated, verification: verified.verification })
  }
  if (mode === "unstage") {
    if (paths.length === 0) requireConfirm("UNSTAGE_ALL", input.confirm, "Unstaging all changes")
    yield* mutate()
    const args = ["restore", "--staged"]
    if (paths.length === 0) args.push("--", ".")
    else args.push("--", ...paths)
    const result = yield* run(app, args, root, { signal })
    if (result.exitCode !== 0) throw new Error("git restore --staged failed")
    const verified = yield* postStatus()
    return render(`<unstaged paths="${paths.length || "all"}">\n${verified.output}\n</unstaged>`, { changed: true, truncated: verified.truncated, verification: verified.verification })
  }
  if (mode === "restore") {
    const target = input.restoreTarget ?? "worktree"
    if (paths.length === 0) requireConfirm("RESTORE_ALL", input.confirm, "Restoring all changes")
    else requireConfirm(target === "both" ? "RESTORE_BOTH" : "RESTORE_WORKTREE", input.confirm, `Restoring ${target} changes`)
    const conflicts = yield* run(app, ["diff", "--name-only", "--diff-filter=U"], root, { maxBytes: 4096, signal })
    if (conflicts.exitCode !== 0 || conflicts.truncated) throw new Error("Git conflict check incomplete; no restore was attempted")
    if (conflicts.stdout.trim()) throw new Error("Refusing to restore while unmerged conflicts exist")
    yield* mutate()
    const args = ["restore"]
    if (target === "staged") args.push("--staged")
    if (target === "both") args.push("--staged", "--worktree")
    if (paths.length === 0) args.push("--", ".")
    else args.push("--", ...paths)
    const result = yield* run(app, args, root, { signal })
    if (result.exitCode !== 0) throw new Error("git restore failed")
    const verified = yield* postStatus()
    return render(`<restored target="${target}" paths="${paths.length || "all"}">\n${verified.output}\n</restored>`, { changed: true, truncated: verified.truncated, verification: verified.verification })
  }
  if (mode === "commit") {
    if (!input.message) throw new Error("commit mode requires message")
    const conflicts = yield* run(app, ["diff", "--name-only", "--diff-filter=U", "--cached"], root, { maxBytes: 4096, signal })
    if (conflicts.exitCode !== 0 || conflicts.truncated) throw new Error("Git conflict check incomplete; no commit was attempted")
    if (conflicts.stdout.trim()) throw new Error("Refusing to commit while unmerged files are staged")
    const dry = yield* run(app, ["commit", "--dry-run", ...(input.allowEmpty ? ["--allow-empty"] : [])], root, { maxBytes, signal })
    if (dry.exitCode !== 0) {
      if (!input.allowEmpty && /nothing to commit|no changes added to commit/i.test(dry.stdout)) throw new Error("Nothing staged to commit")
      throw new Error(`Git commit preview failed (exit ${dry.exitCode}); no commit was attempted. Inspect status and staged changes before retrying.`)
    }
    if (input.dryRun !== false) {
      return render(`<commit dry-run="true">\n${readBody(dry, "(would commit staged changes)")}\n</commit>\n${dry.truncated ? "Preview incomplete; inspect the staged diff before authorizing a commit." : 'Re-run with dryRun:false and confirm:"COMMIT" to apply.'}`, { truncated: dry.truncated })
    }
    requireConfirm("COMMIT", input.confirm, "Committing")
    yield* mutate()
    const args = ["commit", "-m", input.message]
    if (input.allowEmpty) args.push("--allow-empty")
    if (!input.sign) args.push("--no-gpg-sign")
    const result = yield* run(app, args, root, { signal })
    if (result.exitCode !== 0) throw new Error("git commit failed")
    const echo = yield* run(app, ["log", "-1", "--oneline"], root, { maxBytes: 4096, signal }).pipe(Effect.catch(() => Effect.succeed(undefined)))
    const hash = echo?.exitCode === 0 && !echo.truncated ? echo.stdout.trim() : undefined
    const verified = yield* postStatus()
    return render(`<commit applied="true">\n  ${hash ? `<commit>${escapeXml(hash)}</commit>` : "Commit succeeded; resulting revision unavailable. Do not repeat the commit; inspect HEAD separately."}\n${verified.output}\n</commit>`, {
      changed: true,
      ...(hash ? { commit: hash } : {}),
      truncated: verified.truncated || Boolean(echo?.truncated),
      verification: !hash ? "unavailable" : verified.verification,
    })
  }
  if (mode === "shell") {
    const argv = input.argv ?? []
    const command = ["diff", "log", "show"].includes(argv[0]!)
      ? [argv[0]!, "--no-ext-diff", "--no-textconv", ...argv.slice(1)]
      : argv
    const result = yield* run(app, command, root, { maxBytes, signal })
    const output = [result.stdout.trimEnd(), result.stderr.trimEnd(), ...(result.truncated ? ["Output incomplete; increase maxBytes or narrow the operation."] : [])].filter(Boolean).join("\n") ||
      (result.exitCode === 0 ? "(no output)" : "Operation returned a nonzero exit status; no result body was captured.")
    return {
      ...render(`<git-shell argv="${escapeXml(argv.join(" "))}" exit="${result.exitCode}">\n${escapeXml(output)}\n</git-shell>`),
      metadata: { mode, ok: result.exitCode === 0, exitCode: result.exitCode, truncated: result.truncated },
    }
  }
  throw new Error(`Unsupported Git mode: ${mode}`)
})

export const execute = (
  app: AppProcess.Interface,
  input: Input,
  root: string,
  signal?: AbortSignal,
  beforeMutation?: BeforeMutation,
) =>
  executeRaw(app, input, root, signal, beforeMutation).pipe(
    Effect.catchCause((cause) => {
      const failure = Cause.findErrorOption(cause)
      if (Option.isSome(failure)) return Effect.fail(failure.value)
      return Effect.fail(new Error(Cause.pretty(cause)))
    }),
  )

export * as GitTyped from "./typed"
