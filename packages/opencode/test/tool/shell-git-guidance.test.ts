import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { GitTyped } from "@/git/typed"
import { classify, Parameters as GitHubParameters } from "@/tool/github"
import { shellGitGuidance, shellGitRoute } from "@/tool/shell/git-guidance"

const root = { atWorktreeRoot: true }
const nested = { atWorktreeRoot: false }
const route = (command: string, dialect = "bash", options = root) => shellGitRoute(command, dialect, options)

describe("shell Git/GitHub AX routing", () => {
  const local: [string, object][] = [
    ["git status", { mode: "status" }],
    ["git status --short", { mode: "status" }],
    ["git.exe status -s", { mode: "status" }],
    ["git status -sb", { mode: "shell", argv: ["status", "-sb"] }],
    ["git status --porcelain=v2 --branch", { mode: "shell", argv: ["status", "--porcelain=v2", "--branch"] }],
    ["git diff", { mode: "diff" }],
    ["git diff --cached", { mode: "diff", staged: true }],
    ["git diff --staged", { mode: "diff", staged: true }],
    ["git diff -- src/a.ts", { mode: "diff", paths: ["src/a.ts"] }],
    ["git diff --cached -- src/a.ts", { mode: "diff", staged: true, paths: ["src/a.ts"] }],
    ["git log --oneline -n 12", { mode: "log", maxCount: 12 }],
    ["git log -5", { mode: "log", maxCount: 5 }],
    ["git log --max-count=20", { mode: "log", maxCount: 20 }],
    ["git show --stat HEAD", { mode: "show", ref: "HEAD" }],
    ["git branch --show-current", { mode: "shell", argv: ["branch", "--show-current"] }],
    ["git rev-parse HEAD", { mode: "shell", argv: ["rev-parse", "HEAD"] }],
    ["git diff --name-only", { mode: "shell", argv: ["diff", "--name-only"] }],
    ['git add -- "src/a b.ts" src/c.ts', { mode: "stage", paths: ["src/a b.ts", "src/c.ts"] }],
    ["git add -A", { mode: "stage" }],
    ["git add .", { mode: "stage" }],
    ["git restore --staged .", { mode: "unstage" }],
    ["git restore .", { mode: "restore" }],
    ["git restore --staged -- src/a.ts", { mode: "unstage", paths: ["src/a.ts"] }],
    ["git restore -- src/a.ts", { mode: "restore", paths: ["src/a.ts"] }],
    ['git commit -m "fix test harness"', { mode: "commit", message: "fix test harness" }],
  ]
  for (const [command, args] of local) {
    test(`routes ${command} to a valid typed Git shape`, () => {
      for (const dialect of ["bash", "zsh", "posix", "powershell", "cmd"]) {
        const result = route(command, dialect)
        expect(result?.tool).toBe("git")
        expect(result?.args).toEqual(args)
        expect(Schema.decodeUnknownSync(GitTyped.Parameters)(result!.args)).toEqual(args)
      }
    })
  }

  const remote: [string, object][] = [
    ["gh pr view 42 --json title,state", { action: "command", argv: ["pr", "view", "42", "--json", "title,state"] }],
    ["gh pr list --repo owner/repo --state open", { action: "command", repo: "owner/repo", argv: ["pr", "list", "--state", "open"] }],
    ["gh issue view 42 -R owner/repo", { action: "command", repo: "owner/repo", argv: ["issue", "view", "42"] }],
    ["gh run list --limit 5", { action: "command", argv: ["run", "list", "--limit", "5"] }],
    ['gh search repos "open code" --limit 5', { action: "command", argv: ["search", "repos", "open code", "--limit", "5"] }],
    ["gh api repos/owner/repo/issues", { action: "api", endpoint: "repos/owner/repo/issues", method: "GET" }],
    ["gh auth status", { action: "status" }],
  ]
  for (const [command, args] of remote) {
    test(`routes ${command} through the authoritative GitHub classifier`, () => {
      const result = route(command)
      expect(result?.tool).toBe("github")
      expect(result?.args).toEqual(args)
      expect(() => classify(Schema.decodeUnknownSync(GitHubParameters)(result!.args))).not.toThrow()
    })
  }

  test("never presents a recommendation as executed work or claims authorization", () => {
    const commit = shellGitGuidance(route('git commit -m "fix tests"')!)
    expect(commit.metadata.commandExecuted).toBe(false)
    expect(commit.metadata.recommendedTool).toBe("git")
    expect(commit.output).toContain("was not executed")
    expect(commit.output).toContain("Preview only")
    expect(commit.output).toContain('confirm:"COMMIT"')
    expect(commit.output).toContain("forceShell:true")
    expect(commit.output).toContain("Do not use shell to bypass permission denial")
    const remote = shellGitGuidance(route("gh issue list")!)
    expect(remote.output).toContain('tool({action:"describe",tool:"github"})')
    expect(remote.output).toContain("exact returned contract")
    expect(remote.metadata.commandExecuted).toBe(false)
  })

  test("does not silently expand repository scope for path-sensitive operations", () => {
    for (const command of ["git add src/file.ts", "git add -A", "git add .", "git restore .", "git restore -- src/file.ts", "git diff -- src/file.ts"]) {
      expect(route(command, "bash", nested)).toBeUndefined()
    }
    expect(route("git status", "bash", nested)?.tool).toBe("git")
  })

  const abstain = [
    "echo git status", "git status && git diff", "git status; git diff", "git status | head",
    "git status > out.txt", "git status\ngit diff", "git status # comment", "git diff $(git rev-parse HEAD)",
    "git add *.ts", "git add ../outside", "git add /absolute", "git add C:/absolute",
    "git add -p", "git -C other status", "git fetch", "git pull", "git push",
    "git checkout main", "git rebase main", "git reset --hard HEAD", "git clean -fd", "git commit --amend",
    "git branch new-branch", "git remote add origin example", "git config --get user.name",
    "gh auth token", "gh auth login", "gh pr checkout 42", "gh repo clone owner/repo",
    "gh pr create --body-file body.md", "gh api -H Authorization:token repos/owner/repo",
    "gh api repos/owner/repo/issues -X POST", "gh pr view --json -R owner/repo",
    'gh pr view "${PR}"', 'gh issue view "%ISSUE%"', "GH_TOKEN=secret gh issue list",
    'gh pr view "$(echo 42)"', "cmd /c git status", "& git status", "git status `n",
  ]
  for (const command of abstain) {
    test(`abstains on ${JSON.stringify(command)}`, () => {
      expect(route(command)).toBeUndefined()
    })
  }

  test("abstains on interpreter-specific quoting and oversized source", () => {
    expect(route("git status", "unknown")).toBeUndefined()
    expect(route("git commit -m 'literal words'", "cmd")).toBeUndefined()
    expect(route('git commit -m "' + "x".repeat(9000) + '"')).toBeUndefined()
  })
})