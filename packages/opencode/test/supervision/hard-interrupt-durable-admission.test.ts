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
import { SessionExecutionOwnerTable } from "@opencode-ai/core/session/execution-owner.sql"
import { RuntimeOwnerTable } from "@opencode-ai/core/runtime-owner.sql"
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
import { SpecialAgentSession } from "@opencode-ai/core/special-agent-session"
import { SupervisionPairTable } from "@opencode-ai/core/supervision/sql"
import { createAttemptInterrupt } from "../../src/supervision/attempt-interrupt"
import { applyDurableHardInterrupt } from "../../src/supervision/hard-interrupt-admission"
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
const root = LayerNode.group([SessionPrompt.node, Goal.node, GoalContext.node, GoalAutomation.node, Session.node, SessionProjector.node, MessageV2.node, Snapshot.node, LLM.node, Env.node, AgentSvc.node, Command.node, Permission.node, Plugin.node, Config.node, ProviderSvc.node, LSP.node, MCP.node, FSUtil.node, BackgroundJob.node, SessionStatus.node, SessionRunState.node, SessionExecutionOwner.node, Database.node, SupervisionRepository.node, SupervisionIntervention.node, SupervisionRuntimeGraph.node, EventV2Bridge.node, Question.node, Todo.node, ToolRegistry.node, ToolInterrupt.node, Skill.node, Git.node, Ripgrep.node, Format.node, Truncate.node, SessionProcessor.node, Image.node, SessionCompaction.node, SessionRevert.node, Instruction.node, SystemPrompt.node, CrossSpawnSpawner.node, RuntimeFlags.node, SpecialAgentSession.node])
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [[SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp], [RuntimeFlags.node, runtimeFlags]])
const it = testEffect(compiled)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })
const useServerConfig = Effect.fn("test.useServerConfig")(function* () { const { directory: dir } = yield* TestInstance; const llm = yield* TestLLMServer; yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url) })); return { dir, llm } })
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "5 seconds") => pollWithTimeout(Effect.gen(function* () { const status = yield* SessionStatus.Service; const s = yield* status.get(sessionID); return s.type === "busy" ? (true as const) : undefined }), `session ${sessionID} never became busy`, duration)
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

