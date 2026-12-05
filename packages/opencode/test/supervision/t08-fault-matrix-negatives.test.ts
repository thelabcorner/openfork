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
import { SessionMessage } from "@opencode-ai/schema/session-message"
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
import { materializeDecision, type ReviewContext } from "@opencode-ai/core/supervision/decision"
import { Supervision } from "@opencode-ai/schema/supervision"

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

const setupPair = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const repository = yield* SupervisionRepository.Service
  const worker = yield* sessions.create({ title: "T08 negatives worker" })
  const live = yield* sessions.get(worker.id)
  const scope = { workerSessionID: worker.id, projectID: ProjectID.make(live.projectID), workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null, directory: live.directory }
  const policy = { tier: "guidance" as const, model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: true }
  const pair = yield* repository.enable({ scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } })
  return { worker, scope, pair, repository }
})

const reviewContext = (pair: { key: Supervision.PairKey; objectiveRevision: number }): ReviewContext => ({
  anchor: { ...pair.key, objectiveRevision: pair.objectiveRevision, workerRootMessageID: SessionMessage.ID.make("msg_neg_root"), executionGeneration: 7, attemptID: "attempt-neg", sequence: 4 },
  evidenceRefs: ["csm_ev_2"],
  offeredActions: [],
  allowed: ["observe", "steer"],
})

/**
 * T08 bounded-recovery fault-matrix negatives (coordinator-owned, durable
 * Core contracts only — no host-graph, prompt, or supervisor source edits):
 * forged evidence refs, stale-epoch admission replay, disabled admission,
 * and fabricated unreserved issued->admitted transitions all fail closed.
 */
describe("CSM T08 durable admission negatives", () => {
  it.instance("foreign evidence refs are rejected and never recorded", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const { scope, pair } = yield* setupPair
      const repository = yield* SupervisionRepository.Service
      const bad = materializeDecision({
        kind: "steer", confidence: "medium",
        reason: "Forged evidence ref must not steer.",
        evidenceRefs: ["csm_ev_forged"], guidance: "Apply the forged result.",
      }, reviewContext(pair), Date.now())
      expect(bad.ok).toBe(false)
      const history = yield* repository.history(scope, 10)
      expect(history).toHaveLength(0)
    }), 30_000)

  it.instance("stale-epoch admission replay is idempotent and never double-admits", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const { scope, pair } = yield* setupPair
      void pair
      const repo = yield* SupervisionRepository.Service
      const intervention = yield* SupervisionIntervention.Service
      const current = yield* repo.current(scope)
      if (!current) throw new Error("pair missing")
      const verdict = materializeDecision({
        kind: "steer", confidence: "medium",
        reason: "Real steer for replay fencing.",
        evidenceRefs: ["csm_ev_2"], guidance: "Verify once, then continue.",
      }, reviewContext(current), Date.now())
      if (!verdict.ok) throw new Error(`valid verdict rejected: ${verdict.reason}`)
      let calls = 0
      const admit = () => Effect.sync(() => { calls++ }).pipe(Effect.as({ sessionID: current.key.workerSessionID }))
      const first = yield* intervention.apply({ scope, decision: verdict.value, admit })
      expect(first.receipt.disposition).toBe("admitted")
      // Replay after admission fails closed WITHOUT re-invoking the host
      // callback: exactly-once delivery, one durable row. The Core owner
      // rejects non-issued replays with conflict/decision_not_freshly_issued.
      const replay = yield* intervention.apply({ scope, decision: verdict.value, admit }).pipe(Effect.flip)
      expect(replay.code).toBe("conflict")
      expect(calls).toBe(1)
      const decisions = yield* repo.history(scope, 10)
      expect(decisions.filter((item) => item.decision.id === verdict.value.id)).toHaveLength(1)
    }), 30_000)

  it.instance("admission after disable fails closed and stays unknown, never admitted", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const { scope } = yield* setupPair
      const repo = yield* SupervisionRepository.Service
      const intervention = yield* SupervisionIntervention.Service
      const current = yield* repo.current(scope)
      if (!current) throw new Error("pair missing")
      const verdict = materializeDecision({
        kind: "steer", confidence: "medium",
        reason: "Steer racing disable.",
        evidenceRefs: ["csm_ev_2"], guidance: "Verify before finishing.",
      }, reviewContext(current), Date.now())
      if (!verdict.ok) throw new Error(`valid verdict rejected: ${verdict.reason}`)
      yield* repo.disable({ scope, key: current.key, expectedRevision: current.revision })
      const admitted = yield* intervention.apply({
        scope, decision: verdict.value,
        admit: () => Effect.succeed({ sessionID: scope.workerSessionID }),
      }).pipe(Effect.flip)
      expect(admitted).toBeDefined()
      const stored = yield* repo.receipt(scope, verdict.value.id)
      expect(stored?.disposition).not.toBe("admitted")
    }), 30_000)

  it.instance("unreserved issued->admitted transition is rejected without a host callback", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const { scope } = yield* setupPair
      const repo = yield* SupervisionRepository.Service
      const current = yield* repo.current(scope)
      if (!current) throw new Error("pair missing")
      const verdict = materializeDecision({
        kind: "steer", confidence: "medium",
        reason: "Direct transition without reservation.",
        evidenceRefs: ["csm_ev_2"], guidance: "Verify before finishing.",
      }, reviewContext(current), Date.now())
      if (!verdict.ok) throw new Error(`valid verdict rejected: ${verdict.reason}`)
      yield* repo.recordDecision(scope, verdict.value)
      const direct = yield* repo.transition({
        scope, id: verdict.value.id, key: current.key,
        expected: "issued", next: "admitted", detail: "no reservation",
      }).pipe(Effect.flip)
      expect(direct.code).toBe("invalid_transition")
      const stored = yield* repo.receipt(scope, verdict.value.id)
      expect(stored?.disposition).toBe("issued")
    }), 30_000)
})

