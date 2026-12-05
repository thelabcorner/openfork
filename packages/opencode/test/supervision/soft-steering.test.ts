import { describe, expect } from "bun:test"
import { DateTime, Deferred, Duration, Effect, Fiber, Layer } from "effect"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { Prompt } from "@opencode-ai/schema/prompt"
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
import { prepareOperatorControl, applyPreparedOperatorControl, makeCompletionOperatorHost } from "../../src/supervision/operator-control"
import { buildAuditorPrompt } from "@opencode-ai/core/supervision/auditor-prompt"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { SupervisionCompletionReviewClaimTable } from "@opencode-ai/core/supervision/sql"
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
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode, EventV2.node]), [[SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp], [RuntimeFlags.node, runtimeFlags]])
const it = testEffect(compiled)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })
const useServerConfig = Effect.fn("test.useServerConfig")(function* () { const { directory: dir } = yield* TestInstance; const llm = yield* TestLLMServer; yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url) })); return { dir, llm } })
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "5 seconds") => pollWithTimeout(Effect.gen(function* () { const status = yield* SessionStatus.Service; const s = yield* status.get(sessionID); return s.type === "busy" ? (true as const) : undefined }), `session ${sessionID} never became busy`, duration)
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

describe("CSM soft steering", () => {
  it.instance("T11 atomic operator queue admits no task before confirmation and reviews the promoted exact root", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url),
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repo = yield* SupervisionRepository.Service
      const config = yield* Config.Service
      const events = yield* EventV2.Service
      const { readDb } = yield* Database.Service
      const worker = yield* sessions.create({ title: "T11 queued task", agent: "build",
        model: { id: ref.modelID, providerID: ref.providerID, variant: "default" } })
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(worker.projectID),
        workspaceID: worker.workspaceID ? WorkspaceID.make(worker.workspaceID) : null, directory: worker.directory }
      const pair = yield* repo.enable({ scope, expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: true },
        policy: { tier: "guidance", allowCrossRoute: true, model: Model.Ref.make({
          providerID: Provider.ID.make("test"), id: Model.ID.make("test-model"),
        }) } })
      const rows = () => readDb.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, worker.id)).all()
      const graph = yield* SupervisionRuntimeGraph.Service
      let intent = { action: "queue" as const, workerSessionID: worker.id, supervisionID: pair.key.supervisionID,
        epoch: pair.key.epoch, expectedRevision: pair.revision, task: "Return the verified fixture result.",
        acceptanceCriteria: ["Report an actual result."], allowOneCorrection: false }
      const host = makeCompletionOperatorHost({
        preview: raw => Effect.runPromise(prepareOperatorControl(raw).pipe(
          Effect.provideService(Session.Service, sessions), Effect.provideService(SupervisionRepository.Service, repo),
          Effect.provideService(Config.Service, config))),
        apply: prepared => Effect.runPromise(applyPreparedOperatorControl(prepared).pipe(
          Effect.provideService(EventV2.Service, events), Effect.provideService(SupervisionRepository.Service, repo),
          Effect.provideService(Config.Service, config), Effect.provideService(SupervisionRuntimeGraph.Service, graph))),
      })
      const cancelled = yield* Effect.promise(() => host.prepare(intent))
      expect(cancelled.detail).toContain(intent.task)
      expect(yield* rows()).toHaveLength(0)
      expect((yield* repo.current(scope))?.revision).toBe(pair.revision)
      yield* Effect.sync(() => host.cancel(cancelled.ticket))
      expect(yield* Effect.promise(() => host.commit(cancelled.ticket).then(() => false, () => true))).toBe(true)
      expect(yield* rows()).toHaveLength(0)
      // Falsifier: a failure AFTER the grant and canonical inbox projector
      // must roll back both, not leave a runnable unconsented task.
      const prepared = yield* prepareOperatorControl(intent)
      if (prepared.kind !== "queue") throw new Error("unexpected staged preview")
      const rejected = yield* Effect.exit(events.publish(SessionEvent.PromptAdmitted, {
        sessionID: worker.id, messageID: prepared.request.rootMessageID, timestamp: yield* DateTime.now,
        prompt: Prompt.make({ text: intent.task }), execution: prepared.preview.execution, delivery: "queue", provenance: { owner: "user", source: "prompt" },
      }, { admit: (seq, tx) => SupervisionRepository.admitStagedCompletionFrom(tx, prepared.request, prepared.preview.digest, seq, prepared.preview.execution).pipe(Effect.orDie),
        commit: () => Effect.die("injected post-projector failure") }))
      expect(rejected._tag).toBe("Failure")
      expect(yield* rows()).toHaveLength(0)
      expect((yield* repo.current(scope))?.revision).toBe(pair.revision)
      const stale = yield* Effect.promise(() => host.prepare(intent))
      const amended = yield* repo.amendObjective({ scope, key: pair.key, expectedRevision: pair.revision })
      expect(yield* Effect.promise(() => host.commit(stale.ticket).then(() => false, () => true))).toBe(true)
      expect(yield* rows()).toHaveLength(0)
      expect((yield* repo.current(scope))?.revision).toBe(amended.revision)
      intent = { ...intent, expectedRevision: amended.revision }
      const ticket = yield* Effect.promise(() => host.prepare(intent))
      const receipt = yield* Effect.promise(() => host.commit(ticket.ticket))
      expect(receipt.revision).toBe(amended.revision + 1)
      expect(receipt.queuedRootMessageID).toBeDefined()
      const inbox = yield* rows()
      expect(inbox).toHaveLength(1)
      expect(inbox[0]).toMatchObject({ id: receipt.queuedRootMessageID, promoted_seq: null,
        delivery: "queue", input: { type: "user", prompt: { text: intent.task },
          execution: { runtime: "v1", agent: "build", model: { providerID: ref.providerID, id: ref.modelID, variant: "default" } } } })
      expect((yield* repo.status(scope))?.completion).toMatchObject({
        state: "not_reviewed", rootMessageID: receipt.queuedRootMessageID, reason: "human_root_not_promoted",
      })
      expect(yield* llm.hits).toHaveLength(0)
      expect(yield* Effect.promise(() => host.commit(ticket.ticket).then(() => false, () => true))).toBe(true)
      expect(yield* rows()).toHaveLength(1)
      let reviewRef: string | undefined
      const terminal = { id: "chatcmpl-queued-review", object: "chat.completion.chunk",
        choices: [{ delta: { tool_calls: [{ index: 0, id: "call-queued-review", type: "function",
          function: { name: "supervision_decision", arguments: "" } }] }, finish_reason: "tool_calls" }] }
      yield* llm.pushMatch(hit => {
        const body = JSON.stringify(hit.body)
        const ref = body.match(/csm_final_[a-f0-9]{64}/)?.[0]
        if (!ref || !body.includes("supervision_decision")) return false
        reviewRef = ref
        terminal.choices[0]!.delta.tool_calls[0]!.function.arguments = JSON.stringify({
          kind: "observe", confidence: "medium", reason: "No specific objection.", evidenceRefs: [ref],
        })
        return true
      }, raw({ head: [{ id: "chatcmpl-queued-review", object: "chat.completion.chunk",
        choices: [{ delta: { role: "assistant" } }] }],
        tail: [terminal] }))
      yield* llm.toolMatch(hit => JSON.stringify(hit.body).includes("supervision_decision"),
        "supervision_decision", { kind: "observe", confidence: "medium", reason: "Continue.", evidenceRefs: [] })
      yield* llm.text("The fixture returned the expected result.")
      // The selector now points to an unavailable model; this may affect the
      // next submission, but cannot rewrite the already confirmed task.
      yield* sessions.setAgentModel({ sessionID: worker.id, agent: "plan",
        model: { id: Model.ID.make("unselected-model"), providerID: ref.providerID }, time: Date.now() })
      yield* prompt.loop({ sessionID: worker.id })
      expect(reviewRef).toBeDefined()
      expect((yield* rows())[0]?.promoted_seq).not.toBeNull()
      const terminalRequests = (yield* llm.hits).filter(hit => JSON.stringify(hit.body).includes("csm_final_"))
      expect(terminalRequests).toHaveLength(1)
      expect(JSON.stringify(terminalRequests[0]?.body)).toContain(intent.task)
      expect(JSON.stringify(terminalRequests[0]?.body)).toContain(intent.acceptanceCriteria[0]!)
      const claims = yield* readDb.select().from(SupervisionCompletionReviewClaimTable).all()
      expect(claims).toHaveLength(1)
      expect(claims[0]?.worker_root_message_id).toBe(receipt.queuedRootMessageID!)
      expect((yield* repo.status(scope))?.completion).toMatchObject({
        state: "no_objection", rootMessageID: receipt.queuedRootMessageID, independentTaskProof: false,
      })
      const history = yield* sessions.messages({ sessionID: worker.id })
      expect(history.find(m => m.info.id === receipt.queuedRootMessageID)?.info).toMatchObject({
        agent: "build", model: { providerID: ref.providerID, modelID: ref.modelID, variant: "default" },
      })
      yield* sessions.setAgentModel({ sessionID: worker.id, agent: "build",
        model: { id: ref.modelID, providerID: ref.providerID, variant: "default" }, time: Date.now() })
      const current = (yield* repo.current(scope))!
      const next = yield* Effect.promise(() => host.prepare({ ...intent, expectedRevision: current.revision,
        task: "Return the next fixture result." }))
      const nextReceipt = yield* Effect.promise(() => host.commit(next.ticket))
      expect(nextReceipt.queuedRootMessageID).not.toBe(receipt.queuedRootMessageID)
      expect((yield* repo.status(scope))?.completion).toMatchObject({
        state: "not_reviewed", rootMessageID: nextReceipt.queuedRootMessageID, reason: "human_root_not_promoted",
      })
      expect((yield* llm.hits).filter(hit => JSON.stringify(hit.body).includes("csm_final_"))).toHaveLength(1)
    }))
  for (const scenario of ["objection", "observe", "human-amendment", "stop", "timeout", "no-consent", "task-edit", "revoke", "missing-auditor-account"] as const) {
  it.instance("T11 real non-Goal finalizer: " + scenario, () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repo = yield* SupervisionRepository.Service
      const owner = yield* SessionExecutionOwner.Service
      const worker = yield* sessions.create({ title: "T11 finalizer worker" })
      const scope = {
        workerSessionID: worker.id, projectID: ProjectID.make(worker.projectID),
        workspaceID: worker.workspaceID ? WorkspaceID.make(worker.workspaceID) : null,
        directory: worker.directory,
      }
      const pair = yield* repo.enable({
        scope, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true },
        policy: { tier: "guidance", allowCrossRoute: true, model: Model.Ref.make({
          id: Model.ID.make("test-model"), providerID: Provider.ID.make("test"),
          ...(scenario === "missing-auditor-account" ? { accountID: "missing-account" } : {}),
        }) },
      })
      const objective = "Verify the isolated fixture and report the result."
      const admitted = yield* prompt.prompt({ sessionID: worker.id, agent: "build", model: ref,
        noReply: true, parts: [{ type: "text", text: objective }] })
      const taskPart = admitted.parts.find(p => p.type === "text")!
      const canReview = scenario !== "no-consent" && scenario !== "task-edit" && scenario !== "missing-auditor-account"
      const config = yield* Config.Service
      const events = yield* EventV2.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      let clock = Date.now()
      const controlHost = makeCompletionOperatorHost({
        now: () => clock,
        preview: raw => Effect.runPromise(prepareOperatorControl(raw).pipe(
          Effect.provideService(Session.Service, sessions), Effect.provideService(SupervisionRepository.Service, repo),
          Effect.provideService(Config.Service, config))),
        apply: prepared => Effect.runPromise(applyPreparedOperatorControl(prepared).pipe(
          Effect.provideService(EventV2.Service, events), Effect.provideService(SupervisionRepository.Service, repo), Effect.provideService(Config.Service, config),
          Effect.provideService(SupervisionRuntimeGraph.Service, graph))),
      })
      if (scenario !== "no-consent") {
        const intent = { workerSessionID: worker.id, supervisionID: pair.key.supervisionID,
          epoch: pair.key.epoch, expectedRevision: pair.revision, rootMessageID: SessionMessage.ID.make(admitted.info.id),
          action: "grant" as const, acceptanceCriteria: ["Provide the actual verification result."], allowOneCorrection: scenario === "revoke" }
        const prepared = yield* Effect.promise(() => controlHost.prepare(intent))
        expect(prepared.detail).toContain(objective)
        expect(yield* repo.currentCompletionConsent(scope, intent.rootMessageID)).toBeUndefined()
        if (scenario === "objection") {
          yield* Effect.sync(() => controlHost.cancel(prepared.ticket))
          expect(yield* Effect.promise(() => controlHost.commit(prepared.ticket).then(() => false, () => true))).toBe(true)
          const expired = yield* Effect.promise(() => controlHost.prepare(intent))
          clock += 60_001
          expect(yield* Effect.promise(() => controlHost.commit(expired.ticket).then(() => false, () => true))).toBe(true)
          expect(yield* repo.currentCompletionConsent(scope, intent.rootMessageID)).toBeUndefined()
          const stale = yield* Effect.promise(() => controlHost.prepare(intent))
          yield* sessions.updatePart({ ...taskPart, text: "Different task during confirmation." })
          expect(yield* Effect.promise(() => controlHost.commit(stale.ticket).then(() => false, () => true))).toBe(true)
          expect((yield* repo.current(scope))?.revision).toBe(pair.revision)
          yield* sessions.updatePart(taskPart)
          const exact = yield* Effect.promise(() => controlHost.prepare(intent))
          const receipts = yield* Effect.promise(() => Promise.allSettled([
            controlHost.commit(exact.ticket), controlHost.commit(exact.ticket),
          ]))
          expect(receipts.filter(r => r.status === "fulfilled")).toHaveLength(1)
          expect(receipts.filter(r => r.status === "rejected")).toHaveLength(1)
        } else yield* Effect.promise(() => controlHost.commit(prepared.ticket))
      }
      if (scenario === "task-edit")
        yield* sessions.updatePart({ ...taskPart, text: "Different task after confirmation." })
      const reviewGate = yield* Deferred.make<void>()
      let evidenceRef: string | undefined
      const terminal = {
        id: "chatcmpl-t11-finalizer-auditor", object: "chat.completion.chunk",
        choices: [{ delta: { tool_calls: [{ index: 0, id: "call-t11-finalizer", type: "function",
          function: { name: "supervision_decision", arguments: "" } }] }, finish_reason: "tool_calls" }],
      }
      yield* llm.pushMatch((hit) => {
        const body = JSON.stringify(hit.body)
        const ref = body.match(/csm_final_[a-f0-9]{64}/)?.[0]
        if (!ref || !body.includes("supervision_decision")) return false
        evidenceRef = ref
        terminal.choices[0]!.delta.tool_calls[0]!.function.arguments = JSON.stringify({
          ...(scenario === "observe"
            ? { kind: "observe", confidence: "medium", reason: "No specific objection on visible evidence." }
            : { kind: "object_completion", confidence: "high",
              reason: "The response does not report an actual verification result.",
              guidance: "Perform the missing verification." }),
          evidenceRefs: [ref],
        })
        return true
      }, raw({
        head: [{ id: "chatcmpl-t11-finalizer-auditor", object: "chat.completion.chunk",
          choices: [{ delta: { role: "assistant" } }] }],
        wait: deferredAsPromise(reviewGate), tail: [terminal],
      }))
      yield* llm.toolMatch(hit => JSON.stringify(hit.body).includes("supervision_decision"),
        "supervision_decision", { kind: "observe", confidence: "medium", reason: "Continue.", evidenceRefs: [] })
      yield* llm.text("I consider the fixture finished.")
      try {
        const run = yield* prompt.loop({ sessionID: worker.id }).pipe(Effect.forkChild)
        if (canReview) {
          yield* pollWithTimeout(Effect.sync(() => evidenceRef), "T11 terminal auditor was not dispatched", "5 seconds")
          const heldOwner = yield* owner.snapshot(worker.id)
          expect(heldOwner.ownerID).toBeDefined()
          expect((yield* repo.history(scope, 20)).filter(r => r.decision.evidenceRefs.includes(evidenceRef!))).toEqual([])
          if (scenario === "human-amendment") {
            yield* llm.text("The updated human request is settled.")
            yield* prompt.prompt({ sessionID: worker.id, agent: "build", model: ref,
              noReply: true, parts: [{ type: "text", text: "New human request supersedes the old objective." }] })
          }
          if (scenario === "stop") {
            yield* prompt.cancel(worker.id).pipe(Effect.timeout("6 seconds"))
          }
          if (scenario === "revoke") {
            const current = (yield* repo.current(scope))!
            const pending = graph.liveCompletion(worker.id)!
            expect(pending.rootMessageID).toBe(SessionMessage.ID.make(admitted.info.id))
            yield* graph.cancelCompletionReview({ pair: current.key, rootMessageID: SessionMessage.ID.make("msg_wrong_root"),
              throughRevision: current.revision })
            yield* graph.cancelCompletionReview({ pair: current.key, rootMessageID: pending.rootMessageID,
              throughRevision: pending.pairRevision - 1 })
            expect(graph.liveCompletion(worker.id)?.decisionID).toBe(pending.decisionID)
            const ticket = yield* Effect.promise(() => controlHost.prepare({
              action: "revoke", workerSessionID: worker.id, supervisionID: current.key.supervisionID,
              epoch: current.key.epoch, expectedRevision: current.revision,
              rootMessageID: SessionMessage.ID.make(admitted.info.id),
            }))
            const receipt = yield* Effect.promise(() => controlHost.commit(ticket.ticket))
            expect(receipt.revision).toBe(current.revision + 1)
            expect(yield* repo.currentCompletionConsent(scope, SessionMessage.ID.make(admitted.info.id))).toBeUndefined()
            // Gate is still held. This must finish before the review timeout;
            // CAS rejection alone is not proof of cancellation.
            expect((yield* Fiber.join(run).pipe(Effect.timeout("1500 millis"))).info.role).toBe("assistant")
            expect(graph.liveCompletion(worker.id)).toBeUndefined()
            expect((yield* repo.current(scope))?.enabled).toBe(true)
          }
          if (scenario !== "timeout" && scenario !== "stop" && scenario !== "revoke") yield* Deferred.succeed(reviewGate, undefined)
        }
        if (scenario === "stop") yield* Fiber.await(run).pipe(Effect.timeout("8 seconds"))
        else {
          const result = yield* Fiber.join(run)
          expect(result.info.role).toBe("assistant")
        }
        const receipts = (yield* repo.history(scope, 20)).filter(r => r.decision.evidenceRefs.some(ref => ref.startsWith("csm_final_")))
        if (scenario === "objection" || scenario === "observe") {
          expect(receipts).toHaveLength(1)
          expect(receipts[0]?.decision.kind).toBe(scenario === "observe" ? "observe" : "object_completion")
          expect(receipts[0]?.decision.evidenceRefs).toEqual([evidenceRef!])
          expect(receipts[0]?.disposition).toBe("issued")
        } else expect(receipts).toEqual([])
        const requests = (yield* llm.hits).filter(hit => JSON.stringify(hit.body).includes("csm_final_"))
        expect(requests).toHaveLength(canReview ? 1 : 0)
        if (canReview) {
          expect(JSON.stringify(requests[0]?.body)).toContain("I consider the fixture finished.")
          expect(JSON.stringify(requests[0]?.body)).toContain("Provide the actual verification result.")
        }
        const { readDb } = yield* Database.Service
        expect((yield* readDb.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, worker.id)).all()))
          .toHaveLength(scenario === "human-amendment" ? 2 : 1)
        const claims = yield* readDb.select().from(SupervisionCompletionReviewClaimTable).all()
        expect(claims).toHaveLength(canReview ? 1 : 0)
        const completion = (yield* repo.status(scope))?.completion
        expect(completion?.independentTaskProof).toBe(false)
        if (scenario === "objection" || scenario === "observe") {
          expect(completion?.state).toBe(scenario === "objection" ? "objected" : "no_objection")
          expect(completion?.decisionID).toBe(receipts[0]?.decision.id)
          expect(completion?.correction).toBe("none")
        } else if (scenario === "timeout") {
          expect(completion?.state).toBe("unavailable")
          expect(completion?.reason).toBe("completion_auditor_unavailable")
        } else if (scenario === "missing-auditor-account") {
          expect(completion?.state).toBe("not_reviewed")
          const graph = yield* SupervisionRuntimeGraph.Service
          expect(graph.activationFailure(worker.id)?.reason).toBe("auditor_route_unavailable")
          expect((yield* llm.hits).filter(hit => JSON.stringify(hit.body).includes("supervision_decision"))).toHaveLength(0)
        } else if (!canReview) {
          expect(completion?.state).toBe("not_armed")
        } else {
          expect(["stale", "outcome_unknown", "unavailable"]).toContain(completion?.state ?? "missing")
        }
        if (scenario === "objection") {
          const current = (yield* repo.current(scope))!
          const control = { scope, key: current.key, expectedRevision: current.revision,
            rootMessageID: SessionMessage.ID.make(admitted.info.id), decisionID: receipts[0]!.decision.id,
            explicitlyEnd: true as const }
          const end = yield* Effect.promise(() => controlHost.prepare({ workerSessionID: worker.id, supervisionID: current.key.supervisionID,
            epoch: current.key.epoch, expectedRevision: current.revision, rootMessageID: control.rootMessageID,
            action: "end", decisionID: control.decisionID }))
          expect(end.detail).toContain(control.decisionID)
          expect(end.detail).toContain(receipts[0]!.decision.reason)
          const overridden = yield* Effect.promise(() => controlHost.commit(end.ticket))
          expect(overridden.revision).toBe(current.revision + 1)
          expect(yield* repo.currentCompletionConsent(scope, control.rootMessageID)).toBeUndefined()
          expect((yield* repo.status(scope))?.completion).toMatchObject({
            state: "operator_ended", decisionID: control.decisionID, independentTaskProof: false,
          })
          expect((yield* repo.receipt(scope, control.decisionID))?.decision).toEqual(receipts[0]?.decision)
          const replay = yield* Effect.result(repo.endDespiteCompletionObjection(control))
          expect(replay._tag).toBe("Failure")
          const regrant = yield* Effect.result(repo.grantCompletionConsent({
            ...control, expectedRevision: overridden.revision, explicitOptIn: true,
            objective, acceptanceCriteria: ["Provide the actual verification result."],
          }))
          expect(regrant._tag).toBe("Failure")
        }
        const workerRequests = (yield* llm.hits).filter(hit => !JSON.stringify(hit.body).includes("supervision_decision"))
        expect(workerRequests).toHaveLength(scenario === "human-amendment" ? 2 : 1)
        expect((yield* owner.snapshot(worker.id)).ownerID).toBeUndefined()
      } finally {
        yield* Deferred.succeed(reviewGate, undefined)
      }
    }), 30_000)
  }

  it.instance("T11 separately authorized correction consumes one durable task-root budget despite another objection", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repo = yield* SupervisionRepository.Service
      const worker = yield* sessions.create({ title: "T11 bounded correction" })
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(worker.projectID),
        workspaceID: worker.workspaceID ? WorkspaceID.make(worker.workspaceID) : null, directory: worker.directory }
      const pair = yield* repo.enable({
        scope, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true },
        policy: { tier: "guidance", allowCrossRoute: true, model: Model.Ref.make({
          id: Model.ID.make("test-model"), providerID: Provider.ID.make("test"),
        }) },
      })
      const objective = "Return the exact fixture verification result."
      const admitted = yield* prompt.prompt({ sessionID: worker.id, agent: "build", model: ref,
        noReply: true, parts: [{ type: "text", text: objective }] })
      yield* repo.grantCompletionConsent({
        scope, key: pair.key, expectedRevision: pair.revision, rootMessageID: SessionMessage.ID.make(admitted.info.id),
        explicitOptIn: true, allowOneCorrection: true, objective, acceptanceCriteria: ["Provide actual verification evidence."],
      })
      for (let i = 0; i < 2; i++) {
        const terminal = {
          id: "chatcmpl-t11-correction-" + i, object: "chat.completion.chunk",
          choices: [{ delta: { tool_calls: [{ index: 0, id: "call-t11-correction-" + i, type: "function",
            function: { name: "supervision_decision", arguments: "" } }] }, finish_reason: "tool_calls" }],
        }
        yield* llm.pushMatch(hit => {
          const body = JSON.stringify(hit.body)
          const ref = body.match(/csm_final_[a-f0-9]{64}/)?.[0]
          if (!ref || !body.includes("supervision_decision")) return false
          terminal.choices[0]!.delta.tool_calls[0]!.function.arguments = JSON.stringify({
            kind: "object_completion", confidence: "high", reason: "No verification result was provided.",
            guidance: "Return the actual fixture verification result.", evidenceRefs: [ref],
          })
          return true
        }, raw({ chunks: [terminal] }))
      }
      yield* llm.toolMatch(hit => JSON.stringify(hit.body).includes("supervision_decision"),
        "supervision_decision", { kind: "observe", confidence: "medium", reason: "Continue.", evidenceRefs: [] })
      yield* llm.text("The fixture is finished.")
      yield* llm.text("I still have no independent verification result.")
      yield* prompt.loop({ sessionID: worker.id })
      const receipts = (yield* repo.history(scope, 20)).filter(r => r.decision.kind === "object_completion")
      expect(receipts).toHaveLength(2)
      expect(receipts.filter(r => r.disposition === "admitted")).toHaveLength(1)
      expect(receipts.filter(r => r.disposition === "issued")).toHaveLength(1)
      const { readDb } = yield* Database.Service
      const rows = yield* readDb.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, worker.id)).all()
      expect(rows).toHaveLength(2)
      const correction = rows.find(r => r.kind === "synthetic")!
      expect(correction.admission_class).toBe("automatic")
      expect(correction.delivery).toBe("queue")
      expect(correction.user_preemptible).toBe(true)
      expect(correction.promoted_seq).not.toBeNull()
      expect(correction.provenance).toMatchObject({ owner: "host", source: "supervision.completion-correction",
        sourceMessageID: admitted.info.id })
      const workerRequests = (yield* llm.hits).filter(hit => !JSON.stringify(hit.body).includes("supervision_decision"))
      expect(workerRequests).toHaveLength(2)
      expect(JSON.stringify(workerRequests[1]!.body)).toContain("Return the actual fixture verification result.")
      const claims = yield* readDb.select().from(SupervisionCompletionReviewClaimTable).all()
      expect(claims).toHaveLength(2)
      expect(claims.filter(c => c.correction_input_id !== null)).toHaveLength(1)
    }), 30_000)

  it.instance("normal worker V1 processor automatically emits an exact physical attempt before provider finish", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const llm = yield* TestLLMServer
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const worker = yield* sessions.create({ title: "Automatically observed worker" })
      const finished = yield* Deferred.make<void>()
      const observed: WorkerAttemptSignal[] = []
      const release = observeWorkerAttempt(worker.id, (signal) => { observed.push(signal) })
      try {
        yield* llm.push(raw({
          head: [
            { id: "chatcmpl-automatic", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
            { id: "chatcmpl-automatic", object: "chat.completion.chunk", choices: [{ delta: { content: "first prefix before finish" } }] },
          ],
          wait: deferredAsPromise(finished),
          tail: [{ id: "chatcmpl-automatic", object: "chat.completion.chunk", choices: [{ delta: { content: " finished" }, finish_reason: "stop" }] }],
        }))
        const turn = yield* prompt.hostPrompt({
          sessionID: worker.id, agent: "build", model: ref, parts: [{ type: "text", text: "do this" }],
        }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        const prefix = yield* pollWithTimeout(Effect.sync(() =>
          observed.find((signal) => signal.kind === "event" && signal.event.kind === "text_delta" &&
            signal.event.text.includes("first prefix before finish"))
        ), "automatic processor attempt never emitted first prefix", "5 seconds")
        const beginnings = observed.filter((signal) => signal.kind === "started")
        expect(beginnings).toHaveLength(1)
        expect(observed.some((signal) => signal.kind === "finished")).toBe(false)
        expect(prefix.attempt.attemptID).toBe(beginnings[0]?.attempt.attemptID)
        expect(prefix.attempt.assistantMessageID.startsWith("msg_")).toBe(true)
        expect(prefix.attempt.summary).toBe(false)
        yield* Deferred.succeed(finished, undefined)
        yield* Fiber.join(turn)
        expect(observed.filter((signal) => signal.kind === "finished")).toHaveLength(1)
        expect(observed.at(-1)?.attempt.attemptID).toBe(prefix.attempt.attemptID)
      } finally {
        release()
        yield* Deferred.succeed(finished, undefined)
      }
    }), 30_000)

  it.instance("enabled worker auto-attaches its separate host-owned auditor before natural provider finish", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repo = yield* SupervisionRepository.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const worker = yield* sessions.create({ title: "Automatically supervised root" })
      const live = yield* sessions.get(worker.id)
      const scope = {
        workerSessionID: worker.id,
        projectID: ProjectID.make(live.projectID),
        workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null,
        directory: live.directory,
      }
      const policy = {
        tier: "guidance" as const,
        model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }),
        allowCrossRoute: true,
      }
      const pair = yield* repo.enable({
        scope, policy, expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: true },
      })
      const workerGate = yield* Deferred.make<void>()
      const prefix = "Working through the accepted task but missing the essential independent verification and evidence check."
      const guidance = "Before proceeding, verify the accepted result with an independent concrete check."
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-real-worker", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-real-worker", object: "chat.completion.chunk", choices: [{ delta: { content: prefix } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-real-worker", object: "chat.completion.chunk", choices: [{ delta: { content: " natural finish" }, finish_reason: "stop" }] }],
      }))
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-real-auditor", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }],
          tail: [{
            id: "chatcmpl-real-auditor", object: "chat.completion.chunk",
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0, id: "call-real-auditor", type: "function",
                  function: {
                    name: "supervision_decision",
                    arguments: JSON.stringify({
                      kind: "steer", confidence: "medium",
                      reason: "The unfinished worker prefix omits independent verification.",
                      evidenceRefs: ["csm_ev_2"], guidance,
                    }),
                  },
                }],
              },
              finish_reason: "tool_calls",
            }],
          }],
        }),
      )
      yield* llm.text("after-automatic-steer")
      try {
        const run = yield* prompt.hostPrompt({
          sessionID: worker.id, agent: "build", model: ref,
          parts: [{ type: "text", text: "Implement and verify the isolated request." }],
        }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        const receipt = yield* pollWithTimeout(Effect.gen(function* () {
          const history = yield* repo.history(scope, 10)
          return history.find((item) => item.disposition === "admitted")
        }), "enabled pair never independently reviewed and steered an active worker", "15 seconds")
        expect(receipt.decision.kind).toBe("steer")
        expect((receipt.decision as { guidance?: string }).guidance).toBe(guidance)
        const liveProjection = graph.liveStatus(worker.id)
        expect(liveProjection?.pair).toEqual(pair.key)
        expect(liveProjection?.attached).toBe(true)
        expect(liveProjection?.coverage.producedThrough).toBeGreaterThanOrEqual(2)
        expect(["reviewing", "observing"]).toContain(liveProjection?.phase ?? "unavailable")
        const bound = yield* repo.current(scope)
        expect(bound?.key).toEqual(pair.key)
        expect(bound?.auditorSessionID).not.toBeNull()
        expect(bound?.auditorSessionID).not.toBe(worker.id)
        const auditor = yield* sessions.get(SessionID.make(bound!.auditorSessionID!))
        expect(auditor.parentID).toBe(worker.id)
        expect((auditor.metadata as { specialAgent?: string } | undefined)?.specialAgent).toBe("supervision_auditor")
        const { readDb } = yield* Database.Service
        const steering = yield* readDb.select({
          provenance: SessionInputTable.provenance,
        }).from(SessionInputTable).where(and(
          eq(SessionInputTable.session_id, worker.id),
          eq(SessionInputTable.delivery, "steer"),
        )).all()
        expect(steering).toHaveLength(1)
        const provenance = steering[0]?.provenance
        if (!provenance || provenance.owner !== "host") throw new Error("CSM steer lost host provenance")
        expect(provenance.source).toBe(SessionTurnProvenance.Source.SupervisionAuditor)
        const rootID = provenance.sourceMessageID
        expect(rootID).toBeDefined()
        // The worker root is the authoritative V1 message, not necessarily a
        // Current SessionInput row: hostPrompt can author V1 directly.
        const original = yield* MessageV2.get({
          sessionID: worker.id,
          messageID: MessageID.make(String(rootID)),
        })
        expect(String(original.info.id)).toBe(String(rootID))
        expect(V1TurnProvenance.isWorkerPromptTurn(original)).toBe(true)
        expect(SessionTurnProvenance.isWorkerPromptInfo({
          role: "user", provenance,
        })).toBe(false)
        expect(SessionTurnProvenance.semanticKindInfo({
          role: "user", provenance,
        })).toBe("synthetic")
        const transcript = yield* readDb.select({ type: EventTable.type }).from(EventTable)
          .where(eq(EventTable.aggregate_id, bound!.auditorSessionID!)).all()
        // Host-owned SpecialAgentSession must settle a separate provider turn;
        // a correct verdict inside a fake worker Session is insufficient.
        // Durable EventV2 type includes the schema version: step settlement is
        // v2, whereas private tool-call/settlement events are v1.
        expect(transcript.filter((event) => event.type === "session.next.step.ended.2")).toHaveLength(1)
        expect(transcript.some((event) => event.type === "session.next.tool.called.1")).toBe(true)
        expect(transcript.some((event) => event.type === "session.next.tool.success.1")).toBe(true)
        const maintenance = yield* readDb.select().from(MaintenanceUsageTable)
          .where(eq(MaintenanceUsageTable.session_id, bound!.auditorSessionID!)).all()
        expect(maintenance).toHaveLength(1)
        expect(maintenance[0]?.agent).toBe("supervision_auditor")
        const childUsage = yield* readDb.select().from(UsageRecordTable)
          .where(eq(UsageRecordTable.session_id, SessionID.make(bound!.auditorSessionID!))).all()
        expect(childUsage.some((entry) => entry.mode === "maintenance")).toBe(true)
        const status = yield* SessionStatus.Service
        expect((yield* status.get(worker.id)).type).toBe("busy")
        const inputsBeforeFinish = yield* llm.inputs
        expect(inputsBeforeFinish.length).toBeGreaterThanOrEqual(2)
        expect(inputsBeforeFinish.some((body) => JSON.stringify(body).includes("supervision_decision"))).toBe(true)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
        yield* llm.wait(3)
        const inputs = yield* llm.inputs
        const workers = inputs.filter((body) => !JSON.stringify(body).includes("supervision_decision"))
        expect(workers.filter((body) => JSON.stringify(body).includes(guidance))).toHaveLength(1)
        expect(graph.liveStatus(worker.id)).toBeUndefined()
      } finally {
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 50_000)

  it.instance("durable disable interrupts an in-flight auditor without stopping or steering its worker", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repo = yield* SupervisionRepository.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const worker = yield* sessions.create({ title: "Cancellation is separate from worker stop" })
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
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-disable-worker", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-disable-worker", object: "chat.completion.chunk", choices: [{ delta: {
            content: "This held partial prefix must be reviewed, but disabling the auditor cancels its verdict without stopping the worker."
          } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-disable-worker", object: "chat.completion.chunk", choices: [{ delta: { content: " done" }, finish_reason: "stop" }] }],
      }))
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-disable-auditor", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }],
          wait: deferredAsPromise(auditorGate),
          tail: [{
            id: "chatcmpl-disable-auditor", object: "chat.completion.chunk", choices: [{
              delta: { tool_calls: [{
                index: 0, id: "call-disable", type: "function",
                function: { name: "supervision_decision", arguments: JSON.stringify({
                  kind: "steer", confidence: "high",
                  reason: "This verdict must never steer after disabling.",
                  evidenceRefs: ["csm_ev_2"],
                  guidance: "DO_NOT_DELIVER_AFTER_DISABLE",
                }) },
              }] },
              finish_reason: "tool_calls",
            }],
          }],
        }),
      )
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Complete the response; an auditor can be disabled while active." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(2)
        const bound = yield* repo.current(scope)
        expect(bound?.auditorSessionID).not.toBeNull()
        expect(graph.liveStatus(worker.id)?.attached).toBe(true)
        expect(graph.liveStatus(worker.id)?.phase).toBe("reviewing")
        if (!bound) throw new Error("missing pair")
        yield* repo.disable({ scope, key: bound.key, expectedRevision: bound.revision })
        yield* graph.stopPair(pair.key)
        expect(graph.liveStatus(worker.id)).toBeUndefined()
        expect((yield* repo.status(scope))?.phase).toBe("disabled")
        yield* Deferred.succeed(auditorGate, undefined)
        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
        const history = yield* repo.history(scope, 10)
        expect(history.filter((item) => item.disposition === "admitted")).toHaveLength(0)
        const inputs = yield* llm.inputs
        expect(inputs.filter((body) => JSON.stringify(body).includes("DO_NOT_DELIVER_AFTER_DISABLE"))).toHaveLength(0)
      } finally {
        yield* Deferred.succeed(auditorGate, undefined)
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 50_000)

  it.instance("auditor verdict is delivered into the same worker next request", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const llm = yield* TestLLMServer
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const provider = yield* ProviderSvc.Service
      const sessionLLM = yield* LLM.Service
      const worker = yield* sessions.create({ title: "Steered worker" })
      const child = worker
      const repository = yield* SupervisionRepository.Service
      const intervention = yield* SupervisionIntervention.Service
      const workerGate = yield* Deferred.make<void>()
      const auditorGate = yield* Deferred.make<void>()
      yield* llm.push(raw({ head: [{ id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }, { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "partial-prefix" } }] }], wait: deferredAsPromise(workerGate), tail: [{ id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "natural-finish" }, finish_reason: "stop" }] }] }))
      const relay = createObservationRelay({ notify: () => {} })
      const attached = relay.attach({ frontier: { workerSessionID: child.id, supervisionID: Supervision.ID.make("csm_steer_relay"), epoch: 1, objectiveRevision: 1, workerRootMessageID: SessionMessage.ID.make("msg_steer_relay"), executionGeneration: 1, attemptID: "attempt-1" }, originSessionID: child.id })
      if (!attached.ok) throw new Error(`relay attach failed: ${attached.reason}`)
      const attachedHandle = attached.handle
      const releaseTap = observeWorkerSession(child.id, (event) => { relay.offer(attachedHandle, { ...event, capturedAt: Date.now() }) })
        const live = yield* sessions.get(child.id)
        const scope = { workerSessionID: child.id, projectID: ProjectID.make(live.projectID), workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null, directory: live.directory }
        const policy = { tier: "guidance" as const, model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: true }
      const pair = yield* repository.enable({ scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } })
      try {
        const worker = yield* prompt.hostPrompt({ sessionID: child.id, agent: "build", model: ref, parts: [{ type: "text", text: "work" }] }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        yield* waitForBusy(child.id)
        const seen = yield* pollWithTimeout(Effect.sync((): string | undefined => { const window = relay.snapshot({ workerSessionID: child.id, supervisionID: Supervision.ID.make("csm_steer_relay"), epoch: 1 }, 0); const text = window.events.map((event) => event.text ?? "").join(""); return text.includes("partial-prefix") ? text : undefined }), "relay never observed the worker prefix before release", "5 seconds")
        expect(seen).toContain("partial-prefix")
        const observedEvidence = seen
        yield* llm.pushMatch(
          (hit) => JSON.stringify(hit.body).includes("supervision_decision"),
          raw({ head: [{ id: "chatcmpl-audit", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }], wait: deferredAsPromise(auditorGate), tail: [{ id: "chatcmpl-audit", object: "chat.completion.chunk", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-audit", type: "function", function: { name: "supervision_decision", arguments: JSON.stringify({ kind: "steer", confidence: "medium", reason: `Prefix omits the required evidence check: ${observedEvidence}`, evidenceRefs: ["ev-prefix"], guidance: `Re-check the accepted result before continuing: ${observedEvidence}` }) } }] }, finish_reason: "tool_calls" }] }] }),
        )
        const runtime = makeSupervisionAuditorRuntime(provider)
        const resolution = yield* runtime.resolveModel({ model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") }, crossRouteConsented: true })
        const frontier: Supervision.Frontier = { ...pair.key, objectiveRevision: pair.objectiveRevision, workerRootMessageID: SessionMessage.ID.make("msg_steer_root"), executionGeneration: 1, attemptID: "attempt-1", sequence: 1 }
        const built = buildAuditorPrompt({ anchor: frontier, objective: "Keep the worker on the accepted implementation.", constraints: [], observations: [{ ref: "ev-prefix", sequence: 1, kind: "text_delta", text: seen }], allowed: ["steer", "observe"], actions: [], completeEvidence: true, maxBytes: 16_384 })
        if (!built.ok) throw new Error(built.reason)
        yield* llm.text("after-steer-body")
        // L0 harness uses a distinct synthetic auditor identity; full host-owned
        // child provisioning, transcript settlement and usage are the T05 gate.
        const auditorRun = yield* runtime.generate({ sessionID: SessionID.make("ses_csm_soft_auditor_fixture"), model: resolution, system: built.value.system, prompt: built.value.user, messages: [Message.user("review")], context: built.value.context, publish: () => Effect.void, llm: sessionLLM }).pipe(Effect.forkChild)
        yield* llm.wait(2)
        yield* Deferred.succeed(auditorGate, void 0)
        const verdict = yield* Fiber.join(auditorRun)
        expect(verdict.kind).toBe("steer")
        if (verdict.kind !== "steer") throw new Error("expected steer verdict for derivation check")
        expect(verdict.guidance).toContain(seen)
        const status = yield* SessionStatus.Service
        expect((yield* status.get(child.id)).type).toBe("busy")
        expect(yield* llm.calls).toBe(2)
        const broker = yield* Effect.promise(() => import("../../src/supervision/intervention-broker"))
        const receipt = yield* broker.applySupervisionDecision({ scope, workerSessionID: child.id, verdict, prompt, intervention })
        expect(receipt.delivery).toBe("steer")
        expect(receipt.receipt.disposition).toBe("admitted")
        expect(receipt.receipt.decision.id).toBe(verdict.id)
        expect(receipt.receipt.decision.anchor).toEqual(verdict.anchor)
        yield* Deferred.succeed(workerGate, void 0)
        yield* Fiber.join(worker)
        yield* llm.wait(3)
        const inputs = yield* llm.inputs
        const workerRequests = inputs.slice(1)
        if (verdict.kind !== "steer") throw new Error("expected steer verdict for delivery oracle")
        const guidanceHits = workerRequests.filter((body) => JSON.stringify(body).includes(verdict.guidance))
        const observedHits = workerRequests.filter((body) => JSON.stringify(body).includes(seen))
        expect(inputs.length).toBeGreaterThanOrEqual(3)
        expect(guidanceHits).toHaveLength(1)
        expect(observedHits).toHaveLength(1)
      } finally {
        releaseTap()
      }
    }), 30_000)
})
