import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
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
import { SessionMessage } from "@opencode-ai/schema/session-message"
import path from "path"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { SupervisionIntervention } from "@opencode-ai/core/supervision/intervention"
import { SpecialAgentSession } from "@opencode-ai/core/special-agent-session"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { Supervision } from "@opencode-ai/schema/supervision"
import { materializeDecision, type ReviewContext } from "@opencode-ai/core/supervision/decision"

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
const cfg = { provider: { test: { name: "Test", id: "test", env: [], npm: "@ai-sdk/openai-compatible", models: { "test-model": { id: "test-model", name: "Test Model", attachment: false, reasoning: false, temperature: false, tool_call: true, release_date: "2025-01-01", limit: { context: 100000, output: 10000 }, cost: { input: 0, output: 0 }, options: {} } }, options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" } } } }
function providerCfg(url: string) { return { provider: { test: { ...cfg.provider.test, options: { ...cfg.provider.test.options, baseURL: url } } } } }
const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const root = LayerNode.group([SessionPrompt.node, Goal.node, GoalContext.node, GoalAutomation.node, Session.node, SessionProjector.node, MessageV2.node, Snapshot.node, LLM.node, Env.node, AgentSvc.node, Command.node, Permission.node, Plugin.node, Config.node, ProviderSvc.node, LSP.node, MCP.node, FSUtil.node, BackgroundJob.node, SessionStatus.node, SessionRunState.node, SessionExecutionOwner.node, Database.node, SupervisionRepository.node, SupervisionIntervention.node, EventV2Bridge.node, Question.node, Todo.node, ToolRegistry.node, ToolInterrupt.node, Skill.node, Git.node, Ripgrep.node, Format.node, Truncate.node, SessionProcessor.node, Image.node, SessionCompaction.node, SessionRevert.node, Instruction.node, SystemPrompt.node, CrossSpawnSpawner.node, RuntimeFlags.node, SpecialAgentSession.node])
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [[SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp], [RuntimeFlags.node, runtimeFlags]])
const it = testEffect(compiled)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })
const useServerConfig = Effect.fn("test.useServerConfig")(function* () { const { directory: dir } = yield* TestInstance; const llm = yield* TestLLMServer; yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url), experimental: { continuous_supervision: true } })); return { dir, llm } })

const setupPair = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const repository = yield* SupervisionRepository.Service
  const worker = yield* sessions.create({ title: "T09 boundary worker" })
  const live = yield* sessions.get(worker.id)
  const scope = { workerSessionID: worker.id, projectID: ProjectID.make(live.projectID), workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null, directory: live.directory }
  const policy = { tier: "guidance" as const, model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: true }
  const pair = yield* repository.enable({ scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } })
  return { worker, scope, pair }
})

const reviewContext = (pair: { key: Supervision.PairKey; objectiveRevision: number }): ReviewContext => ({
  anchor: { ...pair.key, objectiveRevision: pair.objectiveRevision, workerRootMessageID: SessionMessage.ID.make("msg_t09_root"), executionGeneration: 3, attemptID: "attempt-t09", sequence: 2 },
  evidenceRefs: ["csm_ev_2"],
  offeredActions: [],
  allowed: ["observe", "steer"],
})

/**
 * T09-T15 hard-boundary negatives (coordinator-owned, durable Core
 * contracts only — no host-graph, prompt, or supervisor source edits):
 * enforced tier refused in guidance pairs, hard-kind verdicts rejected,
 * observe can never mint admission, objective amendment supersedes issued
 * verdicts, and stale generations cannot admit.
 */
