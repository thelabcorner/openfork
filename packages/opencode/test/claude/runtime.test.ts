import { describe, test, expect } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ClaudeAgentRuntime, normalizeQueryResult } from "../../src/claude/runtime"
import { ClaudeDisposedError } from "../../src/claude/errors"
import type { SdkQueryHandle, SdkQueryRequest } from "../../src/claude/runtime"

// ── Fake SDK fixtures ──

class StreamController {
  private queue: unknown[] = []
  private resolvers: Array<(result: IteratorResult<unknown>) => void> = []
  private ended = false
  private failed = false

  push(value: unknown): void {
    const resolver = this.resolvers.shift()
    if (resolver) resolver({ done: false, value })
    else this.queue.push(value)
  }

  end(): void {
    this.ended = true
    for (const resolver of this.resolvers.splice(0)) resolver({ done: true, value: undefined })
  }

  fail(error: unknown): void {
    this.failed = true
    for (const resolver of this.resolvers.splice(0)) resolver({ done: true, value: undefined })
    void error
    // Errors surface through the iterator contract below.
    this.pendingError = error
  }

  private pendingError: unknown

  get events(): AsyncIterable<unknown> {
    const self = this
    return {
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            new Promise<IteratorResult<unknown>>((resolve, reject) => {
              const queued = self.queue.shift()
              if (queued !== undefined) return resolve({ done: false, value: queued })
              if (self.failed && self.pendingError) return reject(self.pendingError)
              if (self.ended || self.failed) return resolve({ done: true, value: undefined })
              self.resolvers.push(resolve)
            }),
        }
      },
    }
  }
}

interface FixtureQuery {
  readonly handle: SdkQueryHandle & { interruptCalls: number; closeCalls: number }
}

function fixtureSdk(
  streams: StreamController[],
  pid = 4242,
): {
  module: { query: (input: SdkQueryRequest) => unknown }
  queryCalls: SdkQueryRequest[]
} {
  const queryCalls: SdkQueryRequest[] = []
  return {
    queryCalls,
    module: {
      query(input) {
        queryCalls.push(input)
        const stream = streams.shift() ?? new StreamController()
        const handle = {
          interruptCalls: 0,
          closeCalls: 0,
          events: stream.events,
          pid,
          interrupt: async () => {
            handle.interruptCalls += 1
          },
          close: () => {
            handle.closeCalls += 1
            stream.end()
          },
        }
        return handle
      },
    },
  }
}

const initEvent = { type: "system", subtype: "init", session_id: "ext-session-1", model: "claude-sonnet-4-5" }
const resultEvent = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "final answer",
  usage: { input_tokens: 11, output_tokens: 7 },
}

function makeRuntime(
  module: { query: (input: SdkQueryRequest) => unknown },
  overrides: Partial<ConstructorParameters<typeof ClaudeAgentRuntime>[0]> = {},
): { runtime: ClaudeAgentRuntime; killed: number[]; sinkEvents: Array<{ kind: string }> } {
  const killed: number[] = []
  const sinkEvents: Array<{ kind: string }> = []
  const runtime = new ClaudeAgentRuntime({
    loader: async () => module,
    cwd: "/tmp/claude-test",
    killTree: (pid) => {
      killed.push(pid)
    },
    sink: (event) => {
      sinkEvents.push({ kind: event.kind })
    },
    ...overrides,
    timeouts: { stopGraceMs: 5, ...overrides.timeouts },
  })
  return { runtime, killed, sinkEvents }
}

