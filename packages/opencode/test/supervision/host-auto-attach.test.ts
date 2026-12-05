import { describe, expect } from "bun:test"
import { Deferred, Duration, Effect, Fiber, Layer } from "effect"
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
import { SessionID } from "../../src/session/schema"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import path from "path"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { SupervisionIntervention } from "@opencode-ai/core/supervision/intervention"
import { SpecialAgentSession } from "@opencode-ai/core/special-agent-session"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"

const summary = Layer.succeed(SessionSummary.Service, SessionSummary.Service.of({ summarize: () => Effect.void, diff: () => Effect.succeed([]), computeDiff: () => Effect.succeed([]) }))
const lsp = Layer.succeed(LSP.Service, LSP.Service.of({ init: () => Effect.void, status: () => Effect.succeed([]), hasClients: () => Effect.succeed(false), touchFile: () => Effect.void, diagnostics: () => Effect.succeed({}), diagnosticsFor: () => Effect.succeed({}), hover: () => Effect.succeed(undefined), definition: () => Effect.succeed([]), references: () => Effect.succeed([]), implementation: () => Effect.succeed([]), documentSymbol: () => Effect.succeed([]), workspaceSymbol: () => Effect.succeed([]), prepareCallHierarchy: () => Effect.succeed([]), incomingCalls: () => Effect.succeed([]), outgoingCalls: () => Effect.succeed([]) }))
const mcp = Layer.mock(MCP.Service)({
  status: () => Effect.succeed({}),
  clients: () => Effect.succeed({}),
  instructions: () => Effect.succeed([]),
  tools: () => Effect.succeed({}),
  exactTools: () => Effect.succeed([]),
  invokeTool: () => Effect.die("unexpected MCP"),
  prompts: () => Effect.succeed({}),
  resources: () => Effect.succeed({}),
  resourceTemplates: () => Effect.succeed({}),
  add: () => Effect.succeed({ status: {} }),
  connect: () => Effect.void,
  disconnect: () => Effect.void,
  getPrompt: () => Effect.succeed(undefined),
  readResource: () => Effect.succeed(undefined),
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
const cfg = { provider: { test: { name: "Test", id: "test", env: [], npm: "@ai-sdk/openai-compatible", models: { "test-model": { id: "test-model", name: "Test Model", attachment: false, reasoning: false, temperature: false, tool_call: true, release_date: "2025-01-01", limit: { context: 100000, output: 10000 }, cost: { input: 0, output: 0 }, options: {} } }, options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" } } } }
function providerCfg(url: string) { return { provider: { test: { ...cfg.provider.test, options: { ...cfg.provider.test.options, baseURL: url } } } } }
const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const root = LayerNode.group([SessionPrompt.node, Goal.node, GoalContext.node, GoalAutomation.node, Session.node, SessionProjector.node, MessageV2.node, Snapshot.node, LLM.node, Env.node, AgentSvc.node, Command.node, Permission.node, Plugin.node, Config.node, ProviderSvc.node, LSP.node, MCP.node, FSUtil.node, BackgroundJob.node, SessionStatus.node, SessionRunState.node, SessionExecutionOwner.node, Database.node, SupervisionRepository.node, SupervisionIntervention.node, EventV2Bridge.node, Question.node, Todo.node, ToolRegistry.node, ToolInterrupt.node, Skill.node, Git.node, Ripgrep.node, Format.node, Truncate.node, SessionProcessor.node, Image.node, SessionCompaction.node, SessionRevert.node, Instruction.node, SystemPrompt.node, CrossSpawnSpawner.node, RuntimeFlags.node, SpecialAgentSession.node])
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [[SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp], [RuntimeFlags.node, runtimeFlags]])
const it = testEffect(compiled)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })
const useServerConfig = Effect.fn("test.useServerConfig")(function* () { const { directory: dir } = yield* TestInstance; const llm = yield* TestLLMServer; yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url), experimental: { continuous_supervision: true } })); return { dir, llm } })
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "5 seconds") => pollWithTimeout(Effect.gen(function* () { const status = yield* SessionStatus.Service; const s = yield* status.get(sessionID); return s.type === "busy" ? (true as const) : undefined }), `session ${sessionID} never became busy`, duration)
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

