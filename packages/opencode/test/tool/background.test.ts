import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit } from "effect"
import { afterEach, describe, expect, test } from "bun:test"
import * as nodeFs from "node:fs/promises"
import path from "path"
import type { Tool } from "../../src/tool/tool"
import { Shell } from "@opencode-ai/core/shell"
import { ToolRegistry } from "@/tool/registry"
import { BackgroundTool } from "../../src/tool/background"
import { disposeAllInstances } from "../fixture/fixture"
import { SessionID, MessageID } from "../../src/session/schema"
import { testEffect, pollWithTimeout } from "../lib/effect"
import { TRUNCATION_DIR } from "../../src/tool/truncation-dir"
import { shouldPublishMonitorStream } from "@/background/shell-job"
import type { SessionPrompt } from "@/session/prompt"

const baseCtx: Omit<Tool.Context, "ask" | "extra"> = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
}

afterEach(async () => {
  await disposeAllInstances()
})

const it = testEffect(LayerNode.compile(LayerNode.group([ToolRegistry.node])))

test("monitor stream policy publishes stdout and suppresses stderr", () => {
  expect(shouldPublishMonitorStream("stdout")).toBe(true)
  expect(shouldPublishMonitorStream("stderr")).toBe(false)
})

type Ask = Omit<PermissionV1.Request, "id" | "sessionID" | "tool">
type PromptCall = {
  sessionID: string
  agent: string | undefined
  parts: { type: string; synthetic: boolean; text: string }[]
  provenance?: SessionPrompt.HostPromptProvenance
}

const harness = (extra: Record<string, unknown> = {}) => {
  const asks: Ask[] = []
  const prompts: PromptCall[] = []
  const promptOps = {
    cancel: () => Effect.void,
    resolvePromptParts: () => Effect.succeed([] as never[]),
    prompt: (input: {
      sessionID: SessionID
      agent?: string
      parts: { type: "text"; synthetic: boolean; text: string }[]
    }, provenance?: SessionPrompt.HostPromptProvenance) =>
      Effect.sync(() => {
        prompts.push({
          sessionID: String(input.sessionID),
          agent: input.agent,
          parts: input.parts,
          provenance,
        })
        return {} as never
      }),
  }
  const ctx: Tool.Context = {
    ...baseCtx,
    extra: { promptOps, workerRootMessageID: MessageID.make("msg_worker_root"), ...extra },
    ask: (req: Ask) =>
      Effect.sync(() => {
        asks.push(req)
      }),
  }
  return { asks, prompts, ctx }
}

const toolByID = (registry: ToolRegistry.Interface, id: string) =>
  registry
    .tools({
      providerID: "opencode" as any,
      modelID: "gpt-5" as any,
      agent: { name: "build", mode: "primary" as const, permission: [], options: {} },
    })
    .pipe(Effect.map((list) => list.find((t) => t.id === id)))

const bin = `"${process.execPath.replaceAll("\\", "/")}"`
const shName = () => Shell.name(Shell.acceptable())
// PowerShell's legacy Windows native argument quoting strips nested JS string
// quotes even inside a single-quoted PowerShell token. Keep lifecycle tests
// independent of that shell-specific encoding by sending quote-free JS.
const evalarg = (text: string) => {
  const code = `eval(String.fromCharCode(${text.split("").map((char) => char.charCodeAt(0)).join(",")}))`
  return shName() === "cmd" ? `"${code}"` : `'${code}'`
}
const powershells =
  process.platform === "win32"
    ? [Bun.which("pwsh"), Bun.which("powershell")]
        .filter((item): item is string => Boolean(item))
        .map((shell) => ({ shell, label: Shell.name(shell) }))
    : []
const command = (code: string) => {
  const text = `${bin} -e ${evalarg(code)}`
  return ["pwsh", "powershell"].includes(shName()) ? `& ${text}` : text
}

const withShell = <A, E, R>(shell: string, self: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env.SHELL
      process.env.SHELL = shell
      Shell.acceptable.reset()
      Shell.preferred.reset()
      return previous
    }),
    () => self,
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.SHELL
        else process.env.SHELL = previous
        Shell.acceptable.reset()
        Shell.preferred.reset()
      }),
  )

