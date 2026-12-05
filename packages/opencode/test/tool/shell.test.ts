import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Layer } from "effect"
import type * as Scope from "effect/Scope"
import os from "os"
import path from "path"
import { Config } from "@/config/config"
import { Shell } from "@opencode-ai/core/shell"
import { ShellTool } from "../../src/tool/shell"
import { nativeIdentity, type Registration } from "@/tool/capability"
import { Filesystem } from "@/util/filesystem"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { SessionID, MessageID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Plugin } from "../../src/plugin"
import { testEffect } from "../lib/effect"
import { Tool } from "@/tool/tool"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceStore } from "@/project/instance-store"
import { BackgroundJob } from "@/background/job"
import { ShellJobs } from "@/background/shell-jobs"
import { Snapshot } from "@/snapshot"
import { brotliDecompressSync } from "node:zlib"

const shellLayer = Layer.mergeAll(
  LayerNode.compile(
    LayerNode.group([
      CrossSpawnSpawner.node,
      FSUtil.node,
      Plugin.node,
      Truncate.node,
      Config.node,
      Agent.node,
      RuntimeFlags.node,
      BackgroundJob.node,
      ShellJobs.node,
      Snapshot.node,
    ]),
  ),
  testInstanceStoreLayer,
)
const it = testEffect(shellLayer)
type ShellTestServices =
  | (typeof shellLayer extends Layer.Layer<infer ROut, infer _E, infer _RIn> ? ROut : never)
  | InstanceStore.Service
  | Scope.Scope

const initShell = Effect.fn("ShellToolTest.init")(function* () {
  const info = yield* ShellTool
  return yield* info.init()
})

const initBash = initShell

const run = Effect.fn("ShellToolTest.run")(function* (
  args: Tool.InferParameters<typeof ShellTool>,
  next: Tool.Context = ctx,
) {
  const bash = yield* initShell()
  return yield* bash.execute(args, next)
})

const runIn = <A, E, R>(directory: string, self: Effect.Effect<A, E, R>) => self.pipe(provideInstance(directory))

const fail = Effect.fn("ShellToolTest.fail")(function* (
  args: Tool.InferParameters<typeof ShellTool>,
  next: Tool.Context = ctx,
) {
  const exit = yield* run(args, next).pipe(Effect.exit)
  if (Exit.isFailure(exit)) {
    const err = Cause.squash(exit.cause)
    return err instanceof Error ? err : new Error(String(err))
  }
  throw new Error("expected command to fail")
})

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

Shell.acceptable.reset()
const quote = (text: string) => `"${text}"`
const squote = (text: string) => `'${text}'`
const projectRoot = path.join(__dirname, "../..")
const bin = quote(process.execPath.replaceAll("\\", "/"))
const bash = (() => {
  const shell = Shell.acceptable()
  if (Shell.name(shell) === "bash") return shell
  return Shell.gitbash()
})()
const shells = (() => {
  if (process.platform !== "win32") {
    const shell = Shell.acceptable()
    return [{ label: Shell.name(shell), shell }]
  }

  const list = [bash, Bun.which("pwsh"), Bun.which("powershell"), process.env.COMSPEC || Bun.which("cmd.exe")]
    .filter((shell): shell is string => Boolean(shell))
    .map((shell) => ({ label: Shell.name(shell), shell }))

  return list.filter(
    (item, i) => list.findIndex((other) => other.shell.toLowerCase() === item.shell.toLowerCase()) === i,
  )
})()
const PS = new Set(["pwsh", "powershell"])
const ps = shells.filter((item) => PS.has(item.label))
const cmdShell = shells.find((item) => item.label === "cmd")

const sh = () => Shell.name(Shell.acceptable())
const evalarg = (text: string) => (sh() === "cmd" ? quote(text) : squote(text))

const fill = (mode: "lines" | "bytes", n: number) => {
  const code =
    mode === "lines"
      ? "console.log(Array.from({length:Number(Bun.argv[1])},(_,i)=>i+1).join(String.fromCharCode(10)))"
      : "process.stdout.write(String.fromCharCode(97).repeat(Number(Bun.argv[1])))"
  const text = `${bin} -e ${evalarg(code)} ${n}`
  if (PS.has(sh())) return `& ${text}`
  return text
}
const glob = (p: string) =>
  process.platform === "win32" ? Filesystem.normalizePathPattern(p) : p.replaceAll("\\", "/")

const forms = (dir: string) => {
  if (process.platform !== "win32") return [dir]
  const full = Filesystem.normalizePath(dir)
  const slash = full.replaceAll("\\", "/")
  const root = slash.replace(/^[A-Za-z]:/, "")
  return Array.from(new Set([full, slash, root, root.toLowerCase()]))
}

const withShell = <A, E, R>(item: { label: string; shell: string }, self: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = item.shell
      Shell.acceptable.reset()
      Shell.preferred.reset()
      return prev
    }),
    () => self,
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.acceptable.reset()
        Shell.preferred.reset()
      }),
  )