describe("ClaudeAgentRuntime lifecycle", () => {
  test("happy path completes with result text, session id, and event sequence", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime, sinkEvents } = makeRuntime(fixture.module)

    const done = runtime.run({ prompt: "hello world" })
    stream.push(initEvent)
    stream.push({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } })
    stream.push(resultEvent)
    stream.end()

    const outcome = await done
    expect(outcome.status).toBe("completed")
    expect(outcome.resultText).toBe("final answer")
    expect(outcome.sessionID).toBe("ext-session-1")
    expect(outcome.usage).toEqual({ input_tokens: 11, output_tokens: 7 })
    expect(sinkEvents.map((e) => e.kind)).toEqual(["started", "transport", "transport", "transport", "completed"])
    // Query options carry the credential-stripped env and preset system prompt.
    expect(fixture.queryCalls.length).toBe(1)
    expect(fixture.queryCalls[0]!.prompt).toBe("hello world")
    expect(fixture.queryCalls[0]!.options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", snapshot: false })
    expect(fixture.queryCalls[0]!.options.autoCompactEnabled).toBe(false)
    expect((fixture.queryCalls[0]!.options.env as Record<string, string>).DISABLE_AUTO_COMPACT).toBe("1")
    expect(fixture.queryCalls[0]!.options.verbatimPrompts).toBe(true)
    expect(fixture.queryCalls[0]!.options.skills).toEqual([])
    expect(fixture.queryCalls[0]!.options.strictMcpConfig).toBe(true)
    expect(fixture.queryCalls[0]!.options.permissionMode).toBe("dontAsk")
    expect(fixture.queryCalls[0]!.options.settingSources).toEqual(["user", "project", "local"])
    expect(fixture.queryCalls[0]!.options.includePartialMessages).toBe(true)
    expect(fixture.queryCalls[0]!.options.settings).toEqual({ disableAllHooks: true, showThinkingSummaries: true })
    expect(fixture.queryCalls[0]!.options.extraArgs).toEqual({ "thinking-display": "summarized" })

    const diag = runtime.diagnostics()
    expect(diag.turnsStarted).toBe(1)
    expect(diag.completed).toBe(1)
    expect(diag.lastFailureCategory).toBeUndefined()
  })

  test("JavaScript-only Claude CLI uses the Node executable in SDK options", async () => {
    // Windows correctly refuses a non-existent explicit CLI path. Provide a
    // real fixture file instead of assuming a Linux-style pseudo-path exists.
    const dir = mkdtempSync(join(tmpdir(), "openfork-claude-cli-"))
    const cli = join(dir, "cli.js")
    try {
      writeFileSync(cli, "// fixture; never executed\n")
      const stream = new StreamController()
      const fixture = fixtureSdk([stream])
      const { runtime } = makeRuntime(fixture.module, { executablePath: cli })
      const done = runtime.run({ prompt: "cli js fallback" })
      stream.push(initEvent)
      stream.push(resultEvent)
      stream.end()
      expect((await done).status).toBe("completed")
      expect(fixture.queryCalls[0]?.options.pathToClaudeCodeExecutable).toBe(cli)
      expect(fixture.queryCalls[0]?.options.executable).toBe("node")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("SDK error result fails the turn instead of persisting a successful completion", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "fail" })
    stream.push(initEvent)
    stream.push({ type: "result", subtype: "error", is_error: true, result: "provider rejected request" })
    stream.end()

    const outcome = await done
    expect(outcome.status).toBe("failed")
    expect(outcome.category).toBe("provider-error")
    expect(outcome.message).toBe("provider rejected request")
    expect(outcome.resultText).toBeUndefined()
  })

  test("failed results use errors/terminal_reason and strip CLI diagnostics", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "too long" })
    stream.push(initEvent)
    stream.push({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["[ede_diagnostic] result_type=user", "Prompt is too long"],
      terminal_reason: "prompt_too_long",
    })
    stream.end()

    const outcome = await done
    expect(outcome.status).toBe("failed")
    expect(outcome.category).toBe("context_overflow")
    expect(outcome.message).toBe("Prompt is too long")
  })

  test("empty success after exhausted 5xx retries is an overload failure", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "retry me" })
    stream.push(initEvent)
    stream.push({ type: "result", subtype: "success", is_error: false, result: "", api_error_status: 529 })
    stream.end()

    const outcome = await done
    expect(outcome.status).toBe("failed")
    expect(outcome.category).toBe("overloaded")
    expect(outcome.message).toContain("overloaded (529)")
  })

  test("api error status does not erase a response that already streamed content", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "partial success" })
    stream.push(initEvent)
    stream.push({ type: "assistant", message: { content: [{ type: "text", text: "answer" }] } })
    stream.push({ type: "result", subtype: "success", is_error: false, result: "", api_error_status: 529 })
    stream.end()

    const outcome = await done
    expect(outcome.status).toBe("completed")
    expect(outcome.apiErrorStatus).toBe(529)
  })

  test("preserves Claude stop reason for host finish-reason mapping", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "long answer" })
    stream.push(initEvent)
    stream.push({ ...resultEvent, stop_reason: "max_tokens" })
    stream.end()
    const outcome = await done
    expect(outcome.status).toBe("completed")
    expect(outcome.stopReason).toBe("max_tokens")
  })

  test("api_retry extends the stall deadline by the announced retry delay", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module, { timeouts: { stallMs: 15, turnMs: 500 } })
    const done = runtime.run({ prompt: "retrying" })
    stream.push(initEvent)
    stream.push({
      type: "system",
      subtype: "api_retry",
      attempt: 1,
      max_retries: 10,
      retry_delay_ms: 60,
      error_status: 529,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    stream.push(resultEvent)
    stream.end()
    expect((await done).status).toBe("completed")
  })

  test("effort variant maps to Agent SDK effort + adaptive thinking", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "think", effort: "high" })
    stream.push(initEvent)
    stream.push(resultEvent)
    stream.end()
    await done
    expect(fixture.queryCalls[0]!.options.effort).toBe("high")
    expect(fixture.queryCalls[0]!.options.thinking).toEqual({ type: "adaptive" })
    expect(fixture.queryCalls[0]!.options.settings).toEqual({ disableAllHooks: true, showThinkingSummaries: true })
  })

  test("fast mode is forwarded as an Agent SDK settings flag", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "fast", fastMode: true })
    stream.push(initEvent)
    stream.push(resultEvent)
    stream.end()
    await done
    expect(fixture.queryCalls[0]!.options.settings).toEqual({ disableAllHooks: true, showThinkingSummaries: true, fastMode: true })
  })

  test("resumeSessionAt is forwarded only with a resumed Claude session", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({
      prompt: "continue",
      resume: "ext-session-1",
      resumeSessionAt: "leaf-main",
    })
    stream.push(initEvent)
    stream.push(resultEvent)
    stream.end()
    await done
    expect(fixture.queryCalls[0]!.options.resume).toBe("ext-session-1")
    expect(fixture.queryCalls[0]!.options.resumeSessionAt).toBe("leaf-main")
  })

  test("persistSession false makes maintenance turns non-resumable at the Agent SDK boundary", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({
      prompt: "maintenance",
      persistSession: false,
    })
    stream.push(initEvent)
    stream.push(resultEvent)
    stream.end()
    await done
    expect(fixture.queryCalls[0]!.options.persistSession).toBe(false)
  })

  test("SDK is loaded lazily and memoized across turns", async () => {
    let loads = 0
    const streamA = new StreamController()
    const streamB = new StreamController()
    const streams = [streamA, streamB]
    const queryCalls: SdkQueryRequest[] = []
    const module = {
      query: (input: SdkQueryRequest) => {
        queryCalls.push(input)
        const stream = streams.shift() ?? new StreamController()
        return {
          events: stream.events,
          interrupt: async () => {},
          close: () => stream.end(),
          pid: 1,
        }
      },
    }
    const loader = async () => {
      loads += 1
      return module
    }
    const runtime = new ClaudeAgentRuntime({ loader, cwd: "/tmp/claude-test" })

    const first = runtime.run({ prompt: "one" })
    streamA.push(initEvent)
    streamA.push(resultEvent)
    await first

    const second = runtime.run({ prompt: "two" })
    streamB.push(initEvent)
    streamB.push(resultEvent)
    await second

    expect(loads).toBe(1)
    expect(queryCalls.length).toBe(2)
  })

  test("abort signal cancels the turn and cleans up the child", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime, killed } = makeRuntime(fixture.module)
    const controller = new AbortController()

    const done = runtime.run({ prompt: "long turn", signal: controller.signal })
    stream.push(initEvent)
    await Promise.resolve()
    await Promise.resolve()
    controller.abort()

    const outcome = await done
    expect(outcome.status).toBe("cancelled")
    expect(killed).toEqual([4242])
    const diag = runtime.diagnostics()
    expect(diag.cancelled).toBe(1)
  })

  test("abort drains Claude's interrupt result and avoids killing a cleanly settled child", async () => {
    const stream = new StreamController()
    let closeCalls = 0
    let queryStarted = false
    const module = {
      query: () => {
        queryStarted = true
        return {
          events: stream.events,
          pid: 777,
          interrupt: async () => {
            stream.push({
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              terminal_reason: "aborted_tools",
            })
            stream.end()
          },
          close: () => {
            closeCalls += 1
            stream.end()
          },
        }
      },
    }
    const { runtime, killed } = makeRuntime(module as any, { timeouts: { stopGraceMs: 50 } })
    const controller = new AbortController()
    const done = runtime.run({ prompt: "parked tool turn", signal: controller.signal })
    while (!queryStarted) await Promise.resolve()
    stream.push(initEvent)
    controller.abort()
    const outcome = await done
    expect(outcome.status).toBe("cancelled")
    expect(killed).toEqual([])
    expect(closeCalls).toBe(1)
  })

  test("abort grace stays bounded when the SDK interrupt promise wedges", async () => {
    const stream = new StreamController()
    let closeCalls = 0
    let queryStarted = false
    const module = {
      query: () => {
        queryStarted = true
        return {
          events: stream.events,
          pid: 778,
          interrupt: () => new Promise<void>(() => {}),
          close: () => {
            closeCalls += 1
            stream.end()
          },
        }
      },
    }
    const { runtime, killed } = makeRuntime(module as any, { timeouts: { stopGraceMs: 20 } })
    const controller = new AbortController()
    const done = runtime.run({ prompt: "wedged interrupt", signal: controller.signal })
    while (!queryStarted) await Promise.resolve()
    stream.push(initEvent)
    controller.abort()

    const outcome = await done
    expect(outcome.status).toBe("cancelled")
    expect(killed).toEqual([778])
    expect(closeCalls).toBe(1)
  }, 2000)

  test("silence beyond the stall window fails the turn as stalled", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime, killed, sinkEvents } = makeRuntime(fixture.module, { timeouts: { stallMs: 25, turnMs: 10_000 } })

    const done = runtime.run({ prompt: "stall me" })
    stream.push(initEvent)
    // No further events — stall timer fires.

    const outcome = await done
    expect(outcome.status).toBe("stalled")
    expect(killed).toEqual([4242])
    expect(sinkEvents.some((e) => e.kind === "stalled")).toBe(true)
    expect(runtime.diagnostics().stalled).toBe(1)
  }, 2000)

  test("overall deadline fails the turn as timedOut even with no events", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module, { timeouts: { turnMs: 25, stallMs: 10_000 } })

    const outcome = await runtime.run({ prompt: "hang" })
    expect(outcome.status).toBe("timedOut")
    expect(runtime.diagnostics().timedOut).toBe(1)
  }, 2000)

  test("disposal during an active turn settles it as disposed and rejects later runs", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime, killed } = makeRuntime(fixture.module)

    const done = runtime.run({ prompt: "active" })
    stream.push(initEvent)
    await Promise.resolve()
    await Promise.resolve()
    await runtime.dispose()

    const outcome = await done
    expect(outcome.status).toBe("disposed")
    expect(killed).toEqual([4242])

    await expect(runtime.run({ prompt: "after dispose" })).rejects.toBeInstanceOf(ClaudeDisposedError)
    // Idempotent.
    await runtime.dispose()
    expect(runtime.isDisposed).toBe(true)
  }, 2000)

  test("loader failure is a typed sdk-unavailable failure, not a crash", async () => {
    const runtime = new ClaudeAgentRuntime({
      loader: async () => {
        throw new Error("Cannot find module '@anthropic-ai/claude-agent-sdk'")
      },
    })
    const outcome = await runtime.run({ prompt: "anything" })
    expect(outcome.status).toBe("failed")
    expect(outcome.category).toBe("sdk-unavailable")
    expect(runtime.diagnostics().sdkLoadFailures).toBe(1)
  })

  test("concurrent runs are rejected as busy", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)

    const active = runtime.run({ prompt: "first" })
    await Promise.resolve()
    await Promise.resolve()
    const second = await runtime.run({ prompt: "second" })
    expect(second.status).toBe("failed")
    expect(second.category).toBe("busy")

    stream.push(initEvent)
    stream.push(resultEvent)
    const first = await active
    expect(first.status).toBe("completed")
  })

  test("stream errors are sanitized in outcomes and diagnostics", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)

    const done = runtime.run({ prompt: "secret-prompt-content" })
    stream.push(initEvent)
    stream.fail(new Error("EPIPE broken pipe with sk-ant-leakedkeyvalue"))

    const outcome = await done
    expect(outcome.status).toBe("failed")
    expect(outcome.category).toBe("stream-error")
    expect(outcome.message).toContain("[redacted]")
    expect(JSON.stringify(runtime.diagnostics())).not.toContain("sk-ant-leakedkeyvalue")
    expect(JSON.stringify(runtime.diagnostics())).not.toContain("secret-prompt-content")
  })

  test("empty stream is a typed failure", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)

    const done = runtime.run({ prompt: "quiet" })
    stream.end()
    const outcome = await done
    expect(outcome.status).toBe("failed")
    expect(outcome.category).toBe("empty-stream")
  })

  test("init and streamed output without terminal result cannot be recorded as a completed turn", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "crashed mid-reply" })
    stream.push(initEvent)
    stream.push({ type: "assistant", message: { content: [{ type: "text", text: "partial answer" }] } })
    stream.end()
    const outcome = await done
    expect(outcome.status).toBe("failed")
    expect(outcome.category).toBe("empty-stream")
    expect(outcome.message).toContain("without a terminal result")
    expect(outcome.sessionID).toBe("ext-session-1")
    expect(runtime.diagnostics().completed).toBe(0)
  })

  test("pre-aborted input is cancelled before loading SDK or spawning a Claude process", async () => {
    const controller = new AbortController()
    controller.abort()
    let loads = 0
    const runtime = new ClaudeAgentRuntime({
      loader: async () => {
        loads += 1
        return { query: () => { throw new Error("must not create SDK process") } }
      },
      cwd: "/tmp/claude-test",
    })
    const outcome = await runtime.run({ prompt: "must not be sent", signal: controller.signal })
    expect(outcome.status).toBe("cancelled")
    expect(loads).toBe(0)
    expect(runtime.diagnostics().cancelled).toBe(1)
  })

  test("rollback gate fails the turn as disabled without loading the SDK", async () => {
    let loads = 0
    const runtime = new ClaudeAgentRuntime({
      loader: async () => {
        loads += 1
        return { query: () => {} }
      },
      enabled: () => false,
    })
    const outcome = await runtime.run({ prompt: "gated" })
    expect(outcome.status).toBe("failed")
    expect(outcome.category).toBe("disabled")
    expect(loads).toBe(0)
    // No turn side effects recorded for a gated run.
    expect(runtime.diagnostics().turnsStarted).toBe(0)
    expect(runtime.diagnostics().sdkLoadFailures).toBe(0)
  })
})