// Long-running script: prints a marker, then waits ~30s so the job stays running.
const slow = command(`console.log("slow-start"); setTimeout(() => {}, 30000)`)
// Immediate success: prints output and exits 0.
const fast = command(`console.log("fast-done")`)
// Immediate failure: exits 7.
const failing = command(`console.log("fail-line"); process.exit(7)`)
// Reads stdin and echoes each line back.
const reader = command(
  `let d=""; process.stdin.on("data", c => { d += c; process.stdout.write("echo:" + d.split("\\n").filter(Boolean).join("|")) })`,
)

const shell = () =>
  Effect.gen(function* () {
    const registry = yield* ToolRegistry.Service
    const shellTool = yield* toolByID(registry, "bash")
    if (!shellTool) throw new Error("bash tool not found")
    const backgroundTool = yield* toolByID(registry, BackgroundTool.id)
    if (!backgroundTool) throw new Error("background tool not found")
    return { shellTool, backgroundTool }
  })

describe("tool.background", () => {
  it.instance("advertises the same resolved shell contract used by monitor execution", () =>
    Effect.gen(function* () {
      const { backgroundTool } = yield* shell()
      const resolved = Shell.acceptable()
      expect(backgroundTool.description).toContain(`Actual interpreter: ${Shell.name(resolved)} (${resolved})`)
      expect(backgroundTool.description).toContain("Invocation protocol:")
      expect(backgroundTool.description).toContain("monitor.command is a shell SCRIPT STRING, not argv")
      expect(backgroundTool.description).toContain("Each monitor starts a fresh shell process")
    }),
  )

  if (["pwsh", "powershell"].includes(shName())) {
    it.instance("rejects unsupported monitor heredocs before permission", () =>
      Effect.gen(function* () {
        const { backgroundTool } = yield* shell()
        const { asks, ctx } = harness()
        const exit = yield* backgroundTool
          .execute(
            {
              action: "monitor",
              command: "python - <<PY\nprint('$HOME')\nPY",
              description: "invalid heredoc monitor",
            },
            ctx,
          )
          .pipe(Effect.exit)

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(String(Cause.squash(exit.cause))).toContain("Cannot execute an unquoted Bash heredoc")
        }
        expect(asks).toHaveLength(0)
      }),
    )
  }

  for (const item of powershells) {
    it.instance(`transports oversized PowerShell source for detached jobs [${item.label}]`, () =>
      withShell(
        item.shell,
        Effect.gen(function* () {
          const { shellTool, backgroundTool } = yield* shell()
          const { ctx } = harness()
          const source = [
            `#${"x".repeat(Shell.POWERSHELL_INLINE_SCRIPT_LIMIT + 5_000)}`,
            "Write-Output 'background-large-ok'",
            `Write-Output ([bool](Get-ChildItem Env:${Shell.POWERSHELL_SCRIPT_SOURCE_ENV_PREFIX}* -ErrorAction SilentlyContinue))`,
          ].join("\n")

          const start = yield* shellTool.execute({ command: source, background: true, notify: false }, ctx)
          const jobId = start.metadata.jobId as string
          yield* pollWithTimeout(
            Effect.gen(function* () {
              const status = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
              return status.metadata.status === "completed" ? true : undefined
            }),
            `large PowerShell job ${jobId} never completed`,
          )
          const read = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
          expect(read.output.replaceAll("\r\n", "\n")).toContain("background-large-ok\nFalse")
        }),
      ),
    )

    it.instance(
      `transports oversized PowerShell source for monitor jobs [${item.label}]`,
      () =>
        withShell(
          item.shell,
          Effect.gen(function* () {
            const { backgroundTool } = yield* shell()
            const { ctx } = harness()
            const source = [
              `#${"x".repeat(Shell.POWERSHELL_INLINE_SCRIPT_LIMIT + 5_000)}`,
              "Write-Output 'monitor-large-ok'",
              `Write-Output ([bool](Get-ChildItem Env:${Shell.POWERSHELL_SCRIPT_SOURCE_ENV_PREFIX}* -ErrorAction SilentlyContinue))`,
              "Start-Sleep -Seconds 30",
            ].join("\n")

            const start = yield* backgroundTool.execute(
              { action: "monitor", command: source, description: "large PowerShell monitor", persistent: true },
              ctx,
            )
            const jobId = start.metadata.jobId as string
            const output = yield* pollWithTimeout(
              Effect.gen(function* () {
                const read = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
                return read.output.includes("monitor-large-ok") && read.output.includes("False") ? read.output : undefined
              }),
              `large PowerShell monitor ${jobId} never produced output`,
            )
            expect(output.replaceAll("\r\n", "\n")).toContain("monitor-large-ok\nFalse")
            const killed = yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx)
            expect(killed.metadata.status).toBe("cancelled")
          }),
        ),
      15_000,
    )
  }

  it.instance("starts monitor jobs with event delivery on the shared background runtime", () =>
    Effect.gen(function* () {
      const { backgroundTool } = yield* shell()
      const { asks, ctx } = harness()
      const watch = command(`console.log("watch-hit"); setTimeout(() => {}, 30000)`)

      const start = yield* backgroundTool.execute(
        {
          action: "monitor",
          command: watch,
          description: "test watcher",
          persistent: true,
        },
        ctx,
      )
      const jobId = start.metadata.jobId as string

      expect(start.metadata.kind).toBe("monitor")
      expect(start.metadata.status).toBe("running")
      expect(start.output).toContain("test watcher")
      expect(asks.some((ask) => ask.permission === "bash")).toBe(true)

      const delivery = start.metadata.delivery as {
        mode: string
        ownerSessionID: string
        description: string
        eventStream: string
        debounceMs: number
      }
      expect(delivery.mode).toBe("events")
      expect(delivery.ownerSessionID).toBe(String(baseCtx.sessionID))
      expect(delivery.description).toBe("test watcher")
      expect(delivery.eventStream).toBe("stdout")
      expect(delivery.debounceMs).toBe(200)

      const status = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
      expect(status.metadata.status).toBe("running")

      const killed = yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx)
      expect(killed.metadata.status).toBe("cancelled")
    }),
  )

  it.instance(
    "keeps monitor stderr in diagnostics while declaring stdout-only delivery",
    () =>
      Effect.gen(function* () {
        const { backgroundTool } = yield* shell()
        const { ctx } = harness()
        const watch = command(`console.log("stdout-event"); console.error("stderr-noise"); setTimeout(() => {}, 30000)`)

        const start = yield* backgroundTool.execute(
          {
            action: "monitor",
            command: watch,
            description: "stdout boundary test",
            persistent: true,
          },
          ctx,
        )
        const jobId = start.metadata.jobId as string

        const logged = yield* pollWithTimeout(
          Effect.gen(function* () {
            const read = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
            return read.output.includes("stdout-event") && read.output.includes("stderr-noise")
              ? read.output
              : undefined
          }),
          `monitor ${jobId} never logged stdout/stderr`,
        )
        expect(logged).toContain("stderr-noise")
        const delivery = start.metadata.delivery as { eventStream: string }
        expect(delivery.eventStream).toBe("stdout")

        const read = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
        expect(read.output).toContain("stdout-event")
        expect(read.output).toContain("stderr-noise")

        yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx)
      }),
    15_000,
  )

  it.instance("starts a background job, returns immediately, and completes", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { asks, ctx } = harness()

      const start = yield* shellTool.execute({ command: fast, background: true }, ctx)
      expect(start.metadata.background).toBe(true)
      const jobId = start.metadata.jobId as string
      expect(jobId).toMatch(/^job_/)
      expect(start.metadata.logPath).toContain("job_")
      // Launch asks only the normal bash permission (plus external_directory if any)
      expect(asks.map((a) => a.permission)).toContain("bash")

      const done = yield* pollWithTimeout(
        Effect.gen(function* () {
          const status = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
          return status.metadata.status === "completed" ? (status.metadata.status as string) : undefined
        }),
        `job ${jobId} never completed`,
      )
      expect(done).toBe("completed")

      const read = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
      expect(read.output).toContain("fast-done")

      const listed = yield* backgroundTool.execute({ action: "list" }, ctx)
      expect(listed.output).toContain(jobId)
      // read-only actions must not ask for permissions
      expect(asks.filter((a) => a.permission === "bash").length).toBe(1)
    }),
  )

  it.instance("reports error status with exit code on non-zero exit", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { ctx } = harness()
      const start = yield* shellTool.execute({ command: failing, background: true }, ctx)
      const jobId = start.metadata.jobId as string

      const status = yield* pollWithTimeout(
        Effect.gen(function* () {
          const s = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
          return s.metadata.status === "error" ? (s.metadata.status as string) : undefined
        }),
        `job ${jobId} never errored`,
      )
      expect(status).toBe("error")
      const detail = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
      expect(detail.output).toContain("7")
      // Status is deliberately bounded; the command need not contain the
      // literal output marker after shell-neutral JS argument transport.
      const read = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
      expect(read.output).toContain("fail-line")
    }),
  )

  it.instance("injects a completion notification via promptOps when notify is true", () =>
    Effect.gen(function* () {
      const { shellTool } = yield* shell()
      const { prompts, ctx } = harness()
      const start = yield* shellTool.execute({ command: fast, background: true, notify: true }, ctx)
      const jobId = start.metadata.jobId as string

      const injected = yield* pollWithTimeout(
        Effect.gen(function* () {
          const call = prompts.find((p) => p.parts.some((part) => part.text.includes(`job="${jobId}"`)))
          return call ? (call.parts[0].text as string) : undefined
        }),
        `completion notification for ${jobId} never injected`,
      )
      expect(injected).toContain(`state="completed"`)
      expect(injected).toContain("Background command completed")
      expect(injected).toContain("fast-done")
      const call = prompts.find((p) => p.parts.some((part) => part.text.includes(`job="${jobId}"`)))
      expect(call?.provenance).toEqual({
        source: "background.shell.summary",
        sourceMessageID: MessageID.make("msg_worker_root"),
        ref: jobId,
      })
    }),
  )

  it.instance("drops completion notification when launch-time worker provenance is unavailable", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { prompts, ctx } = harness({ workerRootMessageID: undefined })
      const start = yield* shellTool.execute({ command: fast, background: true, notify: true }, ctx)
      const jobId = start.metadata.jobId as string
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const status = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
          return status.metadata.status === "completed" ? true : undefined
        }),
        `job ${jobId} never completed`,
      )
      yield* Effect.sleep("100 millis")
      expect(prompts).toHaveLength(0)
    }),
  )

  it.instance("does not inject when notify is false", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { prompts, ctx } = harness()
      const start = yield* shellTool.execute({ command: fast, background: true, notify: false }, ctx)
      const jobId = start.metadata.jobId as string

      yield* pollWithTimeout(
        Effect.gen(function* () {
          const s = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
          return s.metadata.status === "completed" ? true : undefined
        }),
        `job ${jobId} never completed`,
      )
      yield* Effect.sleep("300 millis")
      expect(prompts.length).toBe(0)
    }),
  )

  it.instance("kill cancels the job and never injects", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { asks, prompts, ctx } = harness()
      const start = yield* shellTool.execute({ command: slow, background: true, notify: true }, ctx)
      const jobId = start.metadata.jobId as string

      yield* pollWithTimeout(
        Effect.gen(function* () {
          const s = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
          return s.metadata.status === "running" ? true : undefined
        }),
        `job ${jobId} never became running`,
      )

      const killed = yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx)
      expect(killed.metadata.status).toBe("cancelled")
      // kill asks for bash permission with the job's original command
      const bashAsk = asks.find((a) => a.permission === "bash" && a.metadata?.action === "kill")
      expect(bashAsk).toBeDefined()
      expect(bashAsk!.patterns).toContain(slow)

      const status = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
      expect(status.metadata.status).toBe("cancelled")
      yield* Effect.sleep("300 millis")
      expect(prompts.length).toBe(0)
    }),
  )

  it.instance("explicit timeout kills the job and injects cancelled/reason=timeout", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { prompts, ctx } = harness()
      const start = yield* shellTool.execute({ command: slow, background: true, notify: true, timeout: 400 }, ctx)
      const jobId = start.metadata.jobId as string

      const injected = yield* pollWithTimeout(
        Effect.gen(function* () {
          const call = prompts.find((p) => p.parts.some((part) => part.text.includes(`job="${jobId}"`)))
          return call ? (call.parts[0].text as string) : undefined
        }),
        `timeout notification for ${jobId} never injected`,
      )
      expect(injected).toContain(`state="cancelled"`)
      expect(injected).toContain(`reason="timeout"`)
      expect(injected).toContain("timed out after 400 ms")

      const status = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
      expect(status.metadata.status).toBe("cancelled")
    }),
  )

  it.instance("wait blocks until completion and returns the tail", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { ctx } = harness()
      const start = yield* shellTool.execute({ command: fast, background: true, notify: false }, ctx)
      const jobId = start.metadata.jobId as string

      const waited = yield* backgroundTool.execute({ action: "wait", id: jobId, timeout: 10_000 }, ctx)
      expect(waited.metadata.status).toBe("completed")
      expect(waited.output).toContain("fast-done")
    }),
  )

  it.instance("send writes to the job's stdin", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { ctx } = harness()
      const start = yield* shellTool.execute({ command: reader, background: true, notify: false }, ctx)
      const jobId = start.metadata.jobId as string

      yield* pollWithTimeout(
        Effect.gen(function* () {
          const s = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
          return s.metadata.status === "running" ? (s.metadata.status as string) : undefined
        }),
        `job ${jobId} never became running`,
      )

      yield* backgroundTool.execute({ action: "send", id: jobId, input: "hello" }, ctx)
      const read = yield* pollWithTimeout(
        Effect.gen(function* () {
          const r = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
          return r.output.includes("echo:hello") ? r.output : undefined
        }),
        `stdin echo never appeared for ${jobId}`,
      )
      expect(read).toContain("echo:hello")

      // cleanup
      yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx)
    }),
  )

  if (process.platform === "win32") {
    it.instance(
      "large Git Bash source transport bypasses argv limits and leaves background-job stdin available",
      () => {
        const gitBash = Shell.gitbash()
        if (!gitBash) return Effect.void
        return withShell(
          gitBash,
          Effect.gen(function* () {
            const { shellTool, backgroundTool } = yield* shell()
            const { ctx } = harness()
            const readCommand =
              `PAD='${"x".repeat(20_000)}'; ` +
              command(
              `let d=""; process.stdin.on("data", c => { d += c; process.stdout.write("gitbash-echo:" + d.split("\\n").filter(Boolean).join("|")) })`,
              )
            const start = yield* shellTool.execute({ command: readCommand, background: true, notify: false }, ctx)
            const jobId = start.metadata.jobId as string

            yield* pollWithTimeout(
              Effect.gen(function* () {
                const state = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
                return state.metadata.status === "running" ? true : undefined
              }),
              `Git Bash job ${jobId} never became running`,
            )

            yield* backgroundTool.execute({ action: "send", id: jobId, input: "hello-from-stdin" }, ctx)
            const output = yield* pollWithTimeout(
              Effect.gen(function* () {
                const read = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
                return read.output.includes("gitbash-echo:hello-from-stdin") ? read.output : undefined
              }),
              `Git Bash stdin echo never appeared for ${jobId}`,
            )
            expect(output).toContain("gitbash-echo:hello-from-stdin")
            yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx)
          }),
        )
      },
      15_000,
    )

    it.instance(
      "Git Bash monitor transports large source through the shared launcher",
      () => {
        const gitBash = Shell.gitbash()
        if (!gitBash) return Effect.void
        return withShell(
          gitBash,
          Effect.gen(function* () {
            const { backgroundTool } = yield* shell()
            const { ctx } = harness()
            const watch = `PAD='${"x".repeat(20_000)}'; printf 'monitor-large-source\\n'; sleep 30`
            const start = yield* backgroundTool.execute(
              {
                action: "monitor",
                command: watch,
                description: "large Git Bash monitor",
                persistent: true,
              },
              ctx,
            )
            const jobId = start.metadata.jobId as string
            const output = yield* pollWithTimeout(
              Effect.gen(function* () {
                const read = yield* backgroundTool.execute({ action: "read", id: jobId }, ctx)
                return read.output.includes("monitor-large-source") ? read.output : undefined
              }),
              `large Git Bash monitor ${jobId} never produced output`,
            )
            expect(output).toContain("monitor-large-source")
            yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx)
          }),
        )
      },
      15_000,
    )
  }

  it.instance("read returns (no output yet) for an empty log and respects offset/limit", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { ctx } = harness()
      const start = yield* shellTool.execute(
        { command: command(`console.log("line1"); console.log("line2"); console.log("line3")`), background: true },
        ctx,
      )
      const jobId = start.metadata.jobId as string
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const s = yield* backgroundTool.execute({ action: "status", id: jobId }, ctx)
          return s.metadata.status === "completed" ? true : undefined
        }),
        `job ${jobId} never completed`,
      )
      const read = yield* backgroundTool.execute({ action: "read", id: jobId, offset: 2, limit: 1 }, ctx)
      expect(read.output).toContain("line2")
      expect(read.output).not.toContain("line1")
      expect(read.metadata.truncated).toBe(true)
      const next = yield* backgroundTool.execute({ action: "read", id: jobId, byteOffset: read.metadata.endByteOffset as number, limit: 1 }, ctx)
      expect(next.output).toContain("line3")
      expect(next.output).not.toContain("line2")
    }),
  )

  it.instance("unknown job ids error clearly", () =>
    Effect.gen(function* () {
      const { backgroundTool } = yield* shell()
      const { ctx } = harness()
      for (const action of ["status", "read", "wait", "kill", "send"] as const) {
        const exit = yield* backgroundTool
          .execute({ action, id: "nope", input: action === "send" ? "x" : undefined } as any, ctx)
          .pipe(Effect.exit)
        expect(Exit.isFailure(exit), `action ${action} should fail`).toBe(true)
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause)
          expect(error instanceof Error ? error.message : String(error)).toContain("No such job: nope")
        }
      }
    }),
  )

  it.instance("custom id collisions are rejected", () =>
    Effect.gen(function* () {
      try {
      const { shellTool, backgroundTool } = yield* shell()
      const { ctx } = harness()

      // Pre-create a stale log on disk so the custom id is rejected at launch.
      yield* Effect.promise(() => Bun.write(path.join(TRUNCATION_DIR, "job_custom1.log"), "stale"))

      const exit = yield* shellTool.execute({ command: fast, background: true, id: "custom1" }, ctx).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error instanceof Error ? error.message : String(error)).toContain("already in use")
      }

      // Same custom id launched twice is also rejected.
      const first = yield* shellTool.execute({ command: fast, background: true, id: "bg2" }, ctx).pipe(Effect.exit)
      expect(Exit.isFailure(first), "first bg2 launch should succeed").toBe(false)
      const second = yield* shellTool.execute({ command: fast, background: true, id: "bg2" }, ctx).pipe(Effect.exit)
      expect(Exit.isFailure(second)).toBe(true)
      if (Exit.isFailure(second)) {
        const error = Cause.squash(second.cause)
        expect(error instanceof Error ? error.message : String(error)).toContain("already in use")
      }
      // Do not leak the successful first launch into instance teardown. The
      // collision assertions are complete; explicitly settle the owned job so
      // this test measures id semantics rather than background-scope cleanup.
      const settled = yield* backgroundTool.execute({ action: "wait", id: "bg2", timeout: 10_000 }, ctx)
      expect(settled.metadata.status).toBe("completed")
      } finally {
      yield* Effect.promise(() =>
        Promise.allSettled([
          nodeFs.unlink(path.join(TRUNCATION_DIR, "job_custom1.log")),
          nodeFs.unlink(path.join(TRUNCATION_DIR, "job-output", `job_bg2.log`)),
          nodeFs.unlink(path.join(TRUNCATION_DIR, "job-output", `job_bg2.json`)),
        ]),
      )
    }
    }),
  )

  it.instance("separates operational discovery from explicit global artifact history", () =>
    Effect.gen(function* () {
      const { backgroundTool } = yield* shell()
      const { ctx } = harness()
      const ghost = path.join(TRUNCATION_DIR, "job_ghost.json")
      const created = Array.from({ length: 200 }, (_, index) => `job_zzz_${process.pid}_${index}`)
      try {
        yield* Effect.promise(() =>
          Bun.write(ghost, JSON.stringify({ id: "job_ghost", command: "echo ghost", startedAt: Date.now() })),
        )
        yield* Effect.forEach(
          created,
          (id) =>
            Effect.promise(() =>
              Bun.write(path.join(TRUNCATION_DIR, `${id}.json`), JSON.stringify({ id, command: `bulk ${id}`, startedAt: 1 })),
            ),
          { concurrency: 8, discard: true },
        )
        const operational = yield* backgroundTool.execute({ action: "list" }, ctx)
        expect(operational.metadata.total).toBe(0)
        expect(operational.output).toBe("No background jobs match this view.")
        const history = yield* backgroundTool.execute({ action: "list", scope: "global", status: "unknown", limit: 50 }, ctx)
        expect(history.output).toContain("ghost")
        expect(history.output).toContain("unknown")
        expect(history.output).toContain("echo ghost")
        expect(history.metadata.hasMore).toBe(true)
        expect(history.metadata.total).toBeNull()
        expect(history.metadata.nextCursor).toBeDefined()
        expect(history.metadata.jobs.length).toBeGreaterThan(0)
        expect(history.metadata.jobs.length).toBeLessThanOrEqual(50)
        const continued = yield* backgroundTool.execute(
          { action: "list", scope: "global", status: "unknown", limit: 50, cursor: history.metadata.nextCursor },
          ctx,
        )
        expect(continued.metadata.jobs.some((job: { id: string }) => job.id === "job_ghost")).toBe(false)
        expect(continued.metadata.hasMore).toBe(true)
        const read = yield* backgroundTool.execute({ action: "read", id: "job_ghost" }, ctx)
        expect(read.metadata.logState).toBe("missing")
        expect(read.output).toContain("artifact is missing")
        expect(read.output).not.toContain("(no output yet)")
        const status = yield* backgroundTool.execute({ action: "status", id: "job_ghost" }, ctx)
        expect(status.metadata.status).toBe("unknown")
        const kill = yield* backgroundTool.execute({ action: "kill", id: "job_ghost" }, ctx).pipe(Effect.exit)
        expect(Exit.isFailure(kill)).toBe(true)
        const scoped = yield* backgroundTool.execute({ action: "list", scope: "global", status: "operational" } as any, ctx).pipe(Effect.exit)
        expect(Exit.isFailure(scoped)).toBe(true)
      } finally {
        yield* Effect.promise(() => nodeFs.unlink(ghost).catch(() => undefined))
        yield* Effect.forEach(created, (id) => Effect.promise(() => nodeFs.unlink(path.join(TRUNCATION_DIR, `${id}.json`)).catch(() => undefined)), {
          concurrency: 8,
          discard: true,
        })
      }
    }),
  )

  it.instance(
    "ignores a 2,266-file legacy backlog on default discovery",
    () =>
      Effect.gen(function* () {
        const { backgroundTool } = yield* shell()
        const { ctx } = harness()
        const created = Array.from({ length: 2_266 }, (_, index) => `job_scale_${process.pid}_${index}`)
        try {
          yield* Effect.forEach(
            created,
            (id) =>
              Effect.promise(() =>
                Bun.write(path.join(TRUNCATION_DIR, `${id}.json`), JSON.stringify({ id, command: `scale ${id}`, startedAt: 1 })),
              ),
            { concurrency: 32, discard: true },
          )
          const listed = yield* backgroundTool.execute({ action: "list" }, ctx)
          expect(listed.metadata.total).toBe(0)
          expect(listed.output).toBe("No background jobs match this view.")
          expect(Buffer.byteLength(JSON.stringify(listed.metadata), "utf8")).toBeLessThan(12_288)
        } finally {
          yield* Effect.forEach(
            created,
            (id) => Effect.promise(() => nodeFs.unlink(path.join(TRUNCATION_DIR, `${id}.json`)).catch(() => undefined)),
            { concurrency: 32, discard: true },
          )
        }
      }),
    30_000,
  )

  it.instance("discovers jobs across sessions without narrowing project management", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { ctx } = harness()
      const other = harness()
      const otherCtx = { ...other.ctx, sessionID: SessionID.make("ses_other") }
      const started = yield* shellTool.execute({ command: slow, background: true, notify: false }, ctx)
      const jobId = started.metadata.jobId as string
      try {
        const shared = yield* backgroundTool.execute({ action: "list", scope: "project", status: "all" }, otherCtx)
        expect(shared.metadata.jobs.map((job: { id: string }) => job.id)).toContain(jobId)
        const filtered = yield* backgroundTool.execute({ action: "list", scope: "session", status: "all" }, otherCtx)
        expect(filtered.metadata.jobs.map((job: { id: string }) => job.id)).not.toContain(jobId)
        const owned = yield* backgroundTool.execute({ action: "list", scope: "session", status: "all" }, ctx)
        expect(owned.metadata.jobs.map((job: { id: string }) => job.id)).toContain(jobId)
      } finally {
        yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx).pipe(Effect.ignore)
        const metaPath = String(started.metadata.logPath).replace(/\.log$/, ".json")
        yield* pollWithTimeout(
          Effect.promise(async () => {
            try {
              const metadata = JSON.parse(await nodeFs.readFile(metaPath, "utf8")) as { state?: unknown }
              return metadata.state === "completed" || metadata.state === "error" || metadata.state === "cancelled" ? true : undefined
            } catch {
              return undefined
            }
          }),
          `terminal artifact for ${jobId} was never written`,
          "2 seconds",
        ).pipe(Effect.ignore)
        yield* Effect.promise(() =>
          Promise.allSettled([nodeFs.unlink(String(started.metadata.logPath)), nodeFs.unlink(metaPath)]),
        )
      }
    }),
  )

  it.instance("writes a durable terminal receipt for a launched shell job", () =>
    Effect.gen(function* () {
      const { shellTool, backgroundTool } = yield* shell()
      const { ctx } = harness()
      const started = yield* shellTool.execute({ command: "exit 0", background: true, notify: false, id: `job_receipt_${process.pid}` }, ctx)
      const jobId = started.metadata.jobId as string
      const logPath = String(started.metadata.logPath)
      const metaPath = logPath.replace(/\.log$/, ".json")
      try {
        const waited = yield* backgroundTool.execute({ action: "wait", id: jobId, timeout: 10_000 }, ctx)
        expect(["completed", "error"]).toContain(waited.metadata.status)
        const metadata = (yield* Effect.promise(() => nodeFs.readFile(metaPath, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>)))
        expect(metadata).toMatchObject({ id: jobId, formatVersion: 1, state: waited.metadata.status, ownerSessionID: String(baseCtx.sessionID) })
        expect(typeof metadata.terminalAt).toBe("number")
      } finally {
        yield* backgroundTool.execute({ action: "kill", id: jobId }, ctx).pipe(Effect.ignore)
        yield* Effect.promise(() => Promise.allSettled([nodeFs.unlink(logPath), nodeFs.unlink(metaPath)]))
      }
    }),
  )

  it.instance("resolves direct terminal artifacts after list exclusion", () =>
    Effect.gen(function* () {
      const { backgroundTool } = yield* shell()
      const { ctx } = harness()
      const id = `job_terminal_${process.pid}`
      const directory = path.join(TRUNCATION_DIR, "job-output")
      const metaPath = path.join(directory, `${id}.json`)
      const logPath = path.join(directory, `${id}.log`)
      try {
        yield* Effect.promise(() => nodeFs.mkdir(directory, { recursive: true }))
        yield* Effect.promise(() =>
          Bun.write(
            metaPath,
            JSON.stringify({
              id,
              command: "echo terminal",
              startedAt: 1,
              formatVersion: 1,
              state: "completed",
              terminalAt: Date.now() - 3_600_000,
              exitCode: 0,
            }),
          ),
        )
        yield* Effect.promise(() => Bun.write(logPath, "terminal output\n"))
        const operational = yield* backgroundTool.execute({ action: "list" }, ctx)
        expect(operational.metadata.jobs.map((job: { id: string }) => job.id)).not.toContain(id)
        const status = yield* backgroundTool.execute({ action: "status", id }, ctx)
        expect(status.metadata).toMatchObject({ status: "completed", logPath })
        const read = yield* backgroundTool.execute({ action: "read", id }, ctx)
        expect(read.output).toContain("terminal output")
        const wait = yield* backgroundTool.execute({ action: "wait", id }, ctx)
        expect(wait.metadata).toMatchObject({ status: "completed", exit: 0, source: "terminal-artifact", timedOut: false })
        yield* Effect.promise(() => nodeFs.unlink(logPath))
        const missing = yield* backgroundTool.execute({ action: "read", id }, ctx)
        expect(missing.metadata.logState).toBe("missing")
        expect(missing.output).not.toContain("no output yet")
        const kill = yield* backgroundTool.execute({ action: "kill", id }, ctx)
        expect(kill.metadata).toMatchObject({ status: "completed" })
        expect(kill.output).toContain("already completed")
      } finally {
        yield* Effect.promise(() => nodeFs.unlink(metaPath).catch(() => undefined))
        yield* Effect.promise(() => nodeFs.unlink(logPath).catch(() => undefined))
      }
    }),
  )
})