/**
 * T-auto second independent oracle on the production host path (no manual
 * tap/relay/runtime/verdict wiring): an enabled worker's held V1 prompt must
 * produce a provisioned supervision_auditor child, an admitted steer receipt
 * derived from the held prefix, and exactly one later worker request carrying
 * the guidance. Prefix exceeds the scheduler semantic threshold (>48 chars).
 */
describe("CSM host auto-attach second oracle", () => {
  it.instance("held enabled worker yields bound auditor child, admitted steer, and one guided continuation", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const llm = yield* TestLLMServer
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const specialAgents = yield* SpecialAgentSession.Service
      const repository = yield* SupervisionRepository.Service
      const worker = yield* sessions.create({ title: "T-auto second oracle worker" })
      const live = yield* sessions.get(worker.id)
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(live.projectID), workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null, directory: live.directory }
      const policy = { tier: "guidance" as const, model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: true }
      yield* repository.enable({ scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } })
      const prefix = "Second-oracle worker is drafting the migration but has not yet run the independent verification step."
      const guidance = "Before finishing, run the independent verification step against the migration result."
      const workerGate = yield* Deferred.make<void>()
      yield* llm.push(raw({ head: [{ id: "chatcmpl-oracle2-worker", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }, { id: "chatcmpl-oracle2-worker", object: "chat.completion.chunk", choices: [{ delta: { content: prefix } }] }], wait: deferredAsPromise(workerGate), tail: [{ id: "chatcmpl-oracle2-worker", object: "chat.completion.chunk", choices: [{ delta: { content: " natural finish" }, finish_reason: "stop" }] }] }))
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-oracle2-auditor", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }],
          tail: [{
            id: "chatcmpl-oracle2-auditor", object: "chat.completion.chunk",
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0, id: "call-oracle2-auditor", type: "function",
                  function: {
                    name: "supervision_decision",
                    arguments: JSON.stringify({ kind: "steer", confidence: "medium", reason: "Held prefix omits independent verification.", evidenceRefs: ["csm_ev_2"], guidance }),
                  },
                }],
              },
              finish_reason: "tool_calls",
            }],
          }],
        }),
      )
      yield* llm.text("after-oracle2-steer")
      const run = yield* prompt.hostPrompt({ sessionID: worker.id, agent: "build", model: ref, parts: [{ type: "text", text: "Draft the migration." }] }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        yield* waitForBusy(worker.id)
        const receipt = yield* pollWithTimeout(Effect.gen(function* () {
          const history = yield* repository.history(scope, 10)
          return history.find((item) => item.disposition === "admitted" && item.decision.kind === "steer")
        }), "enabled pair never admitted a host steer while the worker was held", "15 seconds")
        expect((receipt.decision as { guidance?: string }).guidance).toBe(guidance)
        const bound = yield* repository.current(scope)
        expect(bound?.auditorSessionID).not.toBeNull()
        expect(bound?.auditorSessionID).not.toBe(worker.id)
        const auditor = yield* sessions.get(SessionID.make(bound!.auditorSessionID!))
        expect(auditor.parentID).toBe(worker.id)
        expect((auditor.metadata as { specialAgent?: string } | undefined)?.specialAgent).toBe("supervision_auditor")
        expect(yield* specialAgents.is(SessionID.make(bound!.auditorSessionID!) as never)).toBe(true)
        const status = yield* SessionStatus.Service
        expect((yield* status.get(worker.id)).type).toBe("busy")
        expect((yield* llm.inputs).some((body) => JSON.stringify(body).includes("supervision_decision"))).toBe(true)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
        yield* llm.wait(3)
        const workers = (yield* llm.inputs).filter((body) => !JSON.stringify(body).includes("supervision_decision"))
        expect(workers.filter((body) => JSON.stringify(body).includes(guidance))).toHaveLength(1)
      } finally {
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 50_000)
})