const each = (
  name: string,
  fn: (item: { label: string; shell: string }) => Effect.Effect<void, unknown, ShellTestServices>,
) => {
  for (const item of shells) {
    it.live(`${name} [${item.label}]`, () => withShell(item, fn(item)))
  }
}

const capture = (requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">>, stop?: Error) => ({
  ...ctx,
  ask: (req: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">) =>
    Effect.sync(() => {
      requests.push(req)
      if (stop) throw stop
    }),
})

const mustTruncate = (result: {
  metadata: { truncated?: boolean; exit?: number | null } & Record<string, unknown>
  output: string
}) => {
  if (result.metadata.truncated) return
  throw new Error(
    [`shell: ${process.env.SHELL || ""}`, `exit: ${String(result.metadata.exit)}`, "output:", result.output].join("\n"),
  )
}

describe("tool.shell", () => {
  each("Git tool preference is guidance-only, respects availability, and preserves real shell fallback", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
        const registration = (name: "git" | "github"): Registration => ({
          identity: nativeIdentity(name),
          kind: name === "git" ? "native" : "lazy",
          description: "test capability",
          inputSchema: { type: "object" },
          invokeSemantic: () => Effect.die(new Error("routing must not invoke another tool")),
          authorize: () => Effect.void,
          authorityBinding: `native:${name}`,
          classifyWorkspaceMutation: () => false,
          codeCallable: true,
          lifetime: "inline",
        })
        const entries = [registration("git"), registration("github")]
        let captures = 0
        const available: Tool.Context = {
          ...capture(requests),
          permissionRuleset: [{ permission: "*", pattern: "*", action: "allow" }],
          captureCapabilities: () => Effect.sync(() => {
            captures++
            return { generation: "shell-routing-test", entries }
          }),
        }
        const git = yield* run({ command: "git status", timeout: 10000 }, available)
        expect(git.metadata).toMatchObject({ advisory: "git-preferred", commandExecuted: false })
        expect(git.metadata.exit).toBeUndefined()
        const remote = yield* run({ command: "gh pr list" }, available)
        expect(remote.metadata).toMatchObject({ advisory: "github-preferred", commandExecuted: false })
        expect(remote.metadata.exit).toBeUndefined()
        expect(captures).toBe(2)
        expect(requests).toHaveLength(0)
        const forced = yield* run({ command: "git rev-parse --is-inside-work-tree", forceShell: true }, available)
        expect(forced.metadata.exit).toBe(0)
        expect(forced.output).toContain("true")
        expect(captures).toBe(2)
        expect(requests.length).toBeGreaterThan(0)
        const missing = yield* run({ command: "git rev-parse --is-inside-work-tree" }, {
          ...available,
          captureCapabilities: () => Effect.succeed({ generation: "no-git", entries: [] }),
        })
        expect(missing.metadata.exit).toBe(0)
        const denied = yield* run({ command: "git rev-parse --is-inside-work-tree" }, {
          ...available,
          permissionRuleset: [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "git", pattern: "*", action: "deny" },
          ],
        })
        expect(denied.metadata.exit).toBe(0)
        const compound = yield* run({ command: "git rev-parse --is-inside-work-tree | " + (PS.has(sh()) ? "Write-Output" : sh() === "cmd" ? "findstr true" : "cat") }, available)
        expect(compound.metadata.advisory).toBeUndefined()
        expect(compound.metadata.exit).toBe(0)
      }),
    ),
  )

  each("Docker tool preference is advisory and never executes a daemon operation in this test", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
        const registration: Registration = {
          identity: nativeIdentity("docker"),
          kind: "lazy",
          description: "test Docker capability",
          inputSchema: { type: "object" },
          invokeSemantic: () => Effect.die(new Error("routing must not invoke Docker")),
          authorize: () => Effect.void,
          authorityBinding: "native:docker",
          classifyWorkspaceMutation: () => false,
          codeCallable: true,
          lifetime: "inline",
        }
        const deniedShell = new Error("fixture blocks actual shell execution")
        const available: Tool.Context = {
          ...capture(requests, deniedShell),
          permissionRuleset: [{ permission: "*", pattern: "*", action: "allow" }],
          captureCapabilities: () => Effect.succeed({ generation: "docker-routing-test", entries: [registration] }),
        }
        const result = yield* run({ command: "docker compose ps" }, available)
        expect(result.metadata).toMatchObject({ advisory: "docker-preferred", commandExecuted: false })
        expect(result.metadata.exit).toBeUndefined()
        expect(requests).toHaveLength(0)
        const denied = {
          ...available,
          permissionRuleset: [
            { permission: "*", pattern: "*", action: "allow" as const },
            { permission: "docker", pattern: "*", action: "deny" as const },
          ],
        }
        const missing = {
          ...available,
          captureCapabilities: () => Effect.succeed({ generation: "no-docker", entries: [] }),
        }
        for (const context of [denied, missing]) {
          const blocked = yield* fail({ command: "docker compose ps" }, context)
          expect(blocked.message).toContain(deniedShell.message)
        }
        const forced = yield* fail({ command: "docker compose ps", forceShell: true }, available)
        expect(forced.message).toContain(deniedShell.message)
        expect(requests.length).toBeGreaterThan(0)
      }),
    ),
  )

  each("basic", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({
          command: "echo test",
        })
        expect(result.metadata.exit).toBe(0)
        expect(result.metadata.output).toContain("test")
      }),
    ),
  )

  each("inherits the owned Git EOL policy while preserving explicit git -c precedence", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const resolved = yield* run({ command: "git config --get core.autocrlf" })
        expect(resolved.metadata.exit).toBe(0)
        expect(resolved.output.trim()).toBe("false")

        const override = yield* run({ command: "git -c core.autocrlf=true config --get core.autocrlf" })
        expect(override.metadata.exit).toBe(0)
        expect(override.output.trim()).toBe("true")
      }),
    ),
  )

  each("handles intentional multiline shell programs without silent partial execution", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const label = sh()
        const command = label === "powershell" || label === "pwsh"
          ? "Write-Output 'line-one'\nWrite-Output 'line-two'"
          : label === "cmd"
            ? "echo line-one\necho line-two"
            : "printf 'line-one\\n'\nprintf 'line-two\\n'"
        if (label === "cmd") {
          const error = yield* fail({ command })
          expect(error.message).toContain("Cannot execute a multiline cmd.exe program")
          return
        }
        const result = yield* run({ command })
        expect(result.metadata.exit).toBe(0)
        expect(result.output).toContain("line-one")
        expect(result.output).toContain("line-two")
      }),
    ),
  )

  if (cmdShell) {
    it.live("rejects cmd expansion of an inherited environment value beyond cmd's limit", () =>
      withShell(
        cmdShell,
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const key = "OPENFORK_CMD_ENV_LIMIT_INTEGRATION"
            const previous = process.env[key]
            process.env[key] = "x".repeat(Shell.CMD_INHERITED_ENV_LIMIT + 1)
            return { key, previous }
          }),
          ({ key }) =>
            runIn(
              projectRoot,
              Effect.gen(function* () {
                const error = yield* fail({
                  command: `if "%${key}%"=="" (echo SILENT-WRONG-BRANCH) else (echo expected)`,
                })
                expect(error.message).toContain("Cannot execute this cmd.exe script faithfully")
                expect(error.message).toContain(key)
              }),
            ),
          ({ key, previous }) =>
            Effect.sync(() => {
              if (previous === undefined) delete process.env[key]
              else process.env[key] = previous
            }),
        ),
      ),
    )
  }

  it.live("falls back from terminal-only configured shell", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped({ config: { shell: "fish" } })
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const bash = yield* initBash()
          const fallback = Shell.name(Shell.acceptable("fish"))
          expect(fallback).not.toBe("fish")
          expect(bash.description).toContain(fallback)
          expect(bash.description).toContain("shell SCRIPT STRING, not an argv array")
          expect(bash.description).toContain("Every tool call starts a fresh shell process")

          const result = yield* bash.execute(
            {
              command: "echo fallback",
            },
            ctx,
          )
          expect(result.metadata.exit).toBe(0)
          expect(result.output).toContain("fallback")
        }),
      )
    }),
  )

  for (const item of ps) {
    it.live(`rejects expanding Bash heredocs before requesting permission [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
            const error = yield* fail(
              { command: "python - <<PY\nprint('$HOME')\nPY" },
              capture(requests),
            )
            expect(error.message).toContain("Cannot execute an unquoted Bash heredoc")
            expect(requests).toHaveLength(0)
          }),
        ),
      ),
    )
  }

  for (const item of ps) {
    it.live(`rejects quoted Bash heredocs rather than newline-normalizing LF bytes [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
            const body = "alpha\nβeta ☃\n"
            const command = `${bin} test/fixture/shell-stdin-sentinel.ts - <<'EOF'\n${body}EOF`
            const error = yield* fail({ command }, capture(requests))
            expect(error.message).toContain("Cannot safely translate a quoted Bash heredoc through PowerShell")
            expect(requests).toHaveLength(0)
          }),
        ),
      ),
    )
  }

  for (const item of ps) {
    it.live(`rejects quoted Bash heredocs even when authored with CRLF [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const body = "alpha\r\nβeta ☃\r\n$HOME\r\n"
            const command = `${bin} test/fixture/shell-stdin-sentinel.ts - <<'EOF'\r\n${body}EOF\r\n`
            const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
            const error = yield* fail({ command }, capture(requests))
            expect(error.message).toContain("Cannot safely translate a quoted Bash heredoc through PowerShell")
            expect(requests).toHaveLength(0)
          }),
        ),
      ),
    )
  }

  for (const item of ps) {
    it.live(`transports oversized Windows PowerShell source without exposing transport environment [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const command = [
              `#${"x".repeat(Shell.POWERSHELL_INLINE_SCRIPT_LIMIT + 5_000)}`,
              "Write-Output 'large-powershell-ok'",
              `Write-Output ([bool](Get-ChildItem Env:${Shell.POWERSHELL_SCRIPT_SOURCE_ENV_PREFIX}* -ErrorAction SilentlyContinue))`,
            ].join("\n")
            const result = yield* run({ command })
            expect(result.metadata.exit).toBe(0)
            expect(result.output.trim().replaceAll("\r\n", "\n")).toBe("large-powershell-ok\nFalse")
          }),
        ),
      ),
    )

    it.live(`rejects NUL PowerShell source before requesting permission [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
            const error = yield* fail({ command: "Write-Output before\0after" }, capture(requests))
            expect(error.message).toContain("NUL bytes")
            expect(requests).toHaveLength(0)
          }),
        ),
      ),
    )
  }

  for (const item of shells) {
    it.live(`preserves quote-sensitive native argv with the shell-specific safe form [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const command =
              item.label === "powershell"
                ? `& ${bin} --% test/fixture/shell-argv-sentinel.ts "a b" "say \\"hi\\"" "C:\\path\\tail\\\\" "$HOME" "snowman-☃" "" "semi;pipe|amp&redir>" "percent%literal%" "caret^bang!"`
                : item.label === "pwsh"
                  ? `& ${bin} 'test/fixture/shell-argv-sentinel.ts' 'a b' 'say "hi"' 'C:\\path\\tail\\' '$HOME' '雪☃' '' 'semi;pipe|amp&redir>' 'percent%literal%' 'caret^bang!'`
                  : item.label === "cmd"
                    ? `node test/fixture/shell-argv-sentinel.ts "a b" "say \\"hi\\"" C:\\path\\tail\\ "$HOME" "snowman-☃" "" "semi;pipe|amp&redir>" "percent-literal" "caret^bang!"`
                    : `${bin} 'test/fixture/shell-argv-sentinel.ts' 'a b' 'say "hi"' 'C:\\path\\tail\\' '$HOME' '雪☃' '' 'semi;pipe|amp&redir>' 'percent%literal%' 'caret^bang!'`
            const result = yield* run({ command })
            expect(result.metadata.exit).toBe(0)
            expect(JSON.parse(result.output.trim())).toEqual([
              "a b",
              'say "hi"',
              "C:\\path\\tail\\",
              "$HOME",
              item.label === "powershell" || item.label === "cmd" ? "snowman-☃" : "雪☃",
              "",
              "semi;pipe|amp&redir>",
              item.label === "cmd" ? "percent-literal" : "percent%literal%",
              "caret^bang!",
            ])
          }),
        ),
      ),
    )
  }

  for (const item of ps) {
    it.live(`preserves quote-sensitive native argv through large PowerShell environment transport [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const native =
              item.label === "powershell"
                ? `& ${bin} --% test/fixture/shell-argv-sentinel.ts "a b" "say \\"hi\\"" "C:\\path\\tail\\\\" "$HOME" "snowman-☃" "" "semi;pipe|amp&redir>" "percent%literal%" "caret^bang!"`
                : `& ${bin} 'test/fixture/shell-argv-sentinel.ts' 'a b' 'say "hi"' 'C:\\path\\tail\\' '$HOME' '雪☃' '' 'semi;pipe|amp&redir>' 'percent%literal%' 'caret^bang!'`
            const command = `#${"x".repeat(Shell.POWERSHELL_INLINE_SCRIPT_LIMIT + 5_000)}\n${native}`
            const result = yield* run({ command })
            expect(result.metadata.exit).toBe(0)
            expect(JSON.parse(result.output.trim())).toEqual([
              "a b",
              'say "hi"',
              "C:\\path\\tail\\",
              "$HOME",
              item.label === "powershell" ? "snowman-☃" : "雪☃",
              "",
              "semi;pipe|amp&redir>",
              "percent%literal%",
              "caret^bang!",
            ])
          }),
        ),
      ),
    )
  }

  const gitBash = shells.find((item) => item.label === "bash")
  if (process.platform === "win32" && gitBash) {
    it.live("Git Bash preserves literal Windows-path data while accepting forward-slash path operands", () =>
      withShell(
        gitBash,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const literal = "C:\\Users\\Name\\Folder With Space\\tail\\"
            const argv = yield* run({
              command: `${bin} 'test/fixture/shell-argv-sentinel.ts' '${literal}' 'C:/Users/Name/Folder With Space/tail'`,
            })
            expect(argv.metadata.exit).toBe(0)
            expect(JSON.parse(argv.output.trim())).toEqual([
              literal,
              "C:/Users/Name/Folder With Space/tail",
            ])

            const msys = yield* run({ command: "test -d /c/Windows && printf 'msys-ok'" })
            expect(msys.metadata.exit).toBe(0)
            expect(msys.output.trim()).toBe("msys-ok")
          }),
        ),
      ),
    )

    it.live("Git Bash preserves quoted-heredoc bytes with quotes, dollars, and doubled backslashes", () =>
      withShell(
        gitBash,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const body = "alpha \'single\' `backtick` $HOME a\\\\b\nβeta ☃\n"
            const command = `${bin} test/fixture/shell-stdin-sentinel.ts - <<'EOF'\n${body}EOF`
            const result = yield* run({ command })
            expect(result.metadata.exit).toBe(0)
            expect(result.output.trim()).toBe(Buffer.from(body, "utf8").toString("hex"))
          }),
        ),
      ),
    )


    it.live("Git Bash transports command strings beyond the old ~8 KiB argv boundary without corruption", () =>
      withShell(
        gitBash,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const size = 10_000
            const command = `X=${"x".repeat(size)}; printf '%s' "\${#X}"`
            const result = yield* run({ command })
            expect(result.metadata.exit).toBe(0)
            expect(result.output.trim()).toBe(String(size))
          }),
        ),
      ),
    )

    it.live("Git Bash environment transport preserves path-looking source and restores transport environment", () =>
      withShell(
        gitBash,
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const before = process.env.MSYS2_ENV_CONV_EXCL
            process.env.MSYS2_ENV_CONV_EXCL = "KEEP_ME"
            return before
          }),
          () =>
            runIn(
              projectRoot,
              Effect.gen(function* () {
                const sourceRef = `\${${Shell.MSYS_SCRIPT_SOURCE_ENV}-unset}`
                const result = yield* run({
                  command: `printf '%s|%s|%s' "${sourceRef}" "\${MSYS2_ENV_CONV_EXCL-unset}" '/foo:/bar'`,
                })
                expect(result.metadata.exit).toBe(0)
                expect(result.output.trim()).toBe("unset|KEEP_ME|/foo:/bar")
              }),
            ),
          (before) =>
            Effect.sync(() => {
              if (before === undefined) delete process.env.MSYS2_ENV_CONV_EXCL
              else process.env.MSYS2_ENV_CONV_EXCL = before
            }),
        ),
      ),
    )

    it.live("Git Bash environment transport remains correct well above the old argv boundary", () =>
      withShell(
        gitBash,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const size = 25_000
            const command = `X=${"x".repeat(size)}; printf '%s' "\${#X}"`
            const result = yield* run({ command })
            expect(result.metadata.exit).toBe(0)
            expect(result.output.trim()).toBe(String(size))
          }),
        ),
      ),
    )
  }

  each("starts every invocation from fresh shell process state", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const label = sh()
        const set =
          label === "powershell" || label === "pwsh"
            ? "$env:OPENFORK_SHELL_STATE='leaked'"
            : label === "cmd"
              ? "set OPENFORK_SHELL_STATE=leaked"
              : "export OPENFORK_SHELL_STATE=leaked"
        const read =
          label === "powershell" || label === "pwsh"
            ? "if ($env:OPENFORK_SHELL_STATE) { Write-Output $env:OPENFORK_SHELL_STATE } else { Write-Output clean }"
            : label === "cmd"
              ? 'if defined OPENFORK_SHELL_STATE (echo %OPENFORK_SHELL_STATE%) else (echo clean)'
              : 'printf "%s\\n" "${OPENFORK_SHELL_STATE:-clean}"'

        const first = yield* run({ command: set })
        expect(first.metadata.exit).toBe(0)
        const second = yield* run({ command: read })
        expect(second.metadata.exit).toBe(0)
        expect(second.output.trim()).toBe("clean")
      }),
    ),
  )
})