describe("normalizeQueryResult", () => {
  test("accepts raw iterables with extras and handle-shaped results", async () => {
    const rawIterable = {
      async *[Symbol.asyncIterator]() {
        yield initEvent
      },
      interrupt: async () => {},
      pid: 7,
    }
    const handle = normalizeQueryResult(rawIterable)
    expect(handle.pid).toBe(7)
    for await (const _event of handle.events) break

    const wrapped = normalizeQueryResult({ events: rawIterable, close: () => {} })
    expect(wrapped.close).toBeTypeOf("function")
  })

  test("rejects non-stream results as sdk-unavailable defects", () => {
    expect(() => normalizeQueryResult(null)).toThrow()
    expect(() => normalizeQueryResult({})).toThrow()
  })
})


describe("Claude subscription multi-call usage", () => {
  test("does not treat cumulative Agent SDK turn input as the active context window", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "Use several tools and then finish" })

    stream.push(initEvent)
    stream.push({
      type: "assistant",
      message: {
        id: "api-response-1",
        content: [{ type: "text", text: "First step" }],
        usage: { input_tokens: 50, cache_read_input_tokens: 200_000, output_tokens: 10 },
      },
    })
    stream.push({
      type: "assistant",
      message: {
        id: "api-response-2",
        content: [{ type: "text", text: "Second step" }],
        usage: { input_tokens: 5, cache_read_input_tokens: 240_000, cache_creation_input_tokens: 800, output_tokens: 1 },
      },
    })
    // The same Anthropic response may be reported again as a later snapshot.
    stream.push({
      type: "assistant",
      message: {
        id: "api-response-2",
        content: [{ type: "text", text: "Second step finished" }],
        usage: { input_tokens: 9, cache_read_input_tokens: 240_100, cache_creation_input_tokens: 800, output_tokens: 7 },
      },
    })
    stream.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "done",
      usage: {
        input_tokens: 59,
        cache_read_input_tokens: 440_100,
        cache_creation_input_tokens: 800,
        output_tokens: 200,
        output_tokens_details: { thinking_tokens: 50 },
      },
    })
    stream.end()

    const outcome = await done
    expect(outcome.status).toBe("completed")
    expect(outcome.usage?.cache_read_input_tokens).toBe(440_100) // preserve total billing usage
    expect(outcome.lastPromptUsage).toEqual({
      input_tokens: 9,
      cache_read_input_tokens: 240_100,
      cache_creation_input_tokens: 800,
    })
  })
})