describe("CSM T08 worker SPAD/Goal non-interference guard", () => {
  it.instance("held worker with unrecovered SPAD prefix still yields exactly one admitted outcome, never a duplicate", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const llm = yield* TestLLMServer
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repository = yield* SupervisionRepository.Service
      const worker = yield* sessions.create({ title: "T08 repetition worker" })
      const live = yield* sessions.get(worker.id)
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(live.projectID), workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null, directory: live.directory }
      const policy = { tier: "guidance" as const, model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: true }
      yield* repository.enable({ scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } })
      const prefix = "Repeating the same draft step over and over without verification evidence yet again and again."
      const guidance = "Break the repetition: run one independent verification instead of repeating the draft."
      const workerGate = yield* Deferred.make<void>()
      yield* llm.push(raw({ head: [{ id: "chatcmpl-repeat-worker", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }, { id: "chatcmpl-repeat-worker", object: "chat.completion.chunk", choices: [{ delta: { content: prefix } }] }], wait: deferredAsPromise(workerGate), tail: [{ id: "chatcmpl-repeat-worker", object: "chat.completion.chunk", choices: [{ delta: { content: " natural finish" }, finish_reason: "stop" }] }] }))
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-repeat-auditor", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }],
          tail: [{ id: "chatcmpl-repeat-auditor", object: "chat.completion.chunk", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-repeat-auditor", type: "function", function: { name: "supervision_decision", arguments: JSON.stringify({ kind: "steer", confidence: "medium", reason: "Held worker repeats without verification.", evidenceRefs: ["csm_ev_2"], guidance }) } }] }, finish_reason: "tool_calls" }] }],
        }),
      )
      yield* llm.text("after-repeat-steer")
      const run = yield* prompt.hostPrompt({ sessionID: worker.id, agent: "build", model: ref, parts: [{ type: "text", text: "Draft repeatedly." }] }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        yield* waitForBusy(worker.id)
        const receipt = yield* pollWithTimeout(Effect.gen(function* () {
          const history = yield* repository.history(scope, 10)
          return history.find((item) => item.disposition === "admitted" && item.decision.kind === "steer")
        }), "repeating worker never admitted a host steer", "15 seconds")
        expect((receipt.decision as { guidance?: string }).guidance).toBe(guidance)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
        yield* llm.wait(3)
        const histories = yield* repository.history(scope, 10)
        expect(histories.filter((item) => item.disposition === "admitted")).toHaveLength(1)
        const workers = (yield* llm.inputs).filter((body) => !JSON.stringify(body).includes("supervision_decision"))
        expect(workers.filter((body) => JSON.stringify(body).includes(guidance))).toHaveLength(1)
      } finally {
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 50_000)
})
