import { describe, expect } from "bun:test"
import { Deferred, Duration, Effect, Fiber, Layer } from "effect"
import { SessionID } from "@/session/schema"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { raw, TestLLMServer } from "../lib/llm-server"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Command } from "../../src/command"
import { Config } from "../../src/config/config"
import { Env } from "../../src/env"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Format } from "../../src/format"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "../../src/provider/provider"
import { Question } from "../../src/question"
import { Session } from "@/session/session"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionCompaction } from "../../src/session/compaction"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { SystemPrompt } from "../../src/session/system"
import { Skill } from "../../src/skill"
import { Snapshot } from "../../src/snapshot"
import { Todo } from "../../src/session/todo"
import { ToolInterrupt } from "@/tool/interrupt"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Database } from "@opencode-ai/core/database/database"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Goal } from "@opencode-ai/core/goal"
import { GoalContext } from "@opencode-ai/core/goal/context"
import { GoalAutomation } from "@opencode-ai/core/goal/automation"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { BackgroundJob } from "@/background/job"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import path from "path"
import { createObservationRelay } from "../../src/supervision/observation-relay"
import { observeWorkerSession } from "../../src/supervision/processor-tap"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)
const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    diagnosticsFor: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)
const mcp = Layer.mock(MCP.Service)({
  status: () => Effect.succeed({}),
  clients: () => Effect.succeed({}),
  instructions: () => Effect.succeed([]),
  tools: () => Effect.succeed({}),
  exactTools: () => Effect.succeed([]),
  invokeTool: () => Effect.die("unexpected MCP tool invocation"),
  prompts: () => Effect.succeed({}),
  resources: () => Effect.succeed({}),
  resourceTemplates: () => Effect.succeed({}),
  add: () => Effect.succeed({ status: {} }),
  connect: () => Effect.void,
  disconnect: () => Effect.void,
  getPrompt: () => Effect.succeed(undefined as never),
  readResource: () => Effect.succeed(undefined as never),
  startAuth: () => Effect.die("unexpected auth"),
  authenticate: () => Effect.die("unexpected auth"),
  finishAuth: () => Effect.die("unexpected auth"),
  removeAuth: () => Effect.void,
  supportsOAuth: () => Effect.succeed(false),
  hasStoredTokens: () => Effect.succeed(false),
  getAuthStatus: () => Effect.succeed("not_authenticated"),
})
const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })
const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" },
    },
  },
}
function providerCfg(url: string) {
  return { ...cfg, provider: { ...cfg.provider, test: { ...cfg.provider.test, options: { ...cfg.provider.test.options, baseURL: url } } } }
}
const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const root = LayerNode.group([
  SessionPrompt.node, Goal.node, GoalContext.node, GoalAutomation.node, Session.node, SessionProjector.node,
  MessageV2.node, Snapshot.node, LLM.node, Env.node, AgentSvc.node, Command.node, Permission.node, Plugin.node,
  Config.node, ProviderSvc.node, LSP.node, MCP.node, FSUtil.node, BackgroundJob.node, SessionStatus.node,
  SessionRunState.node, SessionExecutionOwner.node, Database.node, EventV2Bridge.node, Question.node, Todo.node,
  ToolRegistry.node, ToolInterrupt.node, Skill.node, Git.node, Ripgrep.node, Format.node, Truncate.node,
  SessionProcessor.node, Image.node, SessionCompaction.node, SessionRevert.node, Instruction.node, SystemPrompt.node,
  CrossSpawnSpawner.node, RuntimeFlags.node,
])
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [
  [SessionSummary.node, summary],
  [LSP.node, lsp],
  [MCP.node, mcp],
  [RuntimeFlags.node, runtimeFlags],
])
const it = testEffect(compiled)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, text)
})
const useServerConfig = Effect.fn("test.useServerConfig")(function* () {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url) }))
  return { dir, llm }
})
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "5 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

describe("CSM processor observation", () => {
  it.instance("worker prefix reaches the supervision relay before natural finish", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const llm = yield* TestLLMServer
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const parent = yield* sessions.create({ title: "Observed parent" })
      const child = yield* sessions.create({ parentID: parent.id, title: "Observed worker" })
      const gate = yield* Deferred.make<void>()
      yield* llm.push(raw({ head: [{ id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
        { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "partial-prefix" } }] }],
        wait: deferredAsPromise(gate), tail: [{ id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "natural-finish" }, finish_reason: "stop" }] }] }))
      yield* llm.text("unused-fallback")
      const relay = createObservationRelay({ notify: () => {} })
      const attached = relay.attach({
        frontier: {
          workerSessionID: child.id, supervisionID: Supervision.ID.make("csm_observed_relay"), epoch: 1,
          objectiveRevision: 1, workerRootMessageID: SessionMessage.ID.make("msg_observed_root"), executionGeneration: 1, attemptID: "attempt-1",
        },
        originSessionID: child.id,
      })
      if (!attached.ok) throw new Error(`relay attach failed: ${attached.reason}`)
      const handle = attached.handle
      const releaseTap = observeWorkerSession(child.id, (event) => {
        relay.offer(handle, { ...event, capturedAt: Date.now() })
      })
      try {
        const worker = yield* prompt.hostPrompt({ sessionID: child.id, agent: "build", model: ref, parts: [{ type: "text", text: "work" }] }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* waitForBusy(child.id)
      const seen = yield* pollWithTimeout(
        Effect.sync((): string | undefined => {
          const window = relay.snapshot({ workerSessionID: child.id, supervisionID: Supervision.ID.make("csm_observed_relay"), epoch: 1 }, 0)
          const text = window.events.map((event) => event.text ?? "").join("")
          return text.includes("partial-prefix") ? text : undefined
        }),
        "relay never observed the worker prefix before release",
        "5 seconds",
      )
      expect(seen).toContain("partial-prefix")
      expect(yield* llm.calls).toBeGreaterThanOrEqual(1)
      yield* Deferred.succeed(gate, void 0)
      yield* Fiber.join(worker)
      } finally {
        releaseTap()
      }
    }), 30_000)
})
