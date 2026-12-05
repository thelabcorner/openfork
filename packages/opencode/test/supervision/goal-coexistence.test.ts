import { describe, expect } from "bun:test"
import { Deferred, Duration, Effect, Fiber, Layer } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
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
import { EventTable } from "@opencode-ai/core/event/sql"
import { MaintenanceUsageTable, UsageRecordTable } from "@opencode-ai/core/usage/sql"
import { and, eq } from "drizzle-orm"
import { SessionInputTable } from "@opencode-ai/core/session/sql"
import { SessionTurnProvenance } from "@opencode-ai/schema/session-turn-provenance"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Goal } from "@opencode-ai/core/goal"
import { GoalContext } from "@opencode-ai/core/goal/context"
import { GoalAutomation } from "@opencode-ai/core/goal/automation"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { BackgroundJob } from "@/background/job"
import { MessageID, SessionID } from "@/session/schema"
import { SessionTurnProvenance as V1TurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import path from "path"
import { createObservationRelay } from "../../src/supervision/observation-relay"
import { observeWorkerAttempt, observeWorkerSession, type WorkerAttemptSignal } from "../../src/supervision/processor-tap"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { SupervisionIntervention } from "@opencode-ai/core/supervision/intervention"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { makeSupervisionAuditorRuntime } from "../../src/supervision/auditor-runtime"
import { SupervisionRuntimeGraph } from "../../src/supervision/runtime-graph"
import { buildAuditorPrompt } from "@opencode-ai/core/supervision/auditor-prompt"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { Message } from "@opencode-ai/llm"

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
function providerCfg(url: string) { return { ...cfg, provider: { ...cfg.provider, test: { ...cfg.provider.test, options: { ...cfg.provider.test.options, baseURL: url } } } } }
const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const root = LayerNode.group([SessionPrompt.node, Goal.node, GoalContext.node, GoalAutomation.node, Session.node, SessionProjector.node, MessageV2.node, Snapshot.node, LLM.node, Env.node, AgentSvc.node, Command.node, Permission.node, Plugin.node, Config.node, ProviderSvc.node, LSP.node, MCP.node, FSUtil.node, BackgroundJob.node, SessionStatus.node, SessionRunState.node, SessionExecutionOwner.node, Database.node, SupervisionRepository.node, SupervisionIntervention.node, SupervisionRuntimeGraph.node, EventV2Bridge.node, Question.node, Todo.node, ToolRegistry.node, ToolInterrupt.node, Skill.node, Git.node, Ripgrep.node, Format.node, Truncate.node, SessionProcessor.node, Image.node, SessionCompaction.node, SessionRevert.node, Instruction.node, SystemPrompt.node, CrossSpawnSpawner.node, RuntimeFlags.node])
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [[SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp], [RuntimeFlags.node, runtimeFlags]])
const it = testEffect(compiled)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })
const useServerConfig = Effect.fn("test.useServerConfig")(function* () { const { directory: dir } = yield* TestInstance; const llm = yield* TestLLMServer; yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url) })); return { dir, llm } })
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "5 seconds") => pollWithTimeout(Effect.gen(function* () { const status = yield* SessionStatus.Service; const s = yield* status.get(sessionID); return s.type === "busy" ? (true as const) : undefined }), `session ${sessionID} never became busy`, duration)
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

