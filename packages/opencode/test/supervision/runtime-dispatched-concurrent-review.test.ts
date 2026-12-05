/**
 * T05 runtime-owned concurrent review (LAB ONLY, GREEN).
 *
 * Drives the PRODUCTION dispatch path (not harness-driven): server config
 * with experimental.continuous_supervision, repo.enable with a guidance
 * policy on the test provider route, then a held worker at a TestLLMServer
 * barrier. SupervisionRuntimeGraph auto-dispatches the auditor on relay
 * prefix: a SECOND provider call (the auditor request) appears on the server
 * while the worker is still busy. Deterministic server-side barrier
 * (llm.wait(2) with timeout); no polling, no harness-side auditor generate,
 * no pushMatch for the auditor call.
 *
 * History: first version RED 0/1 — it bypassed the production path (child
 * session without agent/model, no CSM config, no enabled pair), so only the
 * worker call ever arrived. Rewritten to the exact production seams
 * (prompt.ts csmEnabled/CSM flag + repo.enable) and flipped GREEN; the RED
 * proved the gap was fixture setup, not a missing runtime seam.
 */
import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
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
import { SessionStatus } from "../../src/session/status"
import { SessionRunState } from "../../src/session/run-state"
import { Todo } from "../../src/session/todo"
import { ToolRegistry } from "@/tool/registry"
import { ToolInterrupt } from "@/tool/interrupt"
import { Truncate } from "../../src/tool/truncate"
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
import { SessionID } from "../../src/session/schema"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionProcessor } from "../../src/session/processor"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionRevert } from "../../src/session/revert"
import { Instruction } from "../../src/session/instruction"
import { SystemPrompt } from "../../src/session/system"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionSummary } from "../../src/session/summary"
import { Skill } from "../../src/skill"
import { Snapshot } from "../../src/snapshot"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { SpecialAgentSession } from "@opencode-ai/core/special-agent-session"
import * as path from "node:path"

const summary = Layer.succeed(SessionSummary.Service, SessionSummary.Service.of({ summarize: () => Effect.void, diff: () => Effect.succeed([]), computeDiff: () => Effect.succeed([]) }))
const lsp = Layer.succeed(LSP.Service, LSP.Service.of({ init: () => Effect.void, status: () => Effect.succeed([]), hasClients: () => Effect.succeed(false), touchFile: () => Effect.void, diagnostics: () => Effect.succeed({}), diagnosticsFor: () => Effect.succeed({}), hover: () => Effect.succeed(undefined), definition: () => Effect.succeed(undefined), references: () => Effect.succeed([]), implementation: () => Effect.succeed([]), documentSymbol: () => Effect.succeed([]), workspaceSymbol: () => Effect.succeed([]), prepareCallHierarchy: () => Effect.succeed([]), incomingCalls: () => Effect.succeed([]), outgoingCalls: () => Effect.succeed([]), touchFileIfDirty: () => Effect.void } as never))
const mcp = Layer.mock(MCP.Service)({ status: () => Effect.succeed({}), clients: () => Effect.succeed({}), instructions: () => Effect.succeed([]), tools: () => Effect.succeed({}), exactTools: () => Effect.succeed([]), invokeTool: () => Effect.die("unexpected MCP") } as never)

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })
const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const cfg = { provider: { test: { name: "Test", id: "test", env: [], npm: "@ai-sdk/openai-compatible", models: { "test-model": { id: "test-model", name: "Test Model", attachment: false, reasoning: false, temperature: false, tool_call: true, release_date: "2025-01-01", limit: { context: 100000, output: 10000 }, cost: { input: 0, output: 0 }, options: {} } }, options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" } } } }
function providerCfg(url: string) { return { ...cfg, provider: { ...cfg.provider, test: { ...cfg.provider.test, options: { ...cfg.provider.test.options, baseURL: url } } } } }
const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const root = LayerNode.group([SessionPrompt.node, Goal.node, GoalContext.node, GoalAutomation.node, Session.node, SessionProjector.node, MessageV2.node, Snapshot.node, LLM.node, Env.node, AgentSvc.node, Command.node, Permission.node, Plugin.node, Config.node, ProviderSvc.node, LSP.node, MCP.node, FSUtil.node, BackgroundJob.node, SessionStatus.node, SessionRunState.node, SessionExecutionOwner.node, Database.node, SupervisionRepository.node, EventV2Bridge.node, Question.node, Todo.node, ToolRegistry.node, ToolInterrupt.node, Skill.node, Git.node, Ripgrep.node, Format.node, Truncate.node, SessionProcessor.node, Image.node, SessionCompaction.node, SessionRevert.node, Instruction.node, SystemPrompt.node, CrossSpawnSpawner.node, RuntimeFlags.node, SpecialAgentSession.node])
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [[SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp], [RuntimeFlags.node, runtimeFlags]])
const it = testEffect(compiled)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

describe("CSM runtime-dispatched concurrent review (LAB ONLY)", () => {
  it.instance("production graph auto-dispatches the auditor on relay prefix while worker is held", () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repo = yield* SupervisionRepository.Service
      const worker = yield* sessions.create({ title: "Runtime worker", agent: "build",
        model: { id: ref.modelID, providerID: ref.providerID, variant: "default" } })
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(worker.projectID),
        workspaceID: worker.workspaceID ? WorkspaceID.make(worker.workspaceID) : null, directory: worker.directory }
      yield* repo.enable({ scope, expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: true },
        policy: { tier: "guidance", allowCrossRoute: true, model: Model.Ref.make({
          providerID: Provider.ID.make("test"), id: Model.ID.make("test-model"),
        }) } })
      const workerGate = yield* Deferred.make<void>()
      // Worker stream only: partial-prefix, then held at the barrier.
      yield* llm.push(raw({ head: [{ id: "chatcmpl-rt", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }, { id: "chatcmpl-rt", object: "chat.completion.chunk", choices: [{ delta: { content: "partial-prefix that exceeds the forty-eight char semantic boundary for review scheduling" } }] }], wait: deferredAsPromise(workerGate), tail: [{ id: "chatcmpl-rt", object: "chat.completion.chunk", choices: [{ delta: { content: "natural-finish" }, finish_reason: "stop" }] }] }))
      yield* llm.text("unused-fallback")
      const workerRun = yield* prompt.hostPrompt({ sessionID: worker.id, agent: "build", model: ref, parts: [{ type: "text", text: "work" }] }).pipe(Effect.forkChild)
      // Deterministic server-side barrier: resolves only when the runtime
      // graph itself issues the auditor provider call. No harness-side
      // auditor generate, no pushMatch for an auditor call, no polling.
      const secondCall = yield* Effect.exit(llm.wait(2).pipe(Effect.timeout("10 seconds")))
      expect(Exit.isSuccess(secondCall)).toBe(true)
      expect(yield* llm.calls).toBeGreaterThanOrEqual(2)
      const status = yield* SessionStatus.Service
      expect((yield* status.get(worker.id)).type).toBe("busy")
      yield* Deferred.succeed(workerGate, void 0)
      yield* Fiber.join(workerRun)
    }), 30_000)
})