describe("CSM T09-T15 hard-boundary negatives", () => {
  it.instance("enforced-tier policy is refused at enable time in guidance-only Lab scope", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const sessions = yield* Session.Service
      const repository = yield* SupervisionRepository.Service
      const worker = yield* sessions.create({ title: "T09 enforced worker" })
      const live = yield* sessions.get(worker.id)
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(live.projectID), workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null, directory: live.directory }
      const rejected = yield* repository.enable({
        scope,
        policy: { tier: "enforced" as const, model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: true },
        expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true },
      }).pipe(Effect.flip)
      expect(["unsupported_target", "conflict"]).toContain(rejected.code)
      expect(yield* repository.current(scope)).toBeUndefined()
    }), 30_000)

  it.instance("hard-kind verdicts (interrupt/veto/approve) are rejected in a guidance pair", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const { scope, pair } = yield* setupPair
      const repo = yield* SupervisionRepository.Service
      const intervention = yield* SupervisionIntervention.Service
      for (const kind of ["interrupt", "veto", "approve_action", "object_completion"] as const) {
        const raw = kind === "approve_action" || kind === "veto"
          ? { kind, confidence: "high" as const, reason: `Hard kind ${kind} must not steer.`, evidenceRefs: ["csm_ev_2"], targetID: "no-such-target" }
          : { kind, confidence: "high" as const, reason: `Hard kind ${kind} must not steer.`, evidenceRefs: ["csm_ev_2"], guidance: "Do not apply." }
        const verdict = materializeDecision(raw, { ...reviewContext(pair), allowed: ["observe", "steer", "interrupt", "veto", "approve_action", "object_completion"] }, Date.now())
        if (!verdict.ok) continue
        const applied = yield* intervention.apply({
          scope, decision: verdict.value,
          admit: () => Effect.succeed({ sessionID: scope.workerSessionID }),
        }).pipe(Effect.flip)
        expect(applied).toBeDefined()
        const stored = yield* repo.receipt(scope, verdict.value.id)
        expect(stored?.disposition).not.toBe("admitted")
      }
      const history = yield* repo.history(scope, 10)
      expect(history.filter((item) => item.disposition === "admitted")).toHaveLength(0)
    }), 30_000)

  it.instance("observe verdicts can record but never mint an admitted intervention", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const { scope, pair } = yield* setupPair
      const repo = yield* SupervisionRepository.Service
      const intervention = yield* SupervisionIntervention.Service
      const verdict = materializeDecision({
        kind: "observe", confidence: "low",
        reason: "Productive work continues; no intervention.",
        evidenceRefs: [],
      }, { ...reviewContext(pair), allowed: ["observe", "steer"] }, Date.now())
      if (!verdict.ok) throw new Error(`valid observe verdict rejected: ${verdict.reason}`)
      const applied = yield* intervention.apply({
        scope, decision: verdict.value,
        admit: () => Effect.succeed({ sessionID: scope.workerSessionID }),
      }).pipe(Effect.flip)
      expect(applied).toBeDefined()
      const history = yield* repo.history(scope, 10)
      expect(history.filter((item) => item.disposition === "admitted")).toHaveLength(0)
    }), 30_000)

  it.instance("objective amendment supersedes a previously issued verdict", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const { scope, pair } = yield* setupPair
      const repo = yield* SupervisionRepository.Service
      const intervention = yield* SupervisionIntervention.Service
      const verdict = materializeDecision({
        kind: "steer", confidence: "medium",
        reason: "Steer anchored to the old objective.",
        evidenceRefs: ["csm_ev_2"], guidance: "Verify against the old objective.",
      }, reviewContext(pair), Date.now())
      if (!verdict.ok) throw new Error(`valid verdict rejected: ${verdict.reason}`)
      yield* repo.recordDecision(scope, verdict.value)
      const current = yield* repo.current(scope)
      if (!current) throw new Error("pair missing")
      yield* repo.amendObjective({ scope, key: current.key, expectedRevision: current.revision })
      const applied = yield* intervention.apply({
        scope, decision: verdict.value,
        admit: () => Effect.succeed({ sessionID: scope.workerSessionID }),
      }).pipe(Effect.flip)
      expect(applied).toBeDefined()
      const stored = yield* repo.receipt(scope, verdict.value.id)
      expect(stored?.disposition).toBe("superseded")
    }), 30_000)

  it.instance("stale objective revision cannot mint admission; generation fencing is host-owned", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const { scope, pair } = yield* setupPair
      const repo = yield* SupervisionRepository.Service
      const intervention = yield* SupervisionIntervention.Service
      // Durable admission fences on pair key (worker/supervision/epoch) plus
      // objectiveRevision — NOT on executionGeneration. Generation staleness
      // is fenced by the host review path (runtime-graph recheck of liveOwner
      // vs review-time owner), which is supervisor-owned and out of scope for
      // this durable-layer negative. A stale objectiveRevision fails closed.
      const staleContext: ReviewContext = {
        ...reviewContext(pair),
        anchor: { ...reviewContext(pair).anchor, objectiveRevision: pair.objectiveRevision + 1 },
      }
      const verdict = materializeDecision({
        kind: "steer", confidence: "medium",
        reason: "Steer anchored to a future objective revision.",
        evidenceRefs: ["csm_ev_2"], guidance: "Verify before finishing.",
      }, staleContext, Date.now())
      if (!verdict.ok) throw new Error(`valid verdict rejected: ${verdict.reason}`)
      const applied = yield* intervention.apply({
        scope, decision: verdict.value,
        admit: () => Effect.succeed({ sessionID: scope.workerSessionID }),
      }).pipe(Effect.flip)
      expect(applied).toBeDefined()
      const history = yield* repo.history(scope, 10)
      expect(history.filter((item) => item.disposition === "admitted")).toHaveLength(0)
      const stored = yield* repo.receipt(scope, verdict.value.id)
      expect(stored).toBeUndefined()
    }), 30_000)
})
