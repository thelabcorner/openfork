import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { AppProcess, AppProcessError } from "@opencode-ai/core/process"
import { GitTyped } from "@/git/typed"

type Step = { stdout?: string; stderr?: string; exit?: number; truncated?: boolean; fail?: boolean }
function execute(input: GitTyped.Input, steps: Step[]) {
  const calls: string[][] = []
  const queue = [...steps]
  const layer = Layer.mock(AppProcess.Service, {
    run: (command) => {
      if (command._tag !== "StandardCommand") throw new Error("expected direct git argv")
      calls.push([...command.args])
      const step = queue.shift()
      if (!step) throw new Error("unexpected Git invocation")
      if (step.fail) return Effect.fail(new AppProcessError({ command: "git", cause: new Error("unavailable") }))
      return Effect.succeed({
        command: "git",
        exitCode: step.exit ?? 0,
        stdout: Buffer.from(step.stdout ?? ""),
        stderr: Buffer.from(step.stderr ?? ""),
        stdoutTruncated: step.truncated ?? false,
        stderrTruncated: false,
      })
    },
  })
  return Effect.runPromise(Effect.gen(function* () {
    const app = yield* AppProcess.Service
    return yield* GitTyped.execute(app, input, "/repo")
  }).pipe(Effect.provide(layer))).then((result) => ({ result, calls }))
}

describe("typed Git receipts", () => {
  test("the read-only fallback admits known inspection forms but refuses write forms and option injection", () => {
    for (const argv of [
      ["status", "-sb"], ["diff", "--name-only"], ["log", "-n", "10"],
      ["show", "HEAD:file.ts"], ["branch", "--list", "feature-*"], ["branch", "--show-current"],
      ["remote", "-v"], ["remote", "get-url", "origin"], ["config", "--local", "--get", "user.name"],
      ["grep", "-c", "needle"], ["ls-files", "-m"], ["for-each-ref", "--format=%(refname)"],
    ]) {
      expect(() => GitTyped.validateInput({ mode: "shell", argv })).not.toThrow()
    }
    for (const argv of [
      ["branch", "new-branch"], ["branch", "--set-upstream-to=origin/main"],
      ["remote", "add", "origin", "example"], ["remote", "set-url", "origin", "example"],
      ["config", "user.name", "changed"], ["config", "--add", "user.name", "changed"],
      ["config", "--file=outside", "--get", "user.name"],
      ["diff", "--output=out.txt"], ["diff", "--out=out.txt"], ["diff", "--ext-diff"],
      ["diff", "--no-index", "a", "b"], ["log", "--output", "out.txt"],
      ["show", "--textconv", "HEAD"], ["cat-file", "--filters", "HEAD:file.ts"],
      ["grep", "--open-files-in-pager=program", "needle"], ["status", "-C", "other"],
    ]) {
      expect(() => GitTyped.validateInput({ mode: "shell", argv })).toThrow("read-only")
    }
    for (const mode of ["diff", "log", "show"] as const) {
      expect(() => GitTyped.validateInput({ mode, ref: "--output=out.txt" })).toThrow("not an option")
    }
  })
  test("partial porcelain preserves columns and never counts a cut record as complete", async () => {
    const { result } = await execute({ mode: "status" }, [{ stdout: " M a.txt\n?? partial", truncated: true }])
    expect(result.metadata).toMatchObject({ ok: true, truncated: true, changed: true })
    expect(result.output).toContain("<entry> M a.txt</entry>")
    expect(result.output).not.toContain("<entry>?? partial</entry>")
    expect(result.output).toContain("incomplete")
  })
  test("failed status cannot assert a clean tree", async () => {
    const { result } = await execute({ mode: "status" }, [{ exit: 128 }])
    expect(result.metadata).toMatchObject({ ok: false, exitCode: 128 })
    expect(result.output).not.toContain('clean="true"')
    expect(result.output).toContain("unavailable")
  })
  test("failed diff cannot masquerade as an empty diff", async () => {
    const { result } = await execute({ mode: "diff", ref: "missing" }, [{ exit: 128 }])
    expect(result.metadata.ok).toBe(false)
    expect(result.output).not.toContain("(no diff)")
    expect(result.output).toContain("exit 128")
  })
  test("summary does not convert failed status and branch probes into clean and detached assertions", async () => {
    const { result } = await execute({ mode: "summary" }, [{ exit: 128 }, { exit: 128 }, { exit: 128 }])
    expect(result.metadata.ok).toBe(false)
    expect(result.output).not.toContain("<clean />")
    expect(result.output).not.toContain("(detached HEAD)")
    expect(result.output).not.toContain("<none />")
  })
  test("successful staging remains successful when post-mutation status cannot be obtained", async () => {
    const { result } = await execute({ mode: "stage", paths: ["a.txt"] }, [{}, { fail: true }])
    expect(result.metadata).toMatchObject({ ok: true, changed: true, verification: "unavailable" })
    expect(result.output).toContain("<staged")
    expect(result.output).toContain("Do not repeat")
  })
  test("restore refuses an inconclusive conflict check before mutation", async () => {
    await expect(execute({ mode: "restore", paths: ["a.txt"], confirm: "RESTORE_WORKTREE" }, [{ exit: 128 }])).rejects.toThrow("conflict check")
  })
})