describe("CSM and focused Goal noninterference", () => {
  const prepare = Effect.fn("test.prepareCSMGoalPair")(function* (title: string) {
    const { directory: dir } = yield* TestInstance
    const llm = yield* TestLLMServer
    yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      ...providerCfg(llm.url),
      experimental: { continuous_supervision: true },
    }))
    const sessions = yield* Session.Service
    const repository = yield* SupervisionRepository.Service
    const worker = yield* sessions.create({ title })
    const live = yield* sessions.get(worker.id)
    const scope = {
      workerSessionID: worker.id,
      projectID: ProjectID.make(live.projectID),
      workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null,
      directory: live.directory,
    }
    const pair = yield* repository.enable({
      scope,
      policy: {
        tier: "guidance",
        model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }),
        allowCrossRoute: true,
      },
      expectedRevision: 0,
      consent: { experimentalOptIn: true, dataSharing: true },
    })
    return { worker, scope, pair, llm }
  })

  const createActiveGoal = Effect.fn("test.createActiveGoal")(function* (worker: Session.Info) {
    const goals = yield* Goal.Service
    const created = yield* goals.create({
      projectID: worker.projectID,
      title: "Independent Goal authority test",
      objective: "Verify that canonical Goal Mode remains the sole autonomous supervisor",
      criteria: ["Goal Mode independently verifies completion"],
    })
    const active = yield* goals.transition({
      id: created.goal.id, expectedRevision: created.goal.revision, action: "start",
    })
    return active
  })

  it.instance("existing focused active Goal prevents auditor activation even for a durably enabled pair", () =>
    Effect.gen(function* () {
      const { worker, scope, pair, llm } = yield* prepare("CSM must not take ownership of Goal worker")
      const goals = yield* Goal.Service
      const prompt = yield* SessionPrompt.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const repo = yield* SupervisionRepository.Service
      const goal = yield* createActiveGoal(worker)
      yield* goals.focus({ goalID: goal.goal.id, sessionID: worker.id })
      expect((yield* goals.focusedLifecycle(worker.id))?.status).toBe("active")
      const held = yield* Deferred.make<void>()
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-goal-worker", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-goal-worker", object: "chat.completion.chunk",
            choices: [{ delta: { content: "The active Goal worker must not receive an unrelated supervisor verdict." } }] },
        ],
        wait: deferredAsPromise(held),
        tail: [{ id: "chatcmpl-goal-worker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " Done." }, finish_reason: "stop" }] }],
      }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Continue this work under its already focused Goal." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        // SessionPrompt already suppresses CSM before invoking startAttempt
        // when a Goal is focused. There is no live attachment to classify.
        expect(graph.activationFailure(worker.id)).toBeUndefined()
        expect(graph.liveStatus(worker.id)).toBeUndefined()
        expect((yield* repo.current(scope))?.key).toEqual(pair.key)
        expect((yield* repo.current(scope))?.auditorSessionID).toBeNull()
        expect((yield* llm.inputs)).toHaveLength(1)
        expect((yield* goals.focusedLifecycle(worker.id))?.status).toBe("active")
      } finally {
        yield* goals.unfocus({ sessionID: worker.id })
        yield* Deferred.succeed(held, undefined)
        yield* Fiber.join(run)
      }
      expect((yield* llm.inputs)).toHaveLength(1)
      expect((yield* repo.history(scope, 10)).some(item => item.disposition === "admitted")).toBe(false)
      expect((yield* goals.get(goal.goal.id)).goal.status).toBe("active")
    }), 45_000)

  it.instance("focusing a Goal while independent review is held cancels only CSM and bars the late steer", () =>
    Effect.gen(function* () {
      const { worker, scope, pair, llm } = yield* prepare("Goal focus during CSM review")
      const goals = yield* Goal.Service
      const repo = yield* SupervisionRepository.Service
      const prompt = yield* SessionPrompt.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const workerGate = yield* Deferred.make<void>()
      const auditorGate = yield* Deferred.make<void>()
      const guidance = "STALE_CSM_GUIDANCE_AFTER_FOCUS"
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-goal-midworker", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-goal-midworker", object: "chat.completion.chunk", choices: [{ delta: {
            content: "The worker is doing its task before a separate Goal becomes focused; the later supervision verdict is obsolete."
          } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-goal-midworker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " worker settled" }, finish_reason: "stop" }] }],
      }))
      yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-goal-midauditor", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] }],
          wait: deferredAsPromise(auditorGate),
          tail: [{ id: "chatcmpl-goal-midauditor", object: "chat.completion.chunk", choices: [{
            delta: { tool_calls: [{
              index: 0, id: "call-goal-stale-steer", type: "function",
              function: { name: "supervision_decision", arguments: JSON.stringify({
                kind: "steer", confidence: "medium", reason: "This was valid before Goal focus.",
                evidenceRefs: ["csm_ev_2"], guidance,
              }) },
            }] }, finish_reason: "tool_calls",
          }] }],
        }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Complete one normal worker step." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(2)
        yield* pollWithTimeout(Effect.sync(() =>
          graph.liveStatus(worker.id)?.phase === "reviewing" ? true : undefined
        ), "supervisor never reviewed the held worker", "7 seconds")
        const goal = yield* createActiveGoal(worker)
        yield* goals.focus({ goalID: goal.goal.id, sessionID: worker.id })
        const withheld = yield* pollWithTimeout(Effect.sync(() =>
          graph.activationFailure(worker.id)
        ), "Goal focus did not suspend active CSM auditor", "7 seconds")
        expect(withheld.pair).toEqual(pair.key)
        expect(withheld.reason).toBe("focused_goal_active")
        expect(graph.liveStatus(worker.id)).toBeUndefined()
        yield* Deferred.succeed(auditorGate, undefined)
        expect((yield* repo.history(scope, 10)).some(item => item.disposition === "admitted")).toBe(false)
        expect((yield* goals.focusedLifecycle(worker.id))?.status).toBe("active")
      } finally {
        yield* goals.unfocus({ sessionID: worker.id })
        yield* Deferred.succeed(auditorGate, undefined)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
      }
      expect((yield* llm.inputs).filter(body => JSON.stringify(body).includes(guidance))).toHaveLength(0)
      expect((yield* repo.history(scope, 10)).some(item => item.disposition === "admitted")).toBe(false)
      yield* pollWithTimeout(Effect.sync(() =>
        graph.activationFailure(worker.id) === undefined ? true : undefined
      ), "unfocused Goal left a stale activation diagnostic", "5 seconds")
    }), 50_000)

  it.instance("draft Goal focused mid-review is guarded when it transitions active, with no late steering", () =>
    Effect.gen(function* () {
      const { worker, scope, pair, llm } = yield* prepare("Goal start after draft focus")
      const goals = yield* Goal.Service
      const prompt = yield* SessionPrompt.Service
      const repo = yield* SupervisionRepository.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const workerGate = yield* Deferred.make<void>()
      const auditorGate = yield* Deferred.make<void>()
      const guidance = "NEVER_DELIVER_AFTER_GOAL_START"
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-draft-worker", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-draft-worker", object: "chat.completion.chunk",
            choices: [{ delta: { content:
              "The normal worker is still streaming when a previously draft Goal is started." } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-draft-worker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " naturally done" }, finish_reason: "stop" }] }],
      }))
      yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-draft-auditor", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] }],
          wait: deferredAsPromise(auditorGate),
          tail: [{ id: "chatcmpl-draft-auditor", object: "chat.completion.chunk",
            choices: [{ delta: { tool_calls: [{
              index: 0, id: "call-draft-auditor", type: "function",
              function: { name: "supervision_decision", arguments: JSON.stringify({
                kind: "steer", confidence: "medium", evidenceRefs: ["csm_ev_2"],
                reason: "Now obsolete because the Goal became active.", guidance,
              }) },
            }] }, finish_reason: "tool_calls" }] }],
        }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Produce one normal assistant response." }],
      }).pipe(Effect.forkChild)
      let startedGoalID: Goal.ID | undefined
      try {
        yield* llm.wait(2)
        yield* pollWithTimeout(Effect.sync(() =>
          graph.liveStatus(worker.id)?.phase === "reviewing" ? true : undefined
        ), "supervision review failed to overlap worker", "7 seconds")
        const draft = yield* goals.create({
          projectID: worker.projectID,
          title: "Goal started after focus",
          objective: "Keep the Goal auditor separate from CSM",
          criteria: ["Canonical Goal review remains authoritative"],
        })
        startedGoalID = draft.goal.id
        yield* goals.focus({ goalID: draft.goal.id, sessionID: worker.id })
        expect((yield* goals.focusedLifecycle(worker.id))?.status).toBe("draft")
        const active = yield* goals.transition({
          id: draft.goal.id, expectedRevision: draft.goal.revision, action: "start",
        })
        expect(active.goal.status).toBe("active")
        const failure = yield* pollWithTimeout(Effect.sync(() =>
          graph.activationFailure(worker.id)
        ), "Goal update failed to retire CSM reviewer", "7 seconds")
        expect(failure.pair).toEqual(pair.key)
        expect(failure.reason).toBe("focused_goal_active")
        expect(graph.liveStatus(worker.id)).toBeUndefined()
        expect((yield* repo.history(scope, 10)).some(item => item.disposition === "admitted")).toBe(false)
      } finally {
        yield* goals.unfocus({ sessionID: worker.id })
        yield* Deferred.succeed(auditorGate, undefined)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
      }
      if (startedGoalID) expect((yield* goals.get(startedGoalID)).goal.status).toBe("active")
      expect((yield* llm.inputs).filter(body => JSON.stringify(body).includes(guidance))).toHaveLength(0)
      yield* pollWithTimeout(Effect.sync(() =>
        graph.activationFailure(worker.id) === undefined ? true : undefined
      ), "Goal unfocus left an obsolete pair failure", "5 seconds")
    }), 50_000)
})