describe("CSM real SQLite high-impact stop intent", () => {
  const setupHighImpactLab = Effect.fn("test.setupSyntheticEnforcedPair")(function* () {
    yield* useServerConfig()
    const sessions = yield* Session.Service
    const repository = yield* SupervisionRepository.Service
    const executionOwner = yield* SessionExecutionOwner.Service
    const special = yield* SpecialAgentSession.Service
    const worker = yield* sessions.create({ title: "High-impact transactional host lab" })
    const live = yield* sessions.get(worker.id)
    const scope: Supervision.Scope = {
      workerSessionID: worker.id,
      projectID: ProjectID.make(live.projectID),
      workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null,
      directory: live.directory,
    }
    const policy: Supervision.Policy = {
      tier: "guidance", allowCrossRoute: false,
      model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") }),
    }
    const pair = yield* repository.enable({
      scope, policy, expectedRevision: 0,
      consent: { experimentalOptIn: true, dataSharing: false },
    })
    const child = yield* special.provision({
      ownerKind: SpecialAgentSession.OWNER_SESSION,
      ownerID: worker.id,
      parentSessionID: worker.id,
      agent: "supervision_auditor", title: "Lab review transcript",
    })
    yield* repository.bindAuditor({ scope, key: pair.key, expectedRevision: pair.revision,
      auditorSessionID: SessionID.make(child) })
    const { db } = yield* Database.Service
    // Synthetic fixture policy is unavailable to production enable(). It
    // exercises the durable CAS without changing actual external controls.
    yield* db.update(SupervisionPairTable).set({ policy: { ...policy, tier: "enforced" } })
      .where(eq(SupervisionPairTable.worker_session_id, worker.id)).run()
    const current = yield* repository.current(scope)
    if (!current) return yield* Effect.die("pair disappeared from local test DB")
    // Two-domain security witness: the synthetic enforced pair still must
    // bind to an actual durable SessionExecutionOwner row inside Core's
    // immediate transaction, not just a claimed in-memory host generation.
    const ownerID = "runtime-owner:hard-lab-" + worker.id
    const generation = 11
    const acquiredAt = Date.now()
    yield* db.insert(RuntimeOwnerTable).values({
      id: ownerID, pid: process.pid, started_at: acquiredAt,
      heartbeat_at: acquiredAt, control_epoch: 0,
    }).run()
    yield* db.insert(SessionExecutionOwnerTable).values({
      session_id: SessionSchema.ID.make(worker.id),
      generation, owner_id: ownerID, acquired_at: acquiredAt,
      interrupt_generation: null, recovery_owner_id: null,
    }).run()
    const root = SessionMessage.ID.make("msg_lab_original_worker_root")
    const attempt = {
      sessionID: worker.id,
      assistantMessageID: "msg_lab_worker_physical_output",
      attemptID: "physical_lab_01",
      requestSentAt: Date.now(),
      summary: false,
    }
    const decision: Supervision.Decision = {
      id: Supervision.DecisionID.create(),
      kind: "interrupt", confidence: "high",
      reason: "A fully observed material deviation requires corrective re-evaluation.",
      guidance: "Verify the original acceptance condition before proceeding.",
      evidenceRefs: ["csm_ev_2"],
      anchor: {
        ...current.key, objectiveRevision: current.objectiveRevision,
        workerRootMessageID: root, executionGeneration: generation,
        attemptID: attempt.attemptID, sequence: 2,
      },
    }
    const host = () => Effect.succeed({
      auditorSessionID: SessionID.make(child),
      workerRootMessageID: root,
      attempt,
      generation, ownerID,
      now: Date.now(),
      observedWindowThrough: 2, producedThrough: 2, completeEvidence: true,
      evidenceRefs: ["csm_ev_2"], gap: false,
      userState: "running" as const, goalFocused: false,
      toolState: "clean" as const, hardInterruptConsented: true,
      adapter: {
        physicalCancellationSupported: true,
        nativeToolsDisabled: true,
        signedOpaqueReplaySafe: true,
      },
    })
    return { scope, current, repository, executionOwner, decision, host, attempt, ownerID, generation }
  })

  it.instance("genuine persisted SQLite CAS admits one host stop signal, not provider teardown", () =>
    Effect.gen(function* () {
      const { scope, repository, executionOwner, decision, host, attempt } = yield* setupHighImpactLab()
      yield* repository.recordDecision(scope, decision)
      const stop = yield* createAttemptInterrupt({ attempt, isSafe: () => true })
      let signals = 0
      const run = () => applyDurableHardInterrupt({
        scope, decision, repository, executionOwner, readHost: host,
        signalExactAttempt: (candidate) => Effect.gen(function* () {
          signals++
          return yield* stop.request(candidate)
        }),
      })
      const outcomes = yield* Effect.all([run(), run()], { concurrency: "unbounded" })
      expect(outcomes.filter(o => o.kind === "signaled")).toHaveLength(1)
      expect(outcomes.filter(o => o.kind !== "signaled")).toHaveLength(1)
      expect(signals).toBe(1)
      expect(stop.shouldStop()).toBe(true)
      const receipt = yield* repository.receipt(scope, decision.id)
      expect(receipt?.disposition).toBe("admitted")
      expect(receipt?.detail).toContain("provider teardown not confirmed")
      const replay = yield* run()
      expect(replay.kind).not.toBe("signaled")
      expect(signals).toBe(1)
      yield* stop.retire()
    }), 40_000)

  it.instance("unknown post-signal acknowledgment leaves reserved intent and disallows replay", () =>
    Effect.gen(function* () {
      const { scope, repository, executionOwner, decision, host, attempt, current } = yield* setupHighImpactLab()
      yield* repository.recordDecision(scope, decision)
      const stop = yield* createAttemptInterrupt({ attempt, isSafe: () => true })
      let calls = 0
      const lostAcknowledgment = {
        ...repository,
        transition: () => Effect.fail(new SupervisionRepository.RepositoryError({
          code: "storage_unknown", reason: "injected acknowledgment loss after provider stop signal",
        })),
      }
      const run = () => applyDurableHardInterrupt({
        scope, decision, repository: lostAcknowledgment, executionOwner, readHost: host,
        signalExactAttempt: (candidate) => Effect.gen(function* () {
          calls++
          return yield* stop.request(candidate)
        }),
      })
      expect((yield* run()).kind).toBe("unknown")
      expect(stop.shouldStop()).toBe(true)
      expect(calls).toBe(1)
      expect((yield* repository.receipt(scope, decision.id))?.detail).toBe(SupervisionRepository.INTERRUPT_RESERVED_DETAIL)
      expect((yield* run()).kind).not.toBe("signaled")
      expect(calls).toBe(1)
      yield* repository.disable({ scope, key: current.key, expectedRevision: current.revision })
      expect((yield* repository.receipt(scope, decision.id))?.disposition).toBe("unknown")
      yield* stop.retire()
    }), 40_000)

  it.instance("post-reservation generation takeover rejects the old host callback before provider stop", () =>
    Effect.gen(function* () {
      const { scope, repository, executionOwner, decision, host, attempt } = yield* setupHighImpactLab()
      yield* repository.recordDecision(scope, decision)
      const { db } = yield* Database.Service
      const stop = yield* createAttemptInterrupt({ attempt, isSafe: () => true })
      let signals = 0
      const racedRepository = {
        ...repository,
        reserveInterrupt: (input: SupervisionRepository.InterruptReservationInput) =>
          repository.reserveInterrupt(input).pipe(Effect.tap(() =>
            db.update(SessionExecutionOwnerTable).set({ generation: 12 }).where(
              eq(SessionExecutionOwnerTable.session_id, scope.workerSessionID),
            ).run().pipe(Effect.orDie),
          )),
      }
      const result = yield* applyDurableHardInterrupt({
        scope, decision, repository: racedRepository, executionOwner, readHost: host,
        signalExactAttempt: (identity) => Effect.gen(function* () {
          signals++
          return yield* stop.request(identity)
        }),
      })
      expect(result.kind).toBe("unknown")
      expect(signals).toBe(0)
      expect(stop.shouldStop()).toBe(false)
      expect((yield* repository.receipt(scope, decision.id))?.detail)
        .toBe(SupervisionRepository.INTERRUPT_RESERVED_DETAIL)
      expect((yield* repository.receipt(scope, decision.id))?.disposition).toBe("issued")
      yield* stop.retire()
    }), 40_000)

  it.instance("operator Stop after durable reservation prevents the physical stop callback", () =>
    Effect.gen(function* () {
      const { scope, repository, executionOwner, decision, host, attempt } = yield* setupHighImpactLab()
      yield* repository.recordDecision(scope, decision)
      const { db } = yield* Database.Service
      const stop = yield* createAttemptInterrupt({ attempt, isSafe: () => true })
      let signals = 0
      const interruptedRepository = {
        ...repository,
        reserveInterrupt: (input: SupervisionRepository.InterruptReservationInput) =>
          repository.reserveInterrupt(input).pipe(Effect.tap(() =>
            db.update(SessionExecutionOwnerTable).set({ interrupt_generation: 1, interrupt_reason: "operator" })
              .where(eq(SessionExecutionOwnerTable.session_id, scope.workerSessionID))
              .run().pipe(Effect.orDie),
          )),
      }
      const result = yield* applyDurableHardInterrupt({
        scope, decision, repository: interruptedRepository, executionOwner, readHost: host,
        signalExactAttempt: (identity) => Effect.gen(function* () {
          signals++
          return yield* stop.request(identity)
        }),
      })
      expect(result.kind).toBe("unknown")
      expect(signals).toBe(0)
      expect(stop.shouldStop()).toBe(false)
      expect((yield* repository.receipt(scope, decision.id))?.detail)
        .toBe(SupervisionRepository.INTERRUPT_RESERVED_DETAIL)
      yield* stop.retire()
    }), 40_000)

  it.instance("owner transfer after accepted physical signal cannot fabricate an admitted receipt", () =>
    Effect.gen(function* () {
      const { scope, repository, executionOwner, decision, host, attempt } = yield* setupHighImpactLab()
      yield* repository.recordDecision(scope, decision)
      const { db } = yield* Database.Service
      const stop = yield* createAttemptInterrupt({ attempt, isSafe: () => true })
      let signals = 0
      const result = yield* applyDurableHardInterrupt({
        scope, decision, repository, executionOwner, readHost: host,
        signalExactAttempt: (identity) => Effect.gen(function* () {
          signals++
          const accepted = yield* stop.request(identity)
          yield* db.update(SessionExecutionOwnerTable).set({ generation: 12 }).where(
            eq(SessionExecutionOwnerTable.session_id, scope.workerSessionID),
          ).run()
          return accepted
        }),
      })
      expect(result.kind).toBe("unknown")
      expect(signals).toBe(1)
      expect(stop.shouldStop()).toBe(true)
      const receipt = yield* repository.receipt(scope, decision.id)
      expect(receipt?.disposition).toBe("issued")
      expect(receipt?.detail).toBe(SupervisionRepository.INTERRUPT_RESERVED_DETAIL)
      yield* stop.retire()
    }), 40_000)
})