describe("tool.shell permissions", () => {
  each("asks for bash permission with correct pattern", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "echo hello",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].permission).toBe("bash")
          expect(requests[0].patterns).toContain("echo hello")
        }),
      )
    }),
  )

  each("asks for bash permission with multiple commands", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "echo foo && echo bar",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].permission).toBe("bash")
          expect(requests[0].patterns).toContain("echo foo")
          expect(requests[0].patterns).toContain("echo bar")
        }),
      )
    }),
  )

  for (const item of ps) {
    it.live(`parses PowerShell conditionals for permission prompts [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
            yield* run(
              {
                command: "Write-Host foo; if ($?) { Write-Host bar }",
              },
              capture(requests),
            )
            const bashReq = requests.find((r) => r.permission === "bash")
            expect(bashReq).toBeDefined()
            expect(bashReq!.patterns).toContain("Write-Host foo")
            expect(bashReq!.patterns).toContain("Write-Host bar")
            expect(bashReq!.always).toContain("Write-Host *")
          }),
        ),
      ),
    )
  }

  for (const item of ps) {
    it.live(`uses PowerShell cmdlet prefixes for always-allow prompts [${item.label}]`, () =>
      withShell(
        item,
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* runIn(
            tmp,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "Remove-Item -Recurse tmp",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(bashReq).toBeDefined()
              expect(bashReq!.always).toContain("Remove-Item *")
              expect(bashReq!.always).not.toContain("Remove-Item -Recurse *")
            }),
          )
        }),
      ),
    )
  }

  each("asks for external_directory permission for wildcard external paths", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const err = new Error("stop after permission")
        const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
        const file = process.platform === "win32" ? `${process.env.WINDIR!.replaceAll("\\", "/")}/*` : "/etc/*"
        const want = process.platform === "win32" ? glob(path.join(process.env.WINDIR!, "*")) : "/etc/*"
        expect(
          yield* fail(
            {
              command: `cat ${file}`,
            },
            capture(requests, err),
          ),
        ).toMatchObject({ message: err.message })
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq).toBeDefined()
        expect(extDirReq!.patterns).toContain(want)
      }),
    ),
  )

  if (process.platform === "win32") {
    if (bash) {
      it.live("asks for nested bash command permissions [bash]", () =>
        withShell(
          { label: "bash", shell: bash },
          Effect.gen(function* () {
            const outerTmp = yield* tmpdirScoped()
            yield* Effect.promise(() => Bun.write(path.join(outerTmp, "outside.txt"), "x"))
            yield* runIn(
              projectRoot,
              Effect.gen(function* () {
                const file = path.join(outerTmp, "outside.txt").replaceAll("\\", "/")
                const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
                yield* run(
                  {
                    command: `echo $(cat "${file}")`,
                  },
                  capture(requests),
                )
                const extDirReq = requests.find((r) => r.permission === "external_directory")
                const bashReq = requests.find((r) => r.permission === "bash")
                expect(extDirReq).toBeDefined()
                expect(extDirReq!.patterns).toContain(glob(path.join(outerTmp, "*")))
                expect(bashReq).toBeDefined()
                expect(bashReq!.patterns).toContain(`cat "${file}"`)
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell paths after switches [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: `Copy-Item -PassThru "${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini" ./out`,
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for nested PowerShell command permissions [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              const file = `${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini`
              yield* run(
                {
                  command: `Write-Output $(Get-Content ${file})`,
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
              expect(bashReq).toBeDefined()
              expect(bashReq!.patterns).toContain(`Get-Content ${file}`)
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for drive-relative PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.gen(function* () {
            const tmp = yield* tmpdirScoped()
            yield* runIn(
              tmp,
              Effect.gen(function* () {
                const err = new Error("stop after permission")
                const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
                expect(
                  yield* fail(
                    {
                      command: 'Get-Content "C:../outside.txt"',
                    },
                    capture(requests, err),
                  ),
                ).toMatchObject({ message: err.message })
                expect(requests[0]?.permission).toBe("external_directory")
                if (requests[0]?.permission !== "external_directory") return
                expect(requests[0].patterns).toContain(glob(path.join(path.dirname(tmp), "*")))
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $HOME PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: 'Get-Content "$HOME/.ssh/config"',
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(glob(path.join(os.homedir(), ".ssh", "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $PWD PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.gen(function* () {
            const tmp = yield* tmpdirScoped()
            yield* runIn(
              tmp,
              Effect.gen(function* () {
                const err = new Error("stop after permission")
                const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
                expect(
                  yield* fail(
                    {
                      command: 'Get-Content "$PWD/../outside.txt"',
                    },
                    capture(requests, err),
                  ),
                ).toMatchObject({ message: err.message })
                expect(requests[0]?.permission).toBe("external_directory")
                if (requests[0]?.permission !== "external_directory") return
                expect(requests[0].patterns).toContain(glob(path.join(path.dirname(tmp), "*")))
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $PSHOME PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: 'Get-Content "$PSHOME/outside.txt"',
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(glob(path.join(path.dirname(item.shell), "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for missing PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.acquireUseRelease(
            Effect.sync(() => {
              const key = "OPENCODE_TEST_MISSING"
              const prev = process.env[key]
              delete process.env[key]
              return { key, prev }
            }),
            ({ key }) =>
              runIn(
                projectRoot,
                Effect.gen(function* () {
                  const err = new Error("stop after permission")
                  const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
                  const root = path.parse(process.env.WINDIR!).root.replace(/[\\/]+$/, "")
                  expect(
                    yield* fail(
                      {
                        command: `Get-Content -Path "${root}$env:${key}\\Windows\\win.ini"`,
                      },
                      capture(requests, err),
                    ),
                  ).toMatchObject({ message: err.message })
                  const extDirReq = requests.find((r) => r.permission === "external_directory")
                  expect(extDirReq).toBeDefined()
                  expect(extDirReq!.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
                }),
              ),
            ({ key, prev }) =>
              Effect.sync(() => {
                if (prev === undefined) delete process.env[key]
                else process.env[key] = prev
              }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Get-Content $env:WINDIR/win.ini",
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell FileSystem paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: `Get-Content -Path FileSystem::${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini`,
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for braced PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "Get-Content ${env:WINDIR}/win.ini",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`treats Set-Location like cd for permissions [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Set-Location C:/Windows",
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
              expect(bashReq).toBeUndefined()
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`does not add nested PowerShell expressions to permission prompts [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Write-Output ('a' * 3)",
                },
                capture(requests),
              )
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(bashReq).toBeDefined()
              expect(bashReq!.patterns).not.toContain("a * 3")
              expect(bashReq!.always).not.toContain("a *")
            }),
          ),
        ),
      )
    }
  }

  if (process.platform === "win32" && cmdShell) {
    it.live("asks for external_directory permission for cmd file commands [cmd]", () =>
      withShell(
        cmdShell,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
            yield* run(
              {
                command: `TYPE "${path.join(process.env.WINDIR!, "win.ini")}"`,
              },
              capture(requests),
            )
            const extDirReq = requests.find((r) => r.permission === "external_directory")
            expect(extDirReq).toBeDefined()
            expect(extDirReq!.patterns).toContain(Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")))
          }),
        ),
      ),
    )
  }

  each("asks for external_directory permission when cd to parent", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          expect(
            yield* fail(
              {
                command: "cd ../",
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "external_directory")
          expect(extDirReq).toBeDefined()
        }),
      )
    }),
  )

  each("asks for external_directory permission when workdir is outside project", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          expect(
            yield* fail(
              {
                command: "echo ok",
                workdir: os.tmpdir(),
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "external_directory")
          expect(extDirReq).toBeDefined()
          expect(extDirReq!.patterns).toContain(glob(path.join(os.tmpdir(), "*")))
        }),
      )
    }),
  )

  if (process.platform === "win32") {
    it.live("normalizes external_directory workdir variants on Windows", () =>
      Effect.gen(function* () {
        const err = new Error("stop after permission")
        const outerTmp = yield* tmpdirScoped()
        const tmp = yield* tmpdirScoped()
        yield* runIn(
          tmp,
          Effect.gen(function* () {
            const want = Filesystem.normalizePathPattern(path.join(outerTmp, "*"))

            for (const dir of forms(outerTmp)) {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "echo ok",
                    workdir: dir,
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })

              const extDirReq = requests.find((r) => r.permission === "external_directory")
              expect({ dir, patterns: extDirReq?.patterns, always: extDirReq?.always }).toEqual({
                dir,
                patterns: [want],
                always: [want],
              })
            }
          }),
        )
      }),
    )

    if (bash) {
      it.live("uses Git Bash /tmp semantics for external workdir", () =>
        withShell(
          { label: "bash", shell: bash },
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              const want = glob(path.join(os.tmpdir(), "*"))
              expect(
                yield* fail(
                  {
                    command: "echo ok",
                    workdir: "/tmp",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]).toMatchObject({
                permission: "external_directory",
                patterns: [want],
                always: [want],
              })
            }),
          ),
        ),
      )

      it.live("uses Git Bash /tmp semantics for external file paths", () =>
        withShell(
          { label: "bash", shell: bash },
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              const want = glob(path.join(os.tmpdir(), "*"))
              expect(
                yield* fail(
                  {
                    command: "cat /tmp/opencode-does-not-exist",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]).toMatchObject({
                permission: "external_directory",
                patterns: [want],
                always: [want],
              })
            }),
          ),
        ),
      )
    }
  }

  each("asks for external_directory permission when file arg is outside project", () =>
    Effect.gen(function* () {
      const outerTmp = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(outerTmp, "outside.txt"), "x"))
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          const filepath = path.join(outerTmp, "outside.txt")
          expect(
            yield* fail(
              {
                command: `cat ${filepath}`,
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "external_directory")
          const expected = glob(path.join(outerTmp, "*"))
          expect(extDirReq).toBeDefined()
          expect(extDirReq!.patterns).toContain(expected)
          expect(extDirReq!.always).toContain(expected)
          expect(extDirReq!.metadata).toMatchObject({
            command: `cat ${filepath}`,
            directories: [outerTmp],
            patterns: [expected],
          })
        }),
      )
    }),
  )

  each("does not ask for external_directory permission when rm inside project", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(tmp, "tmpfile"), "x"))
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: `rm -rf ${path.join(tmp, "nested")}`,
            },
            capture(requests),
          )
          const extDirReq = requests.find((r) => r.permission === "external_directory")
          expect(extDirReq).toBeUndefined()
        }),
      )
    }),
  )

  each("includes always patterns for auto-approval", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "git log --oneline -5",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].always.length).toBeGreaterThan(0)
          expect(requests[0].always.some((item) => item.endsWith("*"))).toBe(true)
        }),
      )
    }),
  )

  each("does not ask for bash permission when command is cd only", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "cd .",
            },
            capture(requests),
          )
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq).toBeUndefined()
        }),
      )
    }),
  )

  each("matches redirects in permission pattern", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          expect(yield* fail({ command: "echo test > output.txt" }, capture(requests, err))).toMatchObject({
            message: err.message,
          })
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq).toBeDefined()
          expect(bashReq!.patterns).toContain("echo test > output.txt")
        }),
      )
    }),
  )

  each("always pattern has space before wildcard to not include different commands", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run({ command: "ls -la" }, capture(requests))
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq).toBeDefined()
          expect(bashReq!.always[0]).toBe("ls *")
        }),
      )
    }),
  )
})

describe("tool.shell abort", () => {
  it.live(
    "preserves output when aborted",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const controller = new AbortController()
          const collected: string[] = []
          const res = yield* run(
            {
              command: `echo before && sleep 30`,
            },
            {
              ...ctx,
              abort: controller.signal,
              metadata: (input) =>
                Effect.sync(() => {
                  const output = (input.metadata as { output?: string })?.output
                  if (output && output.includes("before") && !controller.signal.aborted) {
                    collected.push(output)
                    controller.abort()
                  }
                }),
            },
          )
          expect(res.output).toContain("before")
          expect(res.output).toContain("User aborted the command")
          expect(collected.length).toBeGreaterThan(0)
        }),
      ),
    15_000,
  )

  it.live(
    "terminates command on timeout",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const result = yield* run({
            command: `sleep 60`,
            timeout: 500,
          })
          expect(result.output).toContain("shell tool terminated command after exceeding timeout")
          expect(result.output).toContain("retry with a larger timeout value in milliseconds")
        }),
      ),
    15_000,
  )

  it.live(
    "uses RuntimeFlags bashDefaultTimeoutMs when timeout is omitted",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const tool = yield* initShell()
          expect(tool.description).toContain("commands will time out after 500ms")
          const result = yield* tool.execute(
            {
              command: `sleep 60`,
            },
            ctx,
          )
          expect(result.output).toContain("exceeding timeout 500 ms")
        }),
      ).pipe(Effect.provide(RuntimeFlags.layer({ bashDefaultTimeoutMs: 500 }))),
    15_000,
  )

  if (process.platform !== "win32") {
    it.live("captures stderr in output", () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const result = yield* run({
            command: `echo stdout_msg && echo stderr_msg >&2`,
          })
          expect(result.output).toContain("stdout_msg")
          expect(result.output).toContain("stderr_msg")
          expect(result.metadata.exit).toBe(0)
        }),
      ),
    )
  }

  it.live("returns non-zero exit code", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({
          command: `exit 42`,
        })
        expect(result.metadata.exit).toBe(42)
      }),
    ),
  )

  it.live("streams metadata updates progressively", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const updates: string[] = []
        const result = yield* run(
          {
            command: `echo first && sleep 0.1 && echo second`,
          },
          {
            ...ctx,
            metadata: (input) =>
              Effect.sync(() => {
                const output = (input.metadata as { output?: string })?.output
                if (output) updates.push(output)
              }),
          },
        )
        expect(result.output).toContain("first")
        expect(result.output).toContain("second")
        expect(updates.length).toBeGreaterThan(1)
      }),
    ),
  )
})

describe("tool.shell truncation", () => {
  it.live("truncates output exceeding line limit", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const lineCount = Truncate.MAX_LINES + 500
        const result = yield* run({
          command: fill("lines", lineCount),
        })
        mustTruncate(result)
        expect(result.output).toContain("shell output truncated")
        expect(result.output).toContain("Full output saved to ")
        expect(result.output.startsWith("1\n")).toBe(true)
        expect(result.output.trimEnd()).toEndWith(String(lineCount))
        expect(result.output.split("\n").length).toBeLessThanOrEqual(Truncate.MAX_LINES)
      }),
    ),
  )

  it.live("truncates output exceeding byte limit", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const byteCount = Truncate.MAX_BYTES + 10000
        const result = yield* run({
          command: fill("bytes", byteCount),
        })
        mustTruncate(result)
        expect(result.output).toContain("shell output truncated")
        expect(result.output).toContain("Full output saved to ")
        expect(Buffer.byteLength(result.output, "utf-8")).toBeLessThanOrEqual(Truncate.MAX_BYTES)
      }),
    ),
  )

  it.live("does not truncate small output", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({
          command: fill("lines", 1),
        })
        expect((result.metadata as { truncated?: boolean }).truncated).toBe(false)
        expect(result.output).toContain("1")
      }),
    ),
  )

  it.live("full output is saved to file when truncated", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const lineCount = Truncate.MAX_LINES + 100
        const result = yield* run({
          command: fill("lines", lineCount),
        })
        mustTruncate(result)

        const filepath = (result.metadata as { outputPath?: string }).outputPath
        expect(filepath).toBeTruthy()

        const compressed = yield* (yield* FSUtil.Service).readFile(filepath!)
        const saved = brotliDecompressSync(compressed as unknown as Buffer).toString("utf-8")
        const lines = saved.trim().split(/\r?\n/)
        expect(lines.length).toBe(lineCount)
        expect(lines[0]).toBe("1")
        expect(lines[lineCount - 1]).toBe(String(lineCount))
      }),
    ),
  )
})