describe("Claude native subscription rate-limit events", () => {
  const rejection = {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      rateLimitType: "five_hour",
      resetsAt: 1794081600,
    },
  }

  test("reports the actual subscription reset window only for a failed turn", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "quota state" })
    stream.push(initEvent)
    stream.push(rejection)
    stream.push({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Rate limit reached"],
      api_error_status: 429,
    })
    stream.end()
    const output = await done
    expect(output.status).toBe("failed")
    expect(output.category).toBe("rate_limit")
    expect(output.message).toContain("Subscription window: five hour")
    expect(output.message).toContain("Resets at ")
    expect(output.message).not.toContain("undefined")
  })

  test("SDK success-tagged HTTP 429 remains a failure, not a completed message", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "exhausted" })
    stream.push(initEvent)
    stream.push(rejection)
    stream.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      api_error_status: 429,
    })
    stream.end()
    const output = await done
    expect(output.status).toBe("failed")
    expect(output.category).toBe("rate_limit")
    expect(output.message).toContain("Claude subscription limit reached")
    expect(output.message).toContain("Resets at ")
  })

  test("a quota warning alone must not turn a successful response into an error", async () => {
    const stream = new StreamController()
    const fixture = fixtureSdk([stream])
    const { runtime } = makeRuntime(fixture.module)
    const done = runtime.run({ prompt: "successful request" })
    stream.push(initEvent)
    stream.push({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 1794081600 },
    })
    stream.push({ ...resultEvent, result: "OK" })
    stream.end()
    const output = await done
    expect(output.status).toBe("completed")
    expect(output.resultText).toBe("OK")
  })
})
