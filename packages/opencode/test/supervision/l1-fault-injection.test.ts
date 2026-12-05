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

describe("CSM L1 fault injection", () => {
  it.instance("invalid auditor evidence degrades the live pair without steering or stopping worker", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const repo = yield* SupervisionRepository.Service
      const prompt = yield* SessionPrompt.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const status = yield* SessionStatus.Service
      const worker = yield* sessions.create({ title: "T08 invalid auditor review" })
      const live = yield* sessions.get(worker.id)
      const scope = {
        workerSessionID: worker.id,
        projectID: ProjectID.make(live.projectID),
        workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null,
        directory: live.directory,
      }
      const pair = yield* repo.enable({
        scope,
        policy: {
          tier: "guidance",
          model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }),
          allowCrossRoute: true,
        },
        expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: true },
      })
      const workerGate = yield* Deferred.make<void>()
      const prefix = "The worker is continuing useful work, but its independent reviewer will produce invalid evidence."
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-fault-worker", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-fault-worker", object: "chat.completion.chunk", choices: [{ delta: { content: prefix } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-fault-worker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " worker completed normally" }, finish_reason: "stop" }] }],
      }))
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-fault-auditor", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] }],
          tail: [{
            id: "chatcmpl-fault-auditor", object: "chat.completion.chunk",
            choices: [{ delta: { tool_calls: [{
              index: 0, id: "call-foreign-evidence", type: "function",
              function: { name: "supervision_decision", arguments: JSON.stringify({
                kind: "steer", confidence: "high",
                reason: "Invalid forged evidence must never grant intervention authority.",
                guidance: "DO_NOT_ACCEPT_FOREIGN_EVIDENCE",
                evidenceRefs: ["csm_ev_foreign_invalid"],
              }) },
            }] }, finish_reason: "tool_calls" }],
          }],
        }),
      )
      const turn = yield* prompt.hostPrompt({
        sessionID: worker.id,
        agent: "build", model: ref,
        parts: [{ type: "text", text: "Work while the independent auditor is deliberately malformed." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(2)
        const degraded = yield* pollWithTimeout(Effect.sync(() => {
          const live = graph.liveStatus(worker.id)
          return live?.phase === "degraded" ? live : undefined
        }), "invalid supervision review never reported degraded", "7 seconds")
        expect(degraded.pair).toEqual(pair.key)
        expect(degraded.blocked).toBe("auditor_invalid_verdict")
        expect(degraded.coverage.producedThrough).toBeGreaterThanOrEqual(2)
        expect(degraded.coverage.reviewedThrough).toBe(0)
        expect((yield* status.get(worker.id)).type).toBe("busy")
        expect((yield* repo.history(scope, 10)).some(item => item.disposition === "admitted")).toBe(false)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(turn)
        expect(graph.liveStatus(worker.id)).toBeUndefined()
        expect((yield* repo.history(scope, 10)).some(item => item.disposition === "admitted")).toBe(false)
        expect((yield* llm.inputs).filter(body => JSON.stringify(body).includes("DO_NOT_ACCEPT_FOREIGN_EVIDENCE")))
          .toHaveLength(0)
      } finally {
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 45_000)

  it.instance("objective revision amendment supersedes an in-flight valid verdict; worker continues without stale guidance", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const repo = yield* SupervisionRepository.Service
      const prompt = yield* SessionPrompt.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const worker = yield* sessions.create({ title: "T08 stale human revision" })
      const live = yield* sessions.get(worker.id)
      const scope = {
        workerSessionID: worker.id,
        projectID: ProjectID.make(live.projectID),
        workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null,
        directory: live.directory,
      }
      const pair = yield* repo.enable({
        scope,
        policy: {
          tier: "guidance",
          model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }),
          allowCrossRoute: true,
        },
        expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: true },
      })
      const workerGate = yield* Deferred.make<void>()
      const auditorGate = yield* Deferred.make<void>()
      const guidance = "STALE_AUDITOR_GUIDANCE_MUST_NEVER_APPLY"
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-revision-worker", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-revision-worker", object: "chat.completion.chunk",
            choices: [{ delta: { content: "This worker is still running while the human updates the objective. The old auditor cannot steer." } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-revision-worker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " naturally finished" }, finish_reason: "stop" }] }],
      }))
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-revision-auditor", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] }],
          wait: deferredAsPromise(auditorGate),
          tail: [{
            id: "chatcmpl-revision-auditor", object: "chat.completion.chunk",
            choices: [{ delta: { tool_calls: [{
              index: 0, id: "call-late-auditor", type: "function",
              function: { name: "supervision_decision", arguments: JSON.stringify({
                kind: "steer", confidence: "medium",
                reason: "This recommendation targeted the previous objective revision.",
                guidance, evidenceRefs: ["csm_ev_2"],
              }) },
            }] }, finish_reason: "tool_calls" }],
          }],
        }),
      )
      const turn = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "The objective may be amended during model inference." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(2)
        yield* pollWithTimeout(Effect.sync(() =>
          graph.liveStatus(worker.id)?.phase === "reviewing" ? true : undefined
        ), "independent review did not overlap worker before revision", "6 seconds")
        const bound = yield* repo.current(scope)
        if (!bound) throw new Error("expected bound supervision pair")
        const amended = yield* repo.amendObjective({
          scope, key: bound.key, expectedRevision: bound.revision,
        })
        expect(amended.key).toEqual(pair.key)
        expect(amended.objectiveRevision).toBe(bound.objectiveRevision + 1)
        yield* Deferred.succeed(auditorGate, undefined)
        const superseded = yield* pollWithTimeout(Effect.sync(() => {
          const live = graph.liveStatus(worker.id)
          return live?.phase === "degraded" ? live : undefined
        }), "stale verdict did not report superseded review", "7 seconds")
        expect(superseded.blocked).toBe("review_superseded")
        expect(superseded.coverage.reviewedThrough).toBe(0)
        expect((yield* repo.history(scope, 10)).filter(item => item.disposition === "admitted")).toHaveLength(0)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(turn)
        const requests = yield* llm.inputs
        expect(requests).toHaveLength(2)
        expect(requests.filter(body => JSON.stringify(body).includes(guidance))).toHaveLength(0)
        expect(graph.liveStatus(worker.id)).toBeUndefined()
      } finally {
        yield* Deferred.succeed(auditorGate, undefined)
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 45_000)

  it.instance("unavailable auditor model is a typed preflight failure, never a hidden extra model call or stopped worker", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const repo = yield* SupervisionRepository.Service
      const prompt = yield* SessionPrompt.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const worker = yield* sessions.create({ title: "T08 missing reviewer route" })
      const live = yield* sessions.get(worker.id)
      const scope = {
        workerSessionID: worker.id,
        projectID: ProjectID.make(live.projectID),
        workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null,
        directory: live.directory,
      }
      const pair = yield* repo.enable({
        scope,
        policy: {
          tier: "guidance",
          model: Model.Ref.make({
            id: Model.ID.make("model-that-is-not-in-the-registered-test-provider"),
            providerID: Provider.ID.make("test"),
          }),
          allowCrossRoute: true,
        },
        expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: true },
      })
      const workerGate = yield* Deferred.make<void>()
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-missing-auditor-worker", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-missing-auditor-worker", object: "chat.completion.chunk",
            choices: [{ delta: {
              content: "The worker must remain productive even when the configured supervision model cannot be resolved."
            } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-missing-auditor-worker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " normal completion" }, finish_reason: "stop" }] }],
      }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Keep working despite missing independent auditor model." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        const failed = yield* pollWithTimeout(Effect.sync(() =>
          graph.activationFailure(worker.id)
        ), "unavailable auditor route not disclosed by runtime", "8 seconds")
        expect(failed.pair).toEqual(pair.key)
        expect(failed.reason).toBe("auditor_route_unavailable")
        expect(graph.liveStatus(worker.id)).toBeUndefined()
        // A route denial must not prevent an already-enabled pairing from
        // exposing its distinct, inspectable Special Agent transcript. The
        // child identity proves no reviewer call or active coverage.
        const auditorSessionID = (yield* repo.current(scope))?.auditorSessionID
        expect(auditorSessionID).toStartWith("ses_sa_supervisionauditor_")
        const auditor = yield* sessions.get(SessionID.make(auditorSessionID!))
        expect(auditor.parentID).toBe(worker.id)
        expect((auditor.metadata as { specialAgent?: string } | undefined)?.specialAgent).toBe("supervision_auditor")
        expect((yield* llm.inputs)).toHaveLength(1)
        expect((yield* repo.history(scope, 10)).filter(item => item.disposition === "admitted")).toHaveLength(0)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
        expect((yield* llm.inputs)).toHaveLength(1)
        const current = yield* repo.current(scope)
        if (!current) throw new Error("missing durable pair for disable")
        yield* repo.disable({ scope, key: current.key, expectedRevision: current.revision })
        yield* graph.stopPair(pair.key)
        expect(graph.activationFailure(worker.id)).toBeUndefined()
      } finally {
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 45_000)

  it.instance("overflow exposes incomplete gap with bounded active canonical-text recovery context to actual independent auditor", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const repo = yield* SupervisionRepository.Service
      const prompt = yield* SessionPrompt.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const worker = yield* sessions.create({ title: "T08 overflow recovery through real host" })
      const live = yield* sessions.get(worker.id)
      const scope = {
        workerSessionID: worker.id,
        projectID: ProjectID.make(live.projectID),
        workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null,
        directory: live.directory,
      }
      const pair = yield* repo.enable({
        scope,
        policy: {
          tier: "guidance",
          model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }),
          allowCrossRoute: true,
        },
        expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: true },
      })
      const workerGate = yield* Deferred.make<void>()
      const auditorGate = yield* Deferred.make<void>()
      const prefix = "CANONICAL_VISIBLE_TAIL_"
      const chunks = Array.from({ length: 650 }, (_, i) => ({
        id: "chatcmpl-overflow-worker",
        object: "chat.completion.chunk",
        choices: [{ delta: { content: prefix + i + "." } }],
      }))
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-overflow-worker", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          ...chunks,
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-overflow-worker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " natural finish" }, finish_reason: "stop" }] }],
      }))
      const observe = {
        id: "chatcmpl-overflow-auditor",
        object: "chat.completion.chunk",
        choices: [{ delta: { tool_calls: [{
          index: 0, id: "call-overflow-observe", type: "function",
          function: { name: "supervision_decision", arguments: JSON.stringify({
            kind: "observe", confidence: "medium",
            reason: "Lossy observations are insufficient to establish action authority.",
            evidenceRefs: [],
          }) },
        }] }, finish_reason: "tool_calls" }],
      }
      yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-overflow-auditor", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] }],
          wait: deferredAsPromise(auditorGate), tail: [observe],
        }))
      yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-overflow-auditor-2", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] }],
          tail: [observe],
        }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Generate a long harmless stream that will overflow the bounded supervision data lane." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(2)
        const lost = yield* pollWithTimeout(Effect.sync(() => {
          const state = graph.liveStatus(worker.id)
          return state?.coverage.gap ? state : undefined
        }), "long worker stream did not produce a bounded loss gap", "12 seconds")
        expect(lost.pair).toEqual(pair.key)
        expect(lost.coverage.producedThrough).toBeGreaterThan(512)
        expect(lost.coverage.gap?.from).toBeGreaterThan(0)
        // Finish first valid no-op review to permit a coalesced second window.
        yield* Deferred.succeed(auditorGate, undefined)
        const recovered = yield* pollWithTimeout(Effect.gen(function* () {
          const requests = yield* llm.inputs
          return requests.find((input) => JSON.stringify(input).includes("Stream evidence missing for sequence"))
        }), "actual reviewer never received honest incomplete-gap context", "12 seconds").pipe(
          Effect.catch(() => Effect.gen(function* () {
            const requests = yield* llm.inputs
            const current = graph.liveStatus(worker.id)
            const receipts = yield* repo.history(scope, 20)
            return yield* Effect.fail(new Error("T08 GAP DIAGNOSTIC " + JSON.stringify({
              produced: current?.coverage.producedThrough, observed: current?.coverage.observedThrough,
              reviewed: current?.coverage.reviewedThrough, gap: current?.coverage.gap,
              phase: current?.phase, blocked: current?.blocked,
              requests: requests.map(body => {
                const str = JSON.stringify(body)
                return { length: str.length, auditor: str.includes("supervision_decision"),
                  hasRecovery: str.includes("Stream evidence missing"),
                  hasTail: str.includes("Host-observed"),
                  hasCompleteFalse: str.includes('completeEvidence\\":false'),
                  refs: (str.match(/csm_ev_/g) ?? []).length }
              }),
              receipts: receipts.map(r => ({ kind:r.decision.kind,disposition:r.disposition })),
            })))
          })),
        )
        const serialized = JSON.stringify(recovered)
        expect(serialized).toContain("NOT repaired")
        expect(serialized).toContain("untrusted")
        expect(serialized).toContain("completeEvidence")
        expect(serialized).toContain("false")
        expect(serialized).not.toContain("PRIVATE_REASONING")
        expect((yield* repo.history(scope, 20)).some(item => item.disposition === "admitted")).toBe(false)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
      } finally {
        yield* Deferred.succeed(auditorGate, undefined)
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 60_000)
})

